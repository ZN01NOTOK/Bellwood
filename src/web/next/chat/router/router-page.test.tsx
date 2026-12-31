import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_AGENT_VENDOR, emptyRouterSlice } from "../../../../shared/index.ts";
import type { Message, RouterCommandRecord, RouterDecisionItem, RouterReportItem, RouterSlice } from "../../../../shared/index.ts";
import { App } from "../../../App.tsx";
import { cardAnswers } from "../../../card-answers.ts";
import { startShell } from "../../../desktop-start.ts";
import { OFFLINE_AFTER_MS } from "../../../devices.ts";
import { keptCards } from "../../../kept-cards.ts";
import { SETTLE_MS } from "../../../limits.ts";
import { resetQueryClient } from "../../../query-client.ts";
import { ReplyPlayer } from "../../../reply-play/player.ts";
import { pointerClick } from "../../../test-pointer.ts";
import { changeOf, FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makeMessage, makePm, makeProject, makeSnapshot, makeUserMessage } from "../../../test-utils.ts";

const HERE = "00000000-0000-4000-8000-000000000001";
const TOKYO = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";

beforeAll(async () => { await import("../../index.tsx"); });
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: fine)", media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, get: () => 1280 });
});
afterEach(() => {
  isTokyoOnline = true;
  vi.useRealTimers();
  cleanup();
  resetQueryClient();
  keptCards.setState({ folded: {}, opened: null });
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset["startShell"];
  Reflect.deleteProperty(document.documentElement, "clientWidth");
});

const command = (over: Partial<RouterCommandRecord> = {}): RouterCommandRecord => ({
  id: 301, clientId: "cmd-1", inputText: "Which project is busy?", vendor: DEFAULT_AGENT_VENDOR, model: null, effort: null, status: "answered",
  plan: { intent: "answer", reply: "Billing is **busy**.", actions: [], track: "B" }, dispatched: null, error: null, durationMs: 1, createdAt: 20_000, updatedAt: 20_000, ...over,
});
const report = (over: Partial<RouterReportItem> = {}): RouterReportItem => ({
  id: 201, kind: "report", status: "unread", pmId: 1, projectId: 10, conversationId: 1, summary: "Refunds are fixed", links: [], createdAt: 30_000, updatedAt: 30_000, ...over,
});
const snapshotOf = (router: Partial<RouterSlice> = {}, id = 1, name = "Billing") => makeSnapshot({
  pms: [makePm({ id, name })],
  projects: [makeProject({ id: id * 10, name, pmId: id, conversationId: id })],
  conversations: [makeConvSnapshot([], { conversation: { id, pmId: id, projectId: id * 10, title: name } })],
  router: { ...emptyRouterSlice(), ...router },
});

let isTokyoOnline = true;

async function open(router: Partial<RouterSlice> = {}, tokyo?: FakeApi, setup?: (api: FakeApi) => void) {
  history.replaceState(null, "", "/#/router");
  const api = new FakeApi(snapshotOf(router));
  setup?.(api);
  if (tokyo) {
    api.account = () => ({ status: 200, body: {
      state: "signed_in", login: { provider: "github", userId: "1", login: "alice" }, accountId: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa", relayUrl: "https://relay.example",
      relay: "connected", devices: [], approvals: [], centerPriority: [TOKYO, HERE], feishuHolder: TOKYO,
    } });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://127.0.0.1:1");
      if (url.pathname === "/api/devices") return Response.json({ devices: [
        { id: HERE, name: "MacBook", self: true, platform: "darwin", online: true, link: "local", fingerprint: null },
        { id: TOKYO, name: "Tokyo", self: false, platform: "linux", online: isTokyoOnline, link: isTokyoOnline ? "relay" : null, fingerprint: null },
      ] });
      return url.pathname.startsWith(`/d/${TOKYO}/`) ? tokyo.fetch(url.pathname.slice(TOKYO.length + 3) + url.search, init) : api.fetch(input, init);
    }));
  } else api.install();
  installFakeWebSocket();
  startShell();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(tokyo ? 2 : 1));
  act(() => FakeWebSocket.instances.forEach((ws) => ws.open()));
  await screen.findByRole("textbox", { name: "Message" });
  return { api, user: userEvent.setup() };
}

function openForPress(...args: Parameters<typeof open>) {
  vi.useFakeTimers({ toFake: ["performance"] });
  return open(...args);
}

async function pressSettled(button: HTMLElement) {
  act(() => { vi.advanceTimersByTime(SETTLE_MS); });
  await pointerClick(button);
}
const press = async (name: string | RegExp) => pressSettled(await page().findByRole("button", { name }));
const pressInChat = async (name: string) => pressSettled(await screen.findByRole("button", { name }));
const page = () => within(screen.getByRole("region", { name: "Router" }));
const box = () => page().getByRole("textbox", { name: "Message" });
const sent = (api: FakeApi) => api.callsTo("POST", /^\/api\/router\/commands$/).map(({ body }) => body as { clientId: string; text: string; target?: object });

it("says that all is clear while nobody asks and nothing was said", async () => {
  await open();
  expect(await page().findByText("All clear")).toBeInTheDocument();
  expect(screen.queryByText("Not ready yet")).toBeNull();
  expect(box()).toHaveAttribute("placeholder", "Tell Router");
  expect(box()).toHaveFocus();
});

it("shows what was said, where it went and what the projects reported, and counts the reports as read once", async () => {
  const { api, user } = await open({
    commands: [command({ dispatched: [
      { deviceId: HERE, deviceName: "MacBook", pmId: 1, pmName: "Billing", projectId: 10, projectName: "Billing", conversationId: 1, messageId: 0, ok: true, op: "worker.start", workerConversationId: 90, title: "Test the refunds" },
    ] })],
    items: [report(), report({ id: 202, summary: "And released", createdAt: 31_000 })],
  });
  expect(page().getByRole("log")).toHaveAttribute("data-scrolls", "chat");
  const log = within(page().getByRole("log"));
  expect(log.getByText("Which project is busy?")).toBeInTheDocument();
  expect(log.getByText("busy").tagName).toBe("STRONG");
  expect(log.getByRole("button", { name: /Test the refunds/ })).toHaveTextContent("Started");
  expect(log.getByText("New")).toBeInTheDocument();
  expect(log.getAllByRole("button", { name: "Billing" })).toHaveLength(1);
  await waitFor(() => expect(api.callsTo("POST", /archive-all$/)).toHaveLength(1));
  await user.click(log.getByRole("button", { name: "Billing" }));
  expect(location.hash).toBe("#/c/1");
});

it("lets a reply appear that was waited for, says Writing without a time until then, and then offers its Copy", async () => {
  const planning = command({ status: "planning", plan: null, updatedAt: 20_000 });
  await open({ commands: [planning] });
  const log = within(page().getByRole("log"));
  expect(log.getByText("Working")).toBeInTheDocument();
  expect(log.queryByRole("button", { name: "Copy" })).toBeNull();
  act(() => FakeWebSocket.last.push(changeOf(11, "router.command.updated", { command: command({ updatedAt: 21_000 }) })));
  const reply = log.getByText("busy");
  expect(reply.closest(".nc-playing")).not.toBeNull();
  expect(log.getByText("Writing").closest(".t-quiet")).toHaveTextContent(/^Writing$/);
  expect(log.queryByText("Working")).toBeNull();
  await waitFor(() => expect(log.queryByText("Writing")).toBeNull(), { timeout: 4_000 });
  expect(reply).toBeInTheDocument();
  expect(reply.closest(".nc-playing")).toBeNull();
  const copy = log.getByRole("button", { name: "Copy" });
  expect(reply.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(copy.closest(".t-reply")).toContainElement(reply);
  expect(copy.closest(".t-reply")).not.toContainElement(log.getByText("Which project is busy?"));
});

it("shows a reply at once that was there when the page opened", async () => {
  await open({ commands: [command()] });
  const log = within(page().getByRole("log"));
  expect(log.getByText("busy").closest(".nc-playing")).toBeNull();
  expect(log.queryByText("Writing")).toBeNull();
  expect(log.getAllByRole("button", { name: "Copy" })).toHaveLength(1);
});

const resume = () => {
  document.dispatchEvent(new Event("freeze"));
  document.dispatchEvent(new Event("resume"));
};
const acknowledge = (ws: FakeWebSocket) => ws.push(JSON.stringify({ type: "replay.ready", id: 1 }));

it("finishes the active run and skips arrivals before the acknowledgement, then plays the follow-up", async () => {
  const turns = [1, 2, 3].map((id) => command({ id, clientId: String(id), status: "planning", plan: null }));
  await open({ commands: turns });
  const ws = FakeWebSocket.last;
  const reply = (id: number) => ws.push(changeOf(10 + id, "router.command.updated", { command: command({
    id, clientId: String(id), plan: { intent: "answer", reply: `Result ${id}`, actions: [], track: "B" },
  }) }));
  act(() => reply(1));
  expect(page().getByText("Result 1").closest(".nc-playing")).not.toBeNull();
  act(() => {
    resume();
    reply(2);
    acknowledge(ws);
    reply(3);
  });
  expect(page().getByText("Result 1").closest(".nc-playing")).toBeNull();
  expect(page().getByText("Result 2").closest(".nc-playing")).toBeNull();
  expect(page().getByText("Result 3").closest(".nc-playing")).not.toBeNull();
  expect(page().getAllByText("Writing")).toHaveLength(1);
});

it("keeps the draft when the highlighted project disappears before a Send click", async () => {
  const { api, user } = await open();
  await user.type(box(), " 0007{Home}@");
  expect(await page().findByRole("option", { name: "Billing" })).toHaveAttribute("aria-selected", "true");
  act(() => FakeWebSocket.last.push(changeOf(11, "pm.removed", { pmId: 1 })));
  await waitFor(() => expect(page().queryByRole("option")).toBeNull());
  expect(page().getByText("Project unavailable. Choose again.")).toBeInTheDocument();
  expect(page().getByRole("button", { name: "Send" })).toHaveAttribute("aria-disabled", "true");
  await user.click(page().getByRole("button", { name: "Send" }));
  expect(box()).toHaveValue("@ 0007");
  expect(sent(api)).toEqual([]);
  await user.click(page().getByRole("button", { name: "Let Router pick the project" }));
  await user.clear(box());
  await user.type(box(), "Who is free?{Enter}");
  await waitFor(() => expect(sent(api)).toMatchObject([{ text: "Who is free?" }]));
});

it("distinguishes former projects and keeps the recorded computer after disconnection", async () => {
  const sentTo = (pmName: string, pmId: number, deviceId = HERE) => ({
    deviceId, deviceName: "Studio", pmName, pmId, conversationId: pmId, projectId: pmId * 10,
    projectName: "Orders", messageId: 0, ok: true, op: "pm.forward" as const,
  });
  await open({ commands: [command({ status: "dispatched", plan: null, dispatched: [
    sentTo("Sam", 2), sentTo("Kit", 3), sentTo("Kit", 4), sentTo("Pat", 5, TOKYO),
  ] })] });
  const rows = [...document.querySelectorAll(".nc-workers button")].map(row => row.textContent);
  expect(rows).toHaveLength(4);
  expect(new Set(rows).size).toBe(4);
  expect(rows[0]).toContain("Sam — Orders");
  expect(rows[1]).toContain("Kit — Orders");
  expect(rows[3]).toContain("Studio");
});

it("sends to Router, or straight to a project picked with @, which can be taken off again", async () => {
  const { api, user } = await open();
  await user.type(box(), "Who is free?{Enter}");
  await waitFor(() => expect(sent(api)).toHaveLength(1));
  expect(sent(api)[0]).not.toHaveProperty("target");
  expect(box()).toHaveValue("");
  await user.type(box(), "@bil{Enter}");
  expect(page().getByRole("button", { name: "To Billing" })).toBeInTheDocument();
  await user.click(page().getByRole("button", { name: "Let Router pick the project" }));
  expect(page().queryByRole("button", { name: "To Billing" })).toBeNull();
  await user.type(box(), "@bil{Enter}run the tests{Enter}");
  await waitFor(() => expect(sent(api)).toHaveLength(2));
  expect(sent(api)[1]).toMatchObject({ text: "run the tests", target: { pmId: 1, projectId: 10 } });
  expect(page().queryByRole("button", { name: "To Billing" })).toBeNull();
});

it("says what did not arrive and sends the same message again", async () => {
  const { api, user } = await openForPress();
  const answer = api.postRouterCommand;
  api.postRouterCommand = () => ({ status: 502, body: { error: "gone", code: "device_offline" } });
  await user.type(box(), "Who is free?{Enter}");
  expect(await page().findByText(/^Not sent, .* didn’t answer$/)).toBeInTheDocument();
  api.postRouterCommand = answer;
  await press("Try again");
  await waitFor(() => expect(sent(api)).toHaveLength(2));
  expect(sent(api)[1]!.clientId).toBe(sent(api)[0]!.clientId);
  await waitFor(() => expect(page().queryByText(/^Not sent/)).toBeNull());
});

it("puts the words of a refused message back into the box, once", async () => {
  const { api, user } = await open();
  api.postRouterCommand = () => ({ status: 400, body: { error: "Too long for Router", code: "invalid" } });
  await user.type(box(), "Who is free?{Enter}");
  expect(await page().findByText("Not sent. Too long for Router")).toBeInTheDocument();
  expect(box()).toHaveValue("Who is free?");
  expect(page().queryByRole("button", { name: "Try again" })).toBeNull();
  await user.clear(box());
  act(() => FakeWebSocket.last.push(changeOf(11, "router.command.created", { command: command() })));
  expect(await page().findByText("Which project is busy?")).toBeInTheDocument();
  expect(box()).toHaveValue("");
});

it("tries what Router did not finish again, once for each press, and says when even that fails", async () => {
  const failed = command({ status: "failed", error: "It stopped", plan: { intent: "ambiguous", reply: "", actions: [], track: "B", errorRaw: "session_ended" } });
  const { api, user } = await open({ commands: [failed] });
  const retries = () => api.callsTo("POST", /^\/api\/router\/commands\/301\/retry$/);
  let settle: (reply: { status: number; body: unknown }) => void = () => {};
  api.retryRouterCommand = () => new Promise((resolve) => { settle = resolve; });
  await user.click(page().getByRole("button", { name: "Router couldn’t finish this" }));
  expect(page().getByText(/session_ended/)).toBeInTheDocument();
  await user.dblClick(page().getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(retries()).toHaveLength(1));
  expect(page().queryByRole("button", { name: "Try again" })).toBeNull();
  await act(async () => settle({ status: 409, body: { error: "busy", code: "conflict" } }));
  expect(await page().findByText("Couldn’t try again")).toBeInTheDocument();
  await user.click(page().getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(retries()).toHaveLength(2));
});

it("asks for earlier pages, and again after a failure", async () => {
  let isGone = true;
  const { user } = await open({ commands: [command()], commandsHasMore: true }, undefined, (api) => {
    const { fetch } = api;
    api.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).includes("/api/router/commands?")) return fetch(input, init);
      if (isGone) return Response.json({ error: "gone", code: "internal" }, { status: 500 });
      return Response.json({ commands: [command({ id: 7, clientId: "old", inputText: "The first thing", createdAt: 1_000 })], nextCursor: null, hasMore: false });
    });
  });
  expect(await page().findByText("Couldn’t load earlier messages")).toBeInTheDocument();
  isGone = false;
  await user.click(page().getByRole("button", { name: "Try again" }));
  expect(await page().findByText("The first thing")).toBeInTheDocument();
  expect(page().queryByText("Couldn’t load earlier messages")).toBeNull();
});

it("shows Auto, and saves nothing until something else is picked", async () => {
  const { api, user } = await open();
  await user.click(page().getByRole("button", { name: "Model: Auto" }));
  const picker = within(await screen.findByRole("dialog", { name: "Change model" }));
  expect(picker.getByText("Auto")).toBeInTheDocument();
  expect(picker.queryByRole("button", { name: "Save" })).toBeNull();
  expect(api.callsTo("PUT", /settings$/)).toHaveLength(0);
});

it("plays a fresh local answer while the Router host is still replaying the same message id", async () => {
  const sent = command({ status: "dispatched", plan: null, dispatched: [
    { deviceId: HERE, pmId: 1, conversationId: 1, messageId: 40, op: "pm.forward", ok: true },
    { deviceId: TOKYO, pmId: 2, conversationId: 2, messageId: 40, op: "pm.forward", ok: true },
  ] });
  const remote = snapshotOf({ commands: [sent] }, 2, "Payments");
  const request = (conversationId: number) => makeUserMessage({ id: 40, conversationId, status: "processing" });
  const tokyo = new FakeApi({ ...remote, conversations: [{ ...remote.conversations[0]!, messages: [request(2)] }] });
  await open({}, tokyo, waiting(request(1)));
  await waitFor(() => expect(page().getAllByText("Working")).toHaveLength(2));
  const local = FakeWebSocket.instances.find((ws) => !ws.url.includes(TOKYO))!;
  const peer = FakeWebSocket.instances.find((ws) => ws.url.includes(TOKYO))!;
  const reply = (ws: FakeWebSocket, conversationId: number, text: string) => {
    ws.push(changeOf(11, "message.created", { message: makeMessage({ id: 41, conversationId, text }) }));
    ws.push(changeOf(12, "message.updated", { message: makeUserMessage({ id: 40, conversationId, meta: { replyId: 41 } }) }));
  };
  act(() => {
    resume();
    acknowledge(local);
    reply(local, 1, "Local reply");
    reply(peer, 2, "Remote reply");
    peer.push(JSON.stringify({ type: "replay.ready", id: 2 }));
  });
  expect(page().getByText("Local reply").closest(".nc-playing")).not.toBeNull();
  expect(page().getByText("Remote reply").closest(".nc-playing")).toBeNull();
});

it("follows Router to another computer and says when that one is too old or away", async () => {
  const tokyo = new FakeApi(snapshotOf({ commands: [command({ inputText: "Asked in Tokyo" })] }, 2, "Payments"));
  const { user } = await openForPress({}, tokyo);
  expect(await page().findByText("Asked in Tokyo")).toBeInTheDocument();
  tokyo.postRouterCommand = () => ({ status: 403, body: { error: "forbidden", code: "forbidden_peer" } });
  await user.type(box(), "Who is free?{Enter}");
  expect(await page().findByText(/^Not sent\./)).toBeInTheDocument();
  expect(box()).toHaveValue("Who is free?");
  await press("Dismiss");
  expect(await page().findByText("Update Bellwood on Tokyo to share Router")).toBeInTheDocument();
});

it("turns what Router may use on and off, and takes a switch back when it was not saved", async () => {
  const { api, user } = await open({}, undefined, (fake) => {
    fake.capabilityRouter = { ...fake.capabilityRouter, overrides: { "skill:design:critique": true } };
  });
  await user.click(page().getByRole("button", { name: "Capabilities" }));
  const menu = within(await screen.findByRole("dialog", { name: "Capabilities" }));
  const design = await menu.findByRole("switch", { name: "design" });
  expect(design).not.toBeChecked();
  expect(menu.getByText("1/2")).toBeInTheDocument();
  await user.click(design);
  await waitFor(() => expect(design).toBeChecked());
  expect(menu.queryByText("1/2")).toBeNull();

  const server = menu.getByRole("switch", { name: "playwright" });
  expect(server).not.toBeChecked();
  api.patchCapabilities = () => ({ status: 500, body: { error: "The disk is full" } });
  await user.click(menu.getByText("playwright"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t save the change");
  await waitFor(() => expect(server).not.toBeChecked());

  await user.click(menu.getByRole("button", { name: "Open in Settings" }));
  await waitFor(() => expect(location.hash).toBe("#/settings/capabilities"));
  expect(screen.queryByRole("dialog", { name: "Capabilities" })).toBeNull();
});

it("offers to read the capabilities again when that failed", async () => {
  let isBroken = true;
  const { user } = await open({}, undefined, (fake) => {
    const read = fake.getCapabilities;
    fake.getCapabilities = (scope, refresh) => (isBroken ? { status: 500, body: { error: "The scan broke" } } : read(scope, refresh));
  });
  await user.click(page().getByRole("button", { name: "Capabilities" }));
  const menu = within(await screen.findByRole("dialog", { name: "Capabilities" }));
  expect(await menu.findByText("Couldn’t load capabilities", {}, { timeout: 5_000 })).toBeInTheDocument();
  isBroken = false;
  await user.click(menu.getByRole("button", { name: "Try again" }));
  expect(await menu.findByRole("switch", { name: "playwright" })).toBeInTheDocument();
});

const ask = (id: number, text: string, meta: Partial<Message["meta"]> = {}) =>
  makeMessage({ id, conversationId: 1, sender: "agent", text, createdAt: id * 1_000, meta: { needsUser: true, ...meta }, dedupeKey: `ask:1:${id}` });
const waiting = (...messages: Message[]) => (api: FakeApi) => {
  const { conversations, router: _none, ...rest } = snapshotOf();
  api.state = () => ({ status: 200, body: makeSnapshot({ ...rest, conversations: [{ ...conversations[0]!, messages }] }) });
};
const billing = () => within(page().getByRole("region", { name: "Billing" }));
/** The ledger keeps an item for each question. */
const itemOf = (askId: number) => 100_000 + askId;
/** The same, from a computer that lists what waits. */
const listed = (...questions: Message[]) => (api: FakeApi) => {
  const items = questions.map(({ id, text, createdAt, meta }): RouterDecisionItem => ({
    id: itemOf(id), kind: "decision", status: "pending", pmId: 1, projectId: 10, conversationId: 1, question: text, context: "", options: (meta?.["options"] as string[] | undefined) ?? [], askMessageId: id, resolution: null, createdAt, updatedAt: createdAt,
  }));
  const waitingCoverage = { version: 1, decisionsTruncated: false, sandboxTruncated: false, appTruncated: false, serverNow: Date.now() } as const;
  api.state = () => ({ status: 200, body: { ...snapshotOf({ items }), conversations: [{ ...snapshotOf().conversations[0]!, messages: questions }], waitingCoverage } });
  const cards = items.map((item) => ({ origin: "decision" as const, itemId: item.id, askMessageId: item.askMessageId, question: item.question, createdAt: item.createdAt, item }));
  api.waitingCards = () => ({ status: 200, body: { cards, next: null, seq: 10, serverNow: Date.now() } });
};
const answersTo = (api: FakeApi, id: number) => api.callsTo("POST", new RegExp(`^/api/router/items/${itemOf(id)}/resolve$`));

it.each(["mouse", "touch", "keys"])("holds a reply above a card during %s input", async (input) => {
  const { api } = await open({}, undefined, waiting(ask(41, "Replay?", { options: ["Replay", "Skip"] })));
  const button = await billing().findByRole("button", { name: /Skip$/ });
  act(() => FakeWebSocket.last.push(changeOf(11, "router.command.created", { command: command({ status: "planning", plan: null }) })));
  expect(page().getByText("Which project is busy?")).toBeInTheDocument();
  if (input === "keys") {
    fireEvent.keyDown(box(), { key: "Tab" });
    act(() => button.focus());
  } else if (input === "touch") fireEvent.pointerDown(button, { pointerType: "touch", pointerId: 2 });
  else fireEvent.pointerOver(button, { pointerType: "mouse" });
  act(() => {
    resume();
    FakeWebSocket.last.push(changeOf(12, "router.command.updated", { command: command() }));
    acknowledge(FakeWebSocket.last);
  });
  expect(page().queryByText("busy")).toBeNull();
  if (input === "keys") expect(button).toHaveFocus();
  if (input === "keys") act(() => box().focus());
  else if (input === "touch") {
    fireEvent.pointerUp(button, { pointerType: "touch", pointerId: 2 });
    expect(page().queryByText("busy")).toBeNull();
  } else fireEvent.pointerMove(box(), { pointerType: "mouse" });
  expect((await page().findByText("busy")).closest(".nc-playing")).toBeNull();
  expect(answersTo(api, 41)).toHaveLength(0);
});

it.each(["live", "in window", "unseen", "replay", "changed", "interrupted"])("tracks a forwarded reply when a snapshot drops the waiting request (%s)", async (source) => {
  const arrivals = vi.spyOn(ReplyPlayer.prototype, "arrive");
  const sent = command({ status: "dispatched", plan: null, dispatched: [
    { deviceId: "", pmId: 1, conversationId: 1, messageId: 40, op: "pm.forward", ok: true },
  ] });
  const snapshot = snapshotOf({ commands: [sent] });
  const request = makeUserMessage({ id: 40, status: "processing" });
  const reply = makeMessage({ id: 41, text: "Project result" });
  const initial = { ...snapshot, conversations: [{ ...snapshot.conversations[0]!, messages: [request] }] };
  const { api } = await open({}, undefined, (api) => { api.state = () => ({ status: 200, body: initial }); });
  expect(page().getByText("Working")).toBeInTheDocument();
  const messages = [makeMessage({ id: 42 })];
  if (source === "in window") messages.unshift(reply);
  api.state = () => ({ status: 200, body: { ...snapshot, seq: 12, conversations: [{ ...snapshot.conversations[0]!, messages, hasMore: true }] } });
  const lookup = vi.fn(() => Response.json({ request: makeUserMessage({ id: 40, meta: { replyId: 41 } }), reply }));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith("/api/messages/40/turn-reply")) return api.fetch(input, init);
    if (source === "interrupted") resume();
    return lookup();
  });
  const ws = FakeWebSocket.last;
  act(() => {
    ws.push({ type: "resync" });
    if (source !== "replay") acknowledge(ws);
    if (source !== "unseen") ws.push(changeOf(11, "message.created", { message: source === "changed" ? { ...reply, text: "Other" } : reply }));
    if (source === "replay") acknowledge(ws);
  });
  await page().findByText("Project result");
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(arrivals.mock.calls.filter(([, parts]) => parts.includes(reply.text))).toHaveLength(source === "live" || source === "in window" ? 1 : 0);
});

it.each([true, false])("keeps the source of an independently updated project reply while held (replay %s)", async (replay) => {
  const request = makeUserMessage({ id: 40, status: "processing" });
  await open({}, undefined, waiting(request, ask(41, "Replay?", { options: ["Replay", "Skip"] })));
  const button = await billing().findByRole("button", { name: /Skip$/ });
  const sent = command({ status: "dispatched", plan: null, dispatched: [
    { deviceId: "", pmId: 1, conversationId: 1, messageId: 40, op: "pm.forward", ok: true },
  ] });
  const ws = FakeWebSocket.last;
  act(() => ws.push(changeOf(11, "router.command.created", { command: sent })));
  expect(page().getByText("Working")).toBeInTheDocument();
  fireEvent.pointerOver(button, { pointerType: "mouse" });
  act(() => {
    resume();
    if (!replay) acknowledge(ws);
    ws.push(changeOf(12, "message.created", { message: makeMessage({ id: 42, text: "Project result" }) }));
    if (replay) acknowledge(ws);
    ws.push(changeOf(13, "message.updated", { message: makeUserMessage({ id: 40, meta: { replyId: 42 } }) }));
  });
  expect(page().queryByText("Project result")).toBeNull();
  fireEvent.pointerMove(box(), { pointerType: "mouse" });
  expect(page().getByText("Project result").closest(".nc-playing") === null).toBe(replay);
});

it("answers a question on its card, keeps it when that fails and sends the same answer again", async () => {
  const { api } = await openForPress({}, undefined, waiting(ask(41, "Replay the old callbacks?\n\nThey failed **last night**.", { options: ["Replay (Recommended)", "Skip"] }), ask(42, "Close the ticket?", { options: ["Yes", "No"] })));
  const good = api.resolveRouterItem;
  api.resolveRouterItem = () => ({ status: 403, body: { error: "No", code: "forbidden" } });
  await page().findByRole("group", { name: "Waiting for you" });
  expect(await billing().findByText("Replay the old callbacks?")).toBeInTheDocument();
  expect(billing().getByText("last night").tagName).toBe("STRONG");
  expect(billing().getByText("1 / 2")).toBeInTheDocument();
  expect(page().queryByText("All clear")).toBeNull();
  const pressAtBoundary = async (name: string | RegExp, sentBefore: number) => {
    const button = await page().findByRole("button", { name });
    vi.advanceTimersByTime(499);
    await pointerClick(button);
    expect(answersTo(api, 41)).toHaveLength(sentBefore);
    vi.advanceTimersByTime(1);
    await pointerClick(button);
  };
  await pressAtBoundary(/Skip$/, 0);
  expect(await billing().findByText(/^Not sent\./)).toBeInTheDocument();
  expect(answersTo(api, 41)).toHaveLength(1);
  const first = answersTo(api, 41)[0]!.body;
  expect(first).toMatchObject({ optionIndex: 1, clientId: expect.stringMatching(/\S/) });
  api.resolveRouterItem = good;
  await pressAtBoundary("Try again", 1);
  await waitFor(() => expect(answersTo(api, 41)).toHaveLength(2));
  expect(answersTo(api, 41)[1]!.body).toEqual(first);
  expect(answersTo(api, 42)).toHaveLength(0);
});

it("answers with the option that was pressed, also when two would read the same without their mark", async () => {
  const { api } = await openForPress({}, undefined, waiting(ask(41, "Replay them?", { options: ["Yes (Recommended)", "Yes"] })));
  await page().findByText("Replay them?");
  await press(/BYes$/);
  await waitFor(() => expect(answersTo(api, 41)).toHaveLength(1));
  expect(answersTo(api, 41)[0]!.body).toMatchObject({ optionIndex: 1 });
});

it("pages through the questions of one project", async () => {
  const { api } = await openForPress({}, undefined, waiting(ask(41, "Replay them?", { options: ["Replay", "Skip"] }), ask(42, "Close the ticket?", { options: ["Yes", "No"] })));
  await page().findByText("1 / 2");
  await press("Next question");
  expect(billing().getByText("Close the ticket?")).toBeInTheDocument();
  expect(billing().getByText("2 / 2")).toBeInTheDocument();
  await press(/Yes$/);
  await waitFor(() => expect(answersTo(api, 42)).toHaveLength(1));
  expect(answersTo(api, 41)).toHaveLength(0);
});

it("sends you to the project when a question has nothing to choose from", async () => {
  await openForPress({}, undefined, waiting(ask(41, "Which name should the report have?")));
  await press("Reply in Billing");
  expect(location.hash).toBe("#/c/1");
});

it("replies to the question that was picked, also when all were closed, while the name only opens the project", async () => {
  const questions = [ask(41, "Which name should the report have?"), ask(42, "And which color?")];
  const { user } = await openForPress({}, undefined, listed(...questions));
  const chat = () => screen.findByRole("group", { name: "Question" });
  await user.click(await billing().findByRole("button", { name: "Billing" }));
  expect(await chat()).toHaveTextContent("Which name should the report have?");
  await pressInChat("Not now");
  await waitFor(() => expect(screen.queryByRole("group", { name: "Question" })).toBeNull());
  await act(async () => { location.hash = "#/router"; });
  await page().findByText("1 / 2");
  await press("Next question");
  await press("Reply in Billing");
  expect(location.hash).toBe("#/c/1");
  expect(await chat()).toHaveTextContent("And which color?");
  expect(screen.getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", "Reply to this question");
});

async function failFileAnswer(status: number) {
  const { api, user } = await openForPress({}, undefined, listed(ask(41, "Which rates do we use?", { options: ["Old", "New"] })));
  const good = api.resolveRouterItem;
  api.resolveRouterItem = () => ({ status, body: { error: "No", code: "forbidden" } });
  await user.click(await billing().findByRole("button", { name: "Billing" }));
  const failed = () => waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/^Not sent/));
  await screen.findByRole("group", { name: "Question" });
  await pressInChat("Add files");
  await user.upload(screen.getByLabelText("Choose files"), new File(["one"], "rates.txt"));
  await pressInChat("Reply");
  await failed();
  return { api, user, good, failed };
}

it.each([
  ["was refused, with new uploads from its own box", 403, "Reply in Billing", 2],
  ["may still have arrived, exactly as it was", 502, "Try again", 1],
])("tries an answer with a file again that %s", async (_, status, action, uploads) => {
  const { api, good, failed } = await failFileAnswer(status);
  await act(async () => { location.hash = "#/router"; });
  await page().findByRole("button", { name: action });
  expect(billing().getAllByRole("button").map((one) => one.textContent)).toEqual(["Billing", action, ...(status === 403 ? [""] : [])]);
  api.resolveRouterItem = good;
  await press(action);
  if (status === 403) {
    await failed();
    expect(answersTo(api, 41)).toHaveLength(1);
    await pressInChat("Try again");
  }
  await waitFor(() => expect(answersTo(api, 41)).toHaveLength(2));
  const [first, second] = answersTo(api, 41).map(({ body }) => body as { note: string });
  expect(api.uploads).toHaveLength(uploads);
  if (status === 502) return expect(second).toEqual(first);
  expect([first!.note, second!.note]).toEqual([expect.stringContaining("/0000000000000001/rates.txt"), expect.stringContaining("/0000000000000002/rates.txt")]);
});

it("sends nothing of a refused answer again once its file left the box, only what is written there by then", async () => {
  const { api, user, good } = await failFileAnswer(403);
  const keys = Object.keys(cardAnswers.store.getState());
  expect(keys).toHaveLength(1);
  api.resolveRouterItem = good;
  await user.click(screen.getByRole("button", { name: "Remove rates.txt" }));
  expect(screen.getByRole("alert")).toHaveTextContent(/^Not sent/);
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  act(() => cardAnswers.retry(keys[0]!));
  expect(answersTo(api, 41)).toHaveLength(1);
  await user.type(screen.getByRole("textbox", { name: "Message" }), "The old ones");
  await pressInChat("Try again");
  await waitFor(() => expect(answersTo(api, 41)).toHaveLength(2));
  expect([answersTo(api, 41)[1]!.body, api.uploads.length]).toEqual([expect.objectContaining({ note: "The old ones" }), 1]);
});

it("asks to allow or deny a permission with all that was said about it", async () => {
  const { api } = await openForPress({}, undefined, waiting(ask(41, "Worker #3 (Build)\nReads **every** file", { sandboxApprovalRef: { approvalId: 11, workerId: 3 } })));
  expect(await page().findByText("Run this without the sandbox?")).toBeInTheDocument();
  expect(billing().getByText("Reads **every** file")).toBeInTheDocument();
  await press("Deny");
  await waitFor(() => expect(api.callsTo("POST", /^\/api\/sandbox-approvals\/11\/decide$/)).toMatchObject([{ body: { decision: "reject" } }]));
});

it("shows a file that came with a question once", async () => {
  const copy = { id: "0123456789abcdef", name: "notes.pdf", mime: "application/pdf", size: 12, href: "/tmp/notes.pdf" };
  await open({}, undefined, waiting(ask(41, "Is this right?", {
    options: ["Yes", "No"], files: [{ ...copy, path: copy.href, status: "saved", mtime: null }], deliverables: [{ ...copy, label: "Notes", origin: null }],
  })));
  expect(await billing().findAllByText("notes.pdf")).toHaveLength(1);
});

it("keeps the questions of a computer that went away, and takes no answer to them", async () => {
  const { conversations, router: _none, ...rest } = snapshotOf({}, 2, "Payments");
  const tokyo = new FakeApi(makeSnapshot({ ...rest, conversations: [{ ...conversations[0]!, messages: [{ ...ask(41, "Replay them?", { options: ["Replay", "Skip"] }), conversationId: 2 }] }] }));
  await open({}, tokyo);
  const payments = () => within(page().getByRole("region", { name: "Payments" }));
  expect(await payments().findByRole("button", { name: /Skip$/ })).not.toHaveAttribute("aria-disabled");
  const socket = FakeWebSocket.instances.find(({ url }) => url.includes(TOKYO))!;
  isTokyoOnline = false;
  vi.useFakeTimers({ shouldAdvanceTime: true });
  act(() => socket.drop());
  await waitFor(() => expect(payments().getByRole("button", { name: /Skip$/ })).toHaveAttribute("aria-disabled", "true"));
  await act(() => vi.advanceTimersByTimeAsync(OFFLINE_AFTER_MS + 1_000));
  await waitFor(() => expect(payments().getByText("Offline")).toBeInTheDocument());
  expect(payments().getByText("Replay them?")).toBeInTheDocument();
  await press(/Skip$/);
  expect(tokyo.callsTo("POST", /resolve$|answer$/)).toHaveLength(0);
});
