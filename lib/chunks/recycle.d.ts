//#region src/recycle.d.ts
type RecycleOutcome = {
  ok: true;
} | {
  ok: false;
  reason: string;
  unsupported?: boolean;
};
type RecycleManyOutcome = {
  ok: true;
  recycled: number;
  failed?: string[];
  failedPaths?: string[];
  succeededPaths?: string[];
} | {
  ok: false;
  reason: string;
  recycled: number;
  unsupported?: boolean;
  notAttempted?: boolean;
  skippedByBreaker?: boolean;
  succeededPaths?: string[];
  failedPaths?: string[];
  failed?: string[];
};
type Recycler = (absPath: string) => RecycleOutcome;
type RiskStatus = 'risky' | 'safe' | 'unknown';
type PermanentDeleteRisk = {
  status: RiskStatus;
  risky: boolean;
  reason?: string;
};
type QuotaAssessment = {
  status: 'over';
  reason: string;
} | {
  status: 'within';
} | {
  status: 'unknown';
  reason: string;
};
//#endregion
export { Recycler as i, QuotaAssessment as n, RecycleManyOutcome as r, PermanentDeleteRisk as t };