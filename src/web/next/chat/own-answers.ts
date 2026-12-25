import { askOf, CONFIRM_PASS_OPTION, CONFIRM_REJECT_OPTION, systemEventOf } from "../../../shared/index.ts";
import type { AskMeta, Message } from "../../../shared/index.ts";
import { isPmNoticeSubject } from "../../../shared/pm-notice.ts";

interface Words {
  readonly choice: string | null;
  readonly note: string;
}

/** What a message that woke the project says about an answer of the reader. */
interface Told extends Words {
  readonly isAbout: (ask: AskMeta, question: string) => boolean;
}

/** What a step says for an answer in the reader's own words. */
const OWN_WORDS = "自定义答复";
const NO_REASON = "用户点击了「打回」";

const partOf = (text: string, pattern: RegExp): string | null => pattern.exec(text)?.[1] ?? null;
const wordsOf = ({ chosenOption, answerNote }: AskMeta): Words => ({ choice: chosenOption ?? null, note: answerNote ?? "" });
const textOf = ({ choice, note }: Words): string => [choice, note].filter(Boolean).join("\n");

/** The ledger names only the card here, which its question does not, so question and answer are compared as the ledger wrote them. */
function toldByCard(text: string): Told | null {
  const match = /^【Router 拍板】关于「([\s\S]*?)」(?:\n定案：([^\n]*))?(?:\n补充说明：([\s\S]*))?$/u.exec(text);
  if (match === null) return null;
  const [, about, choice = null, note = ""] = match;
  return {
    choice, note,
    isAbout: (ask, question) => !ask.gateRef && !ask.blockerRef && question === about && (ask.chosenOption ?? null) === choice && (ask.answerNote ?? "") === note,
  };
}

/** The step says which question it was. The words are read from the text only while that question is not loaded. */
function toldByStep(subject: unknown, text: string): Told | null {
  if (!isPmNoticeSubject(subject)) return null;
  const at = (graphId: number, nodeKey: string): Told["isAbout"] => ({ gateRef }) => gateRef?.graphId === graphId && gateRef.nodeKey === nodeKey;
  const choice = partOf(text, /\n定案：([^\n]*)/u);
  const note = partOf(text, /\n补充说明：([\s\S]*?)(?=\n轮到了：|\n\n换人：|$)/u) ?? "";
  if (subject.kind === "graph.decision_waiting_pm") {
    const isAbout = at(subject.graphId, subject.nodeKey);
    if (choice !== null) return { choice: choice === OWN_WORDS ? null : choice, note, isAbout };
    const reason = partOf(text, /】[^\n]*\n\n([\s\S]*?)\n\n换人：/u);
    return { choice: CONFIRM_REJECT_OPTION, note: reason === null || reason === NO_REASON ? "" : reason, isAbout };
  }
  if (subject.kind === "graph.leaf_settled" && subject.by !== "skip") {
    return { choice: subject.by === "checkpoint_pass" ? CONFIRM_PASS_OPTION : choice, note, isAbout: at(subject.graphId, subject.nodeKey) };
  }
  if (subject.kind === "graph.steps_waiting_pm" && subject.decision !== undefined) {
    return { choice: subject.reason.startsWith("checkpoint-pass:") ? CONFIRM_PASS_OPTION : choice, note, isAbout: at(subject.graphId, subject.decision.nodeKey) };
  }
  return null;
}

function toldBy(message: Message): Told | null {
  const event = systemEventOf(message);
  if (event?.event !== "pm.wakeup") return null;
  if (event.source === "router") return toldByCard(message.text);
  return event.source === "task_graph" ? toldByStep(event.subject, message.text) : null;
}

const said = new WeakMap<Message, Message>();
const bare = new WeakMap<Message, Message>();

/** The key stays, since it ends with the number of the request that brought the answer. */
function asOwn(message: Message, text: string): Message {
  const known = said.get(message);
  if (known?.text === text) return known;
  const own: Message = { ...message, sender: "user", text, meta: null, status: null, failureReason: null };
  said.set(message, own);
  return own;
}

function withoutAnswer(message: Message): Message {
  const known = bare.get(message);
  if (known) return known;
  const { chosenOption: _choice, answerNote: _note, ...meta } = message.meta!;
  const question = { ...message, meta };
  bare.set(message, question);
  return question;
}

const firstLine = (text: string): string => text.trim().split(/[\r\n]/u, 1)[0]!.trimEnd();

/** Turns the line that woke the project because of an answer into the reader's own message, and takes that answer from under its question. An answer without such a line stays there. */
export function placeAnswers(messages: Message[]): Message[] {
  const answered: { readonly at: number; readonly ask: AskMeta; readonly question: string }[] = [];
  let placed: Message[] | null = null;
  for (const [at, message] of messages.entries()) {
    const ask = askOf(message);
    if (ask) {
      if (ask.answered && !ask.closed && textOf(wordsOf(ask)) !== "") answered.push({ at, ask, question: firstLine(message.text) });
      continue;
    }
    const told = toldBy(message);
    if (told === null) continue;
    const asked = answered.findLastIndex(({ ask: one, question }) => told.isAbout(one, question));
    const [from] = asked < 0 ? [] : answered.splice(asked, 1);
    const text = textOf(from ? wordsOf(from.ask) : told);
    if (text === "") continue;
    placed ??= [...messages];
    placed[at] = asOwn(message, text);
    if (from) placed[from.at] = withoutAnswer(messages[from.at]!);
  }
  return placed ?? messages;
}

/** Whether the answer sent with this number shows among the messages. */
export const showsAnswer = (messages: readonly Message[], clientId: string): boolean =>
  messages.some(({ sender, dedupeKey }) => sender === "user" && dedupeKey.endsWith(`:${clientId}`));
