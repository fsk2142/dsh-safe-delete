/**
 * 系统回收站统一入口（对外保持单一模块导入路径）。
 */
export {
  endRecycleProbe,
  recordRecycleFailure,
  recordRecycleSuccess,
  recycleBreakerCooldownMs,
  recycleBreakerRemainingMs,
  recycleBreakerThreshold,
  recycleFailureCount,
  recycleIsTripped,
  resetRecycleBreaker,
  tryBeginRecycleProbe,
} from './recycle/breaker'

export {
  buildRecycleManyScript,
  canRecycle,
  moveToSystemRecycleBin,
  parseRecycleManyOutput,
  recycleManyToSystemBin,
  type RecycleManyOutcome,
  type RecycleOutcome,
  type Recycler,
} from './recycle/platform'

export {
  createPermanentDeleteRiskProvider,
  createRegReader,
  detectPermanentDeleteRisk,
  type PermanentDeleteRisk,
  type RegQueryOutcome,
  type RegQueryRunner,
  type RegistryRead,
  type RegistryReadResult,
  type RegistryReader,
  type RiskStatus,
} from './recycle/policy'

export {
  assessQuota,
  detectQuotaRisk,
  resetQuotaCache,
  type QuotaAssessment,
  type QuotaLimit,
} from './recycle/quota'
