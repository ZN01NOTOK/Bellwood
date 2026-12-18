import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceInfo, StateSnapshot } from "../shared/index.ts";
import { App } from "./App.tsx";
import {
  FakeApi,
  FakeWebSocket,
  installFakeWebSocket,
  makeConvSnapshot,
  makeMessage,
  makePm,
  makeSession,
  makeSnapshot,
  makeUserMessage,
  makeWorkerConversation,
  makeWorkerLine,
} from "./test-utils.ts";

const SELF = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d";
const SELF_INFO: DeviceInfo = { id: SELF, name: "Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null };
const NOTES = { id: "0000000000000001", name: "notes.md", path: "/tmp/notes.md", size: 12, mime: "text/markdown" };

let api: FakeApi;
let release: (pmId: number) => void;

function snapshot(archived: boolean): StateSnapshot {
  const returned = makeWorkerLine({ id: 20, conversationId: 1, status: "replied", line: {
    event: "side_chat_returned", workerId: 4, workerConversationId: 40, title: "Layout options", readonly: true,
  } });
  return makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "阿青", archivedAt: archived ? 1_000 : null })],
    conversations: [
      makeConvSnapshot([makeMessage({ id: 1, conversationId: 1, text: "派个 Worker 修 X" }), returned], { conversation: { id: 1, pmId: 1, title: "小林" } }),
      makeConvSnapshot([
        makeUserMessage({ id: 2, conversationId: 2, text: "看看这份", meta: { attachments: [NOTES] } }),
        makeWorkerLine({ id: 3, conversationId: 2, status: "replied", line: { event: "report", workerId: 5, workerConversationId: 50, title: "旧活" } }),
      ], { conversation: { id: 2, pmId: 2, title: "阿青" } }),
      makeConvSnapshot([makeMessage({ id: 10, conversationId: 30, sender: "pm", sessionId: null, text: "任务：修 X" })], { conversation: makeWorkerConversation() }),
    ],
    sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }), ...archived ? [] : [makeSession({ sessionId: 2, conversationId: 2, pmId: 2 })]],
  });
}

async function boot(hash: string, { archived = false, listSelf = false } = {}) {
  window.location.hash = hash;
  api = new FakeApi(snapshot(archived));
  api.lookup = (query) => new Promise((resolve) => {
    const ids = query.get("ids");
    release = (pmId) => resolve({ status: 200, body: { conversations: ids === "40" ? [{
      ...makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 40, pmId, title: "Layout options" }) }), workerKind: "side_chat" as const,
    }] : ids === "50" ? [makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 50, pmId, title: "旧活" }) })] : [], sessions: [] } });
  });
  api.install();
  if (listSelf) {
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      new URL(String(input), "http://127.0.0.1:1").pathname === "/api/devices" ? Promise.resolve(Response.json({ devices: [SELF_INFO] })) : api.fetch(input, init));
  }
  installFakeWebSocket();
  render(<App />);
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
}

const main = () => screen.getByRole("main");
const lookedUp = () => waitFor(() => expect(api.calls.some((c) => c.path === "/api/conversations/lookup")).toBe(true));
const placeholder = (name: string) => expect.stringContaining(name);

async function inLookup() {
  await waitFor(() => expect(window.location.hash).toBe("#/w/50"));
  await lookedUp();
  expect(await within(main()).findByText("Loading project…")).toBeInTheDocument();
  expect(within(main()).queryByRole("textbox", { name: "Message" })).toBeNull();
}

async function browserBackToStart() {
  act(() => window.history.back());
  await waitFor(() => expect(window.location.hash).toBe("#/c/1"));
  expect(within(main()).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", placeholder("小林"));
}

/** Reaches `page` as its own history entry after the start page, the way a typed or pasted address does. */
async function visit(page: string) {
  await waitFor(() => expect(within(main()).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", placeholder("小林")));
  act(() => { window.location.hash = page; });
  await waitFor(() => expect(within(main()).getByRole("heading", { name: "阿青" })).toBeInTheDocument());
}

async function openSideChatFromWorker() {
  await boot("#/w/30");
  await screen.findByRole("complementary", { name: "修 X" });
  await userEvent.setup().click(await within(main()).findByRole("button", { name: /Layout options/ }));
  await waitFor(() => expect(window.location.hash).toBe("#/w/40"));
  await lookedUp();
  expect(await within(main()).findByText("Loading project…")).toBeInTheDocument();
  expect(within(main()).queryByRole("textbox", { name: "Message" })).toBeNull();
}

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  window.history.replaceState(null, "", window.location.pathname);
  vi.restoreAllMocks();
});

describe("Worker panel return while its owning PM is unknown", () => {
  it.each(["Back", "Close work panel"])("%s during the side chat lookup returns to the Worker it was opened from", async (name) => {
    await openSideChatFromWorker();
    await userEvent.setup().click(screen.getByRole("button", { name }));
    await waitFor(() => expect(window.location.hash).toBe("#/w/30"));
    expect(await screen.findByRole("complementary", { name: "修 X" })).toBeInTheDocument();
    expect(within(main()).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", expect.stringContaining("小林"));
  });

  it("after the lookup confirms the same PM, Back returns to the original Worker", async () => {
    await openSideChatFromWorker();
    act(() => release(1));
    await waitFor(() => expect(within(main()).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", expect.stringContaining("小林")));
    await userEvent.setup().click(await screen.findByRole("button", { name: "Back to previous panel" }));
    await waitFor(() => expect(window.location.hash).toBe("#/w/30"));
    expect(await screen.findByRole("complementary", { name: "修 X" })).toBeInTheDocument();
  });

  it("after the lookup finds another PM, Back never returns to the first PM's Worker", async () => {
    await openSideChatFromWorker();
    act(() => release(2));
    await waitFor(() => expect(within(main()).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", expect.stringContaining("阿青")));
    await userEvent.setup().click(await screen.findByRole("button", { name: "Back to previous panel" }));
    await waitFor(() => expect(window.location.hash).toBe("#/c/2"));
    expect(within(main()).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", expect.stringContaining("阿青"));
  });

  it("a direct link with no in-app origin falls back to the Router during the lookup", async () => {
    await boot("#/w/40");
    await lookedUp();
    expect(await within(main()).findByText("Loading project…")).toBeInTheDocument();
    expect(within(main()).queryByRole("textbox", { name: "Message" })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(window.location.hash).toMatch(/^(#\/router)?$/));
    expect(within(main()).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", expect.stringContaining("Router"));
  });
});

describe("Old Worker opened from a PM page while its owning PM is unknown", () => {
  async function openOldWorker(from: "document" | "work panel") {
    await boot("#/c/2");
    const user = userEvent.setup();
    if (from === "document") {
      await user.click(within(await within(main()).findByRole("list", { name: "Attachments" })).getByRole("button", { name: /notes\.md/ }));
      await screen.findByRole("complementary", { name: "notes.md" });
    } else {
      await user.click(await screen.findByRole("button", { name: "Show work panel" }));
      await screen.findByRole("tab", { name: /Active/ });
    }
    await user.click(within(main()).getByRole("button", { name: /旧活/ }));
    await waitFor(() => expect(window.location.hash).toBe("#/w/50"));
    await lookedUp();
    expect(await within(main()).findByText("Loading project…")).toBeInTheDocument();
    expect(within(main()).queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "notes.md" })).toBeNull();
    return user;
  }

  it("Back returns to the PM page with its document still open, and a late lookup keeps it", async () => {
    const user = await openOldWorker("document");
    await user.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(window.location.hash).toBe("#/c/2"));
    expect(await screen.findByRole("complementary", { name: "notes.md" })).toBeInTheDocument();
    expect(within(main()).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", expect.stringContaining("阿青"));
    await act(async () => release(2));
    expect(window.location.hash).toBe("#/c/2");
    expect(screen.getByRole("complementary", { name: "notes.md" })).toBeInTheDocument();
  });

  it("Back reopens the work panel of the PM it was opened from", async () => {
    const user = await openOldWorker("work panel");
    await user.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(window.location.hash).toBe("#/c/2"));
    expect(await screen.findByRole("tab", { name: /Active/ })).toBeInTheDocument();
    expect(within(main()).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", expect.stringContaining("阿青"));
  });

  it.each(["document", "work panel"] as const)("Close from a %s returns to the PM page with the panel closed", async (from) => {
    const user = await openOldWorker(from);
    await user.click(screen.getByRole("button", { name: "Close work panel" }));
    await waitFor(() => expect(window.location.hash).toBe("#/c/2"));
    expect(within(main()).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", expect.stringContaining("阿青"));
    expect(screen.queryByRole("complementary", { name: "notes.md" })).toBeNull();
    expect(screen.queryByRole("tab", { name: /Active/ })).toBeNull();
  });
});

describe("Old Worker opened from the Completed tab while its owning PM is unknown", () => {
  const OLD = { kind: "worker" as const, conversationId: 50, workerId: 5, title: "旧活", outcome: "done" as const, finishedAt: Date.now(), prUrl: null };
  async function openCompleted() {
    await boot("#/c/1");
    api.completedWork = () => ({ status: 200, body: { items: [OLD], total: 1, next: null } });
    const user = userEvent.setup();
    await user.click((await screen.findAllByRole("button", { name: /阿青/ }))[0]!);
    await waitFor(() => expect(window.location.hash).toBe("#/c/2"));
    await user.click(await screen.findByRole("button", { name: "Show work panel" }));
    await user.click(await screen.findByRole("tab", { name: /Completed/ }));
    return user;
  }

  async function backToCompleted(user: ReturnType<typeof userEvent.setup>, name = "Back") {
    await user.click(screen.getByRole("button", { name }));
    await waitFor(() => expect(window.location.hash).toBe("#/c/2"));
    await waitFor(() => expect(screen.getByRole("tab", { name: /Completed/ })).toHaveAttribute("aria-selected", "true"));
    expect(within(main()).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", placeholder("阿青"));
  }

  it("a Completed row: app Back restores Completed on the same history entry, then browser Back reaches the start page", async () => {
    const user = await openCompleted();
    const row = await screen.findByRole("tabpanel");
    await user.click(await within(row).findByRole("button", { name: /旧活/ }));
    await inLookup();
    await backToCompleted(user);
    await act(async () => release(2));
    expect(window.location.hash).toBe("#/c/2");
    expect(screen.getByRole("tab", { name: /Completed/ })).toHaveAttribute("aria-selected", "true");
    await browserBackToStart();
  });

  it("a conversation link with Completed open: app Back restores Completed without pushing a new entry", async () => {
    const user = await openCompleted();
    await user.click(within(main()).getByRole("button", { name: /旧活/ }));
    await inLookup();
    await backToCompleted(user);
    await browserBackToStart();
  });

  it("after the lookup confirms the owner, a generic Back also reuses the entry it came from", async () => {
    const user = await openCompleted();
    await user.click(within(await screen.findByRole("tabpanel")).getByRole("button", { name: /旧活/ }));
    await inLookup();
    act(() => release(2));
    await waitFor(() => expect(within(main()).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", placeholder("阿青")));
    expect(screen.queryByRole("button", { name: /^Back to / })).toBeNull();
    await backToCompleted(user);
    await browserBackToStart();
  });

  it("Close during the lookup still returns to the PM page with the panel closed", async () => {
    const user = await openCompleted();
    await user.click(within(await screen.findByRole("tabpanel")).getByRole("button", { name: /旧活/ }));
    await inLookup();
    await user.click(screen.getByRole("button", { name: "Close work panel" }));
    await waitFor(() => expect(window.location.hash).toBe("#/c/2"));
    expect(screen.queryByRole("tab", { name: /Completed/ })).toBeNull();
    await browserBackToStart();
  });
});

describe("Old Worker opened from an archived project's Completed tab while its owner is unknown", () => {
  const OLD = { kind: "worker" as const, conversationId: 50, workerId: 5, title: "旧活", outcome: "done" as const, finishedAt: Date.now(), prUrl: null };

  it.each([["a short", "#/c/2"], ["an explicit own-computer", `#/d/${SELF}/c/2`]])(
    "%s address: app Back restores Completed on the same entry and keeps the project read-only, then browser Back reaches the start page",
    async (_, page) => {
      await boot("#/c/1", { archived: true, listSelf: true });
      api.completedWork = () => ({ status: 200, body: { items: [OLD], total: 1, next: null } });
      await visit(page);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Show work panel" }));
      await user.click(await screen.findByRole("tab", { name: /Completed/ }));
      await user.click(await within(await screen.findByRole("tabpanel")).findByRole("button", { name: /旧活/ }));
      await inLookup();
      await user.click(screen.getByRole("button", { name: "Back" }));
      await waitFor(() => expect(window.location.hash).toBe(page));
      await waitFor(() => expect(screen.getByRole("tab", { name: /Completed/ })).toHaveAttribute("aria-selected", "true"));
      expect(within(main()).getByText("Archived")).toBeInTheDocument();
      expect(within(main()).queryByRole("textbox", { name: "Message" })).toBeNull();
      expect(within(main()).queryByRole("button", { name: "Side chat" })).toBeNull();
      await act(async () => release(2));
      expect(window.location.hash).toBe(page);
      expect(screen.getByRole("tab", { name: /Completed/ })).toHaveAttribute("aria-selected", "true");
      await browserBackToStart();
    },
  );
});

describe("Old Worker opened from an explicit own-computer address while its owner is unknown", () => {
  const PAGE = `#/d/${SELF}/c/2`;

  async function openFromDocument() {
    await boot("#/c/1", { listSelf: true });
    await visit(PAGE);
    const user = userEvent.setup();
    await user.click(within(await within(main()).findByRole("list", { name: "Attachments" })).getByRole("button", { name: /notes\.md/ }));
    await screen.findByRole("complementary", { name: "notes.md" });
    await user.click(within(main()).getByRole("button", { name: /旧活/ }));
    await inLookup();
    return user;
  }

  async function backToDocument(user: ReturnType<typeof userEvent.setup>, name: string) {
    await user.click(await screen.findByRole("button", { name }));
    await waitFor(() => expect(window.location.hash).toBe(PAGE));
    expect(await screen.findByRole("complementary", { name: "notes.md" })).toBeInTheDocument();
    expect(within(main()).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", placeholder("阿青"));
  }

  it("app Back reuses the original visit with its URL and document, then browser Back reaches the start page", async () => {
    const user = await openFromDocument();
    await backToDocument(user, "Back");
    await act(async () => release(2));
    expect(window.location.hash).toBe(PAGE);
    expect(screen.getByRole("complementary", { name: "notes.md" })).toBeInTheDocument();
    await browserBackToStart();
  });

  it("after the lookup confirms the owner, a generic Back also reuses the original visit", async () => {
    const user = await openFromDocument();
    act(() => release(2));
    await waitFor(() => expect(within(main()).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", placeholder("阿青")));
    expect(screen.queryByRole("button", { name: /^Back to / })).toBeNull();
    await backToDocument(user, "Back");
    await browserBackToStart();
  });
});
