import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { StoreApi } from "zustand";
import { ROUTER_FORWARD_REPLY_MISS_RETRY_MS } from "../shared/limits.ts";
import { messageVendorOf } from "./health-selectors.ts";
import type { DeviceKey } from "./devices.ts";
import type { Message, MessageId } from "../shared/domain.ts";
import { replyIdOf, turnReplyStateOf } from "../shared/turn-reply.ts";
import type { TurnReplyState, TurnReplyView } from "../shared/turn-reply.ts";
import { ApiError } from "./client.ts";
import type { HubClient } from "./client.ts";
import { useDesktopStart } from "./desktop-start.ts";
import { isPlaybackReplay, playbackEpoch, playbackRecovering, replyReplayOf } from "./playback-recovery.ts";
import { useHubQueryClient } from "./query-client.ts";
import type { RouterTurnDestination } from "./router-stream.ts";
import type { ConversationView, HubState } from "./state.ts";

export type ForwardReplyState = (TurnReplyState | { kind: "unknown" }) & { readonly replay?: true };

export type DeviceStoreLookup = (deviceKey: string) => StoreApi<HubState> | null;

const UNKNOWN: ForwardReplyState = { kind: "unknown" };
const SILENT: ForwardReplyState = { kind: "silent" };
const SETTLED_STATUSES: ReadonlySet<Message["status"]> = new Set(["replied", "stopped", "cancelled", "failed"]);
const noopSubscribe = () => () => {};

function findById(messages: readonly Message[], id: MessageId): Message | undefined {
  let lo = 0;
  let hi = messages.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const m = messages[mid]!;
    if (m.id === id) return m;
    if (m.id < id) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}

export function forwardReplyOf(view: ConversationView | undefined, messageId: MessageId, state?: HubState): TurnReplyState | null {
  if (view === undefined) return null;
  const request = findById(view.messages, messageId);
  if (request === undefined || request.sender !== "user") return null;
  const replyId = request.status === "replied" ? replyIdOf(request) : null;
  if (replyId === null) {
    const vendor = request.status === "failed" && state && request.sessionId !== null
      ? messageVendorOf(state, request.conversationId, request.sessionId) : undefined;
    return turnReplyStateOf(request, null, vendor);
  }
  const reply = findById(view.messages, replyId);
  return reply === undefined ? null : turnReplyStateOf(request, reply);
}

type Fetched = { outcome: "ok"; view: TurnReplyView; epoch: number; replay: boolean } | { outcome: "missing" } | { outcome: "failed" };

export const forwardReplyQueryKey = (deviceKey: DeviceKey, messageId: MessageId) => ["router-forward-reply", deviceKey, messageId] as const;

const isSettled = (data: Fetched | undefined) => data?.outcome === "ok" && SETTLED_STATUSES.has(data.view.request.status);
const queuedLookups = new WeakSet<Promise<Fetched>>();

export function useForwardReply(dest: RouterTurnDestination, stores: DeviceStoreLookup, client: HubClient): ForwardReplyState {
  const messageId = dest.forwardMessageId!;
  const { deviceKey, conversationId } = dest;
  const qc = useHubQueryClient();
  const store = stores(deviceKey);
  const subscribe = useCallback((listener: () => void) => (store === null ? noopSubscribe() : store.subscribe(listener)), [store]);
  const windowed = useSyncExternalStore(subscribe, () => {
    const state = store?.getState();
    return state ? forwardReplyOf(state.conversations[conversationId], messageId, state) : null;
  });
  const ready = useSyncExternalStore(subscribe, () => store !== null && store.getState().phase === "ready");
  const needFetch = windowed === null && ready;
  const replayTrigger = useRef(false);

  const { data } = useQuery(
    {
      queryKey: forwardReplyQueryKey(deviceKey, messageId),
      enabled: needFetch,
      queryFn: async (): Promise<Fetched> => {
        const epoch = playbackEpoch(store);
        const replay = replayTrigger.current || playbackRecovering(store) || isPlaybackReplay(store?.getState());
        replayTrigger.current = false;
        try {
          const view = await client.fetchTurnReply(messageId);
          const { request, reply } = view;
          const conversation = store?.getState().conversations[conversationId];
          const observed = store && reply && conversation && request.id === messageId && request.conversationId === conversationId
            && reply.conversationId === conversationId && replyIdOf(request) === reply.id
            ? replyReplayOf(store, findById(conversation.messages, reply.id), reply, conversation.hasMore ? conversation.messages[0] : undefined)
            : undefined;
          const origin = observed === false ? playbackEpoch(store) : epoch;
          return { outcome: "ok", view, epoch: origin, replay: observed ?? (replay || playbackRecovering(store)) };
        } catch (err) {
          return err instanceof ApiError && err.status === 404 ? { outcome: "missing" } : { outcome: "failed" };
        }
      },
      staleTime: (query) => (isSettled(query.state.data) ? Infinity : query.state.data?.outcome === "ok" ? 0 : ROUTER_FORWARD_REPLY_MISS_RETRY_MS),
    },
    qc,
  );

  useEffect(() => {
    if (store === null || !needFetch || isSettled(data)) return;
    const signalOf = (state: HubState) => ({ open: state.connection === "open", snapshotRev: state.snapshotRev, outsideRev: state.conversations[conversationId]?.outsideRev ?? 0 });
    let last = signalOf(store.getState());
    const queryKey = forwardReplyQueryKey(deviceKey, messageId);
    return store.subscribe((state) => {
      const now = signalOf(state);
      const changed = (now.open && !last.open) || now.snapshotRev !== last.snapshotRev || now.outsideRev !== last.outsideRev;
      last = now;
      if (!changed) return;
      replayTrigger.current = isPlaybackReplay(state) || playbackRecovering(store);
      const query = qc.getQueryCache().find<Fetched>({ queryKey, exact: true });
      if (isSettled(query?.state.data)) return;
      const lookup = query?.promise;
      if (useDesktopStart.getState().mobile !== false || query?.state.fetchStatus !== "fetching" || !lookup) {
        void qc.invalidateQueries({ queryKey });
        return;
      }
      // Invalidation alone reuses an uncached first read, even across a reconnect.
      if (queuedLookups.has(lookup)) return;
      queuedLookups.add(lookup);
      void lookup.then(() => {
        if (!query.isActive() || isSettled(query.state.data)) return;
        void qc.refetchQueries({ queryKey, exact: true, type: "active" }, { cancelRefetch: false });
      }, () => {});
    });
  }, [needFetch, data, store, qc, deviceKey, messageId, conversationId]);

  // A completed lookup may still be waiting behind a card when the device resumes.
  const replay = data?.outcome === "ok" && (data.replay || data.epoch !== playbackEpoch(store));
  return useMemo<ForwardReplyState>(() => {
    if (windowed !== null) return windowed;
    if (data?.outcome !== "ok") return data?.outcome === "missing" ? SILENT : UNKNOWN;
    const state = turnReplyStateOf(data.view.request, data.view.reply, data.view.vendor);
    return replay && state.kind === "replied" ? { ...state, replay: true } : state;
  }, [windowed, data, replay]);
}
