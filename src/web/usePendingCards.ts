import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { PendingCard, PmId } from "../shared/index.ts";
import type { HubClient } from "./client.ts";
import { useHubQueryClient } from "./query-client.ts";
import { useRerenderAt } from "./useRerenderAt.ts";
import type { HubState } from "./state.ts";

const EMPTY: readonly PendingCard[] = [];

export function usePendingCards(client: HubClient, state: HubState, pmId: PmId | null) {
  const enabled = pmId !== null && state.phase === "ready" && state.connection === "open";
  const query = useQuery({
    queryKey: ["pending-cards", client.device, enabled ? pmId : null, state.snapshotRev, state.pendingCardsRev],
    queryFn: ({ signal }) => client.fetchPendingCards(pmId!, signal),
    enabled,
    staleTime: 0,
    gcTime: 0,
  }, useHubQueryClient());
  const data = enabled && query.isSuccess ? query.data : EMPTY;
  const deadlines = useMemo(() => data.flatMap(card => card.expiresAt ?? []), [data]);
  const now = useRerenderAt(deadlines);
  const cutoff = deadlines.reduce((last, time) => time <= now ? Math.max(last, time) : last, 0);
  const cards = useMemo(() => cutoff ? data.filter(card => !card.expiresAt || card.expiresAt > cutoff) : data, [data, cutoff]);
  const { refetch, isError, isPending } = query;
  return useMemo(() => ({
    cards,
    loading: enabled && isPending,
    retry: enabled && isError ? () => void refetch() : null,
  }), [cards, enabled, isPending, isError, refetch]);
}
