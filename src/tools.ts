/**
 * 模型工具集合（纯系统回收站架构）。
 *
 * 严格遵循 DSH 宿主工具契约（`parameters`、`output: { schema, render }`、`ToolResult { ok, text, error? }`），
 * 提供 4 个工具：
 * - `safe_delete`：单路径 / 多路径 / `root + match` 批量移入系统回收站（支持 preview）
 * - `safe_delete_status`：查看回收站可用性、策略风险、熔断状态、确认阈值与遗留安全区提示
 * - `safe_delete_check`：只读环境与配置自检
 * - `safe_delete_journal`：查看最近的删除/拦截审计日志
 */
import { lstatSync, statSync } from 'node:fs'
import path from 'node:path'

import { appendAudit, appendAuditBatch, journalPath, readAudit } from './audit'
import { classifyPath, type ClassifyEnv } from './classify'
import {
  approvalFailureText,
  approveGate,
  boundReason,
  decideGate,
  deletePath,
  describePreview,
  describeRecycled,
  hardRefusal,
  humanBytes,
  humanThresholdBytes,
  inspectLegacySafeZone,
  permanentRiskOf,
  verifyExecutionTarget,
  type ApprovalOutcome,
  type DeleteContext,
} from './delete-core'
import { createSharedMeasure, describeTarget } from './describe'
import { matchInTree, parseDuration } from './match'
import {
  assessQuota,
  canRecycle,
  moveToSystemRecycleBin,
  recycleBreakerRemainingMs,
  recycleIsTripped,
  recycleManyToSystemBin,
  type PermanentDeleteRisk,
  type QuotaAssessment,
  type RecycleManyOutcome,
  type Recycler,
} from './recycle'
import type { BoundedMeasure, DeleteExecutionSnapshot, TargetDescription } from './types'

export type { ApprovalOutcome }

/** 工具执行结果（DSH 宿主标准契约）。 */
export interface ToolResult {
  ok: boolean
  text: string
  error?: string
}

/** 单个属性的 schema（参数与输出通用）。 */
export interface JsonSchemaProperty {
  type: string
  description?: string
  enum?: string[]
  items?: { type: string; description?: string }
}

/** 手写的 JSON Schema 子集。 */
export interface JsonSchemaSubset {
  type: 'object'
  properties: Record<string, JsonSchemaProperty>
  required: string[]
  additionalProperties: false
}

/** 一个 DSH 工具定义。 */
export interface ToolDefinition {
  name: string
  description: string
  parameters: JsonSchemaSubset
  output: {
    schema: JsonSchemaSubset
    render: (args: Record<string, unknown>, value: ToolResult) => Array<{ type: 'text'; text: string }>
  }
  execute(args: Record<string, unknown>, context?: unknown): Promise<ToolResult>
}

/** 工具依赖（保留可选兼容字段以兼容旧调用方类型，运行时统一走系统回收站）。 */
export interface ToolDeps {
  stateDir: string | (() => string)
  env: ClassifyEnv | (() => ClassifyEnv)
  requestApproval: (reason: string) => Promise<ApprovalOutcome>
  confirmFileCount?: number | (() => number)
  confirmBytes?: number | (() => number)
  /** @deprecated 已移除插件内安全区，仅保留可选类型兼容。 */
  retentionDays?: number | (() => number)
  /** @deprecated 已移除插件内安全区。 */
  autoPrune?: boolean | (() => boolean)
  /** @deprecated 已移除插件内安全区。 */
  crossVolumeCopy?: boolean | (() => boolean)
  recycler?: Recycler
  recyclerMany?: (absPaths: readonly string[]) => RecycleManyOutcome | Promise<RecycleManyOutcome>
  permanentDeleteRisk?: PermanentDeleteRisk | (() => PermanentDeleteRisk)
  assessQuota?: (
    sizeBytes: number,
    options: { sizeIsLowerBound?: boolean; measureBounded?: (limitBytes: number) => BoundedMeasure },
  ) => QuotaAssessment
  makeMeasureBounded?: () => (target: string, limitBytes: number) => BoundedMeasure
  now?: () => number
  executionSnapshot?: (context: unknown) => DeleteExecutionSnapshot | undefined
}

function toJsonSchema(spec: Record<string, JsonSchemaProperty & { required?: boolean }>): JsonSchemaSubset {
  const properties: JsonSchemaSubset['properties'] = {}
  const required: string[] = []
  for (const [key, meta] of Object.entries(spec)) {
    const prop: JsonSchemaProperty = { type: meta.type }
    if (meta.description !== undefined) prop.description = meta.description
    if (meta.enum !== undefined) prop.enum = meta.enum
    if (meta.items !== undefined) prop.items = meta.items
    properties[key] = prop
    if (meta.required === true) required.push(key)
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

const OUTPUT_SCHEMA: JsonSchemaSubset = toJsonSchema({
  ok: { type: 'boolean', description: 'Whether the operation succeeded.', required: true },
  text: { type: 'string', description: 'Human-readable result summary.', required: true },
  error: { type: 'string', description: 'Error detail when ok is false.' },
})

function makeTool(spec: {
  name: string
  description: string
  parameters: JsonSchemaSubset
  execute: (args: Record<string, unknown>, context?: unknown) => Promise<ToolResult>
}): ToolDefinition {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.ok ? value.text : (value.error ?? value.text) }],
    },
    execute: spec.execute,
  }
}

function clampLimit(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 20
  return Math.min(Math.floor(n), 200)
}

function valueOf<T>(value: T | (() => T) | undefined): T | undefined {
  return typeof value === 'function' ? (value as () => T)() : value
}

function resolveDeleteContext(deps: ToolDeps, snapshot?: DeleteExecutionSnapshot): DeleteContext {
  const singleRecycler = deps.recycler
  const batchRecycler = deps.recyclerMany
  const recycler: DeleteContext['recycler'] =
    batchRecycler !== undefined
      ? async (paths) => batchRecycler(paths)
      : singleRecycler !== undefined
        ? async (paths) => {
            const okPaths: string[] = []
            const failPaths: string[] = []
            let lastReason: string | undefined
            for (const p of paths) {
              try {
                const r = singleRecycler(p)
                if (r.ok) okPaths.push(p)
                else {
                  failPaths.push(p)
                  lastReason = r.reason
                }
              } catch (err) {
                failPaths.push(p)
                lastReason = err instanceof Error ? err.message : String(err)
              }
            }
            return failPaths.length === 0
              ? { ok: true, recycled: okPaths.length, succeededPaths: okPaths }
              : { ok: false, recycled: okPaths.length, succeededPaths: okPaths, failedPaths: failPaths, reason: lastReason ?? 'recycle failed' }
          }
        : undefined
  return {
    stateDir: valueOf(deps.stateDir) ?? '',
    env: valueOf(deps.env) as ClassifyEnv,
    confirmFileCount: valueOf(deps.confirmFileCount) ?? 5000,
    confirmBytes: valueOf(deps.confirmBytes) ?? 2 * 1024 ** 3,
    requestApproval: deps.requestApproval,
    now: deps.now ?? (() => Date.now()),
    ...(recycler === undefined ? {} : { recycler }),
    ...(deps.permanentDeleteRisk === undefined ? {} : { permanentDeleteRisk: deps.permanentDeleteRisk }),
    ...(deps.makeMeasureBounded === undefined ? {} : { makeMeasureBounded: deps.makeMeasureBounded }),
    ...(snapshot === undefined ? {} : { executionSnapshot: snapshot }),
  }
}

export function normaliseDeleteTargets(
  args: Record<string, unknown>,
): { kind: 'single'; path: string } | { kind: 'many'; paths: string[] } | { kind: 'match' } | { kind: 'error'; message: string } {
  const hasPath = typeof args['path'] === 'string' && args['path'].trim() !== ''
  const hasPaths = Array.isArray(args['paths'])
  const hasRoot = typeof args['root'] === 'string' && args['root'].trim() !== ''
  const hasPatternOpt =
    args['match'] !== undefined || args['olderThan'] !== undefined || args['exclude'] !== undefined

  const modes = [hasPath, hasPaths, hasRoot].filter(Boolean).length
  if (modes === 0) {
    if (hasPatternOpt) {
      return { kind: 'error', message: 'Pattern options (`match`/`olderThan`/`exclude`) need `root`.' }
    }
    return { kind: 'error', message: 'Provide one of: `path`, `paths`, or `root` (+ optional `match`/`olderThan`/`exclude`).' }
  }
  if (modes > 1) {
    return { kind: 'error', message: '`root` / pattern mode cannot be combined with `path` or `paths`.' }
  }
  if (hasPath) return { kind: 'single', path: (args['path'] as string).trim() }
  if (hasRoot) return { kind: 'match' }

  const rawList = args['paths'] as unknown[]
  const cleaned: string[] = []
  const seen = new Set<string>()
  for (const item of rawList) {
    if (typeof item !== 'string' || item.trim() === '') {
      return { kind: 'error', message: 'Every item in `paths` must be a non-empty string.' }
    }
    const resolved = path.resolve(item.trim())
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (!seen.has(key)) {
      seen.add(key)
      cleaned.push(resolved)
    }
  }
  if (cleaned.length === 0) return { kind: 'error', message: '`paths` must not be empty.' }
  if (cleaned.length === 1) return { kind: 'single', path: cleaned[0] as string }
  return { kind: 'many', paths: cleaned }
}

export function resolveMatchedTargets(
  args: Record<string, unknown>,
  now?: number,
): { paths: string[]; scanned: number; truncated: boolean } | { error: string } {
  const root = typeof args['root'] === 'string' ? args['root'].trim() : ''
  if (root === '') return { error: '`root` must be a non-empty directory path.' }
  const resolvedRoot = path.resolve(root)
  let rootStat
  try {
    rootStat = statSync(resolvedRoot, { throwIfNoEntry: false })
  } catch (err) {
    return {
      error: `cannot inspect target ${resolvedRoot}: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  if (rootStat !== undefined && !rootStat.isDirectory()) {
    return { error: `root must be a directory, not a file: ${resolvedRoot}` }
  }
  const match = typeof args['match'] === 'string' ? args['match'].trim() : undefined
  const olderThanRaw = typeof args['olderThan'] === 'string' ? args['olderThan'].trim() : undefined
  const olderThanMs = olderThanRaw === undefined || olderThanRaw === '' ? undefined : parseDuration(olderThanRaw)
  if (olderThanRaw !== undefined && olderThanRaw !== '' && olderThanMs === undefined) {
    return { error: `cannot parse olderThan duration "${olderThanRaw}" (examples: "30m", "6h", "7d").` }
  }
  const excludeRaw = args['exclude']
  let exclude: string[] | undefined
  if (excludeRaw !== undefined) {
    if (!Array.isArray(excludeRaw)) {
      return { error: '`exclude` must be an array of non-empty glob strings.' }
    }
    if (excludeRaw.some((x) => typeof x !== 'string' || x.trim() === '')) {
      return { error: '`exclude` entries must be non-empty glob strings.' }
    }
    exclude = excludeRaw as string[]
  }
  return matchInTree({
    root,
    ...(match === undefined || match === '' ? {} : { pattern: match }),
    ...(olderThanMs === undefined ? {} : { olderThanMs }),
    ...(exclude === undefined ? {} : { exclude }),
    ...(now === undefined ? {} : { now }),
  })
}

async function deleteMany(
  targets: string[],
  preview: boolean,
  reason: string | undefined,
  deps: ToolDeps,
  snapshot: DeleteExecutionSnapshot | undefined,
): Promise<ToolResult> {
  const ctx = resolveDeleteContext(deps, snapshot)

  const refused: string[] = []
  const valid: Array<{ target: string; classification: ReturnType<typeof classifyPath>; description: TargetDescription }> = []
  // 预览模式同样不做全量递归统计，避免批量 preview 遍历巨型目录
  const needsStats = !preview && (ctx.confirmFileCount > 0 || ctx.confirmBytes > 0)
  let totalFiles = 0
  let totalBytes = 0
  let anyTruncated = false
  let hasProtectedZone = false
  let hasConfirmZone = false

  for (const rawTarget of targets) {
    const target = path.resolve(rawTarget)
    const hard = hardRefusal(target, ctx.stateDir)
    if (hard !== undefined) {
      refused.push(hard)
      continue
    }
    let st
    try {
      st = lstatSync(target, { throwIfNoEntry: false })
    } catch (err) {
      refused.push(`cannot inspect target ${target}: ${err instanceof Error ? err.message : String(err)}`)
      continue
    }
    if (st === undefined) {
      refused.push(`not found: ${target}`)
      continue
    }
    const description: TargetDescription = describeTarget(target, needsStats ? {} : { stats: false })
    const classification = decideGate(target, description, ctx).classification
    totalFiles += description.fileCount
    totalBytes += description.bytes
    if (description.truncated || description.statsIncomplete === true) anyTruncated = true
    if (classification === 'protected') hasProtectedZone = true
    else if (classification === 'confirm') hasConfirmZone = true
    valid.push({ target, classification, description })
  }

  if (preview) {
    const lines = [
      `PREVIEW: batch delete to system recycle bin: ${valid.length} valid, ${refused.length} refused`,
      `  total scope: ${totalFiles}${anyTruncated ? '+' : ''} entries, ${humanBytes(totalBytes)}`,
    ]
    for (const item of valid.slice(0, 20)) lines.push(`  + [${item.classification}] ${item.target}`)
    if (valid.length > 20) lines.push(`  … and ${valid.length - 20} more`)
    for (const msg of refused.slice(0, 10)) lines.push(`  ! ${msg}`)
    return { ok: true, text: lines.join('\n') }
  }

  if (refused.length > 0 && valid.length === 0) {
    const text = `Refused all ${refused.length} target(s):\n${refused.map((r) => `  - ${r}`).join('\n')}`
    return { ok: false, text, error: text }
  }

  if (snapshot !== undefined) {
    for (const item of valid) {
      const mismatch = verifyExecutionTarget(ctx, item.target, item.description)
      if (mismatch !== undefined) {
        appendAudit(ctx.stateDir, { event: 'deny', target: item.target, detail: mismatch })
        return { ok: false, text: mismatch, error: mismatch }
      }
    }
  }

  // hasProtectedZone / hasConfirmZone 已在首轮遍历中同步归集，省去两次额外扫描。
  const countExceeded = ctx.confirmFileCount > 0 && totalFiles > ctx.confirmFileCount
  const bytesExceeded = ctx.confirmBytes > 0 && totalBytes > ctx.confirmBytes
  const gateReasons: string[] = []
  if (hasProtectedZone) gateReasons.push('includes protected path(s)')
  if (hasConfirmZone) gateReasons.push('includes path(s) outside workspace')
  if (countExceeded) gateReasons.push(`${totalFiles} entries exceeds confirmFileCount (${ctx.confirmFileCount})`)
  if (bytesExceeded) gateReasons.push(`${humanBytes(totalBytes)} exceeds confirmBytes (${humanThresholdBytes(ctx.confirmBytes)})`)
  if (anyTruncated && (ctx.confirmFileCount > 0 || ctx.confirmBytes > 0)) {
    gateReasons.push('target tree count was truncated')
  }

  const risks: string[] = []
  const permRisk = permanentRiskOf(ctx)
  const permStatus = permRisk?.status ?? (permRisk?.risky === true ? 'risky' : 'safe')
  if (permStatus !== 'safe') {
    risks.push(`recycle-bin permanent-delete risk (${permStatus}): ${permRisk?.reason ?? 'policy risk'}`)
  }

  let snapshotQuotaWithin: Set<string> | undefined
  if (snapshot !== undefined && deps.assessQuota === undefined) {
    snapshotQuotaWithin = new Set<string>()
    for (const snap of snapshot.targets) {
      if (snap.quotaWithin === true) {
        snapshotQuotaWithin.add(process.platform === 'win32' ? snap.target.toLowerCase() : snap.target)
      }
    }
  }
  let measure: ((target: string, limitBytes: number) => ReturnType<ReturnType<typeof createSharedMeasure>>) | undefined
  const quotaChecker = deps.assessQuota ?? assessQuota
  for (const item of valid) {
    const quotaKey = process.platform === 'win32' ? item.target.toLowerCase() : item.target
    if (snapshotQuotaWithin?.has(quotaKey)) continue
    const quota = quotaChecker(item.description.bytes, {
      sizeIsLowerBound: item.description.statsOmitted === true || item.description.truncated,
      measureBounded: (limitBytes) => {
        measure ??= (ctx.makeMeasureBounded ?? createSharedMeasure)()
        return measure(item.target, limitBytes)
      },
    })
    if (quota.status !== 'within') {
      risks.push(`${item.target}: quota ${quota.status} (${quota.reason})`)
    }
  }

  if (gateReasons.length > 0 || risks.length > 0) {
    const alreadyApproved =
      snapshot !== undefined &&
      (gateReasons.length === 0 || snapshot.gateApproved) &&
      (risks.length === 0 || snapshot.recycleRiskApproved)
    if (!alreadyApproved) {
      // 有调用级审批快照但出现了未批准的新门禁或新回收站风险：严禁调用恒放行桩，直接 fail-closed 拒绝
      if (snapshot !== undefined) {
        const detail = approvalFailureText('rejected', `${valid.length} target(s)`, true)
        const msg = `batch delete of ${valid.length} item(s) was not approved: ${detail}`
        appendAudit(ctx.stateDir, { event: 'deny', detail: msg })
        return { ok: false, text: msg, error: msg }
      }
      const prompt = [
        `Move ${valid.length} item(s) to system recycle bin (${totalFiles}${anyTruncated ? '+' : ''} entries, ${humanBytes(totalBytes)})`,
        ...gateReasons.map((r) => `Gate: ${r}`),
        ...risks.slice(0, 5).map((r) => `Risk: ${r}`),
      ].join('\n')
      const outcome = await approveGate(ctx, prompt)
      if (outcome !== 'allowed-once') {
        const detail = approvalFailureText(outcome, `${valid.length} target(s)`, false)
        const msg = `batch delete of ${valid.length} item(s) was not approved: ${detail}`
        appendAudit(ctx.stateDir, { event: 'deny', detail: msg })
        return { ok: false, text: msg, error: msg }
      }
    }
  }

  const pathsToRecycle = valid.map((v) => v.target)
  const batchRecycler = deps.recyclerMany ?? recycleManyToSystemBin
  let outcome: RecycleManyOutcome
  try {
    outcome = await batchRecycler(pathsToRecycle)
  } catch (err) {
    outcome = {
      ok: false,
      recycled: 0,
      failedPaths: [...pathsToRecycle],
      reason: err instanceof Error ? err.message : String(err),
    }
  }
  if (!outcome.ok && outcome.unsupported === true && deps.recyclerMany === undefined) {
    const singleRecycler = deps.recycler ?? moveToSystemRecycleBin
    const okList: string[] = []
    const failList: string[] = []
    let lastErr: string | undefined
    for (const p of pathsToRecycle) {
      try {
        const r = singleRecycler(p)
        if (r.ok) okList.push(p)
        else {
          failList.push(p)
          lastErr = r.reason
        }
      } catch (err) {
        failList.push(p)
        lastErr = err instanceof Error ? err.message : String(err)
      }
    }
    outcome = failList.length === 0
      ? { ok: true, recycled: okList.length, succeededPaths: okList }
      : { ok: false, recycled: okList.length, succeededPaths: okList, failedPaths: failList, reason: lastErr ?? 'recycle failed' }
  }

  const isWin = process.platform === 'win32'
  const succeededSet =
    outcome.succeededPaths !== undefined && outcome.succeededPaths.length > 0
      ? new Set(outcome.succeededPaths.map((p) => (isWin ? p.toLowerCase() : p)))
      : undefined
  const failedSet =
    outcome.failedPaths !== undefined && outcome.failedPaths.length > 0
      ? new Set(outcome.failedPaths.map((p) => (isWin ? p.toLowerCase() : p)))
      : undefined

  const succeeded: string[] = []
  const failed: string[] = []
  const unknown: string[] = []

  for (const target of pathsToRecycle) {
    const key = isWin ? target.toLowerCase() : target
    if (succeededSet?.has(key)) succeeded.push(target)
    else if (failedSet?.has(key) || (!outcome.ok && outcome.notAttempted === true)) failed.push(target)
    else if (outcome.ok && outcome.succeededPaths === undefined && outcome.failedPaths === undefined) succeeded.push(target)
    else unknown.push(target)
  }

  const safeReason = boundReason(reason)
  if (succeeded.length > 0) {
    appendAuditBatch(
      ctx.stateDir,
      succeeded.map((target) => ({
        event: 'delete' as const,
        target,
        detail: `recycle-bin${safeReason === undefined ? '' : ` | ${safeReason}`}`,
      })),
    )
  }

  const lines: string[] = []
  if (succeeded.length > 0) {
    lines.push(`Moved ${succeeded.length} item(s) to system recycle bin.`)
  }
  if (failed.length > 0) {
    lines.push(
      `Failed to recycle ${failed.length} item(s) (kept untouched, never permanently deleted): ${
        !outcome.ok ? (outcome.reason ?? 'recycle bin failed') : 'partial recycle failure'
      }`,
    )
    for (const f of failed.slice(0, 10)) lines.push(`  - ${f}`)
  }
  if (unknown.length > 0) {
    lines.push(`⚠ ${unknown.length} item(s) have unverified status after batch recycle:`)
    for (const u of unknown.slice(0, 10)) lines.push(`  ? ${u}`)
  }
  if (refused.length > 0) {
    lines.push(`Refused ${refused.length} protected/missing target(s):`)
    for (const r of refused.slice(0, 10)) lines.push(`  ! ${r}`)
  }

  const text = lines.join('\n')
  const isError = failed.length > 0 || unknown.length > 0 || (succeeded.length === 0 && refused.length > 0)
  return isError ? { ok: false, text, error: text } : { ok: true, text }
}

export function createTools(deps: ToolDeps): ToolDefinition[] {
  const safeDelete = makeTool({
    name: 'safe_delete',
    description: 'Move files or directories to the system recycle bin (never permanently deletes on failure).',
    parameters: toJsonSchema({
      path: { type: 'string', description: 'Single file/dir path.' },
      paths: { type: 'array', items: { type: 'string' }, description: 'Batch list of paths.' },
      root: { type: 'string', description: 'Base dir for pattern delete (root itself is kept).' },
      match: { type: 'string', description: 'Glob relative to root (*, **, ?, {a,b}).' },
      olderThan: { type: 'string', description: 'Min age filter (e.g. "30m", "6h", "7d").' },
      exclude: { type: 'array', items: { type: 'string' }, description: 'Globs relative to root to exclude.' },
      preview: { type: 'boolean', description: 'Dry-run without deleting.' },
      reason: { type: 'string', description: 'Short audit log reason.' },
    }),
    execute: async (args, execution) => {
      const targetSpec = normaliseDeleteTargets(args)
      if (targetSpec.kind === 'error') {
        return { ok: false, text: targetSpec.message, error: targetSpec.message }
      }

      const preview = args['preview'] === true
      const reason = typeof args['reason'] === 'string' ? args['reason'] : undefined
      const snapshot = deps.executionSnapshot?.(execution)

      if (!preview && snapshot !== undefined) {
        if (snapshot.consumed === true) {
          const msg = 'approval snapshot was already consumed; request a fresh approval.'
          return { ok: false, text: msg, error: msg }
        }
        snapshot.consumed = true
      }

      if (targetSpec.kind === 'single') {
        const ctx = resolveDeleteContext(deps, snapshot)
        const result = await deletePath(
          {
            path: targetSpec.path,
            preview,
            ...(reason === undefined ? {} : { reason }),
          },
          ctx,
        )
        if (!result.ok) return { ok: false, text: result.error, error: result.error }
        if (result.kind === 'preview') return { ok: true, text: describePreview(result) }
        return { ok: true, text: describeRecycled(result) }
      }

      if (targetSpec.kind === 'many') {
        return deleteMany(targetSpec.paths, preview, reason, deps, snapshot)
      }

      if (!preview && snapshot?.pattern === true) {
        const curRoot = path.resolve(typeof args['root'] === 'string' ? args['root'].trim() : '')
        const curMatch =
          typeof args['match'] === 'string' && args['match'].trim() !== '' ? args['match'].trim() : undefined
        const curOlderThan =
          typeof args['olderThan'] === 'string' && args['olderThan'].trim() !== ''
            ? args['olderThan'].trim()
            : undefined
        const curExclude = Array.isArray(args['exclude'])
          ? args['exclude'].filter((x): x is string => typeof x === 'string')
          : undefined
        const sameExclude =
          (snapshot.exclude === undefined && curExclude === undefined) ||
          (snapshot.exclude !== undefined &&
            curExclude !== undefined &&
            snapshot.exclude.length === curExclude.length &&
            snapshot.exclude.every((v, i) => v === curExclude[i]))
        if (
          snapshot.rootPath !== curRoot ||
          snapshot.match !== curMatch ||
          snapshot.olderThan !== curOlderThan ||
          !sameExclude
        ) {
          const msg = 'pattern selector changed after approval; re-approval required.'
          return { ok: false, text: msg, error: msg }
        }
        let curRootStat
        try {
          curRootStat = lstatSync(curRoot, { throwIfNoEntry: false })
        } catch {
          curRootStat = undefined
        }
        if (snapshot.rootExisted === false && curRootStat !== undefined) {
          const msg = 'pattern root did not exist at approval time and changed afterwards (snapshot mismatch).'
          return { ok: false, text: msg, error: msg }
        }
        if (snapshot.root !== undefined) {
          if (
            curRootStat === undefined ||
            curRootStat.dev !== snapshot.root.dev ||
            curRootStat.ino !== snapshot.root.ino ||
            curRootStat.isSymbolicLink() !== snapshot.root.isSymbolicLink ||
            curRootStat.isDirectory() !== snapshot.root.isDirectory
          ) {
            const msg = 'pattern root changed after approval (snapshot mismatch).'
            return { ok: false, text: msg, error: msg }
          }
        }
      }

      const matched = resolveMatchedTargets(args, deps.now?.())
      if ('error' in matched) return { ok: false, text: matched.error, error: matched.error }
      if (matched.paths.length === 0) {
        const msg = `no files matched (scanned ${matched.scanned}${matched.truncated ? ', truncated' : ''}).`
        return { ok: false, text: msg, error: msg }
      }
      return deleteMany(matched.paths, preview, reason, deps, snapshot)
    },
  })

  const safeDeleteStatus = makeTool({
    name: 'safe_delete_status',
    description: 'Show recycle-bin status, policy risk, breaker state, and thresholds.',
    parameters: toJsonSchema({}),
    execute: async () => {
      const ctx = resolveDeleteContext(deps)
      const perm = permanentRiskOf(ctx)
      const tripped = recycleIsTripped()
      const legacy = inspectLegacySafeZone(ctx.stateDir)
      const lines = [
        'destination: system recycle bin',
        `platform recycler: ${canRecycle() ? 'available' : 'unavailable'} (${process.platform})`,
        `permanent-delete policy: ${perm?.status ?? 'safe'}${perm?.reason === undefined ? '' : ` (${perm.reason})`}`,
        `recycle circuit breaker: ${tripped ? `OPEN (cooldown ${Math.ceil(recycleBreakerRemainingMs() / 1000)}s)` : 'closed'}`,
        `confirmFileCount: ${ctx.confirmFileCount === 0 ? 'disabled' : ctx.confirmFileCount}`,
        `confirmBytes: ${ctx.confirmBytes === 0 ? 'disabled' : humanThresholdBytes(ctx.confirmBytes)}`,
        `audit journal: ${journalPath(ctx.stateDir)}`,
      ]
      if (legacy.exists) {
        lines.push(
          `⚠ legacy safe-zone data detected: ${legacy.itemCount} item(s) still remain in ${legacy.itemsDir}. ` +
            'They were NOT deleted; inspect and recover or remove them manually.',
        )
      }
      return { ok: true, text: lines.join('\n') }
    },
  })

  const safeDeleteCheck = makeTool({
    name: 'safe_delete_check',
    description: 'Read-only health check of paths and recycle-bin readiness.',
    parameters: toJsonSchema({}),
    execute: async () => {
      const ctx = resolveDeleteContext(deps)
      return { ok: true, text: checkComposition(ctx.env, ctx.stateDir) }
    },
  })

  const safeDeleteJournal = makeTool({
    name: 'safe_delete_journal',
    description: 'Read recent delete/block audit records (newest first).',
    parameters: toJsonSchema({
      limit: { type: 'number', description: 'Max records (default 20, max 200).' },
    }),
    execute: async (args) => {
      const stateDir = valueOf(deps.stateDir) ?? ''
      const records = readAudit(stateDir, clampLimit(args['limit']))
      if (records.length === 0) return { ok: true, text: 'Audit journal is empty.' }
      const lines = records.map((r) => {
        const target = r.target === undefined ? '' : ` ${r.target}`
        const detail = r.detail === undefined ? '' : ` — ${r.detail}`
        return `${r.at} [${r.event}]${target}${detail}`
      })
      return { ok: true, text: lines.join('\n') }
    },
  })

  return [safeDelete, safeDeleteStatus, safeDeleteCheck, safeDeleteJournal]
}

export function checkComposition(env: ClassifyEnv, stateDir?: string): string {
  const lines = [
    `platform: ${process.platform}`,
    `workdir: ${env.workdir}`,
    `home: ${env.home}`,
    `dshHome: ${env.dshHome}`,
    `recycler available: ${canRecycle() ? 'yes' : 'no'}`,
    `recycle breaker: ${recycleIsTripped() ? 'tripped' : 'closed'}`,
  ]
  if (stateDir !== undefined && stateDir !== '') {
    const legacy = inspectLegacySafeZone(stateDir)
    if (legacy.exists) {
      lines.push(`legacy safe-zone items: ${legacy.itemCount} leftover item(s) in ${legacy.itemsDir}`)
    }
  }
  return lines.join('\n')
}

export { journalPath, readAudit } from './audit'
export { deletePath, describePreview, describeRecycled, humanBytes, inspectLegacySafeZone } from './delete-core'
export { createSharedMeasure } from './describe'
export { canRecycle, detectPermanentDeleteRisk, moveToSystemRecycleBin, recycleIsTripped } from './recycle'
