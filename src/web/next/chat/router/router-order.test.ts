import { describe, expect, it } from "vitest";
import type { CardAnswerState } from "../../../card-answers.ts";
import type { WaitingCard } from "../../../waiting-cards.ts";
import { nextMoveAt, nextSlots, turnTo, type CardSlot, type Hold } from "./router-order.ts";

const card = (pmId: number, id: number, createdAt: number, over: Partial<WaitingCard> = {}): WaitingCard => ({
  key: `0.1//${pmId}/m:${id}`, kind: "question", device: "", pmId, conversationId: pmId, askMessageId: id, question: `Question ${id}`, createdAt, expiresAt: null,
  options: ["Yes", "No"], recommended: null, context: null, files: [], deliverables: [], decision: null, sandbox: null, app: null, ready: true, arrived: false, ...over,
});
const FREE: Hold = { isFree: true, isStill: false, at: null };
const mouseOn = (pmId: number | null): Hold => ({ isFree: false, isStill: true, at: pmId === null ? null : `/${pmId}` });
const TOUCH: Hold = { isFree: false, isStill: false, at: null };
const yes = { choice: "Yes", note: "" };
const state = (phase: CardAnswerState["phase"]): CardAnswerState => ({ phase, reply: yes, error: null, unsure: false });

const A = card(1, 11, 10);
const A2 = card(1, 12, 40);
const B = card(2, 21, 20);
const C = card(3, 31, 30);
const step = (slots: readonly CardSlot[], cards: readonly WaitingCard[], hold: Hold, now = 0, answers: Record<string, CardAnswerState> = {}) =>
  nextSlots(slots, { cards, hold, now, answerOf: (key) => answers[key] });
const names = (slots: readonly CardSlot[]) => slots.map(({ shown }) => shown.askMessageId);
const opened = step([], [C, B, A], FREE);

describe("the order of the waiting cards", () => {
  it("begins with the oldest, and puts a project that comes later at the bottom however old its question is", () => {
    expect(names(opened)).toEqual([11, 21, 31]);
    expect(names(step(opened, [card(4, 41, 1), C, B, A], FREE))).toEqual([11, 21, 31, 41]);
  });

  it("keeps one card for a project and only counts the next question", () => {
    const next = step(opened, [A2, C, B, A], mouseOn(2));
    expect(names(next)).toEqual([11, 21, 31]);
    expect(next[0]!.cards).toEqual([A, A2]);
  });

  it("is the same list when nothing changed", () => {
    expect(step(opened, [A, B, C], mouseOn(1), 5_000)).toBe(opened);
  });

  it("adds nothing while a mouse rests in the list, and does so once it left", () => {
    const four = [card(4, 41, 50), C, B, A];
    expect(step(opened, four, mouseOn(2))).toBe(opened);
    expect(names(step(opened, four, FREE))).toEqual([11, 21, 31, 41]);
    expect(names(step(opened, four, TOUCH))).toEqual([11, 21, 31, 41]);
  });

  it("collects an answered card only after two seconds, and only once nobody is in the list", () => {
    const ended = step(opened, [B, C], mouseOn(2), 1_000);
    expect(names(ended)).toEqual([11, 21, 31]);
    expect(ended[0]!.end).toEqual({ reply: null, at: 1_000 });
    expect(step(ended, [B, C], mouseOn(2), 60_000)).toBe(ended);
    expect(step(ended, [B, C], TOUCH, 60_000)).toBe(ended);
    expect(step(ended, [B, C], FREE, 2_900)).toBe(ended);
    expect(nextMoveAt(ended, FREE)).toBe(3_000);
    expect(nextMoveAt(ended, mouseOn(2))).toBeNull();
    expect(names(step(ended, [B, C], FREE, 3_000))).toEqual([21, 31]);
  });

  it("goes on in place after your own answer, but not under a mouse on another card", () => {
    const two = step(opened, [A, A2, B, C], mouseOn(1));
    const answered = { [A.key]: state("answered") };
    expect(names(step(two, [A2, B, C], mouseOn(1), 0, answered))).toEqual([12, 21, 31]);
    const kept = step(two, [A2, B, C], mouseOn(2), 0, answered);
    expect(names(kept)).toEqual([11, 21, 31]);
    expect(kept[0]!.end).toEqual({ reply: yes, at: 0 });
    expect(names(step(kept, [A2, B, C], FREE, 2_000, answered))).toEqual([12, 21, 31]);
  });

  it("does not go on by itself when someone else answered under your mouse", () => {
    const two = step(opened, [A, A2, B, C], mouseOn(1));
    const ended = step(two, [A2, B, C], mouseOn(1), 0);
    expect(names(ended)).toEqual([11, 21, 31]);
    expect(names(turnTo(ended, A2.key))).toEqual([12, 21, 31]);
    expect(turnTo(ended, A2.key)[0]!.cards).toEqual([A2]);
  });

  it("does not call a card over while its answer is still checked", () => {
    const checked = step(opened, [B, C], FREE, 9_000, { [A.key]: state("checking") });
    expect(checked[0]).toMatchObject({ shown: A, end: null });
    expect(step(checked, [B, C], mouseOn(null), 9_100)[0]!.end).toEqual({ reply: null, at: 9_100 });
  });

  it("knows its own answer to a step whose name can ask again", () => {
    const gate = card(1, 0, 10, { key: "0.1//1/gate:7:build", kind: "gate", askMessageId: null });
    const sent = step(step([], [gate], mouseOn(1)), [gate], mouseOn(1), 0, { [gate.key]: state("sending") });
    expect(step(sent, [], mouseOn(1), 5)[0]!.end).toEqual({ reply: yes, at: 5 });
  });
});
