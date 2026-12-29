import { SETTLE_MS } from "./limits.ts";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDecisionItem, StateSnapshot, WaitingCardsPage } from "../shared/index.ts";
import { pointerClick } from "./test-pointer.ts";
import { App } from "./App.tsx";
import {
  changeOf,
  FakeApi,
  FakeWebSocket,
  installFakeWebSocket,
  makeConvSnapshot,
  makeMessage,
  makePm,
  makeProject,
  makeSession,
  makeSnapshot,
  makeUserMessage,
  messageChange,
} from "./test-utils.ts";

const OLD_ASK = 5;
const LOADED_ASK = 30;

function decision(id: number, over: Partial<RouterDecisionItem>): RouterDecisionItem {
  return {
    id, kind: "decision", status: "pending", pmId: 1, projectId: 1, conversationId: 1, question: "", context: "",
    options: ["Yes", "No"], askMessageId: null, resolution: null, createdAt: 1_000 + id, updatedAt: 1_000 + id, ...over,
  };
}

const oldItem = decision(1, { askMessageId: OLD_ASK, question: "Keep the old schedule?" });
const loadedItem = decision(2, { askMessageId: LOADED_ASK, question: "Ship it today?" });
const oldAsk = makeMessage({ id: OLD_ASK, conversationId: 1, text: "Keep the old schedule?", createdAt: 2_000, meta: { needsUser: true }, dedupeKey: `ask:1:${OLD_ASK}` });

function snapshot(archived = false): StateSnapshot {
  const snap = makeSnapshot({
    pms: [makePm({ id: 1, name: "小林", ...(archived ? { archivedAt: 1 } : {}) }), makePm({ id: 2, name: "阿青" })],
    projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 }), makeProject({ id: 2, pmId: 2, conversationId: 2 })],
    conversations: [
      makeConvSnapshot(
        [
          makeUserMessage({ id: 20, conversationId: 1, text: "Any news?", createdAt: 8_000 }),
          makeMessage({ id: LOADED_ASK, conversationId: 1, text: "Ship it today?", createdAt: 9_000, meta: { needsUser: true }, dedupeKey: `ask:1:${LOADED_ASK}` }),
        ],
        { hasMore: true, conversation: { id: 1, pmId: 1, title: "小林" } },
      ),
      makeConvSnapshot([makeUserMessage({ id: 40, conversationId: 2, text: "hi", createdAt: 1_000 })], { conversation: { id: 2, pmId: 2, title: "阿青" } }),
    ],
    sessions: [makeSession({ sessionId: 10, conversationId: 1, pmId: 1 }), makeSession({ sessionId: 20, conversationId: 2, pmId: 2 })],
  });
  snap.waitingCoverage = { version: 1, decisionsTruncated: true, sandboxTruncated: false, appTruncated: false, serverNow: Date.now() };
  snap.router = {
    ...snap.router,
    items: [
      decision(2, { askMessageId: LOADED_ASK, question: "Ship it today?" }),
      decision(3, { pmId: 2, projectId: 2, conversationId: 2, askMessageId: 41, question: "Another PM's question?" }),
    ],
  };
  return snap;
}

const listOf = (...items: RouterDecisionItem[]): WaitingCardsPage => ({
  cards: items.map(({ id, askMessageId, question, createdAt }) => ({ origin: "decision", itemId: id, askMessageId: askMessageId!, question, createdAt })),
  next: null, seq: 10, serverNow: Date.now(),
});

async function boot(snap: StateSnapshot) {
  window.history.replaceState(null, "", "/#/c/1");
  const api = new FakeApi(snap);
  api.waitingCards = pmId => ({ status: 200, body: pmId === 1 ? listOf(oldItem, loadedItem) : listOf() });
  api.older = () => ({
    status: 200,
    body: { messages: [oldAsk], hasMore: false },
  });
  api.install();
  installFakeWebSocket();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  return api;
}

const rowsOf = (panel: HTMLElement) =>
  within(within(panel).getByRole("region", { name: "Needs you" })).getAllByRole("button").map((b) => b.textContent);

beforeAll(async () => { await import("./next/index.tsx"); });
beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["performance"] });
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: 1280 });
  vi.spyOn(console, "error").mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  Reflect.deleteProperty(document.documentElement, "clientWidth");
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

describe("Needs you after a reload", () => {
  it("lists a still-pending PM question from outside the loaded chat once, finds it on click, and drops it once answered", async () => {
    const user = userEvent.setup();
    const api = await boot(snapshot());
    if (!screen.queryByRole("region", { name: "Work" })) await user.click(await screen.findByRole("button", { name: /^(Show|Hide) side panel$/ }));
    const panel = await screen.findByRole("region", { name: "Work" });
    await waitFor(() => expect(rowsOf(panel)).toEqual(["Keep the old schedule?", "Ship it today?"]));

    await user.click(within(panel).getByRole("button", { name: /^Needs you\s*Keep the old schedule\?$/ }));
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/conversations\/1\/messages$/).length).toBeGreaterThan(0));
    await within(screen.getByRole("log")).findByText("Keep the old schedule?");

    api.waitingCards = () => ({ status: 200, body: { ...listOf(loadedItem), seq: 51 } });
    act(() => {
      FakeWebSocket.last.push(messageChange(50, "message.updated", { ...oldAsk, meta: { needsUser: true, answered: true } }));
      FakeWebSocket.last.push(changeOf(51, "router.item.updated", { item: { ...oldItem, status: "resolved", updatedAt: 9_999 } }));
    });
    await waitFor(() => expect(rowsOf(screen.getByRole("region", { name: "Work" }))).toEqual(["Ship it today?"]));
  });

  it("drops a stored question answered elsewhere before its card was ever loaded", async () => {
    const user = userEvent.setup();
    const api = await boot(snapshot());
    if (!screen.queryByRole("region", { name: "Work" })) await user.click(await screen.findByRole("button", { name: /^(Show|Hide) side panel$/ }));
    const panel = await screen.findByRole("region", { name: "Work" });
    await waitFor(() => expect(rowsOf(panel)).toHaveLength(2));
    api.waitingCards = () => ({ status: 200, body: { ...listOf(loadedItem), seq: 50 } });
    act(() => FakeWebSocket.last.push(changeOf(50, "router.item.updated", { item: { ...oldItem, status: "resolved", updatedAt: 9_999 } })));
    await waitFor(() => expect(rowsOf(screen.getByRole("region", { name: "Work" }))).toEqual(["Ship it today?"]));
  });

  it("keeps the other question through a failed ledger read, and a stale answer to the retry does not bring the answered one back", async () => {
    const user = userEvent.setup();
    const api = await boot(snapshot());
    if (!screen.queryByRole("region", { name: "Work" })) await user.click(await screen.findByRole("button", { name: /^(Show|Hide) side panel$/ }));
    const panel = await screen.findByRole("region", { name: "Work" });
    await waitFor(() => expect(rowsOf(panel)).toHaveLength(2));
    api.waitingCards = () => ({ status: 503, body: { error: "Unavailable" } });
    act(() => FakeWebSocket.last.push(changeOf(50, "router.item.updated", { item: { ...oldItem, status: "resolved" } })));
    const retry = await within(panel).findByRole("button", { name: "Try again" });
    expect(rowsOf(panel)).toEqual(["Ship it today?"]);
    api.waitingCards = () => ({ status: 200, body: { ...listOf(oldItem, loadedItem), seq: 50 } });
    act(() => { vi.advanceTimersByTime(SETTLE_MS); });
    await pointerClick(retry);
    await waitFor(() => expect(within(panel).queryByRole("button", { name: "Try again" })).toBeNull());
    expect(rowsOf(panel)).toEqual(["Ship it today?"]);
  });

  it("shows no stored question for an archived PM", async () => {
    const api = await boot(snapshot(true));
    await waitFor(() => expect(within(screen.getByRole("log")).getByText("Ship it today?")).toBeInTheDocument());
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
    expect(api.callsTo("GET", /pms\/1\/pending-cards$/)).toHaveLength(0);
  });
});
