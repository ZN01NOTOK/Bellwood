import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import {
  FakeApi,
  FakeWebSocket,
  installFakeWebSocket,
  makeConvSnapshot,
  makeFolder,
  makePm,
  makeProject,
  makeSession,
  makeSnapshot,
  makeUserMessage,
  makeWorkerConversation,
  makeWorkerLine,
} from "./test-utils.ts";

const WORKER = 50;

function snapshot() {
  return makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "阿青" })],
    projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 }), makeProject({ id: 2, pmId: 2, conversationId: 2 })],
    folders: [makeFolder({ projectId: 1 }), makeFolder({ id: 2, projectId: 2 })],
    conversations: [
      makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1, text: "hi", createdAt: 9_000 })], { conversation: { id: 1, pmId: 1, title: "小林" } }),
      makeConvSnapshot(
        [makeWorkerLine({ id: 11, conversationId: 2, createdAt: 6_000, line: { workerId: 9, workerConversationId: WORKER, title: "Review crawler plan", event: "report", status: "done" } })],
        { conversation: { id: 2, pmId: 2, title: "阿青" } },
      ),
    ],
    sessions: [makeSession({ sessionId: 10, conversationId: 1, pmId: 1 }), makeSession({ sessionId: 20, conversationId: 2, pmId: 2 })],
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function boot(lookup: (gate: Promise<void>) => FakeApi["lookup"], hash = "#/c/2") {
  await import("./next/index.tsx");
  const gate = deferred();
  window.history.replaceState(null, "", `/${hash}`);
  const api = new FakeApi(snapshot());
  api.lookup = lookup(gate.promise);
  api.install();
  installFakeWebSocket();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  return { api, release: gate.resolve };
}

const found = (gate: Promise<void>): FakeApi["lookup"] => async () => {
  await gate;
  return {
    status: 200,
    body: { conversations: [makeConvSnapshot([], { workerId: 9, conversation: makeWorkerConversation({ id: WORKER, pmId: 2, title: "Review crawler plan" }) })], sessions: [] },
  };
};
const failed = (gate: Promise<void>): FakeApi["lookup"] => async () => {
  await gate;
  return { status: 503, body: { error: "down" } };
};

const composer = () => within(screen.getByRole("region", { name: "阿青" })).getByRole("textbox", { name: "Message" });

async function openFilesThenWorker(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Files" }));
  const files = await screen.findByRole("region", { name: "Files" });
  await user.click(within(screen.getByRole("region", { name: "阿青" })).getByRole("button", { name: /Review crawler plan/ }));
  await waitFor(() => expect(window.location.hash).toBe(`#/w/${WORKER}`));
  return files;
}

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a Worker opened from the project files", () => {
  it.each([
    ["Back before the lookup answers, then it answers", found, false],
    ["Back before the lookup fails, then it fails", failed, false],
    ["Back after the lookup answers", found, true],
    ["Back after the lookup fails", failed, true],
  ] as const)("keeps the same PM and the same Files panel: %s", async (_case, lookup, settleFirst) => {
    const user = userEvent.setup();
    const { api, release } = await boot(lookup);
    const files = await openFilesThenWorker(user);
    expect(composer()).toHaveAttribute("placeholder", expect.stringContaining("阿青"));
    if (settleFirst) {
      await act(async () => { release(); });
      await waitFor(() => expect(api.callsTo("GET", /^\/api\/conversations\/lookup$/)).toHaveLength(1));
    }
    expect(composer()).toHaveAttribute("placeholder", expect.stringContaining("阿青"));
    await user.click(await screen.findByRole("tab", { name: "Files" }));
    await waitFor(() => expect(window.location.hash).toBe("#/pm/2/files"));
    if (!settleFirst) await act(async () => { release(); });
    expect(window.location.hash).toBe("#/pm/2/files");
    expect(await screen.findByRole("region", { name: "Files" })).toHaveTextContent(files.textContent!);
    expect(composer()).toHaveAttribute("placeholder", expect.stringContaining("阿青"));
    expect(api.callsTo("POST", /\/messages$/)).toHaveLength(0);
  });
});

const missing = (gate: Promise<void>): FakeApi["lookup"] => async () => {
  await gate;
  return { status: 200, body: { conversations: [], sessions: [] } };
};
const mainComposer = () => {
  const chat = screen.queryByRole("region", { name: /^(阿青|小林|Router)$/ });
  return chat && within(chat).queryByRole("textbox", { name: "Message" });
};
const messagePosts = (api: FakeApi) => api.callsTo("POST", /\/messages$/).map((c) => c.path);

it.each(["#/pm/999/files", "#/w/1"])("repairs an invalid desktop detail %s without selecting another PM", async (hash) => {
  const { api } = await boot(found, hash);
  await waitFor(() => expect(window.location.hash).toBe("#/router"));
  expect(mainComposer()).toHaveAttribute("placeholder", expect.stringContaining("Tell Router"));
  expect(messagePosts(api)).toEqual([]);
});

describe("a cold direct link to a Worker of the second PM", () => {
  it.each(["Hide side panel", "Close Worker"])("leaves an unresolved Worker with %s without sending a draft when the lookup finishes", async (action) => {
    const { api, release } = await boot(found, `#/w/${WORKER}`);
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/conversations\/lookup$/)).toHaveLength(1));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: action }));
    await waitFor(() => expect(location.hash).toBe("#/router"));
    expect(mainComposer()).not.toHaveFocus();
    await user.type(mainComposer()!, "router draft");
    await act(async () => { release(); });
    expect(location.hash).toBe("#/router");
    expect(mainComposer()).toHaveValue("router draft");
    expect(api.callsTo("POST", /router\/commands$/)).toHaveLength(0);
    expect(messagePosts(api)).toEqual([]);
  });

  it("keeps the opening project and its draft when a missing Worker closes", async () => {
    const { api, release } = await boot(missing);
    const user = userEvent.setup();
    await user.type(composer(), "owner draft");
    await user.click(within(screen.getByRole("region", { name: "阿青" })).getByRole("button", { name: /Review crawler plan/ }));
    await act(async () => { release(); });
    await screen.findByText("Can’t load this Worker");
    await user.click(screen.getByRole("button", { name: "Hide side panel" }));
    await waitFor(() => expect(location.hash).toBe("#/c/2"));
    expect(composer()).toHaveValue("owner draft");
    expect(messagePosts(api)).toEqual([]);
  });

  it.each([
    ["while the owner lookup is pending", null],
    ["after the owner lookup fails", failed],
    ["after the owner lookup finds no Worker", missing],
  ] as const)("offers no writable composer for the first PM %s", async (_case, settle) => {
    const { api, release } = await boot(settle ?? found, `#/w/${WORKER}`);
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/conversations\/lookup$/)).toHaveLength(1));
    if (settle !== null) {
      await act(async () => { release(); });
      await screen.findByText("Can’t load this Worker");
    }
    expect(window.location.hash).toBe(`#/w/${WORKER}`);
    expect(mainComposer()).toBeNull();
    expect(screen.queryByRole("region", { name: "小林" })).toBeNull();
    expect(messagePosts(api)).toEqual([]);
    release();
  });

  it("sends to the owning PM once the lookup finds it", async () => {
    const user = userEvent.setup();
    const { api, release } = await boot(found, `#/w/${WORKER}`);
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/conversations\/lookup$/)).toHaveLength(1));
    expect(mainComposer()).toBeNull();
    await act(async () => { release(); });
    await waitFor(() => expect(mainComposer()).toHaveAttribute("placeholder", expect.stringContaining("阿青")));
    await user.type(mainComposer()!, "for the owner{Enter}");
    await waitFor(() => expect(messagePosts(api)).toEqual(["/api/conversations/2/messages"]));
  });
});

describe("the Files origin of a Worker", () => {
  it("is used up once the user leaves, so a later opening of the same Worker does not return to Files", async () => {
    const user = userEvent.setup();
    const { release } = await boot(found);
    await openFilesThenWorker(user);
    await act(async () => { release(); });
    expect(await screen.findByRole("tab", { name: "Files" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Router/ }));
    await waitFor(() => expect(window.location.hash).toBe("#/router"));
    act(() => {
      window.history.pushState(null, "", `/#/w/${WORKER}`);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await screen.findByRole("region", { name: "#9 Review crawler plan" });
    await user.click(screen.getByRole("button", { name: "Hide side panel" }));
    await waitFor(() => expect(location.hash).not.toBe(`#/w/${WORKER}`));
    expect(screen.queryByRole("region", { name: "Files" })).toBeNull();
    expect(mainComposer()).toHaveAttribute("placeholder", expect.stringContaining("阿青"));
  });
});
