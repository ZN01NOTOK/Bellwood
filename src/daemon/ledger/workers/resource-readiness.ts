import { WORK_CAPABILITIES } from "../../../shared/task-groups.ts";
import type { Db } from "../../store/index.ts";
import { userVersion } from "../../store/migrate.ts";

const protectedLedgers = new WeakMap<Db, "recovering" | "ready">();

export const graphResourceSchema = (db: Db) => userVersion(db) >= 81;
export const protectsSlots = (db: Db) => protectedLedgers.has(db);
export const recoveringResources = (db: Db) => protectedLedgers.get(db) === "recovering";
export const historyCovered = (db: Db): boolean => protectedLedgers.get(db) === "ready"
  && WORK_CAPABILITIES.resourceClaims && !!db.get("SELECT 1 FROM worker_resource_coverage WHERE unscoped=0");

export function needsResourceRecovery(db: Db) {
  return graphResourceSchema(db) && (WORK_CAPABILITIES.resourceClaims || !!db.get(
    "SELECT 1 FROM worker_resource_coverage UNION ALL SELECT 1 FROM worker_resource_requests UNION ALL SELECT 1 FROM worker_resource_holds LIMIT 1"));
}

export function beginResourceRecovery(db: Db) {
  protectedLedgers.set(db, "recovering");
}

export function finishResourceRecovery(db: Db, drain: () => void) {
  if (recoveringResources(db)) protectedLedgers.set(db, "ready");
  drain();
}

// No supported observer covers a Worker running without the outer sandbox yet.
export const observesUnsandboxed = (): boolean => false;
