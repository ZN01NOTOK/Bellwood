import type { Db } from "../store/index.ts";
import { WORK_CAPABILITIES, type WorkCapabilities } from "../../shared/task-groups.ts";

export function triggerEventsEnabled(): boolean {
  return process.env.AGENT_HUB_DISABLE_TRIGGER_EVENTS !== "1";
}

export function hasHistorySchema(db: Db) {
  return !!db.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='worker_history'");
}

export function workCapabilities(db: Db): WorkCapabilities {
  return { ...WORK_CAPABILITIES, workerHistory: hasHistorySchema(db) && process.env.AGENT_HUB_DISABLE_WORKER_HISTORY !== "1",
    ...(triggerEventsEnabled() ? { triggerEvents: true } : {}) };
}
