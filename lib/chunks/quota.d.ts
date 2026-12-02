//#region src/recycle/policy.d.ts
type RiskStatus = 'risky' | 'safe' | 'unknown';
type PermanentDeleteRisk = {
  status: RiskStatus;
  risky: boolean;
  reason?: string;
};
//#endregion
//#region src/recycle/quota.d.ts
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
export { PermanentDeleteRisk as n, QuotaAssessment as t };