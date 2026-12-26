import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import type { TurnSummary } from "../../../shared/turn.ts";
import { DeviceReadsProvider } from "../../data-view.ts";
import type { DeviceView } from "../../devices.ts";
import { formatTime } from "../../format.ts";
import type { ReadsStore } from "../../read-view.ts";
import { initialState, reducer } from "../../state.ts";
import { makeConvSnapshot, makePm, makeSession, makeSnapshot, makeWorkerLine } from "../../test-utils.ts";
import { ChatActsContext, createOpened, idlePlayer } from "./messages/chat-acts.ts";
import { WorkerRow } from "./messages/Notices.tsx";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const WORKER = 30;
const failed = makeWorkerLine({ id: 5, createdAt: NOW - 90 * MINUTE, line: { title: "Split quotas", workerConversationId: WORKER, event: "turn_failed", status: null } });

const running = (startedAt: number): TurnSummary => ({
  id: 7, sessionId: 9, conversationId: WORKER, cause: "input", status: "running", outcome: null, stopSource: null, failureReason: null, parentTurnId: null,
  startedAt, endedAt: null, durationMs: null, firstOutputId: null, lastOutputId: null, inputs: [], background: null,
});

const stateOf = (turns: TurnSummary[], activity: "working" | "idle") => reducer(initialState, { type: "loaded", snapshot: makeSnapshot({
  pms: [makePm({ id: 1 })],
  conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1 } }), { ...makeConvSnapshot([], { workerId: 3, conversation: { kind: "worker", id: WORKER, pmId: 1 } }), turns }],
  sessions: [makeSession({ sessionId: 9, conversationId: WORKER, pmId: 1, activity })],
}) });

function show(device: string, state: ReturnType<typeof stateOf> | null) {
  const viewsOf = (next: typeof state) => ({ devices: next ? [{ key: device, state: next } as DeviceView] : [] });
  const live = createStore(() => viewsOf(state));
  const reads: ReadsStore = { ...createStore(() => new Map()), live: { ...live, ensureConversation: vi.fn() } };
  render(
    <DeviceReadsProvider value={reads}>
      <ChatActsContext.Provider value={{ device, opened: createOpened(), player: idlePlayer }}>
        <WorkerRow line={failed.meta as unknown as Parameters<typeof WorkerRow>[0]["line"]} at={failed.createdAt} />
      </ChatActsContext.Provider>
    </DeviceReadsProvider>,
  );
  return (next: typeof state) => { act(() => live.setState(viewsOf(next))); };
}

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

it.each(["", "peer"])("follows what the Worker does now on computer '%s', and not what the message recorded", (device) => {
  const change = show(device, stateOf([running(NOW - 12 * MINUTE)], "working"));
  expect(screen.getByText("12m")).toBeInTheDocument();
  expect(screen.queryByRole("img", { name: "Error" })).toBeNull();
  act(() => void vi.advanceTimersByTime(MINUTE));
  expect(screen.getByText("13m")).toBeInTheDocument();
  change(stateOf([], "idle"));
  expect(screen.queryByText("13m")).toBeNull();
  expect(screen.getByText("Waiting")).toBeInTheDocument();
});

it("ends a failed Worker with the mark of an error and the time it failed, never with a word", () => {
  const change = show("", stateOf([{ ...running(NOW - 40 * MINUTE), status: "ended", outcome: "failed", endedAt: NOW - 30 * MINUTE, durationMs: 10 * MINUTE }], "idle"));
  const looksFailed = (at: number) => {
    expect(screen.getByRole("img", { name: "Error" })).toBeInTheDocument();
    expect(screen.getByText(formatTime(at))).toBeInTheDocument();
    expect(screen.queryByText(/failed/iu)).toBeNull();
  };
  looksFailed(NOW - 30 * MINUTE);
  // Nothing is known now, so the row shows what the message recorded.
  change(null);
  looksFailed(failed.createdAt);
});
