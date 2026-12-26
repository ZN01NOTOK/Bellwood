import { WORK_CAPABILITIES, type WorkCapabilities } from "../../shared/task-groups.ts";

export function triggerEventsEnabled(): boolean {
  return process.env.AGENT_HUB_DISABLE_TRIGGER_EVENTS !== "1";
}

export function workCapabilities(): WorkCapabilities {
  return triggerEventsEnabled() ? { ...WORK_CAPABILITIES, triggerEvents: true } : WORK_CAPABILITIES;
}
