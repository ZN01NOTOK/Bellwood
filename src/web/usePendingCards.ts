import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { Message, PendingCard, PmId } from "../shared/index.ts";
import type { HubClient } from "./client.ts";
import { useHubQueryClient } from "./query-client.ts";
import type { HubState } from "./state.ts";

const EMPTY: readonly PendingCard[] = [];

export function usePendingCards(client: HubClient, state: HubState, pmId: PmId | null, messages?: readonly Message[]) {
  const enabled = pmId !== null && state.phase === "ready" && state.connection === "open";
  const query = useQuery({
    queryKey: ["pending-cards", client.device, enabled ? pmId : null, state.snapshotRev, state.pendingCardsRev],
    queryFn: ({ signal }) => client.fetchPendingCards(pmId!, signal),
    enabled,
    staleTime: 0,
    gcTime: 0,
  }, useHubQueryClient());
  const cards = useMemo(() => {
    if (!enabled || !query.isSuccess || !messages) return EMPTY;
    const loaded = new Set(messages.map(message => message.id));
    return query.data.filter(card => !loaded.has(card.askMessageId));
  }, [enabled, messages, query.data, query.isSuccess]);
  const { refetch, isError, isPending } = query;
  return useMemo(() => ({
    cards,
    loading: enabled && isPending,
    retry: enabled && isError ? () => void refetch() : null,
  }), [cards, enabled, isPending, isError, refetch]);
}
