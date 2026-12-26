import { notifyManager, QueryClient, QueryClientContext } from "@tanstack/react-query";
import { LRUCache } from "lru-cache";
import { useContext } from "react";
import type { AccountStatusView, PmId } from "../shared/index.ts";
import type { DeviceKey } from "./devices.ts";
import { registerLeaveCheck } from "./leave-checks.ts";
import { QUERY_GENERATIONS_MAX } from "./limits.ts";

notifyManager.setScheduler(queueMicrotask);

export const DEFAULT_QUERY_STALE_TIME_MS = 30_000;
export const DEFAULT_QUERY_GC_TIME_MS = 5 * 60_000;

function createHubQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: DEFAULT_QUERY_STALE_TIME_MS,
        gcTime: DEFAULT_QUERY_GC_TIME_MS,
        retry: false,
        refetchOnWindowFocus: false,
      },
      mutations: {
        retry: false,
        // Variables can hold keys and file text, so a finished write is not kept after its form closes.
        gcTime: 0,
        // The default mode parks a write made offline and sends it by itself once the page is back.
        networkMode: "always",
      },
    },
  });
}

export const queryClient: QueryClient = createHubQueryClient();

export const ACCOUNT_QUERY_KEY = ["account"] as const;
/** The request for a sign-in. It stays here when the page that asked is closed. */
export const SIGN_IN_MUTATION_KEY = ["account", "sign-in"] as const;
const ACCOUNT_GENERATION_ID = "account";

registerLeaveCheck("sign-in", () => {
  const account = queryClient.getQueryData<AccountStatusView>(ACCOUNT_QUERY_KEY);
  return (account?.state === "signing_in" && account.expiresAt > Date.now()) || queryClient.isMutating({ mutationKey: SIGN_IN_MUTATION_KEY }) > 0;
});

const resetListeners = new Set<() => void>();

export function onResetQueryClient(fn: () => void): void {
  resetListeners.add(fn);
}

export function resetQueryClient(): void {
  queryClient.clear();
  generations.get(queryClient)?.clear();
  for (const fn of resetListeners) fn();
}

export function useHubQueryClient(): QueryClient {
  return useContext(QueryClientContext) ?? queryClient;
}

export const completedWorkKey = (device: DeviceKey, pmId: PmId | null) =>
  ["completed-work", device, pmId] as const;

export interface QueryGeneration {
  gen: number;
  latest: number;
}

const generations = new WeakMap<QueryClient, LRUCache<string, QueryGeneration>>();
let highestDropped = 0;

export function releaseQueryGeneration(qc: QueryClient, id: string): void {
  generations.get(qc)?.delete(id);
}

// Ordering uses a local counter shared per (QueryClient, id) rather than server stamps or per-component refs, so every mounted editor of one entity agrees on what is newer.
export function queryGenerationOf(qc: QueryClient, id: string): QueryGeneration {
  let byId = generations.get(qc);
  if (byId === undefined) {
    byId = new LRUCache({
      max: QUERY_GENERATIONS_MAX,
      dispose: ({ gen, latest }) => {
        highestDropped = Math.max(highestDropped, gen, latest);
      },
    });
    generations.set(qc, byId);
  }
  let state = byId.get(id);
  if (state === undefined) {
    // Starting above every dropped number keeps a ticket from an evicted entry from matching a new one.
    state = { gen: highestDropped + 1, latest: highestDropped + 1 };
    byId.set(id, state);
  }
  return state;
}

function bumpGeneration(state: QueryGeneration): void {
  const next = Math.max(state.gen, state.latest) + 1;
  state.gen = next;
  state.latest = next;
}

/** Supersedes every outstanding write ticket and every read already in flight for `id`. */
export function advanceQueryGeneration(qc: QueryClient, id: string): void {
  bumpGeneration(queryGenerationOf(qc, id));
}

/** Supersedes every registered write ticket and in-flight read whose id starts with `prefix`. */
export function advanceQueryGenerationsWithPrefix(qc: QueryClient, prefix: string): void {
  const byId = generations.get(qc);
  if (byId === undefined) return;
  for (const [id, state] of byId) {
    if (id.startsWith(prefix)) bumpGeneration(state);
  }
}

/** Claim before sending a write so its response can tell whether a newer write or refresh started meanwhile. */
export function claimQueryTicket(qc: QueryClient, id: string): number {
  const state = queryGenerationOf(qc, id);
  const next = Math.max(state.gen, state.latest) + 1;
  state.latest = next;
  return next;
}

/** True when `ticket` is still the newest claim, after which the caller owns the cache write. */
export function commitQueryTicket(qc: QueryClient, id: string, ticket: number): boolean {
  if (ticket !== queryGenerationOf(qc, id).latest) return false;
  advanceQueryGeneration(qc, id);
  return true;
}

export function claimAccountTicket(qc: QueryClient): number {
  return claimQueryTicket(qc, ACCOUNT_GENERATION_ID);
}

/** False when something newer overtook the answer, which is then not kept. */
export function commitAccountStatus(qc: QueryClient, ticket: number, next: AccountStatusView): boolean {
  if (!commitQueryTicket(qc, ACCOUNT_GENERATION_ID, ticket)) return false;
  qc.setQueryData<AccountStatusView>(ACCOUNT_QUERY_KEY, next);
  return true;
}

export function invalidateAccount(qc: QueryClient): Promise<void> {
  advanceQueryGeneration(qc, ACCOUNT_GENERATION_ID);
  return qc.invalidateQueries({ queryKey: ACCOUNT_QUERY_KEY });
}

export function accountQueryFn(qc: QueryClient, fetcher: (signal?: AbortSignal) => Promise<AccountStatusView>) {
  return guardedQueryFn(qc, ACCOUNT_GENERATION_ID, ACCOUNT_QUERY_KEY, fetcher);
}

/** A GET that overlapped a newer write yields to the cached value, or reads again when nothing is cached. */
export function guardedQueryFn<T>(
  qc: QueryClient,
  id: string,
  queryKey: readonly unknown[],
  fetcher: (signal?: AbortSignal) => Promise<T>,
): (context?: { signal?: AbortSignal }) => Promise<T> {
  return async ({ signal } = {}) => {
    for (;;) {
      const genAtStart = queryGenerationOf(qc, id).gen;
      const fetched = await fetcher(signal);
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      if (genAtStart === queryGenerationOf(qc, id).gen) return fetched;
      const cached = qc.getQueryData<T>(queryKey);
      if (cached !== undefined) return cached;
    }
  };
}
