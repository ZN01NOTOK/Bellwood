import { errorLine, errorTitle } from "../../../format.ts";
import type { PendingMessage } from "../../../state.ts";
import type { StopControl } from "../../../useStop.ts";
import type { StagedFiles } from "../../../upload.ts";
import type { EdgeCard } from "./edge-cards.ts";
import type { SendTo } from "./send-to.ts";

/** Something that wants the top edge of the message box, which has room for one. */
export interface EdgeEntry {
  readonly id: string;
  /** Something the reader just did did not work, so it may take the place of what is there. */
  readonly isOwn: boolean;
  /** Set for what waits, rather than for a sentence that passes. */
  readonly card?: unknown;
}

/** A question, a permission or a step. It draws itself, also when its answer did not arrive. */
export interface EdgeCardItem extends EdgeEntry {
  readonly card: EdgeCard;
}

/** One sentence that may stand there. */
export interface EdgeItem extends EdgeEntry {
  readonly card?: never;
  readonly text: string;
  /** The raw reason, shown while the pointer rests on the sentence. */
  readonly title?: string | undefined;
  readonly isNews?: boolean;
  readonly action?: { readonly label: string; readonly run: () => void; readonly busy?: boolean };
  /** What the cross does. Null leaves the cross out, and by default it only folds the sentence. */
  readonly dismiss?: (() => void) | null;
}

/** A sentence from the panel around the conversation, about something that the reader did there. */
export interface ChatNotice {
  /** A new failure needs a new one. */
  readonly id: string;
  readonly text: string;
  readonly title?: string | undefined;
  readonly action?: EdgeItem["action"];
  readonly onDismiss: () => void;
}

export const noticeOf = ({ id, text, title, action, onDismiss }: ChatNotice): EdgeItem => ({ id: `outside:${id}`, text, title, isOwn: true, dismiss: onDismiss, ...(action ? { action } : {}) });

export interface EdgeState {
  readonly shown: string | null;
  /** The card that was there last. It gets its place back from a sentence that took it for a moment. */
  readonly card: string | null;
  /** The failures that already had their turn. */
  readonly known: readonly string[];
  readonly folded: readonly string[];
}

export const EMPTY_EDGE: EdgeState = { shown: null, card: null, known: [], folded: [] };

const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((id, i) => id === b[i]);

/** Keeps what is shown until it is over, unless something else that the reader just did fails. A free place goes to `wanted`, or else to the first item. */
export function nextEdge(state: EdgeState, items: readonly EdgeEntry[], wanted: string | null = null): EdgeState {
  const known = items.filter((item) => item.isOwn).map((item) => item.id);
  const folded = state.folded.filter((id) => items.some((item) => item.id === id));
  const open = items.filter((item) => !folded.includes(item.id));
  const at = (id: string | null) => open.find((item) => item.id === id);
  const next = open.find((item) => item.isOwn && !state.known.includes(item.id)) ?? at(state.shown) ?? open.find((item) => item.isOwn) ?? at(state.card) ?? at(wanted) ?? open[0];
  const shown = next?.id ?? null;
  const card = (next?.card ? next : at(state.card))?.id ?? null;
  return shown === state.shown && card === state.card && same(known, state.known) && same(folded, state.folded) ? state : { shown, card, known, folded };
}

export const showEdge = (state: EdgeState, id: string): EdgeState => (state.shown === id ? state : { ...state, shown: id });

export const foldEdge = (state: EdgeState, id: string): EdgeState => ({ ...state, shown: null, folded: [...state.folded, id] });

export interface EdgeFacts {
  readonly computer: string;
  readonly staging: Pick<StagedFiles, "files" | "notice" | "dismissNotice">;
  readonly pending: readonly PendingMessage[];
  /** Messages sent again from here, whose result is not known yet. */
  readonly retrying: ReadonlySet<string>;
  /** A stored message that never reached the agent. */
  readonly undelivered: { readonly key: string; readonly reason: string | null; readonly retry: () => void; readonly busy: boolean } | null;
  readonly stop: Pick<StopControl, "failed" | "onStop">;
  readonly tooLong: SendTo["tooLong"];
  /** What waits for the reader, and whether an answer to it from here did not arrive. */
  readonly cards: readonly { readonly card: EdgeCard; readonly isFailed: boolean }[];
  readonly outside: EdgeItem | null;
  readonly onSendAgain: (pending: PendingMessage) => void;
  readonly onChooseAgain: (pending: PendingMessage) => void;
  readonly onUploadAgain: () => void;
}

/** What went wrong with the files or the command that Send was pressed for, or why some files were not taken. */
function noticeItem({ staging, onUploadAgain }: EdgeFacts): EdgeItem | null {
  const { notice, files, dismissNotice: dismiss } = staging;
  if (notice === null) return null;
  const line = errorLine(notice.message);
  const base = { id: `notice:${line}`, title: errorTitle(notice.message), isOwn: true, dismiss };
  if (notice.kind === "skipped") return { ...base, text: line, isNews: true };
  if (files.length === 0) return { ...base, text: `Not sent. ${line}` };
  const failed = files.find(({ file }) => line.startsWith(`"${file.name}" `))?.file.name ?? (files.length === 1 ? files[0]!.file.name : "the files");
  return { ...base, title: base.title ?? line, text: `Couldn’t upload ${failed}`, action: { label: "Try again", run: onUploadAgain } };
}

function unsentItem(pending: PendingMessage, { computer, retrying, onSendAgain, onChooseAgain }: EdgeFacts): EdgeItem | null {
  const id = `unsent:${pending.clientId}`;
  const isRetrying = pending.phase === "sending" && retrying.has(pending.clientId);
  if (pending.phase !== "failed" && !isRetrying) return null;
  if (pending.failure === "attachments_missing") {
    const name = pending.attachments.length === 1 ? pending.attachments[0]!.name : "a file";
    return { id, text: `Not sent, ${name} was moved or deleted`, isOwn: true, action: { label: "Choose again", run: () => onChooseAgain(pending) } };
  }
  if (pending.failure === "rejected") return { id, text: pending.reason ? `Not sent. ${errorLine(pending.reason)}` : "Not sent", title: pending.reason && errorTitle(pending.reason), isOwn: true };
  return { id, text: `Not sent, ${computer} didn’t answer`, isOwn: true, action: { label: "Try again", run: () => onSendAgain(pending), busy: isRetrying } };
}

/** Its cross folds the questions, so that a long text can still go as a message. */
export const LONG_REPLY_ID = "long-reply";

const longItem = (tooLong: EdgeFacts["tooLong"]): EdgeItem | null =>
  tooLong === "message" ? { id: "long", text: "This message is too long", isOwn: true, dismiss: null }
  : tooLong === "reply" ? { id: LONG_REPLY_ID, text: "This reply is too long", isOwn: true }
  : null;

/** Everything that wants the top edge now, first the latest thing that the reader did. */
export function edgeItems(facts: EdgeFacts): (EdgeItem | EdgeCardItem)[] {
  const { pending, undelivered, stop, tooLong, cards, outside } = facts;
  const cardItems = (isOwn: boolean) => cards.filter(({ isFailed }) => isFailed === isOwn).map(({ card }): EdgeCardItem => ({ id: `card:${card.key}`, isOwn, card }));
  const items: (EdgeItem | EdgeCardItem | null)[] = [
    longItem(tooLong),
    noticeItem(facts),
    outside,
    ...cardItems(true),
    ...pending.toReversed().map((item) => unsentItem(item, facts)),
    undelivered && { id: `undelivered:${undelivered.key}`, text: "Not sent", title: undelivered.reason ?? undefined, isOwn: true, action: { label: "Try again", run: undelivered.retry, busy: undelivered.busy } },
    stop.failed ? { id: "stop", text: "Couldn’t stop it", isOwn: true, action: { label: "Try again", run: stop.onStop } } : null,
    ...cardItems(false),
  ];
  return items.filter((item) => item !== null);
}
