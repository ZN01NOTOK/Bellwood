import type { Query, QueryClient } from "@tanstack/react-query";
import type { IdleGroupChange, PmId, StateSnapshot, WorkPage } from "../shared/index.ts";
import type { DeviceKey } from "./devices.ts";
import { newClientId } from "./format.ts";
import { advanceQueryGeneration } from "./query-client.ts";
import { endsAccess } from "./read-cache.ts";
import { ApiError } from "./client.ts";
import { workReads } from "./work-refresh.ts";
import type { HubState } from "./state.ts";
import { listsPm } from "./state-removal.ts";
import type { WorkWindow } from "./work-read.ts";
import type { WorkVisit } from "./work-visit.ts";

function windows(qc: QueryClient, device: DeviceKey, pmId?: PmId) {
  return workReads(qc, device, pmId).filter(({ queryKey }) => (queryKey[3] as { window?: string } | null)?.window === "idle");
}

const visitOf = (query: Query) => query.meta?.visit as WorkVisit | undefined;
const windowOf = (query: Query) => query.state.data as WorkWindow | undefined;

// A snapshot identifies a gap but cannot tell which memberships or closures were missed.
export function reconcileIdleWindows(qc: QueryClient, device: DeviceKey, snapshot: StateSnapshot, current: Pick<HubState, "pms">) {
  for (const query of windows(qc, device)) {
    const pmId = query.queryKey[2] as number;
    const created = current.pms.find(pm => pm.id === pmId)?.createdAt;
    const revision = created !== undefined && listsPm(snapshot.pms, pmId, created) ? snapshot.idleRevisions?.[pmId] : undefined;
    const outdated = (version: number) => revision === undefined || version < revision;
    void qc.cancelQueries({ queryKey: query.queryKey, exact: true });
    const anchor = visitOf(query)?.anchor;
    if (anchor?.heldGroup && outdated(anchor.heldGroup.revision)) delete anchor.heldGroup;
    if (anchor?.groupOpenAt !== undefined && outdated(anchor.groupOpenAt)) delete anchor.groupOpenAt;
    const page = windowOf(query)?.pages[0];
    if (page && outdated(page.revision)) query.reset();
  }
}

export function changeIdleWindow(before: WorkWindow | undefined, changes: readonly IdleGroupChange[]): WorkWindow | undefined {
  if (!changes.length || !before) return before;
  const revision = changes[0]!.revision;
  if (before.pages[0]!.revision > revision) return before;
  const updates = new Map(changes.map(group => [group.id, group]));
  const pages = before.pages.map((page): WorkPage => {
    if (page.kind !== "groups") return page;
    const items = page.items.flatMap(group => {
      const update = updates.get(group.id);
      if (!update) return [group];
      return update.status === "closed" ? [] : [{ ...group, name: update.name }];
    });
    return { ...page, revision, items };
  });
  return { ...before, pages, version: newClientId() };
}

export function updateIdleWindows(qc: QueryClient, device: DeviceKey, pmId: number, changes: readonly IdleGroupChange[], state: HubState) {
  if (!changes.length) return;
  for (const query of windows(qc, device, pmId)) {
    const failure = query.state.error;
    if (endsAccess(failure) || (failure instanceof ApiError && (failure.status === 404 || failure.status === 501))) continue;
    const visit = visitOf(query);
    if (visit) updateReadingPlace(visit, state, pmId, changes);
    // Cancel before reading the window: cancellation can roll the cache back to its pre-fetch state.
    void qc.cancelQueries({ queryKey: query.queryKey, exact: true });
    const before = windowOf(query);
    const next = changeIdleWindow(before, changes);
    if (!next || next === before) continue;
    advanceQueryGeneration(qc, query.queryHash);
    const { error, errorUpdatedAt } = query.state;
    qc.setQueryData(query.queryKey, next, { updatedAt: next.checkedAt });
    if (error) query.setState({ status: "error", error, errorUpdatedAt });
  }
}

// The live row belongs to this visit until its reader leaves. Server pages keep their own ranges.
function updateReadingPlace(visit: WorkVisit, state: HubState, pmId: number, changes: readonly IdleGroupChange[]) {
  const anchor = visit.anchor;
  const held = anchor?.heldGroup;
  // The project event precedes the Worker conversation. An open group need not have a drawable row yet.
  const change = anchor && changes.find(g => anchor.key === `group:${g.id}`);
  if (anchor && change) {
    if (change.status === "open") anchor.groupOpenAt = change.revision;
    else delete anchor.groupOpenAt;
  }
  if (anchor && held) {
    if (held.revision >= changes[0]!.revision) return;
    if (change?.status === "closed" || held.revision !== state.idleRevisions?.[pmId]) delete anchor.heldGroup;
    else anchor.heldGroup = { ...held, ...change, revision: changes[0]!.revision };
    return;
  }
  for (const group of changes) {
    const key = `group:${group.id}`;
    if (group.status !== "open" || (visit.anchor && visit.anchor.key !== key)) continue;
    const place = visit.anchor ?? visit.visibleRow?.(key);
    if (!place) continue;
    const live = Object.values(state.conversations).some(view =>
      view.conversation.pmId === pmId && !view.workerEnded && view.taskGroup?.id === group.id);
    if (live) {
      visit.remember({ ...place, heldGroup: { ...group, index: place.index ?? 0 } });
      return;
    }
  }
}
