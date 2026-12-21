import { WORK_CAPABILITIES } from "../../../shared/task-groups.ts";
import type { Db } from "../../store/index.ts";
import { userVersion } from "../../store/migrate.ts";

const protectedLedgers = new WeakMap<Db, { recovering: boolean; available: () => boolean }>();

export const graphResourceSchema = (db: Db) => userVersion(db) >= 81;
export const protectsSlots = (db: Db) => protectedLedgers.has(db);
export const recoveringResources = (db: Db) => protectedLedgers.get(db)?.recovering === true;
export const historyCovered = (db: Db): boolean => protectedLedgers.get(db)?.recovering === false
  && WORK_CAPABILITIES.resourceClaims && !!db.get("SELECT 1 FROM worker_resource_coverage WHERE unscoped=0");

export function slotQueuePaused(db: Db): boolean {
  const protection = protectedLedgers.get(db);
  return !!protection && (protection.recovering || !WORK_CAPABILITIES.resourceClaims || !protection.available());
}

export function needsResourceRecovery(db: Db) {
  return graphResourceSchema(db) && (WORK_CAPABILITIES.resourceClaims || !!db.get(
    "SELECT 1 FROM worker_resource_coverage UNION ALL SELECT 1 FROM worker_resource_requests UNION ALL SELECT 1 FROM worker_resource_holds LIMIT 1"));
}

export function beginResourceRecovery(db: Db, available: () => boolean) {
  protectedLedgers.set(db, { recovering: true, available });
}

export function finishResourceRecovery(db: Db, drain: () => void) {
  const protection = protectedLedgers.get(db);
  if (protection) protection.recovering = false;
  drain();
}

// No supported observer covers a Worker running without the outer sandbox yet.
export const observesUnsandboxed = (): boolean => false;
