import { n as PermanentDeleteRisk, t as QuotaAssessment } from "./chunks/quota.js";
//#region src/recycle/platform.d.ts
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
//#endregion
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
  confirmFileCount: number;
  confirmBytes: number;
  targets: DeleteTargetSnapshot[];
  pattern?: boolean;
  rootPath?: string;
  rootExisted?: boolean;
  root?: DeleteTargetSnapshot;
  match?: string;
  olderThan?: string;
  exclude?: readonly string[];
  consumed?: boolean;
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
  ok: boolean;
  text: string;
  error?: string;
}
export interface JsonSchemaProperty {
  type: string;
  description?: string;
  enum?: string[];
  items?: {
    type: string;
    description?: string;
  };
}
export interface JsonSchemaSubset {
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required: string[];
  additionalProperties: false;
}
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: JsonSchemaSubset;
  output: {
    schema: JsonSchemaSubset;
    render: (args: Record<string, unknown>, value: ToolResult) => Array<{
      type: 'text';
      text: string;
    }>;
  };
  execute(args: Record<string, unknown>, context?: unknown): Promise<ToolResult>;
}
export interface ToolDeps {
  stateDir: string | (() => string);
  env: ClassifyEnv | (() => ClassifyEnv);
  requestApproval: (reason: string) => Promise<ApprovalOutcome>;
  confirmFileCount?: number | (() => number);
  confirmBytes?: number | (() => number);
  retentionDays?: number | (() => number);
  autoPrune?: boolean | (() => boolean);
  crossVolumeCopy?: boolean | (() => boolean);
  recycler?: Recycler;
  recyclerMany?: (absPaths: readonly string[]) => RecycleManyOutcome | Promise<RecycleManyOutcome>;
  permanentDeleteRisk?: PermanentDeleteRisk | (() => PermanentDeleteRisk);
  assessQuota?: (sizeBytes: number, options: {
    sizeIsLowerBound?: boolean;
    measureBounded?: (limitBytes: number) => BoundedMeasure;
  }) => QuotaAssessment;
  makeMeasureBounded?: () => (target: string, limitBytes: number) => BoundedMeasure;
  now?: () => number;
  executionSnapshot?: (context: unknown) => DeleteExecutionSnapshot | undefined;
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