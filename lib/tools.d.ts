import { i as Recycler, n as QuotaAssessment, r as RecycleManyOutcome, t as PermanentDeleteRisk } from "./chunks/recycle.js";
//#region src/types.d.ts
type BoundedMeasure = {
  kind: 'exact';
  bytes: number;
} | {
  kind: 'over';
  bytes: number;
} | {
  kind: 'incomplete';
  reason: string;
};
interface DeleteTargetSnapshot {
  target: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  mode: number;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  fileCount: number;
  bytes: number;
  statsChecked?: boolean;
}
interface DeleteExecutionSnapshot {
  destination?: 'recycle-bin' | 'safe-zone';
  retentionDays?: number;
  crossVolumeCopy?: boolean;
  confirmFileCount: number;
  confirmBytes: number;
  targets: DeleteTargetSnapshot[];
  pattern?: boolean;
  root?: DeleteTargetSnapshot;
  match?: string;
  olderThan?: string;
  exclude?: readonly string[];
  gateApproved: boolean;
  recycleRiskApproved: boolean;
}
//#endregion
//#region src/classify.d.ts
interface ClassifyEnv {
  home: string;
  workdir: string;
  installDir?: string;
  dshHome?: string;
  tmpdir?: string;
  safeZoneDir?: string;
}
//#endregion
//#region src/delete-core.d.ts
type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';
//#endregion
//#region src/tools.d.ts
export interface ToolResult {
  content: string;
  isError?: boolean;
}
export interface JsonSchemaProperty {
  type: 'string' | 'number' | 'boolean' | 'array';
  description: string;
  items?: {
    type: 'string';
  };
  default?: unknown;
}
export interface JsonSchemaSubset {
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
}
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchemaSubset;
  outputSchema: JsonSchemaSubset;
  execute: (args: Record<string, unknown>, execution?: object) => Promise<ToolResult>;
}
export interface ToolDeps {
  stateDir: string | (() => string);
  env: ClassifyEnv | (() => ClassifyEnv);
  confirmFileCount: number | (() => number);
  confirmBytes: number | (() => number);
  requestApproval: (reason: string) => Promise<ApprovalOutcome>;
  now?: () => number;
  recycle?: Recycler;
  recycleMany?: (paths: readonly string[]) => Promise<RecycleManyOutcome> | RecycleManyOutcome;
  permanentDeleteRisk?: () => PermanentDeleteRisk;
  assessQuota?: (sizeBytes: number, options: {
    sizeIsLowerBound?: boolean;
    measureBounded?: (limitBytes: number) => BoundedMeasure;
  }) => QuotaAssessment;
  makeMeasureBounded?: () => (target: string, limitBytes: number) => BoundedMeasure;
  getExecutionSnapshot?: (execution: object | undefined) => DeleteExecutionSnapshot | undefined;
}
export declare function normaliseDeleteTargets(args: Record<string, unknown>): {
  kind: 'single';
  path: string;
} | {
  kind: 'many';
  paths: string[];
} | {
  kind: 'match';
} | {
  kind: 'error';
  message: string;
};
export declare function resolveMatchedTargets(args: Record<string, unknown>, now?: number): {
  paths: string[];
  scanned: number;
  truncated: boolean;
} | {
  error: string;
};
export declare function createTools(deps: ToolDeps): ToolDefinition[];
export declare function checkComposition(env: ClassifyEnv, stateDir?: string): string;
//#endregion
export type { ApprovalOutcome };