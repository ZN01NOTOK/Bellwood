import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import type { PendingCard, PmId } from "../shared/index.ts";
import type { HubClient } from "./client.ts";
import { newClientId } from "./format.ts";
import { useHubQueryClient } from "./query-client.ts";
import { useRerenderAt } from "./useRerenderAt.ts";
import type { HubState } from "./state.ts";

const EMPTY: readonly PendingCard[] = [];

export function usePendingCards(client: HubClient, state: HubState, pmId: PmId | null) {
  const enabled = pmId !== null && state.phase === "ready" && state.connection === "open";
  const qc = useHubQueryClient();
  // A quick return to the same PM can precede garbage collection of the previous authorization.
  const queryKey = useMemo(() => ["pending-cards", client.device, pmId, enabled ? newClientId() : null] as const, [client, pmId, enabled]);
  const revision = pmId === null ? undefined : state.pendingCardsRev[pmId];
  const snapshot = state.snapshotRev;
  const previous = useRef({ queryKey, revision, snapshot });
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => ({ cards: await client.fetchPendingCards(pmId!, signal), revision, snapshot }),
    enabled,
    staleTime: 0,
    gcTime: 0,
  }, qc);
  useEffect(() => {
    const last = previous.current;
    previous.current = { queryKey, revision, snapshot };
    if (!enabled || last.queryKey !== queryKey || (last.revision === revision && last.snapshot === snapshot)) return;
    // Invalidation alone reuses an in-flight first read even when the ledger has advanced.
    void qc.cancelQueries({ queryKey, exact: true });
    void qc.invalidateQueries({ queryKey, exact: true });
  }, [qc, queryKey, enabled, revision, snapshot]);
  const data = enabled && query.isSuccess ? query.data.cards : EMPTY;
  const loaded = query.data?.snapshot === snapshot ? query.data.revision ?? 0 : 0;
  const removals = loaded < (revision ?? 0) && state.settledCards.length ? state.settledCards : undefined;
  const deadlines = useMemo(() => data.flatMap(card => card.expiresAt ?? []), [data]);
  const now = useRerenderAt(deadlines);
  const cutoff = deadlines.reduce((last, time) => time <= now ? Math.max(last, time) : last, 0);
  const live = useMemo(() => cutoff ? data.filter(card => !card.expiresAt || card.expiresAt > cutoff) : data, [data, cutoff]);
  const cards = useMemo(() => {
    if (!removals) return live;
    const settled = new Set(removals.filter(item => item.seq > loaded).map(item => item.id));
    return live.some(card => settled.has(card.askMessageId)) ? live.filter(card => !settled.has(card.askMessageId)) : live;
  }, [live, removals, loaded]);
  const { refetch, isError, isPending } = query;
  return useMemo(() => ({
    cards,
    loading: enabled && isPending,
    retry: enabled && isError ? () => void refetch() : null,
  }), [cards, enabled, isPending, isError, refetch]);
}
