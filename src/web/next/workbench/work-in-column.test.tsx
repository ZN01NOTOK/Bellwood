import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { emptyRouterSlice, type Message, type RouterDecisionItem, type StateSnapshot } from "../../../shared/index.ts";
import { WORK_CAPABILITIES, type WorkQuery } from "../../../shared/task-groups.ts";
import { App } from "../../App.tsx";
import * as rows from "../../ui/row.tsx";
import { ApiError } from "../../client.ts";
import { startShell } from "../../desktop-start.ts";
import { resetQueryClient } from "../../query-client.ts";
import { crowd, conversationOf, refused, reportOf, type WorkWindowServer } from "../../test-work-window.ts";
import { changeOf, FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makeMessage, makePm, makeProject, makeSession, makeSnapshot, makeWorkerConversation, makeWorkerLine, sessionChange } from "../../test-utils.ts";

const REPORT = 5;

// The app loads the new desktop on demand, and the first time can take longer than a query waits.
beforeAll(async () => { await import("../index.tsx"); });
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
  vi.restoreAllMocks();
  delete document.documentElement.dataset.startShell;
  Reflect.deleteProperty(document.documentElement, "clientWidth");
});

/** One group of three Workers, answered from the made-up window server, and one Worker outside of it. */
async function open(windows = true, over: Partial<StateSnapshot> = {}, setup?: (api: FakeApi, server: WorkWindowServer) => void) {
  history.replaceState(null, "", "/#/c/1");
  const server = crowd(3, 1);
  server.reports = [reportOf(3, REPORT, { pmConversationId: 1 })];
  server.events = [{ eventId: 1, groupId: 12, kind: "report", at: Date.now(), workerId: 3, otherGroupId: null, previousName: null, name: null, legacyLabel: null, messageId: REPORT, report: server.reports[0]! }];
  server.texts.set(REPORT, "Refunds are charged once.");
  const worker = (workerId: number, title: string, over: object = {}) =>
    ({ ...makeConvSnapshot([], { workerId, workerEnded: false, conversation: makeWorkerConversation({ id: conversationOf(workerId), pmId: 1, projectId: 10, title }) }), ...over });
  const api = new FakeApi(makeSnapshot({
    pms: [makePm({ id: 1, name: "Billing" })],
    projects: [makeProject({ id: 10, name: "Billing", pmId: 1, conversationId: 1 })],
    workCapabilities: { ...WORK_CAPABILITIES, windows },
    conversations: [
      makeConvSnapshot([makeMessage({ id: REPORT, text: "Refunds are fixed" })], { conversation: { id: 1, pmId: 1, projectId: 10, title: "Billing" } }),
      ...server.active.map(({ workerId, title }) => worker(workerId, title, { taskGroup: server.group })),
      worker(26, "Check the probe timeout"),
    ],
    ...over,
  }));
  const cards = (over.router?.items ?? []).flatMap((item) => (item.kind === "decision" ? [{ origin: "decision", itemId: item.id, askMessageId: item.askMessageId, question: item.question, createdAt: item.createdAt }] : []));
  api.waitingCards = () => ({ status: 200, body: { cards, next: null, seq: 0, serverNow: Date.now() } });
  setup?.(api, server);
  api.install();
  const { fetch } = globalThis;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
    if (!url.pathname.endsWith("/task-groups")) return fetch(input, init);
    const { groupId, workerId, messageId, limit, ...rest } = Object.fromEntries(url.searchParams);
    const numbers = Object.fromEntries(Object.entries({ groupId, workerId, messageId, limit }).flatMap(([key, value]) => (value === undefined ? [] : [[key, Number(value)]])));
    try {
      return Response.json(await server.answer({ ...rest, ...numbers } as WorkQuery));
    } catch (error) {
      return Response.json({ error: "Refused" }, { status: error instanceof ApiError ? error.status : 500 });
    }
  });
  installFakeWebSocket();
  startShell();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).not.toHaveLength(0));
  act(() => FakeWebSocket.last.open());
  await screen.findAllByRole("region", { name: "Billing" });
  return { user: userEvent.setup(), server };
}

const page = (name: string) => screen.findByRole("region", { name });
const back = async (user: ReturnType<typeof userEvent.setup>, name: string) => user.click(within(await page(name)).getByRole("button", { name: "Back" }));

it("keeps Back inside a group tab and returns to Work through its own tab", async () => {
  const { user } = await open();
  const home = await page("Work");
  expect(within(home).queryByRole("button", { name: "Back" })).toBeNull();
  expect(within(home).getByRole("button", { name: /#26 Check the probe timeout/ })).toBeInTheDocument();
  await user.click(within(home).getByRole("button", { name: /Payment fixes ?G12/ }));
  await within(await page("Payment fixes G12")).findByRole("button", { name: /#3 Task 3/ });
  await user.click(screen.getByRole("button", { name: "Group activity" }));
  await user.click(await within(await page("Activity")).findByRole("button", { name: /#3 Task 3/ }));
  expect(await within(await page("Report")).findByText("Refunds are charged once.")).toBeInTheDocument();
  await back(user, "Report");
  await back(user, "Activity");
  await user.click(screen.getByRole("tab", { name: "Work" }));
  expect(within(await page("Work")).queryByRole("button", { name: "Back" })).toBeNull();
});

it("returns to the group with focus on its tab", async () => {
  const { user } = await open();
  await user.click(within(await page("Work")).getByRole("button", { name: /Payment fixes ?G12/ }));
  await user.click(await within(await page("Payment fixes G12")).findByRole("button", { name: /#2 Task 2/ }));
  await user.click(screen.getByRole("tab", { name: "Payment fixes G12" }));
  const row = await within(await page("Payment fixes G12")).findByRole("button", { name: /#2 Task 2/ });
  expect(row).toBeVisible();
  expect(screen.getByRole("tab", { name: "Payment fixes G12" })).toHaveFocus();
});

/** A question that waits in the conversation of the project. */
const asking = (): Partial<StateSnapshot> => ({
  waitingCoverage: { version: 1, decisionsTruncated: false, sandboxTruncated: false, appTruncated: false, serverNow: Date.now() },
  router: { ...emptyRouterSlice(), items: [{ id: 70, kind: "decision", status: "pending", pmId: 1, projectId: 10, conversationId: 1, question: "Refund it?", context: "", options: ["Yes", "No"], askMessageId: 7, resolution: null, createdAt: 7, updatedAt: 7 } satisfies RouterDecisionItem] },
  conversations: [makeConvSnapshot([makeMessage({ id: 7, text: "Refund it?", meta: { needsUser: true, options: ["Yes", "No"] } as Message["meta"] })], { conversation: { id: 1, pmId: 1, projectId: 10, title: "Billing" } })],
});

it.each([["beside the conversation", 1280], ["over the conversation", 600]])("opens a question from Work on the message box, as often as it is asked for, %s", async (_, width) => {
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, get: () => width });
  const { user } = await open(true, asking());
  const question = () => screen.queryByRole("group", { name: "Question" });
  for (let time = 0; time < 2; time++) {
    if (!screen.queryByRole("region", { name: "Work" })) await user.click(screen.getByRole("button", { name: "Show side panel" }));
    await user.click(await within(await page("Work")).findByRole("button", { name: /Refund it\?/ }));
    await waitFor(() => expect(question()).toHaveFocus());
    expect(screen.queryByRole("region", { name: "Work" }) !== null).toBe(width === 1280);
    await user.keyboard("{Escape}");
    expect(question()).toBeNull();
  }
});

it("keeps the group after the column was closed", async () => {
  const { user } = await open();
  await user.click(within(await page("Work")).getByRole("button", { name: /Payment fixes ?G12/ }));
  await user.click(screen.getByRole("button", { name: "Hide side panel" }));
  expect(screen.queryByRole("region", { name: "Payment fixes G12" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Show side panel" }));
  expect(await page("Payment fixes G12")).toBeInTheDocument();
});

it("lists every Worker by itself for a computer without task groups", async () => {
  const { user } = await open(false);
  const home = await page("Work");
  expect(within(home).queryByRole("button", { name: /G12/ })).toBeNull();
  await user.click(within(home).getByRole("button", { name: /#2 Task 2/ }));
  expect(await page("#2 Task 2")).toBeInTheDocument();
});

it.each([false, true])("opens completed work without windows or after a 501 (advertised windows %s)", async windows => {
  const read = vi.fn(() => ({ status: 200, body: { items: [
    { kind: "worker", workerKind: "side_chat", workerId: 5, conversationId: 5, title: "Closed question", outcome: "done", finishedAt: 500, prUrl: null },
    { kind: "graph", graphId: 9, title: "Past release", outcome: "done", finishedAt: 450, prUrl: null, steps: [], edges: [] },
  ], total: 2, next: null } }));
  const { user, server } = await open(windows, {}, (api, server) => {
    api.completedWork = read;
    server.before = () => { throw refused(501); };
  });
  const home = within(await page("Work"));
  await home.findByRole("button", { name: /Past release/ });
  expect(home.queryByText(/Closed question/)).toBeNull();
  expect(home.getByRole("button", { name: /#2 Task 2/ })).toBeVisible();
  await user.click(home.getByRole("button", { name: "Done" }));
  const history = within(await page("Done"));
  expect(history.queryByRole("textbox")).toBeNull();
  await history.findByText(/Closed question/);
  await user.click(history.getByRole("button", { name: /Past release/ }));
  await back(user, "Past release");
  await waitFor(() => expect(screen.getByRole("button", { name: /Past release/ })).toHaveFocus());
  await back(user, "Done");
  await waitFor(() => expect(screen.getByRole("button", { name: "Done" })).toHaveFocus());
  expect(read).toHaveBeenCalled();
  expect(server.log).toEqual(windows ? ["recent top"] : []);
});

it("does not fall back to the completed feed after a refusal", async () => {
  const read = vi.fn(() => ({ status: 200, body: { items: [], total: 0, next: null } }));
  await open(true, {}, (api, server) => {
    api.completedWork = read;
    server.before = () => { throw refused(403); };
  });
  await within(await page("Work")).findByText("Work isn’t available");
  expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
  expect(read).not.toHaveBeenCalled();
});

it("returns through a graph to Done, then reopens at Done after Close", async () => {
  const { user, server } = await open();
  server.completed = [{
    kind: "graph", graphId: 3, title: "Webhook signing", outcome: "done", finishedAt: Date.now(), prUrl: null, edges: [],
    steps: [{ key: "one", title: "Check the signature", skipped: false, workerIds: [2] }],
  }];
  await user.click(within(await page("Work")).getByRole("button", { name: "Done" }));
  await user.click(await screen.findByRole("button", { name: /Webhook signing/ }));
  await user.click(within(await page("Webhook signing")).getByRole("button", { name: /#2 Check the signature/ }));
  await user.click(screen.getByRole("tab", { name: "Work" }));
  await back(user, "Webhook signing");
  await waitFor(() => expect(screen.getByRole("button", { name: /Webhook signing/ })).toHaveFocus());
  await user.click(screen.getByRole("button", { name: "Hide side panel" }));
  const work = screen.getByRole("button", { name: "Show side panel" });
  await waitFor(() => expect(work).toHaveFocus());
  await user.click(work);
  expect(await page("Done")).toBeInTheDocument();
  expect(screen.queryByRole("textbox", { name: "Search work history" })).toBeInTheDocument();
});

it("updates just the matching search result during a retry without rereading the lists", async () => {
  const draw = vi.spyOn(rows, "Row");
  const draws = () => draw.mock.calls.filter(([props]) => props.name === "#2 Task 2").length;
  const session = (id: number) => makeSession({ sessionId: id, conversationId: conversationOf(id), pmId: 1 });
  const { user, server } = await open(true, { sessions: [session(2), session(26)] });
  const record = server.active.find(row => row.workerId === 2)!;
  record.latestReport = reportOf(2, 11, { reportedVerdict: "FAIL" });
  await user.click(within(await page("Work")).getByRole("button", { name: "Done" }));
  const search = screen.getByRole("textbox", { name: "Search work history" });
  await user.type(search, "#2{Enter}");
  const result = await screen.findByRole("button", { name: /#2 Task 2.*Review failed/ });
  const requests = [...server.log];
  expect(server.asked("workers")).toHaveLength(1);
  const retry = (seq: number, id: number) => act(() => FakeWebSocket.last.push(sessionChange(seq, {
    ...session(id), status: "running", activity: "working",
  })));
  expect(draws()).toBeGreaterThan(0);
  draw.mockClear();
  retry(11, 26);
  expect(draws()).toBe(0);
  expect(result).toHaveTextContent("Review failed");
  retry(12, 2);
  expect(await within(result).findByLabelText("Working")).toBeVisible();
  expect(draws()).toBe(1);
  expect(result).not.toHaveTextContent("Review failed");
  expect(search).toHaveFocus();
  act(() => FakeWebSocket.last.push(sessionChange(13, session(2))));
  expect(result).toHaveTextContent("Review failed");
  expect(server.log).toEqual(requests);
  await user.click(result);
  expect(await page("#2 Task 2")).toBeVisible();
});

it("opens Work for an unfinished group alone, retries a failed read and opens its empty roster", async () => {
  const { user } = await open(true, {
    openGroupPmIds: [1],
    conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "Billing" } })],
  }, (_, server) => {
    server.active = [];
    server.ended = [];
    server.groups = [{ ...server.group, status: "open" }];
    server.before = q => {
      if (q.window !== "idle") return;
      server.before = undefined;
      throw refused(500);
    };
  });
  const work = within(await page("Work"));
  await user.click(await work.findByRole("button", { name: "Try again" }));
  expect(await work.findByText("0 active")).toBeInTheDocument();
  await user.click(work.getByRole("button", { name: /Payment fixes ?G12/ }));
  expect(await within(await page("Payment fixes G12")).findByText("No members")).toBeInTheDocument();
});

it("keeps the same focused group through the last end, failed refresh and recovery", async () => {
  const { server } = await open(true, { openGroupPmIds: [1] }, (_, s) => {
    s.groups = [{ id: 20, name: "Other", status: "open" }];
  });
  const work = within(await page("Work"));
  const row = work.getByRole("button", { name: /Payment fixes ?G12/ });
  const other = await work.findByRole("button", { name: /Other G20/ });
  row.focus();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const reads = server.asked("idle").length;
  server.before = async q => {
    if (q.window !== "idle") return;
    await held;
    throw refused(503);
  };
  const members = server.active;
  server.change(() => {
    server.active = [];
    server.groups.push({ ...server.group, status: "open" });
  });
  const project = makeProject({ id: 10, name: "Billing", pmId: 1, conversationId: 1 });
  const groupChange = { current: server.group, revision: 2, groupIds: [12], workerIds: [],
    idleChanges: [{ ...server.group, revision: server.revision, status: "open" as const }] };
  act(() => FakeWebSocket.last.push(changeOf(11, "project.updated", { project, taskGroupsChanged: groupChange })));
  for (const [i, member] of members.entries()) {
    const line = { workerId: member.workerId, workerConversationId: member.conversationId, event: "ended" as const };
    const message = makeWorkerLine({ id: 21 + i, conversationId: 1, line });
    act(() => FakeWebSocket.last.push(changeOf(12 + i, "message.created", { message })));
    expect(row).toHaveFocus();
  }
  const check = () => {
    expect(row).toHaveFocus();
    expect(row).toHaveTextContent("0 active");
    expect(work.getByRole("button", { name: /Payment fixes ?G12/ })).toBe(row);
    expect(other).toBeInTheDocument();
  };
  await waitFor(() => expect(server.asked("idle").length).toBeGreaterThan(reads));
  check();
  release();
  await work.findByText("Couldn’t refresh Work");
  check();
  server.before = undefined;
  act(() => FakeWebSocket.last.push(changeOf(15, "worker.ended", {
    workerId: 1, conversationId: conversationOf(1), pmId: 1, endedAt: 100,
  })));
  await waitFor(() => expect(work.queryByText("Couldn’t refresh Work")).toBeNull());
  check();
});
