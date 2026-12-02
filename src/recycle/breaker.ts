/**
 * 回收站半开熔断器：连续失败达到阈值后进入冷却期，冷却到期允许一次试探。
 */

/**
 * 连续失败多少次后熔断。
 *
 * 为什么需要：`moveToSystemRecycleBin` 是**同步阻塞**调用（`execFileSync`），
 * 而且跑在索引串行队列里。如果系统 shell 出了毛病（COM 损坏、超大文件触发
 * 系统确认对话框），每个条目都可能耗掉 20 秒，一次清理 N 个条目就会卡 N×20 秒，
 * 期间所有并发的安全区操作都在排队。
 *
 * 连续 3 次失败基本可以断定是环境问题而不是偶发，此时熔断：剩下的条目直接
 * 判定为「跳过」，让调用方带着「回收站不可用」的结果立刻返回，而不是逐个等超时。
 */
const FAILURE_BREAKER_THRESHOLD = 3

/**
 * 跳闸之后多久允许**一次**试探。
 *
 * ## 为什么必须有它（2026-11-18 用户事故）
 *
 * 旧实现跳闸后**永久跳闸**：归零只在成功分支里，而跳闸时根本走不到那里 ——
 * 于是唯一的出路是重启 DSH。用户的形态正是这样：前一天几条 .log 被占用
 * （`SHFileOperation` 返回 32）让熔断跳闸，第二天所有回收站删除都返回
 * "recycle bin unavailable after 3 consecutive failures. Restart DSH to retry."
 *
 * 用户看到的是「显式 paths 也删不动」，而真正的原因跟审批策略毫无关系。
 *
 * 半开（half-open）是标准做法：冷却期内全部短路（保护宿主不被 20s 超时拖住），
 * 冷却结束后放行**一次**试探。成功就复位，失败就重新开始冷却。
 *
 * 30 秒的取法：够长，不至于让一个真坏掉的 shell 被反复调用；够短，
 * 用户不用重启就能自己恢复。
 */
const FAILURE_BREAKER_COOLDOWN_MS = 30_000

/** 当前连续失败次数（进程内）。成功一次就归零。 */
let consecutiveFailures = 0

/** 最近一次跳闸（或试探失败）的时刻；`0` 表示从未跳闸。 */
let trippedAt = 0

/** 半开探针是否已被某个异步回收调用占用。 */
let probeInFlight = false

/**
 * 尝试开始一次回收调用。
 *
 * 冷却期内全部拒绝；半开窗口内只有第一个调用能拿到探针，其余立即短路。
 * 未跳闸时不需要探针，因为并发是正常行为。
 */
export function tryBeginRecycleProbe(now: number = Date.now()): boolean {
  if (recycleIsTripped(now)) return false
  if (consecutiveFailures < FAILURE_BREAKER_THRESHOLD) return true
  if (probeInFlight) return false
  probeInFlight = true
  return true
}

/** 释放半开探针；成功/失败记录负责复位或重新跳闸。 */
export function endRecycleProbe(): void {
  probeInFlight = false
}

/**
 * 回收站是否已被熔断（冷却期内）。
 *
 * ## 半开（2026-11-18）
 *
 * 冷却期结束后返回 `false` —— 放行一次试探。试探成功就复位，失败则
 * `recordRecycleFailure` 重新记录跳闸时刻，冷却重新开始。
 *
 * @param now 判定时刻（测试注入）。
 * @returns 冷却期内返回 `true`。
 */
export function recycleIsTripped(now: number = Date.now()): boolean {
  if (consecutiveFailures < FAILURE_BREAKER_THRESHOLD) return false
  if (trippedAt === 0) return true
  return now - trippedAt < FAILURE_BREAKER_COOLDOWN_MS
}

/**
 * 熔断冷却窗口（毫秒）。
 *
 * @returns 冷却时长。
 */
export function recycleBreakerCooldownMs(): number {
  return FAILURE_BREAKER_COOLDOWN_MS
}

/**
 * 重置熔断状态（测试用，或用户在状态命令里主动重试时）。
 */
export function resetRecycleBreaker(): void {
  consecutiveFailures = 0
  trippedAt = 0
  probeInFlight = false
}

/**
 * 当前连续失败次数（测试与状态展示用）。
 *
 * @returns 连续失败计数。
 */
export function recycleFailureCount(): number {
  return consecutiveFailures
}

/**
 * 熔断阈值（测试用，避免在测试里硬编码 3）。
 *
 * @returns 连续失败达到多少会跳闸。
 */
export function recycleBreakerThreshold(): number {
  return FAILURE_BREAKER_THRESHOLD
}

/**
 * 记录一次失败的回收尝试。
 *
 * 抽成函数是为了让**跳闸路径本身**可以被测试直接驱动：真实失败需要 shell 出问题，
 * 测试无法可靠制造那种环境。生产代码也走这里，所以测的不是影子逻辑。
 *
 * ## 每次失败都刷新跳闸时刻（2026-11-18 半开）
 *
 * 让试探失败也重新开始冷却 —— 否则半开退化成"每 30 秒猛打一批"。
 *
 * @returns 记录之后的连续失败次数。
 */
export function recordRecycleFailure(now: number = Date.now()): number {
  consecutiveFailures += 1
  if (consecutiveFailures >= FAILURE_BREAKER_THRESHOLD) trippedAt = now
  return consecutiveFailures
}

/**
 * 记录一次成功：把计数与跳闸时刻一起归零。
 *
 * ## 为什么成功必须复位（2026-11-18）
 *
 * 旧实现只在 `moveToSystemRecycleBin` 的 `ok` 分支里写 `consecutiveFailures = 0`，
 * 而批量路径（`recycleManyToSystemBin`）的成功分支写的是同一个变量 —— 两处
 * 各写一次，任何一处漏掉都会让熔断粘住。现在收敛成一个函数。
 */
export function recordRecycleSuccess(): void {
  consecutiveFailures = 0
  trippedAt = 0
}

/**
 * 把一个路径移入系统回收站。
 *
 * @param absPath 要移入的绝对路径（文件或目录）。
 * @returns 结果；失败时带原因，调用方**不可**据此永久删除。
 */
