import { expect, it } from "vitest";
import type { Message } from "../../../shared/index.ts";
import type { DisplayRow } from "../../system-events.ts";
import { makeMessage, makeSystemMessage, makeUserMessage } from "../../test-utils.ts";
import { arrangeRows, partsUntil } from "./log-rows.ts";

const turn = (key: string, ...parts: Message[]): DisplayRow => ({ kind: "turn", key, turnId: 1, work: [], checklists: [], parts, startedAt: 0, endedAt: 0, durationMs: null });
const row = (message: Message): DisplayRow => ({ kind: "message", message });
const said = (id: number) => makeMessage({ id });
const news = (id: number) => makeSystemMessage({ id });
const own = (id: number) => makeUserMessage({ id });
const idsOf = (rows: readonly DisplayRow[]) => rows.map((r) => (r.kind === "turn" ? r.parts : r.kind === "message" ? [r.message] : r.messages).map(({ id }) => id));

it("leaves the rows alone while nothing runs and nothing plays", () => {
  const rows = [row(own(1)), turn("a", said(2)), row(news(3))];
  expect(arrangeRows(rows, null, null)).toEqual({ rows, liveKey: null, playingKey: null, news: 0 });
});

it("keeps what runs now under the news that came during the turn", () => {
  const { rows, liveKey, news: count } = arrangeRows([row(own(1)), turn("a", said(2)), row(news(3)), row(news(4)), row(own(5)), row(news(6))], "a", null);
  expect(idsOf(rows)).toEqual([[1], [2, 3, 4], [5], [6]]);
  expect([liveKey, count]).toEqual(["a", 2]);
});

it("holds what came after a reply that still plays, but never the reader’s own messages", () => {
  const rows = [row(own(1)), turn("a", said(2)), row(news(3)), turn("b", said(4))];
  expect(arrangeRows(rows, null, 2)).toMatchObject({ rows: rows.slice(0, 2), liveKey: "a", playingKey: "a" });
  const sent = [...rows, row(own(5)), turn("c", said(6))];
  expect(idsOf(arrangeRows(sent, null, 2).rows)).toEqual([[1], [2, 3], [4], [5]]);
});

it("holds the later parts of the turn that plays", () => {
  const parts = [said(2), said(3), news(4), own(5), said(6)];
  expect(partsUntil(parts, null)).toBe(parts);
  expect(partsUntil(parts, 3).map(({ id }) => id)).toEqual([2, 3, 5]);
});
