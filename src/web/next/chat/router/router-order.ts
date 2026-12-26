import type { CardAnswerState } from "../../../card-answers.ts";
import type { DeviceKey } from "../../../devices.ts";
import { ANSWERED_NOTICE_MS } from "../../../limits.ts";
import { placeOfKey } from "../../../waiting-cards.ts";
import type { WaitingCard } from "../../../waiting-cards.ts";

/** How a card that no longer waits came to its end. */
export interface CardEnd {
  /** What was answered here, or null when it ended elsewhere. */
  readonly reply: CardAnswerState["reply"] | null;
  readonly at: number;
}

/** The place of one project in the list. It shows one card at a time. */
export interface CardSlot {
  /** Names the project on its computer. */
  readonly key: string;
  readonly device: DeviceKey;
  readonly shown: WaitingCard;
  /** The answer that was on its way when the card was last seen. */
  readonly sent: CardAnswerState["reply"] | null;
  /** Set while an answered card keeps its place. */
  readonly end: CardEnd | null;
  /** What to page through, oldest first. */
  readonly cards: readonly WaitingCard[];
}

export interface Hold {
  /** Nobody is about to press anything in the list, so it may move. */
  readonly isFree: boolean;
  /** A resting mouse is in the list. What would push a card down has to wait. */
  readonly isStill: boolean;
  /** The project whose card is under the pointer, or has the focus. */
  readonly at: string | null;
}

export interface ListInput {
  readonly cards: readonly WaitingCard[];
  readonly answerOf: (key: string) => CardAnswerState | undefined;
  readonly hold: Hold;
  readonly now: number;
}

export const slotKeyOf = ({ device, pmId }: Pick<WaitingCard, "device" | "pmId">): string => `${device}/${pmId}`;

const oldestFirst = (a: WaitingCard, b: WaitingCard) => a.createdAt - b.createdAt || (a.key < b.key ? -1 : 1);
const isSame = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((item, i) => item === b[i]);
const isOnItsWay = (state: CardAnswerState | undefined): state is CardAnswerState => state?.phase === "sending" || state?.phase === "checking";

/** A step that asked without a message forgets its answer once it arrived, so only what was on its way tells whose it was. */
function replyOf(slot: CardSlot, state: CardAnswerState | undefined): CardAnswerState["reply"] | null {
  if (state !== undefined) return state.phase === "answered" ? state.reply : null;
  return placeOfKey(slot.shown.key).id.startsWith("gate:") ? slot.sent : null;
}

function nextSlot(slot: CardSlot, live: readonly WaitingCard[], { hold, answerOf, now }: ListInput): CardSlot | null {
  const state = answerOf(slot.shown.key);
  const isSent = isOnItsWay(state);
  const make = (shown: WaitingCard, end: CardEnd | null, cards: readonly WaitingCard[], sent = slot.sent): CardSlot =>
    shown === slot.shown && end === slot.end && sent === slot.sent && isSame(cards, slot.cards) ? slot : { ...slot, shown, end, cards, sent };
  const own = live.find(({ key }) => key === slot.shown.key);
  const all = own === undefined ? [slot.shown, ...live].sort(oldestFirst) : live;
  // While its answer is checked, nothing says yet how a card ended.
  if (own !== undefined || isSent) return make(own ?? slot.shown, null, all, isSent ? state.reply : null);
  const reply = slot.end?.reply ?? replyOf(slot, state);
  const end = slot.end !== null && slot.end.reply === reply ? slot.end : { reply, at: slot.end?.at ?? now };
  const isOver = hold.isFree && now - end.at >= ANSWERED_NOTICE_MS;
  const next = live[0];
  if (next !== undefined && (isOver || (reply !== null && hold.at === slot.key))) return make(next, null, live, null);
  return isOver ? null : make(slot.shown, end, all);
}

/** The list after a change. Projects keep the order that they had when the list was opened, and a new one goes to the bottom. */
export function nextSlots(slots: readonly CardSlot[], input: ListInput): readonly CardSlot[] {
  const byProject = new Map<string, WaitingCard[]>();
  for (const card of [...input.cards].sort(oldestFirst)) byProject.set(slotKeyOf(card), [...(byProject.get(slotKeyOf(card)) ?? []), card]);
  const next: CardSlot[] = [];
  for (const slot of slots) {
    const kept = nextSlot(slot, byProject.get(slot.key) ?? [], input);
    if (kept) next.push(kept);
    byProject.delete(slot.key);
  }
  if (!input.hold.isStill || slots.length === 0) for (const [key, cards] of byProject) next.push({ key, device: cards[0]!.device, shown: cards[0]!, sent: null, end: null, cards });
  return isSame(next, slots) ? slots : next;
}

/** The list with another card of one project, picked by the reader. */
export function turnTo(slots: readonly CardSlot[], cardKey: string): readonly CardSlot[] {
  return slots.map((slot) => {
    const card = slot.cards.find(({ key }) => key === cardKey);
    if (!card || card === slot.shown) return slot;
    return { ...slot, shown: card, sent: null, end: null, cards: slot.end === null ? slot.cards : slot.cards.filter((one) => one !== slot.shown) };
  });
}

/** When an answered card may leave, or null when time alone changes nothing. */
export function nextMoveAt(slots: readonly CardSlot[], { isFree }: Hold): number | null {
  const ends = isFree ? slots.flatMap(({ end }) => (end === null ? [] : [end.at + ANSWERED_NOTICE_MS])) : [];
  return ends.length === 0 ? null : Math.min(...ends);
}
