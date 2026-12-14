/**
 * 删除的核心流程。
 *
 * 抽出来的理由：同一个删除动作有三个入口 —— 模型工具 `safe_delete`、DSH 里的
 * 斜杠命令、终端里的 `dsh-safe-delete delete`。如果各写一份，它们迟早会在
 * 「谁需要审批」「阈值怎么算」「禁区怎么判」上分叉，而这类分叉的代价是一次
 * 本该被拦的删除被放过去。
 *
 * 所以这里只放**一个**实现，三个入口都调它。入口之间的差别只有两处：
 *   - 谁来做审批（工具走宿主审批线，命令与 CLI 走交互式确认）；
 *   - 返回值怎么呈现（模型看文本，人看终端输出）。
 *
 * @module dsh-safe-delete/delete-core
 */

import { lstatSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { appendAudit } from './audit'
import {
  classifyPath,
  isWindowsDeviceNamespace,
  normalize as normalizeForCompare,
  requiresApproval,
  resolveExistingRealpathSync,
  resolveParentRealpathSync,
  strictestClassification,
  type ClassifyEnv,
} from './classify'
import { describeTarget, measureTreeBounded } from './describe'
import {
  assessQuota,
  moveToSystemRecycleBin,
  recycleManyToSystemBin,
  type PermanentDeleteRisk,
  type RecycleManyOutcome,
} from './recycle'
import type { BoundedMeasure, Classification, DeleteExecutionSnapshot, DeleteTargetSnapshot, TargetDescription } from './types'

/** 删除请求。 */
export interface DeleteRequest {
  /** 目标路径（会被 resolve）。 */
  path: string
  /** 只描述、不动手。 */
  preview?: boolean
  /** 删除原因（进审计与安全区记录）。 */
  reason?: string
}

/** 删除所需的运行环境。 */
export interface DeleteContext {
  stateDir: string
  env: ClassifyEnv
  /** 单次删除的条目数阈值；`0` 表示关闭。 */
  confirmFileCount: number
  /** 单次删除的字节数阈值；`0` 表示关闭。 */
  confirmBytes: number
  /**
   * 目录下界不足以判定回收站配额时的有界早退枚举工厂。
   * 每次删除调用必须现造实例，避免超时预算跨调用过期。
   */
  makeMeasureBounded?: () => (target: string, limitBytes: number) => BoundedMeasure
  /**
   * 批量交给回收站的实现（测试可注入）。
   *
   * 真实实现要起 PowerShell 子进程；测试里跑真实回收站既慢又会污染系统回收站。
   */
  recycler?: (absPaths: readonly string[]) => RecycleManyOutcome | Promise<RecycleManyOutcome>
  /**
   * 预先算好的「删除会被永久执行」风险。
   *
   * 命中时**先问人**，用户不同意就放弃本次删除 —— 绝不静默永久删除。
   */
  permanentDeleteRisk?: PermanentDeleteRisk | (() => PermanentDeleteRisk)
  /** 需要人工确认时调用；返回是否放行。 */
  requestApproval: (reason: string) => Promise<ApprovalOutcome>
  /** 当前时间（测试可注入）。 */
  now: () => number
  /**
   * `pre-execute` 为本次调用留下的审批快照。
   *
   * 存在时，执行体的二次门禁/风险检查只能使用快照里的批准范围；新出现的
   * 风险必须拒绝，不能调用生产里恒放行的 `requestApproval` 桩。
   */
  executionSnapshot?: DeleteExecutionSnapshot
}

/** 取当前永久删除风险；provider 缺失时按未知处理，绝不能默认为安全。 */
export function permanentRiskOf(ctx: Pick<DeleteContext, 'permanentDeleteRisk'>): PermanentDeleteRisk {
  const value = ctx.permanentDeleteRisk
  return typeof value === 'function'
    ? value()
    : value ?? {
        status: 'unknown',
        risky: false,
        reason: 'the permanent-delete risk provider is missing; whether the recycle bin is in effect is unknown',
      }
}

/** 审批结果。 */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** 判定结论：需要哪些确认理由。 */
export interface GateDecision {
  classification: Classification
  needsApproval: boolean
  /** 触发确认的理由（人话）。 */
  reasons: string[]
}

/** 把一个目标的当前身份与规模固化为审批快照。 */
export function captureTargetSnapshot(target: string, description?: TargetDescription): DeleteTargetSnapshot | undefined {
  try {
    const st = lstatSync(target)
    return {
      target,
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      mode: st.mode,
      isDirectory: st.isDirectory(),
      isSymbolicLink: st.isSymbolicLink(),
      fileCount: description?.fileCount ?? 0,
      bytes: description?.bytes ?? 0,
      statsChecked: description !== undefined,
    }
  } catch {
    return undefined
  }
}

/** 只核对目标身份，不依赖目录统计。 */
export function verifyTargetIdentity(expected: DeleteTargetSnapshot, target: string): string | undefined {
  if (expected.target !== target) return `approved target changed from "${expected.target}" to "${target}"`
  let st
  try {
    st = lstatSync(target)
  } catch {
    return `approved target "${target}" is no longer accessible`
  }
  if (
    st.dev !== expected.dev ||
    st.ino !== expected.ino ||
    st.size !== expected.size ||
    st.mtimeMs !== expected.mtimeMs ||
    st.ctimeMs !== expected.ctimeMs ||
    st.mode !== expected.mode ||
    st.isDirectory() !== expected.isDirectory ||
    st.isSymbolicLink() !== expected.isSymbolicLink
  ) {
    return `target "${target}" changed after approval; refusing to delete a different object`
  }
  return undefined
}

/**
 * 核对执行时目标是否仍是审批时那一份。
 *
 * 目录同时比较规模；文件比较 inode/大小/时间。Windows 上 inode 不可靠时，
 * 大小与两个时间戳仍能拦住最常见的"批准后替换成大文件"。
 */
export function verifyTargetSnapshot(
  expected: DeleteTargetSnapshot,
  target: string,
  description: TargetDescription,
): string | undefined {
  const identityError = verifyTargetIdentity(expected, target)
  if (identityError !== undefined) return identityError
  if (
    expected.statsChecked !== false &&
    (description.fileCount !== expected.fileCount ||
     description.bytes !== expected.bytes)
  ) {
    return `target "${target}" changed after approval; refusing to delete a different object`
  }
  return undefined
}

/** 执行体在任意异步步骤之后、真正操作目标之前再核对一次快照。 */
export function verifyExecutionTarget(
  ctx: DeleteContext,
  target: string,
  description: TargetDescription,
): string | undefined {
  if (ctx.executionSnapshot === undefined || ctx.executionSnapshot.pattern) return undefined
  const expected = ctx.executionSnapshot.targets.find((entry) => entry.target === target)
  if (expected === undefined) return `target "${target}" was not covered by the approval`
  return verifyTargetSnapshot(expected, target, description)
}

/** 门禁审批：快照存在时只认快照，不再调用生产恒放行桩。 */
export async function approveGate(ctx: DeleteContext, reason: string): Promise<ApprovalOutcome> {
  if (ctx.executionSnapshot !== undefined) {
    return ctx.executionSnapshot.gateApproved ? 'allowed-once' : 'rejected'
  }
  return ctx.requestApproval(reason)
}

/** 不可恢复风险审批：快照存在时只认快照，新风险一律拒绝。 */
export async function approveRecycleRisk(ctx: DeleteContext, reason: string): Promise<ApprovalOutcome> {
  if (ctx.executionSnapshot !== undefined) {
    return ctx.executionSnapshot.recycleRiskApproved ? 'allowed-once' : 'rejected'
  }
  return ctx.requestApproval(reason)
}

/** 删除结果。 */
export type DeleteResult =
  | {
      ok: true
      kind: 'preview'
      target: string
      description: TargetDescription
      gate: GateDecision
    }
  | {
      ok: true
      kind: 'recycled'
      target: string
      description: TargetDescription
      gate: GateDecision
    }
  | { ok: false; target?: string; error: string }

export function isDriveRoot(p: string): boolean {
  const resolved = path.resolve(p)
  return path.parse(resolved).root === resolved
}

/**
 * 判断目标是否落在状态目录之内（复用 `classify.ts` 归一化，防止 Windows 大小写绕过）。
 */
export function isInsideStateDir(target: string, stateDir: string): boolean {
  const state = normalizeForCompare(stateDir)
  const t = normalizeForCompare(target)
  if (t === state) return true
  const last = state.charCodeAt(state.length - 1)
  const prefix = last === 47 || last === 92 ? state : state + (state.includes('\\') ? '\\' : '/')
  return t.startsWith(prefix)
}

/**
 * 判定这一步要不要人确认，以及为什么。
 *
 * 两个**相互独立**的理由，任一命中就问一次（不叠加问两次，那只是骚扰）：
 *   a) 路径危险（家目录、profile 清单、node_modules…）；
 *   b) 这一单太大量（条目数或字节数超阈值）。
 */
export function decideGate(
  target: string,
  description: TargetDescription,
  ctx: Pick<DeleteContext, 'env' | 'confirmFileCount' | 'confirmBytes'> & {
    realpathSync?: (p: string) => string
  },
): GateDecision {
  const realParentTarget = resolveParentRealpathSync(target, ctx.realpathSync)
  const classification =
    realParentTarget === undefined
      ? 'protected'
      : strictestClassification(classifyPath(target, ctx.env), classifyPath(realParentTarget, ctx.env))
  const reasons: string[] = []

  if (requiresApproval(classification)) reasons.push(`it is a ${classification} path`)
  if (description.statsIncomplete) reasons.push('target statistics are incomplete; some entries could not be inspected')

  const countLimit = ctx.confirmFileCount
  if (countLimit > 0 && description.fileCount > countLimit) {
    reasons.push(`${description.fileCount} entries exceeds the limit of ${countLimit}`)
  }
  const bytesLimit = ctx.confirmBytes
  if (bytesLimit > 0 && description.bytes > bytesLimit) {
    /*
     * 与实际体积/阈值同样的可读格式：`21474836480 bytes` 这种原始数字
     * 在审批卡上没法读。阈值侧走 1 MB 粒度的格式化，与状态页一致。
     */
    reasons.push(`${humanBytes(description.bytes)} exceeds the limit of ${humanThresholdBytes(bytesLimit)}`)
  }

  return { classification, needsApproval: reasons.length > 0, reasons }
}

/**
 * 执行一次单目标删除：禁区硬拒绝 → 存在性检查 → 描述与门禁 → 审批与快照校验 → 移入系统回收站。
 *
 * 仅在存在真实风险（危险路径、超条目/字节阈值、永久删除策略或配额风险）时请求确认，
 * 回收站失败时原样保留文件，绝不降级为永久删除。
 */
export async function deletePath(request: DeleteRequest, ctx: DeleteContext): Promise<DeleteResult> {
  const raw = request.path ?? ''
  if (raw.trim() === '') return { ok: false, error: 'path is required' }
  const target = path.resolve(raw)

  // 1. 禁区：盘符根、状态目录自身。
  const refusal = hardRefusal(target, ctx.stateDir)
  if (refusal !== undefined) return { ok: false, error: refusal }

  // 2. 存在性（对 EACCES/EINVAL/NUL 等系统错误安全降级返回结构化错误而非抛异常）。
  let targetStat
  try {
    targetStat = lstatSync(target, { throwIfNoEntry: false })
  } catch (err) {
    return {
      ok: false,
      target,
      error: `cannot inspect target ${target}: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  if (targetStat === undefined) {
    const hint = /[*?\[]/.test(raw) ? ' (hint: for globs, use safe_delete with root + match)' : ''
    return { ok: false, target, error: `not found: ${target}${hint}` }
  }

  // 3. 描述：关闭条目/字节阈值时跳过递归全树统计以降低大目录开销。
  const needsStats = ctx.confirmFileCount > 0 || ctx.confirmBytes > 0
  const description = describeTarget(target, needsStats ? {} : { stats: false })
  const gate = decideGate(target, description, ctx)

  const matchedSnap =
    ctx.executionSnapshot !== undefined && !ctx.executionSnapshot.pattern
      ? ctx.executionSnapshot.targets.find((entry) => entry.target === target)
      : undefined
  if (ctx.executionSnapshot !== undefined && !ctx.executionSnapshot.pattern) {
    if (matchedSnap === undefined) return { ok: false, target, error: `target "${target}" was not covered by the approval` }
    const changed = verifyTargetSnapshot(matchedSnap, target, description)
    if (changed !== undefined) return { ok: false, target, error: changed }
  }

  if (request.preview === true) {
    return { ok: true, kind: 'preview', target, description, gate }
  }

  if (gate.needsApproval) {
    const base = describeApprovalRequest(target, description, gate)
    const outcome = await approveGate(ctx, base)
    if (outcome !== 'allowed-once') {
      return { ok: false, target, error: approvalFailureText(outcome, target, ctx.executionSnapshot !== undefined) }
    }
  }

  const reason = boundReason(request.reason)
  const policy = permanentRiskOf(ctx)
  const permStatus = policy?.status ?? (policy?.risky === true ? 'risky' : 'safe')
  if (permStatus !== 'safe') {
    const outcome = await approveRecycleRisk(
      ctx,
      `This delete will PERMANENTLY remove ${target} — the recycle bin is not in effect.\n\n` +
        `Reason: ${policy?.reason ?? 'the system is configured to delete permanently'}\n\n` +
        `Approve only if you accept that the data cannot be recovered.`,
    )
    if (outcome !== 'allowed-once') {
      return { ok: false, target, error: approvalFailureText(outcome, target, ctx.executionSnapshot !== undefined) }
    }
  }

  const canReuseQuota =
    matchedSnap?.quotaWithin === true &&
    verifyTargetSnapshot(matchedSnap, target, description) === undefined
  const isDir = description.isDirectory === true
  let cachedMeasure: ((t: string, limitBytes: number) => BoundedMeasure) | undefined
  const quota = canReuseQuota
    ? ({ status: 'within' } as const)
    : assessQuota(description.bytes, {
        ...(isDir && (description.statsOmitted === true || description.truncated) ? { sizeIsLowerBound: true } : {}),
        ...(isDir
          ? {
              measureBounded: (limitBytes: number) => {
                cachedMeasure ??=
                  ctx.makeMeasureBounded?.() ??
                  ((t: string, lim: number): BoundedMeasure => measureTreeBounded(t, lim))
                return cachedMeasure(target, limitBytes)
              },
            }
          : {}),
      })
  if (quota.status !== 'within') {
    const outcome = await approveRecycleRisk(
      ctx,
      `This delete may PERMANENTLY remove ${target} — ${quota.reason}.\n\n` +
        `Approve only if you accept that the data cannot be recovered.`,
    )
    if (outcome !== 'allowed-once') {
      return { ok: false, target, error: approvalFailureText(outcome, target, ctx.executionSnapshot !== undefined) }
    }
  }

  const changedBeforeRecycle = verifyExecutionTarget(ctx, target, description)
  if (changedBeforeRecycle !== undefined) return { ok: false, target, error: changedBeforeRecycle }

  const recycler = ctx.recycler ?? recycleManyToSystemBin
  let recycled: RecycleManyOutcome
  try {
    recycled = await recycler([target])
  } catch (err) {
    recycled = {
      ok: false,
      recycled: 0,
      failedPaths: [target],
      reason: err instanceof Error ? err.message : String(err),
    }
  }
  if (!recycled.ok && recycled.unsupported === true && ctx.recycler === undefined) {
    try {
      const single = moveToSystemRecycleBin(target)
      recycled = single.ok
        ? { ok: true, recycled: 1, succeededPaths: [target] }
        : { ok: false, recycled: 0, failedPaths: [target], reason: single.reason ?? 'recycle failed' }
    } catch (err) {
      recycled = {
        ok: false,
        recycled: 0,
        failedPaths: [target],
        reason: err instanceof Error ? err.message : String(err),
      }
    }
  }

  const isWin = process.platform === 'win32'
  const targetKey = isWin ? target.toLowerCase() : target
  const succeeded = recycled.succeededPaths
  const failed = recycled.failedPaths
  const hasTarget = (list: string[]): boolean =>
    isWin ? list.some((p) => p.toLowerCase() === targetKey) : list.includes(targetKey)
  const reallyRecycled =
    succeeded !== undefined
      ? hasTarget(succeeded)
      : recycled.ok && (failed !== undefined ? !hasTarget(failed) : recycled.recycled > 0)

  if (reallyRecycled) {
    appendAudit(ctx.stateDir, {
      event: 'delete',
      target,
      tool: 'safe_delete',
      detail: `destination=recycle-bin cls=${gate.classification}${reason === undefined ? '' : ` reason=${reason}`}`,
    })
    return { ok: true, kind: 'recycled', target, description, gate }
  }

  const failureDetail = recycled.ok ? 'the shell did not confirm this path was recycled' : recycled.reason
  appendAudit(ctx.stateDir, {
    event: 'deny',
    target,
    tool: 'safe_delete',
    detail: `destination=recycle-bin failed (file kept untouched): ${failureDetail}`,
  })
  return {
    ok: false,
    target,
    error: `recycle bin failed (file kept untouched, never permanently deleted): ${failureDetail}`,
  }
}

/**
 * 组装给人看的确认文案。
 *
 * 必须是**提问式**的：说清删什么、多大、为什么要你确认、以及之后能不能取回。
 * 只说「拒绝」而不解释，用户只会换个姿势重试。
 */
export function describeApprovalRequest(
  target: string,
  description: TargetDescription,
  gate: GateDecision,
): string {
  const size = description.isDirectory
    ? `Directory, ${description.fileCount} entries, ${description.bytes} bytes`
    : `File, ${description.bytes} bytes`
  return (
    `Delete "${target}"? ${size}. ` +
    `Why this needs your OK: ${gate.reasons.join('; ')}. ` +
    `It will be moved into the system recycle bin (restore from your OS Recycle Bin / Trash).`
  )
}

/** 把审批结果翻译成可区分的错误文本。 */
export function approvalFailureText(outcome: ApprovalOutcome, target: string, snapshotBound = false): string {
  switch (outcome) {
    case 'rejected':
      return snapshotBound
        ? `refusing to delete "${target}": a new gate or permanent-delete risk appeared after approval and was not covered by the approved call.`
        : `the user rejected deleting "${target}". Do not retry; ask the user what they actually want.`
    case 'cancelled':
      return `the approval request for "${target}" was cancelled.`
    case 'unavailable':
      return `"${target}" needs approval, but no approval channel is available (the session approval policy is likely "never"). Ask the user to switch the permission preset to one that uses "ask".`
    case 'allowed-once':
      return ''
  }
}

/** `reason` 的最大长度。 */
const MAX_REASON_CHARS = 200

/** `reason` 会写入审计日志并可能回显给模型，落盘前需先脱敏常见凭据形态再截断长度。 */
const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // `Bearer <token>`
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: 'Bearer <redacted>' },
  // `Authorization: <anything>`
  { pattern: /\b(authorization)\s*[:=]\s*[^\s,;]+/gi, replacement: '$1: <redacted>' },
  // `token=…` / `api_key: …` / `password=…` 这类键值
  {
    pattern:
      /\b(?:(?:access|api|auth|refresh|id)?[_-]?(?:token|key|secret)|password|passwd|pwd|credential)s?\s*[:=]\s*[^\s,;&"']+/gi,
    replacement: '<redacted-credential>',
  },
  // URL query 里的凭据
  {
    pattern: /(?<=[?&](?:token|key|secret|sig|signature|password|access_token)=)[^\s&#"']+/gi,
    replacement: '<redacted>',
  },
]

/**
 * 抹掉自由文本里明显的凭据。
 *
 * 只处理**能识别**的形态 —— 认不出来的内容不能静默保留，所以调用方仍然
 * 靠长度上限兜底。这不是完整的 DLP：真正的发布检查仍应跑专用工具。
 *
 * @param text 原始文本。
 * @returns 脱敏后的文本。
 */
const SECRET_FAST_RE = /[:=@]|Bearer|BEGIN/i

export function redactReason(text: string): string {
  if (!SECRET_FAST_RE.test(text)) return text
  let out = text
  for (const { pattern, replacement } of SECRET_PATTERNS) out = out.replace(pattern, replacement)
  return out
}

/**
 * 对删除理由先脱敏再限长（先脱敏避免截断导致半截凭据残留）。
 */
export function boundReason(reason: string | undefined): string | undefined {
  if (reason === undefined || reason === '') return undefined
  const clean = redactReason(reason)
  return clean.length <= MAX_REASON_CHARS ? clean : `${clean.slice(0, MAX_REASON_CHARS - 1)}…`
}

const HUMAN_BYTE_UNITS = ['KB', 'MB', 'GB', 'TB'] as const

/** 人类可读的体积（对非有限/负值安全收敛为 0 B）。 */
export function humanBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  let value = bytes / 1024
  let unitIndex = 0
  while (value >= 1024 && unitIndex < HUMAN_BYTE_UNITS.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  return `${Number(value.toFixed(2))} ${HUMAN_BYTE_UNITS[unitIndex]}`
}

/** 阈值显示的最小粒度：1 MB。 */
const THRESHOLD_GRANULARITY_BYTES = 1024 * 1024

/**
 * 阈值类体积的显示：粒度不低于 1 MB。
 *
 * 只用于**配置阈值**（`confirmBytes` 等）的展示，不用于文件体积描述 ——
 * 后者若也取整，3 字节的文件会被显示成 `1 MB`。
 *
 * 先把字节数对齐到 1 MB 的整数倍再交给 {@link humanBytes} 选单位：
 * 1 MB 能整除 GB（1 GB = 1024 MB），所以 `20 GB`、`1.25 GB` 这类值仍然干净。
 * 小于 1 MB 的有效阈值（下限就是 1 MB）向上收敛到一个粒度，避免显示成 `0 B`。
 *
 * @param bytes 字节数。
 * @returns 例如 `20 GB`、`1.25 GB`、`500 MB`、`1 MB`。
 */
export function humanThresholdBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const snapped = Math.round(bytes / THRESHOLD_GRANULARITY_BYTES) * THRESHOLD_GRANULARITY_BYTES
  return humanBytes(snapped === 0 ? THRESHOLD_GRANULARITY_BYTES : snapped)
}

/** 顶层条目列表后的省略提示（跳过递归统计时不基于 `fileCount` 计算差值）。 */
function moreText(d: TargetDescription): string {
  if (d.statsOmitted === true) return '\n  … and more'
  const rest = d.fileCount - d.topEntries.slice(0, 10).length
  return rest > 0 ? `\n  … and ${rest} more` : '\n  … and more'
}

/**
 * 「多少个文件、多大」那一段。
 *
 * 统计被跳过时不能报 `0 entries, 0 B` —— 那是谎报目标为空。
 *
 * @param d 目标描述。
 * @returns 人看的尺寸描述。
 */
function sizeText(d: TargetDescription): string {
  if (d.statsOmitted === true) {
    /*
     * 不写 `N+`：`topEntries` 明确截断到 20 条，所以 N 是**已知**的
     * 顶层条目数（与上限的较小值）。写成 `3+` 会把一个确切数字说成下界。
     */
    return d.truncated
      ? `${d.topEntries.length}+ top-level entries`
      : `${d.topEntries.length} top-level entries`
  }
  return d.isDirectory ? `${d.fileCount} entries, ${humanBytes(d.bytes)}` : `file, ${humanBytes(d.bytes)}`
}

/** 把预览结论拼成人看的文本。 */
export function describePreview(
  result: Extract<DeleteResult, { kind: 'preview' }>,
): string {
  const d = result.description
  const top =
    d.topEntries.length > 0
      ? `\n  ${d.topEntries.slice(0, 10).join('\n  ')}${d.truncated ? moreText(d) : ''}`
      : ''
  return (
    `PREVIEW (nothing moved):\n${result.target}\n` +
    `${d.isDirectory ? 'directory' : 'file'}: ${sizeText(d)}${top}\n\n` +
    `classification: ${result.gate.classification}` +
    (result.gate.needsApproval ? ` — will need your approval (${result.gate.reasons.join('; ')})` : ' — moves without asking') +
    '\nwill go into the system recycle bin — restore from your OS Recycle Bin / Trash'
  )
}

/** 将「已移入系统回收站」结果格式化为文本，明确提示需在系统回收站还原。 */
export function describeRecycled(
  result: Extract<DeleteResult, { kind: 'recycled' }>,
): string {
  const d = result.description
  const top =
    d.topEntries.length > 0
      ? `\n  ${d.topEntries.slice(0, 10).join('\n  ')}${d.truncated ? moreText(d) : ''}`
      : ''
  return (
    `moved to the system recycle bin: ${result.target}\n` +
    `  ${d.isDirectory ? 'directory' : 'file'}: ${sizeText(d)}${top}\n` +
    `  Restore it from your OS Recycle Bin / Trash.`
  )
}

/**
 * 硬拒绝判定（单目标与批量路径共享）：禁止删除设备命名空间、盘符根、无法安全解析父路径的目标或插件状态目录自身。
 */
export function hardRefusal(
  target: string,
  stateDir: string,
  realpathFn?: (p: string) => string,
): string | undefined {
  if (isWindowsDeviceNamespace(target)) {
    return `refusing to delete "${target}": Windows device/volume namespace paths cannot be verified safely`
  }
  const realParentTarget = resolveParentRealpathSync(target, realpathFn)
  if (realParentTarget === undefined) {
    return `refusing to delete "${target}": parent path could not be resolved safely`
  }
  const realStateDir = resolveExistingRealpathSync(stateDir, realpathFn)
  if (realStateDir === undefined) {
    return `refusing to delete "${target}": safe zone state directory could not be resolved safely`
  }
  if (isDriveRoot(target) || isDriveRoot(realParentTarget)) {
    return `refusing to trash a filesystem root "${target}"`
  }
  if (
    isInsideStateDir(target, stateDir) ||
    isInsideStateDir(stateDir, target) ||
    isInsideStateDir(realParentTarget, stateDir) ||
    isInsideStateDir(stateDir, realParentTarget) ||
    isInsideStateDir(realParentTarget, realStateDir) ||
    isInsideStateDir(realStateDir, realParentTarget)
  ) {
    return `refusing to delete "${target}": it is the safe zone's own state directory`
  }
  return undefined
}

export interface LegacySafeZoneInfo {
  exists: boolean
  itemsDir: string
  itemCount: number
}

/**
 * 检测历史遗留的安全区目录（`<stateDir>/items/`），防止在纯回收站架构下静默遗忘旧数据。
 */
export function inspectLegacySafeZone(stateDir: string): LegacySafeZoneInfo {
  const itemsDir = path.join(path.resolve(stateDir), 'items')
  try {
    const entries = readdirSync(itemsDir)
    return { exists: entries.length > 0, itemsDir, itemCount: entries.length }
  } catch {
    return { exists: false, itemsDir, itemCount: 0 }
  }
}
