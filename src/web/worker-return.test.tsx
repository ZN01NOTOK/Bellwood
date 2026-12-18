import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StateSnapshot } from "../shared/index.ts";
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
  makeWorkerConversation,
  makeWorkerLine,
} from "./test-utils.ts";

let api: FakeApi;
let release: (pmId: number) => void;

function snapshot(): StateSnapshot {
  const returned = makeWorkerLine({ id: 20, conversationId: 1, status: "replied", line: {
    event: "side_chat_returned", workerId: 4, workerConversationId: 40, title: "Layout options", readonly: true,
  } });
  return makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "阿青" })],
    conversations: [
      makeConvSnapshot([makeMessage({ id: 1, conversationId: 1, text: "派个 Worker 修 X" }), returned], { conversation: { id: 1, pmId: 1, title: "小林" } }),
      makeConvSnapshot([], { conversation: { id: 2, pmId: 2, title: "阿青" } }),
      makeConvSnapshot([makeMessage({ id: 10, conversationId: 30, sender: "pm", sessionId: null, text: "任务：修 X" })], { conversation: makeWorkerConversation() }),
    ],
    sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }), makeSession({ sessionId: 2, conversationId: 2, pmId: 2 })],
  });
}

async function boot(hash: string) {
  window.location.hash = hash;
  api = new FakeApi(snapshot());
  api.lookup = (query) => new Promise((resolve) => {
    release = (pmId) => resolve({ status: 200, body: { conversations: query.get("ids") === "40" ? [{
      ...makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 40, pmId, title: "Layout options" }) }), workerKind: "side_chat" as const,
    }] : [], sessions: [] } });
  });
  api.install();
  installFakeWebSocket();
  render(<App />);
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
}

const main = () => screen.getByRole("main");
const lookedUp = () => waitFor(() => expect(api.calls.some((c) => c.path === "/api/conversations/lookup")).toBe(true));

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
