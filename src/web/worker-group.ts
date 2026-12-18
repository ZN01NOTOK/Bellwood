import { WORKER_GROUP_MAX_CHARS } from "./limits.ts";

/** The optional `workerGroup` a newer daemon adds to Worker snapshots, creation events, and completed Worker items. */
export interface WithWorkerGroup {
  readonly workerGroup?: string;
}

/** Reads `workerGroup` structurally so older daemons, which omit it, read as ungrouped. Only an explicit non-blank name groups. */
export function workerGroupOf(source: object | null | undefined): string | undefined {
  if (source == null || !("workerGroup" in source)) return undefined;
  const raw = (source as { workerGroup?: unknown }).workerGroup;
  if (typeof raw !== "string") return undefined;
  const name = raw.trim();
  return name === "" ? undefined : name.slice(0, WORKER_GROUP_MAX_CHARS);
}

/** Spreads `{ workerGroup }` only when the source names one, so ungrouped views keep their shape. */
export function workerGroupField(source: object | null | undefined): WithWorkerGroup {
  const workerGroup = workerGroupOf(source);
  return workerGroup === undefined ? {} : { workerGroup };
}
