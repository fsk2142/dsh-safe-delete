/**
 * 工具定义：`safe_delete`、四个安全区管理工具，以及审计流水。
 *
 * 这里刻意**手写 JSON Schema 子集**而不 import `defineTool` —— 以 `link:` 裸装的
 * bundle 没有自带 node_modules，import `@deepseek-ai/*` 会在 DSH 启动时解析失败。
 *
 * `safe_delete` 是整个插件里唯一会移动用户数据的入口。它的执行顺序就是它的
 * 正确性：先证明目标存在且不是禁区，再描述，再（必要时）问人，最后才移动。
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { appendAudit, appendAuditBatch, readAudit, type AuditRecord } from './audit'
import type { ClassifyEnv } from './classify'
import {
  boundReason,
  decideGate,
  deletePath,
  describeMoved,
  describeRecycled,
  approvalFailureText,
  approveGate,
  approveRecycleRisk,
  captureTargetSnapshot,
  verifyExecutionTarget,
  verifyTargetIdentity,
  verifyTargetSnapshot,
  hardRefusal,
  permanentRiskOf,
  normalizeDestination,
  type DeleteDestination,
  describePreview,
  humanBytes,
  type DeleteContext,
  type DeleteRequest,
} from './delete-core'
import { readCleanupJob, requestCleanup } from './cleanup'
import { describeTarget, measureTreeBounded } from './describe'
import { matchInTree, parseDuration } from './match'
import { safeZoneBytes } from './prune'
import type { PermanentDeleteRisk, Recycler, RecycleManyOutcome } from './recycle'
import { assessQuota } from './recycle'
import { recycleManyToSystemBin } from './recycle'
import { canRecycle, moveToSystemRecycleBin } from './recycle'
import { destroyEntry, isEmptySafeZone, listSafeZone, listSafeZoneDetailed, listSafeZoneUnordered, moveManyToSafeZone, moveToSafeZone, restoreFromSafeZone } from './store'
import type { BoundedMeasure, DeleteExecutionSnapshot } from './types'

/** 审批结果词汇（与 DSH `ApprovalOutcome` 一致）。 */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/**
 * 单次自动清理最多处理多少条过期条目。
 *
 * ## 这个数字的依据（实测，不是估的）
 *
 * 清理跑在**独立子进程**里，每批聚合成一个目录后一次回收。实测单轮吞吐
 * （当年的表，批大小是 500 —— 见下方"历史基准"）：
 *
 * | 条数 | 耗时 | ms/条 | 回收调用 |
 * |---|---|---|---|
 * | 200 | 218 ms | 1.09 | 1 次 |
 * | 1000 | 1399 ms | 1.40 | 2 次 |
 * | 3000 | 2370 ms | 0.79 | 6 次 |
 *
 * `tests/worker-throughput.test.ts` 每次运行都会打印这组数字。
 *
 * ## 为什么是 3000（现行契约）
 *
 * **每批的条数上限由 `src/cleanup-run.ts` 的 `BATCH_SIZE` 决定（现在是 3000）**，
 * 不是这里写的 500 —— 500 是当年的实测基准，保留它是因为那张表就是按 500 测的。
 * 两个数字不是同一层：这里是"一轮最多处理多少条"，那里是"一批最多聚合多少条"。
 *
 * ## 为什么不设 200（初值）
 *
 * 初值 200 是 2026-10-30 事故应急时凭感觉设的 —— 当时清理还在主进程里同步跑，
 * 每条一次系统回收站调用（1049 ms），必须限得很死。
 *
 * 现在两个前提都变了：清理在子进程（不占宿主事件循环）、回收按批聚合。
 * 200 的结果是积压恢复极慢：
 *
 * ```
 * 28,724 条积压 ÷ 200 条/小时 = 6 天
 * ```
 *
 * ## 取 3000 的理由
 *
 * 实测 3000 条约 2.4 秒 —— 子进程里跑完这段时间完全不影响宿主响应。
 * 积压 28,724 条从 6 天降到约 10 轮（按小时调度）。
 *
 * 不再往上调是因为：一次处理更多会让单轮窗口变长，万一子进程在某轮中途被杀，
 * 需要恢复的批次更多（虽然有 manifest，但恢复要时间）。3000 是"快"与"单轮影响面小"
 * 的折中。
 */
const MAX_PRUNE_PER_RUN = 3000

/** 工具执行结果。 */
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
  /** 仅 `type: 'array'` 时有意义：元素 schema。 */
  items?: { type: string; description?: string }
}

/** 手写的 JSON Schema 子集。 */
export interface JsonSchemaSubset {
  type: 'object'
  properties: Record<string, JsonSchemaProperty>
  required: string[]
  additionalProperties: false
}

/** 一个工具定义。 */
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

/** 工具依赖（由插件入口注入，便于测试）。 */
export interface ToolDeps {
  stateDir: string
  env: ClassifyEnv
  /** 请求用户授权；无审批通道时返回 `'unavailable'`。 */
  requestApproval: (reason: string) => Promise<ApprovalOutcome>
  retentionDays: number | (() => number)
  /**
   * 是否按保留期自动清理（默认 true）。
   *
   * 关掉后安全区只增不减，需要手动清理。
   */
  autoPrune?: boolean | (() => boolean)
  /**
   * 单次删除的条目数阈值：超过就额外要一次人工确认。
   *
   * `0` 表示不启用。与路径分级相互独立 —— 两者任一命中都要确认。
   */
  confirmFileCount?: number | (() => number)
  /** 单次删除的字节数阈值：超过就额外要一次人工确认。`0` 表示不启用。 */
  confirmBytes?: number | (() => number)
  /**
   * 跨卷时是否允许「复制 + 删源」。
   *
   * 从配置透传到删除核心 —— 不透传的话这个开关只在 schema 与 README 里存在，
   * 用户打开它毫无效果。
   */
  crossVolumeCopy?: boolean | (() => boolean)
  /**
   * 可替换的「移入回收站」实现（仅测试用）。
   *
   * 真实实现要起 PowerShell / osascript 子进程，测试里跑它既慢又会污染系统回收站。
   * 生产路径不传，默认走 `moveToSystemRecycleBin`。
   */
  recycler?: Recycler
  /**
   * 删除去向（从配置透传）。
   *
   * 缺省 `safe-zone`：旧调用方与旧配置都不受影响。
   */
  destination?: DeleteDestination | (() => DeleteDestination)
  /**
   * 可替换的「批量移入回收站」实现（仅测试用）。
   *
   * 回收站模式下整批交给它一次，而不是每条一次进程。
   */
  recyclerMany?: (absPaths: readonly string[]) => RecycleManyOutcome | Promise<RecycleManyOutcome>
  /**
   * 预先算好的「删除会被永久执行」风险。
   *
   * 由插件入口在 apply 时算一次传进来：命中时删除前必须问人。
   */
  permanentDeleteRisk?: PermanentDeleteRisk | (() => PermanentDeleteRisk)
  /**
   * 造一个**本次执行专用**的有界测量函数（2026-11-10 复审 D04）。
   *
   * 上一版这里存的是 `measureBounded: createSharedMeasure()` —— 一个带状态的
   * 闭包，在 `apply()` 时就把 `deadline = Date.now() + 1500` 记死了。于是插件
   * 活过 1.5 秒之后，每次目录测量都返回 `incomplete`：不是"这批共享 1.5 秒"，
   * 而是"整个插件生命周期只测 1.5 秒"。
   *
   * 实测（同一闭包，1.8 秒后）：`{"kind":"incomplete","reason":"... budget ... exhausted"}`。
   *
   * 现在每次 `safe_delete` 执行开始时调一次本工厂，同一批目录共享那个预算 ——
   * 既不会一个目录 1.5 秒地叠加，也不会跨调用复用已过期的截止时间。
   */
  makeMeasureBounded?: () => (target: string, limitBytes: number) => BoundedMeasure
  /** 当前时间（测试可注入）。 */
  now?: () => number
  /** 从宿主执行对象取出本次调用的审批快照。 */
  executionSnapshot?: (context: unknown) => DeleteExecutionSnapshot | undefined
}

/** 参数 spec → JSON Schema 子集。 */
function toJsonSchema(spec: Record<string, JsonSchemaProperty & { required?: boolean }>): JsonSchemaSubset {
  const properties: JsonSchemaSubset['properties'] = {}
  const required: string[] = []
  for (const [key, meta] of Object.entries(spec)) {
    const prop: JsonSchemaProperty = { type: meta.type }
    if (meta.description !== undefined) prop.description = meta.description
    if (meta.enum !== undefined) prop.enum = meta.enum
    // `items` 必须一起带过去：丢了它，数组参数在线上的 schema 里只剩
    // `{ type: 'array' }`，模型不知道该传什么元素类型，很可能干脆不用这个参数。
    if (meta.items !== undefined) prop.items = meta.items
    properties[key] = prop
    if (meta.required === true) required.push(key)
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

/** 输出 schema：所有工具统一返回 ok/text/error。 */
const OUTPUT_SCHEMA: JsonSchemaSubset = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    text: { type: 'string' },
    error: { type: 'string' },
  },
  required: ['ok', 'text'],
  additionalProperties: false,
}

/** 构造一个工具，统一异常转换（绝不把异常抛进工具管线）。 */
/**
 * 把调用方传的 `limit` / `n` 夹到合法区间。
 *
 * ## 为什么单独抽出来
 *
 * 原来两处（`safe_zone_list` 与 `safe_zone_journal`）各写了一遍
 * `Math.min(200, Math.max(1, Number(x) || 20))`。重复的公式迟早会漂移，
 * 而这两个数字（默认 20、上限 200）本身就是有含义的约定。
 *
 * ## 显式取整
 *
 * `Number(x)` 可能是小数（`limit: 1.5`），而 `slice(-1.5)` 会走
 * `ToIntegerOrInfinity` 隐式截断成 `-1`。结果碰巧合理，但那是运气 ——
 * 换个消费方式（比如 `Array.from({ length: limit })`）就会出错。
 *
 * 边界语义：
 *   - 非数字 / 缺失 / 0 → 20（默认）
 *   - 负数 → 1（用户要看东西，给一条比给零条有用）
 *   - 超过 200 → 200（上限，避免把几万条路径塞进模型上下文）
 *
 * @param raw 调用方传的值。
 * @returns 1..200 之间的整数。
 */
function clampLimit(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n === 0) return 20
  return Math.min(200, Math.max(1, Math.floor(n)))
}

function makeTool(spec: {
  name: string
  description: string | (() => string)
  parameters: Record<string, JsonSchemaProperty & { required?: boolean }>
  execute: (args: Record<string, unknown>, context?: unknown) => Promise<ToolResult>
  /** 每次执行前的钩子（用于按间隔触发清理）。钩子失败不影响工具本身。 */
  beforeExecute?: () => Promise<void>
}): ToolDefinition {
  return {
    name: spec.name,
    get description() {
      return typeof spec.description === 'function' ? spec.description() : spec.description
    },
    parameters: toJsonSchema(spec.parameters),
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.text !== '' ? value.text : (value.error ?? '(empty)') }],
    },
    async execute(args: Record<string, unknown>, context?: unknown): Promise<ToolResult> {
      if (spec.beforeExecute !== undefined) {
        try {
          await spec.beforeExecute()
        } catch {
          /* 钩子失败不阻断工具调用 */
        }
      }
      try {
        return await spec.execute(args, context)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { ok: false, text: '', error: `[dsh-safe-delete] ${message}` }
      }
    },
  }
}

/** 解析“值或 getter”依赖；每次调用都读取最新值。 */
function valueOf<T>(value: T | (() => T) | undefined): T | undefined {
  return typeof value === 'function' ? (value as () => T)() : value
}

/** 描述单次删除的确认阈值。 */
function describeThresholds(deps: ToolDeps): string {
  const count = valueOf(deps.confirmFileCount) ?? 0
  const bytes = valueOf(deps.confirmBytes) ?? 0
  if (count <= 0 && bytes <= 0) return 'disabled'
  const parts: string[] = []
  if (count > 0) parts.push(`${count} entries`)
  if (bytes > 0) parts.push(humanBytes(bytes))
  return parts.join(' or ')
}

/**
 * 把工具参数统一成「待删除路径列表」。
 *
 * 三种输入形态，**互斥**：
 *
 * | 形态 | 参数 | 用途 |
 * |---|---|---|
 * | 单个 | `path` | 一个字面路径（可以是目录） |
 * | 多个 | `paths` | 若干字面路径 |
 * | 模式 | `root` (+ `match` / `olderThan` / `exclude`) | 在目录树里挑 |
 *
 * 为什么不做「两者都给就合并」：那会让调用方以为可以随便混用，实际行为取决于
 * 顺序，是模糊语义。明确互斥，出错时给出清楚的提示，比"聪明地合并"更可靠。
 *
 * ## 模式形态**不做枚举**
 *
 * 这个函数被 `pre-execute` 钩子在**每次工具调用前**调用。如果在这里扫盘，
 * 一次 `root: <node_modules>, match: **\/*.json` 要 529 ms —— 而钩子对所有
 * 工具调用都跑，等于让整个 DSH 变慢。
 *
 * 所以模式形态只返回 `root` 本身，让钩子做**保守的路径分类判定**（纯字符串
 * 运算，0 ms）。真正的枚举发生在工具执行体里（`resolveMatchedTargets`），
 * 那时已经确定用户就是要执行这次删除。
 *
 * @param args 工具原始参数。
 * @returns 路径列表，或一条错误信息。
 */
export function normaliseDeleteTargets(
  args: Record<string, unknown>,
): { paths: string[]; error?: undefined } | { paths?: undefined; error: string } {
  const single = typeof args.path === 'string' && args.path.trim() !== '' ? args.path.trim() : undefined
  const list = Array.isArray(args.paths)
    ? args.paths.filter((p): p is string => typeof p === 'string' && p.trim() !== '').map((p) => p.trim())
    : undefined

  /*
   * `paths` 里混入非字符串（数字、null、对象）时**报错**，与 `exclude` 一致。
   *
   * 旧写法直接 filter 掉：用户传 4 个路径、报告说删了 2 个，而没有任何提示
   * 说明另外 2 个被忽略。对删除工具来说"少删"不会造成数据损失，但会让用户
   * 以为事情做完了 —— 那本身是个隐患。
   */
  if (Array.isArray(args.paths) && list !== undefined && list.length !== args.paths.length) {
    return { error: '`paths` entries must be non-empty strings' }
  }
  const root = typeof args.root === 'string' && args.root.trim() !== '' ? args.root.trim() : undefined
  const pattern = typeof args.match === 'string' && args.match.trim() !== '' ? args.match.trim() : undefined
  const olderThanRaw = typeof args.olderThan === 'string' && args.olderThan.trim() !== '' ? args.olderThan.trim() : undefined

  /*
   * `exclude` 必须是字符串数组；**传了非数组要报错，不能静默当空**。
   *
   * 静默忽略的后果是删得比用户预期多：他写了排除规则，以为某些目录会被保留，
   * 实际全部命中、全部移走。宁可让他重传一次。
   */
  if (args.exclude !== undefined && !Array.isArray(args.exclude)) {
    return { error: '`exclude` must be an array of glob strings, e.g. ["keep/**"]' }
  }
  const excludeRaw = Array.isArray(args.exclude)
    ? args.exclude.filter((p): p is string => typeof p === 'string' && p.trim() !== '').map((p) => p.trim())
    : []
  // 数组里混了非字符串（数字、null）同样报错，别静默丢掉。
  if (Array.isArray(args.exclude) && excludeRaw.length !== args.exclude.length) {
    return { error: '`exclude` entries must be non-empty glob strings' }
  }

  const usesPatternForm = root !== undefined || pattern !== undefined || olderThanRaw !== undefined || excludeRaw.length > 0

  if (single !== undefined && list !== undefined && list.length > 0) {
    return { error: 'pass either `path` (one item) or `paths` (several), not both' }
  }
  if ((single !== undefined || (list !== undefined && list.length > 0)) && usesPatternForm) {
    return { error: '`root`/`match`/`olderThan`/`exclude` cannot be combined with `path` or `paths`' }
  }

  // 模式形态：只校验参数完备性，**不接触磁盘**。
  if (usesPatternForm) {
    if (root === undefined) {
      return { error: '`match`/`olderThan`/`exclude` need `root` (the directory to search in)' }
    }
    if (olderThanRaw !== undefined && parseDuration(olderThanRaw) === undefined) {
      return { error: `cannot parse \`olderThan\` "${olderThanRaw}"; use forms like 30m, 6h, 7d` }
    }
    /*
     * 返回 root 本身。
     *
     * 钩子据此做路径分类（root 在保护区/家目录 → ask），**不会**误以为要删
     * root 本身 —— 执行体在 `resolveMatchedTargets` 里会重新取值，那时才枚举，
     * 且枚举结果不含 root。
     */
    return { paths: [root] }
  }

  if (single !== undefined) return { paths: [single] }
  if (list !== undefined && list.length > 0) {
    // 去重：同一个路径传两次会让第二个变成 "not found"，是噪音而不是错误。
    return { paths: [...new Set(list)] }
  }
  return { error: 'pass `path` (one item), `paths` (an array), or `root` with `match`' }
}

/**
 * 把模式形态展开成真正要删的路径列表。
 *
 * **只在工具执行体里调用** —— 会真的扫盘（`node_modules` 量级约 500 ms）。
 *
 * @param args 工具原始参数。
 * @returns 命中路径；空数组表示没有匹配。
 */
export function resolveMatchedTargets(args: Record<string, unknown>): { paths: string[]; scanned: number; truncated: boolean } {
  const root = typeof args.root === 'string' ? args.root.trim() : ''
  const pattern = typeof args.match === 'string' && args.match.trim() !== '' ? args.match.trim() : undefined
  const olderThanRaw = typeof args.olderThan === 'string' && args.olderThan.trim() !== '' ? args.olderThan.trim() : undefined
  const exclude = Array.isArray(args.exclude)
    ? args.exclude.filter((p): p is string => typeof p === 'string' && p.trim() !== '').map((p) => p.trim())
    : []
  const olderThanMs = olderThanRaw === undefined ? undefined : parseDuration(olderThanRaw)

  const r = matchInTree({
    root,
    ...(pattern === undefined ? {} : { pattern }),
    ...(olderThanMs === undefined ? {} : { olderThanMs }),
    ...(exclude.length === 0 ? {} : { exclude }),
  })
  return { paths: r.paths, scanned: r.scanned, truncated: r.truncated }
}

/**
 * 批量删除：**一次审批覆盖整批**，逐条执行，汇总结果。
 *
 * ## 为什么合并审批
 *
 * 每删除一个文件弹一次确认，删 20 个就要点 20 次 —— 用户会开始无脑点"允许"，
 * 确认就失去了意义。合并成一次、并在文案里写清"共 N 项、合计 X 字节、其中哪些
 * 需要你确认"，人才能真正判断。
 *
 * ## 逐条执行而不是打包
 *
 * 每条独立走 `deletePath`，所以：单条失败不影响其他条；每条都有自己的审计记录；
 * 单条的保护区/安全区自检照常生效。批量的意义是省调用次数与确认次数，不是绕过检查。
 *
 * @param paths 待删除路径。
 * @param base 公共请求参数（preview / reason）。
 * @param ctx 删除上下文；审批调用会被替换成"合并版"。
 * @returns 工具结果。
 */
async function deleteMany(
  paths: string[],
  base: Pick<DeleteRequest, 'preview' | 'reason'>,
  ctx: DeleteContext,
): Promise<{ ok: boolean; text: string; error?: string }> {
  // 1. 先给每一条做描述与门禁判定（只读，不动任何东西）。
  interface Plan {
    target: string
    description: ReturnType<typeof describeTarget>
    gate: ReturnType<typeof decideGate>
  }
  const plans: Plan[] = []
  const immediatelyRejected: Array<{ target: string; error: string }> = []

  for (const target of paths) {
    const resolved = path.resolve(target)
    /*
     * 硬拒绝在批量路径上同样生效（2026-11-04 审查 Important-4）。
     *
     * 这两条判定原来只在 `deletePath` 里，批量走的是这里 —— 而回收站分支又
     * 跳过了 `stageInto` 的自保护。结果 `paths: [stateDir]` 只要一次审批就能
     * 把安全区自己（旧删除的唯一副本）送进回收站。
     */
    const refusal = hardRefusal(resolved, ctx.stateDir)
    if (refusal !== undefined) {
      immediatelyRejected.push({ target: resolved, error: refusal })
      continue
    }
    let targetExists = false
    try { lstatSync(resolved); targetExists = true } catch { /* includes a missing link itself */ }
    if (!targetExists) {
      immediatelyRejected.push({ target: resolved, error: 'not found' })
      continue
    }
    /*
     * 回收站模式跳过目录的全树统计：这是批量删除里唯一与文件数成正比的成本，
     * 而该模式不做按大小的确认（见配置项 `deleteDestination` 的说明）。
     */
    const description = describeTarget(
      resolved,
      normalizeDestination(ctx.destination) === 'recycle-bin' ? { stats: false } : {},
    )
    /*
     * 回收站模式下两项阈值都失效（R24-3）：用户选了「不统计换速度」，
     * 而这两个阈值依赖统计结果。单路径已在 `deletePath` 里归零，
     * 批量路径必须同样处理，否则「一次删几千个」仍会按原始阈值弹卡。
     */
    const gateCtx =
      normalizeDestination(ctx.destination) === 'recycle-bin'
        ? { ...ctx, confirmFileCount: 0, confirmBytes: 0 }
        : ctx
    plans.push({ target: resolved, description, gate: decideGate(resolved, description, gateCtx) })
  }

  if (ctx.executionSnapshot !== undefined && !ctx.executionSnapshot.pattern) {
    for (const plan of plans) {
      const expected = ctx.executionSnapshot.targets.find((entry) => entry.target === plan.target)
      if (expected === undefined) {
        return { ok: false, text: '', error: `target "${plan.target}" was not covered by the approval` }
      }
      const changed = verifyTargetSnapshot(expected, plan.target, plan.description)
      if (changed !== undefined) return { ok: false, text: '', error: changed }
    }
  }

  // 2. 预览：只列出会移动什么、哪些需要确认。
  if (base.preview === true) {
    const lines: string[] = [`PREVIEW (nothing moved): ${plans.length} item(s)`]
    let totalBytes = 0
    for (const plan of plans) {
      totalBytes += plan.description.bytes
      const size = plan.description.isDirectory
        ? `dir, ${plan.description.fileCount} entries, ${humanBytes(plan.description.bytes)}`
        : `file, ${humanBytes(plan.description.bytes)}`
      const needs = plan.gate.needsApproval ? ` — needs your OK (${plan.gate.reasons.join('; ')})` : ''
      lines.push(`  ${plan.target}  [${size}]${needs}`)
    }
    if (immediatelyRejected.length > 0) {
      lines.push('', `Skipped (${immediatelyRejected.length}):`)
      for (const item of immediatelyRejected) lines.push(`  ${item.target} — ${item.error}`)
    }
    const needing = plans.filter((p) => p.gate.needsApproval).length
    lines.push(
      '',
      `total: ${humanBytes(totalBytes)}${needing > 0 ? `; ${needing} item(s) would need one confirmation` : ''}`,
    )
    return { ok: true, text: lines.join('\n') }
  }

  // 3. 需要确认的项：合并成**一次**审批。
  /*
   * ## 合计阈值（2026-11-01 审查 SD-05）
   *
   * `decideGate` 只看**单项**是否超过 count/bytes 上限。于是"三项各 1 字节、
   * 阈值 2"时每项都不超，全部放行 —— 而它们合计已经超过用户设的门槛。
   *
   * 用户设阈值的意思是"超过这个量的删除，先问我"。三个文件合计 3 字节
   * 就是他想要被问的情形，只是它分散在三个路径上。
   *
   * 这里在单项判定之外再看一次合计：只要合计超过阈值，整批就要求确认。
   */
  const allBytes = plans.reduce((sum, p) => sum + p.description.bytes, 0)
  const allFiles = plans.reduce((sum, p) => sum + p.description.fileCount, 0)
  /*
   * 合计阈值同样按目的地归零（2026-11-04 第 24 次审查 R24-3）。
   *
   * 上一版只归零了逐条的 `decideGate`，这段合计算式仍读原始 `ctx` ——
   * 于是「批量删 3000 个」在回收站模式下照样弹「合计超过 5000 条」，
   * 与 README 的承诺相反。
   */
  const aggregateRecycleMode = normalizeDestination(ctx.destination) === 'recycle-bin'
  const aggregateFileLimit = aggregateRecycleMode ? 0 : ctx.confirmFileCount
  const aggregateByteLimit = aggregateRecycleMode ? 0 : ctx.confirmBytes
  const aggregateReasons: string[] = []
  if (aggregateFileLimit > 0 && allFiles > aggregateFileLimit) {
    aggregateReasons.push(
      `the batch totals ${allFiles} entries, exceeding the limit of ${aggregateFileLimit}`,
    )
  }
  if (aggregateByteLimit > 0 && allBytes > aggregateByteLimit) {
    aggregateReasons.push(
      `the batch totals ${allBytes} bytes, exceeding the limit of ${aggregateByteLimit}`,
    )
  }

  const needing = plans.filter((p) => p.gate.needsApproval)
  const needsAggregateApproval = aggregateReasons.length > 0 && plans.length > 0

  if (needing.length > 0 || needsAggregateApproval) {
    const totalBytes = needing.reduce((sum, p) => sum + p.description.bytes, 0)
    const totalFiles = needing.reduce((sum, p) => sum + p.description.fileCount, 0)
    const reasons = [
      ...new Set(needing.flatMap((p) => p.gate.reasons).concat(aggregateReasons)),
    ]
    /*
     * 审批文本列出全部（最多 5 条），而不是只列"需要确认的那几项"。
     *
     * 合计超限时 `needing` 可能是空的 —— 但用户需要看到**整批**都有什么，
     * 否则他批准的是一个看不见内容的集合。
     */
    const listed = plans.length > needing.length ? plans : needing
    const sample = listed.slice(0, 5).map((p) => p.target)
    const more = listed.length > sample.length ? `\n  …and ${listed.length - sample.length} more` : ''
    /*
     * ## 文案必须按目的地改写（2026-11-04 审查 Important-5）
     *
     * 上一版无条件写「全部进安全区，N 天内可用 safe_zone_restore 恢复」。
     * 回收站模式这是**假的**：不发往安全区，恢复要用系统回收站。
     * 而这张卡是「一次删几千个」唯一看到的确认，说错代价很大。
     *
     * 统计被跳过时也不能报「Total 0 entries, 0 B」—— 那是在谎报目标为空。
     */
    const recycleCard = normalizeDestination(ctx.destination) === 'recycle-bin'
    const statsOmitted = plans.some((p) => p.description.statsOmitted === true)
    const totalText = statsOmitted ? '' : ` Total ${allFiles} entries, ${humanBytes(allBytes)}.`
    const outcomeText = recycleCard
      ? 'Approving covers the whole batch. Everything goes into the system recycle bin — ' +
        'restore from there; the safe zone will not track these.'
      : `Approving covers the whole batch. Everything goes into the safe zone and can be restored ` +
        `with safe_zone_restore for ${ctx.retentionDays} day(s).`
    const text =
      `Delete ${listed.length} item(s) in one batch?` +
      `${totalText}\n` +
      `Why this needs your OK: ${reasons.join('; ')}.\n` +
      `Items:\n  ${sample.join('\n  ')}${more}\n\n` +
      outcomeText
    void totalBytes
    void totalFiles

    const outcome = await approveGate(ctx, text)
    if (outcome !== 'allowed-once') {
      return {
        ok: false,
        text: '',
        error:
          `batch delete of ${listed.length} item(s) was not approved (${outcome}); nothing was moved. ` +
          'Ask the user how they want to proceed.',
      }
    }
  }

  /*
   * 4. 批量执行：索引只在最后写一次。
   *
   * ## 为什么不再逐条调 `deletePath`
   *
   * `deletePath` 每成功一条就重写整个 `index.json`。删到第 N 条时索引已有 N-1
   * 条，累计重写量 O(N²) —— 1000 个文件实测在数秒级（4–6 秒），而删一个含 1000
   * 文件的目录只要 24 ms（一次 rename）。
   *
   * 这里改成 `moveManyToSafeZone`：分级判定、保护区、安全区自检、回滚策略全都不变
   * （共用 `stageInto`），只是把"写索引"提到循环外。
   *
   * ## 审批已经在上一步覆盖整批
   *
   * 所以这一步不再问任何人。
   */
  const moved: string[] = []
  let movedBytes = 0
  const failed: Array<{ target: string; error: string }> = [...immediatelyRejected]
  const immediatelyRejectedCount = immediatelyRejected.length

  /*
   * 理由先收进安全长度 —— 与 `deletePath` 同一个约束。
   *
   * 批量路径原先直接传 `base.reason`，漏掉了截断：一条超长 reason 会被复制到
   * **每一个**条目上，索引膨胀是单条路径的 N 倍。
   */
  const boundedReason = boundReason(base.reason)

  /*
   * ## 回收站模式：整批交给回收站一次（2026-11-04）
   *
   * 一次进程处理全部真实路径，而不是每条一次 —— 后者在 Windows 上是
   * 每条 200–500ms 的进程启动开销。
   *
   * 失败回落安全区（下面的 `moveManyToSafeZone` 照常执行），绝不静默永久删除。
   */
  if (normalizeDestination(ctx.destination) === 'recycle-bin' && plans.length > 0) {
    /*
     * 永久删除风险在批量路径上同样要问（2026-11-04 审查 Critical-1 第二层）。
     *
     * 只接线 `deletePath` 不够：`deleteMany` 是「一次删几千个」那条路，不经过
     * `deletePath`，于是策略命中的机器上批量删除依然静默永久删。
     *
     * ## 三态（2026-11-05 第二轮复审 R02）
     *
     * `risky === true` 只覆盖"确定永久删除"；"读不到策略"同样不可忽略。
     */
    const policy = permanentRiskOf(ctx)
    const permStatus =
      policy?.status ?? (policy?.risky === true ? 'risky' : 'safe')
    if (permStatus !== 'safe') {
      const outcome = await approveRecycleRisk(ctx,
        `This delete will PERMANENTLY remove ${plans.length} item(s) — the recycle bin is not in effect.\n\n` +
          `Reason: ${policy?.reason ?? 'the system is configured to delete permanently'}\n\n` +
          `Approve only if you accept that the data cannot be recovered.`,
      )
      if (outcome !== 'allowed-once') {
        return { ok: false, text: '', error: approvalFailureText(outcome, `${plans.length} item(s)`, ctx.executionSnapshot !== undefined) }
      }
    }

    /*
     * 配额风险在批量路径上同样要问（2026-11-04 自检）。
     *
     * 上一版只接在 `deletePath` 里，批量删一个超大文件会静默永久删除。
     *
     * ## 目录也算（2026-11-05 第二轮复审 R01）
     *
     * 这里原来过滤 `isDirectory === false` —— 于是目录的「顶层 0 字节、嵌套
     * 深处 20 GB」既不算 oversized，也不会被问，直接送进回收站。现在目录按
     * **下界**参与判定：下界已超 → over；下界没超但真实大小未知 → unknown。
     * 两者都落进 `atRisk`，都要求审批。
     */
    /*
     * **每次执行**造一个新预算（2026-11-10 复审 D04）：同一批里的多个目录共享它，
     * 但下一次 `safe_delete` 会拿到新的截止时间。
     */
    const sharedMeasure = ctx.makeMeasureBounded?.() ??
      ((t: string, limitBytes: number): BoundedMeasure => measureTreeBounded(t, limitBytes))
    const atRisk = plans
      .map((p) => {
        const isDir = p.description.isDirectory === true
        return {
          plan: p,
          quota: assessQuota(p.description.bytes, {
            ...(isDir ? { sizeIsLowerBound: true } : {}),
            /*
             * 下界不足时补一次有界枚举。默认就做 —— 「选了回收站就必须真的
             * 进回收站」是配置承诺，不该因为某个调用方漏传可选字段而失效。
             */
            ...(isDir ? { measureBounded: (limitBytes: number) => sharedMeasure(p.target, limitBytes) } : {}),
          }),
        }
      })
      .filter((entry) => entry.quota.status !== 'within')
    if (atRisk.length > 0) {
      const sample = atRisk.slice(0, 3).map((entry) => entry.plan.target)
      const rest = atRisk.length > sample.length ? ` (+${atRisk.length - sample.length} more)` : ''
      const reasons = [...new Set(atRisk.map((e) => (e.quota.status === 'within' ? '' : e.quota.reason)))]
      const outcome = await approveRecycleRisk(ctx,
        `This delete may PERMANENTLY remove ${atRisk.length} item(s) — the recycle bin's capacity could not rule it out.\n\n` +
          `Items: ${sample.join(', ')}${rest}\n\n` +
          `Why: ${reasons.join('; ')}\n\n` +
          `Approve only if you accept that they cannot be recovered.`,
      )
      if (outcome !== 'allowed-once') {
        return { ok: false, text: '', error: approvalFailureText(outcome, `${atRisk.length} item(s) at quota risk`, ctx.executionSnapshot !== undefined) }
      }
    }

    const recycle = ctx.recycler ?? recycleManyToSystemBin
    for (const plan of plans) {
      const changed = verifyExecutionTarget(ctx, plan.target, plan.description)
      if (changed !== undefined) return { ok: false, text: '', error: changed }
    }
    /*
     * 没有宿主 executionSnapshot 的调用（例如直接 createTools / CLI 适配）也需要
     * 跨异步回收边界保护： recycler 返回后只允许移动仍是同一对象的条目。
     */
    const fallbackSnapshots = new Map<string, ReturnType<typeof captureTargetSnapshot>>()
    for (const plan of plans) {
      const snapshot = captureTargetSnapshot(plan.target, plan.description)
      if (snapshot === undefined) {
        return {
          ok: false,
          text: '',
          error: `could not capture the identity of "${plan.target}" before recycle-bin fallback; nothing was moved.`,
        }
      }
      fallbackSnapshots.set(plan.target, snapshot)
    }
    const outcome = await recycle(plans.map((p) => p.target))

    /*
     * ## 逐条对账，而不是整批一个布尔（2026-11-05 复审 A05/A06）
     *
     * 两件事必须一起修：
     *
     * 1. **身份来自结构化字段**。旧代码用 `line.split(' : ')[0]` 从人类可读的
     *    错误文案里反推路径 —— 路径含 ` : ` 时截断，于是一个真实的失败被判成
     *    成功并写进审计。现在只读 `failedPaths` / `succeededPaths`。
     * 2. **部分成功不能整批回落**。Shell 允许部分完成，已经进回收站的路径
     *    再交给安全区只会报 "not found"，用户看到「回落安全区」而实际一部分
     *    在回收站。现在只对**确定仍在原处**的条目回落。
     *
     * 三类去向分开报告：
     *   - recycled：确定进了回收站（含 `ok:false` 但仍有个别成功的）；
     *   - unknown：既不在成功清单也不在失败清单 —— 说不清，绝不能写成成功；
     *   - still-present：确定没进去，回落安全区。
     */
    const failedPaths = new Set(outcome.failedPaths ?? [])
    const succeededPaths = new Set(outcome.succeededPaths ?? [])
    /*
     * ## 只有「有人可读的失败文案」而没有逐条路径 → 说不清是哪几条
     *
     * 新契约要求实现方给出 `failedPaths`（生产路径的 `recycleManyToSystemBin`
     * 一定会给）。若某个实现只给了 `failed` 文案，**不能**回退到
     * `split(' : ')[0]` 那种字符串反推 —— 那正是 A06 要消灭的东西。
     *
     * 这种情况下把所有未确认成功的条目记为 unknown：宁可说「不确定」，
     * 也不能把一条真实失败记成已删除。
     */
    const ambiguousFailure = outcome.failedPaths === undefined && (outcome.failed?.length ?? 0) > 0

    const recycledPlans = plans.filter((p) => succeededPaths.has(p.target))
    /*
     * `ok:true` 但没给逐条成功清单（老实现 / 测试替身）：以失败清单为准，
     * 其余视为成功 —— 这是唯一能保持既有行为的退化路径。
     *
     * **这条路径下每条都有结论**（成功的进 `recycledFromSummary`，失败的进
     * `remainingPlans`），所以下面不能把它们再算成 unknown —— 否则每一批
     * 都会因为"没给逐条清单"而报失败（2026-11-10 复审 D08）。
     */
    const resolvedBySummary = outcome.ok === true && succeededPaths.size === 0 && !ambiguousFailure
    /*
     * ## 短路（熔断 / 平台不支持）不是 unknown（2026-11-18 用户事故）
     *
     * `notAttempted` 表示**一个字节都没动过** —— 它不能和「shell 跑过了但没
     * 回报去向」混为一谈。旧实现把两者都归进 `unknownPlans`，于是工具输出
     * "Outcome UNKNOWN (122) — check the recycle bin before retrying"，
     * 而真正的原因（"recycle bin unavailable after 3 consecutive failures"）
     * 被丢掉了。用户去查容量、权限、junction，查的全是无关的地方。
     */
    const notAttempted = outcome.ok === false && outcome.notAttempted === true
    /*
     * 短路时**每一条都有确定结论**：一个字节都没动过，全都在原地。
     * 它们进 `remainingPlans`（回落安全区）而不是 `unknownPlans`。
     */
    const recycledFromSummary = resolvedBySummary
      ? plans.filter((p) => !failedPaths.has(p.target))
      : recycledPlans
    const unknownPlans = resolvedBySummary || notAttempted
      ? []
      : ambiguousFailure
        ? plans.filter((p) => !succeededPaths.has(p.target))
        : plans.filter((p) => !failedPaths.has(p.target) && !succeededPaths.has(p.target))
    const remainingPlans = notAttempted
      ? plans
      : plans.filter((p) => failedPaths.has(p.target))

    for (const plan of remainingPlans) {
      const expected = fallbackSnapshots.get(plan.target)
      if (expected === undefined) {
        return { ok: false, text: '', error: `missing local identity snapshot for "${plan.target}"; refusing safe-zone fallback.` }
      }
      const changed = verifyTargetSnapshot(expected, plan.target, plan.description)
      if (changed !== undefined) return { ok: false, text: '', error: changed }
    }

    if (recycledFromSummary.length > 0 || unknownPlans.length > 0 || notAttempted) {
      const auditRecords: Array<Omit<AuditRecord, 'at'>> = recycledFromSummary.map((p) => ({
        event: 'delete',
        target: p.target,
        tool: 'safe_delete',
        detail: `destination=recycle-bin cls=${p.gate.classification}`,
      }))
      /*
       * 去向不明**不能**记成删除。审计里必须留下一条能事后追查的记录，
       * 否则「这条文件去哪了」就没有答案。
       */
      for (const p of unknownPlans) {
        auditRecords.push({
          event: 'delete',
          target: p.target,
          tool: 'safe_delete',
          detail: 'destination=recycle-bin outcome=UNKNOWN (the shell did not report this path)',
        })
      }
      if (failedPaths.size > 0) {
        auditRecords.push({
          event: 'delete',
          target: `${failedPaths.size} item(s)`,
          tool: 'safe_delete',
          detail: `destination=recycle-bin failed: ${(outcome.ok === true ? (outcome.failed ?? []) : []).slice(0, 3).join('; ') || 'see per-path records'}`,
        })
      }
      appendAuditBatch(ctx.stateDir, auditRecords)

      /*
       * ## 成功项不逐个列出（2026-11-10 复审 D10）
       *
       * 安全区分支早就是这么做的；回收站分支却把每条成功路径全量打印。
       * 1000 条 × 100–200 字符就是十万字符进模型上下文，而模型接下来
       * 通常只会说一句"删好了"。
       *
       * 失败与未知仍然逐条列（最多 10 条）—— 那些是需要模型处理的异常。
       */
      const shownSuccess = recycledFromSummary.slice(0, 3)
      const lines = shownSuccess.map((p) => `${p.target}  →  system recycle bin`)
      if (recycledFromSummary.length > shownSuccess.length) {
        lines.push(`  …and ${recycledFromSummary.length - shownSuccess.length} more`)
      }
      /*
       * ## 短路时把真实原因放到最前面（2026-11-18 用户事故）
       *
       * 熔断短路时整批**一个字节都没动**，而原因早就在 `outcome.reason` 里
       * （"recycle bin unavailable after 3 consecutive failures; retrying
       * automatically in 30s"）。旧代码把它丢掉、只输出 "Outcome UNKNOWN"，
       * 用户于是去查容量、权限、junction —— 查的全是无关的地方。
       *
       * 这段话必须排在成功/失败明细之前：它是这一整批的**唯一**结论。
       */
      if (notAttempted && outcome.ok === false && typeof outcome.reason === 'string' && outcome.reason !== '') {
        lines.unshift(
          `NOT ATTEMPTED — nothing was deleted and nothing is at risk: ${outcome.reason}`,
          `All ${plans.length} item(s) are still at their original paths.`,
        )
      }
      if (unknownPlans.length > 0) {
        lines.push('', `Outcome UNKNOWN (${unknownPlans.length}) — check the recycle bin before retrying:`)
        for (const p of unknownPlans.slice(0, 10)) lines.push(`  ${p.target}`)
        if (unknownPlans.length > 10) lines.push(`  …and ${unknownPlans.length - 10} more`)
      }
      if (failedPaths.size > 0) {
        lines.push('', `Not recycled (${failedPaths.size}):`)
        const shownFailed = [...failedPaths].slice(0, 10)
        for (const p of shownFailed) lines.push(`  ${p}`)
        if (failedPaths.size > shownFailed.length) {
          lines.push(`  …and ${failedPaths.size - shownFailed.length} more`)
        }
        const reasons = outcome.failed ?? []
        if (reasons.length > 0) {
          lines.push('  Reasons:')
          for (const line of reasons.slice(0, 5)) lines.push(`    ${line}`)
        }
      }
      if (remainingPlans.length > 0) {
        lines.push('', `Falling back to the safe zone for ${remainingPlans.length} item(s).`)
      }
      if (failed.length > 0) {
        lines.push('', `Skipped (${failed.length}):`)
        for (const item of failed.slice(0, 10)) lines.push(`  ${item.target} — ${item.error}`)
        if (failed.length > 10) lines.push(`  …and ${failed.length - 10} more`)
      }
      lines.push(
        '',
        `Moved ${recycledFromSummary.length} item(s) to the system recycle bin. ` +
          'Restore them from the recycle bin itself — this deletion is not tracked in the safe zone.',
      )
      /*
       * ## 状态不明不能报告成功（2026-11-10 复审 D08）
       *
       * `unknownPlans` 是「回收站没告诉我们这条去哪了」的那一批。旧代码在这里
       * 仍然 `return { ok: true }` —— 模型只看 `ok`，就会以为删成功继续往下做，
       * 而文件可能还在原地。
       *
       * 只要有一条状态不明，`ok` 必须是 `false`；文本里仍然给出明细。
       */
      if (remainingPlans.length === 0 && unknownPlans.length === 0) {
        return { ok: true, text: lines.join('\n') }
      }
      /*
       * 还有条目要回落：**只对确定仍在原处的那几条**走安全区，
       * 然后把两段结果拼在一起返回。
       */
      const fallback = await moveManyToSafeZone(
        ctx.stateDir,
        remainingPlans.map((p) => p.target),
        {
          retentionDays: ctx.retentionDays,
          now: ctx.now(),
          ...(ctx.crossVolumeCopy === true ? { crossVolumeCopy: true } : {}),
          ...(boundedReason === undefined ? {} : { reason: boundedReason }),
        },
      )
      const fallbackAudit: Array<Omit<AuditRecord, 'at'>> = []
      let fallbackMoved = 0
      for (const item of fallback) {
        if (item.entry !== undefined) {
          fallbackMoved += 1
          fallbackAudit.push({
            event: 'delete',
            target: item.path,
            tool: 'safe_delete',
            detail: `id=${item.entry.id} batch (fell back from recycle-bin)`,
          })
        } else {
          failed.push({ target: item.path, error: item.error ?? 'unknown error' })
        }
      }
      appendAuditBatch(ctx.stateDir, fallbackAudit)
      if (fallbackMoved > 0) {
        lines.push('', `Fell back to the safe zone: ${fallbackMoved} item(s) moved there and can be restored with safe_zone_restore.`)
      }
      /*
       * 短路时把**真实原因**再说一遍（2026-11-18）。
       *
       * 上面那段 `NOT ATTEMPTED` 说明"为什么没进回收站"，这里补"所以它们
       * 去了哪里"。两段一起读，用户才不用去查容量/权限/junction。
       */
      if (notAttempted && outcome.ok === false && typeof outcome.reason === 'string' && outcome.reason !== '') {
        lines.push(
          '',
          `Recycle bin was not attempted (${outcome.reason}); ` +
            `${fallbackMoved} of ${plans.length} item(s) were moved into the safe zone instead.`,
        )
      }
      const fallbackFailures = failed.slice(immediatelyRejectedCount)
      if (fallbackFailures.length > 0) {
        lines.push('', `Still not handled (${fallbackFailures.length}):`)
        for (const item of fallbackFailures.slice(0, 10)) lines.push(`  ${item.target} — ${item.error}`)
      }
      if (ctx.afterMove !== undefined) await ctx.afterMove()
      /*
       * 走到这里意味着有回收站拒绝的条目 —— 它们要么成功回落进安全区、
       * 要么在 `failed` 里。
       *
       * 判据是「每条都有确定结论」：`unknownPlans` 为空（没有去向不明的）
       * 且 `failed` 为空（回落的也成功了），才算成功（2026-11-10 复审 D08）。
       * 只是 `ok:false` 会让"回收站拒绝但安全区接住"这种正常情况也报失败，
       * 那是另一种撒谎。
       */
      return { ok: unknownPlans.length === 0 && failed.length === 0, text: lines.join('\n') }
    }
    // 回落：把原因记进审计，让用户能看到「本想进回收站，结果进了安全区」。
    appendAuditBatch(ctx.stateDir, [
      {
        event: 'delete',
        target: `${plans.length} item(s)`,
        tool: 'safe_delete',
        detail: `destination=recycle-bin fell back to safe zone: ${outcome.ok ? 'partial report' : outcome.reason}`,
      },
    ])
  }

  for (const plan of plans) {
    const changed = verifyExecutionTarget(ctx, plan.target, plan.description)
    if (changed !== undefined) return { ok: false, text: '', error: changed }
  }
  const batch = await moveManyToSafeZone(
    ctx.stateDir,
    plans.map((p) => p.target),
    {
      retentionDays: ctx.retentionDays,
      now: ctx.now(),
      ...(ctx.crossVolumeCopy === true ? { crossVolumeCopy: true } : {}),
      ...(boundedReason === undefined ? {} : { reason: boundedReason }),
    },
  )

  // 逐条记账（审计要一条一条写，这是记录不是批处理）。
  /*
   * 记账：审计**一次批量写入**，不是逐条写。
   *
   * 实测 1000 条逐条 `appendAudit` 要 728 ms（每条 6 次系统调用做半行检查），
   * 比移动本身（347 ms）还贵。批量入口只需要在批首检查一次半行。
   */
  const auditRecords: Array<Omit<AuditRecord, 'at'>> = []
  for (const item of batch) {
    if (item.entry !== undefined) {
      moved.push(`${item.path}  →  id ${item.entry.id}`)
      movedBytes += item.entry.bytes
      auditRecords.push({
        event: 'delete',
        target: item.path,
        tool: 'safe_delete',
        detail: `id=${item.entry.id} batch`,
      })
    } else {
      failed.push({ target: item.path, error: item.error ?? 'unknown error' })
    }
  }
  appendAuditBatch(ctx.stateDir, auditRecords)

  // 清理：批量移动完成后按原逻辑触发一次（`afterMove` 是可选的）。
  if (ctx.afterMove !== undefined) await ctx.afterMove()

  /*
   * 输出按次计费，所以批量结果**不逐个列出成功项**。
   *
   * 删除 100 个文件时，逐条打印路径 + id 会产生几千 token，而模型接下来通常
   * 只会说一句"删好了"。真正需要知道的是：删了几个、失败的是哪几个、怎么取回。
   *
   * 失败项仍然逐条列出 —— 那些是需要处理的异常，模型必须看到。
   * 完整清单在 safe_zone_list 里，需要时再查。
   */
  const lines: string[] = [`Deleted ${moved.length} of ${paths.length} item(s) into the safe zone (${humanBytes(
    movedBytes,
  )}).`]
  // 少量成功项时列出路径（方便用户核对）；多了就只给数量。
  if (moved.length <= 5) {
    lines.push(...moved.map((m) => `  ${m}`))
  } else {
    lines.push(...moved.slice(0, 3).map((m) => `  ${m}`), `  …and ${moved.length - 3} more`)
  }
  if (failed.length > 0) {
    lines.push('', `Failed (${failed.length}) — these were NOT moved:`)
    lines.push(...failed.map((f) => `  ${f.target} — ${f.error}`))
  }
  lines.push('', `Restorable with safe_zone_restore for ${ctx.retentionDays} day(s).`)
  return { ok: failed.length === 0, text: lines.join('\n') }
}

/** 创建全部工具。 */
export function createTools(deps: ToolDeps): ToolDefinition[] {
  const now = deps.now ?? (() => Date.now())
  /** 已消费的审批快照；同一执行对象不能重复授权第二次删除。 */
  const consumedSnapshots = new WeakSet<DeleteExecutionSnapshot>()

  /** 上次真正跑清理的时间；`null` 表示本进程还没跑过。 */
  let lastPruneAt: number | null = null

  /**
   * 按间隔触发自动清理 —— **只投递请求，不执行**。
   *
   * ## 为什么不能在这里 await 清理
   *
   * 这个函数挂在 6 个工具的 `beforeExecute` 上。2026-10-30 的事故就是它：
   * 它 `await pruneNow()`，后者同步调用系统回收站，28724 条要 8.4 小时，
   * 事件循环被占住，宿主连会话历史都加载不出来。
   *
   * 现在它只做两件事：
   *   1. 判断是否到间隔（读一个小 JSON，或直接按进程内计时器跳过）；
   *   2. 派生一个**独立子进程**去真正清理（`spawn`，几毫秒返回）。
   *
   * 主进程完全不等待清理结果 —— UI 响应与清理耗时彻底解耦。
   */
  const AUTO_PRUNE_INTERVAL_MS = 60 * 60 * 1000

  const pruneIfDue = async (): Promise<void> => {
    if (valueOf(deps.autoPrune) === false) return
    const at = now()
    if (lastPruneAt !== null && at - lastPruneAt < AUTO_PRUNE_INTERVAL_MS) return
    lastPruneAt = at
    try {
      /*
       * 只投递。`requestCleanup` 内部派生 detached 子进程后立即返回；
       * 即使子进程要跑几小时，这次工具调用也早已返回。
       */
      await requestCleanup({
        stateDir: deps.stateDir,
        limit: MAX_PRUNE_PER_RUN,
        minIntervalMs: AUTO_PRUNE_INTERVAL_MS,
        // 自动清理只动过期条目 —— 用户没要求清空，不该碰新鲜的。
        mode: 'expired',
      })
    } catch {
      /* 调度失败不该让工具调用失败 */
    }
  }

  const safeDelete = makeTool({
    name: 'safe_delete',
    description: () =>
      // 工具描述在每次请求里都会发给模型，是最该精简的地方。
      // 原来这里把「batch 更省」「危险路径要审批」「先 preview」各说了两遍
      // （描述里一遍、参数描述里一遍），压掉重复不损失任何信息。
      /*
       * ## 文案必须与「删除去向」配置一致（2026-11-05 复审 A10）
       *
       * 旧描述写死「移入安全区，可用 safe_zone_restore 取回」。配置支持
       * `deleteDestination = recycle-bin` 之后，那句话在半个产品里是假的：
       * 条目直接进系统回收站，`safe_zone_restore` 找不回它。
       *
       * 现在按 deps 里的实际目的地生成描述。模型读到的是**这个部署**的行为。
       */
      (normalizeDestination(valueOf(deps.destination)) === 'recycle-bin'
        ? 'Delete files/directories through DSH\'s sanctioned delete path. This deployment is configured to hand them to the system recycle bin, which keeps their original location — restore from the recycle bin itself; the safe zone does not track them. '
        : 'Move files/directories into the safe zone (restorable via safe_zone_restore). This is the ONLY sanctioned way to delete in DSH; raw shell deletes are blocked. ') +
      'Pass `paths` to delete several in one call — one approval covers the batch. ' +
      'To clear generated output, prefer `root` + `match` (e.g. root a `.tmp` dir, match `**/*.log`) over enumerating files yourself: one call, one approval, and it stays O(n). ' +
      'Dangerous paths (home dir, plugin sources, profile manifests, node_modules) need user approval; ordinary workspace files move silently. ' +
      'Use `preview: true` to see what would move without moving it.',
    parameters: {
      path: { type: 'string', description: 'One absolute path (file or directory). Mutually exclusive with `paths` and `root`.' },
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Several absolute paths in one call. Mutually exclusive with `path` and `root`.',
      },
      root: {
        type: 'string',
        description:
          'Directory to search in. Required by match/olderThan/exclude. The root itself is never deleted, only matched items inside it.',
      },
      match: {
        type: 'string',
        description: 'Glob relative to `root`: `**` any depth, `*` one level, `?` one char, `{a,b}` alternatives. Omit to match every file.',
      },
      olderThan: {
        type: 'string',
        description: 'Only items modified longer ago than this: 30m, 6h, 7d. A bare number means days.',
      },
      exclude: {
        type: 'array',
        items: { type: 'string' },
        description: 'Glob patterns relative to `root` to skip, e.g. `keep/**`. Exclude wins over match.',
      },
      preview: { type: 'boolean', description: 'Describe only; change nothing.' },
      reason: { type: 'string', description: 'Why this is deleted (recorded in audit).' },
      force: { type: 'boolean', description: 'Ignored; a model-set flag is never user approval.' },
    },
    beforeExecute: pruneIfDue,
    async execute(args, context) {
      const targets = normaliseDeleteTargets(args)
      if (targets.error !== undefined) return { ok: false, text: '', error: targets.error }
      const executionSnapshot = deps.executionSnapshot?.(context)
      if (deps.executionSnapshot !== undefined && executionSnapshot === undefined && args.preview !== true) {
        return {
          ok: false,
          text: '',
          error: 'missing approval snapshot for this safe_delete call; nothing was moved. Retry the call.',
        }
      }
      if (executionSnapshot !== undefined && args.preview !== true) {
        if (consumedSnapshots.has(executionSnapshot)) {
          return {
            ok: false,
            text: '',
            error: 'this approval snapshot was already consumed; each safe_delete execution requires a fresh snapshot.',
          }
        }
        consumedSnapshots.add(executionSnapshot)
        if (executionSnapshot.exclude !== undefined) {
          executionSnapshot.exclude = Object.freeze([...executionSnapshot.exclude])
        }
      }

      const currentRetentionDays = valueOf(deps.retentionDays) ?? 1
      const currentConfirmFileCount = valueOf(deps.confirmFileCount) ?? 0
      const currentConfirmBytes = valueOf(deps.confirmBytes) ?? 0
      const currentCrossVolumeCopy = valueOf(deps.crossVolumeCopy) === true
      const currentDestination = executionSnapshot?.destination ?? valueOf(deps.destination)

      /*
       * 审批后配置被 volatile 更新时，旧卡片的授权范围不再覆盖新配置。
       * 在枚举/移动前拒绝，避免“批准时 2 GB、执行时 1 字节”仍复用旧批准。
       */
      if (executionSnapshot !== undefined && args.preview !== true) {
        const changedConfig =
          executionSnapshot.retentionDays !== currentRetentionDays ||
          executionSnapshot.confirmFileCount !== currentConfirmFileCount ||
          executionSnapshot.confirmBytes !== currentConfirmBytes ||
          executionSnapshot.crossVolumeCopy !== currentCrossVolumeCopy
        if (changedConfig) {
          return {
            ok: false,
            text: '',
            error:
              'the approval configuration changed after the hook ran (retention/threshold/cross-volume); ' +
              'nothing was moved. Retry the call so the new configuration can be approved.',
          }
        }
      }

      /*
       * 模式形态（`root` + `match`/`olderThan`/`exclude`）到这里才枚举。
       *
       * `normaliseDeleteTargets` 故意只返回 root —— 它在 pre-execute 钩子里
       * 每次工具调用都跑，不能扫盘（node_modules 量级要 529 ms）。
       * 到了执行体，说明用户确实要执行，枚举一次是必要的。
       */
      const usesPatternForm =
        typeof args.root === 'string' && args.root.trim() !== ''
      let resolvedPaths = targets.paths
      let effectiveSnapshot = executionSnapshot
      if (usesPatternForm) {
        const rootPath = path.resolve(args.root as string)
        if (executionSnapshot?.pattern === true && executionSnapshot.root === undefined) {
          return {
            ok: false,
            text: '',
            error: 'the pattern approval snapshot is missing the root identity; refusing to enumerate without a fail-closed boundary.',
          }
        }
        if (executionSnapshot?.root !== undefined) {
          const rootChanged = verifyTargetIdentity(executionSnapshot.root, rootPath)
          if (rootChanged !== undefined) return { ok: false, text: '', error: rootChanged }
        }
        if (executionSnapshot !== undefined) {
          const expectedMatch = executionSnapshot.match ?? ''
          const expectedOlder = executionSnapshot.olderThan ?? ''
          const actualMatch = typeof args.match === 'string' ? args.match.trim() : ''
          const actualOlder = typeof args.olderThan === 'string' ? args.olderThan.trim() : ''
          const expectedExclude = executionSnapshot.exclude ?? []
          const actualExclude = Array.isArray(args.exclude)
            ? args.exclude.filter((value): value is string => typeof value === 'string').map((value) => value.trim())
            : []
          const excludeChanged = expectedExclude.length !== actualExclude.length ||
            expectedExclude.some((value, index) => value !== actualExclude[index])
          if (expectedMatch !== actualMatch || expectedOlder !== actualOlder || excludeChanged) {
            return {
              ok: false,
              text: '',
              error: 'pattern selectors (match/olderThan/exclude) differ from the approved snapshot; refusing to enumerate a different deletion set.',
            }
          }
        }
        const matched = resolveMatchedTargets(args)
        if (matched.paths.length === 0) {
          /*
           * 「没匹配到」必须报错，不能静默成功。
           *
           * 用户看到 ok 会以为删掉了；实际可能只是模式写错（`*.log` 写成
           * `*.1og`）或 root 指错目录。扫过多少条一并给出，便于判断是哪种。
           */
          const bits: string[] = []
          if (typeof args.match === 'string') bits.push(`pattern "${args.match}"`)
          if (typeof args.olderThan === 'string') bits.push(`older than ${args.olderThan}`)
          const excl = Array.isArray(args.exclude) && args.exclude.length > 0 ? ` (excluded ${args.exclude.length})` : ''
          return {
            ok: false,
            text: '',
            error:
              `no files matched in ${args.root}` +
              (bits.length > 0 ? ` for ${bits.join(' and ')}` : '') +
              excl +
              `; scanned ${matched.scanned} entries`,
          }
        }
        if (matched.truncated) {
          return {
            ok: false,
            text: '',
            error:
              `matched too many entries (stopped after ${matched.scanned}); ` +
              'narrow the pattern or use a deeper root to keep the batch reviewable',
          }
        }
        resolvedPaths = matched.paths
        if (executionSnapshot !== undefined) {
          const enumerated = matched.paths
            .map((target) => captureTargetSnapshot(target))
            .filter((target): target is NonNullable<typeof target> => target !== undefined)
          effectiveSnapshot = { ...executionSnapshot, pattern: false, targets: enumerated }
        }
      }

      const deleteCtx = {
        stateDir: deps.stateDir,
        env: deps.env,
        retentionDays: currentRetentionDays,
        confirmFileCount: currentConfirmFileCount,
        confirmBytes: currentConfirmBytes,
        ...(currentCrossVolumeCopy ? { crossVolumeCopy: true } : {}),
        /*
         * 目的地与批量回收站实现都从 deps 透传：
         * 前者决定走哪条路，后者让测试不必真的调 PowerShell。
         */
        destination: currentDestination,
        ...(deps.recyclerMany === undefined ? {} : { recycler: deps.recyclerMany }),
        ...(deps.permanentDeleteRisk === undefined
          ? {}
          : { permanentDeleteRisk: deps.permanentDeleteRisk }),
        /* 有界枚举同样透传：否则这条路仍然会把每个目录判成 unknown。 */
        /* 有界枚举同样透传：否则这条路仍然会把每个目录判成 unknown。 */
        ...(deps.makeMeasureBounded === undefined ? {} : { makeMeasureBounded: deps.makeMeasureBounded }),
        // 空间预告现在只剩"跨盘复制会不会写不下"这一项。
        requestApproval: deps.requestApproval,
        ...(effectiveSnapshot === undefined ? {} : { executionSnapshot: effectiveSnapshot }),
        now,
        /*
         * 删除之后的顺带清理：同样只**投递**，不执行。
         *
         * 这个回调在 `safe_delete` 的执行体里跑，是用户正在等待的路径。
         * 改成派生独立进程后，删除本身的耗时就与清理规模彻底无关了。
         */
        afterMove: async () => {
          try {
            await requestCleanup({
              stateDir: deps.stateDir,
              limit: MAX_PRUNE_PER_RUN,
              minIntervalMs: AUTO_PRUNE_INTERVAL_MS,
              // 删除后顺带清理：同样只动过期条目。
              mode: 'expired',
            })
          } catch {
            /* 调度失败不影响删除结果 */
          }
          return []
        },
      }
      const base = {
        preview: args.preview === true,
        ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
      }

      // 单路径：保持原有行为不变。
      if (resolvedPaths.length === 1) {
        const result = await deletePath({ ...base, path: resolvedPaths[0] as string }, deleteCtx)
        if (!result.ok) return { ok: false, text: '', error: result.error }
        if (result.kind === 'preview') return { ok: true, text: describePreview(result, currentRetentionDays, normalizeDestination(currentDestination)) }
        if (result.kind === 'recycled') return { ok: true, text: describeRecycled(result) }
        return { ok: true, text: describeMoved(result, currentRetentionDays) }
      }

      // 多路径：合并成一次审批，批量执行（索引只写一次），汇总结果。
      return deleteMany(resolvedPaths, base, deleteCtx)
    },
  })

  const safeZoneList = makeTool({
    name: 'safe_zone_list',
    description: 'List what is currently in the safe zone, newest last, with ids you can pass to safe_zone_restore.',
    parameters: {
      limit: { type: 'integer', description: 'Max entries to show (default 20).' },
    },
    beforeExecute: pruneIfDue,
    async execute(args) {
      /*
       * 用 detailed 版本，好把"索引损坏"和"安全区是空的"区分开。
       *
       * 2026-10-30 复审 P2-07：`listSafeZone` 在索引损坏时返回空数组，
       * 于是这个工具会告诉用户"safe zone is empty" —— 而实际上里面可能
       * 躺着几万个条目，只是索引读不出来。那会让人以为没东西可恢复。
       */
      const { entries, corrupt } = await listSafeZoneDetailed(deps.stateDir)
      if (corrupt !== undefined) {
        return {
          ok: false,
          text: '',
          error:
            `the safe zone index is corrupt and cannot be read: ${corrupt}\n` +
            'Entries may still exist on disk under items/. Nothing has been deleted. ' +
            'Repair or move aside index.json, then retry. Deletions are refused while the index is unreadable.',
        }
      }
      if (entries.length === 0) return { ok: true, text: 'safe zone is empty' }
      /*
       * 默认只显示 20 条（原来是 50）。
       *
       * 输出按次计费：50 条 × 完整绝对路径 + ISO 日期 ≈ 700 token，而模型多数
       * 时候只想确认"有没有东西 / 最新的几个是什么"。真要看全部它会显式传 limit。
       *
       * 日期也从完整 ISO 截成 `MM-DD`：年份和毫秒对"哪天过期"没有信息量。
       */
      /*
       * **上限 200**，与 `safe_zone_journal` 对齐（2026-10-30 复审 SD-08）。
       *
       * 第一版是 `Math.max(1, Number(args.limit) || 20)` —— 没有上限。
       * 模型若传 `limit: 100000`，会把全部条目的绝对路径、日期、ID 都塞进
       * 上下文。既烧 Token，也把用户主目录结构不必要地送进模型上下文。
       *
       * 200 与 journal 一致；真要更多就分页或按条件筛。
       */
      const limit = clampLimit(args.limit)
      const shown = entries.slice(-limit)
      const lines = shown.map(
        (e) =>
          `${e.id}  ${e.isDirectory ? '[dir] ' : '[file]'}  ${humanBytes(e.bytes)}  ` +
          `${new Date(e.expiresAt).toISOString().slice(5, 10)}  ${e.originalPath}`,
      )
      return {
        ok: true,
        text:
          `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} in the safe zone` +
          ` (${humanBytes(safeZoneBytes(entries))}):\n` +
          lines.join('\n') +
          (entries.length > shown.length
            ? limit >= 200
              ? `\n… ${entries.length - shown.length} older entr(ies) not shown; this view is capped at 200 — ` +
                'restore or clear entries to shorten the list rather than paging further'
              : `\n… ${entries.length - shown.length} older entr(ies) not shown; pass a larger limit (max 200)`
            : ''),
      }
    },
  })

  const safeZoneRestore = makeTool({
    name: 'safe_zone_restore',
    description:
      'Restore an item from the safe zone back to where it was deleted from. If that path is occupied, it restores next to it with a .restored-<timestamp> suffix instead of overwriting.',
    parameters: {
      id: { type: 'string', required: true, description: 'Safe-zone id (from safe_delete or safe_zone_list).' },
    },
    beforeExecute: pruneIfDue,
    async execute(args) {
      const id = String(args.id ?? '')
      if (id === '') return { ok: false, text: '', error: 'id is required' }
      const { restoredTo } = await restoreFromSafeZone(deps.stateDir, id)
      appendAudit(deps.stateDir, { event: 'restore', target: restoredTo, tool: 'safe_zone_restore', detail: `id=${id}` })
      return { ok: true, text: `restored to: ${restoredTo}` }
    },
  })

  const safeZoneStatus = makeTool({
    name: 'safe_zone_status',
    description:
      'Show the safe zone state: entry count, total size, retention window, and background cleanup progress.',
    parameters: {},
    beforeExecute: pruneIfDue,
    async execute() {
      /*
       * `safe_zone_status` 只需要三个数：条数、总字节、**最早一条**。
       *
       * 2026-10-30 复审 P2-05 的实测：3 万条索引解析 575 ms、排序 324 ms。
       * 解析不可避免（索引是 JSON 数组），但排序完全可以省 —— 这里
       * 只需要最小值，扫一遍就行，不必把整表排好。
       *
       * 这条路径在**主进程**里跑，所以省下的 300 ms 是直接还给宿主的。
       */
      const { entries, corrupt } = await listSafeZoneUnordered(deps.stateDir)
      const total = safeZoneBytes(entries)
      let next = entries[0]
      for (const e of entries) {
        if (next === undefined || e.movedAt < next.movedAt) next = e
      }
      const job = readCleanupJob(deps.stateDir)
      // 输出按次计费，尽量用短标签。`state dir` 这类模型用不上的信息压成 dir。
      return {
        ok: true,
        text: [
          `dir: ${deps.stateDir}`,
          /*
           * 索引损坏时必须显式说出来。
           *
           * 否则 `entries: 0` 会被读成"安全区是空的"，而实际上里面可能
           * 有几万个条目只是索引读不出来 —— 用户会以为没东西可恢复。
           */
          ...(corrupt === undefined
            ? [`entries: ${entries.length}  size: ${humanBytes(total)}`]
            : [
                `entries: UNKNOWN — index corrupt (${corrupt})`,
                'entries may still exist on disk under items/; nothing was deleted',
              ]),
          `retention: ${valueOf(deps.retentionDays) ?? 1}d (time-only, no capacity cap)`,
          `auto prune: ${valueOf(deps.autoPrune) === false ? 'off (manual only)' : 'on'}`,
          /*
           * 清理现在跑在**独立进程**里，所以这里显示的是任务状态，
           * 而不是"下次工具调用时才会清理"。
           *
           * 用户需要区分三种情况：没跑过 / 正在跑 / 上次失败。
           * 只说 on/off 会让人以为清理是同步的。
           */
          job === null
            ? 'cleanup: never run'
            : `cleanup: ${job.outcome}${job.outcome === 'running' ? ` (pid ${job.pid ?? '?'})` : ''}` +
              `${job.recycled > 0 ? `, recycled ${job.recycled}` : ''}` +
              `${job.skipped > 0 ? `, skipped ${job.skipped}` : ''}` +
              `${job.lastError === undefined ? '' : `, last error: ${job.lastError}`}` +
              `${job.blockedReason === undefined ? '' : `, blocked: ${job.blockedReason}`}`,
          // 清理去哪是用户最该知道的一点：进回收站（可还原）还是永久删。
          `prune to: ${canRecycle() ? 'system recycle bin (restorable)' : `NOT SUPPORTED on ${process.platform} — entries stay put`}`,
          `confirm over: ${describeThresholds(deps)}`,
          next !== undefined ? `oldest expires in ${Math.max(0, Math.round((next.expiresAt - now()) / 86_400_000))}d` : 'safe zone is empty',
        ].join('\n'),
      }
    },
  })

  const safeZoneCheck = makeTool({
    name: 'safe_zone_check',
    description:
      'Read-only health check of the composition under $DSH_HOME: profile package.json parseable, cordis.patch.yml readable, ' +
      'row ids not duplicated across layers (duplicates break the next boot). Writes nothing.',
    parameters: {},
    beforeExecute: pruneIfDue,
    async execute() {
      /*
       * `ok` 必须反映体检结果（2026-11-01 审查 SD-18）。
       *
       * 第一版无条件 `return { ok: true, text: ... }` —— 即使输出里写着
       * `[FAIL]` 和 "Fix the FAIL items before restarting dsh"，结构化字段
       * 仍然是成功。
       *
       * 模型与 UI 通常先看 `ok`：一个"失败但 ok=true"的结果会被当成通过，
       * 而这恰恰是体检唯一要防的事。
       */
      const text = checkComposition(deps.env)
      return { ok: text.includes('[FAIL]') ? false : true, text }
    },
  })

  const safeZoneJournal = makeTool({
    name: 'safe_zone_journal',
    description:
      'Tail the audit trail: every blocked shell delete, blocked write to a boot-critical file, approval ask, deletion, restore and prune, newest first. ' +
      'Use it to answer "what happened" rather than "what is in the safe zone now".',
    parameters: {
      n: { type: 'integer', description: 'Number of records to show (default 20, max 200).' },
    },
    beforeExecute: pruneIfDue,
    async execute(args) {
      const limit = clampLimit(args.n)
      const records = readAudit(deps.stateDir, limit)
      if (records.length === 0) return { ok: true, text: 'journal is empty' }
      return {
        ok: true,
        text: records
          .map((r) => {
            const when = r.at.slice(0, 19).replace('T', ' ')
            const parts = [when, r.event]
            if (r.tool !== undefined) parts.push(`tool=${r.tool}`)
            if (r.target !== undefined) parts.push(r.target)
            if (r.detail !== undefined) parts.push(`(${r.detail})`)
            return parts.join('  ')
          })
          .join('\n'),
      }
    },
  })

  return [safeDelete, safeZoneList, safeZoneRestore, safeZoneStatus, safeZoneCheck, safeZoneJournal]
}

/**
 * 只读体检：不写任何文件、不建快照。
 *
 * 检查项：profile 的 `package.json` 可解析、`cordis.patch.yml` 可读且非空、
 * 行 id 不跨层重复。
 */
export function checkComposition(env: ClassifyEnv): string {
  const dshHome = env.dshHome ?? path.join(env.home, '.dsh')
  const profilesRoot = path.join(dshHome, 'profiles')
  const lines: string[] = []
  let failed = false

  const profileDirs: string[] = []
  try {
    for (const name of readdirSync(profilesRoot)) {
      const dir = path.join(profilesRoot, name)
      if (existsSync(path.join(dir, 'package.json'))) profileDirs.push(dir)
    }
  } catch {
    /* 没有 profiles 目录时只是空检查 */
  }

  const rowIdsByFile = new Map<string, Map<string, string>>()

  for (const dir of profileDirs) {
    const manifest = path.join(dir, 'package.json')
    try {
      JSON.parse(readFileSync(manifest, 'utf8'))
      lines.push(`[ok] ${manifest}`)
    } catch (error) {
      failed = true
      lines.push(`[FAIL] ${manifest} — ${error instanceof Error ? error.message : String(error)}`)
    }

    const patch = path.join(dir, 'cordis.patch.yml')
    if (existsSync(patch)) {
      try {
        const text = readFileSync(patch, 'utf8')
        if (text.trim() === '') {
          failed = true
          lines.push(`[FAIL] ${patch} — empty patch file`)
        } else {
          lines.push(`[ok] ${patch}`)
          const ids = new Map<string, string>()
          /*
           * ## 同文件内的重复 id 必须在读取时立刻发现（2026-11-01 审查 SD-18）
           *
           * 第一版只做 `ids.set(id, ...)` —— 同一个 patch 里出现两行同 id 时，
           * 后者覆盖前者，Map 里只剩一个。而后续的重复检查只比较**不同 Map
           * 之间**（跨 profile），同文件内的重复永远不会被发现。
           *
           * 隔离验证：一个 cordis.patch.yml 里两行同 id，`checkComposition`
           * 仍然 PASS 并输出 "safe to restart" —— 而宿主加载时可能只认其中
           * 一个，用户以为配了两个。
           */
          const duplicatesInFile: string[] = []
          let line = 0
          for (const raw of text.split(/\r?\n/)) {
            line += 1
            const match = /^\s*-\s+id:\s*(\S+)/.exec(raw)
            if (match === null) continue
            const id = match[1]!
            const previous = ids.get(id)
            if (previous !== undefined) {
              duplicatesInFile.push(`${id}（${previous} 与 ${patch}:${line}）`)
              continue
            }
            ids.set(id, `${patch}:${line}`)
          }
          if (duplicatesInFile.length > 0) {
            failed = true
            lines.push(`[FAIL] ${patch} — duplicate row id(s) in the same patch:`)
            for (const d of duplicatesInFile) lines.push(`       ${d}`)
          }
          rowIdsByFile.set(patch, ids)
        }
      } catch (error) {
        failed = true
        lines.push(`[FAIL] ${patch} — ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  // 跨层重复行 id：「一行只能出现在一个层里」，重复会让下次启动失败。
  const seen = new Map<string, string>()
  for (const [, ids] of rowIdsByFile) {
    for (const [id, where] of ids) {
      const previous = seen.get(id)
      if (previous !== undefined) {
        failed = true
        lines.push(`[FAIL] duplicate row id "${id}": ${previous} and ${where}`)
      } else {
        seen.set(id, where)
      }
    }
  }

  if (profileDirs.length === 0) lines.push('no profiles found to check')

  lines.unshift(`safe_zone_check: ${failed ? 'FAIL' : 'PASS'}`)
  lines.push(failed ? 'Fix the FAIL items before restarting dsh.' : 'Composition looks safe to restart.')
  return lines.join('\n')
}

/*
 * 转导出这些给脚本用。
 *
 * `moveToSystemRecycleBin` 额外导出：`scripts/sync-install.mjs` 需要把陈旧的
 * 构建产物移进回收站而不是硬删 —— 与本插件「删除可撤回」的理念保持一致。
 */
export {
  moveToSafeZone,
  restoreFromSafeZone,
  listSafeZone,
  destroyEntry,
  isEmptySafeZone,
  moveToSystemRecycleBin,
}
