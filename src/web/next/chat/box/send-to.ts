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

export interface Written {
  readonly text: string;
  /** The same as an answer, which names the files that are on the computer by now. */
  readonly note: string;
  /** The question that the reader wrote this for, or null for a message. They never answer another one. */
  readonly about: WaitingCard["key"] | null;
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

/** What new words would be about. */
export const aboutNow = (question: EdgeQuestion | null): Written["about"] => (question?.state === "shown" ? question.card.key : null);

export const isBlank = (text: string): boolean => text.trim() === "";
const isLongMessage = (text: string) => text.length * 3 > MAX_MESSAGE_BYTES && byteLength(text) > MAX_MESSAGE_BYTES;
// The computer counts whole characters too.
export const isLongReply = (text: string) => text.length > MAX_DECISION_NOTE_CHARS && [...text].length > MAX_DECISION_NOTE_CHARS;

/** Commands and the choice of a Worker model cannot go with an answer, so they are a message while the question waits. */
export function sendTo(question: EdgeQuestion | null, { text, note, about, hasFiles, hasPick }: Written): SendTo {
  const aimed = question !== null && question.card.key === (isBlank(text) && !hasFiles ? aboutNow(question) : about) ? question.card : null;
  const aim = aimed?.key ?? "";
  if (aimed === null || hasPick || startsCommand(text.trimStart())) {
    return { card: null, aim, label: "Send", placeholder: null, tooLong: isLongMessage(text) ? "message" : null };
  }
  const { decision } = aimed;
  const tooLong = isLongReply(note) ? "reply" : null;
  // Words or files alone send a checkpoint back.
  return decision?.source.kind === "gate" && decision.source.checkpoint
    ? { card: aimed, aim, label: "Send back", placeholder: "Say what to change to send it back", tooLong }
    : { card: aimed, aim, label: "Reply", placeholder: "Reply to this question", tooLong };
}
