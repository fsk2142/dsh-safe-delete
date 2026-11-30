/**
 * worker 侧的清理执行：先聚合、再批量回收。
 *
 * ## 两个优化叠在一起
 *
 * ### 1. 批量回收（实测 47 倍）
 *
 * 逐条调系统回收站：`28724 × 1049 ms ≈ 8.4 小时`。
 *
 * 回收站是**按目录树**工作的 —— 把一个装了 N 个条目的目录整体送进去，只需
 * **一次** shell 调用。实测（Windows，同卷）：
 *
 * | 方式 | 50 条 | 外推 28,724 条 |
 * |---|---|---|
 * | 逐条 | 52 秒 | 8.4 小时 |
 * | 聚合后一次 | **1.1 秒** | **约 17 秒** |
 *
 * 聚合本身是**同卷 rename**，实测 0.56 ms/个。
 *
 * ### 2. 分批 + 上限（保证可恢复）
 *
 * 不能一次性把几万条塞进一个目录：中途崩溃就没有中间状态。所以按批处理，
 * 每批最多 `BATCH_SIZE` 条，每批结束更新一次索引。
 *
 * ## 失败保守
 *
 * 聚合阶段任何一条失败：**只回滚本批**，不动其他条目，也不动索引里的记录。
 *
 * 回收阶段失败（`recycler` 报错、或报成功但批次目录里内容还在）：**优先把
 * 内容搬回 `items/`**，让用户还能 `safe_zone_restore`。只有搬不回去的（目标
 * 被占用、权限不足）才留在批次目录并保留 manifest —— 那时数据仍在磁盘上，
 * 下次启动的恢复扫描会再试。
 *
 * 闸门拒绝（策略/配额无法证明可恢复）走同一套回滚：内容原样回 `items/`，
 * 安全区条目不变，只是这一轮没清成。
 *
 * 绝不因为"回收失败"就永久删除用户内容。
 *
 * @module dsh-safe-delete/cleanup-run
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import type { PermanentDeleteRisk, Recycler } from './recycle'
import { appendAudit, appendAuditBatch } from './audit'
import { assessQuota, detectPermanentDeleteRisk, moveToSystemRecycleBin } from './recycle'
import { listSafeZone, releaseDeadEntryClaim, tryAcquireEntryClaim, writeIndexFiltered } from './store'
import { selectForPrune } from './prune'
import { listBatchIds, recoverAllBatches, updateManifestStatus, writeManifest } from './batch-manifest'

/**
 * 后台回收前的安全闸门结论。
 *
 * ## 为什么 Worker 必须自己判（2026-11-10 复审 D01）
 *
 * `safe_delete` 进回收站前会查 `NoRecycleFiles` / `NukeOnDelete` 与每卷配额，
 * 命中就弹审批。而安全区条目**到期之后**由后台 Worker 送回收站 —— 那条路径
 * 此前**一个检查都没有**。
 *
 * 后果：用户以为"到期后还有系统回收站这层保险"，实际在 `NukeOnDelete=1`
 * 或配额不足的机器上，Worker 会在无人值守的深夜把内容永久删掉。
 * 而 Worker 没有审批通道，唯一正确的动作是**留在安全区**。
 */
export type RecycleGate =
  | { kind: 'allow' }
  | { kind: 'hold'; reason: string }

/**
 * 判定这一批能不能交给系统回收站。
 *
 * 保守方向与直接删除入口一致：`unknown` 不当作 `safe`。
 *
 * @param actualBytes 这一批**实际**要回收的字节数（由调用方量出来）。
 * @param direction 检测方向；测试注入替身。
 * @returns 允许回收或留下原因。
 */
function gateForRecycle(
  actualBytes: number,
  direction: {
    detectPermanentDeleteRisk?: () => PermanentDeleteRisk
    assessQuota?: (bytes: number) => { status: 'within' | 'over' | 'unknown'; reason?: string }
  } = {},
): RecycleGate {
  const detect = direction.detectPermanentDeleteRisk ?? (() => detectPermanentDeleteRisk())
  const quota = direction.assessQuota ?? ((bytes) => assessQuota(bytes, {}))

  let risk: PermanentDeleteRisk
  try {
    risk = detect()
  } catch (error) {
    return {
      kind: 'hold',
      reason: `the permanent-delete policy could not be read (${error instanceof Error ? error.message : String(error)})`,
    }
  }
  const status = risk.status ?? (risk.risky ? 'risky' : 'safe')
  if (status !== 'safe') {
    return {
      kind: 'hold',
      reason: risk.reason ?? (status === 'risky' ? 'the recycle bin is not in effect' : 'the policy is unknown'),
    }
  }

  /*
   * ## 配额按"这批实际要回收的内容"算，不信任索引里的 `bytes`
   *
   * 索引里的 `bytes` 可能是旧值，也可能从来没算过（回收站模式下目录只量顶层）。
   * 所以调用方会把 `batches/<id>/items` 的真实总大小量出来传进来。
   */
  let verdict: { status: 'within' | 'over' | 'unknown'; reason?: string }
  try {
    verdict = quota(actualBytes)
  } catch (error) {
    return {
      kind: 'hold',
      reason: `the recycle-bin capacity could not be read (${error instanceof Error ? error.message : String(error)})`,
    }
  }
  if (verdict.status !== 'within') {
    return { kind: 'hold', reason: verdict.reason ?? 'the recycle-bin capacity could not rule out a permanent delete' }
  }

  return { kind: 'allow' }
}

/**
 * 把已经搬进批次目录的内容原样搬回 `items/`。
 *
 * 闸门拒绝时用：内容必须回到用户能 `safe_zone_restore` 的位置。
 * 搬不回去的留在批次目录（数据还在磁盘上，下次恢复扫描会再试）。
 *
 * @param stateDir 安全区目录。
 * @param batchItems 批次的内容目录。
 * @param moved 已搬进去的条目。
 * @returns 搬回去的条数。
 */
function restoreMovedToItems(
  stateDir: string,
  batchItems: string,
  moved: Array<{ id: string }>,
): { restored: number } {
  let restored = 0
  for (const m of moved) {
    const from = join(batchItems, m.id)
    const to = join(stateDir, 'items', m.id)
    try {
      if (!existsSync(from)) continue
      if (existsSync(to)) continue
      renameSync(from, to)
      restored += 1
    } catch {
      /* 搬不回去就留在批次目录，数据仍在磁盘上 */
    }
  }
  return { restored }
}

/**
 * 量一个目录树的真实总字节数。
 *
 * `items/<id>` 的每一项都是一次 rename 的结果，所以子树也要算 —— 目录里
 * 可以嵌套目录。链接不跟随，只计链接自身的大小。
 *
 * @param dir 目录。
 * @param io 可注入的只读文件系统操作（测试用，默认走真实 `node:fs`）。
 * @returns 字节数；任何一层读不到时 `undefined`（调用方按 unknown 处理）。
 */
export function measureDirectoryBytes(
  dir: string,
  io: {
    readdirSync: (dir: string) => string[]
    lstatSync: (path: string, options?: { throwIfNoEntry?: boolean }) =>
      | { isSymbolicLink(): boolean; isDirectory(): boolean; size: number }
      | undefined
  } = { readdirSync, lstatSync } as never,
): number | undefined {
  let total = 0
  let names: string[]
  try {
    names = io.readdirSync(dir)
  } catch {
    return undefined
  }
  for (const name of names) {
    const full = join(dir, name)
    try {
      const st = io.lstatSync(full, { throwIfNoEntry: false })
      if (st === undefined) continue
      if (st.isSymbolicLink()) {
        // 链接本身不是批次内容；跟随它会越出安全区，甚至形成递归环。
        total += st.size
        continue
      }
      if (st.isDirectory()) {
        const nested = measureDirectoryBytes(full, io)
        /*
         * 子树读不到时必须向父层返回 unknown，不能 `?? 0` 继续累计：
         * 未知大小一旦被算成 0，配额闸门就会拿到一个偏小的确定值并放行，
         * 无人值守清理可能把超配额内容交给系统永久删除。
         */
        if (nested === undefined) return undefined
        total += nested
        continue
      }
      total += st.size
    } catch {
      return undefined
    }
  }
  return total
}

/**
 * 一批最多聚合成一个目录。
 *
 * ## 为什么是 3000 而不是 500（2026-11-04 实测）
 *
 * 每批要起一个 PowerShell 进程做回收，**固定开销**约 354ms（启动 218ms +
 * C# 编译 136ms）。批越小，这个开销被摊得越薄：
 *
 * | 总条目 | 批量 | 批数 | 固定开销合计 | 总计 |
 * |---|---|---|---|---|
 * | 3000 | 250 | 12 | 4248ms | 18558ms |
 * | 3000 | 500 | 6 | 2124ms | 16434ms |
 * | 3000 | 1000 | 3 | 1062ms | 15372ms |
 * | 3000 | 3000 | 1 | 354ms | **14664ms** |
 *
 * 3000 比 500 省约 1770ms（10.8%）。
 *
 * ## 为什么放大是安全的
 *
 * 崩溃恢复靠 `batches/<id>/manifest.json` 与逐条核对内容位置，**不依赖**
 * 批的大小。崩溃时未完成的那批会在下次启动被 `recoverAllBatches` 逐条
 * 核对：已进回收站的从索引移除，仍在 `batches/` 的搬回 `items/` 重试。
 * 放大只是让「待核对条目数」从 500 变 3000，核对本身约 20µs/条
 * （3000 条约 60ms），可忽略。
 *
 * 单批的字节上限 `BATCH_MAX_BYTES` 仍然是硬约束：大文件会自动切成多批。
 */
const BATCH_SIZE = 3000

/** 单批最多聚合多少字节（防止 1 GB 目录一次送回收站太慢）。 */
const BATCH_MAX_BYTES = 256 * 1024 * 1024

/** 聚合暂存目录名。 */
const BATCH_DIR = 'batches'

/** worker 的执行结果。 */
export interface WorkerResult {
  /** 真正送入系统回收站（或永久丢弃）的条数。 */
  recycled: number
  /** 回收失败、留在安全区的条数。 */
  skipped: number
  /**
   * 因为「无法证明可恢复」而整轮跳过的原因（2026-11-10 复审 D01）。
   *
   * 为空表示本轮没有被闸门拦下。有值时 `recycled` 必然是 0，且所有条目
   * 仍在安全区 —— 无人值守的跳过必须留下原因，否则用户只会看到"清理没动"。
   */
  blockedReason?: string
}

/**
 * worker 启动时的恢复扫描。
 *
 * ## 为什么每轮都做
 *
 * 上一次 worker 可能在聚合中途被杀（用户关 DSH、机器重启、OOM）。
 * 残留的 `batches/<id>/` 里躺着**已经搬出 items/ 的条目内容**，
 * 而索引仍认为它们在 items/ —— 用户会看到条目却恢复不出来。
 *
 * 每轮先扫一遍：
 *   - 内容在 batches/ 里 → **搬回 items/**（回到 untouched 状态）；
 *   - 内容两处都没有 → 从索引移除（内容真的没了，留着只会一直报错）。
 *
 * 选"搬回去"而不是"接着回收"：崩溃说明环境当时有问题，此时把用户内容
 * 原样还回去比替用户继续删除更安全。
 *
 * @param stateDir 安全区目录。
 * @returns 恢复了多少个批次。
 */
export async function recoverResidualBatches(stateDir: string): Promise<number> {
  if (listBatchIds(stateDir).length === 0) return 0

  const results = recoverAllBatches(stateDir)

  /*
   * 内容**确认丢失**的条目才从索引里清掉 —— 留着只会让
   * `safe_zone_restore` 一直报 "has no content on disk"，用户无从下手。
   *
   * **只有 `missing` 才清。** `recovery-failed` 表示内容还在 `batches/` 里、
   * 只是这次没搬回来 —— 那种情况必须保留索引，否则用户会看到"条目突然消失，
   * 但磁盘上明明还有内容"（2026-10-30 复审 P1-02 就是这个）。
   */
  const missing: string[] = []
  for (const batch of results) {
    for (const e of batch.entries) {
      releaseDeadEntryClaim(stateDir, e.id)
      if (e.outcome === 'missing') missing.push(e.id)
    }
  }

  if (missing.length > 0) {
    const gone = new Set(missing)
    await writeIndexFiltered(stateDir, (e) => !gone.has(e.id))
  }

  return results.length
}

/**
 * 在 worker 里执行一轮清理。
 *
 * @param stateDir 安全区目录。
 * @param limit 本轮最多处理多少条。
 * @param recycler 回收实现；省略时走真实系统回收站。**测试必须注入**，
 *   否则会真的往回收站扔东西。
 * @param now 当前时间；省略用 `Date.now()`。测试注入可控时钟。
 * @param mode 选中哪些条目：`expired`（只清过期）或 `all`（清空安全区）。
 *   见下方"为什么必须显式区分"。
 * @param gate 安全闸门的检测方向；省略时读真实注册表。**测试必须注入**，
 *   否则会在测试机上真的读注册表、并因 `NukeOnDelete` 等真实配置而拒绝回收。
 * @returns 统计。
 */
export async function pruneNowForWorker(
  stateDir: string,
  limit: number,
  recycler: Recycler = moveToSystemRecycleBin,
  now: () => number = Date.now,
  mode: 'expired' | 'all' = 'expired',
  gate: {
    detectPermanentDeleteRisk?: () => PermanentDeleteRisk
    assessQuota?: (bytes: number) => { status: 'within' | 'over' | 'unknown'; reason?: string }
  } = {},
): Promise<WorkerResult> {
  /*
   * **先恢复上次的残留批次**，再开始新一轮。
   *
   * 否则清理会在一个不一致的状态上继续叠加：上一轮搬到 batches/ 的内容
   * 还悬着，索引又指着 items/，而这一轮可能再搬更多条进去。
   */
  await recoverResidualBatches(stateDir)

  const entries = await listSafeZone(stateDir)
  /*
   * ## 为什么必须区分 mode（2026-10-30 复审 SD-03）
   *
   * 第一版只有 `selectForPrune`（仅过期）。而 `/safe-delete clean` 和面板
   * 按钮的语义是"清空安全区"—— 它们把 `selected.length` 当 limit 传下来，
   * 以为这样就能全清。
   *
   * 实际结果：用户 5 分钟前删的文件（保留期 1 天）不会被选中，worker 返回
   * `recycled=0`，而命令报告"已请求清理 N 条"—— **看起来成功，实际什么都没做**。
   *
   * 数量上限和选取范围是两件事。现在 `all` 走"全部条目"，`expired` 只选过期的。
   */
  const chosen =
    mode === 'all'
      ? [...entries].sort((a, b) => a.movedAt - b.movedAt)
      : selectForPrune(entries, { now: now() })
  const expired = chosen.slice(0, Math.max(0, limit))
  if (expired.length === 0) return { recycled: 0, skipped: 0 }

  // 全局策略阻断（如 NoRecycleFiles / NukeOnDelete / 策略不可读）在聚合搬运前立即早退，
  // 避免把所有过期条目来回 rename 到 batches/ 再全部搬回 items/。
  const preGate = gateForRecycle(0, gate)
  if (preGate.kind === 'hold') {
    appendAudit(stateDir, {
      event: 'prune',
      target: `${expired.length} item(s)`,
      tool: 'cleanup-worker',
      detail: `blocked: ${preGate.reason}`,
    })
    return { recycled: 0, skipped: expired.length, blockedReason: preGate.reason }
  }

  let recycled = 0
  let skipped = 0
  /** 本轮被闸门拦下的原因；有值时 recycled 必然是 0。 */
  let blockedReason: string | undefined

  /*
   * 按批处理：每批聚合 → 回收 → 从索引移除。
   *
   * ## 为什么用游标而不是 `for (start += BATCH_SIZE)`（2026-10-30 复审 SD-N07）
   *
   * 第一版外层按 500 条切、内层再按 256 MiB 切，内层一旦截断就 `break`
   * **整个外层循环**。
   *
   * 后果：10 条各 100 MiB 的过期条目，第一批只装得下 2 条，然后整轮结束 ——
   * 剩下 8 条留给下一次自动调度（可能一小时后）。积压增长速度会超过
   * Worker 的实际处理能力。
   *
   * 现在用游标：每批处理完 `cursor += batch.length`，继续下一批，
   * 直到处理完本轮候选或达到预算。单条超过上限时也**至少推进一条**，
   * 否则会无限自旋。
   */
  let cursor = 0
  while (cursor < expired.length) {
    // 按条数切
    const slice = expired.slice(cursor, cursor + BATCH_SIZE)

    // 按字节上限再切一次，避免单批过大。
    const batch: typeof slice = []
    let bytes = 0
    for (const e of slice) {
      if (bytes + (e.bytes ?? 0) > BATCH_MAX_BYTES && batch.length > 0) break
      batch.push(e)
      bytes += e.bytes ?? 0
    }

    /*
     * 防御：单条自身就超过字节上限时，上面那个 `batch.length > 0` 保证
     * 它会单独成为一批（不会空转）。这里再兜一次底 —— 空批必须退出，
     * 否则 `cursor` 不前进会死循环。
     */
    if (batch.length === 0) {
      cursor += 1
      continue
    }

    const batchClaims: Array<() => void> = []
    try {
    const outcome = await recycleBatch(stateDir, batch, recycler, gate, batchClaims)
    recycled += outcome.recycled
    skipped += outcome.skipped
    if (outcome.blockedReason !== undefined) blockedReason = outcome.blockedReason

    /*
     * ## 每批写审计（2026-10-30 复审 SD-F1）
     *
     * Worker 此前**完全不写审计** —— `safe_zone_journal` 的说明承诺可追溯，
     * 而自动清理搬走的条目在流水里查不到。那是"记录"与"实际行为"不一致。
     *
     * 只记**确认成功**的条目：失败的、留在批次里的不该被记成已清理。
     *
     * ## batchId 必须是真的那个（2026-10-30 复审 SD-N08）
     *
     * 第一版在这里又造了一个 id：`Date.now().toString(36)`。而
     * `recycleBatch` 内部用的是 `${Date.now()}-${random}` —— **两个值永远不同**。
     *
     * 结果：journal 里写着 `batch=abc123`，而 `batches/abc123/manifest.json`
     * 根本不存在。事故调查时顺着审计去对账，会找不到对应的批次目录 ——
     * 一条本来用于"可追溯"的记录反而误导。
     *
     * 现在 `recycleBatch` 把真实 batchId 返回出来，审计原样写入。
     *
     * 用批量接口：逐条调用要 6 次系统调用做半行检查，几万条就是几分钟。
     */
    if (outcome.removedIds.length > 0) {
      appendAuditBatch(
        stateDir,
        outcome.removedIds.map((id) => {
          const entry = batch.find((b) => b.id === id)
          return {
            event: 'prune' as const,
            target: entry?.originalPath ?? id,
            tool: 'cleanup-worker',
            detail: `id=${id} batch=${outcome.batchId}`,
          }
        }),
      )
    }

    // 每批都推进索引；成功后才删 manifest。若写索引失败，recycling 清单
    // 仍保留，下次恢复扫描可据“两处都没有”清理悬空索引。
    if (outcome.removedIds.length > 0) {
      const gone = new Set(outcome.removedIds)
      await writeIndexFiltered(stateDir, (e) => !gone.has(e.id))
      cleanupBatchDir(join(stateDir, BATCH_DIR, outcome.batchId))
    }

    /*
     * `vanished`：内容不在 `items/<id>`、但不是我们回收的（SD-N05）。
     *
     * 不计入 `recycled`、不写 prune 审计 —— 那条内容可能刚刚被 restore
     * 搬回用户目录，宣称"已清理"是错的。
     *
     * 但索引要清：内容确实不在安全区里了，留着只会让
     * `safe_zone_restore` 每次报 "no content"。
     */
    if (outcome.vanished.length > 0) {
      const vanishedSet = new Set(outcome.vanished)
      await writeIndexFiltered(stateDir, (e) => !vanishedSet.has(e.id))
    }
    } finally {
      for (const release of batchClaims.reverse()) release()
    }

    /*
     * 推进游标 —— 这里**不再 `break` 整轮**（SD-N07 的修复点）。
     *
     * `batch.length` 可能小于 `slice.length`（被字节上限截断），
     * 但剩下的条目仍在 `expired` 里，应当在同一轮继续处理。
     */
    cursor += batch.length
  }

  return blockedReason === undefined ? { recycled, skipped } : { recycled, skipped, blockedReason }
}

/**
 * 把一批条目聚合成一个目录，整体送进系统回收站。
 *
 * ## 顺序
 *
 * 1. 建 `batches/<batchId>/`
 * 2. 逐条**同卷 rename** 进去（失败则回滚已搬的部分）
 * 3. 对整个批次目录调**一次**回收站
 * 4. 成功则返回这批 id；失败则**把内容搬回原处**并记 skipped
 *
 * 第 4 步是保守性的关键：回收失败时用户的内容必须还在原位置，
 * 不能留在批次目录里变成"看不见的孤儿"。
 *
 * @param stateDir 安全区目录。
 * @param batch 本批条目。
 * @returns 成功移除的 id 与跳过数。
 */
async function recycleBatch(
  stateDir: string,
  batch: Array<{ id: string; bytes?: number; originalPath?: string }>,
  recycler: Recycler,
  gateDirection: {
    detectPermanentDeleteRisk?: () => PermanentDeleteRisk
    assessQuota?: (bytes: number) => { status: 'within' | 'over' | 'unknown'; reason?: string }
  } = {},
  heldClaims: Array<() => void> = [],
): Promise<{
  recycled: number
  skipped: number
  removedIds: string[]
  batchId: string
  vanished: string[]
  blockedReason?: string
}> {
  if (batch.length === 0) return { recycled: 0, skipped: 0, removedIds: [], batchId: '', vanished: [] }

  const batchId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const batchRoot = join(stateDir, BATCH_DIR, batchId)
  const batchItems = join(batchRoot, 'items')

  try {
    mkdirSync(batchItems, { recursive: true })
  } catch {
    return { recycled: 0, skipped: batch.length, removedIds: [], batchId: '', vanished: [] }
  }

  /*
   * **先写清单，再动文件。**
   *
   * 顺序是恢复能力的关键：如果崩在第一条 rename 之前，清单已经在那儿，
   * 下次启动知道这一批预期包含哪些 id，能逐条核对实际位置（items/ 还是
   * batches/）并放回去。反过来先搬文件再写清单，崩了就完全无迹可寻。
   */
  try {
    writeManifest(stateDir, {
      schemaVersion: 1,
      batchId,
      createdAt: Date.now(),
      status: 'staging',
      entries: batch.map((e) => ({
        id: e.id,
        originalPath: e.originalPath ?? '',
        bytes: e.bytes ?? 0,
      })),
    })
  } catch {
    // 清单写不下去就不该动文件 —— 没有清单等于没有恢复能力。
    cleanupBatchDir(batchRoot)
    return { recycled: 0, skipped: batch.length, removedIds: [], batchId: '', vanished: [] }
  }

  const moved: Array<{ id: string }> = []
  const failed: Array<{ id: string }> = []
  /**
   * 内容不在 `items/<id>`、但**不是**因我们回收而消失的条目。
   *
   * 这些不能计入 `recycled`，也不能写入 `prune` 审计（2026-10-30 复审 SD-N05）。
   */
  const vanished: string[] = []

  let claimErrorReason: string | undefined
  // 阶段一：同卷 rename 聚合。已搬入 batches/ 的条目必须持有 entry claim 直至本批完成
  // 索引提交或失败回滚，防止并发 destroyEntry 把暂时不在 items/ 的条目误判为已删并清索引。
  for (const entry of batch) {
    const claim = tryAcquireEntryClaim(stateDir, entry.id)
    if (claim.status === 'busy') {
      failed.push({ id: entry.id })
      continue
    }
    if (claim.status === 'error') {
      claimErrorReason ??= claim.reason
      appendAudit(stateDir, {
        event: 'prune',
        target: entry.originalPath ?? entry.id,
        tool: 'cleanup-worker',
        detail: `blocked: ${claim.reason}`,
      })
      failed.push({ id: entry.id })
      continue
    }
    const from = join(stateDir, 'items', entry.id)
    const to = join(batchItems, entry.id)
    let keepClaim = false
    try {
      if (!existsSync(from)) {
        vanished.push(entry.id)
        continue
      }
      renameSync(from, to)
      moved.push({ id: entry.id })
      heldClaims.push(claim.release)
      keepClaim = true
    } catch {
      failed.push({ id: entry.id })
    } finally {
      if (!keepClaim) claim.release()
    }
  }

  if (moved.length === 0) {
    cleanupBatchDir(batchRoot)
    return {
      recycled: 0,
      skipped: failed.length,
      removedIds: [],
      batchId,
      vanished,
      ...(claimErrorReason === undefined ? {} : { blockedReason: claimErrorReason }),
    }
  }

  // 全部搬完，进入"准备提交回收"状态。
  updateManifestStatus(stateDir, batchId, 'staged')

  /*
   * ## 交出去之前先问一句「这真的能还原吗」（2026-11-10 复审 D01）
   *
   * 到这一步内容已经在 `batches/<id>/items` 里，还没有交给系统。
   * 此时是加闸门的唯一正确时机：闸门拒绝就**原样搬回 items/**，
   * 用户还能 `safe_zone_restore` 取回，只是这一轮没清成。
   *
   * 不放在更早的原因是：配额要按**实际搬过来的字节数**算，
   * 而那时内容还在 items/ 里，量出来的可能不是这一批的真实大小。
   */
  const actualBytes = measureDirectoryBytes(batchItems)
  if (actualBytes === undefined) {
    const restored = restoreMovedToItems(stateDir, batchItems, moved)
    const remaining = existsSync(batchItems) ? readdirSync(batchItems) : []
    if (remaining.length === 0) cleanupBatchDir(batchRoot)
    else updateManifestStatus(stateDir, batchId, 'staging')
    return {
      recycled: 0,
      skipped: batch.length,
      removedIds: [],
      batchId,
      vanished,
      blockedReason: `the size of the staged batch could not be measured (${restored.restored}/${moved.length} restored)`,
    }
  }
  const gate = gateForRecycle(actualBytes, gateDirection)
  if (gate.kind === 'hold') {
    const restored = restoreMovedToItems(stateDir, batchItems, moved)
    const remaining = existsSync(batchItems) ? readdirSync(batchItems) : []
    if (remaining.length === 0) cleanupBatchDir(batchRoot)
    else updateManifestStatus(stateDir, batchId, 'staging')
    void restored // 条数只用于判断能否清理目录，不需要再报告
    appendAuditBatch(stateDir, [
      {
        event: 'prune',
        target: `${batch.length} item(s)`,
        tool: 'cleanup-worker',
        detail: `blocked: ${gate.reason}`,
      },
    ])
    return {
      recycled: 0,
      skipped: batch.length,
      removedIds: [],
      batchId,
      vanished,
      blockedReason: gate.reason,
    }
  }

  // 提交前先落盘 recycling；崩溃恢复据此知道系统调用可能已经发生。
  if (updateManifestStatus(stateDir, batchId, 'recycling') === null) {
    const restored = restoreMovedToItems(stateDir, batchItems, moved)
    const remaining = existsSync(batchItems) ? readdirSync(batchItems) : []
    if (remaining.length === 0) cleanupBatchDir(batchRoot)
    return {
      recycled: 0,
      skipped: batch.length,
      removedIds: [],
      batchId,
      vanished,
      blockedReason: `the batch manifest could not be marked recycling (${restored.restored}/${moved.length} restored)`,
    }
  }

  /*
   * 阶段二：对**整个批次目录**调一次回收站。
   *
   * 这是 47 倍提速的来源 —— 一次调用处理一整批条目，而不是每条一次调用。
   * 批大小会随实测调整（当前 `BATCH_SIZE = 3000`），所以这里刻意不写死数字：
   * 硬编码的旧数字（曾是 500）会让人对吞吐产生错误的心智模型。
   */
  const recycleOutcome = recycler(batchItems)

  /*
   * **回收"成功"不等于内容真的走了。**
   *
   * 2026-10-30 复审 P0-02：这里原来无条件 `cleanupBatchDir(batchRoot)`，
   * 于是只要 recycler 返回 `ok`、而它其实没有移动内容（平台 API 误报、
   * 未来的假实现、契约变化），这段代码就把**还在原地的用户数据**
   * 递归删掉了。
   *
   * 现在的判据是**双重的**：
   *   1. recycler 报告成功；
   *   2. 批次目录里**确实**已经没有活动内容了。
   *
   * 第 2 条由我们自己核实，不依赖外部实现来保护用户数据。若内容还在，
   * 说明回收没有真正发生 —— 保守地把它们搬回去，而不是删掉。
   */
  if (recycleOutcome.ok) {
    const leftovers = existsSync(batchItems) ? readdirSync(batchItems) : []
    if (leftovers.length === 0) {
      // manifest 必须比索引提交活得更久；由 pruneNowForWorker 提交后清理。
      return { recycled: moved.length, skipped: failed.length, removedIds: moved.map((m) => m.id), batchId, vanished }
    }
    /*
     * 报告成功但内容还在：把它当作"结果不确定"处理 —— 搬回原处，
     * 不删任何东西，让下一轮重试。
     */
  }

  /*
   * 回收未确认成功：把内容**搬回原处**。
   *
   * 搬不回去的（目标被占用、权限不足）必须**留在批次目录**，并保留
   * manifest 供人工/下次对账。绝不能因为"搬不动"就删掉。
   */
  const notRestored: string[] = []
  for (const m of moved) {
    const from = join(batchItems, m.id)
    const to = join(stateDir, 'items', m.id)
    try {
      if (!existsSync(from)) continue // 内容已不在批次里（真的被回收了），无需搬
      if (existsSync(to)) {
        // 目标被占用：留在批次目录，不覆盖、不删除。
        notRestored.push(m.id)
        continue
      }
      renameSync(from, to)
    } catch {
      // 搬不回去就留在批次目录，至少数据还在磁盘上。
      notRestored.push(m.id)
    }
  }

  /*
   * **只有确认批次目录里没有剩余内容时才删它。**
   *
   * 这是 P0-01 的修复点。原来这里无条件 `cleanupBatchDir(batchRoot)`，
   * 把 `notRestored` 里的用户数据连同目录一起 `rmSync` 掉了 ——
   * 而注释还写着"至少数据还在磁盘上"。两者直接矛盾。
   */
  const remaining = existsSync(batchItems) ? readdirSync(batchItems) : []
  if (remaining.length === 0) {
    cleanupBatchDir(batchRoot)
  } else {
    /*
     * 还有内容留在批次里：保留目录与 manifest，把状态标成需要人工处理。
     * 下次启动的恢复扫描会再试着搬回。
     */
    updateManifestStatus(stateDir, batchId, 'staging')
  }

  /*
   * 回收失败 → 本批**全部**记为跳过。
   *
   * 这里原来写的是 `failed.length + (moved.length - restored)`，算出来是 0：
   * 聚合全部成功（`failed.length === 0`）、回滚也全部成功
   * （`moved.length - restored === 0`）。于是"5 条都没回收"被报成 "skipped: 0"，
   * 用户看不到任何异常。
   *
   * 正确的语义是：这一批没有任何一条成功进入回收站，就都是 skipped。
   */
  return {
    recycled: 0,
    skipped: batch.length,
    removedIds: [],
    batchId,
    vanished,
    ...(claimErrorReason === undefined ? {} : { blockedReason: claimErrorReason }),
  }
}

/**
 * 删掉批次目录 —— **只在它确实是空的时候**。
 *
 * ## 为什么函数自己也要检查
 *
 * 调用方理论上已经确认过批次里没有内容，但这个函数原本用
 * `rmSync(recursive)`，一旦某个调用点漏了那次检查，就会**静默删除用户数据**。
 * 2026-10-30 复审 P0-01 正是这样发生的。
 *
 * 函数自己再守一道：还有内容就拒绝，返回 false，把目录留着。这样即使将来
 * 新增调用点忘了判断，最坏结果也只是"残留一个批次目录"，而不是"数据没了"。
 *
 * @param batchRoot 批次根目录。
 * @returns 是否真的删掉了。
 */
function cleanupBatchDir(batchRoot: string): boolean {
  const items = join(batchRoot, 'items')
  if (existsSync(items)) {
    try {
      if (readdirSync(items).length > 0) return false
    } catch {
      // 读不到就不删 —— 宁可留垃圾，不可误删数据。
      return false
    }
  }
  try {
    rmSync(batchRoot, { recursive: true, force: true })
    return true
  } catch {
    /* 残留不影响正确性 */
    return false
  }
}


/** @internal 供 CLI prune 与内部清理流程共享 cleanup.lock。 */
export { releaseCleanupLock, tryAcquireLock } from './cleanup'
