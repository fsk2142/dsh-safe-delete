/**
 * DeepSeek Harness 安全删除插件入口（v3.0.0 纯回收站架构）。
 *
 * - 拦截裸 shell / run_code / terminal_send 中的删除命令，引导改用 `safe_delete`；
 * - 拦截对 DSH 启动关键文件（profile 清单、补丁层、lockfile、node_modules）的写入；
 * - `safe_delete` 统一将目标移入系统回收站，配合路径分级、条目/大小确认阈值、
 *   回收站永久删除策略与配额三态检查，以及调用级 WeakMap TOCTOU 快照校验；
 * - 启动及状态查询时检测 v2.x 遗留安全区目录（`<stateDir>/items/`），绝不静默丢弃旧数据。
 */
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { appendAudit } from './audit'
import { classifyPath, resolveParentRealpathSync, type ClassifyEnv } from './classify'
import { parseCommand } from './command'
import { runCommand } from './commands'
import { Config, unwrapConfig, type SafeDeleteConfig as SchemaConfig } from './config'
import {
  type ApprovalOutcome,
  captureTargetSnapshot,
  decideGate,
  deletePath,
  describePreview,
  describeRecycled,
  hardRefusal,
  humanBytes,
  inspectLegacySafeZone,
} from './delete-core'
import { createSharedMeasure, describeTarget } from './describe'
import { appliesStop, recordDenial, stopClause } from './escalate'
import {
  assessQuota,
  canRecycle,
  createPermanentDeleteRiskProvider,
  detectPermanentDeleteRisk,
  recycleBreakerCooldownMs,
  recycleIsTripped,
  type PermanentDeleteRisk,
  type QuotaAssessment,
} from './recycle'
import { createTools, normaliseDeleteTargets, resolveMatchedTargets, type ToolDefinition } from './tools'
import type { DeleteExecutionSnapshot, DeleteTargetSnapshot, TargetDescription } from './types'

export { Config }
export const name = 'dsh-safe-delete'
export const inject = ['tools', 'systemPrompt']

const PLUGIN_NAMESPACE = 'dsh-safe-delete'
const DEFAULT_CONFIRM_FILES = 5000
const DEFAULT_CONFIRM_BYTES = 2 * 1024 * 1024 * 1024

const SHELL_TOOLS: Record<string, 'command' | 'code' | 'text'> = {
  bash: 'command',
  pwsh: 'command',
  powershell: 'command',
  shell: 'command',
  run_command: 'command',
  run_code: 'code',
  terminal_send: 'text',
}

const WRITE_TOOLS = new Set([
  'write',
  'edit',
  'write_file',
  'edit_file',
  'create_file',
  'replace_file',
  'str_replace_editor',
  'apply_patch',
])

export type SafeDeleteConfig = Partial<SchemaConfig> & Record<string, unknown>

export interface PluginContext {
  get?: (service: string) => unknown
  on?: (event: string, listener: (...args: unknown[]) => unknown) => () => void
  effect?: (fn: () => unknown) => () => void
  inject?: (deps: string[], callback: (ctx: PluginContext) => unknown) => unknown
}

interface ToolExecution {
  name?: string
  arguments?: Record<string, unknown> | null
  agent?: { session?: unknown }
  session?: unknown
}

interface CommandRegistry {
  register?: (spec: {
    name: string
    description: string
    input?: { hint: string }
    handler: (payload: { rawInput: string }) => Promise<{ kind: 'success' | 'error'; text: string }>
  }) => unknown
}

const executionSnapshots = new WeakMap<object, DeleteExecutionSnapshot>()

function resolveDshHome(home: string = os.homedir()): string {
  const env = process.env['DSH_HOME']
  return env !== undefined && env !== '' ? path.resolve(env) : path.join(home, '.dsh')
}

function readNum(raw: unknown, fallback: number): number {
  const value =
    raw !== null && typeof raw === 'object' && typeof (raw as { get?: unknown }).get === 'function'
      ? (raw as { get(): unknown }).get()
      : raw
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

function readBool(raw: unknown, fallback: boolean): boolean {
  const value =
    raw !== null && typeof raw === 'object' && typeof (raw as { get?: unknown }).get === 'function'
      ? (raw as { get(): unknown }).get()
      : raw
  return typeof value === 'boolean' ? value : fallback
}

function readStr(raw: unknown, fallback: string): string {
  const value =
    raw !== null && typeof raw === 'object' && typeof (raw as { get?: unknown }).get === 'function'
      ? (raw as { get(): unknown }).get()
      : raw
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

function writeTargetOf(toolName: string, args: Record<string, unknown> | undefined): string | null {
  if (!WRITE_TOOLS.has(toolName) || args === undefined) return null
  if (toolName === 'str_replace_editor') {
    const cmd = typeof args['command'] === 'string' ? args['command'].toLowerCase() : ''
    if (cmd === 'view') return null
  }
  const candidate =
    (typeof args['file_path'] === 'string' && args['file_path']) ||
    (typeof args['path'] === 'string' && args['path']) ||
    (typeof args['target_file'] === 'string' && args['target_file']) ||
    ''
  return candidate.trim() === '' ? null : candidate.trim()
}

function commandFingerprint(text: string): string {
  return createHash('sha256').update(text.trim()).digest('hex').slice(0, 12)
}

export function buildInterceptReason(input: {
  toolName: string
  target: string | null
  confidence: 'identified' | 'unverifiable'
  count: number
}): string {
  const base =
    input.confidence === 'identified'
      ? `Blocked direct deletion via ${input.toolName}${input.target === null ? '' : ` (${input.target})`}. Use the \`safe_delete\` tool instead so deletions go to the system recycle bin with protection checks.`
      : `Command via ${input.toolName} could not be statically verified as non-destructive; user approval is required.`
  return appliesStop(input.target ?? `${input.toolName}:${input.confidence}`)
    ? `${base}${stopClause(input.count)}`
    : base
}

export function decideHookRisk(input: {
  targets: readonly string[]
  permRisk: PermanentDeleteRisk
  quotas: ReadonlyArray<{ target: string; quota: QuotaAssessment }>
  gateReasons: readonly string[]
}): { needsApproval: boolean; hasRecycleRisk: boolean; reasons: string[] } {
  const reasons: string[] = [...input.gateReasons]
  let hasRecycleRisk = false

  if (input.permRisk.status === 'risky' || input.permRisk.status === 'unknown') {
    hasRecycleRisk = true
    reasons.push(`recycle-bin permanent-delete policy is ${input.permRisk.status}: ${input.permRisk.reason}`)
  }

  const flagged = input.quotas.filter((q) => q.quota.status !== 'within')
  if (flagged.length > 0) {
    hasRecycleRisk = true
    const detail = [...new Set(flagged.map((e) => (e.quota.status === 'within' ? '' : e.quota.reason)))]
      .filter(Boolean)
      .slice(0, 3)
      .join('; ')
    reasons.push(`recycle-bin quota risk on ${flagged.length} target(s): ${detail}`)
  }

  return {
    needsApproval: reasons.length > 0,
    hasRecycleRisk,
    reasons,
  }
}

export function apply(ctx: PluginContext, config: SafeDeleteConfig = {}): void {
  if (ctx === null || ctx === undefined || typeof ctx !== 'object') return
  const cfg: SafeDeleteConfig = config !== null && typeof config === 'object' ? config : {}

  const safeGet = (service: string): unknown => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(service) : undefined
    } catch {
      return undefined
    }
  }

  const homeOf = (): string => readStr(cfg['homeDir'], os.homedir())
  const dshHomeOf = (): string => resolveDshHome(homeOf())
  const stateDir = (): string => {
    const configured = readStr(cfg['stateDir'], '')
    return configured !== '' ? path.resolve(configured) : path.join(dshHomeOf(), '.dsh-safe-delete')
  }
  const confirmFileCount = (): number => readNum(cfg['confirmFileCount'], DEFAULT_CONFIRM_FILES)
  const confirmBytes = (): number => readNum(cfg['confirmBytes'], DEFAULT_CONFIRM_BYTES)
  const blockShellDeletes = readBool(cfg['blockShellDeletes'], true)
  const blockProtectedWrites = readBool(cfg['blockProtectedWrites'], true)

  const envOf = (): ClassifyEnv => {
    const home = homeOf()
    return {
      home,
      workdir: process.cwd(),
      dshHome: resolveDshHome(home),
      safeZoneDir: stateDir(),
    }
  }

  const logger = (safeGet('logger') ?? (ctx as { logger?: { warn?: (msg: string, cause?: unknown) => void } }).logger) as
    | { warn?: (msg: string, cause?: unknown) => void }
    | undefined

  const approvalPolicy = (session: unknown): 'ask' | 'never' | 'absent' => {
    const approval = safeGet('approval') as
      | { effectivePolicy?: (session: unknown) => unknown; overrideOf?: (session: unknown) => unknown }
      | undefined
    if (approval === undefined || approval === null) return 'absent'
    try {
      const policy = approval.effectivePolicy?.(session)
      if (policy === 'ask' || policy === 'never') return policy
      const override = approval.overrideOf?.(session)
      if (override === 'ask' || override === 'never') return override
    } catch {
      /* 取不到就按保守判断 */
    }
    return 'ask'
  }

  // 启动时提醒 v2.x 遗留安全区目录（只提醒，不自动删除）
  try {
    const legacyAtBoot = inspectLegacySafeZone(stateDir())
    if (legacyAtBoot.exists) {
      logger?.warn?.(
        `[dsh-safe-delete] Detected ${legacyAtBoot.itemCount} leftover v2.x safe-zone item(s) in ${legacyAtBoot.itemsDir}. ` +
          'v3.0.0 uses the system recycle bin directly; legacy items were kept untouched for manual recovery or cleanup.',
      )
    }
  } catch {
    /* 启动检查不阻断插件加载 */
  }

  const riskProvider = createPermanentDeleteRiskProvider({
    detect: detectPermanentDeleteRisk,
  })

  const requestApproval = async (): Promise<ApprovalOutcome> => 'allowed-once'

  const tools = createTools({
    stateDir,
    env: envOf,
    confirmFileCount,
    confirmBytes,
    permanentDeleteRisk: () => riskProvider(),
    makeMeasureBounded: () => createSharedMeasure(),
    requestApproval,
    executionSnapshot: (execution) => (execution === undefined || typeof execution !== 'object' || execution === null ? undefined : executionSnapshots.get(execution)),
  })

  const toolsService = safeGet('tools') as { register?: (tool: ToolDefinition) => (() => void) | void } | undefined
  if (typeof toolsService?.register === 'function') {
    for (const tool of tools) {
      try {
        toolsService.register(tool)
      } catch (error) {
        logger?.warn?.(
          `[dsh-safe-delete] failed to register tool ${tool.name}: ${error instanceof Error ? error.message : String(error)}`,
          error,
        )
      }
    }
  }

  const promptService = safeGet('systemPrompt') as
    | { section?: (spec: { name: string; order?: number; text: string }) => unknown }
    | undefined
  if (typeof promptService?.section === 'function') {
    try {
      promptService.section({
      name: 'dsh-safe-delete:policy',
      order: 200,
      text: [
        'Deleting files: use `safe_delete`, never the shell.',
        '- Unsure about a path? Call `safe_delete` with `preview: true` first — it reports size, entry count and danger level without changing anything.',
        '- Pass `paths: [...]` to delete several items in one call; a batch needs one approval, not one each.',
        '- Blocked shell deletes: do NOT retry, switch tools, or rename/encode around it. If an approval is rejected, ask the user what they want instead of looking for another route.',
        '- Deleted items go directly to the system recycle bin: restore them from your OS Recycle Bin / Trash.',
      ].join('\n'),
      })
    } catch (error) {
      logger?.warn?.(
        `[dsh-safe-delete] failed to register systemPrompt section: ${error instanceof Error ? error.message : String(error)}`,
        error,
      )
    }
  }

  const hostLocale = (): string | undefined => {
    try {
      const settings = safeGet('settings') as { describe?: () => unknown } | undefined
      const described = settings?.describe?.()
      const rows = Array.isArray(described)
        ? described
        : (described as { namespaces?: unknown } | undefined)?.namespaces
      if (!Array.isArray(rows)) return undefined
      for (const row of rows) {
        if (row === null || typeof row !== 'object') continue
        const record = row as Record<string, unknown>
        const ns = typeof record['ns'] === 'string' ? record['ns'] : record['id']
        if (ns !== 'locale') continue
        const value = record['value']
        if (value !== null && typeof value === 'object') {
          const pref = (value as Record<string, unknown>)['preference']
          if (typeof pref === 'string') return pref
        }
      }
    } catch {
      /* 读不到就回退默认中文 */
    }
    return undefined
  }

  const attachCommand = (registry: CommandRegistry | undefined): void => {
    if (typeof registry?.register !== 'function') return
    registry.register({
      name: 'safe-delete',
      description: '安全删除：把文件移入系统回收站，或查看状态与配置（无参数看用法）',
      input: { hint: '<路径> | config | status' },
      handler: async ({ rawInput }) =>
        runCommand(
          rawInput,
          {
            delete: async (targetPath, options, execCtx) => {
              const result = await deletePath(
                { path: targetPath, preview: options.preview },
                {
                  stateDir: stateDir(),
                  env: envOf(),
                  confirmFileCount: confirmFileCount(),
                  confirmBytes: confirmBytes(),
                  now: () => Date.now(),
                  permanentDeleteRisk: execCtx?.permanentDeleteRisk ?? (() => riskProvider()),
                  makeMeasureBounded: () => createSharedMeasure(),
                  // 斜杠命令不经过 tools/pre-execute 钩子，也没有独立的审批弹窗通道：
                  // 凡是需要审批的目标（危险路径、超阈值、永久删除风险或配额风险）必须 fail-closed 返回 unavailable。
                  requestApproval: async () => 'unavailable',
                },
              )
              if (!result.ok) return { ok: false, text: result.error }
              if (result.kind === 'preview') return { ok: true, text: describePreview(result) }
              return { ok: true, text: describeRecycled(result) }
            },
            readConfig: async () => unwrapConfig(cfg as unknown as SchemaConfig),
            writeConfig: async (key, value) => {
              const settings = safeGet('settings') as
                | { mutate?: (ns: string, ops: unknown[]) => Promise<{ ok?: boolean; error?: string }> }
                | undefined
              if (typeof settings?.mutate !== 'function') {
                return { ok: false, error: 'host settings service is unavailable' }
              }
              try {
                const res = await settings.mutate(PLUGIN_NAMESPACE, [{ op: 'set', path: [key], value }])
                return res?.ok === false ? { ok: false, error: res.error ?? 'rejected by host' } : { ok: true }
              } catch (error) {
                return { ok: false, error: error instanceof Error ? error.message : String(error) }
              }
            },
            status: async () => {
              const perm = riskProvider()
              const tripped = recycleIsTripped()
              const legacy = inspectLegacySafeZone(stateDir())
              const lines = [
                '去向：系统回收站（v3.0.0 已移除插件安全区）',
                `平台回收站：${canRecycle() ? '可用' : '不可用'}（${process.platform}）`,
                `永久删除策略检查：${perm.status}${perm.reason === undefined ? '' : `（${perm.reason}）`}`,
                `回收站熔断器：${tripped ? `已熔断（冷却剩余约 ${Math.ceil(recycleBreakerCooldownMs() / 1000)} 秒）` : '正常'}`,
                `条目数确认阈值：${confirmFileCount() === 0 ? '关闭' : `${confirmFileCount()} 条`}`,
                `大小确认阈值：${confirmBytes() === 0 ? '关闭' : humanBytes(confirmBytes())}`,
              ]
              if (legacy.exists) {
                lines.push(
                  `⚠ 检测到 v2.x 遗留安全区目录：${legacy.itemsDir}（共 ${legacy.itemCount} 项），插件未删除这些旧文件，请手动检查取回或清理。`,
                )
              }
              return lines.join('\n')
            },
          },
          {
            permanentDeleteRisk: () => riskProvider(),
            locale: hostLocale(),
          },
        ),
    })
  }
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['commands'], (scoped) => attachCommand((scoped as { commands?: CommandRegistry }).commands))
    } catch {
      attachCommand((safeGet('commands') as CommandRegistry | undefined) ?? (ctx as { commands?: CommandRegistry }).commands)
    }
  } else {
    attachCommand((safeGet('commands') as CommandRegistry | undefined) ?? (ctx as { commands?: CommandRegistry }).commands)
  }

  try {
  ctx.on?.('tools/pre-execute', async (rawExec: unknown, rawNext: unknown) => {
    const next = typeof rawNext === 'function' ? (rawNext as () => Promise<unknown>) : async () => ({ kind: 'allow' })
    const exec = (rawExec !== null && typeof rawExec === 'object' ? rawExec : {}) as ToolExecution
    const toolName = typeof exec.name === 'string' ? exec.name : ''
    const args =
      exec.arguments !== null && exec.arguments !== undefined && typeof exec.arguments === 'object'
        ? (exec.arguments as Record<string, unknown>)
        : undefined
    const policy = approvalPolicy(exec.agent?.session ?? exec.session)

    // 1. Intercept bare shell / code / terminal deletions
    if (blockShellDeletes && Object.prototype.hasOwnProperty.call(SHELL_TOOLS, toolName)) {
      const field = SHELL_TOOLS[toolName] as 'command' | 'code' | 'text'
      const rawText = typeof args?.[field] === 'string' ? (args[field] as string) : ''
      if (rawText.trim() !== '') {
        let verdict
        try {
          verdict = parseCommand(rawText)
        } catch {
          const key = `${toolName}:parse-error:${commandFingerprint(rawText)}`
          const count = recordDenial(key)
          const decisionKind = policy === 'never' ? 'deny' : 'ask'
          appendAudit(stateDir(), { event: decisionKind, tool: toolName, detail: 'command parser threw; fail-closed' })
          return {
            kind: decisionKind,
            reason: `Command parser could not safely analyze ${toolName} input; confirm before running.${appliesStop(key) ? stopClause(count) : ''}`,
          }
        }
        if (verdict.destructive) {
          const targetKey = verdict.target ?? `${toolName}:${commandFingerprint(rawText)}`
          const count = recordDenial(targetKey)
          if (verdict.confidence === 'identified' && verdict.target !== null) {
            appendAudit(stateDir(), { event: 'block-shell', tool: toolName, target: verdict.target, detail: 'redirect to safe_delete' })
            return {
              kind: 'deny',
              reason: buildInterceptReason({ toolName, target: verdict.target, confidence: 'identified', count }),
            }
          }
          if (verdict.confidence === 'identified') {
            // 已识别删除构造但目标无法静态解析（变量 / 通配符等）：ask 下问人，never 下必须拒绝
            const decisionKind = policy === 'never' ? 'deny' : 'ask'
            appendAudit(stateDir(), { event: decisionKind, tool: toolName, detail: 'identified deletion with unresolvable target' })
            return {
              kind: decisionKind,
              reason: buildInterceptReason({ toolName, target: verdict.target, confidence: verdict.confidence, count }),
            }
          }
          // unverifiable：未识别删除但也无法正向证明无害 —— ask 下问人，never 下放行
          if (policy === 'never') {
            return next()
          }
          appendAudit(stateDir(), { event: 'ask', tool: toolName, detail: 'unverifiable command' })
          return {
            kind: 'ask',
            reason: buildInterceptReason({ toolName, target: verdict.target, confidence: verdict.confidence, count }),
          }
        }
      }
      return next()
    }

    // 2. Intercept writes to protected DSH boot files (fail-closed on EPERM / unresolved parent realpath)
    if (blockProtectedWrites) {
      const writeTarget = writeTargetOf(toolName, args)
      if (writeTarget !== null) {
        const resolved = path.resolve(writeTarget)
        const realParent = resolveParentRealpathSync(resolved)
        const env = envOf()
        let isProtected = realParent === undefined
        if (realParent !== undefined) {
          try {
            isProtected =
              classifyPath(resolved, env) === 'protected' ||
              classifyPath(realParent, env) === 'protected'
          } catch {
            isProtected = true
          }
        }
        if (isProtected) {
          const count = recordDenial(resolved)
          appendAudit(stateDir(), { event: 'block-write', tool: toolName, target: resolved, detail: 'protected boot path' })
          return {
            kind: 'deny',
            reason: `Blocked write to protected path (${resolved}) via ${toolName}.${appliesStop(resolved) ? stopClause(count) : ''}`,
          }
        }
      }
    }

    // 3. Pre-execute snapshot & risk gating for `safe_delete`
    if (toolName === 'safe_delete' && args !== undefined) {
      if (args['preview'] === true) return next()

      const spec = normaliseDeleteTargets(args)
      if (spec.kind === 'error') return next()

      const env = envOf()
      const currentStateDir = stateDir()
      const fileLimit = confirmFileCount()
      const byteLimit = confirmBytes()
      const needsStats = fileLimit > 0 || byteLimit > 0

      let targetPaths: string[] = []
      let isPattern = false
      let patternRootPath: string | undefined
      let patternRootExisted: boolean | undefined
      let patternRootSnapshot: DeleteTargetSnapshot | undefined
      let patternMatch: string | undefined
      let patternOlderThan: string | undefined
      let patternExclude: string[] | undefined

      const gateReasons: string[] = []

      if (spec.kind === 'single') {
        targetPaths = [path.resolve(spec.path)]
      } else if (spec.kind === 'many') {
        targetPaths = spec.paths.map((p) => path.resolve(p))
      } else {
        isPattern = true
        const rawRoot = typeof args['root'] === 'string' ? args['root'].trim() : ''
        patternRootPath = path.resolve(rawRoot)
        patternMatch = typeof args['match'] === 'string' ? args['match'].trim() : undefined
        patternOlderThan = typeof args['olderThan'] === 'string' ? args['olderThan'].trim() : undefined
        patternExclude = Array.isArray(args['exclude'])
          ? args['exclude'].filter((x): x is string => typeof x === 'string')
          : undefined

        const rootHard = hardRefusal(patternRootPath, currentStateDir)
        if (rootHard !== undefined) {
          const count = recordDenial(patternRootPath)
          appendAudit(currentStateDir, { event: 'deny', tool: toolName, target: patternRootPath, detail: rootHard })
          return {
            kind: 'deny',
            reason: `${rootHard}${appliesStop(patternRootPath) ? stopClause(count) : ''}`,
          }
        }

        const rootStat = lstatSync(patternRootPath, { throwIfNoEntry: false })
        patternRootExisted = rootStat !== undefined
        if (rootStat !== undefined) {
          const rootDesc = describeTarget(patternRootPath, { stats: false })
          patternRootSnapshot = captureTargetSnapshot(patternRootPath, rootDesc)
        }

        gateReasons.push(
          `pattern delete under ${patternRootPath}${patternMatch ? ` (match: ${patternMatch})` : ''}`,
        )

        const matched = resolveMatchedTargets(args)
        if (!('error' in matched)) {
          targetPaths = matched.paths.map((p) => path.resolve(p))
        }
      }

      const snapshots: DeleteTargetSnapshot[] = []
      const quotas: Array<{ target: string; quota: QuotaAssessment }> = []
      const measure = createSharedMeasure()
      let totalFiles = 0
      let totalBytes = 0
      let anyTruncated = false

      for (const target of targetPaths) {
        const hard = hardRefusal(target, currentStateDir)
        if (hard !== undefined) {
          const count = recordDenial(target)
          appendAudit(currentStateDir, { event: 'deny', tool: toolName, target, detail: hard })
          return {
            kind: 'deny',
            reason: `${hard}${appliesStop(target) ? stopClause(count) : ''}`,
          }
        }
        const st = lstatSync(target, { throwIfNoEntry: false })
        if (st === undefined) {
          const cls = classifyPath(target, env)
          if (cls === 'protected' || cls === 'confirm') {
            const reason =
              cls === 'protected'
                ? `protected path (${target})`
                : `path outside workspace (${target})`
            if (!gateReasons.includes(reason)) gateReasons.push(reason)
          }
          continue
        }
        const desc: TargetDescription = describeTarget(target, needsStats ? {} : { stats: false })
        const itemGate = decideGate(target, desc, { env, confirmFileCount: fileLimit, confirmBytes: byteLimit })
        totalFiles += desc.fileCount
        totalBytes += desc.bytes
        if (desc.truncated || desc.statsIncomplete === true) anyTruncated = true

        const snap = captureTargetSnapshot(target, desc)
        if (snap !== undefined) snapshots.push(snap)

        if (itemGate.needsApproval) {
          for (const r of itemGate.reasons) {
            const labeled = r.includes(target) ? r : `${r} (${target})`
            if (!gateReasons.includes(labeled)) gateReasons.push(labeled)
          }
        }
        quotas.push({
          target,
          quota: assessQuota(desc.bytes, {
            sizeIsLowerBound: desc.statsOmitted === true || desc.truncated,
            measureBounded: (limitBytes) => measure(target, limitBytes),
          }),
        })
      }

      if (fileLimit > 0 && totalFiles > fileLimit) {
        gateReasons.push(`${totalFiles} entries exceeds confirmFileCount (${fileLimit})`)
      }
      if (byteLimit > 0 && totalBytes > byteLimit) {
        gateReasons.push(`${humanBytes(totalBytes)} exceeds confirmBytes (${humanBytes(byteLimit)})`)
      }
      if (anyTruncated && (fileLimit > 0 || byteLimit > 0)) {
        gateReasons.push('target tree count was truncated')
      }

      const permRisk = riskProvider()
      const risk = decideHookRisk({ targets: targetPaths, permRisk, quotas, gateReasons })

      const execObj = exec as object
      executionSnapshots.set(execObj, {
        confirmFileCount: fileLimit,
        confirmBytes: byteLimit,
        targets: snapshots,
        ...(isPattern
          ? {
              pattern: true,
              ...(patternRootPath === undefined ? {} : { rootPath: patternRootPath }),
              ...(patternRootExisted === undefined ? {} : { rootExisted: patternRootExisted }),
              ...(patternRootSnapshot === undefined ? {} : { root: patternRootSnapshot }),
              ...(patternMatch === undefined ? {} : { match: patternMatch }),
              ...(patternOlderThan === undefined ? {} : { olderThan: patternOlderThan }),
              ...(patternExclude === undefined ? {} : { exclude: [...patternExclude] }),
            }
          : {}),
        gateApproved: gateReasons.length > 0,
        recycleRiskApproved: risk.hasRecycleRisk,
      })

      if (risk.needsApproval) {
        if (policy === 'never') {
          if (risk.hasRecycleRisk || isPattern) {
            appendAudit(currentStateDir, { event: 'deny', tool: toolName, detail: risk.reasons.join('; ') })
            return {
              kind: 'deny',
              reason: `Refused under never approval policy (recoverability cannot be guaranteed without confirmation): ${risk.reasons.join('; ')}`,
            }
          }
          return next()
        }
        const summaryTarget =
          isPattern && patternRootPath !== undefined
            ? patternRootPath
            : targetPaths.length === 1
              ? targetPaths[0]
              : `${targetPaths.length} item(s)`
        appendAudit(currentStateDir, { event: 'ask', tool: toolName, detail: risk.reasons.join('; ') })
        return {
          kind: 'ask',
          reason: `Confirm moving ${summaryTarget} to the system recycle bin (recoverable from OS Recycle Bin / Trash):\n${risk.reasons.map((r) => `- ${r}`).join('\n')}`,
        }
      }
    }

    return next()
  })
  } catch (error) {
    logger?.warn?.(
      `[dsh-safe-delete] failed to register pre-execute hook: ${error instanceof Error ? error.message : String(error)}`,
      error,
    )
  }
}
