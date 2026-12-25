import { createStore, type StoreApi } from "zustand";
import { askOf, type MessageId, type TaskGraphId, type TaskNodeKey } from "../shared/index.ts";
import { ApiError, type HubClient } from "./client.ts";
import { clearDecisionDraft } from "./decision-drafts.ts";
import type { DeviceHub } from "./device-hub.ts";
import { takesWrites, type DeviceKey } from "./devices.ts";
import { newClientId } from "./format.ts";
import { CARD_ANSWERS_KEPT_MAX, CARD_ANSWERS_UNSETTLED_MAX, WAITING_RETRY } from "./limits.ts";
import { onResetQueryClient } from "./query-client.ts";
import { cardTarget, onReadScopeRemoved, scopeCovers, type CardOwner } from "./read-scope.ts";
import type { HubState } from "./state.ts";
import { bucketOf, cardHasEnded, isNeverListed, mayLackCards, messageCardId, messageIn, takesQuestions, waitingEntryOf } from "./waiting-state.ts";

/** One card, under the same name on every screen that can answer it. */
export interface AnswerSubject extends CardOwner {
  readonly device: DeviceKey;
  /** As in `WaitingEntry.id`. */
  readonly id: string;
  readonly askMessageId: MessageId | null;
  /** What was typed into the card, which goes once it has arrived. */
  readonly draftKey?: string;
}

export interface CardReply {
  readonly choice: string | null;
  readonly note: string;
}

/** What the ledger holds as the answer. */
export interface AnswerReceipt {
  readonly chosenOption: string | null;
  readonly note: string;
}

export interface AnswerRequest {
  readonly reply: CardReply;
  /** How the ledger records this reply. */
  readonly expects: AnswerReceipt;
  /** Null when the answer does not prove that this very request was recorded. */
  readonly send: (clientId: string) => Promise<AnswerReceipt | null>;
  /** It names uploaded files, which the computer cleans up in time. */
  readonly hasFiles?: boolean;
  /** Runs once the ledger has this reply, also when the screen that sent it is gone. */
  readonly onArrived?: (() => void) | undefined;
}

export interface CardAnswerState {
  /** While it is sent or checked, the card is locked on every screen. */
  readonly phase: "sending" | "checking" | "failed" | "answered";
  readonly reply: CardReply;
  readonly error: unknown;
  /** The failed request may still arrive, so only the same reply can be sent again. */
  readonly unsure: boolean;
  /** It certainly did not arrive and named files, so it cannot go again as it was: the message box uploads them anew. */
  readonly needsUpload?: boolean;
}

export type AnswerHub = Pick<DeviceHub, "client" | "waiting" | "state" | "subscribe">;

interface Attempt {
  readonly key: string;
  readonly subject: AnswerSubject;
  readonly request: AnswerRequest;
  readonly client: HubClient;
  readonly hub: AnswerHub | null;
  readonly clientId: string;
  error: unknown;
  /** The computer turned this down, so it is over even when the card still waits. */
  refused: boolean;
  /** An earlier try has no known end yet. */
  unsure: boolean;
  reading: boolean;
  tries: number;
  timer?: ReturnType<typeof setTimeout>;
  off?: () => void;
}

/** Names a step of a task graph that waits for an answer, by its message when it has one. */
export const stepCardId = (graphId: TaskGraphId, nodeKey: TaskNodeKey, askMessageId: MessageId | null): string => (askMessageId === null ? `gate:${graphId}:${nodeKey}` : messageCardId(askMessageId));
const isStep = (id: string) => id.startsWith("gate:");

export const answerKey =({ device, id }: Pick<AnswerSubject, "device" | "id">): string => `${device}\n${id}`;

const FIRST_ANSWER_TEXT = "Your earlier answer may still arrive. Choose the same one to send it again";
const TOO_MANY_TEXT = "Too many answers are still being checked. Try again shortly";
const UNCONFIRMED_TEXT = "Couldn’t confirm that your answer arrived";

const sameReply = (a: CardReply, b: CardReply) => a.choice === b.choice && a.note === b.note;
const isUnsettled = (state: CardAnswerState | undefined) => state?.phase === "sending" || state?.phase === "checking";

/** It never left this page. */
const isUnsent = (error: unknown) => error instanceof ApiError && error.status === 0 && error.code === "device_offline";
/** The card is over, or cannot be answered this way now. Only the card itself tells which. */
const isRefusal = (error: unknown) => error instanceof ApiError && (error.status === 404 || error.status === 409);
const isTurnedDown = (error: unknown) => error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && !isRefusal(error);

type Found = (AnswerReceipt & { readonly closed: boolean }) | "gone" | "open" | "unknown";

function outcomeIn(message: Parameters<typeof askOf>[0] | undefined): Found {
  const ask = message && askOf(message);
  if (!ask) return "unknown";
  return ask.answered || ask.closed ? { chosenOption: ask.chosenOption ?? null, note: ask.answerNote ?? "", closed: ask.closed === true } : "open";
}

/** For a card without a message, only its project's list can tell whether it still waits, and only a whole one that it does not. */
function findListed(hub: AnswerHub, pmId: number, card: Pick<AnswerSubject, "id" | "askMessageId">): Promise<Found> {
  hub.waiting.retry(pmId);
  return new Promise((resolve, reject) => {
    let off = () => {};
    const look = (state: HubState): void => {
      const bucket = bucketOf(state.waiting, pmId);
      const { read, uncertain, error, entries } = bucket;
      const isActive = takesQuestions(state, pmId);
      if (isActive && error === undefined && (read === null || uncertain)) return;
      off();
      if (isActive && error !== undefined) reject(error);
      else if (!isActive) resolve("gone");
      else if (entries.some(({ id }) => id === card.id)) resolve("open");
      else resolve(mayLackCards(bucket) || isNeverListed(state.waiting, card) ? "unknown" : "gone");
    };
    off = hub.subscribe(look);
    look(hub.state);
  });
}

async function findCard({ subject, client, hub }: Attempt): Promise<Found> {
  const { id, askMessageId, conversationId, pmId } = subject;
  if (askMessageId !== null && conversationId !== undefined) {
    const { messages } = await client.fetchOlderMessages(conversationId, askMessageId + 1);
    return outcomeIn(messages.find((message) => message.id === askMessageId));
  }
  // No list names a step that asked without a message.
  if (hub === null || pmId == null || isStep(id)) return "unknown";
  return findListed(hub, pmId, subject);
}

/** Every answer of this page on its way. A card is sent once at a time, whichever screens show it, and none of them hides it before the ledger has the answer. */
export class CardAnswers {
  readonly store: StoreApi<Readonly<Record<string, CardAnswerState | undefined>>> = createStore(() => ({}));
  /** The last answer from this page that arrived: the number of its request, and how many there were. */
  readonly arrivedLast: StoreApi<{ readonly clientId: string | null; readonly count: number }> = createStore(() => ({ clientId: null, count: 0 }));
  private readonly attempts = new Map<string, Attempt>();

  get(key: string): CardAnswerState | undefined {
    return this.store.getState()[key];
  }

  /** False when nothing was sent. */
  submit(card: AnswerSubject, request: AnswerRequest, { client, hub }: { client: HubClient; hub: AnswerHub | null }): boolean {
    const key = answerKey(card);
    const state = this.get(key);
    if (state !== undefined && state.phase !== "failed") return false;
    const last = this.attempts.get(key);
    const isSame = last !== undefined && sameReply(last.request.reply, request.reply);
    if (state?.unsure && !isSame) {
      this.set(key, { ...state, error: new Error(FIRST_ANSWER_TEXT) });
      return false;
    }
    if (last) this.end(last);
    // The list knows the message of an approval that is drawn without it.
    const entry = hub && waitingEntryOf(hub.state, card.id);
    const subject = entry ? { ...card, pmId: entry.pmId, conversationId: entry.conversationId, askMessageId: card.askMessageId ?? entry.askMessageId } : card;
    const attempt: Attempt = { key, subject, request, client, hub, clientId: isSame ? last.clientId : newClientId(), error: null, refused: false, unsure: state?.unsure ?? false, reading: false, tries: 0 };
    this.attempts.set(key, attempt);
    if (hub) attempt.off = hub.subscribe((now, before) => this.follow(attempt, now, before));
    return this.start(attempt);
  }

  /** Sends the same reply again, or looks once more what became of it. */
  retry(key: string): void {
    const attempt = this.attempts.get(key);
    const state = this.get(key);
    if (!attempt || !state || state.needsUpload) return;
    if (state.phase === "failed") this.start(attempt);
    else this.recheck(attempt);
  }

  /** Forgets a failure, unless the answer may still arrive. */
  dismiss(key: string): void {
    const state = this.get(key);
    if (state?.phase === "failed" && !state.unsure) this.drop(key);
  }

  dropWhere(isGone: (subject: AnswerSubject) => boolean): void {
    for (const { key, subject } of [...this.attempts.values()]) if (isGone(subject)) this.drop(key);
  }

  reset(): void {
    this.dropWhere(() => true);
  }

  private set(key: string, state: CardAnswerState): void {
    const { [key]: _old, ...rest } = this.store.getState();
    this.store.setState({ ...rest, [key]: state }, true);
    const settled = Object.entries(rest).filter(([, one]) => !isUnsettled(one));
    for (const [old] of settled.slice(0, Math.max(0, settled.length - CARD_ANSWERS_KEPT_MAX))) this.drop(old);
  }

  private holds(attempt: Attempt): boolean {
    return this.attempts.get(attempt.key) === attempt;
  }

  private end(attempt: Attempt): void {
    clearTimeout(attempt.timer);
    attempt.off?.();
    delete attempt.off;
  }

  private drop(key: string): void {
    const attempt = this.attempts.get(key);
    if (attempt) this.end(attempt);
    this.attempts.delete(key);
    const { [key]: _gone, ...rest } = this.store.getState();
    this.store.setState(rest, true);
  }

  private start(attempt: Attempt): boolean {
    const unsettled = [...this.attempts.values()].filter(({ key, subject }) => subject.device === attempt.subject.device && isUnsettled(this.get(key)));
    if (unsettled.length < CARD_ANSWERS_UNSETTLED_MAX) {
      void this.send(attempt);
      return true;
    }
    this.fail(attempt, new Error(TOO_MANY_TEXT));
    for (const one of unsettled) this.recheck(one);
    return false;
  }

  private async send(attempt: Attempt): Promise<void> {
    const { key, request, clientId, subject, hub } = attempt;
    attempt.error = null;
    attempt.refused = false;
    this.set(key, { phase: "sending", reply: request.reply, error: null, unsure: attempt.unsure });
    let receipt: AnswerReceipt | null = null;
    try {
      receipt = await request.send(clientId);
    } catch (error) {
      attempt.error = error;
    }
    // An event may have settled the card first, and nothing that comes later changes that.
    if (!this.holds(attempt) || this.get(key)?.phase !== "sending") return;
    if (receipt !== null) {
      this.arrived(attempt);
      hub?.waiting.answered(subject, receipt);
      return;
    }
    attempt.refused = isRefusal(attempt.error);
    if (attempt.refused || isTurnedDown(attempt.error)) attempt.unsure = false;
    if (isTurnedDown(attempt.error) || isUnsent(attempt.error)) return this.fail(attempt);
    if (!attempt.refused) attempt.unsure = true;
    this.set(key, { phase: "checking", reply: request.reply, error: null, unsure: attempt.unsure });
    void this.check(attempt);
  }

  private fail({ key, request, unsure, error }: Attempt, reason = error ?? new Error(UNCONFIRMED_TEXT)): void {
    this.set(key, { phase: "failed", reply: request.reply, error: reason, unsure, needsUpload: request.hasFiles === true && !unsure });
  }

  private arrived(attempt: Attempt): void {
    this.end(attempt);
    if (attempt.subject.draftKey !== undefined) clearDecisionDraft(attempt.subject.draftKey);
    attempt.request.onArrived?.();
    this.arrivedLast.setState(({ count }) => ({ clientId: attempt.clientId, count: count + 1 }));
    // The same step can ask again under the same name.
    if (isStep(attempt.subject.id)) this.drop(attempt.key);
    else this.set(attempt.key, { phase: "answered", reply: attempt.request.reply, error: null, unsure: false });
  }

  private recheck(attempt: Attempt): void {
    if (this.get(attempt.key)?.phase !== "checking") return;
    clearTimeout(attempt.timer);
    void this.check(attempt);
  }

  /** Asks what became of the card. The answer itself is never sent again from here. */
  private async check(attempt: Attempt): Promise<void> {
    // The next change of the connection asks again.
    if (attempt.reading || (attempt.hub !== null && !takesWrites(attempt.hub.state))) return;
    attempt.reading = true;
    const found = await findCard(attempt).catch(() => null);
    attempt.reading = false;
    if (!this.holds(attempt) || this.get(attempt.key)?.phase !== "checking") return;
    if (found === null) {
      const wait = Math.min(WAITING_RETRY.firstMs * 2 ** attempt.tries++, WAITING_RETRY.maxMs);
      attempt.timer = setTimeout(() => void this.check(attempt), wait);
    } else this.conclude(attempt, found);
  }

  private conclude(attempt: Attempt, found: Found): void {
    if (found === "open" || found === "unknown") return this.fail(attempt);
    const { chosenOption, note } = attempt.request.expects;
    if (found !== "gone" && !found.closed && found.chosenOption === chosenOption && found.note === note) this.arrived(attempt);
    else this.drop(attempt.key);
  }

  private follow(attempt: Attempt, now: HubState, before: HubState): void {
    if (!this.holds(attempt)) return;
    if (now.waiting.settled !== before.waiting.settled && cardHasEnded(now.waiting, attempt.subject)) {
      const { conversationId, askMessageId } = attempt.subject;
      const found = conversationId === undefined ? "unknown" : outcomeIn(messageIn(now, { conversationId, askMessageId }));
      // Without its message nothing says yet whose answer it was. The request or the check on its way will.
      if (typeof found === "object") this.conclude(attempt, found);
      else if (this.get(attempt.key)?.phase === "failed") this.drop(attempt.key);
    } else if (takesWrites(now) && !takesWrites(before)) this.recheck(attempt);
  }
}

/** One for the whole page, so that a card open on two screens is still sent once. */
export const cardAnswers = new CardAnswers();
onResetQueryClient(() => cardAnswers.reset());
onReadScopeRemoved((scope) => cardAnswers.dropWhere(({ device, pmId, conversationId }) => scopeCovers(scope, cardTarget(device, { pmId, conversationId }))));
