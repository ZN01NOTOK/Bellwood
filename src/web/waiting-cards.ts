import {
  DELIVERABLES_PER_CARD_MAX, askOf, extractAskCard, pendingDecisionsOf, sentFilesOf, splitCardTitle,
  type ConversationId, type Deliverable, type Message, type MessageId, type PendingDecision, type Pm, type PmId, type Project, type SandboxApprovalId, type SentFile, type UserBlockerId, type WorkerId,
} from "../shared/index.ts";
import { LOCAL_DEVICE, conversationKey, type DeviceKey } from "./devices.ts";
import { deviceGrant } from "./read-scope.ts";
import type { HubState } from "./state.ts";
import { bucketOf, messageCardId, messageIn, sandboxAskOf, shownEntries, type WaitingApp, type WaitingBucket, type WaitingEntry, type WaitingIndex } from "./waiting-state.ts";

export type WaitingKind = "question" | "gate" | "sandbox" | "app";

/** One thing the user still has to answer. Every screen that counts, lists or marks waiting cards reads these. */
export interface WaitingCard {
  /** Names this card under this authorization. The same numbers on another computer, or after access was lost, give another key. */
  readonly key: string;
  readonly kind: WaitingKind;
  readonly device: DeviceKey;
  readonly pmId: PmId;
  readonly conversationId: ConversationId;
  readonly askMessageId: MessageId | null;
  /** Only the beginning while `ready` is false. */
  readonly question: string;
  readonly createdAt: number;
  /** On this computer's clock. */
  readonly expiresAt: number | null;
  readonly options: readonly string[];
  readonly recommended: string | null;
  readonly context: string | null;
  readonly files: readonly SentFile[];
  readonly deliverables: readonly Deliverable[];
  /** Questions and gates. */
  readonly decision: PendingDecision | null;
  readonly sandbox: { readonly approvalId: SandboxApprovalId; readonly text: string; /** Unknown while only an older computer’s list names it. */ readonly workerId?: WorkerId } | null;
  readonly app: (WaitingApp & { readonly text: string }) | null;
  /** False until the whole question and its options, or all that an approval allows, are known. It must not be answered before that. */
  readonly ready: boolean;
  /** Asked while this window was watching, so worth a notification. */
  readonly arrived: boolean;
}

/** A sign-in or similar step the user confirms with Done. It is not a question, so it never counts as waiting. */
export interface StepForYou {
  readonly key: string;
  readonly askMessageId: MessageId;
  readonly text: string;
  readonly blockerId: UserBlockerId;
}

export interface StepCard extends StepForYou {
  readonly pmId: PmId;
  readonly conversationId: ConversationId;
  readonly createdAt: number;
  /** False while `text` is only the beginning of the message. */
  readonly ready: boolean;
  readonly arrived: boolean;
}

export interface PmWaiting {
  /** Oldest first. */
  readonly cards: readonly WaitingCard[];
  readonly steps: readonly StepCard[];
  /** False while there may be cards this list does not name. */
  readonly complete: boolean;
  /** Steps are in no snapshot, so only a list that was read can tell that there are none. */
  readonly stepsRead: boolean;
  readonly error: unknown;
}

export interface DeviceWaiting {
  readonly device: DeviceKey;
  readonly pms: ReadonlyMap<PmId, PmWaiting>;
  /** Newest first. */
  readonly cards: readonly WaitingCard[];
  readonly complete: boolean;
}

const NO_CARDS: readonly WaitingCard[] = [];
const NO_STEPS: readonly StepCard[] = [];
const NONE: readonly never[] = [];
export const NO_PM_WAITING: PmWaiting = { cards: NO_CARDS, steps: NO_STEPS, complete: false, stepsRead: false, error: null };
export const NO_DEVICE_WAITING: DeviceWaiting = { device: LOCAL_DEVICE, pms: new Map(), cards: NO_CARDS, complete: false };

const byKey = (a: WaitingCard, b: WaitingCard) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const oldestFirst = (a: WaitingCard, b: WaitingCard) => a.createdAt - b.createdAt || (a.askMessageId ?? Infinity) - (b.askMessageId ?? Infinity) || byKey(a, b);
export const newestFirst = (a: WaitingCard, b: WaitingCard) => b.createdAt - a.createdAt || byKey(a, b);

const sameItems = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((item, i) => item === b[i]);
const kept = <T>(prev: readonly T[] | undefined, next: readonly T[]) => (prev !== undefined && sameItems(prev, next) ? prev : next);

/** What a chat message adds to a card. */
export interface AskDetail {
  readonly question: string;
  readonly context: string;
  readonly options: readonly string[];
  readonly recommended: string | null;
  readonly files: readonly SentFile[];
  readonly deliverables: readonly Deliverable[];
}

/** A message that was read to complete a card. */
export interface AskText {
  readonly detail: AskDetail;
  readonly text: string;
}

const details = new WeakMap<Message, AskDetail>();
export function askDetailOf(message: Message): AskDetail {
  let detail = details.get(message);
  if (detail === undefined) {
    const card = extractAskCard(message);
    const { title, body } = splitCardTitle(card?.question ?? message.text);
    const ask = askOf(message);
    detail = {
      question: title, context: body, options: card?.options ?? NONE, recommended: ask?.recommended ?? null, files: sentFilesOf(message),
      deliverables: ask?.deliverables?.slice(0, DELIVERABLES_PER_CARD_MAX) ?? NONE,
    };
    details.set(message, detail);
  }
  return detail;
}

interface Names { readonly pm: Pm; readonly projects: readonly Project[] }

function decisionOf(entry: WaitingEntry, detail: AskDetail | null, { pm, projects }: Names, device: DeviceKey): PendingDecision {
  const { item, itemId, askMessageId } = entry;
  const deviceId = device === LOCAL_DEVICE ? "local" : device;
  const project = projects.find(({ id, pmId }) => (item ? id === item.projectId : pmId === pm.id));
  const recommended = detail?.recommended ?? null;
  const deliverables = (item?.deliverables ?? detail?.deliverables ?? NONE).slice(0, DELIVERABLES_PER_CARD_MAX);
  return {
    key: itemId === undefined ? `ask:${deviceId}:${askMessageId}` : `item:${deviceId}:${itemId}`, deviceId, pmId: pm.id, pmName: pm.name,
    projectId: project?.id ?? null, projectName: project?.name ?? null, conversationId: entry.conversationId,
    question: item?.question ?? detail?.question ?? entry.text, context: item?.context ?? detail?.context ?? "",
    options: item?.options ?? [...(detail?.options ?? NONE)], askMessageId, ...(deliverables.length > 0 && { deliverables }),
    createdAt: entry.createdAt, updatedAt: item?.updatedAt ?? entry.createdAt,
    source: { kind: "router_item", itemId: itemId ?? -1, ...(recommended !== null && { recommended }) },
  };
}

const keyOf = (device: DeviceKey, pm: Pm, id: string) => `${deviceGrant(device)}.${pm.createdAt}/${device}/${pm.id}/${id}`;

/** What `WaitingCard.key` names, also once the card has left every list. `id` is the one of its entry. */
export function placeOfKey(key: string): { readonly device: DeviceKey; readonly pmId: PmId; readonly id: string } {
  const [, device = LOCAL_DEVICE, pmId, id = ""] = key.split("/", 4);
  return { device, pmId: Number(pmId), id };
}

function questionCard(key: string, device: DeviceKey, decision: PendingDecision, detail: AskDetail | null, { ready, arrived }: Pick<WaitingCard, "ready" | "arrived">): WaitingCard {
  return {
    key, kind: decision.source.kind === "gate" ? "gate" : "question", device, pmId: decision.pmId, conversationId: decision.conversationId, askMessageId: decision.askMessageId,
    question: decision.question, createdAt: decision.createdAt, expiresAt: null, options: decision.options, recommended: decision.source.recommended ?? null,
    context: decision.context === "" ? null : decision.context, files: detail?.files ?? NONE, deliverables: decision.deliverables ?? NONE, decision, sandbox: null, app: null, ready, arrived,
  };
}

/** The card once its message has been read, for one whose list only had room for a summary. */
export function withAskText(card: WaitingCard, { detail, text }: AskText): WaitingCard {
  const { decision, sandbox } = card;
  if (!card.ready && sandbox !== null) return { ...card, question: text, sandbox: { ...sandbox, text }, ready: true };
  if (card.ready || decision === null || decision.source.kind !== "router_item") return card;
  const { recommended, files, deliverables } = detail;
  const whole: PendingDecision = {
    ...decision, question: detail.question, context: detail.context, options: [...detail.options],
    ...(deliverables.length > 0 && { deliverables: [...deliverables] }), source: { ...decision.source, ...(recommended !== null && { recommended }) },
  };
  return { ...questionCard(card.key, card.device, whole, detail, { ready: decision.source.itemId >= 0, arrived: card.arrived }), files };
}

function approvalCard(key: string, device: DeviceKey, entry: WaitingEntry, skew: number, whole: string | null, workerId: WorkerId | undefined): WaitingCard {
  const expiresAt = entry.expiresAt === undefined ? null : entry.expiresAt - skew;
  const { approvalId } = entry;
  const text = whole ?? entry.text;
  return {
    key, kind: entry.origin === "app" ? "app" : "sandbox", device, pmId: entry.pmId, conversationId: entry.conversationId, askMessageId: entry.askMessageId, question: text,
    createdAt: entry.createdAt, expiresAt, options: NONE, recommended: null, context: null, files: NONE, deliverables: NONE, decision: null,
    sandbox: entry.origin === "sandbox" ? { approvalId: approvalId!, text, ...(workerId !== undefined && { workerId }) } : null,
    app: entry.app ? { ...entry.app, text, ...(expiresAt !== null && { expiresAt }) } : null, ready: whole !== null, arrived: entry.arrived === true,
  };
}

interface Made<T> { readonly deps: readonly unknown[]; readonly value: T }
const madeCards = new WeakMap<WaitingEntry, Made<WaitingCard | StepCard>>();
const madeGates = new WeakMap<PendingDecision, Made<WaitingCard>>();

/** Cards keep their reference while nothing on them changed, so lists around them do not render again. */
function made<K extends object, T>(cache: WeakMap<K, Made<T>>, source: K, deps: readonly unknown[], make: () => T): T {
  const hit = cache.get(source);
  if (hit !== undefined && sameItems(hit.deps, deps)) return hit.value;
  const value = make();
  cache.set(source, { deps, value });
  return value;
}

function stepOf(state: HubState, device: DeviceKey, pm: Pm, entry: WaitingEntry): StepCard {
  const message = messageIn(state, entry);
  const key = keyOf(device, pm, entry.id);
  return made(madeCards, entry, [key, message], () => ({
    key, askMessageId: entry.askMessageId!, text: message?.text ?? entry.text, blockerId: entry.blockerId!, pmId: pm.id, conversationId: entry.conversationId,
    createdAt: entry.createdAt, ready: message !== undefined || !entry.clipped, arrived: entry.arrived === true,
  })) as StepCard;
}

function cardOf(state: HubState, device: DeviceKey, pm: Pm, entry: WaitingEntry): WaitingCard {
  const key = keyOf(device, pm, entry.id);
  const { skew } = state.waiting;
  const message = messageIn(state, entry);
  if (entry.origin !== "decision") {
    const asked = sandboxAskOf(message, entry);
    const whole = entry.clipped ? (asked?.text ?? null) : entry.text;
    const workerId = entry.workerId ?? asked?.workerId;
    return made(madeCards, entry, [key, skew, whole, workerId], () => approvalCard(key, device, entry, skew, whole, workerId)) as WaitingCard;
  }
  return made(madeCards, entry, [key, message, pm.name, state.projects], () => {
    const detail = message ? askDetailOf(message) : null;
    const known = entry.item !== undefined || detail !== null;
    return questionCard(key, device, decisionOf(entry, detail, { pm, projects: state.projects }, device), detail, { ready: known && entry.itemId !== undefined, arrived: entry.arrived === true });
  }) as WaitingCard;
}

/** Steps of a running graph that asked in chat. One that only waits, without a question to answer, is not a card. */
function gatesOf(state: HubState, device: DeviceKey): ReadonlyMap<PmId, readonly PendingDecision[]> {
  const { pms, projects, conversations, activeTaskGraphs, waiting } = state;
  const byPm = new Map<PmId, PendingDecision[]>();
  if (activeTaskGraphs.length === 0) return byPm;
  for (const gate of pendingDecisionsOf({ pms, projects, conversations, activeTaskGraphs }, device === LOCAL_DEVICE ? "local" : device)) {
    if (gate.askMessageId === null || waiting.settled.includes(messageCardId(gate.askMessageId))) continue;
    const list = byPm.get(gate.pmId);
    if (list) list.push(gate);
    else byPm.set(gate.pmId, [gate]);
  }
  return byPm;
}

function pmWaitingOf(state: HubState, device: DeviceKey, pm: Pm, bucket: WaitingBucket, asking: readonly PendingDecision[], prev: PmWaiting | undefined): PmWaiting {
  const { cut, full } = state.waiting;
  // Graphs and events go on naming the cards of a project that may no longer be read.
  const gates = bucket.refused ? NONE : asking;
  const asked = new Set(gates.map(({ askMessageId }) => askMessageId));
  const cards: WaitingCard[] = gates.map((gate) => {
    const key = keyOf(device, pm, messageCardId(gate.askMessageId!));
    const message = messageIn(state, gate);
    // Every snapshot names all active graphs, so a gate that turns up later has just been asked.
    return made(madeGates, gate, [key, message], () => ({
      ...questionCard(key, device, gate, message ? askDetailOf(message) : null, { ready: true, arrived: true }), createdAt: message?.createdAt ?? gate.createdAt,
    }));
  });
  const steps: StepCard[] = [];
  for (const entry of shownEntries(bucket)) {
    if (entry.origin === "blocker") steps.push(stepOf(state, device, pm, entry));
    else if (entry.origin !== "legacy" && !asked.has(entry.askMessageId) && messageIn(state, entry)?.meta?.gateRef === undefined) cards.push(cardOf(state, device, pm, entry));
  }
  const listed = bucket.read !== null ? !bucket.partial : !(cut.decision || cut.sandbox || cut.app);
  const next: PmWaiting = {
    cards: cards.length === 0 ? NO_CARDS : kept(prev?.cards, cards.sort(oldestFirst)), steps: steps.length === 0 ? NO_STEPS : kept(prev?.steps, steps),
    complete: listed && !bucket.uncertain && !bucket.dropped && !bucket.refused && bucket.error === undefined && !full, stepsRead: bucket.read !== null, error: bucket.error ?? null,
  };
  const same = prev !== undefined && prev.cards === next.cards && prev.steps === next.steps && prev.complete === next.complete && prev.stepsRead === next.stepsRead && prev.error === next.error;
  return same ? prev : next;
}

const byIndex = new WeakMap<WaitingIndex["pms"], Made<DeviceWaiting>>();
const byBucket = new WeakMap<WaitingBucket, PmWaiting>();

export function deviceWaitingOf(state: HubState, device: DeviceKey): DeviceWaiting {
  const { waiting, conversations, activeTaskGraphs, pms, projects } = state;
  const deps = [device, deviceGrant(device), conversations, activeTaskGraphs, pms, projects, waiting.settled, waiting.cut, waiting.skew, waiting.full];
  const hit = byIndex.get(waiting.pms);
  if (hit !== undefined && sameItems(hit.deps, deps)) return hit.value;
  const gates = gatesOf(state, device);
  const before = hit?.value.device === device ? hit.value : undefined;
  const next = new Map<PmId, PmWaiting>();
  for (const pm of pms) {
    if (pm.archivedAt != null) continue;
    const bucket = bucketOf(waiting, pm.id);
    const own = pmWaitingOf(state, device, pm, bucket, gates.get(pm.id) ?? NONE, before?.pms.get(pm.id) ?? byBucket.get(bucket));
    if (waiting.pms[pm.id] !== undefined) byBucket.set(bucket, own);
    next.set(pm.id, own);
  }
  const same = before !== undefined && before.pms.size === next.size && [...next].every(([id, own]) => before.pms.get(id) === own);
  const all = [...next.values()];
  const value: DeviceWaiting = same ? before : {
    device, pms: next, cards: kept(before?.cards, all.flatMap(({ cards }) => cards).sort(newestFirst)), complete: state.phase === "ready" && all.every(({ complete }) => complete),
  };
  byIndex.set(waiting.pms, { deps, value });
  return value;
}

const askingOf = new WeakMap<DeviceWaiting, ReadonlySet<string>>();
/** Conversations with a card, for marks that say only whether there is one. Counts come from the cards. */
export function askingConversationsOf(waiting: DeviceWaiting): ReadonlySet<string> {
  let asking = askingOf.get(waiting);
  if (asking === undefined) askingOf.set(waiting, (asking = new Set(waiting.cards.map(({ conversationId }) => conversationKey(waiting.device, conversationId)))));
  return asking;
}
