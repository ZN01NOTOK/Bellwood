import { ReferenceOwner } from "../../reference-text.ts";
import { OpenReference } from "../../use-work-reference.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useMemo } from "react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import { ApiError, localClient } from "../../client.ts";
import { MAX_MESSAGE_BYTES } from "../../../shared/index.ts";
import type { Message } from "../../../shared/index.ts";
import { ChatHost } from "../../chat-host.tsx";
import type { ShellContent, ShellModel } from "../../components/WorkPanelShell.tsx";
import { DeviceReadsProvider } from "../../data-view.ts";
import type { DeviceKey, DeviceRead, DeviceView } from "../../devices.ts";
import { useWorkPanelPreview } from "../../file-preview-host.tsx";
import { SETTLE_MS } from "../../limits.ts";
import type { ReadsStore } from "../../read-view.ts";
import { initialState, reducer } from "../../state.ts";
import type { HubState } from "../../state.ts";
import { createLiveStreamStore } from "../../stream-store.ts";
import { makeAttachment, makeConvSnapshot, makeMessage, makePm, makeProject, makeSession, makeSnapshot, makeWorkerLine } from "../../test-utils.ts";
import { useDraftStore, useStagingStore } from "../../upload.ts";
import { useSideChatNavigation } from "../../use-side-chat.ts";
import { NewSideChat, SideChat, WorkerChat } from "./index.tsx";
import type { ChatNotice, WorkerChatProps } from "./index.tsx";

const WORKER = 30;
const target = { device: "", conversationId: WORKER };
const ONLINE: DeviceRead = { status: "online", lastOnlineAt: 0, writable: true };
const OFFLINE: DeviceRead = { ...ONLINE, status: "offline", writable: false };
const REPORT = "Retries now wait.\n\n=== 汇报 ===\n状态: 做完了\n摘要: Fixed the retry\n=== 汇报结束 ===";

const task = makeMessage({ id: 2, conversationId: WORKER, sender: "pm", text: "Fix the retry" });
const reported = makeWorkerLine({ id: 10, text: REPORT, line: { event: "report", status: "done", summary: "Fixed the retry" } });
const stopped = makeWorkerLine({ id: 9, line: { event: "turn_failed", summary: "exit 1" } });
const ended = makeWorkerLine({ id: 11, line: { event: "ended" } });

/** One project with a Worker. `lines` is what the project's own conversation says about it. Until there is one, the Worker works. */
const stateOf = ({ lines = [], messages = [task], kind = "task", purgedAt, preparing = false }: { lines?: Message[]; messages?: Message[]; kind?: "task" | "side_chat"; purgedAt?: number; preparing?: boolean } = {}): HubState =>
  reducer(initialState, { type: "loaded", snapshot: makeSnapshot({
    pms: [makePm({ id: 1 })],
    conversations: [
      makeConvSnapshot(lines, { conversation: { id: 1, pmId: 1 } }),
      { ...makeConvSnapshot(messages, { workerId: 3, conversation: { kind: "worker", id: WORKER, pmId: 1, ...(purgedAt === undefined ? {} : { purgedAt }) } }), workerKind: kind },
    ],
    sessions: [makeSession({ sessionId: 9, conversationId: WORKER, pmId: 1, ...(lines.length === 0 ? { status: "running", activity: preparing ? "preparing" : "working" } : {}) })],
  }) });

function show(page: ReactNode, state: HubState = stateOf(), first: DeviceRead = ONLINE) {
  const live = createStore(() => ({ devices: [{ key: "", state }] as unknown as DeviceView[] }));
  const devices = createStore<ReadonlyMap<DeviceKey, DeviceRead>>(() => new Map([["", first]]));
  const ensureConversation = vi.fn();
  const reads: ReadsStore = { ...devices, live: { ...live, ensureConversation } };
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
  const at = (now: ReactNode) => <QueryClientProvider client={client}><DeviceReadsProvider value={reads}><Shell>{now}</Shell></DeviceReadsProvider></QueryClientProvider>;
  const view = render(at(page));
  return {
    commands, ensureConversation, streams,
    show: (now: ReactNode) => view.rerender(at(now)),
    set: (next: HubState) => act(() => live.setState({ devices: [{ key: "", state: next }] as unknown as DeviceView[] })),
    device: (read: DeviceRead) => act(() => devices.setState(new Map([["", read]]), true)),
  };
}

const box = () => screen.getByRole("textbox", { name: "Message" });
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const enter = () => fireEvent.keyDown(box(), { key: "Enter" });
const flush = (ms = 10) => act(() => vi.advanceTimersByTimeAsync(ms));
/** A button on the edge takes no press in its first half second. */
const pressOnEdge = async (name: string) => { await flush(SETTLE_MS); fireEvent.click(screen.getByRole("button", { name })); await flush(); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: fine)", addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(["task", "side_chat"] as const)("releases queued %s messages when the saved reply arrives during recovery", (kind) => {
  const Page = kind === "task" ? WorkerChat : SideChat;
  const chat = show(<Page target={target} />, stateOf({ kind }));
  const first = makeMessage({ id: 3, conversationId: WORKER, sessionId: 9, text: "Checking a retry" });
  const last = makeMessage({ id: 4, conversationId: WORKER, sessionId: 9, text: REPORT });
  act(() => chat.streams.announce(first, true));
  chat.set(stateOf({ kind, messages: [task, first] }));
  expect(screen.getByText("Checking a retry").closest(".nc-playing")).not.toBeNull();
  act(() => chat.streams.announce(last, false));
  chat.set(stateOf({ kind, messages: [task, first, last] }));
  expect(screen.getByText("Checking a retry")).toBeInTheDocument();
  expect(screen.getByText("Fixed the retry")).toBeInTheDocument();
  expect(screen.getByText("Retries now wait.")).toBeInTheDocument();
  expect(document.querySelector(".nc-playing")).toBeNull();
});

it.each(["task", "side_chat"] as const)("opens a %s picture once and delegates only the document", async (kind) => {
  const onOpenFile = vi.fn();
  const picture = { ...makeAttachment({ name: "plan.png", mime: "image/png" }), href: "/work/plan.png", status: "saved", mtime: null };
  const notes = { ...picture, name: "notes.txt", href: "/work/notes.txt", mime: "text/plain", id: "1111111111111111" };
  const message = makeMessage({ id: 3, conversationId: WORKER, text: "See files", meta: { files: [picture, notes] } });
  const Page = kind === "task" ? WorkerChat : SideChat;
  show(<Page target={target} onOpenFile={onOpenFile} />, stateOf({ kind, messages: [task, message] }));
  await flush();
  const button = (name: string) => screen.getByRole("button", { name });
  fireEvent.click(button(notes.name));
  expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: notes.name }));
  const opener = button(picture.name);
  fireEvent.click(opener);
  expect(screen.getByRole("dialog", { name: picture.name })).toBeInTheDocument();
  expect(onOpenFile).toHaveBeenCalledTimes(1);
  fireEvent.click(button("Close"));
  await flush();
  expect(opener).toHaveFocus();
});

describe("a Worker", () => {
  const worker = (over: Partial<WorkerChatProps> = {}) => <WorkerChat target={target} {...over} />;

  it("has its messages over a box that is ready to type in, without a model to choose", () => {
    const { commands } = show(worker());
    expect(screen.getByText("Fix the retry")).toBeInTheDocument();
    expect(box()).toHaveFocus();
    expect(screen.queryByRole("button", { name: /^Model: / })).toBeNull();
    type("Try twice");
    enter();
    expect(commands.send).toHaveBeenCalledExactlyOnceWith(WORKER, "Try twice", []);
  });

  it("is asked for when it is not here, and says when it cannot be loaded", () => {
    const gone = { ...stateOf(), conversations: {} } as HubState;
    const chat = show(worker(), gone);
    expect(chat.ensureConversation).toHaveBeenCalledExactlyOnceWith("", WORKER);
    chat.set({ ...gone, lookups: { [WORKER]: "error" } } as unknown as HubState);
    expect(screen.getByText("Can’t load this Worker")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(chat.ensureConversation).toHaveBeenCalledTimes(2);
  });

  it("keeps a draft through setup and sends it once work starts", () => {
    const chat = show(worker(), stateOf({ preparing: true }));
    expect(screen.getByText("Running setup")).toBeInTheDocument();
    type("Try twice");
    enter();
    expect(chat.commands.send).not.toHaveBeenCalled();
    chat.set(stateOf());
    expect(box()).toHaveValue("Try twice");
    enter();
    expect(chat.commands.send).toHaveBeenCalledExactlyOnceWith(WORKER, "Try twice", []);
  });

  it("ends with its report, which opens the others only where there is a place for them", async () => {
    const onOpenReports = vi.fn();
    const chat = show(worker(), stateOf({ lines: [reported, ended] }));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText(/^Reported/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "View reports" })).toBeNull();
    chat.show(worker({ onOpenReports }));
    await pressOnEdge("View reports");
    expect(onOpenReports).toHaveBeenCalledTimes(1);
  });

  it("says that it stopped when no message does, with the reason on request", () => {
    const chat = show(worker(), stateOf({ lines: [stopped] }));
    expect(screen.queryByText("exit 1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "It stopped" }));
    expect(screen.getByText("exit 1")).toBeInTheDocument();
    chat.set(stateOf({ lines: [stopped], messages: [task, makeMessage({ id: 12, conversationId: WORKER, sessionId: 9, text: "Back at it" })] }));
    expect(screen.queryByText("It stopped")).toBeNull();
  });

  it("keeps the reports after its messages were cleared", () => {
    show(worker(), stateOf({ lines: [stopped, reported, ended], messages: [], purgedAt: 50_000 }));
    expect(screen.getByText("Older messages were cleared")).toBeInTheDocument();
    expect(screen.getByText("It stopped")).toBeInTheDocument();
    expect(screen.getByText("Fixed the retry")).toBeInTheDocument();
    expect(screen.getByText("Retries now wait.")).toBeInTheDocument();
    expect(screen.queryByText(/汇报/)).toBeNull();
  });

  it("shows what failed in the panel around it, over the box and over what stands in its place", async () => {
    const run = vi.fn();
    const onDismiss = vi.fn();
    const notice: ChatNotice = { id: "stop:1", text: "Couldn’t stop it", action: { label: "Try again", run }, onDismiss };
    const chat = show(worker({ notice }));
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t stop it");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(run).not.toHaveBeenCalled();
    await pressOnEdge("Try again");
    expect(run).toHaveBeenCalledTimes(1);
    type("Half a sentence");
    chat.device(OFFLINE);
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t stop it");
    expect(screen.getByText(/^Tokyo is offline/)).toBeInTheDocument();
    await pressOnEdge("Dismiss");
    expect(onDismiss).toHaveBeenCalledTimes(1);
    chat.show(worker());
    expect(screen.getByText("Not sent: Half a sentence")).toBeInTheDocument();
  });
});

describe("a side chat that has begun", () => {
  it("offers itself to the project by its name in the left column", () => {
    const state = stateOf({ kind: "side_chat" });
    show(<SideChat target={target} />, { ...state, pms: state.pms.map((pm) => ({ ...pm, name: "Billing" })), projects: [makeProject({ pmId: state.pms[0]!.id, name: "billing-service" })] });
    expect(screen.getByText("Send this chat to Billing?")).toBeVisible();
  });
  it("previews the summary, keeps edits offline, and retries the same return without ending", async () => {
    vi.spyOn(localClient, "draftSideChatSummary").mockResolvedValue({ summary: "Initial", throughMessageId: 23 });
    const send = vi.spyOn(localClient, "returnSideChat").mockRejectedValueOnce(new Error()).mockResolvedValue({ ended: false, returnId: 3, pmMessageId: 4 });
    const chat = show(<SideChat target={target} />, stateOf({ kind: "side_chat" }));
    await pressOnEdge("Not now");
    await pressOnEdge("Send");
    await flush();
    const summary = screen.getByRole("textbox", { name: "Summary" });
    expect(summary).toHaveValue("Initial");
    expect(send).not.toHaveBeenCalled();
    fireEvent.change(summary, { target: { value: "Updated" } });
    const option = screen.getByRole("switch", { name: "Close it after sending" });
    expect(option).toHaveAttribute("aria-checked", "true");
    fireEvent.click(option);
    chat.device(OFFLINE);
    expect(screen.getByRole("button", { name: "Send" })).toHaveAttribute("aria-disabled", "true");
    chat.device(ONLINE);
    await pressOnEdge("Send");
    expect(summary).toHaveValue("Updated");
    await pressOnEdge("Send");
    expect(send).toHaveBeenCalledWith(WORKER, { clientId: expect.any(String), summary: "Updated", throughMessageId: 23, endAfterSend: false });
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(screen.getByText(/^Sent to/)).toBeVisible();
  });
  it("keeps file upload and ordinary send below the side chat offer", () => {
    const state = stateOf({ kind: "side_chat" });
    const chat = show(<SideChat target={target} />, { ...state, sessions: [] });
    expect(box()).toHaveAttribute("placeholder", "Ask on the side");
    expect(screen.getByText(/Send this chat to/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Add files" })).toBeVisible();
    const [offer, submit] = screen.getAllByRole("button", { name: "Send" });
    expect(offer).toBeVisible();
    expect(submit).toBeVisible();
    expect(submit).toHaveAttribute("aria-disabled", "true");
    type("One more question");
    expect(submit).not.toHaveAttribute("aria-disabled");
    fireEvent.click(submit!);
    expect(chat.commands.send).toHaveBeenCalledWith(WORKER, "One more question", []);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the chat and shows its end", () => {
    show(<SideChat target={target} />, stateOf({ kind: "side_chat", lines: [ended] }));
    expect(screen.getByText(/^Ended/)).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});

describe("a side chat before its first message", () => {
  /** The page as the right column has it: a file can cover it, and closing it throws it away. */
  function open() {
    const startSideChat = vi.fn<(pmId: number, input: { clientId: string; initialText: string }) => Promise<{ conversationId: number }>>();
    const postUpload = vi.fn().mockResolvedValue(makeAttachment({ name: "notes.txt" }));
    const openWorkerConversation = vi.fn();
    const state = stateOf();
    const model = { route: { view: "conversation", id: 1 }, current: { key: "" }, state, hub: { client: { startSideChat, postUpload } }, navigation: { nav: { settings: null, pageId: "page" } } } as unknown as ShellModel;
    const content = { active: { pm: makePm({ id: 1 }) }, activeId: 1, workTab: "active", openWorkerConversation } as unknown as ShellContent;
    function Column({ covered }: { covered: boolean }) {
      const sideChat = useSideChatNavigation(model, content, true, useWorkPanelPreview<string>(null, null));
      return (
        <>
          <button onClick={sideChat.open}>Open</button>
          <button onClick={sideChat.discard}>Discard</button>
          {sideChat.start && !covered && <NewSideChat start={sideChat.start} />}
        </>
      );
    }
    const chat = show(<Column covered={false} />, state);
    const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    press("Open");
    return { ...chat, startSideChat, postUpload, openWorkerConversation, press, cover: (covered: boolean) => chat.show(<Column covered={covered} />) };
  }

  it("is created once, however often you send, and then opens", async () => {
    const { startSideChat, openWorkerConversation } = open();
    let created!: (chat: { conversationId: number }) => void;
    startSideChat.mockReturnValueOnce(new Promise((resolve) => { created = resolve; }));
    expect(box()).toHaveFocus();
    expect(box()).toHaveAttribute("placeholder", "Ask on the side");
    type("  Why twice? ");
    enter();
    enter();
    await flush();
    enter();
    expect(startSideChat).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({ initialText: "Why twice?" }));
    created({ conversationId: 77 });
    await flush();
    expect(openWorkerConversation).toHaveBeenCalledExactlyOnceWith(77, true);
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("keeps the words and the failure under a file, and is tried again as the same one", async () => {
    const { startSideChat, cover } = open();
    startSideChat.mockRejectedValueOnce(new Error("No answer")).mockResolvedValueOnce({ conversationId: 77 });
    type("Why twice?");
    enter();
    await flush();
    cover(true);
    expect(screen.queryByRole("textbox")).toBeNull();
    cover(false);
    expect(box()).toHaveValue("Why twice?");
    expect(screen.getByRole("alert")).toHaveTextContent(/^Not sent\./);
    await pressOnEdge("Try again");
    const [first, second] = startSideChat.mock.calls;
    expect(startSideChat).toHaveBeenCalledTimes(2);
    expect(second![1].clientId).toBe(first![1].clientId);
  });

  it.each([
    ["the computer fails", () => new ApiError(500, { text: "服务出错了", code: "internal", raw: "internal" })],
    ["the connection is cut", () => new ApiError(0, { text: "网络连接失败", code: "network", raw: "" })],
  ])("says why in English when %s", async (_, failure) => {
    const { startSideChat } = open();
    startSideChat.mockRejectedValueOnce(failure());
    type("Why twice?");
    enter();
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent(/^Not sent/);
    expect(screen.getByRole("alert").textContent).not.toMatch(/\p{Script=Han}/u);
  });

  it("leaves nothing of a discarded one to the next", async () => {
    const { startSideChat, press } = open();
    startSideChat.mockRejectedValue(new Error("No answer"));
    type("Why twice?");
    enter();
    await flush();
    press("Discard");
    expect(screen.queryByRole("textbox")).toBeNull();
    press("Open");
    expect(box()).toHaveValue("");
    expect(screen.queryByRole("alert")).toBeNull();
    type("Why twice?");
    enter();
    await flush();
    const [first, second] = startSideChat.mock.calls;
    expect(second![1].clientId).not.toBe(first![1].clientId);
  });

  it("holds what is typed while its computer is gone", () => {
    const { device } = open();
    type("Why twice?");
    device(OFFLINE);
    expect(screen.getByText("Not sent: Why twice?")).toBeInTheDocument();
    device(ONLINE);
    expect(box()).toHaveValue("Why twice?");
  });

  it("validates edits before a retry and gives the new text a fresh id", async () => {
    const { startSideChat } = open();
    startSideChat.mockRejectedValueOnce(new Error("No answer")).mockResolvedValueOnce({ conversationId: 77 });
    type("First");
    enter();
    await flush();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    type("");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    type("x".repeat(MAX_MESSAGE_BYTES + 1));
    expect(screen.getByRole("alert")).toHaveTextContent("This message is too long");
    enter();
    expect(startSideChat).toHaveBeenCalledTimes(1);
    type("Second");
    await pressOnEdge("Try again");
    const [first, second] = startSideChat.mock.calls;
    expect(second![1].initialText).toBe("Second");
    expect(second![1].clientId).not.toBe(first![1].clientId);
  });

  it("previews the first side chat picture locally before and after an upload failure", async () => {
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test/first");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const { startSideChat, postUpload, press } = open();
    postUpload.mockRejectedValueOnce(new Error("No space")).mockResolvedValueOnce(makeAttachment({ name: "first.png", mime: "image/png" }));
    startSideChat.mockResolvedValueOnce({ conversationId: 77 });
    const file = new File(["sample"], "first.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("Choose files"), { target: { files: [file] } });
    for (const attempts of [0, 1]) {
      press("first.png");
      const img = screen.getByRole("dialog").querySelector("img")!;
      expect(img).toHaveAttribute("src", "blob:test/first");
      fireEvent.load(img);
      expect(screen.queryByRole("group", { name: "File actions" })).toBeNull();
      press("Close");
      await flush();
      expect(postUpload).toHaveBeenCalledTimes(attempts);
      expect(startSideChat).not.toHaveBeenCalled();
      if (!attempts) {
        enter();
        await flush();
      }
    }
    expect(create).toHaveBeenCalledTimes(1);
    await pressOnEdge("Try again");
    expect(postUpload).toHaveBeenCalledTimes(2);
    expect(startSideChat).toHaveBeenCalledTimes(1);
  });

  it("keeps a file-only message through a failed upload and a trip to the reader", async () => {
    const { startSideChat, postUpload, cover } = open();
    postUpload.mockRejectedValueOnce(new Error("No space"));
    startSideChat.mockResolvedValueOnce({ conversationId: 77 });
    const file = new File(["notes"], "notes.txt", { type: "text/plain" });
    fireEvent.change(screen.getByLabelText("Choose files"), { target: { files: [file] } });
    enter();
    await flush();
    expect(startSideChat).not.toHaveBeenCalled();
    cover(true);
    cover(false);
    expect(screen.getByRole("button", { name: "Remove notes.txt" })).toBeInTheDocument();
    await pressOnEdge("Try again");
    expect(postUpload).toHaveBeenCalledTimes(2);
    expect(startSideChat).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({ initialText: "", attachmentIds: [makeAttachment().id] }));
  });

  it("ignores a late success after discarding and reopening in the same project", async () => {
    const { startSideChat, press, openWorkerConversation } = open();
    let finish!: (value: { conversationId: number }) => void;
    startSideChat.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValueOnce({ conversationId: 88 });
    type("First");
    enter();
    await flush();
    press("Discard");
    press("Open");
    type("Second");
    finish({ conversationId: 77 });
    await flush();
    expect(openWorkerConversation).not.toHaveBeenCalled();
    expect(box()).toHaveValue("Second");
    enter();
    await flush();
    expect(openWorkerConversation).toHaveBeenCalledExactlyOnceWith(88, true);
  });
});

it.each(["task", "side_chat"] as const)("opens a versioned reply from a %s and leaves old markers alone", kind => {
  const open = vi.fn();
  const project = { deviceId: "00000000-0000-4000-8000-000000000001", pmId: 1, pmCreatedAt: 1, projectId: 1 };
  const message = { conversationId: WORKER, sessionId: 9, text: "Read [[G12 Invoices]]" };
  const messages = [task, makeMessage({ ...message, id: 3 }), makeMessage({ ...message, id: 4, meta: { referenceVersion: 1 } })];
  show(<OpenReference value={open}><ReferenceOwner value={{ selfId: project.deviceId, project }}>
    {kind === "task" ? <WorkerChat target={target} /> : <SideChat target={target} />}
  </ReferenceOwner></OpenReference>, stateOf({ kind, messages }));
  expect(screen.getByText(message.text)).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "G12 Invoices" }));
  expect(open).toHaveBeenCalledExactlyOnceWith({ kind: "group", id: 12, source: { ...project, device: "" } });
});
