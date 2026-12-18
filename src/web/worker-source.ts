import type { ConversationId } from "../shared/index.ts";
import type { DeviceKey } from "./devices.ts";
import type { PageRoute } from "./workbench-nav.ts";

/** Where one in-app opening of a Worker came from; it belongs to that opening on that device only. */
export interface WorkerSource {
  readonly device: DeviceKey;
  readonly id: ConversationId;
  /** The PM conversation the user opened it from, or null when no PM was on screen (Router, another device). */
  readonly entryId: ConversationId | null;
  /** The desktop page to return to (Files or the profile), or null for the default back action. */
  readonly back: PageRoute | null;
}

/** The source only while the route still shows the Worker it was recorded for, on the same device. */
export function liveWorkerSource(source: WorkerSource | null, route: PageRoute | null, device: DeviceKey): WorkerSource | null {
  return source !== null && route?.view === "worker" && route.id === source.id && source.device === device ? source : null;
}
