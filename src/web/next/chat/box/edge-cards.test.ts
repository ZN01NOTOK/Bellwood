import { describe, expect, it } from "vitest";
import { ApiError } from "../../../client.ts";
import type { StepForYou, WaitingCard } from "../../../data-view.ts";
import { textOf } from "../../../plainText.ts";
import { makeMessage } from "../../../test-utils.ts";
import { answerProblem, answersOf, cardsOfWorker, edgeCardsOf, questionLineOf, wasAnswered } from "./edge-cards.ts";

const card = (key: string, kind: WaitingCard["kind"], over: Partial<WaitingCard> = {}) => ({ key, kind, sandbox: null, app: null, ...over }) as WaitingCard;

it("puts permissions before steps and steps before questions, each in the order it was asked", () => {
  const cards = [card("q1", "question"), card("app", "app"), card("gate", "gate"), card("sandbox", "sandbox")];
  expect(edgeCardsOf(cards, [{ key: "step" } as StepForYou]).map(({ key }) => key)).toEqual(["app", "sandbox", "step", "q1", "gate"]);
});

it("gives a Worker only what it asked for, and nothing while nobody says who asked", () => {
  const cards = [
    card("own", "sandbox", { sandbox: { approvalId: 1, text: "", workerId: 7 } }), card("other", "app", { app: { workerId: 8 } as WaitingCard["app"] }),
    card("unnamed", "sandbox", { sandbox: { approvalId: 2, text: "" } }), card("question", "question"),
  ];
  expect(cardsOfWorker(cards, 7).map(({ key }) => key)).toEqual(["own"]);
  expect(cardsOfWorker(cards, undefined)).toEqual([]);
});

describe("the one sentence", () => {
  it.each<[string, string, string | null, string]>([
    ["a question alone", "How long is it cached?", null, "How long is it cached?"],
    ["a question with what follows it", "要不要缓存？我建议缓存十分钟。", null, "要不要缓存？"],
    ["the last line that asks", "The report is done", "- Is this **old**?\n\nShould `main` keep it?\nI would.", "Should main keep it?"],
    ["one that ends in a quote", "Plan", "他问“现在发吗？”", "他问“现在发吗？”"],
    ["the first line when nothing asks", "## Plan ready\nLook at it", "All of it", "Plan ready"],
    ["a picture alone", "![](a.png)", null, "![](a.png)"],
  ])("%s", (_, question, context, line) => expect(textOf(questionLineOf(question, context))).toBe(line));
});

it("shows options without their mark, unless two would read the same", () => {
  expect(answersOf(["(Recommended) Yes", "No"])).toEqual(["Yes", "No"]);
  expect(answersOf(["(Recommended) Yes", "Yes"])).toEqual(["(Recommended) Yes", "Yes"]);
});

it("says why an answer did not arrive, and offers it again only where that can help", () => {
  const error = (status: number, raw = "") => new ApiError(status, { text: raw, raw, code: null });
  const silent = { text: "Not sent, Tokyo didn’t answer", canRetry: true };
  expect(answerProblem(error(0), "Tokyo", false)).toEqual(silent);
  expect(answerProblem(error(500), "Tokyo", false)).toEqual(silent);
  expect(answerProblem(error(409, "Taken"), "Tokyo", true)).toEqual(silent);
  expect(answerProblem(error(409, "Taken"), "Tokyo", false)).toEqual({ text: "Not sent. Taken", canRetry: true });
  expect(answerProblem(error(400, "No such option"), "Tokyo", false)).toEqual({ text: "Not sent. No such option", canRetry: false });
  expect(answerProblem(error(403, "No"), "Tokyo", false)).toEqual({ text: "Not sent. No", canRetry: true });
  expect(answerProblem(new Error("Choose the same one"), "Tokyo", true)).toEqual({ text: "Choose the same one", canRetry: true });
});

it("tells an answer from a question that was closed or a permission that ran out", () => {
  const message = (meta: object) => makeMessage({ id: 1, meta: { needsUser: true, ...meta } });
  expect([undefined, message({}), message({ answered: true, closed: true }), message({ answered: true, chosenOption: "Expired" }), message({ answered: true, chosenOption: "Yes" })].map(wasAnswered)).toEqual([false, false, false, false, true]);
});
