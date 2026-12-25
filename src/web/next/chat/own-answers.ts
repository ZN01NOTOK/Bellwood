import { askOf, CONFIRM_PASS_OPTION, CONFIRM_REJECT_OPTION, splitAgentText, systemEventOf } from "../../../shared/index.ts";
import type { AskMeta, Attachment, Message } from "../../../shared/index.ts";
import { isPmNoticeSubject } from "../../../shared/pm-notice.ts";

interface Words {
  readonly choice: string | null;
  readonly note: string;
}

/** What a message that woke the project says about an answer of the reader. */
interface Told {
  readonly isAbout: (ask: AskMeta, question: string) => boolean;
  /** Everything that the ledger could have meant with this text. A note may contain the same words as the lines around it. */
  readonly readings: readonly Words[];
  /** The text says which option it was, but not whether there was a note. */
  readonly lacksNote?: boolean;
}

/** What a step says for an answer in the reader's own words. */
const OWN_WORDS = "自定义答复";
const NO_REASON = "用户点击了「打回」";
const SENT_BACK = "】用户检查点打回（原 Worker 已收工）";
const DECIDED = "】用户已拍板（原 Worker 已收工，等你接手推进）";

const wordsOf = ({ chosenOption, answerNote }: AskMeta): Words => ({ choice: chosenOption ?? null, note: answerNote ?? "" });
const textOf = ({ choice, note }: Words): string => [choice, note].filter(Boolean).join("\n");
/** What the reader said, and the files that came with it. */
function answerOf({ choice, note }: Words): { readonly text: string; readonly attachments: Attachment[] } {
  const { text, attachments } = splitAgentText(note);
  return { text: textOf({ choice, note: text }), attachments };
}
export const answerIn = (ask: AskMeta) => answerOf(wordsOf(ask));
const isSame = (a: Words, b: Words): boolean => a.choice === b.choice && a.note === b.note;

/** Reads the option and the note, which are nothing else than this text. */
function detailsIn(text: string): Words[] {
  const match = /^(?:定案：([^\n]*))?(?:(?:^|\n)补充说明：([\s\S]+))?$/u.exec(text);
  return match === null || text === "" ? [] : [{ choice: match[1] ?? null, note: match[2] ?? "" }];
}

/** Every place where the mark stands. */
function placesOf(text: string, mark: string): number[] {
  const places: number[] = [];
  for (let at = text.indexOf(mark); at >= 0; at = text.indexOf(mark, at + 1)) places.push(at);
  return places;
}

/** The first line names titles, a question or a step, and none of these has a second line. */
function firstOf(text: string): readonly [first: string, rest: string] {
  const end = text.indexOf("\n");
  return end < 0 ? [text, ""] : [text.slice(0, end), text.slice(end + 1)];
}

/** The ledger names only the card here, which its question does not, so the questions are compared as the ledger wrote them. */
function toldByCard(text: string): Told | null {
  const [first, rest] = firstOf(text);
  const about = /^【Router 拍板】关于「(.*)」$/u.exec(first)?.[1];
  return about === undefined ? null : { isAbout: (ask, question) => !ask.gateRef && !ask.blockerRef && question === about, readings: detailsIn(rest) };
}

/** What the project was told in place of the Worker, which has ended. The last paragraph says what to do. */
function handedBack(first: string, rest: string): Words[] {
  const body = rest.slice(1, rest.lastIndexOf("\n\n"));
  if (first.endsWith(SENT_BACK)) return [{ choice: CONFIRM_REJECT_OPTION, note: body === NO_REASON ? "" : body }];
  if (!first.endsWith(DECIDED)) return [];
  // An older question may have several lines.
  return placesOf(body, "\n定案：").flatMap((at) => detailsIn(body.slice(at + 1)))
    .map(({ choice, note }) => ({ choice: choice === OWN_WORDS && note !== "" ? null : choice, note }));
}

/** The step says which question it was. */
function toldByStep(subject: unknown, text: string): Told | null {
  if (!isPmNoticeSubject(subject)) return null;
  const [first, rest] = firstOf(text);
  const told = (graphId: number, nodeKey: string, readings: readonly Words[], lacksNote = false): Told =>
    ({ isAbout: ({ gateRef }) => gateRef?.graphId === graphId && gateRef.nodeKey === nodeKey, readings, lacksNote });
  const passed = (): Words[] => (rest === "" ? [{ choice: null, note: "" }] : detailsIn(rest)).map(({ note }) => ({ choice: CONFIRM_PASS_OPTION, note }));
  if (subject.kind === "graph.decision_waiting_pm") return told(subject.graphId, subject.nodeKey, handedBack(first, rest));
  if (subject.kind === "graph.leaf_settled" && subject.by !== "skip") return told(subject.graphId, subject.nodeKey, subject.by === "checkpoint_pass" ? passed() : detailsIn(rest));
  if (subject.kind !== "graph.steps_waiting_pm" || subject.decision === undefined) return null;
  const { graphId, reason, decision: { nodeKey } } = subject;
  if (reason.startsWith("checkpoint-pass:")) return told(graphId, nodeKey, passed(), true);
  return told(graphId, nodeKey, placesOf(rest, "\n轮到了：").flatMap((at) => detailsIn(rest.slice(0, at))));
}

function toldBy(message: Message): Told | null {
  const event = systemEventOf(message);
  if (event?.event !== "pm.wakeup") return null;
  if (event.source === "router") return toldByCard(message.text);
  return event.source === "task_graph" ? toldByStep(event.subject, message.text) : null;
}

const fits = ({ readings, lacksNote }: Told, words: Words): boolean =>
  readings.some((one) => (lacksNote ? one.choice === words.choice : isSame(one, words)));

/** What the text says for certain. */
const aloneOf = ({ readings, lacksNote }: Told): Words | null => (readings.length === 1 && !lacksNote ? readings[0]! : null);

const said = new WeakMap<Message, Message>();
const bare = new WeakMap<Message, Message>();

/** The key stays, since it ends with the number of the request that brought the answer. */
function asOwn(message: Message, words: Words): Message {
  const known = said.get(message);
  const { text, attachments } = answerOf(words);
  if (known?.text === text) return known;
  const own: Message = { ...message, sender: "user", text, meta: attachments.length > 0 ? { attachments } : null, status: null, failureReason: null };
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

/** Turns the line that woke the project because of an answer into the reader's own message, and takes that answer from under its question. An answer without such a line stays there, and so does a line that leaves open what the reader said. */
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
    const asked = answered.findLastIndex(({ ask: one, question }) => told.isAbout(one, question) && fits(told, wordsOf(one)));
    const [from] = asked < 0 ? [] : answered.splice(asked, 1);
    const words = from ? wordsOf(from.ask) : aloneOf(told);
    if (words === null) continue;
    placed ??= [...messages];
    placed[at] = asOwn(message, words);
    if (from) placed[from.at] = withoutAnswer(messages[from.at]!);
  }
  return placed ?? messages;
}

/** Whether the project was woken by the answer sent with this number, also when its line stays as it is. */
export const showsAnswer = (messages: readonly Message[], clientId: string): boolean =>
  messages.some(({ sender, dedupeKey }) => sender !== "pm" && dedupeKey.endsWith(`:${clientId}`));
