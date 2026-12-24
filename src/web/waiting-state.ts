import {
  APP_APPROVAL_DECISIONS, MAX_PENDING_CARDS_PER_PM, PENDING_APP_APPROVALS_SNAPSHOT_MAX, PENDING_SANDBOX_APPROVALS_SNAPSHOT_MAX,
  ROUTER_ACTIVE_ITEMS_SNAPSHOT_MAX, WAITING_ASK_QUESTION_CHARS, askOf, formatAppApprovalCardText, formatSandboxApprovalCardText, workerEventOf,
  type AppApprovalDecision, type AppApprovalRef, type AppApprovalSummary, type AskMeta, type Change, type ConversationId, type Message, type MessageId,
  type PendingCard, type PmId, type RouterDecisionItem, type SandboxApprovalSummary, type StateSnapshot, type TaskGraph, type WaitingCardRow, type WorkerId,
} from "../shared/index.ts";
import { WAITING_CLOCK_SLACK_MS, WAITING_ENTRIES_PER_DEVICE_MAX, WAITING_ENTRIES_PER_DEVICE_MAX_BYTES } from "./limits.ts";
import type { HubState } from "./state.ts";
import { conversationPmOf } from "./state-removal.ts";

/** Gates are not stored: the active graphs already name them, and a second copy could disagree. */
export type WaitingOrigin = "decision" | "legacy" | "blocker" | "sandbox" | "app";

export type WaitingApp = AppApprovalRef & { decisions: readonly AppApprovalDecision[] };

export interface WaitingEntry {
  /** The same for one card whichever message, item, list or event names it first. */
  readonly id: string;
  readonly origin: WaitingOrigin;
  readonly pmId: PmId;
  readonly conversationId: ConversationId;
  readonly askMessageId: MessageId | null;
  readonly text: string;
  /** The text goes on after what is kept here, or may do so. */
  readonly clipped: boolean;
  readonly createdAt: number;
  readonly itemId?: number;
  readonly item?: RouterDecisionItem;
  readonly blockerId?: number;
  readonly approvalId?: number;
  readonly workerId?: WorkerId;
  readonly app?: WaitingApp;
  /** On the clock of the computer that sent it. */
  readonly expiresAt?: number;
  /** Asked while this window was watching, rather than found among older cards. */
  readonly arrived?: true;
}

/** What cards take of all that is kept of one computer. */
interface Room { readonly cards: number; readonly bytes: number }

/** Lasts as long as the project does, also while it is archived and has no cards. */
export interface WaitingBucket {
  readonly entries: readonly WaitingEntry[];
  /** Change sequence of the last list read under the current snapshot. */
  readonly read: number | null;
  /** The list says there is more than it could name. */
  readonly partial: boolean;
  /** What the next card takes that found no room here. Once there is as much, the list is worth reading again. */
  readonly lacks?: Room;
  /** Something changed that no event describes, so only the list can tell. */
  readonly uncertain: boolean;
  /** Cards went that nobody answered. A list with every card makes up for them, but an older computer's leaves some out, so there only a snapshot does. */
  readonly dropped?: true;
  readonly error?: unknown;
  /** The computer refused this list. Whatever still names the project's cards, none is shown until a list was read again. */
  readonly refused?: true;
}

export interface WaitingIndex {
  readonly pms: Readonly<Record<PmId, WaitingBucket | undefined>>;
  /** Which of the snapshot's three lists end before the last card. */
  readonly cut: { readonly decision: boolean; readonly sandbox: boolean; readonly app: boolean };
  /** Whether this computer can list a project's cards page by page, with those that have no message. */
  readonly pages: boolean;
  /** How far that computer's clock is ahead of this one. */
  readonly skew: number;
  /** Cards that ended, for as long as the computer runs. Nothing read or replayed later brings them back. */
  readonly settled: readonly string[];
}

export type WaitingAction =
  | { type: "waitingRead"; pmId: PmId; rows: readonly WaitingCardRow[] | readonly PendingCard[]; seq: number; partial: boolean; serverNow?: number }
  | { type: "waitingFailed"; pmId: PmId; error: unknown; ended: boolean }
  | { type: "waitingRetry"; pmId: PmId }
  | { type: "waitingExpired"; now: number }
  /** Messages that some screen read for itself. */
  | { type: "messagesRead"; messages: readonly Message[] }
  /** The computer confirmed an answer sent from here, which can be before any event says so. */
  | { type: "waitingAnswered"; card: EndedCard; chosenOption: string | null; note: string };

/** A card as an answer names it, which may not know where it was asked. */
export type EndedCard = Pick<WaitingEntry, "id" | "askMessageId"> & { readonly conversationId?: ConversationId };

type WaitingState = Pick<HubState, "waiting" | "pendingCardsRev">;

const NO_ENTRIES: readonly WaitingEntry[] = [];
const UNREAD: WaitingBucket = { entries: NO_ENTRIES, read: null, partial: false, uncertain: false };
export const EMPTY_WAITING: WaitingIndex = { pms: {}, cut: { decision: false, sandbox: false, app: false }, pages: false, skew: 0, settled: [] };

export const bucketOf = (index: WaitingIndex, pmId: PmId): WaitingBucket => index.pms[pmId] ?? UNREAD;
/** Every reason why a project may have cards beyond its entries. A new one belongs here, and then holds wherever that matters. */
export const MISSING_REASONS = ["partial", "lacks", "dropped", "refused"] as const satisfies readonly (keyof WaitingBucket)[];
/** Whether cards may be missing, so that not being among the entries proves nothing. `except` names a reason that cannot concern the cards in question. */
export const mayLackCards = (bucket: WaitingBucket, except?: (typeof MISSING_REASONS)[number]): boolean => MISSING_REASONS.some((reason) => reason !== except && Boolean(bucket[reason]));
/** The entries of a project that may be shown. */
export const shownEntries = (bucket: WaitingBucket | undefined): readonly WaitingEntry[] => (bucket === undefined || bucket.refused ? NO_ENTRIES : bucket.entries);

export function messageIn(state: HubState, { conversationId, askMessageId }: Pick<WaitingEntry, "conversationId" | "askMessageId">): Message | undefined {
  const messages = askMessageId === null ? undefined : state.conversations[conversationId]?.messages;
  // The oldest loaded message tells cheaply that an earlier one is not there.
  return messages === undefined || messages.length === 0 || messages[0]!.id > askMessageId! ? undefined : messages.findLast(({ id }) => id === askMessageId);
}

export interface SandboxAsk {
  readonly workerId: WorkerId;
  /** The whole request, or null once the message says it is over. */
  readonly text: string | null;
}

/**
 * An older computer lists an approval by its number and first words. Only the message that asked for that same approval tells
 * whose it is and all it allows. Other projects, messages and kinds of approval use the same numbers, so every one has to match.
 */
export function sandboxAskOf(message: Message | undefined, { conversationId, askMessageId, approvalId }: Pick<WaitingEntry, "conversationId" | "askMessageId" | "approvalId">): SandboxAsk | null {
  if (message === undefined || message.id !== askMessageId || message.conversationId !== conversationId) return null;
  const ask = askOf(message);
  if (!ask?.sandboxApprovalRef || ask.sandboxApprovalRef.approvalId !== approvalId) return null;
  return { workerId: ask.sandboxApprovalRef.workerId, text: ask.answered || ask.closed ? null : message.text };
}

function workerOf(state: HubState, entry: WaitingEntry): WorkerId | undefined {
  if (entry.workerId !== undefined || entry.origin !== "sandbox") return entry.workerId;
  return sandboxAskOf(messageIn(state, entry), entry)?.workerId;
}

/** The oldest open sandbox approval of each Worker in a project. */
export function sandboxByWorker(state: HubState, pmId: PmId): ReadonlyMap<WorkerId, WaitingEntry> {
  const byWorker = new Map<WorkerId, WaitingEntry>();
  for (const entry of shownEntries(state.waiting.pms[pmId])) {
    const workerId = entry.origin === "sandbox" ? workerOf(state, entry) : undefined;
    if (workerId !== undefined && !byWorker.has(workerId)) byWorker.set(workerId, entry);
  }
  return byWorker;
}

export const messageCardId = (id: MessageId) => `m:${id}`;
const clip = (text: string) => {
  const kept = text.length <= WAITING_ASK_QUESTION_CHARS ? text : [...text].slice(0, WAITING_ASK_QUESTION_CHARS).join("");
  return { text: kept, clipped: kept.length < text.length };
};
export const takesQuestions = (state: Pick<HubState, "pms">, pmId: PmId) => state.pms.some((pm) => pm.id === pmId && pm.archivedAt == null);

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const [x, y] = [Object.entries(a), Object.entries(b)];
  return x.length === y.length && x.every(([key, value]) => sameValue(value, (b as Record<string, unknown>)[key]));
}

const inOrder = (a: WaitingEntry, b: WaitingEntry) =>
  a.createdAt - b.createdAt || (a.askMessageId ?? Infinity) - (b.askMessageId ?? Infinity) || a.id.localeCompare(b.id);

function withBucket(index: WaitingIndex, pmId: PmId, bucket: WaitingBucket): WaitingIndex {
  return bucket === index.pms[pmId] ? index : { ...index, pms: { ...index.pms, [pmId]: bucket } };
}

/** Takes a project's cards away although nobody answered them. Whether it may be read is not up to its cards, so a refusal stays. */
function dropCards(index: WaitingIndex, pmId: PmId, why: Pick<WaitingBucket, "refused" | "error"> = {}): WaitingIndex {
  const { refused } = bucketOf(index, pmId);
  return withBucket(index, pmId, { ...UNREAD, partial: true, uncertain: true, dropped: true, ...(refused && { refused }), ...why });
}

/** Keeps what an earlier source knew better, such as the whole item behind a listed summary. */
function merged(old: WaitingEntry | undefined, next: WaitingEntry): WaitingEntry {
  if (old === undefined) return next;
  const all = { ...old, ...next, createdAt: old.createdAt, ...(next.clipped && !old.clipped && { text: old.text, clipped: false }) };
  return sameValue(old, all) ? old : all;
}

const sizes = new WeakMap<WaitingEntry, number>();
function sizeOf(entry: WaitingEntry): number {
  let size = sizes.get(entry);
  // Two bytes per character is what an engine keeps for text outside Latin-1.
  if (size === undefined) sizes.set(entry, (size = JSON.stringify(entry).length * 2));
  return size;
}

function roomLeft(index: WaitingIndex, without?: PmId): Room {
  let [cards, bytes] = [WAITING_ENTRIES_PER_DEVICE_MAX, WAITING_ENTRIES_PER_DEVICE_MAX_BYTES];
  for (const [id, bucket] of Object.entries(index.pms)) {
    if (bucket === undefined || Number(id) === without) continue;
    cards -= bucket.entries.length;
    for (const entry of bucket.entries) bytes -= sizeOf(entry);
  }
  return { cards, bytes };
}
const fits = (need: Room, left: Room) => need.cards <= left.cards && need.bytes <= left.bytes;

/** Whether a card that found no room would now find it. False right after every read, so a full computer is not read again and again. */
export const hasRoomAgain = (index: WaitingIndex, { lacks }: WaitingBucket): boolean => lacks !== undefined && fits(lacks, roomLeft(index));

/** As many of a project's listed cards as there is room for beside those of the other projects. */
function withinLimits(index: WaitingIndex, pmId: PmId, next: readonly WaitingEntry[]): Pick<WaitingBucket, "entries" | "lacks"> {
  let left = roomLeft(index, pmId);
  for (const [i, entry] of next.entries()) {
    const need = { cards: 1, bytes: sizeOf(entry) };
    if (!fits(need, left)) return { entries: next.slice(0, i), lacks: need };
    left = { cards: left.cards - 1, bytes: left.bytes - need.bytes };
  }
  return { entries: next };
}

/** An older computer's list never names a card without a message, so it neither brings one back nor tells that it is over. */
export const isNeverListed = ({ pages }: WaitingIndex, { askMessageId }: Pick<WaitingEntry, "askMessageId">): boolean => !pages && askMessageId === null;

function leftOut(index: WaitingIndex, entry: WaitingEntry, need: Room): WaitingIndex {
  const bucket = bucketOf(index, entry.pmId);
  const lacks = bucket.lacks !== undefined && bucket.lacks.bytes <= need.bytes ? bucket.lacks : need;
  const dropped = bucket.dropped === true || isNeverListed(index, entry);
  return lacks === bucket.lacks && dropped === (bucket.dropped === true) ? index : withBucket(index, entry.pmId, { ...bucket, lacks, ...(dropped && { dropped }) });
}

const asArrived = (entry: WaitingEntry): WaitingEntry => ({ ...entry, arrived: true });

const endKey = ({ id, conversationId, askMessageId }: Pick<WaitingEntry, "id" | "conversationId" | "askMessageId">) => `${id}@${conversationId}:${askMessageId}`;

/**
 * What messages end that say they are over, whichever way they arrived. As in `sandboxAskOf`, an approval goes only with the
 * message that asked for it, or while its record names no message.
 */
function endedBy(messages: readonly Message[]): string[] {
  return messages.flatMap((message) => {
    const ask = askOf(message);
    if (!ask?.answered && !ask?.closed) return [];
    const [id, card] = [askId(message, ask), messageCardId(message.id)];
    return id === card ? [card] : [card, ...[message.id, null].map((askMessageId) => endKey({ id, conversationId: message.conversationId, askMessageId }))];
  });
}

const hasEnded = (ended: readonly string[], entry: Parameters<typeof endKey>[0]) => ended.includes(entry.id) || ended.includes(endKey(entry));

/** The list names the message of an approval, while a step or an item that stands for the same card may not. */
export function cardHasEnded({ settled }: WaitingIndex, { id, askMessageId, conversationId }: EndedCard): boolean {
  if (settled.includes(id) || (askMessageId !== null && settled.includes(messageCardId(askMessageId)))) return true;
  return conversationId !== undefined && settled.includes(endKey({ id, conversationId, askMessageId }));
}

export function waitingEntryOf({ waiting }: Pick<HubState, "waiting">, id: string): WaitingEntry | undefined {
  for (const bucket of Object.values(waiting.pms)) {
    const entry = bucket?.entries.find((own) => own.id === id);
    if (entry) return entry;
  }
  return undefined;
}

function put(index: WaitingIndex, entry: WaitingEntry, arrived = false): WaitingIndex {
  if (hasEnded(index.settled, entry)) return index;
  const bucket = bucketOf(index, entry.pmId);
  const at = bucket.entries.findIndex(({ id }) => id === entry.id);
  const old = bucket.entries[at];
  const next = merged(old, old === undefined && arrived ? asArrived(entry) : entry);
  if (next === old) return index;
  const need = { cards: old === undefined ? 1 : 0, bytes: sizeOf(next) - (old === undefined ? 0 : sizeOf(old)) };
  if (!fits(need, roomLeft(index))) return leftOut(index, entry, need);
  const entries = (at < 0 ? [...bucket.entries, next] : bucket.entries.with(at, next)).toSorted(inOrder);
  return withBucket(index, entry.pmId, { ...bucket, entries });
}

function without(index: WaitingIndex, drop: (entry: WaitingEntry) => boolean): WaitingIndex {
  let next = index;
  for (const [pmId, bucket] of Object.entries(index.pms)) {
    if (bucket?.entries.some(drop)) next = withBucket(next, Number(pmId), { ...bucket, entries: bucket.entries.filter((entry) => !drop(entry)) });
  }
  return next;
}

function settle(index: WaitingIndex, ids: readonly string[]): WaitingIndex {
  const fresh = ids.filter((id) => !index.settled.includes(id));
  const left = without(index, (entry) => hasEnded(ids, entry));
  return fresh.length === 0 ? left : { ...left, settled: [...left.settled, ...fresh].slice(-MAX_PENDING_CARDS_PER_PM) };
}

/** Older computers send no decisions. There, a grant without a message has nowhere to keep its receipt. */
const decisionsFor = (decisions: readonly AppApprovalDecision[] | undefined, messageId: MessageId | null) =>
  decisions ?? (messageId === null ? (["deny"] as const) : APP_APPROVAL_DECISIONS);

export const itemEntry = (item: RouterDecisionItem): WaitingEntry => ({
  id: item.askMessageId === null ? `i:${item.id}` : messageCardId(item.askMessageId), origin: "decision", pmId: item.pmId, conversationId: item.conversationId,
  askMessageId: item.askMessageId, ...clip(item.question), createdAt: item.createdAt, itemId: item.id, item,
});

const sandboxEntry = (approval: SandboxApprovalSummary): WaitingEntry => ({
  id: `sandbox:${approval.id}`, origin: "sandbox", pmId: approval.pmId, conversationId: approval.conversationId, askMessageId: approval.messageId,
  text: formatSandboxApprovalCardText(approval), clipped: false, createdAt: approval.createdAt, approvalId: approval.id, workerId: approval.workerId,
});

const appEntry = (approval: AppApprovalSummary): WaitingEntry => {
  const { id, workerId, workerTitle, appId, appName, riskLevel, warning, expiresAt, messageId } = approval;
  return {
    id: `app:${id}`, origin: "app", pmId: approval.pmId, conversationId: approval.conversationId, askMessageId: messageId,
    text: formatAppApprovalCardText(approval), clipped: false, createdAt: approval.createdAt, approvalId: id, workerId, expiresAt,
    app: { approvalId: id, workerId, workerTitle, appId, appName, riskLevel, warning, expiresAt, decisions: decisionsFor(approval.decisions, messageId) },
  };
};

const askId = (message: Message, ask: AskMeta) =>
  ask.sandboxApprovalRef ? `sandbox:${ask.sandboxApprovalRef.approvalId}` : ask.appApprovalRef ? `app:${ask.appApprovalRef.approvalId}` : messageCardId(message.id);

function messageEntry(message: Message, ask: AskMeta, pmId: PmId, origin: "decision" | "legacy"): WaitingEntry {
  const base = { id: askId(message, ask), pmId, conversationId: message.conversationId, askMessageId: message.id, createdAt: message.createdAt };
  const { sandboxApprovalRef: sandbox, appApprovalRef: app, blockerRef: blocker } = ask;
  if (sandbox) return { ...base, origin: "sandbox", text: message.text, clipped: false, approvalId: sandbox.approvalId, workerId: sandbox.workerId };
  if (app) {
    return {
      ...base, origin: "app", text: message.text, clipped: false, approvalId: app.approvalId, workerId: app.workerId,
      app: { ...app, decisions: APP_APPROVAL_DECISIONS }, ...(app.expiresAt !== undefined && { expiresAt: app.expiresAt }),
    };
  }
  return { ...base, ...clip(message.text), ...(blocker ? { origin: "blocker", blockerId: blocker.blockerId } : { origin }) };
}

/** An event can name a conversation that no snapshot lists. The Worker behind the approval still tells whose it is. */
function ownerOf(state: HubState, message: Message, ask: AskMeta): PmId | null {
  const known = conversationPmOf(state, message.conversationId);
  if (known !== undefined) return known;
  const workerId = (ask.sandboxApprovalRef ?? ask.appApprovalRef)?.workerId;
  if (workerId === undefined) return null;
  const views = Object.values(state.conversations);
  // Older computers give the Worker's number only in the lines of its project's chat.
  const view = views.find((own) => own.workerId === workerId) ?? views.find(({ messages }) => messages.some((line) => workerEventOf(line)?.workerId === workerId));
  return view?.conversation.pmId ?? null;
}

function changed<S extends WaitingState & Pick<HubState, "seq" | "pms">>(state: S, pmId: PmId | null | undefined, index: WaitingIndex): S {
  const listed = pmId != null && state.pms.some((pm) => pm.id === pmId);
  if (!listed && index === state.waiting) return state;
  return { ...state, waiting: index, ...(listed && { pendingCardsRev: { ...state.pendingCardsRev, [pmId]: state.seq } }) };
}

function afterMessage(before: HubState, after: HubState, { type, data: { message } }: Extract<Change, { type: "message.created" | "message.updated" }>): HubState {
  const ask = askOf(message);
  if (ask === null) return after;
  const pmId = ownerOf(before, message, ask);
  if (ask.answered || ask.closed) return changed(after, pmId, settle(after.waiting, endedBy([message])));
  const ofWorker = before.conversations[message.conversationId]?.conversation.kind === "worker";
  if (pmId === null || !takesQuestions(after, pmId) || ask.gateRef || ofWorker) return changed(after, pmId, after.waiting);
  const known = bucketOf(after.waiting, pmId).entries.find(({ id }) => id === askId(message, ask))?.origin;
  // An open question that turns up without having been asked just now is one no list named, which the computer has to explain.
  const origin = known === "legacy" || (known === undefined && type === "message.updated") ? "legacy" : "decision";
  const entry = messageEntry(message, ask, pmId, origin);
  if (covered(after, pmId)) return changed(after, pmId, after.waiting);
  const index = put(after.waiting, entry, type === "message.created");
  return changed(after, pmId, known === undefined && entry.origin === "legacy" ? withBucket(index, pmId, { ...bucketOf(index, pmId), uncertain: true }) : index);
}

/** A whole list read after this change already shows what came of it, so a late event must not bring back what ended since. */
function covered({ waiting, seq }: HubState, pmId: PmId): boolean {
  const bucket = bucketOf(waiting, pmId);
  return bucket.read !== null && !mayLackCards(bucket) && seq <= bucket.read;
}

const gateMessagesOf = (graph: TaskGraph | undefined) =>
  graph?.status !== "active" ? "" : graph.nodes.flatMap(({ status, gateAskMessageId }) => (status === "waiting" && gateAskMessageId != null ? [gateAskMessageId] : [])).join();

const doubt = (index: WaitingIndex, pmId: PmId) => withBucket(index, pmId, { ...bucketOf(index, pmId), uncertain: true });

/** Brings the waiting cards up to date with a change that is already in `after`. */
export function waitingAfter(before: HubState, after: HubState, change: Change): HubState {
  switch (change.type) {
    case "message.created":
    case "message.updated":
      return afterMessage(before, after, change);
    case "router.item.created":
    case "router.item.updated": {
      const { item } = change.data;
      if (item.kind !== "decision") return after;
      if (item.status !== "pending") return changed(after, item.pmId, settle(after.waiting, [`i:${item.id}`, ...(item.askMessageId === null ? [] : [messageCardId(item.askMessageId)])]));
      return changed(after, item.pmId, takesQuestions(after, item.pmId) && !covered(after, item.pmId) ? put(after.waiting, itemEntry(item), change.type === "router.item.created") : after.waiting);
    }
    case "worker.ended": {
      const { pmId, workerId } = change.data;
      const ids = bucketOf(after.waiting, pmId).entries.filter((entry) => workerOf(after, entry) === workerId).map(({ id }) => id);
      return changed(after, pmId, ids.length === 0 ? after.waiting : settle(after.waiting, ids));
    }
    case "project.updated": {
      const pmId = change.data.waitingCardsChanged?.pmId;
      return pmId === undefined || !takesQuestions(after, pmId) ? after : changed(after, pmId, covered(after, pmId) ? after.waiting : doubt(after.waiting, pmId));
    }
    case "task_graph.created":
    case "task_graph.updated": {
      const { graph } = change.data;
      const known = before.activeTaskGraphs.find(({ id }) => id === graph.id);
      // A running graph changes all the time. Reading its project's list again only helps when another question was asked.
      return gateMessagesOf(known) === gateMessagesOf(graph) ? after : changed(after, graph.pmId, after.waiting);
    }
    case "pm.updated": {
      const { pm } = change.data;
      const returned = before.pms.some(({ id, archivedAt }) => id === pm.id && archivedAt != null);
      return pm.archivedAt != null || returned ? changed(after, pm.id, dropCards(after.waiting, pm.id)) : after;
    }
    default:
      return after;
  }
}

/** A page of the chat can be the first to say that a card is over, before any event or list does. */
export function waitingAfterMessages(state: HubState, messages: readonly Message[]): HubState {
  const waiting = settle(state.waiting, endedBy(messages));
  return waiting === state.waiting ? state : { ...state, waiting };
}

/** Takes an approval that has ended from its step, as the next graph update will. A question stays: its step is decided in the graph's own record. */
export function withoutEndedApprovals(graphs: TaskGraph[], { settled }: WaitingIndex): TaskGraph[] {
  const next = graphs.map((graph) => {
    const nodes = graph.nodes.map((node) => {
      const { sandboxApproval, ...rest } = node;
      return sandboxApproval != null && hasEnded(settled, { id: `sandbox:${sandboxApproval.id}`, conversationId: graph.conversationId, askMessageId: null }) ? rest : node;
    });
    return nodes.every((node, i) => node === graph.nodes[i]) ? graph : { ...graph, nodes };
  });
  return next.every((graph, i) => graph === graphs[i]) ? graphs : next;
}

/** For a project that is gone for good. */
export function waitingWithoutPm(index: WaitingIndex, pmId: PmId): WaitingIndex {
  if (index.pms[pmId] === undefined) return index;
  const { [pmId]: _gone, ...pms } = index.pms;
  return { ...index, pms };
}

export const waitingWithoutConversation = (index: WaitingIndex, id: ConversationId) => without(index, (entry) => entry.conversationId === id);

function cutOf(snapshot: StateSnapshot): WaitingIndex["cut"] {
  const { waitingCoverage: coverage } = snapshot;
  if (coverage) return { decision: coverage.decisionsTruncated, sandbox: coverage.sandboxTruncated, app: coverage.appTruncated };
  // Older computers do not say, so a full list may go on.
  return {
    decision: snapshot.router.items.filter((item) => item.kind === "decision" && item.status === "pending").length >= ROUTER_ACTIVE_ITEMS_SNAPSHOT_MAX,
    sandbox: (snapshot.pendingSandboxApprovals?.length ?? 0) >= PENDING_SANDBOX_APPROVALS_SNAPSHOT_MAX,
    app: (snapshot.pendingAppApprovals?.length ?? 0) >= PENDING_APP_APPROVALS_SNAPSHOT_MAX,
  };
}

export const skewFrom = (serverNow: number, old: number, now = Date.now()) => (Math.abs(serverNow - now - old) < WAITING_CLOCK_SLACK_MS ? old : serverNow - now);

/** Computers that list approvals leave out only those that ended. Older ones have just the message. */
const listedApproval = (ask: AskMeta, snapshot: StateSnapshot) =>
  ask.sandboxApprovalRef ? snapshot.pendingSandboxApprovals !== undefined : ask.appApprovalRef !== undefined && snapshot.pendingAppApprovals !== undefined;

const newestKnown = (index: WaitingIndex) => Object.values(index.pms).reduce((newest, bucket) => Math.max(newest, bucket?.entries.at(-1)?.createdAt ?? 0), 0);
const wasKnown = (index: WaitingIndex, { id, pmId }: WaitingEntry) => bucketOf(index, pmId).entries.some((entry) => entry.id === id);

/** Cards a snapshot lists, plus earlier ones it had no room for. Those stay unconfirmed until their project is read. */
export function waitingFromSnapshot(state: HubState, snapshot: StateSnapshot): WaitingIndex {
  const coverage = snapshot.waitingCoverage;
  const cut = cutOf(snapshot);
  const active = new Set(snapshot.pms.filter((pm) => pm.archivedAt == null).map(({ id }) => id));
  const listed = [
    ...snapshot.router.items.flatMap((item) => (item.kind === "decision" && item.status === "pending" ? [itemEntry(item)] : [])),
    ...(snapshot.pendingSandboxApprovals ?? []).map(sandboxEntry),
    ...(snapshot.pendingAppApprovals ?? []).map(appEntry),
  ];
  const named = new Set(listed.map(({ id }) => id));
  const ended = new Set<WorkerId>();
  for (const { conversation, messages, workerId, workerEnded } of snapshot.conversations) {
    if (workerEnded && workerId !== undefined) ended.add(workerId);
    for (const message of messages) {
      const ask = askOf(message);
      if (ask === null) continue;
      if (!ask.answered && !ask.closed && !named.has(askId(message, ask)) && !ask.gateRef && !listedApproval(ask, snapshot) && conversation.kind !== "worker" && conversation.pmId !== null) {
        listed.push(messageEntry(message, ask, conversation.pmId, "legacy"));
      }
    }
  }
  let index: WaitingIndex = {
    ...EMPTY_WAITING, cut, pages: coverage?.version === 1, skew: coverage ? skewFrom(coverage.serverNow, state.waiting.skew) : 0,
    // A chat page can be newer than a snapshot that was asked for before it, and does not say so.
    ...(snapshot.bootId !== undefined && snapshot.bootId === state.bootId && { settled: state.waiting.settled }),
  };
  index = settle(index, endedBy(snapshot.conversations.flatMap(({ messages }) => messages)));
  const earlier = Object.values(state.waiting.pms).flatMap((bucket) => bucket?.entries ?? []).filter((entry) => {
    const open = entry.origin === "blocker" || entry.origin === "legacy" || cut[entry.origin];
    const workerId = workerOf(state, entry);
    return open && !(workerId !== undefined && ended.has(workerId));
  });
  for (const { id, archivedAt } of snapshot.pms) {
    // Another snapshot does not lift a refusal. The reader asks for the list again as soon as it may, and that answer does.
    if (bucketOf(state.waiting, id).refused) index = withBucket(index, id, { ...UNREAD, refused: true });
    if (archivedAt != null) index = dropCards(index, id);
  }
  const newest = newestKnown(state.waiting);
  // How far a list went says nothing about what snapshots and events named. Where those end early, `cut` tells.
  const allKnown = (bucket: WaitingBucket) => !mayLackCards(bucket, "partial");
  // A list that ended early gives up its older cards bit by bit, so there only one newer than all known is new.
  const isNew = ({ origin, createdAt, pmId }: WaitingEntry) => state.phase === "ready" && allKnown(bucketOf(state.waiting, pmId)) && origin !== "legacy" && origin !== "blocker" && (!state.waiting.cut[origin] || createdAt > newest);
  for (const entry of [...earlier, ...listed]) if (active.has(entry.pmId)) index = put(index, entry, !wasKnown(state.waiting, entry) && isNew(entry));
  return index;
}

function rowEntry(row: WaitingCardRow, pmId: PmId, conversationId: ConversationId): WaitingEntry | null {
  if (row.origin === "gate") return null;
  if (row.origin === "sandbox") return { ...sandboxEntry(row.approval), askMessageId: row.askMessageId };
  if (row.origin === "app") return { ...appEntry(row.approval), askMessageId: row.askMessageId, expiresAt: row.expiresAt };
  if (row.askMessageId === null) return itemEntry(row.item);
  const base = { id: messageCardId(row.askMessageId), pmId, conversationId, askMessageId: row.askMessageId, ...clip(row.question), createdAt: row.createdAt };
  if (row.origin === "decision") return { ...base, origin: "decision", itemId: row.itemId };
  return row.origin === "blocker" ? { ...base, origin: "blocker", blockerId: row.blockerId } : { ...base, origin: "legacy" };
}

/** An older computer lists only cards with a message and does not say what they are, so known entries, gates and Router items have to. */
function plainEntry(state: HubState, row: PendingCard, pmId: PmId, conversationId: ConversationId): WaitingEntry | "gate" | "unknown" {
  const known = bucketOf(state.waiting, pmId).entries.find((entry) => entry.askMessageId === row.askMessageId);
  const base = { id: messageCardId(row.askMessageId), pmId, conversationId, askMessageId: row.askMessageId, ...clip(row.question), createdAt: row.createdAt };
  // What is approved has to be read in full, and these first words never say whether they are all.
  if (row.sandboxApprovalId !== undefined) return { ...base, id: `sandbox:${row.sandboxApprovalId}`, origin: "sandbox", clipped: true, approvalId: row.sandboxApprovalId };
  if (row.blockerId !== undefined) return { ...base, origin: "blocker", blockerId: row.blockerId };
  if (known !== undefined && known.origin !== "legacy") return known;
  if (state.activeTaskGraphs.some((graph) => graph.nodes.some((node) => node.gateAskMessageId === row.askMessageId))) return "gate";
  const item = state.router.items.find((own): own is RouterDecisionItem => own.kind === "decision" && own.status === "pending" && own.askMessageId === row.askMessageId);
  if (item !== undefined) return itemEntry(item);
  if (row.expiresAt !== undefined || state.waiting.cut.decision) return "unknown";
  return { ...base, origin: "legacy" };
}

function afterRead(state: HubState, action: Extract<WaitingAction, { type: "waitingRead" }>): HubState {
  const { pmId, rows, seq, serverNow } = action;
  const conversationId = Object.values(state.conversations).find(({ conversation }) => conversation.kind === "pm" && conversation.pmId === pmId)?.conversation.id;
  if (!takesQuestions(state, pmId) || conversationId === undefined) return state;
  const old = bucketOf(state.waiting, pmId);
  let { partial } = action;
  const found = new Map<string, WaitingEntry>();
  for (const row of rows) {
    const entry = state.waiting.pages ? rowEntry(row as WaitingCardRow, pmId, conversationId) : plainEntry(state, row as PendingCard, pmId, conversationId);
    if (entry === "unknown") partial = true;
    if (entry === null || typeof entry === "string" || hasEnded(state.waiting.settled, entry)) continue;
    const known = old.entries.find(({ id }) => id === entry.id);
    // Where everything was named before, a card nobody named is one that was just asked. Dropped cards that were not read since are not in this list either.
    const named = !mayLackCards(old, "dropped") && entry.origin !== "legacy" && (old.read !== null || (entry.origin !== "blocker" && !state.waiting.cut[entry.origin]));
    const arrived = known === undefined && named;
    found.set(entry.id, merged(known, arrived ? asArrived(entry) : entry));
  }
  // The plain list leaves out cards without a message, and a list that ended early leaves out the rest.
  for (const entry of old.entries) {
    if (!found.has(entry.id) && (partial || isNeverListed(state.waiting, entry))) found.set(entry.id, entry);
  }
  const { cut, pages, skew } = state.waiting;
  const all = [...found.values()].toSorted(inOrder);
  const same = all.length === old.entries.length && all.every((entry, i) => entry === old.entries[i]);
  const kept = same ? { entries: old.entries } : withinLimits(state.waiting, pmId, all);
  const unlistable = !pages && (cut.decision || cut.sandbox || cut.app);
  const dropped = !pages && (old.dropped === true || all.slice(kept.entries.length).some((entry) => isNeverListed(state.waiting, entry)));
  const bucket: WaitingBucket = { ...kept, read: seq, partial: partial || unlistable, uncertain: false, ...(dropped && { dropped }) };
  return { ...state, waiting: { ...withBucket(state.waiting, pmId, bucket), skew: serverNow === undefined ? skew : skewFrom(serverNow, skew) } };
}

const ranOut = ({ skew }: WaitingIndex, now: number) => (entry: WaitingEntry) => entry.expiresAt !== undefined && entry.expiresAt <= now + skew;

export const expiredIn = (index: WaitingIndex, now: number): PmId[] =>
  Object.keys(index.pms).map(Number).filter((pmId) => bucketOf(index, pmId).entries.some(ranOut(index, now)));

/** Ends the card and marks its loaded message, so that no screen offers it again before the event arrives. */
function afterAnswer(state: HubState, { card, chosenOption, note }: Extract<WaitingAction, { type: "waitingAnswered" }>): HubState {
  const { id, askMessageId, conversationId } = card;
  const ofMessage = askMessageId === null ? [] : [messageCardId(askMessageId)];
  // An approval number alone can return for another kind of request, so it only ends together with where it was asked.
  const isApproval = !id.startsWith("m:") && !id.startsWith("i:");
  const own = isApproval && conversationId !== undefined ? [...new Set([askMessageId, null])].map((message) => endKey({ id, conversationId, askMessageId: message })) : [id];
  const waiting = settle(state.waiting, [...new Set([...ofMessage, ...own])]);
  const next = waiting === state.waiting ? state : { ...state, waiting };
  const view = conversationId === undefined ? undefined : state.conversations[conversationId];
  const message = conversationId === undefined ? undefined : messageIn(state, { conversationId, askMessageId });
  const ask = message && askOf(message);
  if (!view || !message || !ask || ask.answered || ask.closed) return next;
  const answered = { ...message, meta: { ...message.meta, answered: true, ...(chosenOption !== null && { chosenOption }), ...(note !== "" && { answerNote: note }) } } as Message;
  return { ...next, conversations: { ...state.conversations, [view.conversation.id]: { ...view, messages: view.messages.map((one) => (one === message ? answered : one)) } } };
}

export function waitingReducer(state: HubState, action: WaitingAction): HubState {
  if (action.type === "waitingRead") return afterRead(state, action);
  if (action.type === "waitingAnswered") return afterAnswer(state, action);
  if (action.type === "messagesRead") return waitingAfterMessages(state, action.messages);
  if (action.type === "waitingExpired") {
    const pmIds = expiredIn(state.waiting, action.now);
    // Not settled: when only this computer's clock was wrong, the list brings the card back.
    return pmIds.length === 0 ? state : { ...state, waiting: pmIds.reduce(doubt, without(state.waiting, ranOut(state.waiting, action.now))) };
  }
  const { pmId } = action;
  const old = bucketOf(state.waiting, pmId);
  if (action.type === "waitingFailed" && action.ended) {
    return state.pms.some(({ id }) => id === pmId) ? { ...state, waiting: dropCards(state.waiting, pmId, { refused: true, error: action.error }) } : state;
  }
  if (!takesQuestions(state, pmId)) return state;
  if (action.type === "waitingRetry") {
    const { error: _error, ...rest } = old;
    // Taking the failure away must neither make the list complete nor stop it from being read.
    return { ...state, waiting: withBucket(state.waiting, pmId, { ...rest, read: null, uncertain: true }) };
  }
  return { ...state, waiting: withBucket(state.waiting, pmId, { ...old, error: action.error }) };
}

/** When the next approval runs out, on this computer's clock. */
export function nextExpiry(index: WaitingIndex): number | null {
  let next = Infinity;
  for (const bucket of Object.values(index.pms)) for (const { expiresAt } of bucket?.entries ?? []) if (expiresAt !== undefined) next = Math.min(next, expiresAt);
  return next === Infinity ? null : next - index.skew;
}
