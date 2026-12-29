import { pointerClick } from "./test-pointer.ts";
import { SETTLE_MS, ROUTER_CARD_TOP_PX } from "./limits.ts";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  emptyRouterSlice, formatSandboxApprovalCardText, type AppApprovalSummary, type Message, type RouterDecisionItem, type StateSnapshot, type TaskGraph, type TaskNode, type WaitingCardRow, type WaitingCoverage,
} from "../shared/index.ts";
import { SANDBOX_APPROVAL } from "../../test/sandbox-approval-fixture.ts";
import { App } from "./App.tsx";
import { NOTIFY_ENABLED_KEY } from "./notify.ts";
import { MOBILE_SHELL_QUERY } from "./useMediaQuery.ts";
import {
  FakeApi, FakeNotification, FakeWebSocket, changeOf, installFakeNotification, installFakeWebSocket, makeConvSnapshot, makeMessage, makePm, makeProject, makeSession, makeSnapshot, makeUserMessage, messageChange,
} from "./test-utils.ts";

const NOW = Date.now();
const LISTED: WaitingCoverage = { version: 1, decisionsTruncated: false, sandboxTruncated: false, appTruncated: false, serverNow: NOW };
const CUT: WaitingCoverage = { ...LISTED, decisionsTruncated: true };
const messageOf = (pmId: number, n: number) => pmId * 1_000 + n;

const item = (pmId: number, n: number, over: Partial<RouterDecisionItem> = {}): RouterDecisionItem => ({
  id: messageOf(pmId, n), kind: "decision", status: "pending", pmId, projectId: pmId, conversationId: pmId, question: `Question ${pmId}.${n}`, context: "",
  options: ["Yes", "No"], askMessageId: messageOf(pmId, n), resolution: null, createdAt: messageOf(pmId, n), updatedAt: messageOf(pmId, n), ...over,
});
const ask = (pmId: number, n: number, over: Partial<Message> = {}): Message => makeMessage({
  id: messageOf(pmId, n), conversationId: pmId, text: `Question ${pmId}.${n}`, createdAt: messageOf(pmId, n), meta: { needsUser: true, options: ["Yes", "No"] }, ...over,
});
const row = (pmId: number, n: number): WaitingCardRow => ({
  origin: "decision", itemId: messageOf(pmId, n), askMessageId: messageOf(pmId, n), question: `Question ${pmId}.${n}`, createdAt: messageOf(pmId, n),
});
const app: AppApprovalSummary = {
  id: 7, workerId: 70, workerTitle: "Check the totals", pmId: 1, conversationId: 1, messageId: null, vendor: "codex", appId: "com.example.calculator", appName: "Calculator",
  riskLevel: "low", warning: null, status: "pending", createdAt: NOW, expiresAt: NOW + 600_000, decisions: ["deny"],
};
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

function snapshot(over: Partial<StateSnapshot> = {}): StateSnapshot {
  return makeSnapshot({
    pms: [makePm({ id: 1, name: "Billing" }), makePm({ id: 2, name: "Search" })],
    projects: [1, 2].map((id) => makeProject({ id, pmId: id, conversationId: id, name: id === 1 ? "Billing" : "Search" })),
    conversations: [1, 2].map((id) => makeConvSnapshot([makeUserMessage({ id, conversationId: id, createdAt: 1_000 })], { hasMore: true, conversation: { id, pmId: id, projectId: id } })),
    sessions: [1, 2].map((id) => makeSession({ sessionId: id, conversationId: id, pmId: id })),
    waitingCoverage: LISTED,
    ...over,
  });
}
const router = (...items: RouterDecisionItem[]) => ({ ...emptyRouterSlice(), items });

async function boot(snap: StateSnapshot, setup: (api: FakeApi) => void = () => {}) {
  window.history.replaceState(null, "", "/#/c/1");
  const api = new FakeApi(snap);
  setup(api);
  api.install();
  installFakeWebSocket();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  return { api, ws: FakeWebSocket.last };
}
const projects = () => screen.getByRole("navigation", { name: "Projects" });
const badge = () => within(projects()).getByRole("button", { name: /^Router/ }).querySelector(".t-badge")?.textContent ?? null;
const dot = () => !!projects().querySelector('[data-needs-you] [aria-current="true"]');
const project = (name: string) => within(projects()).getByText(name).closest("button")!;
const showWork = async (user: ReturnType<typeof userEvent.setup>) => {
  if (!screen.queryByRole("region", { name: "Work" })) await user.click(await screen.findByRole("button", { name: /^(Show|Hide) side panel$/ }));
};
async function press(name: string) {
  const button = await screen.findByRole("button", { name });
  act(() => { vi.advanceTimersByTime(SETTLE_MS); });
  await pointerClick(button);
}

beforeAll(async () => { await import("./next/index.tsx"); });
beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: 1280 });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  Reflect.deleteProperty(document.documentElement, "clientWidth");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("one set of waiting cards on every screen", () => {
  it("counts all 52 cards of two projects although the snapshot lists only the newest 50", async () => {
    // Billing's two oldest questions are cut from the snapshot, and none of its questions is among its recent messages.
    const cards = { 1: range(26).map((n) => row(1, n)), 2: range(26).map((n) => row(2, n)) } as Record<number, WaitingCardRow[]>;
    const listed = [...range(26).map((n) => item(2, n)), ...range(26).slice(2).map((n) => item(1, n))];
    const { api } = await boot(snapshot({ router: router(...listed), waitingCoverage: CUT }), (fake) => {
      fake.waitingCards = (pmId, cursor) => {
        const from = Number(cursor ?? 0);
        return { status: 200, body: { cards: cards[pmId]!.slice(from, from + 20), next: from + 20 < 26 ? String(from + 20) : null, seq: 10, serverNow: NOW } };
      };
      fake.pendingCards = (pmId) => ({ status: 200, body: cards[pmId] });
    });
    await waitFor(() => expect(badge()).toBe("52"));
    expect(document.title).toMatch(/^\(52\)/);
    expect(api.callsTo("GET", /pending-cards$/)).toHaveLength(4);
  });

  it("counts an app approval that has no message", async () => {
    await boot(snapshot({ pendingAppApprovals: [app] }), (fake) => { fake.waitingCards = () => ({ status: 200, body: { cards: [
      { origin: "app", approvalId: 7, askMessageId: null, question: "Let Computer Use control Calculator", createdAt: NOW, expiresAt: app.expiresAt, approval: app },
    ], next: null, seq: 10, serverNow: NOW } }); });
    await waitFor(() => expect(badge()).toBe("1"));
    expect(document.title).toMatch(/^\(1\)/);
    expect(dot()).toBe(true);
  });

  it("opens a card without a message in the project, where an approval that cannot be granted offers only Deny", async () => {
    const user = userEvent.setup();
    await boot(snapshot({ pendingAppApprovals: [app] }), (fake) => { fake.waitingCards = () => ({ status: 200, body: { cards: [
      { origin: "app", approvalId: 7, askMessageId: null, question: "Let Computer Use control Calculator", createdAt: NOW, expiresAt: app.expiresAt, approval: app },
    ], next: null, seq: 10, serverNow: NOW } }); });
    await showWork(user);
    const needs = await screen.findByRole("region", { name: "Needs you" });
    await user.click(within(needs).getByRole("button"));
    expect(window.location.hash).toBe("#/c/1");
    await waitFor(() => expect(screen.getByRole("group", { name: "Permission" })).toHaveFocus());
    expect(await screen.findByRole("button", { name: /^Deny/ })).not.toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("button", { name: /^Allow/ })).toBeNull();
  });

  it("shows the one card a notification names, among several and again after paging away", async () => {
    const user = userEvent.setup();
    localStorage.setItem(NOTIFY_ENABLED_KEY, "1");
    installFakeNotification("granted");
    vi.spyOn(window, "focus").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["performance"] });
    const rect = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.id.startsWith("waiting:") && this.getAttribute("aria-label") === "Search") return new DOMRect(0, 300, 400, 120);
      return rect.call(this);
    });
    const { ws } = await boot(snapshot({ router: router(item(1, 1), item(2, 2)), pendingAppApprovals: [app] }));
    act(() => ws.push(changeOf(11, "router.item.created", { item: item(2, 1, { askMessageId: null, question: "Without a message?" }) })));
    const router1 = FakeNotification.last;
    act(() => ws.push(changeOf(12, "router.item.created", { item: item(2, 9, { createdAt: NOW, updatedAt: NOW }) })));
    act(() => router1.onclick?.());
    expect(window.location.hash).toBe("#/router");
    const named = () => screen.queryByText("Without a message?");
    await waitFor(() => expect(named()).toBeInTheDocument());
    const log = screen.getByRole("log");
    await waitFor(() => expect(log.scrollTop).toBe(300 - ROUTER_CARD_TOP_PX));
    await press("Next question");
    expect(named()).toBeNull();
    await user.click(project("Billing"));
    act(() => router1.onclick?.());
    await waitFor(() => expect(named()).toBeInTheDocument());
    await press("Next question");
    expect(named()).toBeNull();
  });

  it("only opens Router when the card a notification names is no longer waiting", async () => {
    localStorage.setItem(NOTIFY_ENABLED_KEY, "1");
    installFakeNotification("granted");
    vi.spyOn(window, "focus").mockImplementation(() => {});
    const { ws } = await boot(snapshot({ router: router(item(2, 2)) }));
    const asked = item(2, 1, { askMessageId: null, question: "Without a message?" });
    act(() => ws.push(changeOf(11, "router.item.created", { item: asked })));
    act(() => ws.push(changeOf(12, "router.item.updated", { item: { ...asked, status: "resolved" } })));
    act(() => FakeNotification.last.onclick?.());
    expect(await screen.findByText("Question 2.2")).toBeInTheDocument();
    expect(window.location.hash).toBe("#/router");
  });

  it("counts two cards of one project as two", async () => {
    await boot(snapshot({
      router: router(item(1, 1), item(1, 2)),
      conversations: [1, 2].map((id) => makeConvSnapshot(id === 1 ? [ask(1, 1), ask(1, 2)] : [], { conversation: { id, pmId: id, projectId: id } })),
    }), (fake) => { fake.waitingCards = () => ({ status: 200, body: { cards: [row(1, 1), row(1, 2)], next: null, seq: 10, serverNow: NOW } }); });
    await waitFor(() => expect(badge()).toBe("2"));
    expect(document.title).toMatch(/^\(2\)/);
  });

  it("does not take a waiting graph step without a card for a question", async () => {
    const graph: TaskGraph = {
      id: 5, projectId: 1, pmId: 1, conversationId: 1, title: "Release", status: "active", originMsgId: null, edges: [], createdAt: 1, updatedAt: 1, completedAt: null, readySince: null,
      nodes: [{
        key: "gate", title: "Confirm", status: "waiting", waitingFor: "user", skipped: false, sortOrder: 0, activeWorkerId: null, workerIds: [], artifact: null, decision: null,
        gateQuestion: null, gateOptions: [], gateSummaryMd: null, gateRecommended: null, gateAskMessageId: null, createdAt: 1, updatedAt: 1,
      }],
    };
    await boot(snapshot({ activeTaskGraphs: [graph] }));
    await screen.findByRole("navigation", { name: "Projects" });
    expect(dot()).toBe(false);
    expect(badge()).toBeNull();
  });
});

describe("waiting cards on a phone", () => {
  const openWork = async (user: ReturnType<typeof userEvent.setup>, name = "Show work panel") => user.click(await screen.findByRole("button", { name }));
  const step = (over: Partial<TaskNode>): TaskNode => ({
    key: "ship", title: "Ship", status: "waiting", waitingFor: "user", skipped: false, sortOrder: 0, activeWorkerId: null, workerIds: [], artifact: null, decision: null,
    gateQuestion: "Ship it?", gateOptions: ["Yes"], gateSummaryMd: null, gateRecommended: null, gateAskMessageId: messageOf(1, 5), createdAt: 1, updatedAt: 1, ...over,
  });
  const release = (node: TaskNode): TaskGraph => ({
    id: 5, projectId: 1, pmId: 1, conversationId: 1, title: "Release", status: "active", originMsgId: null, edges: [], createdAt: 1, updatedAt: 1, completedAt: null, readySince: null, nodes: [node],
  });
  beforeEach(() => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === MOBILE_SHELL_QUERY, media: query, addEventListener() {}, removeEventListener() {} })));
  afterEach(() => vi.unstubAllGlobals());

  it("leads from the Router tab to what no step of Work asks, and does not send the user to an empty Work", async () => {
    const user = userEvent.setup();
    await boot(snapshot({ router: router(item(1, 1), item(1, 2)), pendingAppApprovals: [app] }), (fake) => {
      fake.waitingCards = () => ({ status: 200, body: { cards: [
        row(1, 1), row(1, 2), { origin: "app", approvalId: 7, askMessageId: null, question: "Let Computer Use control Calculator", createdAt: NOW, expiresAt: app.expiresAt, approval: app },
      ], next: null, seq: 10, serverNow: NOW } });
    });
    await openWork(user);
    expect(await screen.findByText("Nothing running")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Back to conversation" }));
    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(await screen.findByRole("button", { name: "Router (3 waiting)" }));
    expect(await screen.findByRole("article", { name: "Question 1.2" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Question 1\.1/ }));
    expect(await screen.findByRole("article", { name: "Question 1.1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Deny/ })).toBeEnabled();
  });

  it("lights Work for a step that asks, which can be answered there, and only as long as it asks", async () => {
    const user = userEvent.setup();
    const { ws } = await boot(snapshot({ activeTaskGraphs: [release(step({}))], router: router(item(1, 1)) }), (fake) => {
      fake.waitingCards = () => ({ status: 200, body: { cards: [row(1, 1)], next: null, seq: 10, serverNow: NOW } });
    });
    await openWork(user, "Show work panel (needs you)");
    await user.click((await screen.findAllByRole("button", { name: /^Ship/ })).at(-1)!);
    expect(await screen.findByTestId("peel-gate-card")).toHaveTextContent("Ship it?");
    await user.click(screen.getByRole("button", { name: "Back to conversation" }));
    act(() => ws.push(changeOf(11, "task_graph.updated", { graph: release(step({ status: "running", waitingFor: null, gateAskMessageId: null, gateQuestion: null })) })));
    expect(await screen.findByRole("button", { name: "Show work panel" })).toBeInTheDocument();
  });

  it("stops offering the approval of a step once its chat message says it is over, before the graph does", async () => {
    const user = userEvent.setup();
    const allow = (id: number, title: string) => ({ ...release(step({ title, gateQuestion: null, gateOptions: [], gateAskMessageId: null, sandboxApproval: { id, text: `Allow ${id}` } })), id, title });
    const { ws } = await boot(snapshot({ activeTaskGraphs: [allow(4, "Build"), allow(6, "Check")] }));
    await user.click(await screen.findByRole("button", { name: /^Show work panel/ }));
    const press = async (name: string) => user.click((await screen.findAllByRole("button", { name: new RegExp(`^${name}`) })).at(-1)!);
    const offered = () => screen.queryAllByRole("button", { name: "Approve this run" }).length;
    await press("Build");
    expect([offered(), screen.queryByText("Allow 4") !== null]).toEqual([1, true]);
    act(() => ws.push(messageChange(11, "message.updated", ask(1, 500, { meta: { needsUser: true, answered: true, sandboxApprovalRef: { approvalId: 4, workerId: 5 } } }))));
    await waitFor(() => expect(offered()).toBe(0));
    await press("Build");
    expect(offered()).toBe(0);
    await press("Check");
    expect([offered(), screen.queryByText("Allow 6") !== null]).toEqual([1, true]);
  });
});

describe.each(["desktop", "phone"])("a sandbox approval of an older computer in Router on a %s", (shell) => {
  beforeEach(() => {
    if (shell === "desktop") vi.useFakeTimers({ toFake: ["performance"] });
    if (shell === "phone") vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === MOBILE_SHELL_QUERY, media: query, addEventListener() {}, removeEventListener() {} }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("cannot be decided before its whole text is on screen, and tries again after a failure", async () => {
    const user = userEvent.setup();
    const whole = formatSandboxApprovalCardText(SANDBOX_APPROVAL);
    const request = (approvalId: number) => ask(1, 500, { text: whole, meta: { needsUser: true, sandboxApprovalRef: { approvalId, workerId: 5 } } });
    const { waitingCoverage: _newer, ...older } = snapshot();
    const { api } = await boot(older, (fake) => {
      fake.pendingCards = (pmId) => ({ status: 200, body: pmId === 1 ? [{ askMessageId: messageOf(1, 500), question: whole.slice(0, 81), createdAt: NOW, sandboxApprovalId: 4 }] : [] });
      fake.older = () => ({ status: 500, body: { code: "internal", error: "no" } });
    });
    await waitFor(() => expect(document.title).toMatch(/^\(1\)/));
    act(() => { window.location.hash = "#/router"; });
    if (shell === "desktop") {
      const failed = async () => {
        await waitFor(() => expect(screen.getByText("Couldn’t load the whole request")).toBeInTheDocument());
        expect(screen.queryAllByRole("button", { name: /^(Allow|Deny)$/ })).toHaveLength(0);
        expect(screen.queryByText(/credentials/)).toBeNull();
        expect(api.callsTo("POST", /sandbox-approvals/)).toHaveLength(0);
      };
      await failed();
      const wrong = vi.fn(() => ({ status: 200, body: { messages: [request(9)], hasMore: false } }));
      api.older = wrong;
      await press("Try again");
      await waitFor(() => expect(wrong).toHaveBeenCalled());
      await failed();
      api.older = () => ({ status: 200, body: { messages: [request(4)], hasMore: false } });
      await press("Try again");
      const permission = await screen.findByRole("group", { name: "Permission" });
      for (const line of whole.split(/\n+/)) expect(await within(permission).findByText(line)).toBeInTheDocument();
      await press("Allow");
      await waitFor(() => expect(api.callsTo("POST", /sandbox-approvals\/4\//)).toHaveLength(1));
      return;
    }
    const card = () => screen.getByRole("article", { name: "Worker sandbox approval" });
    const choices = () => ["Reject", "Approve this run"].map((name) => within(card()).getByRole<HTMLButtonElement>("button", { name }));
    const reopen = async () => {
      await user.click(screen.getByRole("button", { name: /^Needs You/ }));
      await user.click(screen.getByRole("button", { name: /^Needs You/ }));
    };
    expect(await within(await screen.findByRole("article", { name: "Worker sandbox approval" })).findByRole("alert")).toBeInTheDocument();
    expect(card()).not.toHaveTextContent("credentials");
    for (const choice of choices()) {
      expect(choice).toBeDisabled();
      await user.click(choice);
    }
    api.older = () => ({ status: 200, body: { messages: [request(9)], hasMore: false } });
    await reopen();
    expect(await within(card()).findByRole("alert")).toHaveTextContent("Couldn’t find the full request in the chat");
    for (const choice of choices()) expect(choice).toBeDisabled();
    expect(api.callsTo("POST", /sandbox-approvals/)).toHaveLength(0);
    api.older = () => ({ status: 200, body: { messages: [request(4)], hasMore: false } });
    await reopen();
    await waitFor(() => expect(choices().map(({ disabled }) => disabled)).toEqual([false, false]));
    for (const part of whole.split("\n\n")) expect(within(card()).getByText(part)).toBeInTheDocument();
    expect(within(card()).queryByRole("alert")).toBeNull();
    await user.click(choices()[1]!);
    expect(api.callsTo("POST", /sandbox-approvals\/4\//)).toHaveLength(1);
  });

  it.each(["answered", "closed", "open"].flatMap((end) => [["Router", "the chat"], ["the chat", "Router"]].map((order) => [end, ...order] as [string, string, string])))("is listed only while it is open, when the chat says %s and is read after %s", async (end, _before, last) => {
    const user = userEvent.setup();
    const whole = formatSandboxApprovalCardText(SANDBOX_APPROVAL);
    const request = (meta: object) => ask(1, 500, { text: whole, meta: { needsUser: true, sandboxApprovalRef: { approvalId: 4, workerId: 5 }, ...meta } });
    const { waitingCoverage: _newer, ...older } = snapshot({
      router: router(item(1, 400)), conversations: [
        makeConvSnapshot([makeUserMessage({ id: 1_900, conversationId: 1 })], { hasMore: true, conversation: { id: 1, pmId: 1, projectId: 1 } }), makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 2 } }),
        makeConvSnapshot([], { workerId: 5, conversation: { id: 50, kind: "worker", pmId: 1, projectId: 1, title: "Totals" } }),
      ],
      sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }), makeSession({ sessionId: 5, conversationId: 50, pmId: 1, activity: "working" })],
    });
    const { api } = await boot(older, (fake) => {
      fake.pendingCards = (pmId) => ({ status: 200, body: pmId === 1 ? [{ askMessageId: messageOf(1, 500), question: whole.slice(0, 81), createdAt: NOW, sandboxApprovalId: 4 }, { askMessageId: messageOf(1, 400), question: "Question 1.400", createdAt: 1_400 }] : [] });
      fake.older = () => ({ status: 200, body: { messages: [request({})], hasMore: false } });
    });
    await waitFor(() => expect(document.title).toMatch(/^\(2\)/));
    const go = (hash: string) => act(() => { window.location.hash = hash; });
    const approve = () => screen.queryByRole("button", { name: shell === "phone" ? "Approve this run" : "Allow" });
    const showApproval = async () => {
      if (shell === "desktop") {
        await screen.findByText("Question 1.400");
        await press("Next question");
        await waitFor(() => expect(screen.getByRole("group", { name: "Permission" })).toHaveTextContent("credentials"));
        expect(approve()).not.toHaveAttribute("aria-disabled", "true");
      }
    };
    if (last === "the chat") {
      go("#/router");
      await showApproval();
      await waitFor(() => expect(approve()).toBeEnabled());
      go("#/c/1");
    }
    const open = end === "open";
    const meta = open ? {} : { answered: true, ...(end === "closed" && { closed: true }) };
    api.older = () => ({ status: 200, body: { messages: [request(meta)], hasMore: false } });
    if (shell === "desktop") {
      await screen.findByRole("button", { name: /^(Show|Hide) side panel$/ });
      const log = screen.getByRole("log");
      fireEvent.scroll(log);
      await waitFor(() => expect(log).toHaveTextContent("credentials"));
      await waitFor(() => expect(document.title).toMatch(open ? /^\(2\)/ : /^\(1\)/));
      await showWork(user);
      const worker = await within(await screen.findByRole("region", { name: "Work" })).findByRole("button", { name: /Totals/ });
      expect(!!within(worker).queryByRole("img", { name: "Needs you" })).toBe(open);
      go("#/router");
      await screen.findByText("Question 1.400");
      expect(badge()).toBe(open ? "2" : "1");
      if (open) {
        await showApproval();
        await press("Allow");
      } else {
        expect(approve()).toBeNull();
        expect(screen.queryByRole("button", { name: "Next question" })).toBeNull();
      }
      await waitFor(() => expect(api.callsTo("POST", /sandbox-approvals/)).toHaveLength(open ? 1 : 0));
      return;
    }
    await user.click(await screen.findByRole("button", { name: "Load earlier messages" }));
    expect(await screen.findByRole("article", { name: "Worker sandbox approval" })).toHaveTextContent("credentials");
    await waitFor(() => expect(document.title).toMatch(open ? /^\(2\)/ : /^\(1\)/));
    const closed = screen.queryByRole("button", { name: /^Show work panel/ });
    if (closed) await user.click(closed);
    await waitFor(() => expect(document.querySelector('[data-work-row^="worker:"] .work-item-row, [data-worker-status-source="row"] button')).toHaveAccessibleName(open ? /^Totals, waiting on you$/ : /^Totals, (?!waiting on you)/));
    go("#/router");
    expect(await screen.findByRole("article", { name: "Question 1.400" })).toBeInTheDocument();
    expect(screen.queryAllByRole("article", { name: "Worker sandbox approval" })).toHaveLength(open ? 1 : 0);
    expect(screen.getByRole("button", { name: /^Needs You/ })).toHaveTextContent(open ? "2" : "1");
    if (open) await user.click(approve()!);
    expect(api.callsTo("POST", /sandbox-approvals/)).toHaveLength(open ? 1 : 0);
  });
});

describe("the selected project’s waiting mark", () => {
  const asked = snapshot({ router: router(item(1, 1)) });
  /** The computer answers a list request only when the test lets it. */
  const slow = (fake: FakeApi) => {
    const waiting: (() => void)[] = [];
    const reply = (body: unknown) => new Promise<{ status: number; body: unknown }>((resolve) => waiting.push(() => resolve({ status: 200, body })));
    fake.waitingCards = (pmId) => reply({ cards: pmId === 1 ? [row(1, 1)] : [], next: null, seq: 10, serverNow: NOW });
    fake.pendingCards = (pmId) => reply(pmId === 1 ? [row(1, 1)] : []);
    return async () => act(async () => { for (const answer of waiting.splice(0)) answer(); });
  };

  it("is there at once on every return to the project, however slow the computer answers", async () => {
    const user = userEvent.setup();
    let answer = async () => {};
    await boot(asked, (fake) => { answer = slow(fake); });
    await answer();
    await waitFor(() => expect(dot()).toBe(true));
    for (let i = 0; i < 3; i++) {
      await user.click(project("Search"));
      expect(dot()).toBe(false);
      await user.click(project("Billing"));
      expect(dot()).toBe(true);
    }
  });

  it("stays through a lost connection", async () => {
    const { ws } = await boot(asked, (fake) => { fake.waitingCards = () => ({ status: 200, body: { cards: [row(1, 1)], next: null, seq: 10, serverNow: NOW } }); fake.pendingCards = () => ({ status: 200, body: [row(1, 1)] }); });
    await waitFor(() => expect(dot()).toBe(true));
    act(() => ws.drop());
    expect(dot()).toBe(true);
    expect(badge()).toBe("1");
  });

  it("goes only with the last answered card, and an ordinary message changes nothing", async () => {
    const { ws } = await boot(snapshot({ router: router(item(1, 1), item(1, 2)) }), (fake) => {
      fake.waitingCards = () => ({ status: 200, body: { cards: [row(1, 1), row(1, 2)], next: null, seq: 10, serverNow: NOW } });
      fake.pendingCards = () => ({ status: 200, body: [row(1, 1), row(1, 2)] });
    });
    await waitFor(() => expect([badge(), dot()]).toEqual(["2", true]));
    act(() => ws.push(messageChange(11, "message.created", makeUserMessage({ id: 9_000, conversationId: 1, text: "Go on" }))));
    expect([badge(), dot()]).toEqual(["2", true]);
    act(() => ws.push(changeOf(12, "router.item.updated", { item: item(1, 1, { status: "resolved" }) })));
    await waitFor(() => expect([badge(), dot()]).toEqual(["1", true]));
  });
});
