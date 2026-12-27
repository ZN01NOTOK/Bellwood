import type { Query, QueryClient } from "@tanstack/react-query";
import type { PmId } from "../shared/index.ts";
import type { DeviceKey } from "./devices.ts";
import { WORK_REREAD_DELAY_MS, WORK_REREAD_MAX_WAIT_MS } from "./limits.ts";
import { refuseRead } from "./read-cache.ts";
import { readFamilyOf } from "./read-families.ts";
import { readDevice } from "./read-scope.ts";

interface Reread {
  since: number;
  again: boolean;
}

const rereads = new WeakMap<Query, Reread>();

export function workReads(qc: QueryClient, device: DeviceKey, pmId?: PmId): Query[] {
  return qc.getQueryCache().findAll({ queryKey: ["work"] }).filter(({ queryKey }) => {
    const target = readFamilyOf(queryKey)!.target(queryKey);
    return target.device === readDevice(device) && (pmId === undefined || target.pmId === pmId);
  });
}

const cancel = (qc: QueryClient, { queryKey }: Query) => qc.cancelQueries({ queryKey, exact: true });

async function repeat(qc: QueryClient, query: Query, entry: Reread): Promise<void> {
  while (entry.again) {
    await new Promise((resolve) => setTimeout(resolve, WORK_REREAD_DELAY_MS));
    entry.again = false;
    query.invalidate();
    if (!query.isActive()) continue;
    const { dataUpdateCount } = query.state;
    await qc.refetchQueries({ queryKey: query.queryKey, exact: true, type: "active" });
    if (query.state.dataUpdateCount !== dataUpdateCount) entry.since = Date.now();
  }
  rereads.delete(query);
}

/**
 * Work changed: lists off screen are checked when they return, those on screen now. An answer asked for before the
 * change is dropped, unless changes arrive faster than answers and the list would never move.
 */
export function rereadWork(qc: QueryClient, device: DeviceKey, pmId?: PmId): void {
  for (const query of workReads(qc, device, pmId)) {
    const running = rereads.get(query);
    if (running) {
      running.again = true;
      if (Date.now() - running.since < WORK_REREAD_MAX_WAIT_MS) void cancel(qc, query);
      continue;
    }
    void cancel(qc, query);
    query.invalidate();
    if (!query.isActive()) continue;
    const entry = { since: Date.now(), again: true };
    rereads.set(query, entry);
    void repeat(qc, query, entry);
  }
}

/** A refusal for one list of a project holds for all of them. */
export function refuseWork(qc: QueryClient, device: DeviceKey, pmId: PmId, error: Error): void {
  for (const { queryKey } of workReads(qc, device, pmId)) refuseRead(qc, queryKey, error);
}
