import { n as PermanentDeleteRisk, t as QuotaAssessment } from "./chunks/quota.js";
import z from "@deepseek-ai/schemastery";
//#region src/config.d.ts
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
  stateDir: z<string, string, "defined">;
  confirmFileCount: z<number, number, "volatile-defined">;
  confirmBytes: z<number, number, "volatile-defined">;
  blockShellDeletes: z<boolean, boolean, "defined">;
  blockProtectedWrites: z<boolean, boolean, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
  stateDir: z<string, string, "defined">;
  confirmFileCount: z<number, number, "volatile-defined">;
  confirmBytes: z<number, number, "volatile-defined">;
  blockShellDeletes: z<boolean, boolean, "defined">;
  blockProtectedWrites: z<boolean, boolean, "defined">;
}>>, "plain">;
type SafeDeleteConfig$1 = ReturnType<typeof Config>;
//#endregion
//#region src/index.d.ts
export declare const name = "dsh-safe-delete";
export declare const inject: string[];
export type SafeDeleteConfig = Partial<SafeDeleteConfig$1> & Record<string, unknown>;
export interface PluginContext {
  get?: (service: string) => unknown;
  on?: (event: string, listener: (...args: unknown[]) => unknown) => () => void;
  effect?: (fn: () => unknown) => () => void;
  inject?: (deps: string[], callback: (ctx: PluginContext) => unknown) => unknown;
}
export declare function buildInterceptReason(input: {
  toolName: string;
  target: string | null;
  confidence: 'identified' | 'unverifiable';
  count: number;
  stopKey?: string;
}): string;
export declare function decideHookRisk(input: {
  targets: readonly string[];
  permRisk: PermanentDeleteRisk;
  quotas: ReadonlyArray<{
    target: string;
    quota: QuotaAssessment;
  }>;
  gateReasons: readonly string[];
}): {
  needsApproval: boolean;
  hasRecycleRisk: boolean;
  reasons: string[];
};
export declare function apply(ctx: PluginContext, config?: SafeDeleteConfig): void;
//#endregion
export {};