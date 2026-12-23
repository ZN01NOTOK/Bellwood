import { hashKey, type Query, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { LRUCache } from "lru-cache";
import type { AccountStatusView, PmId } from "../shared/index.ts";
import { ApiError, accessRevoked } from "./client.ts";
import { LOCAL_DEVICE, type DeviceKey } from "./devices.ts";
import { byteLength } from "./format.ts";
import { EMPTY_READ_RETRY_MS, OFFSCREEN_READS_MAX, OFFSCREEN_READS_MAX_BYTES, OFFSCREEN_READ_TTL_MS } from "./limits.ts";
import { forgetAuthFlows } from "./provider-auth-flow.ts";
import { ACCOUNT_QUERY_KEY, advanceQueryGenerationsWithPrefix } from "./query-client.ts";
import { readFamilyOf } from "./read-families.ts";
import { coverageOf, onReadScopeRemoved, revokeReadScope, type Coverage, type ReadScope } from "./read-scope.ts";
import { endWritesIn, endWritesTo, trackMutations } from "./read-writes.ts";

interface Retention {
  readonly isEmpty: (data: unknown) => boolean;
}

interface Parked {
  readonly since: number;
  readonly bytes: number;
}

const isEmptyList = (data: unknown) => data === null || (Array.isArray(data) && data.length === 0);

/** Options for a read that stays readable after its screen closes, and is checked again when the screen returns. */
export function retainedRead<T>({ isEmpty }: { isEmpty?: (data: T) => boolean } = {}) {
  const retention: Retention = { isEmpty: (isEmpty as Retention["isEmpty"] | undefined) ?? isEmptyList };
  return { staleTime: 0, gcTime: OFFSCREEN_READ_TTL_MS, meta: { retention } };
}

const retentionOf = (query: Query): Retention | undefined => query.meta?.retention as Retention | undefined;

/** True when the answer says we may no longer read this, as opposed to a link or server that failed. */
export function endsAccess(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 403) return error.code !== "forbidden_peer";
  return error.status === 401 || error.code === "access_revoked";
}

const isGone = (error: unknown) => error instanceof ApiError && (error.status === 404 || error.status === 501);

function sizeOf(data: unknown): number {
  try {
    return byteLength(JSON.stringify(data) ?? "");
  } catch {
    return OFFSCREEN_READS_MAX_BYTES + 1;
  }
}

function drop(qc: QueryClient, query: Query): void {
  // Resetting before removal empties mounted readers in this tick and detaches a fetch that ignores abort.
  const { dataUpdateCount, errorUpdateCount } = query.state;
  query.reset();
  if (query.getObserversCount() === 0) return qc.getQueryCache().remove(query);
  // Open pages compare these counts with the ones they mounted with to tell a new answer from an old one.
  query.setState({ ...query.state, dataUpdateCount, errorUpdateCount });
}

/** Puts an open page's read in the state of a failed one, so it says why it is empty instead of waiting for an answer. */
function fail(query: Query, error: Error): void {
  if (query.getObserversCount() === 0) return;
  query.setState({ ...query.state, status: "error", error, errorUpdatedAt: Date.now(), errorUpdateCount: query.state.errorUpdateCount + 1 });
}

/** Applies a refusal to the content itself, so neither a later ordinary failure nor a write still out can bring it back. */
function refuse(qc: QueryClient, query: Query): void {
  endWritesTo(qc, query.queryKey);
  if (query.state.data !== undefined) query.setState({ ...query.state, data: undefined, dataUpdatedAt: 0 });
}

/** The same for a refusal that did not reach the query itself, such as that of a manual refresh. */
export function refuseRead(qc: QueryClient, queryKey: QueryKey, error: Error): void {
  endWritesTo(qc, queryKey);
  const query = qc.getQueryCache().find({ queryKey, exact: true });
  if (query === undefined) return;
  drop(qc, query);
  fail(query, error);
}

function purge(qc: QueryClient, scope: ReadScope): void {
  if (scope.kind === "session" || scope.kind === "account") advanceQueryGenerationsWithPrefix(qc, "");
  endWritesIn(qc, scope);
  const error = (scope.kind === "device" && scope.refusal) || accessRevoked();
  const shared: Query[] = [];
  for (const query of qc.getQueryCache().getAll()) {
    const family = readFamilyOf(query.queryKey);
    const target = family?.target(query.queryKey);
    const coverage: Coverage = target === undefined ? (scope.kind === "session" ? "owned" : "none") : coverageOf(scope, target);
    if (coverage === "none") continue;
    drop(qc, query);
    // This computer stays readable under the next account, so what it holds for an account is asked for again.
    if (coverage === "mixed" || (scope.kind === "account" && target?.device === LOCAL_DEVICE)) shared.push(query);
    else fail(query, error);
  }
  if (shared.length > 0) void qc.refetchQueries({ type: "active", predicate: (query) => shared.includes(query) });
}

function createOffscreen(qc: QueryClient) {
  const cache = qc.getQueryCache();
  const parked = new LRUCache<string, Parked>({
    max: OFFSCREEN_READS_MAX,
    maxSize: OFFSCREEN_READS_MAX_BYTES,
    sizeCalculation: ({ bytes }) => Math.max(1, bytes),
    ttlAutopurge: true,
    perf: Date,
    disposeAfter: (_entry, hash, reason) => {
      if (reason !== "evict" && reason !== "expire") return;
      const query = cache.get(hash);
      if (query?.getObserversCount() === 0) drop(qc, query);
    },
  });
  const park = (query: Query) => {
    if (query.getObserversCount() > 0) return;
    const family = readFamilyOf(query.queryKey);
    if (family === null || family.target(query.queryKey).device === null) return;
    const { data, error } = query.state;
    if (family.secret || (data === undefined && endsAccess(error))) return drop(qc, query);
    const retention = retentionOf(query);
    const bytes = data === undefined ? 0 : sizeOf(data);
    if (bytes > OFFSCREEN_READS_MAX_BYTES) return drop(qc, query);
    const since = parked.peek(query.queryHash)?.since ?? Date.now();
    const life = data === undefined || retention?.isEmpty(data) ? EMPTY_READ_RETRY_MS : OFFSCREEN_READ_TTL_MS;
    const left = since + life - Date.now();
    if (retention && left <= 0) return drop(qc, query);
    parked.set(query.queryHash, { since, bytes }, retention ? { ttl: left } : {});
  };
  return { park, forget: (query: Query) => parked.delete(query.queryHash), clear: () => parked.clear() };
}

const accountHash = hashKey(ACCOUNT_QUERY_KEY);
export const accountIdOf = (status: AccountStatusView | undefined) => (status?.state === "signed_in" ? status.accountId : null);

/** Keeps this client's cache inside its budget and empties whatever stops being readable, until the returned function runs. */
export function manageReads(qc: QueryClient): () => void {
  const offscreen = createOffscreen(qc);
  const offMutations = trackMutations(qc);
  let account = accountIdOf(qc.getQueryData<AccountStatusView>(ACCOUNT_QUERY_KEY));
  const offScope = onReadScopeRemoved((scope) => {
    purge(qc, scope);
    forgetAuthFlows(qc, scope);
  });
  const offCache = qc.getQueryCache().subscribe((event) => {
    const { query } = event;
    if (event.type === "removed" || event.type === "observerAdded") offscreen.forget(query);
    else if (event.type === "observerRemoved") offscreen.park(query);
    else if (event.type === "updated") {
      const { action } = event;
      if (action.type === "error") {
        if (endsAccess(action.error) || (retentionOf(query) && isGone(action.error))) refuse(qc, query);
      } else if (action.type !== "success") return;
      else if (query.queryHash === accountHash) {
        const next = accountIdOf(query.state.data as AccountStatusView);
        const changed = account !== null && account !== next;
        account = next;
        if (changed) revokeReadScope({ kind: "account" });
      }
      offscreen.park(query);
    }
  });
  return () => {
    offScope();
    offCache();
    offMutations();
    offscreen.clear();
  };
}

/** An archived project has no active work or open questions, so what was cached about them is read again. */
export function rereadActiveWork(qc: QueryClient, device: DeviceKey, pmId: PmId): void {
  const ended = qc.getQueryCache().getAll().filter(({ queryKey }) => {
    if (queryKey[0] !== "work" && queryKey[0] !== "pending-cards") return false;
    const target = readFamilyOf(queryKey)!.target(queryKey);
    return target.device === device && target.pmId === pmId;
  });
  for (const query of ended) drop(qc, query);
  if (ended.length > 0) void qc.refetchQueries({ type: "active", predicate: (query) => ended.includes(query) });
}

/** Reads left empty by a revocation start again once their computer has answered under the new authorization. */
export function resumeEmptyReads(qc: QueryClient, device: DeviceKey): void {
  void qc.refetchQueries({
    type: "active",
    predicate: ({ queryKey, state }) =>
      state.data === undefined && state.fetchStatus === "idle" && (state.status === "pending" || endsAccess(state.error)) && readFamilyOf(queryKey)?.target(queryKey).device === device,
  });
}
