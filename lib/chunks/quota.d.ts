//#region src/recycle/policy.d.ts
type RiskStatus = 'risky' | 'safe' | 'unknown';
type PermanentDeleteRisk = {
  status: RiskStatus;
  risky: boolean;
  reason?: string;
};
type RegistryReadResult = {
  kind: 'value';
  value: string;
} | {
  kind: 'missing';
} | {
  kind: 'error';
  reason: string;
};
type RegistryReader = (key: string, name: string) => RegistryReadResult | string;
declare function detectPermanentDeleteRisk(options?: {
  platform?: NodeJS.Platform;
  readRegistry?: RegistryReader;
  listVolumeKeys?: () => string[];
}): PermanentDeleteRisk;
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
export { PermanentDeleteRisk as n, detectPermanentDeleteRisk as r, QuotaAssessment as t };