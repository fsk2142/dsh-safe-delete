/**
 * 回收站半开熔断器：连续失败达到阈值后进入冷却期，冷却到期允许一次试探。
 */

/** 连续失败达到此次数后熔断，防止系统回收站异常时反复阻塞超时。 */
const FAILURE_BREAKER_THRESHOLD = 3

/** 熔断冷却时长（毫秒）；到期后进入半开态，放行单次试探，成功复位、失败重新计时。 */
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

/** 回收站是否处于熔断冷却期内（冷却到期后返回 `false` 进入半开试探；时钟大幅回拨时防永久卡死）。 */
export function recycleIsTripped(now: number = Date.now()): boolean {
  if (consecutiveFailures < FAILURE_BREAKER_THRESHOLD) return false
  if (trippedAt === 0) return true
  const elapsed = now - trippedAt
  if (elapsed < -FAILURE_BREAKER_COOLDOWN_MS) return false
  return elapsed < FAILURE_BREAKER_COOLDOWN_MS
}

/**
 * 熔断冷却窗口（毫秒）。
 *
 * @returns 冷却时长。
 */
export function recycleBreakerCooldownMs(): number {
  return FAILURE_BREAKER_COOLDOWN_MS
}

/** 熔断冷却剩余时长（毫秒）；未熔断或已到期时返回 0，且上限钳制在冷却窗口内防时钟回拨膨胀。 */
export function recycleBreakerRemainingMs(now: number = Date.now()): number {
  if (consecutiveFailures < FAILURE_BREAKER_THRESHOLD) return 0
  if (trippedAt === 0) return FAILURE_BREAKER_COOLDOWN_MS
  const elapsed = now - trippedAt
  if (elapsed < -FAILURE_BREAKER_COOLDOWN_MS) return 0
  return Math.min(FAILURE_BREAKER_COOLDOWN_MS, Math.max(0, FAILURE_BREAKER_COOLDOWN_MS - elapsed))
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

/** 记录一次回收失败；达到阈值后刷新跳闸时刻并释放半开探针，防调用方遗漏 endRecycleProbe 导致永久锁死。 */
export function recordRecycleFailure(now: number = Date.now()): number {
  consecutiveFailures += 1
  probeInFlight = false
  if (consecutiveFailures >= FAILURE_BREAKER_THRESHOLD) {
    trippedAt = Number.isFinite(now) ? now : Date.now()
  }
  return consecutiveFailures
}

/** 记录一次回收成功：统一复位失败计数与跳闸时刻。 */
export function recordRecycleSuccess(): void {
  consecutiveFailures = 0
  trippedAt = 0
  probeInFlight = false
}
