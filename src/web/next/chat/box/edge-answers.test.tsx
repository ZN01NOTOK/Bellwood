import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentTextOf, emptyRouterSlice, MAX_DECISION_NOTE_CHARS, type AppApprovalSummary, type Attachment, type Message, type RouterDecisionItem, type SandboxApprovalSummary, type StateSnapshot, type TaskGraph, type WaitingCoverage } from "../../../../shared/index.ts";
import { answerKey, cardAnswers } from "../../../card-answers.ts";
import { ChatHost } from "../../../chat-host.tsx";
import type { ShellContent } from "../../../components/WorkPanelShell.tsx";
import { DeviceReadsProvider, WaitingProvider } from "../../../data-view.ts";
import { DeviceScope } from "../../../device-scope.tsx";
import { conversationKey } from "../../../devices.ts";
import { keptCards, openCard } from "../../../kept-cards.ts";
import { SETTLE_MS } from "../../../limits.ts";
import { createLiveStreamStore } from "../../../stream-store.ts";
import { rig, secretSnapshot, TOKYO } from "../../../test-reads.ts";
import { changeOf, makeConvSnapshot, makeMessage, makeSession, messageChange, reachRemote } from "../../../test-utils.ts";
import { useDraftStore, useStagingStore } from "../../../upload.ts";
import { ChatBox } from "../ChatBox.tsx";
import { SideChat } from "../SideChat.tsx";

const WORKER = 30;
const LISTED: WaitingCoverage = { version: 1, decisionsTruncated: false, sandboxTruncated: false, appTruncated: false, serverNow: Date.now() };
const item = (id: number, over: Partial<RouterDecisionItem> = {}): RouterDecisionItem => ({
  id: id * 10, kind: "decision", status: "pending", pmId: 1, projectId: 1, conversationId: 1, question: `Question ${id}?`, context: "", options: [`Yes ${id}`, `No ${id}`], askMessageId: id, resolution: null, createdAt: id, updatedAt: id, ...over,
});
const ask = (id: number, meta: object = {}) => makeMessage({ id, conversationId: 1, text: `Question ${id}?`, meta: { needsUser: true, options: [`Yes ${id}`, `No ${id}`], ...meta } as Message["meta"] });
const sandbox = (id: number, over: Partial<SandboxApprovalSummary> = {}): SandboxApprovalSummary => ({
  id, workerId: 3, workerTitle: "Builder", pmId: 1, conversationId: 1, messageId: null, vendor: "codex", model: null, workspace: "worktree", branch: null, capabilities: [], taskSummary: "Draw it", status: "pending", createdAt: 1, ...over,
} as SandboxApprovalSummary);
const app = (id: number, over: Partial<AppApprovalSummary> = {}): AppApprovalSummary => ({
  id, workerId: 4, workerTitle: "Other", pmId: 1, conversationId: 1, messageId: 9, vendor: "codex", appId: "com.apple.Safari", appName: "Safari", riskLevel: "low", warning: null, status: "pending", createdAt: 2, expiresAt: Date.now() + 600_000, ...over,
});
const snapshot = (over: Partial<StateSnapshot> = {}) => secretSnapshot("plan", {
  router: { ...emptyRouterSlice(), items: [item(5), item(6)] }, waitingCoverage: LISTED,
  sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }), makeSession({ sessionId: 9, conversationId: WORKER, pmId: 1 })],
  conversations: [makeConvSnapshot([ask(5), ask(6)], { conversation: { id: 1, pmId: 1 } }), makeConvSnapshot([], { workerId: 3, conversation: { kind: "worker", id: WORKER, pmId: 1 } })], ...over,
});
const permissions = { router: emptyRouterSlice(), conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1 } }), makeConvSnapshot([], { workerId: 3, conversation: { kind: "worker", id: WORKER, pmId: 1 } })] };

const RESOLVE = (id: number) => `/d/${TOKYO}/api/router/items/${id}0/resolve`;
const posts = (path: string) => vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url) === path && init?.method === "POST").map(([, init]) => JSON.parse(String(init!.body)) as { clientId: string; optionIndex: number | null; note?: string; decision?: string });
const sentTo = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => String(url));
const proof = (id: number, chosenOption = `Yes ${id}`) => ({ item: item(id, { status: "resolved", resolution: { chosenIndex: 0, chosenOption, note: "", actor: "router", resolvedAt: 1, clientId: posts(RESOLVE(id)).at(-1)!.clientId } }) });

async function open(over: Partial<StateSnapshot> = {}, first = 1, isSide = false) {
  const own = rig();
  own.answer(`/d/${TOKYO}/api/state`, snapshot(over));
  await own.start();
  await reachRemote(own.socketOf(TOKYO));
  const send = vi.fn<(id: number, text: string, files: File[]) => void>();
  const kept = {} as { drafts: ReturnType<typeof useDraftStore<string>>; staging: ReturnType<typeof useStagingStore<string>> };
  const streams = createLiveStreamStore();
  const hub = { stop: vi.fn(), rewind: vi.fn(() => null), retrySend: vi.fn() };
  function Shell({ children }: { children: ReactNode }) {
    /** As the shell does with a message without files. */
    const sendAndClear = (id: number, text: string, files: File[]) => {
      send(id, text, files);
      if (files.length === 0) kept.drafts.of(conversationKey(TOKYO, id)).set("");
    };
    const drafts = useDraftStore<string>(false);
    const staging = useStagingStore<string>();
    Object.assign(kept, { drafts, staging });
    const content = { send: sendAndClear, actions: { retry: {}, onRetryMessage: vi.fn() }, openManageProviders: vi.fn(), handleLoadOlder: vi.fn(), drafts, staging } as unknown as ShellContent;
    return <ChatHost content={content} streams={streams} hub={hub} computer="Tokyo">{children}</ChatHost>;
  }
  const at = (id: number) => (
    <QueryClientProvider client={own.qc}><DeviceReadsProvider value={own.store.reads}><WaitingProvider value={own.store.waiting}>
      <DeviceScope client={own.store.hub(TOKYO).client} server={own.store.hub(TOKYO).state.server}>
        <button type="button">Work row</button>
        <Shell>
          {isSide ? <SideChat target={{ device: TOKYO, conversationId: id }} />
            : <ChatBox key={id} target={{ device: TOKYO, conversationId: id }} place={id === 1 ? "main" : "panel"} autoFocus />}
        </Shell>
      </DeviceScope>
    </WaitingProvider></DeviceReadsProvider></QueryClientProvider>
  );
  const view = render(at(first));
  await settle();
  const reply = async (path: string, body: unknown, status = 200) => {
    const held = await own.take(path);
    await act(async () => held.reply(body, status));
  };
  const push = (change: Parameters<ReturnType<typeof own.socketOf>["push"]>[0]) => act(() => own.socketOf(TOKYO).push(change));
  const keyOf = (messageId: number) => own.store.getSnapshot().waiting.get(TOKYO)!.pms.get(1)!.cards.find(({ askMessageId }) => askMessageId === messageId)!.key;
  return { ...own, kept, hub, reply, push, keyOf, send, show: (id: number) => view.rerender(at(id)) };
}

const settle = () => act(async () => { vi.advanceTimersByTime(SETTLE_MS); });
const question = () => screen.getByRole("group", { name: "Question" });
const permission = () => screen.getByRole("group", { name: "Permission" });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const UPLOAD = (name: string) => `/d/${TOKYO}/api/uploads?name=${name}`;
const stored = (name: string): Attachment => {
  const id = name.charCodeAt(0).toString(16).padStart(16, "0");
  return { id, name, path: `/home/u/uploads/${id}/${name}`, size: 1, mime: name.endsWith("png") ? "image/png" : "application/octet-stream" };
};
const noteWith = (text: string, ...names: string[]) => agentTextOf({ text, meta: { attachments: names.map(stored) } });
const attach = (...names: string[]) => {
  press("Add files");
  fireEvent.change(screen.getByLabelText("Choose files"), { target: { files: names.map((name) => new File(["x"], name)) } });
};
/** Drops a folder that is read only once this is called. */
const attachFolder = (...names: string[]) => {
  let finish: (entries: FileSystemEntry[]) => void = () => {};
  const batch = new Promise<FileSystemEntry[]>((done) => { finish = done; });
  const readEntries = vi.fn<FileSystemDirectoryReader["readEntries"]>().mockImplementationOnce((done) => { void (async () => done(await batch))(); }).mockImplementation((done) => done([]));
  const folder = { isDirectory: true, name: "shots", createReader: () => ({ readEntries }) };
  fireEvent.paste(box(), { clipboardData: { files: [new File([], "shots")], items: [{ kind: "file", webkitGetAsEntry: () => folder }] } });
  return () => act(async () => finish(names.map((name) => ({ isFile: true, name, file: (done: FileCallback) => done(new File(["x"], name)) }) as unknown as FileSystemEntry)));
};
const staged = () => screen.queryAllByRole("button", { name: /^Remove / }).map((one) => one.getAttribute("aria-label")!.slice("Remove ".length));
const isOff = (name: string | RegExp) => button(name).getAttribute("aria-disabled") === "true";

beforeEach(() => {
  localStorage.clear();
  keptCards.setState({ folded: {}, opened: null });
  vi.useFakeTimers({ toFake: ["performance"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a question on the edge", () => {
  it("sends one answer however often it is pressed, says no message, and lets the next card take no press yet", async () => {
    const { reply, send } = await open();
    expect(question()).toHaveTextContent("Question 5?1 / 2AYes 5BNo 5");
    press(/Yes 5/);
    press(/Yes 5/);
    press(/No 5/);
    expect(posts(RESOLVE(5))).toHaveLength(1);
    expect(within(question()).getByRole("img", { name: "Sending" })).toBeInTheDocument();
    await reply(RESOLVE(5), proof(5));
    expect(question()).toHaveTextContent("Question 6?AYes 6BNo 6");
    press(/Yes 6/);
    expect(posts(RESOLVE(6))).toHaveLength(0);
    await settle();
    press(/No 6/);
    expect(posts(RESOLVE(6))).toMatchObject([{ optionIndex: 1 }]);
    expect(sentTo()).toEqual([RESOLVE(5), RESOLVE(6)]);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not answer the next card with a press that began on this one", async () => {
    const { reply } = await open();
    press(/Yes 5/);
    const row = button(/Yes 5/);
    fireEvent.pointerDown(row, { pointerId: 1, button: 0 });
    await reply(RESOLVE(5), proof(5));
    await settle();
    fireEvent.pointerUp(button(/Yes 6/), { pointerId: 1, button: 0 });
    fireEvent.click(button(/Yes 6/), { detail: 1 });
    fireEvent.keyDown(button(/Yes 6/), { key: "Enter", repeat: true });
    expect(posts(RESOLVE(6))).toHaveLength(0);
  });

  it("says that a refused answer was not sent, and gives the answers back", async () => {
    const { reply } = await open();
    press(/Yes 5/);
    await reply(RESOLVE(5), { error: { code: "invalid", message: "No such option" } }, 400);
    expect(screen.getByRole("alert")).toHaveTextContent("Not sent. ");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await settle();
    press("Dismiss");
    await settle();
    press(/No 5/);
    expect(posts(RESOLVE(5)).map(({ optionIndex }) => optionIndex)).toEqual([0, 1]);
  });

  it("keeps the same answer for a computer that did not answer, and sends only that one again", async () => {
    const { reply, answer } = await open();
    press(/Yes 5/);
    answer(`/d/${TOKYO}/api/conversations/1/messages?before=6`, { messages: [ask(5)], hasMore: false });
    await reply(RESOLVE(5), { error: { code: "internal", message: "" } }, 502);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Not sent, Tokyo didn’t answer"));
    // It may still arrive, so there is no way back to the other answers.
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
    await settle();
    press("Try again");
    const [first, second] = posts(RESOLVE(5));
    expect(second).toEqual(first);
    await reply(RESOLVE(5), proof(5));
    expect(question()).toHaveTextContent("Question 6?");
  });

  it("says when someone else was faster, and takes no answer then", async () => {
    const { push } = await open();
    push(messageChange(11, "message.updated", ask(5, { answered: true, chosenOption: "No 5" })));
    expect(question()).toHaveTextContent("Already answered");
    await settle();
    press(/Yes 5/);
    expect(sentTo()).toEqual([]);
    await waitFor(() => expect(question()).toHaveTextContent("Question 6?"), { timeout: 3_000 });
    push(messageChange(12, "message.updated", ask(6, { answered: true, chosenOption: "No 6" })));
    await settle();
    press("Not now");
    expect(screen.queryByRole("group", { name: "Question" })).toBeNull();
  });

  it("says so too when both answered at once and the other one counted", async () => {
    const { push, reply } = await open();
    press(/Yes 5/);
    push(messageChange(11, "message.updated", ask(5, { answered: true, chosenOption: "No 5" })));
    expect(question()).toHaveTextContent("Already answered");
    await reply(RESOLVE(5), { error: { code: "conflict", message: "" } }, 409);
    expect(question()).toHaveTextContent("Already answered");
    expect(posts(RESOLVE(5))).toHaveLength(1);
  });

  it("goes without a word when the project manager closed it", async () => {
    const { push } = await open();
    push(messageChange(11, "message.updated", ask(5, { answered: true, closed: true })));
    expect(question()).toHaveTextContent("Question 6?");
  });

  it("stays when another one or a message arrives, and goes back and forth between them", async () => {
    const { push } = await open({ router: { ...emptyRouterSlice(), items: [item(6)] }, conversations: [makeConvSnapshot([ask(6)], { conversation: { id: 1, pmId: 1 } })] });
    expect(question()).toHaveTextContent("Question 6?AYes");
    push(changeOf(11, "router.item.created", { item: item(5) }));
    push(messageChange(12, "message.created", makeMessage({ id: 20, conversationId: 1, text: "News" })));
    expect(question()).toHaveTextContent("Question 6?2 / 2");
    press("Previous question");
    await settle();
    press("Previous question");
    expect(question()).toHaveTextContent("Question 5?1 / 2");
    expect(sentTo()).toEqual([]);
  });

  it("takes no answer while its computer is away", async () => {
    const { socketOf } = await open();
    act(() => socketOf(TOKYO).drop());
    await waitFor(() => expect(isOff(/Yes 5/)).toBe(true));
    press(/Yes 5/);
    expect(sentTo()).toEqual([]);
  });

  it("folds one without options, and opens it again with the focus as often as it is asked for", async () => {
    const { keyOf, show } = await open({ router: { ...emptyRouterSlice(), items: [item(5, { options: [] })] }, conversations: [makeConvSnapshot([ask(5, { options: [] })], { conversation: { id: 1, pmId: 1 } })] });
    expect(within(question()).getAllByRole("button")).toEqual([button("Not now")]);
    const key = keyOf(5);
    press("Not now");
    expect(screen.queryByRole("group", { name: "Question" })).toBeNull();
    show(WORKER);
    show(1);
    expect(screen.queryByRole("group", { name: "Question" })).toBeNull();
    const row = button("Work row");
    row.focus();
    act(() => openCard(key));
    expect(question()).toHaveFocus();
    expect(keptCards.getState().opened).toBeNull();
    row.focus();
    act(() => openCard(key));
    expect(question()).toHaveFocus();
    fireEvent.keyDown(question(), { key: "Escape" });
    expect(row).toHaveFocus();
    // What was opened before does not take the focus after a visit elsewhere.
    act(() => openCard(key));
    show(WORKER);
    show(1);
    expect(question()).not.toHaveFocus();
  });

  it("hands the focus to the message box when the last card with it is gone", async () => {
    const { reply } = await open({ router: { ...emptyRouterSlice(), items: [item(5)] } });
    button(/Yes 5/).focus();
    press(/Yes 5/);
    await reply(RESOLVE(5), proof(5));
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });
});

describe("a permission on the edge", () => {
  it("comes before questions, has no cross, and keeps both buttons after a failure", async () => {
    const { reply } = await open({ pendingAppApprovals: [app(8)] });
    expect(permission()).toHaveTextContent("Let it control Safari for this run?DenyAllow");
    expect(screen.queryByRole("button", { name: "Not now" })).toBeNull();
    press("Allow");
    press("Deny");
    const sent = sentTo();
    expect(sent).toHaveLength(1);
    expect(posts(sent[0]!)).toMatchObject([{ decision: "allow" }]);
    await reply(sent[0]!, { error: { code: "invalid", message: "" } }, 400);
    expect(within(permission()).getByRole("alert")).toHaveTextContent("Not sent. ");
    expect([isOff("Deny"), isOff("Allow")]).toEqual([false, false]);
  });

  it("says whose it is when several wait", async () => {
    await open({ pendingSandboxApprovals: [sandbox(7, { messageId: 9 })], pendingAppApprovals: [app(8, { messageId: 10 })] });
    expect(permission()).toHaveTextContent("Run this without the sandbox?Worker #3 (Builder)DenyAllow");
  });

  it("offers only Deny where the computer cannot take a yes", async () => {
    await open({ ...permissions, pendingAppApprovals: [app(8, { messageId: null, decisions: ["deny"] })] });
    expect(within(permission()).getAllByRole("button").map(({ textContent }) => textContent)).toEqual(["Deny"]);
    expect(permission()).toHaveTextContent("com.apple.Safari");
  });

  it("shows a Worker only its own, with all of the request", async () => {
    await open({ ...permissions, pendingSandboxApprovals: [sandbox(7)], pendingAppApprovals: [app(8)] }, WORKER);
    expect(permission()).toHaveTextContent("Run this without the sandbox?");
    expect(permission()).toHaveTextContent("Task: Draw it");
    press("Deny");
    expect(posts(sentTo()[0]!)).toMatchObject([{ decision: "reject" }]);
  });

  it("comes before the offer to send a side chat back, which returns once it was answered and takes no press yet", async () => {
    const chats = [permissions.conversations[0]!, { ...permissions.conversations[1]!, workerKind: "side_chat" as const }];
    const { reply } = await open({ ...permissions, conversations: chats, pendingSandboxApprovals: [sandbox(7)] }, WORKER, true);
    expect(permission()).toHaveTextContent("Run this without the sandbox?");
    expect(screen.queryByText(/^Send this chat to/)).toBeNull();
    press("Allow");
    press("Allow");
    const sent = sentTo();
    expect(sent).toHaveLength(1);
    await reply(sent[0]!, { approval: { ...sandbox(7, { status: "approved" }), decisionClientId: posts(sent[0]!)[0]!.clientId } });
    await waitFor(() => expect(permission()).toHaveTextContent(/^Send this chat to/));
    fireEvent.click(within(permission()).getByRole("button", { name: "Send" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await settle();
    expect(permission()).toHaveTextContent(/^Send this chat to/);
    expect(sentTo()).toHaveLength(1);
  });

  it("shows a Worker nothing of another one", async () => {
    await open({ ...permissions, pendingAppApprovals: [app(8)] }, WORKER);
    expect(screen.queryByRole("group", { name: "Permission" })).toBeNull();
  });

  it("does not take a yes before the whole request was read", async () => {
    const whole = makeMessage({ id: 9, conversationId: 1, text: "Everything that it asks for", meta: { needsUser: true, sandboxApprovalRef: { approvalId: 7, workerId: 3 } } as Message["meta"] });
    const { reply, take } = await open({ ...permissions, router: emptyRouterSlice(), waitingCoverage: undefined } as Partial<StateSnapshot>);
    await reply(`/d/${TOKYO}/api/pms/1/pending-cards`, [{ askMessageId: 9, question: "Everything", createdAt: 9, sandboxApprovalId: 7 }]);
    await waitFor(() => expect(permission()).toHaveTextContent("Run this without the sandbox?"));
    await settle();
    expect([isOff("Deny"), isOff("Allow")]).toEqual([false, true]);
    press("Allow");
    expect(sentTo()).toEqual([]);
    const original = await take(`/d/${TOKYO}/api/conversations/1/messages?before=10`);
    await act(async () => original.reply({ messages: [whole], hasMore: false }));
    await waitFor(() => expect(isOff("Allow")).toBe(false));
  });
});

describe("a step to do elsewhere", () => {
  it("asks the computer to look, and stays while it is not done", async () => {
    const step = makeMessage({ id: 6, conversationId: 1, text: "Sign in to Codex", meta: { needsUser: true, blockerRef: { blockerId: 3 } } as Message["meta"] });
    const { push, reply } = await open(permissions);
    push(messageChange(11, "message.created", step));
    await settle();
    expect(permission()).toHaveTextContent("Tell me when you’re done");
    press("Done");
    press("Done");
    const path = `/d/${TOKYO}/api/user-blockers/3/recheck`;
    await waitFor(() => expect(sentTo()).toEqual([path]));
    await reply(path, { resolved: false, blocker: { id: 3, kind: "vendor_signed_out", vendor: "codex", device: "Tokyo", recheckedAs: "signed_out" } });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Codex is still signed out"));
    press("Done");
    await reply(path, { error: { code: "internal", message: "" } }, 500);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t check, Tokyo didn’t answer"));
    push(messageChange(12, "message.updated", { ...step, meta: { ...step.meta, answered: true } as Message["meta"] }));
    expect(screen.queryByRole("group", { name: "Permission" })).toBeNull();
  });
});

const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
const write = (value: string) => fireEvent.change(box(), { target: { value } });
const enter = () => fireEvent.keyDown(box(), { key: "Enter" });
/** What the empty box and Send say. */
const says = () => [box().placeholder, screen.getByRole("button", { name: /^(Send|Reply|Send back|Sending|Stop)$/ }).getAttribute("aria-label")];
const replied = (id: number, note: string) => ({ item: item(id, { status: "resolved", resolution: { chosenIndex: null, chosenOption: null, note, actor: "router", resolvedAt: 1, clientId: posts(RESOLVE(id)).at(-1)!.clientId } }) });
const REPLY = ["Reply to this question", "Reply"];
const MESSAGE = ["Message plan", "Send"];
const arrives = (id: number, seq = 11) => [changeOf(seq, "router.item.created", { item: item(id) }), messageChange(seq + 1, "message.created", ask(id))] as const;
const none = { router: emptyRouterSlice(), conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1 } }), makeConvSnapshot([], { workerId: 3, conversation: { kind: "worker" as const, id: WORKER, pmId: 1 } })] };
const only5 = { router: { ...emptyRouterSlice(), items: [item(5)] }, conversations: [makeConvSnapshot([ask(5)], { conversation: { id: 1, pmId: 1 } }), none.conversations[1]!] };

describe("what is written under a question", () => {
  it("keeps early file picks out of the answer until a separate send", async () => {
    const { reply, send, take } = await open();
    const files = `/d/${TOKYO}/api/conversations/1/files?q=`;
    const entry = (path: string) => ({ path, root: "main", insert: `@${path}` });
    write("Read @a");
    await reply(files + "a", { entries: [entry("apple.ts")] });
    expect(await screen.findByRole("option")).toHaveTextContent("apple.ts");
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Read @apricot" } });
    enter();
    const held = await take(files + "apricot");
    enter();
    expect(fireEvent.keyDown(box(), { key: "Tab" })).toBe(false);
    expect(box()).toHaveValue("Read @apricot");
    await act(async () => held.reply({ entries: [entry("apricot.ts")] }));
    expect(await screen.findByRole("option")).toHaveTextContent("apricot.ts");
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
    expect(box()).toHaveValue("Read @apricot.ts ");
    expect(sentTo()).toEqual([]);
    enter();
    expect(posts(RESOLVE(5))).toMatchObject([{ note: "Read @apricot.ts" }]);
    expect(send).not.toHaveBeenCalled();
  });

  it("answers the one that shows, once, stays in the box until it arrived, and then the next one shows", async () => {
    const { reply, send } = await open();
    expect(says()).toEqual(REPLY);
    write("  Ten minutes ");
    enter();
    enter();
    expect(posts(RESOLVE(5))).toMatchObject([{ optionIndex: null, note: "Ten minutes" }]);
    expect([box().value, box().readOnly, says()[1]]).toEqual(["  Ten minutes ", true, "Sending"]);
    press(/Yes 5/);
    await reply(RESOLVE(5), replied(5, "Ten minutes"));
    expect(question()).toHaveTextContent("Question 6?");
    expect([box().value, box().readOnly, ...says()]).toEqual(["", false, ...REPLY]);
    expect(sentTo()).toEqual([RESOLVE(5)]);
    expect(send).not.toHaveBeenCalled();
  });

  it("answers the one that the arrow turned to, and takes no press in its first half second", async () => {
    await open();
    write("In memory");
    press("Next question");
    expect(question()).toHaveTextContent("Question 6?");
    enter();
    fireEvent.click(button("Reply"));
    expect(sentTo()).toEqual([]);
    expect(box()).toHaveValue("In memory");
    await settle();
    fireEvent.click(button("Reply"));
    expect(posts(RESOLVE(6))).toMatchObject([{ optionIndex: null, note: "In memory" }]);
    expect(sentTo()).toEqual([RESOLVE(6)]);
  });

  it("does not send with a press on Send that began at the question before", async () => {
    await open();
    write("In memory");
    fireEvent.pointerDown(button("Reply"), { pointerId: 1, button: 0 });
    press("Next question");
    await settle();
    fireEvent.pointerUp(button("Reply"), { pointerId: 1, button: 0 });
    fireEvent.click(button("Reply"), { detail: 1 });
    expect(sentTo()).toEqual([]);
  });

  it("goes to no other question when someone else answered its own, and is a message from then on", async () => {
    const { push, send } = await open();
    write("Ten minutes");
    push(messageChange(11, "message.updated", ask(5, { answered: true, chosenOption: "No 5" })));
    expect(question()).toHaveTextContent("Already answered");
    await settle();
    enter();
    expect(isOff("Reply")).toBe(true);
    await waitFor(() => expect(question()).toHaveTextContent("Question 6?"), { timeout: 3_000 });
    enter();
    expect(send).not.toHaveBeenCalled();
    expect([box().value, says()[1]]).toEqual(["Ten minutes", "Send"]);
    await settle();
    enter();
    expect(send).toHaveBeenCalledExactlyOnceWith(1, "Ten minutes", []);
    expect(sentTo()).toEqual([]);
  });

  it("is a message once the cross said so, whatever is asked later, until the reader turns to a question", async () => {
    const { push, send, keyOf } = await open(only5);
    const key = keyOf(5);
    write("Ten minutes");
    press("Not now");
    expect(says()[1]).toBe("Send");
    write("Ten minutes, I think");
    for (const change of arrives(6)) push(change);
    expect(question()).toHaveTextContent("Question 6?");
    expect(says()[1]).toBe("Send");
    act(() => openCard(key));
    expect(question()).toHaveTextContent("Question 5?");
    expect(says()[1]).toBe("Reply");
    await settle();
    press("Not now");
    for (const change of arrives(7, 13)) push(change);
    expect(says()[1]).toBe("Send");
    await settle();
    enter();
    expect(send).toHaveBeenCalledExactlyOnceWith(1, "Ten minutes, I think", []);
    expect(sentTo()).toEqual([]);
  });

  it("answers another question that the reader turned to after the cross", async () => {
    const { push } = await open(only5);
    write("Ten minutes");
    press("Not now");
    for (const change of [...arrives(6), ...arrives(7, 13)]) push(change);
    expect(says()[1]).toBe("Send");
    await settle();
    press("Next question");
    expect([question().textContent, says()[1]]).toEqual([expect.stringContaining("Question 7?"), "Reply"]);
  });

  it("comes back with its own question after a visit elsewhere, also beside a permission", async () => {
    const { show, push } = await open();
    press("Next question");
    write("In memory");
    show(WORKER);
    push(messageChange(11, "message.created", makeMessage({ id: 9, conversationId: 1, text: "Run it", meta: { needsUser: true, sandboxApprovalRef: { approvalId: 7, workerId: 3 } } as Message["meta"] })));
    show(1);
    expect([question().textContent, box().value, says()[1]]).toEqual([expect.stringContaining("Question 6?"), "In memory", "Reply"]);
    await settle();
    enter();
    expect(sentTo()).toEqual([RESOLVE(6)]);
    write("");
    show(WORKER);
    show(1);
    expect(permission()).toHaveTextContent("Run this without the sandbox?");
  });

  it("keeps its question on the edge while the answer to another one fails", async () => {
    const { reply } = await open();
    press(/Yes 5/);
    press("Next question");
    write("In memory");
    await reply(RESOLVE(5), { error: { code: "conflict", message: "Busy" } }, 403);
    expect([question().textContent, says()[1]]).toEqual([expect.stringContaining("Question 6?"), "Reply"]);
    await settle();
    enter();
    expect(posts(RESOLVE(6))).toMatchObject([{ optionIndex: null, note: "In memory" }]);
    await reply(RESOLVE(6), replied(6, "In memory"));
    expect(screen.getByRole("alert")).toHaveTextContent("Not sent. ");
  });

  it("stays with the question that it is on its way to, and is kept when it was turned to another one meanwhile", async () => {
    const { reply, answer, keyOf } = await open();
    const other = keyOf(6);
    answer(`/d/${TOKYO}/api/conversations/1/messages?before=6`, { messages: [ask(5)], hasMore: false });
    write("Ten minutes");
    enter();
    press("Next question");
    expect(question()).toHaveTextContent("Question 6?");
    await reply(RESOLVE(5), { error: { code: "internal", message: "" } }, 502);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Not sent, Tokyo didn’t answer"));
    expect(says()[1]).toBe("Reply");
    act(() => openCard(other));
    expect(question()).toHaveTextContent("Question 6?");
    act(() => cardAnswers.retry(answerKey({ device: TOKYO, id: "m:5" })));
    await reply(RESOLVE(5), replied(5, "Ten minutes"));
    expect([box().value, says()[1]]).toEqual(["Ten minutes", "Reply"]);
    await settle();
    enter();
    expect(posts(RESOLVE(6))).toMatchObject([{ note: "Ten minutes" }]);
  });

  it("is not sent to the chat by the press that was meant for a question the project manager just closed", async () => {
    const { push, send } = await open(only5);
    write("Ten minutes");
    push(messageChange(11, "message.updated", ask(5, { answered: true, closed: true })));
    enter();
    expect(send).not.toHaveBeenCalled();
    expect(box()).toHaveValue("Ten minutes");
    await settle();
    expect(says()[1]).toBe("Send");
    enter();
    expect(send).toHaveBeenCalledExactlyOnceWith(1, "Ten minutes", []);
  });

  it("stays a message when the question came later, also after a visit elsewhere, until it is written anew", async () => {
    const { push, send, show } = await open(none);
    expect(says()).toEqual(["What should plan work on first?", "Send"]);
    write("Half a sen");
    for (const change of arrives(5)) push(change);
    expect(question()).toHaveTextContent("Question 5?");
    write("Half a sentence");
    expect(says()[1]).toBe("Send");
    show(WORKER);
    show(1);
    expect(says()[1]).toBe("Send");
    write("");
    expect(says()).toEqual(REPLY);
    write("Yes");
    expect(says()[1]).toBe("Reply");
    show(WORKER);
    show(1);
    expect([box().value, says()[1]]).toEqual(["Yes", "Reply"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("answers after the message was sent, or when all of it was selected and replaced", async () => {
    const { push, send } = await open(none);
    write("Half a sentence");
    for (const change of arrives(5)) push(change);
    enter();
    expect(send).toHaveBeenCalledExactlyOnceWith(1, "Half a sentence", []);
    expect(says()).toEqual(REPLY);
    await settle();
    write("One");
    expect(says()[1]).toBe("Reply");
    press("Not now");
    write("");
    write("Two");
    for (const change of arrives(6, 13)) push(change);
    expect(says()[1]).toBe("Send");
    box().setSelectionRange(0, 3);
    fireEvent.select(box());
    write("T");
    expect(says()[1]).toBe("Reply");
  });

  it("takes its files along once all of them are on the computer", async () => {
    const { reply, send } = await open();
    write(" As in these ");
    attach("a.png", "b.txt");
    expect(says()[1]).toBe("Reply");
    enter();
    const image = button("a.png");
    expect(image).toHaveAttribute("aria-busy", "true");
    expect(image.querySelector(".status-shimmer-mask")).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "Loading" })).toBeNull();
    await reply(UPLOAD("a.png"), stored("a.png"));
    expect(image).not.toHaveAttribute("aria-busy", "true");
    expect(image.querySelector(".status-shimmer-mask")).toBeNull();
    expect(screen.getByRole("img", { name: "Uploading" })).toBeInTheDocument();
    expect([posts(RESOLVE(5)).length, box().readOnly]).toEqual([0, true]);
    await reply(UPLOAD("b.txt"), stored("b.txt"));
    const note = noteWith("As in these", "a.png", "b.txt");
    expect(posts(RESOLVE(5))).toMatchObject([{ optionIndex: null, note }]);
    expect([box().value, staged()]).toEqual([" As in these ", ["a.png", "b.txt"]]);
    await reply(RESOLVE(5), replied(5, note));
    expect([box().value, staged(), question().textContent]).toEqual(["", [], expect.stringContaining("Question 6?")]);
    expect(send).not.toHaveBeenCalled();
  });

  it("can be a file alone, also after a visit elsewhere", async () => {
    const { reply, show } = await open(only5);
    attach("a.png");
    show(WORKER);
    show(1);
    expect(says()[1]).toBe("Reply");
    await settle();
    enter();
    show(WORKER);
    await reply(UPLOAD("a.png"), stored("a.png"));
    await reply(RESOLVE(5), replied(5, noteWith("", "a.png")));
    expect(posts(RESOLVE(5))).toMatchObject([{ note: noteWith("", "a.png") }]);
    show(1);
    expect(staged()).toEqual([]);
  });

  it("keeps words and files when either did not arrive, and uploads the files anew, since the computer may have cleaned them up", async () => {
    const { reply } = await open();
    const uploads = () => sentTo().filter((path) => path.includes("/uploads"));
    write("As in these");
    attach("a.png", "b.txt");
    enter();
    await reply(UPLOAD("a.png"), stored("a.png"));
    await reply(UPLOAD("b.txt"), { error: { code: "internal", message: "Disk full" } }, 500);
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t upload b.txt");
    expect([box().value, staged(), posts(RESOLVE(5)).length]).toEqual(["As in these", ["a.png", "b.txt"], 0]);
    await settle();
    press("Try again");
    await reply(UPLOAD("a.png"), stored("a.png"));
    await reply(UPLOAD("b.txt"), stored("b.txt"));
    await reply(RESOLVE(5), { error: { code: "conflict", message: "Busy" } }, 403);
    expect(screen.getByRole("alert")).toHaveTextContent("Not sent. ");
    expect([box().value, staged()]).toEqual(["As in these", ["a.png", "b.txt"]]);
    await settle();
    press("Try again");
    const anew = { ...stored("a.png"), path: "/home/u/uploads/2/a.png" };
    await reply(UPLOAD("a.png"), anew);
    await reply(UPLOAD("b.txt"), stored("b.txt"));
    await waitFor(() => expect(posts(RESOLVE(5))).toHaveLength(2));
    expect(posts(RESOLVE(5))[1]!.note).toBe(agentTextOf({ text: "As in these", meta: { attachments: [anew, stored("b.txt")] } }));
    expect(uploads()).toEqual([1, 2, 3].flatMap(() => [UPLOAD("a.png"), UPLOAD("b.txt")]));
  });

  it("names the same files while it may still arrive, also when they went to another question meanwhile", async () => {
    const { reply, answer, keyOf } = await open();
    const [first5, next6] = [keyOf(5), keyOf(6)];
    answer(`/d/${TOKYO}/api/conversations/1/messages?before=6`, { messages: [ask(5)], hasMore: false });
    write("As in this");
    attach("a.png");
    enter();
    await reply(UPLOAD("a.png"), stored("a.png"));
    await reply(RESOLVE(5), { error: { code: "internal", message: "" } }, 502);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Not sent, Tokyo didn’t answer"));
    act(() => openCard(next6));
    await settle();
    enter();
    await reply(UPLOAD("a.png"), { ...stored("a.png"), path: "/home/u/uploads/2/a.png" });
    await reply(RESOLVE(6), { error: { code: "conflict", message: "Busy" } }, 403);
    act(() => openCard(first5));
    await settle();
    enter();
    await waitFor(() => expect(posts(RESOLVE(5))).toHaveLength(2));
    const [first, second] = posts(RESOLVE(5));
    expect(second).toEqual(first);
    expect(sentTo().filter((path) => path === UPLOAD("a.png"))).toHaveLength(2);
  });

  it.each<[string, (own: Awaited<ReturnType<typeof open>>, read: () => Promise<void>) => Promise<void>]>([
    ["after a visit elsewhere", async ({ show }, read) => { show(WORKER); show(1); await read(); }],
    ["during a visit elsewhere", async ({ show }, read) => { show(WORKER); await read(); show(1); }],
    ["after words came and went", async (_, read) => { write("As in"); write(""); await read(); }],
    ["after words that were begun beside another question", async ({ push }, read) => {
      push(messageChange(11, "message.created", ask(7)));
      write("As in these");
      await settle();
      enter();
      expect([isOff("Reply"), sentTo()]).toEqual([true, []]);
      await read();
    }],
  ])("keeps the question that a folder was dropped at when it is read %s", async (_, visit) => {
    const own = await open();
    press("Next question");
    await visit(own, attachFolder("a.png"));
    await waitFor(() => expect(staged()).toEqual(["a.png"]));
    expect([question().textContent, says()[1]]).toEqual([expect.stringContaining("Question 6?"), "Reply"]);
    await settle();
    enter();
    await own.reply(UPLOAD("a.png"), stored("a.png"));
    await waitFor(() => expect(posts(RESOLVE(6))).toMatchObject([{ note: noteWith(box().value, "a.png") }]));
    expect(own.send).not.toHaveBeenCalled();
  });

  it.each<[string, (own: Awaited<ReturnType<typeof open>>) => void, string, string]>([
    ["was closed with the cross", () => press("Not now"), "", "Send"],
    ["was left with the arrow", () => press("Next question"), "Question 6?", "Reply"],
    ["was answered elsewhere", ({ push }) => push(messageChange(11, "message.updated", ask(5, { answered: true, chosenOption: "No 5" }))), "Question 6?", "Send"],
  ])("treats a folder like files that are there when its question %s while it is read", async (_, change, shows, label) => {
    const own = await open();
    const read = attachFolder("a.png");
    own.show(WORKER);
    own.show(1);
    await settle();
    change(own);
    await read();
    await waitFor(() => expect([staged(), screen.queryByRole("group", { name: "Question" })?.textContent ?? "", says()[1]]).toEqual([["a.png"], expect.stringContaining(shows), label]), { timeout: 3_000 });
  });

  it("forgets the question of a folder that had nothing in it", async () => {
    const { push, kept } = await open();
    await attachFolder()();
    act(() => kept.staging.of(conversationKey(TOKYO, 1)).dismissNotice());
    push(messageChange(11, "message.updated", ask(5, { answered: true, chosenOption: "No 5" })));
    await waitFor(() => expect(question()).toHaveTextContent("Question 6?"), { timeout: 3_000 });
    write("Yes");
    expect(says()[1]).toBe("Reply");
  });

  it.each<[string, (own: Awaited<ReturnType<typeof open>>) => void, string]>([
    ["was answered elsewhere", ({ push }) => push(messageChange(11, "message.updated", ask(5, { answered: true, chosenOption: "No 5" }))), "Send"],
    ["was closed with the cross", () => press("Not now"), "Send"],
    ["was left with the arrow", () => press("Next question"), "Reply"],
  ])("goes nowhere when its question %s during the upload", async (_, change, label) => {
    const own = await open();
    write("As in this");
    attach("a.png");
    enter();
    change(own);
    await own.reply(UPLOAD("a.png"), stored("a.png"));
    await settle();
    await waitFor(() => expect([box().value, box().readOnly, staged(), says()[1]]).toEqual(["As in this", false, ["a.png"], label]), { timeout: 3_000 });
    expect(sentTo()).toEqual([UPLOAD("a.png")]);
    expect(own.send).not.toHaveBeenCalled();
  });

  it("stays a message when a file came before the question", async () => {
    const { push, send } = await open(none);
    attach("a.png");
    for (const change of arrives(5)) push(change);
    write("As in this");
    expect(says()[1]).toBe("Send");
    enter();
    expect(send).toHaveBeenCalledExactlyOnceWith(1, "As in this", [expect.any(File)]);
    expect(sentTo()).toEqual([]);
  });

  it("is not cut when the names of its files make it too long", async () => {
    const { reply } = await open();
    const long = "x".repeat(MAX_DECISION_NOTE_CHARS - 5);
    write(long);
    attach("a.png");
    enter();
    await reply(UPLOAD("a.png"), stored("a.png"));
    expect(screen.getByRole("alert")).toHaveTextContent("This reply is too long");
    expect([box().value, posts(RESOLVE(5)).length]).toEqual([long, 0]);
    write("Short");
    await settle();
    enter();
    await reply(UPLOAD("a.png"), stored("a.png"));
    await waitFor(() => expect(posts(RESOLVE(5))).toMatchObject([{ note: noteWith("Short", "a.png") }]));
    expect(sentTo()).toEqual([UPLOAD("a.png"), UPLOAD("a.png"), RESOLVE(5)]);
  });

  it("stays a command, and a message while a Worker model is chosen", async () => {
    const { send, kept } = await open();
    write("/compact now");
    expect(says()[1]).toBe("Send");
    enter();
    expect(send).toHaveBeenCalledExactlyOnceWith(1, "/compact now", []);
    act(() => kept.drafts.of(conversationKey(TOKYO, 1)).setPick({ vendor: "codex", model: null, effort: null }));
    expect(says()).toEqual(MESSAGE);
    write("Draw it");
    enter();
    expect(send).toHaveBeenLastCalledWith(1, "Draw it", []);
    expect(sentTo()).toEqual([]);
  });

  it("is kept whole when it is too long, and comes back to its own question or goes as a message", async () => {
    const { send } = await open();
    press("Next question");
    await settle();
    const long = "x".repeat(MAX_DECISION_NOTE_CHARS + 1);
    write(long);
    expect(screen.getByRole("alert")).toHaveTextContent("This reply is too long");
    expect(isOff("Reply")).toBe(true);
    enter();
    write(long.slice(1));
    expect(question()).toHaveTextContent("Question 6?");
    write(long);
    await settle();
    press("Dismiss");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("group", { name: "Question" })).toBeNull();
    expect(box()).toHaveValue(long);
    await settle();
    enter();
    expect(send).toHaveBeenCalledExactlyOnceWith(1, long, []);
    expect(sentTo()).toEqual([]);
  });

  it("stays when it was refused, and goes again as it reads by then, from the box or from the notice", async () => {
    const { reply } = await open();
    const refuse = () => reply(RESOLVE(5), { error: { code: "conflict", message: "Busy" } }, 403);
    write("Ten");
    enter();
    await refuse();
    expect(screen.getByRole("alert")).toHaveTextContent("Not sent. ");
    expect([box().value, box().readOnly, says()[1]]).toEqual(["Ten", false, "Reply"]);
    write("Ten minutes");
    enter();
    await refuse();
    write("Ten minutes, then");
    await settle();
    press("Try again");
    expect(posts(RESOLVE(5)).map(({ note }) => note)).toEqual(["Ten", "Ten minutes", "Ten minutes, then"]);
    await reply(RESOLVE(5), replied(5, "Ten minutes, then"));
    expect(box()).toHaveValue("");
  });

  it("can only be sent again as it was while it may still arrive", async () => {
    const { reply, answer } = await open();
    answer(`/d/${TOKYO}/api/conversations/1/messages?before=6`, { messages: [ask(5)], hasMore: false });
    write("Ten minutes");
    enter();
    await reply(RESOLVE(5), { error: { code: "internal", message: "" } }, 502);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Not sent, Tokyo didn’t answer"));
    expect(box()).toHaveValue("Ten minutes");
    write("Never");
    enter();
    expect(screen.getByRole("alert")).toHaveTextContent("Your earlier answer may still arrive");
    expect(posts(RESOLVE(5))).toHaveLength(1);
    write("Ten minutes");
    enter();
    const [first, second] = posts(RESOLVE(5));
    expect(second).toEqual(first);
    await reply(RESOLVE(5), replied(5, "Ten minutes"));
    expect([box().value, question().textContent]).toEqual(["", expect.stringContaining("Question 6?")]);
  });

  it("leaves the box also when it arrives while another conversation is open", async () => {
    const { reply, show, kept } = await open();
    write("Ten minutes");
    enter();
    show(WORKER);
    expect(kept.drafts.of(conversationKey(TOKYO, 1)).get()).toBe("Ten minutes");
    await reply(RESOLVE(5), replied(5, "Ten minutes"));
    show(1);
    expect([box().value, question().textContent]).toEqual(["", expect.stringContaining("Question 6?")]);
  });

  it("goes nowhere while its computer is away", async () => {
    const { socketOf, send } = await open();
    write("Ten minutes");
    act(() => socketOf(TOKYO).drop());
    await waitFor(() => expect(isOff("Reply")).toBe(true));
    enter();
    expect(send).not.toHaveBeenCalled();
    expect(sentTo()).toEqual([]);
    expect(box()).toHaveValue("Ten minutes");
  });

  it("waits until the question was read in full, rather than going as a message", async () => {
    const { reply, take, send } = await open({ ...none, waitingCoverage: { ...LISTED, decisionsTruncated: true } });
    await reply(`/d/${TOKYO}/api/pms/1/pending-cards?view=waiting`, { cards: [{ origin: "decision", itemId: 90, askMessageId: 9, question: "How long?", createdAt: 9 }], next: null, seq: 10, serverNow: Date.now() });
    await waitFor(() => expect(question()).toHaveTextContent("How long?"));
    await settle();
    write("Ten minutes");
    expect(isOff("Reply")).toBe(true);
    enter();
    expect(send).not.toHaveBeenCalled();
    expect(sentTo()).toEqual([]);
    const original = await take(`/d/${TOKYO}/api/conversations/1/messages?before=10`);
    await act(async () => original.reply({ messages: [ask(9)], hasMore: false }));
    await waitFor(() => expect(isOff("Reply")).toBe(false));
    enter();
    expect(posts(RESOLVE(9))).toMatchObject([{ optionIndex: null, note: "Ten minutes" }]);
  });

  it("leaves Stop alone, with the button and with Escape", async () => {
    const working = makeSession({ sessionId: 1, conversationId: 1, pmId: 1, status: "running", activity: "working", activeTurnId: 7 });
    const { hub, reply } = await open({ sessions: [working] });
    hub.stop.mockReturnValue(new Promise(() => {}));
    expect(says()).toEqual([REPLY[0], "Stop"]);
    write("Ten minutes");
    expect(says()[1]).toBe("Reply");
    enter();
    expect(hub.stop).not.toHaveBeenCalled();
    await reply(RESOLVE(5), replied(5, "Ten minutes"));
    press("Stop");
    expect(hub.stop).toHaveBeenCalledTimes(1);
    expect(sentTo()).toEqual([RESOLVE(5)]);
  });

  it("is a message beside a permission and in the conversation of a Worker", async () => {
    const { show, send } = await open({ pendingAppApprovals: [app(8)], pendingSandboxApprovals: [sandbox(7, { messageId: 8 })] });
    expect(permission()).toBeInTheDocument();
    expect(says()).toEqual(MESSAGE);
    write("Wait");
    enter();
    expect(send).toHaveBeenCalledExactlyOnceWith(1, "Wait", []);
    show(WORKER);
    expect(says()).toEqual(["Message", "Send"]);
    expect(sentTo()).toEqual([]);
  });

  it("is a message beside a step to do elsewhere", async () => {
    const { push, send } = await open(none);
    push(messageChange(11, "message.created", makeMessage({ id: 6, conversationId: 1, text: "Sign in to Codex", meta: { needsUser: true, blockerRef: { blockerId: 3 } } as Message["meta"] })));
    expect(permission()).toHaveTextContent("Tell me when you’re done");
    expect(says()).toEqual(MESSAGE);
    write("Done, I think");
    enter();
    expect(send).toHaveBeenCalledExactlyOnceWith(1, "Done, I think", []);
  });

  it("sends a checkpoint back, and says so", async () => {
    const step = {
      key: "ship", title: "Ship", status: "waiting", waitingFor: "user", skipped: false, sortOrder: 0, activeWorkerId: null, workerIds: [], artifact: null, decision: null,
      gateQuestion: "Ship it?", gateOptions: ["通过", "打回"], gateSummaryMd: null, gateRecommended: null, gateAskMessageId: 5, gateCheckpoint: true, createdAt: 1, updatedAt: 1,
    } as const;
    const graph = { id: 7, projectId: 1, pmId: 1, conversationId: 1, title: "Release", status: "active", originMsgId: null, nodes: [step], edges: [], createdAt: 1, updatedAt: 1, completedAt: null, readySince: null } as unknown as TaskGraph;
    const { reply } = await open({ router: emptyRouterSlice(), activeTaskGraphs: [graph], conversations: [makeConvSnapshot([ask(5, { gateRef: { graphId: 7, nodeKey: "ship", checkpoint: true } })], { conversation: { id: 1, pmId: 1 } })] });
    expect(says()).toEqual(["Say what to change to send it back", "Send back"]);
    write("Not yet");
    enter();
    const path = `/d/${TOKYO}/api/task-graphs/7/nodes/ship/decide`;
    expect(posts(path)).toMatchObject([{ choice: null, note: "Not yet" }]);
    await reply(path, { graph: { ...graph, nodes: [{ ...step, status: "running", waitingFor: null, gateAskMessageId: null }] }, messageId: 9 });
    expect([box().value, screen.queryByRole("group", { name: "Question" })]).toEqual(["", null]);
  });
});

describe("the cross", () => {
  it("closes every question that was asked until then, and the box is for messages again", async () => {
    const { push, send, show } = await open();
    press("Not now");
    expect(screen.queryByRole("group", { name: "Question" })).toBeNull();
    expect(says()).toEqual(MESSAGE);
    // It was asked before, and only becomes known now.
    for (const change of arrives(4)) push(change);
    expect(screen.queryByRole("group", { name: "Question" })).toBeNull();
    show(WORKER);
    show(1);
    write("Go on");
    enter();
    expect(send).toHaveBeenCalledExactlyOnceWith(1, "Go on", []);
    for (const change of arrives(7, 13)) push(change);
    expect(question()).toHaveTextContent(/^Question 7\?AYes/);
    expect(says()).toEqual(REPLY);
    expect(sentTo()).toEqual([]);
  });

  it("leaves words that were begun as an answer in the box, for a message", async () => {
    const { send } = await open();
    write("Ten minutes");
    press("Not now");
    enter();
    expect(send).not.toHaveBeenCalled();
    await settle();
    expect([box().value, says()[1]]).toEqual(["Ten minutes", "Send"]);
    enter();
    expect(send).toHaveBeenCalledExactlyOnceWith(1, "Ten minutes", []);
  });

  it("closes them all from a question that is already answered", async () => {
    const { push } = await open();
    push(messageChange(11, "message.updated", ask(5, { answered: true, chosenOption: "No 5" })));
    await settle();
    press("Not now");
    expect(screen.queryByRole("group", { name: "Question" })).toBeNull();
  });

  it("is undone by Work for one question alone, which is answered like any other", async () => {
    const { keyOf, reply } = await open();
    press("Not now");
    act(() => openCard(keyOf(6)));
    expect(question()).toHaveTextContent(/^Question 6\?AYes/);
    expect(screen.queryByRole("button", { name: "Previous question" })).toBeNull();
    await settle();
    write("In memory");
    enter();
    expect(posts(RESOLVE(6))).toMatchObject([{ optionIndex: null, note: "In memory" }]);
    await reply(RESOLVE(6), replied(6, "In memory"));
    expect(screen.queryByRole("group", { name: "Question" })).toBeNull();
    expect(says()).toEqual(MESSAGE);
  });

  it("says so when an answer that was on its way did not arrive", async () => {
    const { reply } = await open();
    write("Ten minutes");
    enter();
    press("Not now");
    expect([box().value, box().readOnly]).toEqual(["Ten minutes", true]);
    await reply(RESOLVE(5), { error: { code: "invalid", message: "No" } }, 400);
    expect(screen.getByRole("alert")).toHaveTextContent("Not sent. ");
    await settle();
    press("Dismiss");
    expect(screen.queryByRole("group", { name: "Question" })).toBeNull();
    expect([box().value, says()[1]]).toEqual(["Ten minutes", "Send"]);
  });
});
