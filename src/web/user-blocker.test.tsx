import { pointerClick } from "./test-pointer.ts";
import { SETTLE_MS } from "./limits.ts";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pendingDecisionsOf } from "../shared/decisions.ts";
import type { StateSnapshot, TaskGraph, TaskNode } from "../shared/index.ts";
import { App } from "./App.tsx";
import { FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makeMessage, makePm, makeProject, makeSession, makeSnapshot } from "./test-utils.ts";

const CARD_TEXT = "这台设备（东京）的 Antigravity 没登录：先在这台设备的终端里跑 `agy` 登录";
const RECHECK_PATH = /^\/api\/user-blockers\/5\/recheck$/;

function blockedNode(): TaskNode {
  return {
    key: "verify",
    title: "验收",
    status: "waiting",
    waitingFor: "user",
    skipped: false,
    sortOrder: 0,
    activeWorkerId: null,
    workerIds: [],
    artifact: null,
    gateQuestion: null,
    gateOptions: [],
    gateSummaryMd: null,
    gateRecommended: null,
    gateAskMessageId: null,
    userBlocker: { id: 5, kind: "vendor_signed_out", vendor: "agy", device: "东京", recheckedAs: null },
    decision: null,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

function graph(): TaskGraph {
  return {
    id: 21,
    projectId: 1,
    pmId: 1,
    conversationId: 1,
    title: "卡片修复",
    status: "active",
    originMsgId: null,
    nodes: [blockedNode()],
    edges: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    completedAt: null,
    readySince: null,
  };
}

function snapshot(): StateSnapshot {
  return makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" })],
    projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 })],
    conversations: [
      makeConvSnapshot(
        [makeMessage({ id: 120, text: CARD_TEXT, meta: { needsUser: true, blockerRef: { blockerId: 5 } }, dedupeKey: "ask:1:120" })],
        { conversation: { id: 1, pmId: 1, title: "小林" } },
      ),
    ],
    sessions: [makeSession({ sessionId: 10, conversationId: 1, pmId: 1 })],
    activeTaskGraphs: [graph()],
  });
}

async function boot(snap: StateSnapshot) {
  window.history.replaceState(null, "", "/#/c/1");
  const api = new FakeApi(snap);
  api.install();
  installFakeWebSocket();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  return api;
}

beforeAll(async () => { await import("./next/index.tsx"); });
beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["performance"] });
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: 1280 });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  Reflect.deleteProperty(document.documentElement, "clientWidth");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("要用户动手的提醒卡", () => {
  it("focuses the step from Work without treating it as a decision or rechecking it", async () => {
    const api = await boot(snapshot());
    const work = await screen.findByRole("region", { name: "Work" });
    const needs = await within(work).findByRole("region", { name: "Needs you" });
    expect(within(work).queryByRole("group", { name: "Permission" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Question" })).toBeNull();
    const step = within(needs).getByRole("button", { name: /Antigravity/ });
    expect(within(step).getByRole("img", { name: "Needs you" })).toBeInTheDocument();
    await userEvent.click(step);
    await waitFor(() => expect(screen.getByRole("group", { name: "Permission" })).toHaveFocus());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.callsTo("POST", RECHECK_PATH)).toHaveLength(0);
  });

  it("shows the instruction in chat and checks once only when Done is pressed", async () => {
    const api = await boot(snapshot());
    const log = await screen.findByRole("log");
    expect(log).toHaveTextContent("这台设备（东京）的 Antigravity 没登录");
    const card = await screen.findByRole("group", { name: "Permission" });
    expect(card).toHaveTextContent("Tell me when you’re done");
    expect(card.querySelector('[data-mark="working"]')).toBeNull();
    act(() => { vi.advanceTimersByTime(SETTLE_MS); });
    await pointerClick(within(card).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(api.callsTo("POST", RECHECK_PATH)).toHaveLength(1));
  });

  it("不算总助的待决拍板", () => {
    const decisions = pendingDecisionsOf(snapshot());
    expect(decisions.filter((d) => d.source.kind === "gate")).toHaveLength(0);
  });
});
