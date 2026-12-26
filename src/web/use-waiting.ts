import { useShallow } from "zustand/react/shallow";
import { useQueries, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo } from "react";
import { useStore, type StoreApi } from "zustand";
import type { ConversationId, MessageId, PmId } from "../shared/index.ts";
import type { AnswerHub } from "./card-answers.ts";
import type { HubClient } from "./client.ts";
import type { DevicesSnapshot } from "./devices-store.ts";
import type { DeviceKey, DeviceStatus } from "./devices.ts";
import { WAITING_RETRY } from "./limits.ts";
import { useHubQueryClient } from "./query-client.ts";
import { retainedRead } from "./read-cache.ts";
import { readDevice } from "./read-scope.ts";
import { hubSource, useReadList, useReadView, type ReadList, type ReadSource, type ReadView } from "./read-view.ts";
import { initialState } from "./state.ts";
import { NO_DEVICE_WAITING, NO_PM_WAITING, askDetailOf, newestFirst, withAskText, type AskText, type StepCard, type StepForYou, type WaitingCard } from "./waiting-cards.ts";
import { sandboxAskOf } from "./waiting-state.ts";

type Snapshot = Pick<DevicesSnapshot, "devices" | "waiting" | "listed">;

/** Made by the devices store. The cards, the computers and what they allow always come from the same moment. */
export interface WaitingSource extends Pick<StoreApi<Snapshot>, "getState" | "getInitialState" | "subscribe"> {
  hub(device: DeviceKey): AnswerHub | null;
}

const NOTHING: Snapshot = { devices: [], waiting: new Map(), listed: false };
const WaitingContext = createContext<WaitingSource>({ getState: () => NOTHING, getInitialState: () => NOTHING, subscribe: () => () => {}, hub: () => null });
export const WaitingProvider = WaitingContext.Provider;
export const useWaitingSource = (): WaitingSource => useContext(WaitingContext);

const NO_CARDS: readonly WaitingCard[] = [];
const NO_STEPS: readonly StepForYou[] = [];

function useWatched(source: WaitingSource, device: DeviceKey, pmId: PmId | null): () => void {
  const listed = useStore(source, ({ devices }) => devices.some(({ key }) => key === device));
  useEffect(() => (pmId === null || !listed ? undefined : source.hub(device)?.waiting.watch(pmId)), [source, device, pmId, listed]);
  return useCallback(() => {
    const reader = source.hub(device)?.waiting;
    for (const id of pmId === null ? (source.getState().waiting.get(device)?.pms.keys() ?? []) : [pmId]) {
      const own = source.getState().waiting.get(device)?.pms.get(id);
      if (pmId !== null || own?.complete === false || own?.error != null) reader?.retry(id);
    }
  }, [source, device, pmId]);
}

function useLive<T>(source: WaitingSource, device: DeviceKey, pmId: PmId | null, data: T, error: unknown, retry: () => void): ReadSource<T> {
  const { phase, loadError, snapshot } = useStore(source, useShallow(({ devices }) => {
    const state = devices.find(({ key }) => key === device)?.state ?? initialState;
    return { phase: state.phase, loadError: state.loadError, snapshot: state.readAt?.snapshot };
  }));
  return useMemo(() => {
    // A Worker pulse advances the project clock without refreshing its waiting list.
    const readAt = snapshot === undefined ? undefined : source.getState().devices.find(({ key }) => key === device)?.state.readAt;
    const live = hubSource({ phase, readAt, ...(loadError && { loadError }) }, pmId, data, retry);
    return { ...live, error: live.error ?? error ?? null };
  }, [source, device, phase, loadError, snapshot, pmId, data, error, retry]);
}

/**
 * The cards waiting for the user in one project, oldest first, or on a whole computer, newest first.
 * With `complete` false there may be more, so neither an exact number nor "all clear" may be shown.
 */
export function useWaiting(rawDevice: string | null, pmId: PmId | null = null): ReadList<WaitingCard> {
  const source = useContext(WaitingContext);
  const device = readDevice(rawDevice);
  const own = useStore(source, ({ waiting }) => {
    const all = waiting.get(device) ?? NO_DEVICE_WAITING;
    return pmId === null ? all : (all.pms.get(pmId) ?? NO_PM_WAITING);
  });
  const retry = useWatched(source, device, pmId);
  const live = useLive(source, device, pmId, own.cards, "error" in own ? own.error : null, retry);
  return useReadList({ device, ...(pmId !== null && { pmId }) }, live, own.complete);
}

export interface DeviceCards {
  readonly device: DeviceKey;
  readonly name: string;
  readonly status: DeviceStatus;
  readonly cards: readonly WaitingCard[];
  /** False also for a computer that has not been read yet. */
  readonly complete: boolean;
}

export interface AllWaiting {
  /** Newest first, across every computer. */
  readonly cards: readonly WaitingCard[];
  readonly complete: boolean;
  readonly devices: readonly DeviceCards[];
}

export function useAllWaiting(): AllWaiting {
  const source = useContext(WaitingContext);
  const waiting = useStore(source, (snapshot) => snapshot.waiting);
  const listed = useStore(source, (snapshot) => snapshot.listed);
  const names = useStore(source, ({ devices }) => JSON.stringify(devices.map(({ key, info, status }) => [key, info.name, status])));
  const cards = useMemo(() => {
    const lists = [...waiting.values()].map((own) => own.cards).filter((list) => list.length > 0);
    return lists.length === 0 ? NO_CARDS : lists.length === 1 ? lists[0]! : lists.flat().sort(newestFirst);
  }, [waiting]);
  return useMemo(() => {
    const devices = (JSON.parse(names) as [DeviceKey, string, DeviceStatus][]).map(([device, name, status]) => {
      const own = waiting.get(device) ?? NO_DEVICE_WAITING;
      return { device, name, status, cards: own.cards, complete: own.complete };
    });
    return { cards, complete: listed && devices.every(({ complete }) => complete), devices };
  }, [waiting, listed, names, cards]);
}

interface AskPlace {
  readonly pmId: PmId;
  readonly conversationId: ConversationId;
  readonly askMessageId: MessageId | null;
  readonly sandbox?: WaitingCard["sandbox"];
}

function askTextQuery(client: HubClient | null, device: DeviceKey, { pmId, conversationId, askMessageId, sandbox }: AskPlace, wanted: boolean) {
  const approvalId = sandbox?.approvalId;
  return {
    queryKey: ["waiting-detail", device, pmId, conversationId, askMessageId, approvalId ?? null] as const,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<AskText> => {
      const { messages } = await client!.fetchOlderMessages(conversationId, askMessageId! + 1, signal);
      const message = messages.find(({ id }) => id === askMessageId);
      if (message === undefined) throw new Error("The question is no longer in the chat");
      if (approvalId !== undefined && sandboxAskOf(message, { conversationId, askMessageId, approvalId })?.text == null) throw new Error("Couldn’t find the full request in the chat");
      return { detail: askDetailOf(message), text: message.text };
    },
    ...retainedRead<AskText>(),
    // The text of a question does not change. Whether it still waits is the list's to say.
    staleTime: Infinity,
    enabled: wanted && client !== null && askMessageId !== null,
    refetchInterval: ({ state }: { state: { status: string } }) => (state.status === "error" ? WAITING_RETRY.maxMs / 4 : false) as number | false,
  };
}

export interface WaitingDetail {
  /** Complete once `status` is ready, otherwise the summary. */
  readonly card: WaitingCard;
  readonly status: "ready" | "loading" | "error";
  readonly error: unknown;
  readonly retry: () => void;
}

/** Loads the rest of a card whose list only had room for its first words. Only the card on screen should ask. */
export function useAskDetail(card: WaitingCard | null, client: HubClient | null): WaitingDetail | null {
  const qc = useHubQueryClient();
  const wanted = card !== null && !card.ready;
  const place = card ?? { pmId: 0, conversationId: 0, askMessageId: null };
  const { data, error, refetch } = useQuery(askTextQuery(client, card?.device ?? "", place, wanted), qc);
  const whole = useMemo(() => (card !== null && data !== undefined ? withAskText(card, data) : card), [card, data]);
  const retry = useCallback(() => void refetch(), [refetch]);
  const failed = wanted && data === undefined ? error : null;
  return useMemo(() => (whole === null ? null : { card: whole, status: whole.ready ? "ready" : failed === null ? "loading" : "error", error: failed, retry }), [whole, failed, retry]);
}

export function useWaitingDetail(card: WaitingCard | null): WaitingDetail | null {
  const source = useContext(WaitingContext);
  return useAskDetail(card, card === null ? null : (source.hub(card.device)?.client ?? null));
}

const textsOf = (results: UseQueryResult<AskText>[]) => ({
  texts: results.map(({ data }) => data?.text),
  error: results.find(({ data, error }) => data === undefined && error !== null)?.error ?? null,
  retry: () => results.forEach(({ data, refetch }) => void (data === undefined && refetch())),
});

const stepView = ({ key, askMessageId, text, blockerId }: StepCard, whole = text): StepForYou => ({ key, askMessageId, text: whole, blockerId });

/** Steps such as a sign-in that the user confirms with Done. They are not waiting cards and are in no count of them. */
export function useStepsForYou(rawDevice: string | null, pmId: PmId | null): ReadView<readonly StepForYou[]> {
  const source = useContext(WaitingContext);
  const qc = useHubQueryClient();
  const device = readDevice(rawDevice);
  const { steps, stepsRead, error } = useStore(source, ({ waiting }) => (pmId === null ? undefined : waiting.get(device)?.pms.get(pmId)) ?? NO_PM_WAITING);
  const reread = useWatched(source, device, pmId);
  const short = useMemo(() => steps.filter(({ ready }) => !ready), [steps]);
  const client = source.hub(device)?.client ?? null;
  const read = useQueries({ queries: short.map((step) => askTextQuery(client, device, step, true)), combine: textsOf }, qc);
  const data = useMemo(() => {
    // An empty answer has to come from the list itself. A step without its whole text waits for it, or for the reason it is missing.
    if ((!stepsRead && steps.length === 0) || (read.error === null && read.texts.includes(undefined))) return undefined;
    const whole = steps.flatMap((step) => {
      const text = step.ready ? step.text : read.texts[short.indexOf(step)];
      return text === undefined ? [] : [stepView(step, text)];
    });
    return whole.length === 0 ? NO_STEPS : whole;
  }, [steps, stepsRead, short, read]);
  const again = useCallback(() => {
    if (read.error === null) reread();
    else read.retry();
  }, [read, reread]);
  const live = useLive(source, device, pmId, data, error ?? read.error, again);
  const loading = data === undefined && live.error === null;
  return useReadView({ device, ...(pmId !== null && { pmId }) }, useMemo(() => ({ ...live, isFetching: live.isFetching || loading }) as ReadSource<readonly StepForYou[]>, [live, loading]));
}
