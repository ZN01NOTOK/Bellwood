import { useCallback, useMemo } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { ConversationId } from "../shared/index.ts";
import { answerKey, cardAnswers, type AnswerHub, type AnswerRequest, type AnswerSubject, type CardAnswerState } from "./card-answers.ts";
import type { HubClient } from "./client.ts";
import { appRequest, decisionRequest, sandboxRequest, type DecisionSubmissionInput } from "./decision-actions.ts";
import { routerDecisionDraftKey } from "./decision-drafts.ts";
import { isDeviceWritable, takesWrites } from "./devices.ts";
import { readDevice } from "./read-scope.ts";
import { useWaitingDetail, useWaitingSource, type WaitingDetail } from "./use-waiting.ts";
import { placeOfKey, type WaitingCard } from "./waiting-cards.ts";

/** An option or a note for a question, and yes or no for an approval. */
export type CardAction = DecisionSubmissionInput | { readonly allow: boolean };

export interface CardAnswer {
  /** The card stays, locked everywhere, while `sending` and while `checking` what became of an answer. `answered` means that the one from here arrived. */
  readonly phase: "idle" | CardAnswerState["phase"];
  readonly reply: CardAnswerState["reply"] | null;
  readonly error: unknown;
  /** A failed answer may still arrive, so only the same one can be sent again. */
  readonly unsure: boolean;
  /** As in `CardAnswerState`. Then `retry` does nothing. */
  readonly needsUpload: boolean;
  /** Whether its computer takes an answer now. */
  readonly writable: boolean;
  /** The card with everything it asks or allows, or null once it no longer waits. */
  readonly detail: WaitingDetail | null;
  /** False when nothing was sent: the card is over, not read far enough for this, already on its way, or its computer takes no answer. `onArrived` runs once the ledger has it. */
  readonly submit: (action: CardAction, onArrived?: () => void) => boolean;
  readonly retry: () => void;
  /** Takes a failure away, unless that answer may still arrive. */
  readonly dismiss: () => void;
}

export function subjectOf(card: WaitingCard): AnswerSubject {
  const { device, pmId, conversationId, askMessageId, decision } = card;
  return { device, pmId, conversationId, askMessageId, id: placeOfKey(card.key).id, ...(decision && { draftKey: routerDecisionDraftKey(decision.deviceId, decision) }) };
}

function requestOf(client: HubClient, { decision, sandbox, app }: WaitingCard, action: CardAction): AnswerRequest | null {
  if (!("allow" in action)) return decision && decisionRequest(client, decision, action);
  if (sandbox) return sandboxRequest(client, sandbox.approvalId, action.allow ? "approve" : "reject");
  const choice = action.allow ? "allow" : "deny";
  return app?.decisions.includes(choice) ? appRequest(client, app.approvalId, choice) : null;
}

/** Sends the answer to a card that the caller has just read as waiting. */
export function answerCard(card: WaitingCard, action: CardAction, at: { client: HubClient; hub: AnswerHub | null }, onArrived?: () => void): boolean {
  // Saying no is safe before everything it asks for is known.
  const isKnown = card.ready || ("allow" in action && !action.allow);
  if (!isKnown || (card.expiresAt !== null && card.expiresAt <= Date.now())) return false;
  const request = requestOf(at.client, card, action);
  return request !== null && cardAnswers.submit(subjectOf(card), { ...request, onArrived, hasFiles: "note" in action && action.hasFiles === true }, at);
}

export function useCardAnswer(key: string | null): CardAnswer {
  const source = useWaitingSource();
  const place = useMemo(() => (key === null ? null : placeOfKey(key)), [key]);
  const listed = useCallback(() => (place === null ? null : (source.getState().waiting.get(place.device)?.pms.get(place.pmId)?.cards.find((card) => card.key === key) ?? null)), [source, place, key]);
  const card = useStore(source, listed);
  const detail = useWaitingDetail(card);
  const writable = useStore(source, ({ devices }) => {
    const device = devices.find((own) => own.key === place?.device);
    return device !== undefined && isDeviceWritable(device.status, device.state);
  });
  const own = place && answerKey(place);
  const state = useStore(cardAnswers.store, (all) => (own === null ? undefined : all[own]));
  const whole = detail?.card ?? null;
  const submit = useCallback((action: CardAction, onArrived?: () => void) => {
    const hub = place && source.hub(place.device);
    // What is on screen can be a moment behind.
    if (!hub || whole === null || listed() === null || !takesWrites(hub.state)) return false;
    return answerCard(whole, action, { client: hub.client, hub }, onArrived);
  }, [source, place, whole, listed]);
  const retry = useCallback(() => void (own !== null && cardAnswers.retry(own)), [own]);
  const dismiss = useCallback(() => void (own !== null && cardAnswers.dismiss(own)), [own]);
  return useMemo(() => ({
    phase: state?.phase ?? "idle", reply: state?.reply ?? null, error: state?.error ?? null, unsure: state?.unsure ?? false, needsUpload: state?.needsUpload ?? false, writable, detail, submit, retry, dismiss,
  }), [state, writable, detail, submit, retry, dismiss]);
}

/** What became of the answers to several cards, in their order. A card that nobody here answered has none. */
export function useAnswerPhases(keys: readonly string[]): readonly (CardAnswerState["phase"] | undefined)[] {
  return useStore(cardAnswers.store, useShallow((all) => keys.map((key) => all[answerKey(placeOfKey(key))]?.phase)));
}

/** Where the card was asked has to be said, or null when nobody knows. Without it, what became of an answer cannot be looked up in the chat. */
type MessageSubject = Omit<AnswerSubject, "device" | "conversationId"> & { readonly conversationId: ConversationId | null };

/** For a card drawn from its message or its step rather than from the list. It shares the lock and the outcome with the listed one. */
export function useMessageAnswer(subject: MessageSubject, client: HubClient): { readonly state: CardAnswerState | undefined; readonly isLocked: boolean; readonly submit: (request: AnswerRequest) => boolean } {
  const source = useWaitingSource();
  const device = readDevice(client.device);
  const { conversationId, ...card } = subject;
  const state = useStore(cardAnswers.store, (all) => all[answerKey({ device, id: subject.id })]);
  return {
    state,
    isLocked: state !== undefined && state.phase !== "failed",
    submit: (request) => cardAnswers.submit({ ...card, device, ...(conversationId !== null && { conversationId }) }, request, { client, hub: source.hub(device) }),
  };
}

/** The last answer from this page that arrived. The count only grows. */
export const useLastAnswer = (): { readonly clientId: string | null; readonly count: number } => useStore(cardAnswers.arrivedLast);
