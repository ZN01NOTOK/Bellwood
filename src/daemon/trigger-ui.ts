import { createHash } from "node:crypto";
import { triggerErrorForUi, type TriggerRecord } from "../shared/trigger.ts";

// Clock edits to the name, task or expiry keep the running job's revision.
export function triggerToggleVersion(t: TriggerRecord): string | undefined {
  if (t.revision === undefined) return undefined;
  const fields = [t.pmId, t.id, t.createdAt, t.revision, t.status, t.enabled, t.name, t.body, t.expiresAt, t.immediate];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function triggerForUi(trigger: TriggerRecord): TriggerRecord {
  const toggleVersion = triggerToggleVersion(trigger);
  if (!trigger.event) return { ...trigger, toggleVersion };
  const { check, ...event } = trigger.event;
  if (check) event.hasCheck = true;
  return { ...trigger, toggleVersion, event, lastError: triggerErrorForUi(trigger) };
}
