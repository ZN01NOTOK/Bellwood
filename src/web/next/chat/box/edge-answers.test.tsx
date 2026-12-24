import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useMemo } from "react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyRouterSlice, type AppApprovalSummary, type Message, type RouterDecisionItem, type SandboxApprovalSummary, type StateSnapshot, type WaitingCoverage } from "../../../../shared/index.ts";
import { ChatHost } from "../../../chat-host.tsx";
import type { ShellContent } from "../../../components/WorkPanelShell.tsx";
import { DeviceReadsProvider, WaitingProvider } from "../../../data-view.ts";
import { DeviceScope } from "../../../device-scope.tsx";
import { SETTLE_MS } from "../../../limits.ts";
import { createLiveStreamStore } from "../../../stream-store.ts";
import { rig, secretSnapshot, TOKYO } from "../../../test-reads.ts";
import { changeOf, makeConvSnapshot, makeMessage, makeSession, messageChange, reachRemote } from "../../../test-utils.ts";
import { useDraftStore, useStagingStore } from "../../../upload.ts";
import { ChatBox } from "../ChatBox.tsx";
import { SideChat } from "../SideChat.tsx";
import { keptCards, openCard } from "./kept-cards.ts";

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
const posts = (path: string) => vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url) === path && init?.method === "POST").map(([, init]) => JSON.parse(String(init!.body)) as { clientId: string; optionIndex: number; decision?: string });
const sentTo = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => String(url));
const proof = (id: number, chosenOption = `Yes ${id}`) => ({ item: item(id, { status: "resolved", resolution: { chosenIndex: 0, chosenOption, note: "", actor: "router", resolvedAt: 1, clientId: posts(RESOLVE(id)).at(-1)!.clientId } }) });

async function open(over: Partial<StateSnapshot> = {}, first = 1, isSide = false) {
  const own = rig();
  own.answer(`/d/${TOKYO}/api/state`, snapshot(over));
  await own.start();
  await reachRemote(own.socketOf(TOKYO));
  const send = vi.fn();
  const streams = createLiveStreamStore();
  const hub = { stop: vi.fn(), rewind: vi.fn(() => null), retrySend: vi.fn() };
  function Shell({ children }: { children: ReactNode }) {
    const drafts = useDraftStore<string>(false);
    const staging = useStagingStore<string>();
    const content = useMemo(() => ({ send, actions: { retry: {}, onRetryMessage: vi.fn() }, openManageProviders: vi.fn(), handleLoadOlder: vi.fn(), drafts, staging }) as unknown as ShellContent, [drafts, staging]);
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
  return { ...own, reply, push, keyOf, send, show: (id: number) => view.rerender(at(id)) };
}

const settle = () => act(async () => { vi.advanceTimersByTime(SETTLE_MS); });
const question = () => screen.getByRole("group", { name: "Question" });
const permission = () => screen.getByRole("group", { name: "Permission" });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const isOff = (name: string | RegExp) => button(name).getAttribute("aria-disabled") === "true";

beforeEach(() => {
  localStorage.clear();
  keptCards.setState({ folded: [], opened: null });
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
