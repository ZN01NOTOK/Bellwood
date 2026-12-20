import type { Db } from "../../store/index.ts";
import { userVersion } from "../../store/migrate.ts";

const RESOURCE_SCHEMA_VERSION = 80;
const upgraded = new WeakSet<Db>();

export function requiresWorkerResources(db: Db): boolean {
  if (upgraded.has(db)) return true;
  const version = userVersion(db);
  // Migrations only advance. Never remember a pre-upgrade or uncommitted version across cleanup calls.
  if (version >= RESOURCE_SCHEMA_VERSION && !db.inTransaction) upgraded.add(db);
  return version <= 0 || version >= RESOURCE_SCHEMA_VERSION;
}
