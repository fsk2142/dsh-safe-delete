import { a as listSafeZone, d as restoreFromSafeZone, l as moveToSafeZone, n as isEmptySafeZone, t as destroyEntry } from "./chunks/store.js";
import { moveToSystemRecycleBin } from "./recycle.js";
import "./delete-core.js";
import { i as resolveMatchedTargets, n as createTools, r as normaliseDeleteTargets, t as checkComposition } from "./chunks/tools.js";
export { checkComposition, createTools, destroyEntry, isEmptySafeZone, listSafeZone, moveToSafeZone, moveToSystemRecycleBin, normaliseDeleteTargets, resolveMatchedTargets, restoreFromSafeZone };
