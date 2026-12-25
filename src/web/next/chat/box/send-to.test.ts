import { beforeEach, describe, expect, it } from "vitest";
import { MAX_DECISION_NOTE_CHARS, MAX_MESSAGE_BYTES } from "../../../../shared/index.ts";
import type { WaitingCard } from "../../../data-view.ts";
import { FOLDED_PROJECTS_MAX } from "../../../limits.ts";
import { foldQuestions, isFolded, keptCards, openCard } from "../../../kept-cards.ts";
import { aboutNow, sendTo } from "./send-to.ts";
import type { EdgeQuestion, Written } from "./send-to.ts";

const card = (key: string, over: Partial<WaitingCard> = {}) => ({ key, askMessageId: 5, createdAt: 5, decision: { source: { kind: "router_item", itemId: 1 } }, ...over }) as WaitingCard;
const plain = card("q");
const checkpoint = card("gate", { decision: { source: { kind: "gate", checkpoint: true } } as WaitingCard["decision"] });
const step = card("step", { decision: { source: { kind: "gate", checkpoint: false } } as WaitingCard["decision"] });
const shown = (own = plain, state: EdgeQuestion["state"] = "shown"): EdgeQuestion => ({ card: own, state });
const words = (over: Partial<Written> = {}): Written => ({ text: "Ten minutes", note: (over.text ?? "Ten minutes").trim(), about: "q", hasFiles: false, hasPick: false, ...over });

describe("where Send leads", () => {
  it.each<[string, EdgeQuestion | null, Partial<Written>, string]>([
    ["no question", null, {}, "Send"],
    ["an empty box under a question", shown(), { text: " ", about: null }, "Reply"],
    ["words that are about it", shown(), {}, "Reply"],
    ["words that are about another one", shown(card("q2")), {}, "Send"],
    ["words about another one that is a checkpoint", shown(checkpoint), {}, "Send"],
    ["a step that is no checkpoint", shown(step), { about: "step" }, "Reply"],
    ["a checkpoint", shown(checkpoint), { about: "gate" }, "Send back"],
    ["words that are a message", shown(), { about: null }, "Send"],
    ["a file", shown(), { hasFiles: true }, "Reply"],
    ["a file alone", shown(), { text: "", hasFiles: true }, "Reply"],
    ["a file alone for a checkpoint", shown(checkpoint), { text: "", about: "gate", hasFiles: true }, "Send back"],
    ["a file alone that is a message", shown(), { text: "", about: null, hasFiles: true }, "Send"],
    ["a file alone about another one", shown(card("q2")), { text: "", hasFiles: true }, "Send"],
    ["a file with a command", shown(), { text: "/compact now", hasFiles: true }, "Send"],
    ["a Worker model", shown(), { hasPick: true }, "Send"],
    ["a command", shown(), { text: " /compact now" }, "Send"],
    ["a path", shown(), { text: "/srv/app is fine" }, "Reply"],
    ["an answer whose question is covered for a moment", shown(plain, "covered"), {}, "Reply"],
    ["an empty box whose question is covered", shown(plain, "covered"), { text: "", about: null }, "Send"],
    ["an answer to a question that is over", shown(plain, "over"), {}, "Reply"],
    ["an empty box under one that is over", shown(plain, "over"), { text: "", about: null }, "Send"],
  ])("%s", (_, question, written, label) => {
    const to = sendTo(question, words(written));
    expect(to.label).toBe(label);
    expect([to.card === null, to.placeholder === null]).toEqual([label === "Send", label === "Send"]);
  });

  it("begins an answer only under a question that shows", () => {
    expect([null, shown(), shown(plain, "covered"), shown(plain, "over")].map(aboutNow)).toEqual([null, "q", null, null]);
  });

  it("says that a checkpoint is sent back", () => {
    expect(sendTo(shown(checkpoint), words({ text: "" })).placeholder).toBe("Say what to change to send it back");
  });

  it("counts whole characters for a reply and bytes for a message", () => {
    const full = "😀".repeat(MAX_DECISION_NOTE_CHARS);
    expect([full, `  ${full}\n`, `${full}x`].map((text) => sendTo(shown(), words({ text })).tooLong)).toEqual([null, null, "reply"]);
    expect(sendTo(shown(), words({ note: `${full}x`, hasFiles: true })).tooLong).toBe("reply");
    expect(sendTo(shown(), words({ note: `${full}x`, hasFiles: true, about: null })).tooLong).toBeNull();
    expect(sendTo(null, words({ text: "x".repeat(MAX_MESSAGE_BYTES + 1) })).tooLong).toBe("message");
  });

  it("keeps its aim while files come and go, so that only another question holds a press up", () => {
    expect(sendTo(shown(), words({ hasFiles: true })).aim).toBe(sendTo(shown(), words()).aim);
    expect(sendTo(shown(), words({ about: null })).aim).toBe(sendTo(null, words()).aim);
  });
});

describe("questions that were closed", () => {
  const PROJECT = "0.1/tokyo/1";
  const key = (id: number, project = PROJECT) => `${project}/m:${id}`;
  const asked = (id: number, project = PROJECT) => card(key(id, project), { askMessageId: id, createdAt: id });
  const closed = (own: WaitingCard) => isFolded(keptCards.getState().folded, own);
  beforeEach(() => keptCards.setState({ folded: {}, opened: null }));

  it("are all that were asked until then, also one that is read later", () => {
    foldQuestions([asked(5)], { id: 8, createdAt: 8 });
    expect([4, 5, 8, 9].map((id) => closed(asked(id)))).toEqual([true, true, true, false]);
    expect([8, 9].map((at) => closed(card(`${PROJECT}/i:1`, { askMessageId: null, createdAt: at })))).toEqual([true, false]);
    expect(closed(asked(5, "0.1/tokyo/2"))).toBe(false);
    foldQuestions([asked(6)], undefined);
    expect(closed(asked(8))).toBe(true);
  });

  it("come back one at a time", () => {
    foldQuestions([asked(5), asked(6)], undefined);
    openCard(key(5));
    expect([5, 6].map((id) => closed(asked(id)))).toEqual([false, true]);
    openCard(key(6));
    expect([5, 6].map((id) => closed(asked(id)))).toEqual([true, false]);
    foldQuestions([asked(6)], undefined);
    expect([5, 6].map((id) => closed(asked(id)))).toEqual([true, true]);
  });

  it("are kept for so many projects", () => {
    for (let id = 0; id <= FOLDED_PROJECTS_MAX; id++) foldQuestions([asked(5, `0.1/tokyo/${id}`)], undefined);
    expect(Object.keys(keptCards.getState().folded)).toHaveLength(FOLDED_PROJECTS_MAX);
    expect(closed(asked(5, "0.1/tokyo/0"))).toBe(false);
  });
});
