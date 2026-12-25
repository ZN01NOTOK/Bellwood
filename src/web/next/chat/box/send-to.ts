import { MAX_DECISION_NOTE_CHARS, MAX_MESSAGE_BYTES } from "../../../../shared/index.ts";
import { startsCommand } from "../../../composer-trigger.ts";
import type { WaitingCard } from "../../../data-view.ts";
import { byteLength } from "../../../format.ts";

/** The question that the message box belongs to now. */
export interface EdgeQuestion {
  readonly card: WaitingCard;
  /** `covered` while a sentence stands in its place for a moment, and `over` once someone answered it elsewhere. */
  readonly state: "shown" | "covered" | "over";
}

/** What the words in the box were begun as. A question that arrives later does not change it. */
export type BegunAs = "message" | "answer";

export interface Written {
  readonly text: string;
  /** Null for words that were not typed here, such as a message that came back. */
  readonly begunAs: BegunAs | null;
  readonly hasFiles: boolean;
  readonly hasPick: boolean;
}

/** Where Send leads now. What the box says and what it does both come from here. */
export interface SendTo {
  /** The question that the words answer, or null for a message. */
  readonly card: WaitingCard | null;
  /** Changes with the question that new words would answer. A press meant for another one does not count. */
  readonly aim: string;
  readonly label: "Send" | "Reply" | "Send back";
  /** Null for a message, which the box names itself. */
  readonly placeholder: string | null;
  readonly tooLong: "message" | "reply" | null;
}

export const beginsAs = (question: EdgeQuestion | null): BegunAs => (question?.state === "shown" ? "answer" : "message");

const isBlank = (text: string) => text.trim() === "";
const isLongMessage = (text: string) => text.length * 3 > MAX_MESSAGE_BYTES && byteLength(text) > MAX_MESSAGE_BYTES;
// The computer counts whole characters too.
const isLongReply = (text: string) => text.length > MAX_DECISION_NOTE_CHARS && [...text].length > MAX_DECISION_NOTE_CHARS;

/** Files, commands and the choice of a Worker model cannot go with an answer, so they are a message while the question waits. */
export function sendTo(question: EdgeQuestion | null, { text, begunAs, hasFiles, hasPick }: Written): SendTo {
  const aimed = question !== null && (isBlank(text) ? beginsAs(question) : begunAs) === "answer" ? question.card : null;
  const aim = aimed?.key ?? "";
  if (aimed === null || hasFiles || hasPick || startsCommand(text.trimStart())) {
    return { card: null, aim, label: "Send", placeholder: null, tooLong: isLongMessage(text) ? "message" : null };
  }
  const { decision } = aimed;
  const tooLong = isLongReply(text.trim()) ? "reply" : null;
  // Words alone send a checkpoint back.
  return decision?.source.kind === "gate" && decision.source.checkpoint
    ? { card: aimed, aim, label: "Send back", placeholder: "Say what to change to send it back", tooLong }
    : { card: aimed, aim, label: "Reply", placeholder: "Reply to this question", tooLong };
}
