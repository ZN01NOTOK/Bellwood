import type { Query, QueryClient } from "@tanstack/react-query";
import { TASK_GROUP_PAGE_SIZE, type IdleGroupChange, type PmId, type StateSnapshot, type WorkPage } from "../shared/index.ts";
import type { DeviceKey } from "./devices.ts";
import { newClientId } from "./format.ts";
import { COMPLETED_WORK_MAX_PAGES } from "./limits.ts";
import { advanceQueryGeneration } from "./query-client.ts";
import { endsAccess } from "./read-cache.ts";
import { ApiError } from "./client.ts";
import { workReads } from "./work-refresh.ts";
import type { HubState } from "./state.ts";
import type { WorkWindow } from "./work-read.ts";

function windows(qc: QueryClient, device: DeviceKey, pmId?: PmId) {
  return workReads(qc, device, pmId).filter(({ queryKey }) => (queryKey[3] as { window?: string } | null)?.window === "idle");
}

const windowOf = (query: Query) => query.state.data as WorkWindow | undefined;

// A snapshot identifies a gap but cannot tell which memberships or closures were missed.
export function reconcileIdleWindows(qc: QueryClient, device: DeviceKey, snapshot: StateSnapshot) {
  for (const query of windows(qc, device)) {
    const pmId = query.queryKey[2] as number;
    const revision = snapshot.idleRevisions?.[pmId];
    void qc.cancelQueries({ queryKey: query.queryKey, exact: true });
    const page = windowOf(query)?.pages[0];
    if (page && (revision === undefined || page.revision < revision)) query.reset();
  }
}

export function changeIdleWindow(before: WorkWindow | undefined, pmId: number, changes: readonly IdleGroupChange[], live: ReadonlySet<number>): WorkWindow | undefined {
  if (!changes.length) return before;
  const revision = changes[0]!.revision;
  if (before && before.pages[0]!.revision > revision) return before;
  const updates = new Map(changes.map(group => [group.id, group]));
  const present = new Set<number>();
  const pages = (before?.pages ?? []).map((page): WorkPage => {
    if (page.kind !== "groups") return page;
    const items = page.items.flatMap(group => {
      const update = updates.get(group.id);
      if (!update) return [group];
      present.add(group.id);
      return update.status === "closed" ? [] : [{ ...group, name: update.name }];
    });
    return { ...page, revision, items };
  });
  const added = changes.filter(group => group.status === "open" && live.has(group.id) && !present.has(group.id))
    .map(({ id, name }) => ({ id, name }));
  if (!before && !added.length) return;
  if (!pages.length) pages.push({ kind: "groups", pmId, revision, items: [], next: null });
  const first = pages[0]!;
  if (added.length && first.kind === "groups") {
    const rest = pages.slice(1).reduce((count, page) => count + page.items.length, 0);
    first.items = [...added, ...first.items].slice(0, TASK_GROUP_PAGE_SIZE * COMPLETED_WORK_MAX_PAGES - rest);
  }
  return { pages, pageParams: before?.pageParams ?? [null], checkedAt: before?.checkedAt ?? Date.now(), version: newClientId() };
}

export function updateIdleWindows(qc: QueryClient, device: DeviceKey, pmId: number, changes: readonly IdleGroupChange[], state: HubState) {
  for (const query of windows(qc, device, pmId)) {
    const failure = query.state.error;
    if (endsAccess(failure) || (failure instanceof ApiError && (failure.status === 404 || failure.status === 501))) continue;
    const live = new Set<number>();
    for (const view of Object.values(state.conversations)) {
      if (view.conversation.pmId === pmId && view.taskGroup && !view.workerEnded) live.add(view.taskGroup.id);
    }
    // Cancel before reading the window: cancellation can roll the cache back to its pre-fetch state.
    void qc.cancelQueries({ queryKey: query.queryKey, exact: true });
    const before = windowOf(query);
    const next = changeIdleWindow(before, pmId, changes, live);
    if (!next || next === before) continue;
    advanceQueryGeneration(qc, query.queryHash);
    const { error, errorUpdatedAt } = query.state;
    qc.setQueryData(query.queryKey, next, { updatedAt: next.checkedAt });
    if (error) query.setState({ status: "error", error, errorUpdatedAt });
  }
}
