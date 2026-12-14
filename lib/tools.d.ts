import { n as PermanentDeleteRisk, r as detectPermanentDeleteRisk, t as QuotaAssessment } from "./chunks/quota.js";
//#region src/recycle/breaker.d.ts
export declare function recycleIsTripped(now?: number): boolean;
//#endregion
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
export declare function canRecycle(): boolean;
export declare function moveToSystemRecycleBin(absPath: string): RecycleOutcome;
//#endregion
//#region src/types.d.ts
type Classification = 'free' | 'confirm' | 'protected';
interface TargetDescription {
  exists: boolean;
  isDirectory: boolean;
  bytes: number;
  fileCount: number;
  topEntries: string[];
  truncated: boolean;
  statsIncomplete?: boolean;
  statsOmitted?: boolean;
}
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
  quotaWithin?: boolean;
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
interface DeleteRequest {
  path: string;
  preview?: boolean;
  reason?: string;
}
interface DeleteContext {
  stateDir: string;
  env: ClassifyEnv;
  confirmFileCount: number;
  confirmBytes: number;
  makeMeasureBounded?: () => (target: string, limitBytes: number) => BoundedMeasure;
  recycler?: (absPaths: readonly string[]) => RecycleManyOutcome | Promise<RecycleManyOutcome>;
  permanentDeleteRisk?: PermanentDeleteRisk | (() => PermanentDeleteRisk);
  requestApproval: (reason: string) => Promise<ApprovalOutcome>;
  now: () => number;
  executionSnapshot?: DeleteExecutionSnapshot;
}
type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';
interface GateDecision {
  classification: Classification;
  needsApproval: boolean;
  reasons: string[];
}
type DeleteResult = {
  ok: true;
  kind: 'preview';
  target: string;
  description: TargetDescription;
  gate: GateDecision;
} | {
  ok: true;
  kind: 'recycled';
  target: string;
  description: TargetDescription;
  gate: GateDecision;
} | {
  ok: false;
  target?: string;
  error: string;
};
export declare function deletePath(request: DeleteRequest, ctx: DeleteContext): Promise<DeleteResult>;
export declare function humanBytes(bytes: number): string;
export declare function describePreview(result: Extract<DeleteResult, {
  kind: 'preview';
}>): string;
export declare function describeRecycled(result: Extract<DeleteResult, {
  kind: 'recycled';
}>): string;
interface LegacySafeZoneInfo {
  exists: boolean;
  itemsDir: string;
  itemCount: number;
}
export declare function inspectLegacySafeZone(stateDir: string): LegacySafeZoneInfo;
//#endregion
//#region src/audit.d.ts
type AuditEvent = 'delete' | 'restore' | 'prune' | 'block-shell' | 'block-write' | 'ask' | 'deny';
interface AuditRecord {
  at: string;
  event: AuditEvent;
  target?: string;
  tool?: string;
  detail?: string;
}
export declare function journalPath(stateDir: string): string;
export declare function readAudit(stateDir: string, limit?: number): AuditRecord[];
//#endregion
//#region src/describe.d.ts
export declare function createSharedMeasure(budgetMs?: number): (target: string, limitBytes: number) => BoundedMeasure;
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
export { type ApprovalOutcome, detectPermanentDeleteRisk };