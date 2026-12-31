import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { TaskGraph, TaskNode } from "../../../../shared/index.ts";
import { WORK_CAPABILITIES } from "../../../../shared/task-groups.ts";
import { App } from "../../../App.tsx";
import { startShell } from "../../../desktop-start.ts";
import { resetQueryClient } from "../../../query-client.ts";
import {
  changeOf, FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makeMessage, makePm, makeProject, makeSnapshot, makeWorkerConversation,
} from "../../../test-utils.ts";
import { pointerClick } from "../../../test-pointer.ts";
import { WorkWindowServer } from "../../../test-work-window.ts";

const ASK = 99;

const node = (key: string, title: string, over: Partial<TaskNode> = {}): TaskNode => ({
  key, title, status: "pending", waitingFor: null, skipped: false, sortOrder: 0, activeWorkerId: null, workerIds: [], artifact: null,
  gateQuestion: null, gateOptions: [], gateSummaryMd: null, gateRecommended: null, gateAskMessageId: null, decision: null, createdAt: 1, updatedAt: 1, ...over,
});

const graphOf = (over: Partial<TaskGraph> = {}): TaskGraph => ({
  id: 7, projectId: 1, pmId: 1, conversationId: 1, title: "Release", status: "active", originMsgId: null, createdAt: 1, updatedAt: 1, completedAt: null, readySince: null,
  nodes: [
    node("scope", "Scope", { status: "done" }),
    node("shots", "Screenshots", { status: "done", skipped: true, sortOrder: 1 }),
    node("build", "Build", { status: "running", sortOrder: 2, activeWorkerId: 4, workerIds: [3, 4] }),
    node("check", "Check", { status: "waiting", waitingFor: "pm", waitReason: "review_failed", sortOrder: 3, workerIds: [5] }),
    node("held", "Held", { status: "waiting", waitingFor: "pm", sortOrder: 4, activeWorkerId: 6, workerIds: [6] }),
    node("notes", "Notes", { status: "waiting", waitingFor: "user", sortOrder: 5, gateQuestion: "Publish the notes?", gateOptions: ["Yes", "No"], gateAskMessageId: ASK }),
    node("stage", "Stage", { slot: "staging", slotQueue: { position: 2, holder: { graphId: 8, nodeKey: "soak", workerId: null } }, sortOrder: 6 }),
    node("publish", "Publish", { sortOrder: 7 }),
  ],
  edges: [{ fromKey: "scope", toKey: "build" }, { fromKey: "build", toKey: "publish" }, { fromKey: "check", toKey: "publish" }],
  ...over,
});

beforeAll(async () => { await import("../../index.tsx"); });
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, get: () => 1280 });
});
afterEach(() => {
  cleanup();
  resetQueryClient();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.startShell;
  Reflect.deleteProperty(document.documentElement, "clientWidth");
});

const page = (name: string) => screen.findByRole("region", { name });
const row = (title: string) => screen.getAllByRole("listitem").find((item) => item.textContent.includes(title))!;

async function open(graph = graphOf(), windows = true) {
  history.replaceState(null, "", "/#/c/1");
  const worker = (id: number, title: string, workerEnded: boolean) =>
    makeConvSnapshot([], { workerId: id, workerEnded, conversation: makeWorkerConversation({ id: id * 10, pmId: 1, projectId: 1, title }) });
  const api = new FakeApi(makeSnapshot({
    pms: [makePm({ id: 1, name: "Billing" })],
    projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 })],
    workCapabilities: { ...WORK_CAPABILITIES, windows },
    conversations: [
      makeConvSnapshot([makeMessage({ id: ASK, text: "Publish the notes?", meta: { needsUser: true, gateRef: { graphId: 7, nodeKey: "notes" } } })], { conversation: { id: 1, pmId: 1, title: "Billing" } }),
      worker(3, "First build", true), worker(4, "Second build", false), worker(5, "Upgrade check", true), worker(6, "Held work", false),
    ],
    activeTaskGraphs: [graph],
  }));
  api.install();
  const { fetch } = globalThis;
  const server = new WorkWindowServer();
  const skips: string[] = [];
  const answers: number[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(input instanceof Request ? input.url : String(input), location.origin);
    if (pathname.endsWith("/skip")) {
      skips.push(pathname);
      const status = answers.shift() ?? 200;
      return Response.json(status === 200 ? { graph, messageId: null } : { error: "Busy" }, { status });
    }
    if (pathname.endsWith("/task-groups")) return Response.json(await server.answer({ ...Object.fromEntries(searchParams), limit: 20 } as Parameters<typeof server.answer>[0]));
    return fetch(input, init);
  });
  installFakeWebSocket();
  startShell();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).not.toHaveLength(0));
  const ws = FakeWebSocket.last;
  act(() => ws.open());
  const user = userEvent.setup();
  await user.click(within(await page("Work")).getByRole("button", { name: /Release\d/ }));
  await page("Release");
  let seq = 10;
  const update = (next: TaskGraph) => act(() => ws.push(changeOf(++seq, "task_graph.updated", { graph: next })));
  const details = async (title: string) => {
    await user.click(within(row(title)).getByRole("button", { name: `More actions for ${title}` }));
    await user.click(await screen.findByRole("menuitem", { name: "Details" }));
    return page(title);
  };
  return { user, ws, skips, answers, update, details };
}

const updated = (key: string, over: Partial<TaskNode>) => graphOf({ nodes: graphOf().nodes.map((item) => (item.key === key ? { ...item, ...over } : item)) });

it.each([true, false])("shows how far a running graph has come and the state of every step (task windows %s)", async (windows) => {
  await open(graphOf(), windows);
  const steps = within(await page("Release")).getByRole("region", { name: "Steps" });
  expect(within(steps).getByText("2/8")).toBeInTheDocument();
  expect(within(steps).getAllByRole("listitem").map((item) => [item.textContent, item.querySelector("[data-mark]")?.getAttribute("data-mark") ?? null])).toEqual([
    ["Scope", "done"], ["ScreenshotsSkipped", "skipped"], ["#4 Build", "working"], ["#5 CheckReview failed", "error"],
    ["#6 HeldWaiting for PM", "waiting"], ["Notes", "needsYou"], ["StageQueued", "notDone"], ["PublishNot started", "notDone"],
  ]);
});

it("opens the current and the earlier Worker of a step, and the steps around it", async () => {
  const { user, details } = await open();
  await user.click(screen.getByRole("button", { name: /#4 Build/ }));
  expect(location.hash).toBe("#/w/40");
  await user.click(screen.getByRole("tab", { name: "Work" }));
  await waitFor(() => expect(screen.getByRole("button", { name: /#4 Build/ })).toHaveFocus());
  const step = within(await details("Build"));
  expect(step.getByRole("region", { name: "Depends on" })).toHaveTextContent("Scope");
  expect(step.getByRole("region", { name: "Needed by" })).toHaveTextContent("PublishNot started");
  await user.click(step.getByRole("button", { name: /#3 First build/ }));
  expect(location.hash).toBe("#/w/30");
  await user.click(screen.getByRole("tab", { name: "Work" }));
  await user.click(within(await page("Build")).getByRole("button", { name: /Publish/ }));
  expect(within(await page("Publish")).getByRole("region", { name: "Depends on" })).toHaveTextContent("BuildCheckReview failed");
});

it("explains what a queued step waits for", async () => {
  const { user } = await open();
  await user.click(screen.getByRole("button", { name: /Stage/ }));
  expect(within(await page("Stage")).getByRole("region", { name: "Queue" })).toHaveTextContent("Queued for staging, behind #8 soak and 1 more");
});

it("opens the question of a step that waits for the user", async () => {
  const { user } = await open();
  await user.click(screen.getByRole("button", { name: /Needs you.*Notes/ }));
  await waitFor(() => expect(screen.getByRole("group", { name: "Question" })).toHaveFocus());
  expect(location.hash).toBe("#/c/1");
});

it("names the trigger a graph was left to, and how long a finished one waits for delivery", async () => {
  const { update } = await open(graphOf({ deliveryTrigger: { triggerId: 3, name: "Nightly" } }));
  expect(within(await page("Release")).getByRole("region", { name: "Waiting" })).toHaveTextContent("Waiting for trigger #3: Nightly");
  update(graphOf({ nodes: [node("scope", "Scope", { status: "done" })], edges: [], readySince: Date.now() - 5.5 * 60_000 }));
  expect(within(await page("Release")).getByRole("region", { name: "Delivery" })).toHaveTextContent("Waiting for the PM5m");
});

it("skips only a step that waits for the PM without a Worker, after it was confirmed, and tries again", async () => {
  const { user, skips, answers, update } = await open();
  for (const title of ["Scope", "Stage", "Publish"]) expect(within(row(title)).getAllByRole("button")).toHaveLength(1);
  for (const title of ["Build", "Held", "Notes"]) {
    await user.click(within(row(title)).getByRole("button", { name: `More actions for ${title}` }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Details"]);
    await user.keyboard("{Escape}");
  }
  const ask = async () => {
    await user.click(within(row("Check")).getByRole("button", { name: "More actions for Check" }));
    await user.click(await screen.findByRole("menuitem", { name: "Skip step…" }));
    return screen.findByRole("alertdialog", { name: "Skip step" });
  };
  await pointerClick(within(await ask()).getByRole("button", { name: "Keep it" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(skips).toEqual([]);
  answers.push(503);
  const question = await ask();
  await pointerClick(within(question).getByRole("button", { name: "Skip step" }));
  expect(await within(question).findByRole("alert")).toHaveTextContent("Could not skip step");
  await pointerClick(within(question).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(question).not.toBeInTheDocument());
  expect(skips).toEqual(Array(2).fill("/api/task-graphs/7/nodes/check/skip"));
  await user.click(within(row("Check")).getByRole("button", { name: "More actions for Check" }));
  expect(screen.queryByRole("menuitem", { name: "Skip step…" })).toBeNull();
  await user.keyboard("{Escape}");
  update(updated("check", { updatedAt: 2 }));
  await user.click(within(row("Check")).getByRole("button", { name: "More actions for Check" }));
  expect(screen.getByRole("menuitem", { name: "Skip step…" })).toBeInTheDocument();
});

it("withdraws the question when a Worker takes the step over or the computer goes away, and keeps the steps readable", async () => {
  const { user, ws, skips, update } = await open();
  const ask = async () => {
    await user.click(within(row("Check")).getByRole("button", { name: "More actions for Check" }));
    await user.click(await screen.findByRole("menuitem", { name: "Skip step…" }));
    await screen.findByRole("alertdialog");
  };
  await ask();
  update(updated("check", { activeWorkerId: 6, updatedAt: 2 }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  update(updated("check", { updatedAt: 3 }));
  await ask();
  act(() => ws.drop());
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(screen.queryByRole("button", { name: "More" })).toBeNull();
  expect(within(await page("Release")).getAllByRole("listitem")).toHaveLength(8);
  await user.click(screen.getByRole("button", { name: /#4 Build/ }));
  expect(location.hash).toBe("#/w/40");
  expect(skips).toEqual([]);
});

it.each([true, false])("says that the graph has ended and leads back to Work (its cancellation answered first %s)", async (answered) => {
  const { user, update } = await open();
  await user.click(screen.getByRole("button", { name: "More" }));
  await user.click(await screen.findByRole("menuitem", { name: "Cancel graph…" }));
  const question = await screen.findByRole("alertdialog", { name: "Cancel graph" });
  if (answered) {
    await pointerClick(within(question).getByRole("button", { name: "Cancel graph" }));
    await waitFor(() => expect(question).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Back" })).toHaveFocus());
  }
  update(graphOf({ status: "cancelled", completedAt: 5 }));
  const ended = within(await page("Release"));
  expect(await ended.findByText("This task graph has ended")).toBeInTheDocument();
  await waitFor(() => expect(ended.getByRole("button", { name: "Back" })).toHaveFocus());
  await user.click(ended.getByRole("button", { name: "Back" }));
  expect(within(await page("Work")).queryByText("Release")).toBeNull();
});
