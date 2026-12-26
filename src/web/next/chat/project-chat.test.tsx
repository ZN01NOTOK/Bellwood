import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { Profiler, useMemo } from "react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { createStore } from "zustand";
import { ChatHost } from "../../chat-host.tsx";
import type { ShellContent } from "../../components/WorkPanelShell.tsx";
import { DeviceReadsProvider } from "../../data-view.ts";
import type { DeviceKey, DeviceRead, DeviceView } from "../../devices.ts";
import type { ReadsStore } from "../../read-view.ts";
import { applyChange, initialState, reducer } from "../../state.ts";
import type { HubState } from "../../state.ts";
import { createLiveStreamStore } from "../../stream-store.ts";
import { changeOf, makeConvSnapshot, makeMessage, makePm, makeProject, makeSession, makeSnapshot } from "../../test-utils.ts";
import { useDraftStore, useStagingStore } from "../../upload.ts";
import { ProjectChat } from "./index.tsx";

const WORKER = 30;
const loaded = (text: string): HubState => reducer(initialState, { type: "loaded", snapshot: makeSnapshot({
  pms: [makePm({ id: 1 })],
  conversations: [makeConvSnapshot([makeMessage({ id: 2, text })], { conversation: { id: 1, pmId: 1 } }), makeConvSnapshot([], { workerId: 3, conversation: { kind: "worker", id: WORKER, pmId: 1 } })],
  sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }), makeSession({ sessionId: 9, conversationId: WORKER, pmId: 1, status: "running", activity: "working" })],
}) });

function show(states: Record<string, HubState>, device = "") {
  const live = createStore(() => ({ devices: Object.entries(states).map(([key, state]) => ({ key, state }) as DeviceView) }));
  const ensureConversation = vi.fn();
  const online: DeviceRead = { status: "online", lastOnlineAt: 0, writable: true };
  const reads: ReadsStore = { ...createStore<ReadonlyMap<DeviceKey, DeviceRead>>(() => new Map(Object.keys(states).map((key) => [key, online]))), live: { ...live, ensureConversation } };
  const commands = { handleLoadOlder: vi.fn(), send: vi.fn(), openManageProviders: vi.fn(), actions: { retry: {}, onRetryMessage: vi.fn() } };
  const hub = { stop: vi.fn(), rewind: vi.fn(() => null), retrySend: vi.fn() };
  const streams = createLiveStreamStore();
  function Shell({ children }: { children: ReactNode }) {
    const drafts = useDraftStore<string>(false);
    const staging = useStagingStore<string>();
    const content = useMemo(() => ({ ...commands, drafts, staging }) as unknown as ShellContent, [drafts, staging]);
    return <ChatHost content={content} streams={streams} hub={hub} computer="Tokyo">{children}</ChatHost>;
  }
  const client = new QueryClient();
  const drawn = vi.fn();
  const at = (key: string) => (
    <QueryClientProvider client={client}><DeviceReadsProvider value={reads}><Shell>
      <Profiler id="chat" onRender={drawn}><ProjectChat target={{ device: key, conversationId: 1 }} /></Profiler>
    </Shell></DeviceReadsProvider></QueryClientProvider>
  );
  const view = render(at(device));
  return { drawn, ensureConversation, on: (key: string) => view.rerender(at(key)), set: (key: string, state: HubState) => act(() => live.setState(({ devices }) => ({ devices: devices.map((d) => (d.key === key ? { ...d, state } : d)) }))) };
}

it("reads the conversation of the computer it is given", () => {
  const chat = show({ "": loaded("from here"), peer: loaded("from the peer") });
  expect(screen.getByText("from here")).toBeInTheDocument();
  chat.on("peer");
  expect(screen.getByText("from the peer")).toBeInTheDocument();
  expect(screen.queryByText("from here")).toBeNull();
  expect(screen.getByRole("textbox", { name: "Message" })).toBeInTheDocument();
});

it("calls the project by its name in the left column, at once after a new one", () => {
  const start: HubState = { ...loaded("hello"), pms: [makePm({ id: 1, name: "Billing" })], projects: [makeProject({ pmId: 1, name: "billing-service" })] };
  const chat = show({ "": start });
  const placeholder = () => screen.getByRole("textbox", { name: "Message" }).getAttribute("placeholder");
  expect(placeholder()).toBe("Message Billing");
  chat.set("", applyChange(start, changeOf(start.seq + 1, "pm.updated", { pm: makePm({ id: 1, name: "Invoices" }) })));
  expect(placeholder()).toBe("Message Invoices");
  chat.set("", reducer(initialState, { type: "loaded", snapshot: makeSnapshot({
    pms: [makePm({ id: 1, name: "Billing" })], projects: [makeProject({ pmId: 1, name: "billing-service" })], conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1 } })],
  }) }));
  expect(placeholder()).toBe("What should Billing work on first?");
});

it("is not drawn again by the work of others, but is by its own", () => {
  const start = loaded("hello");
  const chat = show({ "": start });
  chat.drawn.mockClear();
  let state = start;
  for (let id = 40; id < 50; id++) {
    state = applyChange(state, changeOf(state.seq + 1, "message.created", { message: makeMessage({ id, conversationId: WORKER, sessionId: 9, text: "working" }) }));
    chat.set("", state);
  }
  expect(state.conversations[WORKER]!.messages).toHaveLength(10);
  expect(chat.drawn).not.toHaveBeenCalled();
  chat.set("", applyChange(state, changeOf(state.seq + 1, "message.created", { message: makeMessage({ id: 60, text: "news" }) })));
  expect(chat.drawn).toHaveBeenCalled();
  expect(screen.getByText("news")).toBeInTheDocument();
});

it("asks for a conversation that is not here, and again after a failure", async () => {
  const gone = { ...loaded("x"), conversations: {} } as HubState;
  const chat = show({ "": gone });
  expect(chat.ensureConversation).toHaveBeenCalledExactlyOnceWith("", 1);
  chat.set("", { ...gone, lookups: { 1: "error" } } as unknown as HubState);
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(chat.ensureConversation).toHaveBeenCalledTimes(2);
  chat.set("", loaded("here now"));
  expect(screen.getByText("here now")).toBeInTheDocument();
});

it("keeps what you wrote for two computers with the same number apart", () => {
  const chat = show({ "": loaded("from here"), peer: loaded("from the peer") });
  const box = () => screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(box(), { target: { value: "For here" } });
  chat.on("peer");
  expect(box()).toHaveValue("");
  chat.on("");
  expect(box()).toHaveValue("For here");
});
