import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Message } from "../../../shared/index.ts";
import { agentTextOf, MESSAGE_PAGE_SIZE, sentFileUrl } from "../../../shared/index.ts";
import type { TurnSummary } from "../../../shared/turn.ts";
import { cardAnswers } from "../../card-answers.ts";
import { localClient } from "../../client.ts";
import { startShell } from "../../desktop-start.ts";
import { PlaybackRecovery } from "../../playback-recovery.ts";
import { revokeReadScope } from "../../read-scope.ts";
import { createLiveStreamStore } from "../../stream-store.ts";
import { makeAttachment, makeConversation, makeMessage, makeSession, makeSystemMessage, makeToolMessage, makeUserMessage, makeWorkerLine } from "../../test-utils.ts";
import { DEFAULT_UI_SCALE, saveUiScale } from "../../ui-scale.ts";
import { heightOf, isLog, layout, listOf, mockChatLayout, paragraphRect, rowTop, VIEW_PX } from "../../chat-log-fixture.ts";
import { ChatLog } from "./index.tsx";
import type { ChatLogProps, ChatSource } from "./index.tsx";

const LAYOUT_CSS = readFileSync(join(import.meta.dirname, "layout.css"), "utf8");
const settle = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

beforeEach(mockChatLayout);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (Element.prototype as Partial<Element>).scrollTo;
  localStorage.clear();
  act(() => {
    saveUiScale(DEFAULT_UI_SCALE);
    revokeReadScope({ kind: "session" });
  });
});

const turnOf = (input: number, outputs: number[], over: Partial<TurnSummary> = {}): TurnSummary => ({
  id: 900 + input, sessionId: 1, conversationId: 1, cause: "input", status: "ended", outcome: "ok", stopSource: null, failureReason: null, parentTurnId: null,
  startedAt: 1_000, endedAt: 181_000, durationMs: 180_000, firstOutputId: outputs[0] ?? null, lastOutputId: outputs.at(-1) ?? null,
  inputs: [{ messageId: input, role: "opening", afterMessageId: null }], background: null, ...over,
});

const sourceOf = (messages: Message[], over: Partial<ChatSource> & { turns?: TurnSummary[]; hasMore?: boolean; conversation?: Parameters<typeof makeConversation>[0] } = {}): ChatSource => {
  const { turns, hasMore = false, conversation, ...rest } = over;
  return {
    view: { conversation: makeConversation(conversation), messages, hasMore, ...(turns ? { turns } : {}) } as ChatSource["view"],
    session: null, pending: [], older: undefined, snapshotRev: 1, streams: undefined, loadOlder: () => {}, ...rest,
  };
};

function show(source: ChatSource, props: Partial<ChatLogProps> = {}) {
  const client = new QueryClient();
  const at = (next: ChatSource, more: Partial<ChatLogProps> = {}) => <QueryClientProvider client={client}><ChatLog device="" source={next} {...props} {...more} /></QueryClientProvider>;
  const view = render(at(source));
  return { ...view, show: (next: ChatSource, more?: Partial<ChatLogProps>) => view.rerender(at(next, more)) };
}

/** Questions and answers in turns, each one row high. */
const talk = (rows: number, conversationId = 1, from = 1): Message[] =>
  Array.from({ length: rows }, (_, i) => i + from).map((id) => (id % 2 === 1 ? makeUserMessage({ id, conversationId, text: `question ${id}` }) : makeMessage({ id, conversationId, text: `answer ${id}` })));

const log = () => screen.getByRole("log", { name: "Messages" });
const topOf = (id: number) => { const row = log().querySelector<HTMLElement>(`[data-message-id="${id}"]`)?.closest<HTMLElement>("[data-index]"); return row ? rowTop(row) - log().scrollTop : null; };
/** Scrolls up until the message stands that far below the top. Rows on the way are only guessed until they are drawn. */
async function read(id: number, top: number) {
  fireEvent.wheel(log(), { deltaY: -50 });
  for (let i = 0; i < 100 && topOf(id) !== top; i++) {
    log().scrollTop += (topOf(id) ?? top - VIEW_PX) - top;
    fireEvent.scroll(log());
    await settle();
  }
  expect(topOf(id)).toBe(top);
}

describe("conversation pictures", () => {
  const picture = makeAttachment({ name: "map.png", mime: "image/png" });
  const own = (rewound = false) => makeUserMessage({ id: 1, text: "Here", meta: { attachments: [picture], rewound } });
  const open = () => fireEvent.click(screen.getByRole("button", { name: picture.name }));

  it("leaves a message jump consumed and delegates only the ordinary attachment", async () => {
    const notes = makeAttachment({ id: "2222222222222222", name: "notes.txt", mime: "text/plain" });
    const message = makeUserMessage({ id: 1, text: "Look", meta: { attachments: [picture, notes] } });
    const onOpenFile = vi.fn();
    const onFocusDone = vi.fn();
    const source = sourceOf([message]);
    const view = show(source, { onOpenFile, onFocusDone, focus: { messageId: 1, n: 4 } });
    await settle();
    expect(onFocusDone).toHaveBeenCalledTimes(1);
    view.show(source, { focus: null });
    fireEvent.click(screen.getByRole("button", { name: notes.name }));
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: notes.id }));
    const trigger = screen.getByRole("button", { name: picture.name });
    open();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onFocusDone).toHaveBeenCalledTimes(1);
  });

  const sizes = () => [...log().querySelectorAll(".t-image")].map((image) => image.getAttribute("data-size"));
  const several = ["a", "b", "c"].map((name, i) => makeAttachment({ id: String(i).repeat(16), name: `${name}.png`, mime: "image/png" }));

  it("shows several pictures small, whoever sends them, and keeps the one picture of a reply large", async () => {
    const view = show(sourceOf([makeUserMessage({ id: 1, text: "", meta: { attachments: several } })]));
    await settle();
    expect(sizes()).toEqual(["small", "small", "small"]);
    view.show(sourceOf([own()]));
    expect(sizes()).toEqual(["own"]);
    const sent = several.map((file) => ({ ...file, href: `/work/${file.name}`, status: "saved", mtime: null }));
    const reply = (text: string, files = sent) => makeMessage({ id: 2, text, meta: { files } });
    view.show(sourceOf([reply("Here", sent.slice(0, 1))]));
    expect(sizes()).toEqual(["reply"]);
    view.show(sourceOf([reply("Here")]));
    expect(sizes()).toEqual(["small", "small", "small"]);
    const [a, b, c] = sent.map((file) => `![${file.name}](${file.href})`);
    view.show(sourceOf([reply(`${a}\n${b}\n\n${c}`)]));
    expect(sizes()).toEqual(["small", "small", "small"]);
    view.show(sourceOf([reply(`Before\n\n${a}\n\nAfter\n\n${b}\n\nThe end\n\n${c}`)]));
    expect(sizes()).toEqual(["reply", "reply", "reply"]);
  });

  it("drops a pending attachment that the server reports missing", async () => {
    const pending = { clientId: "a", conversationId: 1, pmId: 1, createdAt: 1, text: "", attachments: [picture], phase: "sending" as const };
    const view = show(sourceOf([], { pending: [pending] }));
    await settle();
    open();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    view.show(sourceOf([], { pending: [{ ...pending, phase: "failed", failure: "attachments_missing" }] }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: picture.name })).toBeNull();
  });

  it("opens only marked reply pictures, even when another Markdown image spells the same URL", async () => {
    const url = sentFileUrl(picture);
    const file = { ...picture, href: "/work/map.png", status: "saved", mtime: null };
    const text = `![Plan](${file.href}) ![Other](${url}) ![External](https://example.invalid/map.png)`;
    const reply = makeMessage({ id: 2, text, meta: { files: [file] } });
    const onOpenFile = vi.fn();
    const view = show(sourceOf([reply]), { onOpenFile });
    const trigger = await screen.findByRole("button", { name: "Plan" });
    expect(screen.queryByRole("button", { name: /Other|External/ })).toBeNull();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: picture.name });
    expect(dialog.querySelector("img")?.getAttribute("src")).toContain(url);
    expect(onOpenFile).not.toHaveBeenCalled();
    view.show(sourceOf([{ ...reply, meta: { files: [] } }]));
    expect(dialog).not.toBeInTheDocument();
    view.show(sourceOf([reply]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes on rewind, access removal or a device change without reopening on return", async () => {
    const source = sourceOf([own()]);
    const view = show(source);
    await settle();
    open();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    view.show(sourceOf([own(true)]));
    expect(screen.queryByRole("dialog")).toBeNull();
    view.show(source);
    expect(screen.queryByRole("dialog")).toBeNull();
    open();
    act(() => revokeReadScope({ kind: "conversation", device: "", pmId: 1, conversationId: 1 }));
    expect(screen.queryByRole("dialog")).toBeNull();
    view.show(source, { device: "peer" });
    view.show(source);
    await settle();
    open();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    view.show(source, { device: "peer" });
    view.show(source);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the viewer when its row scrolls out and returns focus to the surviving log", async () => {
    const messages = talk(200);
    messages[198] = { ...messages[198]!, meta: own().meta };
    show(sourceOf(messages));
    await settle();
    const scroll = log();
    const trigger = screen.getByRole("button", { name: picture.name });
    fireEvent.click(trigger);
    fireEvent.wheel(scroll, { deltaY: -500 });
    scroll.scrollTop = 0;
    fireEvent.scroll(scroll);
    await settle();
    expect(trigger).not.toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(scroll).toHaveFocus());
  });
});

describe("Copy", () => {
  const parts = [makeUserMessage({ id: 1, text: "fix  it\n/now" }), makeMessage({ id: 2, text: "Looking" }), makeToolMessage({ id: 3, text: "Bash: pnpm test", meta: { name: "Bash" } }), makeMessage({ id: 4, text: "**Fixed**\n\n- one" })];
  const wholeReply = "Looking\n\n**Fixed**\n\n- one";
  const copies = () => screen.queryAllByRole("button", { name: "Copy" });

  const isBefore = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  it("stands once under a reply that is done, which it takes whole, and never under your message", async () => {
    const running = turnOf(1, [2, 3, 4], { status: "running", outcome: null, endedAt: null, durationMs: null });
    const view = show(sourceOf(parts, { turns: [running], session: makeSession({ status: "running", activity: "working", activeTurnId: running.id }) }));
    const text = screen.getByText("Fixed");
    expect(copies()).toHaveLength(0);
    view.show(sourceOf(parts, { turns: [turnOf(1, [2, 3, 4])] }));
    expect(screen.getByText("Fixed")).toBe(text);
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText");
    const [reply] = copies();
    expect(copies()).toHaveLength(1);
    expect(isBefore(text, reply!)).toBe(true);
    expect(isBefore(screen.getByRole("button", { name: "Worked for 3m" }), screen.getByText("Looking"))).toBe(true);
    expect(reply!.closest("[data-message-id]")).toHaveTextContent("Fixed");
    expect(reply!.closest(".t-reply")).toContainElement(screen.getByText("Looking"));
    await user.click(reply!);
    expect(write.mock.calls).toEqual([[wholeReply]]);
  });

  it("says that it failed and copies on the next press", async () => {
    show(sourceOf(parts, { turns: [turnOf(1, [2, 3, 4])] }));
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("denied"));
    const fallback = vi.fn(() => false);
    Object.defineProperty(document, "execCommand", { configurable: true, value: fallback });
    try {
      const [button] = copies();
      button!.focus();
      await user.keyboard("{Enter}");
      expect(fallback).toHaveBeenCalledExactlyOnceWith("copy");
      expect(screen.getByText("Couldn’t copy")).toHaveAttribute("aria-live", "polite");
      expect(button).toHaveFocus();
      expect(button).toHaveAttribute("data-kept");
      await user.keyboard("{Enter}");
      expect(write).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenNthCalledWith(2, wholeReply);
      expect(screen.queryByText("Couldn’t copy")).toBeNull();
      expect(button).toHaveAccessibleName("Copied");
      expect(button).toHaveAttribute("data-kept");
    } finally {
      delete (document as Partial<Document>).execCommand;
    }
  });

  it("stands under a reply whose time is not known, and under one that stopped", () => {
    const view = show(sourceOf([parts[0]!, parts[1]!]));
    expect(copies()).toHaveLength(1);
    expect(isBefore(screen.getByText("Looking"), copies()[0]!)).toBe(true);
    view.show(sourceOf(parts, { turns: [turnOf(1, [2, 3, 4], { outcome: "interrupted" })] }));
    expect(isBefore(screen.getByRole("button", { name: "Stopped after 3m" }), screen.getByText("Looking"))).toBe(true);
    expect(isBefore(screen.getByText("Fixed"), copies()[0]!)).toBe(true);
    view.show(sourceOf([parts[0]!, parts[2]!], { turns: [turnOf(1, [3], { outcome: "interrupted" })] }));
    expect(screen.getByRole("button", { name: "Stopped after 3m" })).toBeInTheDocument();
    expect(copies()).toHaveLength(0);
  });

  it("stays between a reply and the answer that you chose for its question", () => {
    const ask = makeMessage({ id: 2, text: "Merge it?", meta: { needsUser: true, options: ["Yes", "No"], answered: true, chosenOption: "Yes" } });
    show(sourceOf([parts[0]!, ask], { turns: [turnOf(1, [2])] }));
    const [answer] = screen.getAllByText("Yes");
    expect(screen.getByText("Worked for 3m").compareDocumentPosition(answer!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows an answer once, where it was given, and moves it there from under its question", () => {
    const ask = makeMessage({ id: 2, text: "Merge it?", meta: { needsUser: true, options: ["Yes", "No"], answered: true, chosenOption: "Yes", answerNote: "On Friday" } });
    const later = [makeUserMessage({ id: 3, text: "Something else" }), makeMessage({ id: 4, text: "Done" })];
    const wake = makeSystemMessage({ id: 5, status: "queued", text: "【Router 拍板】关于「Merge it?」\n定案：Yes\n补充说明：On Friday", event: { event: "pm.wakeup", source: "router", ref: "router-resolve:1:click" } });
    const other = makeSystemMessage({ id: 6, status: "queued", text: "【Step ready】 Dispatch it", event: { event: "pm.wakeup", source: "task_graph", ref: "ready" } });
    const answer = () => screen.getByText(/^Yes\s+On Friday$/);
    const view = show(sourceOf([ask, ...later]));
    expect(isBefore(answer(), screen.getByText("Something else"))).toBe(true);
    view.show(sourceOf([ask, ...later, wake, other]));
    expect(isBefore(screen.getByText("Done"), answer())).toBe(true);
    expect(isBefore(answer(), screen.getByText("Step ready"))).toBe(true);
    expect(answer().closest(".t-own")).not.toBeNull();
    expect(screen.queryByText("Router 拍板")).toBeNull();
    view.show(sourceOf([...later, wake]));
    expect(answer()).toBeInTheDocument();
  });

  it("shows the picture that came with an answer and opens it, under its question and where it was given", () => {
    const shot = makeAttachment({ id: "a1b2c3d4e5f60718", name: "shot.png", path: "/up/a1b2c3d4e5f60718/shot.png", mime: "image/png" });
    const note = agentTextOf({ text: "Like this", meta: { attachments: [shot] } });
    const ask = makeMessage({ id: 2, text: "Merge it?", meta: { needsUser: true, answered: true, answerNote: note } });
    const wake = makeSystemMessage({ id: 5, status: "queued", text: `【Router 拍板】关于「Merge it?」\n补充说明：${note}`, event: { event: "pm.wakeup", source: "router", ref: "router-resolve:1:click" } });
    const view = show(sourceOf([ask]));
    for (const messages of [[ask], [ask, wake], [wake]]) {
      view.show(sourceOf(messages));
      expect(screen.getByText("Like this").closest(".t-own")).not.toBeNull();
      expect(screen.queryByText(/用户随消息|\/up\//)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "shot.png" }));
      const dialog = screen.getByRole("dialog", { name: "shot.png" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      expect(screen.queryByRole("dialog")).toBeNull();
    }
  });

  it("leaves nothing of a message that was taken back, and only an outline of one that was not sent", () => {
    show(sourceOf([makeUserMessage({ id: 1, text: "never mind", meta: { rewound: true } }), makeUserMessage({ id: 2, text: "not sent yet", status: "cancelled" })]));
    expect(screen.queryByText("never mind")).toBeNull();
    expect(screen.getByText("not sent yet").closest("[data-waiting]")).not.toBeNull();
    expect(copies()).toHaveLength(0);
  });
});

describe("a piece of work", () => {
  const work = [makeUserMessage({ id: 1, text: "fix it" }), makeToolMessage({ id: 2, text: "Read: src/retry.ts", meta: { name: "Read" } }), makeToolMessage({ id: 3, text: "Bash: pnpm test", meta: { name: "Bash" } }), makeMessage({ id: 4, text: "It is fixed" })];

  it("shows the reply first and opens the steps on request", async () => {
    show(sourceOf(work, { turns: [turnOf(1, [2, 3, 4])] }));
    expect(screen.getByText("It is fixed")).toBeInTheDocument();
    expect(screen.queryByText("Read retry.ts")).toBeNull();
    const line = screen.getByRole("button", { name: "Worked for 3m" });
    await userEvent.click(line);
    expect(line).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Read retry.ts")).toBeInTheDocument();
    expect(screen.getByText("Command")).toBeInTheDocument();
    expect(screen.queryByText("pnpm test")).toBeNull();
    await userEvent.click(line);
    expect(screen.queryByText("Read retry.ts")).toBeNull();
  });

  it("keeps the raw error out of sight until the stopped line is opened", async () => {
    show(sourceOf(work, { turns: [turnOf(1, [2, 3, 4], { outcome: "failed", failureReason: "TypeError: boom" })] }));
    expect(screen.queryByText("TypeError: boom")).toBeNull();
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText");
    await user.click(screen.getByRole("button", { name: "Stopped after 3m" }));
    expect(screen.getByText("TypeError: boom")).toBeInTheDocument();
    await user.click(screen.getAllByRole("button", { name: "Copy" })[0]!);
    expect(write).toHaveBeenLastCalledWith("TypeError: boom");
  });

  it("says that a delivered message stopped only while nothing answered it", () => {
    const failed = makeUserMessage({ id: 1, text: "go", status: "failed", failureReason: "ENOENT", meta: { deliveryConfirmed: true } });
    const view = show(sourceOf([failed]));
    expect(screen.getByRole("button", { name: "It stopped" })).toBeInTheDocument();
    view.show(sourceOf([failed, makeMessage({ id: 2, text: "done after all" })], { turns: [turnOf(1, [2])] }));
    expect(screen.queryByText("It stopped")).toBeNull();
  });

  const checklistOf = (...statuses: string[]) => ["write", "test", "ship"].map((title, i) => ({ id: `c${i}`, title, activeTitle: null, status: statuses[i] }));
  const withSteps = (checklist: ReturnType<typeof checklistOf>, turn: Parameters<typeof turnOf>[2], session?: ReturnType<typeof makeSession>) =>
    sourceOf([makeUserMessage({ id: 1 }), makeMessage({ id: 2, kind: "checklist", text: "", collapsed: true, meta: { checklist } })], { turns: [turnOf(1, [2], turn)], ...(session ? { session } : {}) });
  const runningTurn = { status: "running", outcome: null, endedAt: null, durationMs: null } as const;
  const session = makeSession({ status: "running", activity: "working", activeTurnId: 901 });
  const list = (id: number, ...states: string[]) => makeMessage({ id, kind: "checklist", text: "", collapsed: true, meta: { checklist: checklistOf(...states) } });

  it("never promotes a held tool or another turn's snapshot into current work", () => {
    const held = makeSession({ ...session, vendor: "codex", step: { type: "tool_use", name: "Read", input: { file_path: "/private/held.ts" } }, stepStartedAt: 1000 });
    const live = (turnId?: number) => sourceOf(work.slice(0, 2), {
      turns: [turnOf(1, [2], runningTurn)],
      session: { ...held, toolActivity: turnId === undefined ? undefined : {
        turnId, version: 1, total: 1, background: 0, items: [{ id: 2, startedAt: 1000, fact: { action: "read", target: "current.ts" }, background: false }],
      } },
    });
    const view = show(live());
    const line = () => document.querySelector('[data-work="now"]');
    expect(line()).toHaveTextContent("Working");
    view.show(live(901));
    expect(line()).toHaveTextContent("Reading current.ts");
    view.show(live(900));
    expect(line()).toHaveTextContent(/^Working$/);
  });

  it("keeps the visible tool when a history page supplies its checklist and honors a later collapse", async () => {
    const turn = turnOf(1, [2, 4]);
    const view = show(sourceOf(work.slice(2), { turns: [turn], hasMore: true }));
    await userEvent.click(screen.getByRole("button", { name: "Worked for 3m" }));
    expect(screen.getByText("Command")).toBeVisible();
    const full = () => sourceOf([work[0]!, list(2, "in_progress", "pending", "pending"), ...work.slice(2)], { turns: [turn] });
    view.show(full());
    expect(screen.getByText("Command")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "write" }));
    view.show(full());
    expect(screen.queryByText("Command")).toBeNull();
  });

  it("opens a small group beyond a full activity window with the keyboard", async () => {
    const many = Array.from({ length: MESSAGE_PAGE_SIZE * 4 }, (_, i) => makeToolMessage({ id: i + 3 }));
    const next = many.length + 3;
    const rows = [work[0]!, list(2, "in_progress", "pending", "pending"), ...many,
      list(next, "completed", "in_progress", "pending"), makeToolMessage({ id: next + 1, text: "Read: final.ts", meta: { name: "Read" } })];
    show(sourceOf(rows, { turns: [turnOf(1, [2, next + 1])] }));
    await userEvent.click(screen.getByRole("button", { name: "Worked for 3m" }));
    await userEvent.click(screen.getByRole("button", { name: "write" }));
    await userEvent.keyboard("{Tab}{Enter}");
    expect(screen.getByRole("button", { name: "test" })).toHaveFocus();
    expect(screen.getByText("Read final.ts")).toBeVisible();
    expect(screen.getByRole("region").querySelectorAll("li").length).toBeLessThanOrEqual(2 * MESSAGE_PAGE_SIZE);
  });

  it.each(["jump", "backward", "forward"])("follows navigation to a link outside the activity in the same turn (%s)", async (direction) => {
    layout.rowPx = 900;
    const ended = direction === "forward";
    const reply = makeMessage({ id: 4, text: "[Guide](https://example.invalid/guide)" });
    const live = (extra: Message[] = []) => sourceOf([...work.slice(0, 3), reply, ...extra], {
      turns: [turnOf(1, [2, 4 + extra.length], ended ? {} : runningTurn)], session: ended ? null : session,
    });
    const view = show(live());
    const button = document.querySelector<HTMLButtonElement>("[data-work] button")!;
    await userEvent.click(button);
    await userEvent.tab();
    const area = screen.getByRole("region");
    expect(area).toHaveFocus();
    Object.defineProperty(area, "scrollHeight", { value: 600 });
    area.scrollTop = 80;
    fireEvent.scroll(area);
    if (direction === "jump") {
      const jump = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => { log().scrollTop = 120; });
      view.show(live(), { focus: { messageId: 4, n: 1 } });
      expect(jump).toHaveBeenCalled();
    } else {
      if (!ended) {
        await userEvent.tab({ shift: true });
        expect(button).toHaveFocus();
      }
      await userEvent.tab({ shift: !ended });
      expect(screen.getByRole("link", { name: "Guide" })).toHaveFocus();
      log().scrollTop = 120;
    }
    expect(log().scrollTop).toBe(120);
    view.show(live([makeToolMessage({ id: 5 })]));
    expect(log().scrollTop).toBe(120);
    expect(area.scrollTop).toBe(80);
    if (direction === "jump") return;
    log().scrollTop = 650;
    if (!ended) await userEvent.tab();
    await userEvent.tab({ shift: ended });
    expect(area).toHaveFocus();
    log().scrollTop = 680;
    view.show(live([makeToolMessage({ id: 5 }), makeToolMessage({ id: 6 })]));
    expect(log().scrollTop).toBe(650);
    await userEvent.keyboard("{Escape}");
    expect(button).toHaveFocus();
  });

  it("opens below the button and keeps focus and the same work through a checklist change and completion", async () => {
    const messages = [work[0]!, list(2, "in_progress", "pending", "pending"), work[2]!];
    const live = () => sourceOf([...messages], { turns: [turnOf(1, [2, messages.length], runningTurn)], session });
    const view = show(live());
    const button = document.querySelector<HTMLButtonElement>('[data-work="now"] button')!;
    await userEvent.click(button);
    expect(button.compareDocumentPosition(screen.getByText("Command")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    messages.push(list(4, "completed", "in_progress", "pending"));
    view.show(live());
    expect(button).toHaveFocus();
    const region = screen.getByRole("region", { name: "Activity" });
    expect(button).toHaveAttribute("aria-controls", region.id);
    act(() => region.focus());
    view.show(sourceOf(messages, { turns: [turnOf(1, [2, 4])] }));
    expect(screen.getByText("Command")).toBeInTheDocument();
    expect(screen.getByRole("region")).toHaveFocus();
    expect(screen.getByRole("region")).toHaveAttribute("id", region.id);
    const done = screen.getByRole("button", { name: "Worked for 3m" });
    expect(done).toHaveAttribute("aria-expanded", "true");
    await userEvent.keyboard("{Escape}");
    expect(done).toHaveFocus();
    expect(done).toHaveAttribute("aria-expanded", "false");
  });

  it.each([false, true])("hands focus to the stopped line with expanded=%s", async (expanded) => {
    const view = show(sourceOf(work, { turns: [turnOf(1, [2, 4], runningTurn)], session }));
    const button = document.querySelector<HTMLButtonElement>('[data-work="now"] button')!;
    if (expanded) await userEvent.click(button);
    else act(() => button.focus());
    view.show(sourceOf(work, { turns: [turnOf(1, [2, 4], { outcome: "interrupted" })] }));
    const stopped = screen.getByRole("button", { name: "Stopped after 3m" });
    expect(stopped).toHaveFocus();
    expect(stopped).toHaveAttribute("aria-expanded", String(expanded));
  });

  it("leaves focus outside the activity and resets disclosure state on a different device", async () => {
    const source = sourceOf(work, { turns: [turnOf(1, [2, 4], runningTurn)], session });
    const view = show(source);
    await userEvent.click(document.querySelector('[data-work="now"] button')!);
    const log = screen.getByRole("log");
    act(() => log.focus());
    view.show(sourceOf(work, { turns: [turnOf(1, [2, 4])] }));
    expect(log).toHaveFocus();
    expect(screen.getByRole("region")).toBeInTheDocument();
    view.show(source, { device: "remote" });
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("bounds the displayed tail and keeps the same activity node on an append", () => {
    const tools = Array.from({ length: 3 * MESSAGE_PAGE_SIZE }, (_, i) => makeToolMessage({ id: i + 2 }));
    const live = (count: number) => sourceOf([work[0]!, ...tools.slice(0, count)], { turns: [turnOf(1, [2, count + 1], runningTurn)], session });
    const view = show(live(tools.length - 1));
    fireEvent.click(document.querySelector('[data-work="now"] button')!);
    const last = screen.getByRole("region").querySelectorAll("li");
    expect(last).toHaveLength(MESSAGE_PAGE_SIZE * 2);
    view.show(live(tools.length));
    expect(last[last.length - 1]?.nextElementSibling).toHaveAttribute("data-activity", String(tools.length + 1));
  });
  const marks = () => ["write", "test", "ship"].map((name) => screen.getByText(name).closest(".t-check-row")!.querySelector("[data-mark]")!.getAttribute("data-mark"));
  const current = () => [...document.querySelectorAll('[aria-current="step"]')].map((row) => row.textContent);

  it("lists the steps in the order of the data and marks what is done and what is done now", () => {
    show(withSteps(checklistOf("completed", "in_progress", "pending"), runningTurn, makeSession({ status: "running", activity: "working", activeTurnId: 901 })));
    const steps = ["write", "test", "ship"].map((name) => screen.getByText(name));
    expect(steps[0]!.compareDocumentPosition(steps[1]!) & steps[1]!.compareDocumentPosition(steps[2]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(marks()).toEqual(["done", "notDone", "notDone"]);
    expect(current()).toEqual(["test"]);
  });

  it("guesses no current step while the data names none", () => {
    show(withSteps(checklistOf("completed", "pending", "pending"), runningTurn, makeSession({ status: "running", activity: "working", activeTurnId: 901 })));
    expect(marks()).toEqual(["done", "notDone", "notDone"]);
    expect(current()).toEqual([]);
  });

  it.each([["ok", "Worked for 3m"], ["interrupted", "Stopped after 3m"], ["failed", "Stopped after 3m"]] as const)("leaves no current step after work that ended as %s", async (outcome, line) => {
    show(withSteps(checklistOf("completed", "in_progress", "pending"), { outcome }));
    await userEvent.click(screen.getByRole("button", { name: line }));
    expect(marks()).toEqual(["done", "notDone", "notDone"]);
    expect(current()).toEqual([]);
  });
});

describe("Workers", () => {
  const line = makeWorkerLine({ id: 5, line: { title: "Split quotas", event: "report", status: "done" } });

  it("are only shown where they have no place to open", () => {
    show(sourceOf([line]));
    expect(screen.getByText("Split quotas")).toBeInTheDocument();
    expect(within(log()).queryByRole("button")).toBeNull();
  });

  it("open from the whole row", async () => {
    const onOpenWorker = vi.fn();
    show(sourceOf([line]), { onOpenWorker });
    await userEvent.click(within(log()).getByRole("button", { name: /Split quotas/ }));
    expect(onOpenWorker).toHaveBeenCalledExactlyOnceWith(30);
  });

  it("say where they left the plan and link their pull request", () => {
    const text = "=== 汇报 ===\n状态: 做完了\n摘要: All done\nPR: https://github.com/acme/app/pull/42\n偏离: Kept the old flag\n=== 汇报结束 ===";
    show(sourceOf([makeMessage({ id: 6, conversationId: 30, text })], { conversation: { id: 30, kind: "worker" } }));
    expect(screen.getByText("All done")).toBeInTheDocument();
    expect(screen.getByText("Changed from the plan: Kept the old flag")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Pull request #42" })).toHaveAttribute("href", "https://github.com/acme/app/pull/42");
    expect(screen.queryByText(/=== /)).toBeNull();
  });
});

describe("earlier messages", () => {
  it("offer another try after a failure and ask by themselves only when there is none", async () => {
    const loadOlder = vi.fn();
    const view = show(sourceOf([makeSystemMessage({ id: 9 })], { hasMore: true, older: "error", loadOlder }));
    expect(loadOlder).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(loadOlder).toHaveBeenCalledExactlyOnceWith(1);
    view.show(sourceOf([makeSystemMessage({ id: 9 })], { hasMore: true, older: "loading", loadOlder }));
    expect(screen.getByText("Couldn’t load earlier messages")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Try again/ })).toHaveAttribute("aria-busy", "true");
    view.show(sourceOf([makeSystemMessage({ id: 9 })], { hasMore: true, loadOlder }));
    expect(loadOlder).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("do not move what is being read", async () => {
    const later = talk(60, 1, 41);
    const view = show(sourceOf(later, { hasMore: true }));
    await settle();
    await read(52, 70);
    view.show(sourceOf([...talk(40), ...later], { hasMore: true }));
    await settle();
    expect(topOf(52)).toBe(70);
  });
});

describe("old history that a jump opened", () => {
  const all = [...talk(3_000)];
  const wake = (id: number, clientId: string) => makeSystemMessage({ id, status: "queued", text: "【Router 拍板】关于「Which one?」\n补充说明：The blue one", dedupeKey: `system:1:pm.wakeup:router-resolve:1:${clientId}`, event: { event: "pm.wakeup", source: "router", ref: `router-resolve:1:${clientId}` } });
  const live = (...more: Message[]) => ({ ...sourceOf([...all.slice(-20), ...more], { hasMore: true }) });
  const arrive = (clientId: string) => act(() => cardAnswers.arrivedLast.setState(({ count }) => ({ clientId, count: count + 1 })));
  const isAtEnd = () => log().scrollTop === log().scrollHeight - VIEW_PX;
  async function open() {
    vi.spyOn(localClient, "fetchOlderMessages").mockImplementation(async (_id, before) => {
      const earlier = all.filter(({ id }) => id < before);
      return { messages: earlier.slice(-MESSAGE_PAGE_SIZE), hasMore: earlier.length > MESSAGE_PAGE_SIZE };
    });
    const view = show(live());
    view.show(live(), { focus: { messageId: 201, n: 1 } });
    await screen.findByText("question 201");
    view.show(live(), { focus: null });
    await settle();
    expect(screen.queryByText("answer 3000")).toBeNull();
    return view;
  }

  it.each(["the line first", "the receipt first"])("is left for the end once an answer from this window has arrived, %s", async (order) => {
    const view = await open();
    const steps = [() => view.show(live(wake(3_001, "mine"))), () => arrive("mine")];
    for (const step of order === "the line first" ? steps : steps.reverse()) step();
    expect(await screen.findByText("The blue one")).toBeInTheDocument();
    await settle();
    expect(isAtEnd()).toBe(true);
  });

  it("stays for an answer from elsewhere, and for one from here to another project", async () => {
    const view = await open();
    view.show(live(wake(3_001, "elsewhere")));
    arrive("another");
    await settle();
    expect(screen.getByText("question 201")).toBeInTheDocument();
    expect(screen.queryByText("The blue one")).toBeNull();
  });

  it("is left for a message from here too", async () => {
    const view = await open();
    view.show({ ...live(), pending: [{ clientId: "a", conversationId: 1, pmId: 1, createdAt: 1, text: "Go on", attachments: [], phase: "sending" }] });
    expect(await screen.findByText("Go on")).toBeInTheDocument();
    await settle();
    expect(isAtEnd()).toBe(true);
  });
});

describe("the reader's place", () => {
  const a = sourceOf(talk(80));
  const b = sourceOf(talk(80, 2), { conversation: { id: 2 } });

  it("opens at the end", async () => {
    show(a);
    await settle();
    expect(screen.getByText("answer 80")).toBeInTheDocument();
    expect(log().scrollTop).toBe(log().scrollHeight - VIEW_PX);
  });

  it("comes back after another conversation, and the end stays the end", async () => {
    const view = show(a);
    await settle();
    await read(22, 70);
    view.show(b);
    await settle();
    expect(log().scrollTop).toBe(log().scrollHeight - VIEW_PX);
    view.show(a);
    await settle();
    expect(topOf(22)).toBe(70);
    view.show(b);
    await settle();
    expect(log().scrollTop).toBe(log().scrollHeight - VIEW_PX);
  });

  it("belongs to one computer", async () => {
    const view = show(a);
    await settle();
    await read(22, 70);
    view.show(b);
    view.show(a, { device: "peer" });
    await settle();
    expect(log().scrollTop).toBe(log().scrollHeight - VIEW_PX);
    view.show(b);
    view.show(a);
    await settle();
    expect(topOf(22)).toBe(70);
  });

  it("is forgotten when the conversation stops being readable", async () => {
    const view = show(a);
    await settle();
    await read(22, 70);
    view.show(b);
    act(() => revokeReadScope({ kind: "conversation", device: "", pmId: 1, conversationId: 1 }));
    view.show(a);
    await settle();
    expect(log().scrollTop).toBe(log().scrollHeight - VIEW_PX);
  });

  it("holds the same line at another text size", async () => {
    show(a);
    await settle();
    await read(21, -50);
    layout.rowPx = 120;
    act(() => saveUiScale("xl"));
    expect(topOf(21)).toBeCloseTo(-60);
  });

  describe("under the header of its panel", () => {
    const HEADER_PX = 56;
    let paddingPx = 12;
    beforeEach(() => {
      paddingPx = 12;
      const styles = document.head.appendChild(document.createElement("style"));
      // Only which element is positioned matters here, and jsdom has no layout.
      styles.textContent = LAYOUT_CSS.replaceAll('[data-look="new"][data-area="chat"] ', "");
      onTestFinished(() => styles.remove());
      const isPositioned = (el: Element) => getComputedStyle(el).position === "relative";
      vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
        return this.matches(".nc-rows") ? paddingPx + (isPositioned(this.closest('[role="log"]')!) ? 0 : HEADER_PX) : 0;
      });
      const rectOf = vi.mocked(Element.prototype.getBoundingClientRect).getMockImplementation()!;
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        const rect = rectOf.call(this);
        return this.closest("[data-index]") ? DOMRect.fromRect({ y: rect.y + paddingPx, width: rect.width, height: rect.height }) : rect;
      });
    });
    const seenTop = (id: number) => topOf(id)! + paddingPx;

    it("comes back to the same line after another conversation", async () => {
      const view = show(a);
      await settle();
      await read(41, 70);
      view.show(b);
      await settle();
      view.show(a);
      await settle();
      expect(topOf(41)).toBe(70);
    });

    it("holds the same line however often the text size changes", async () => {
      show(a);
      await settle();
      await read(41, -62);
      expect(seenTop(41)).toBe(-50);
      for (let i = 0; i < 4; i++) {
        for (const [scale, row, padding] of [["xl", 120, 14], [DEFAULT_UI_SCALE, 100, 12]] as const) {
          [layout.rowPx, paddingPx] = [row, padding];
          act(() => saveUiScale(scale));
          await settle();
          expect(seenTop(41)).toBeCloseTo(-row / 2);
        }
      }
    });
  });

  it("goes to the end with the focus on the log", async () => {
    show(a);
    expect(log()).toHaveAttribute("tabindex", "0");
    await read(22, 70);
    await userEvent.click(screen.getByRole("button", { name: "Scroll to bottom" }));
    expect(log().scrollTop).toBe(log().scrollHeight - VIEW_PX);
    expect(log()).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();
  });
});

function revealedHeight(block: HTMLElement) {
  const bands = [...block.style.maskSize.matchAll(/100% ([\d.]+)px/g)];
  return bands.reduce((sum, band) => sum + Number(band[1]), 0);
}

describe("a reply that is being written", () => {
  it("fits the finished reply while mounting the next one without a nested flush", async () => {
    layout.rowPx = 60;
    const footer = 27;
    const errors = vi.spyOn(console, "error");
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (isLog(this)) return VIEW_PX;
      return heightOf(this) + (this.dataset.index === "1" && this.querySelector('[data-work="done"]') ? footer : 0);
    });
    const streams = createLiveStreamStore();
    const messages = talk(4);
    const view = show(sourceOf(messages.slice(0, 1), { streams }));
    const turns = [turnOf(1, [2]), turnOf(3, [4])];
    for (const end of [2, 4]) {
      act(() => {
        streams.announce(messages[end - 1]!, true);
        view.show(sourceOf(messages.slice(0, end), { streams, turns: turns.slice(0, end / 2) }));
      });
    }
    expect(screen.getByText("answer 2")).toBeInTheDocument();
    expect(screen.queryByText("answer 4")).toBeNull();
    await screen.findByText("answer 4", undefined, { timeout: 4_000 });
    expect(listOf(log()).style.height).toBe(`${layout.rowPx * messages.length + footer}px`);
    expect(errors).not.toHaveBeenCalled();
  });

  const file = { ...makeAttachment(), href: "/work/report.pdf", status: "saved" };
  const link = `[Report](${file.href})`;
  const pictures = "![One](https://example.org/a.png)\n\n![Two](https://example.org/b.png)";
  const guide = "[Guide][g]";
  const definition = "[g]: https://example.org";
  const prefix = ["Already here", guide];
  const withFile = ["Already here", link, guide];
  it.each([
    { name: "stream", old: prefix, stream: true },
    { name: "message", old: prefix },
    { name: "split definition", old: prefix, stream: true, split: true },
    { name: "file", old: prefix, extra: link },
    { name: "list", old: prefix, extra: `- ${link}` },
    { name: "pictures", old: prefix, extra: pictures },
    { name: "inline", old: prefix, extra: `See ${link}` },
    { name: "earlier file", old: withFile },
    { name: "already defined", old: [...withFile, definition] },
    { name: "table", old: [guide, "| A |\n| - |\n| B |"] },
    { name: "code", old: [guide, "```ts\nconst a = 1;\n```"] },
  ])("keeps the reveal boundary across Markdown layout changes ($name)", async ({ old, stream, split, extra }) => {
    const createRange = document.createRange.bind(document);
    vi.spyOn(document, "createRange").mockImplementation(() => {
      const range = createRange();
      return Object.assign(range, {
        getClientRects: () => {
          const p = range.startContainer.parentElement!.closest("p, .t-table, .t-code")!;
          return [paragraphRect(p, p.textContent.length * 10)];
        },
      });
    });
    const streams = createLiveStreamStore();
    const input = makeUserMessage({ id: 1, text: "write" });
    const turn = turnOf(1, [], { status: "running", outcome: null, endedAt: null, durationMs: null });
    const session = makeSession({ status: "running", activity: "working", activeTurnId: turn.id });
    const view = show(sourceOf([input], { streams, session, turns: [turn] }));
    const event = { type: "session.stream", sessionId: 1, conversationId: 1 } as const;
    const text = [...old, old.includes(definition) ? undefined : definition, extra, "Fresh paragraph."].filter(Boolean).join("\n\n") + "\n\n";
    const at = split ? text.indexOf("https:") : old.join("\n\n").length + 2;
    const earlier = old.includes(link);
    const recover = () => {
      streams.applyStreamEvent({ ...event, streamSeq: 1, mode: "reset", delta: text.slice(0, at) }, true);
    };
    if (earlier) {
      act(recover);
      expect(screen.getByText("Report")).toBeVisible();
    }
    await act(async () => {
      if (!earlier) recover();
      streams.applyStreamEvent({ ...event, streamSeq: 2, mode: "append", delta: text.slice(at) });
      if (!stream) {
        const reply = makeMessage({ id: 2, text, meta: { files: [file] } });
        streams.announce(reply, true);
        streams.clearConversation(1);
        view.show(sourceOf([input, reply], { streams, turns: [turnOf(1, [2])] }));
      }
    });
    const block = screen.getByText("Fresh paragraph.").closest<HTMLElement>(".nc-playing > div > div")!;
    expect(within(block).getByRole("link", { name: "Guide" })).toHaveAttribute("href", "https://example.org");
    if (extra === pictures) expect(block.querySelectorAll(".nc-pictures img")).toHaveLength(2);
    if (extra?.startsWith("See ")) expect(block).toHaveTextContent("See Report");
    else expect(block).not.toHaveTextContent("Report");
    expect(revealedHeight(block)).toBe(46);
  });

  const downloads = `- ${link}\n`.repeat(4);
  const more = "- Fresh\n- More";
  it.each([
    ["plain list", "- Kept\n", more, 22],
    ["removed rows", `${downloads}- Kept\n`, more, 22],
    ["removed last rows", `- Kept\n${downloads}`, more, 22],
    ["later block", `Intro\n\n${downloads}- Kept\n`, more, 22],
    ["footnote", "Intro\n\nKept\n\n", "Fresh\n\nMore[^a]\n\n[^a]: Note", 46],
    ["existing footer", "Intro[^a]\n\n[^a]: Note\n\nKept\n\n", "Fresh\n\nMore", 46],
  ] as const)("keeps the last surviving row visible and the new rows covered after saving (%s)", async (_, prefix, suffix, height) => {
    const createRange = document.createRange.bind(document);
    vi.spyOn(document, "createRange").mockImplementation(() => {
      const range = createRange();
      return Object.assign(range, {
        getClientRects: () => {
          const row = range.startContainer.parentElement!.closest("p, li, h2")!;
          const rows = row.closest(".t-prose")!.querySelectorAll("p, li, h2");
          return [DOMRect.fromRect({ y: row.getBoundingClientRect().top + 24 * [...rows].indexOf(row), width: 100, height: 20 })];
        },
      });
    });
    const streams = createLiveStreamStore();
    const input = makeUserMessage({ id: 1, text: "write" });
    const turn = turnOf(1, [], { status: "running", outcome: null, endedAt: null, durationMs: null });
    const session = makeSession({ status: "running", activity: "working", activeTurnId: turn.id });
    const view = show(sourceOf([input], { streams, session, turns: [turn] }));
    act(() => streams.applyStreamEvent({ type: "session.stream", sessionId: 1, conversationId: 1, streamSeq: 1, mode: "reset", delta: prefix }, true));
    expect(screen.getByText("Kept")).toBeVisible();
    if (prefix.includes(link)) expect(screen.getAllByText("Report")).toHaveLength(4);
    const reply = makeMessage({ id: 2, text: prefix + suffix, meta: { files: [file] } });
    await act(async () => {
      streams.announce(reply, true);
      streams.clearConversation(1);
      view.show(sourceOf([input, reply], { streams, turns: [turnOf(1, [2])] }));
    });
    const block = screen.getByText("Fresh").closest<HTMLElement>(".nc-playing > div > div")!;
    expect(block).toHaveTextContent("Kept");
    expect(block).not.toHaveTextContent("Report");
    if (suffix.includes("[^a]")) expect(block).toHaveTextContent("Note");
    expect(revealedHeight(block)).toBe(height);
  });

  it("lays out only the recovered prefix before a same-frame saved reply takes over", () => {
    const createRange = document.createRange.bind(document);
    vi.spyOn(document, "createRange").mockImplementation(() => Object.assign(createRange(), {
      getClientRects: () => [DOMRect.fromRect({ width: 160, height: 20 })],
    }));
    startShell();
    const streams = createLiveStreamStore();
    const recovery = new PlaybackRecovery({}, streams);
    recovery.start();
    onTestFinished(() => {
      recovery.dispose();
      delete document.documentElement.dataset.startShell;
    });
    const input = makeUserMessage({ id: 1, text: "write" });
    const turn = turnOf(1, [], { status: "running", outcome: null, endedAt: null, durationMs: null });
    const session = makeSession({ status: "running", activity: "working", activeTurnId: turn.id });
    const view = show(sourceOf([input], { streams, session, turns: [turn] }));
    const reply = makeMessage({ id: 2, text: "Already here\n\nMore to come" });
    act(() => {
      streams.applyStreamEvent({ type: "session.stream", sessionId: 1, conversationId: 1, streamSeq: 1, mode: "reset", delta: "Already here\n\n" }, true);
      streams.announce(reply, true);
      streams.clearConversation(1);
      view.show(sourceOf([input, reply], { streams, turns: [turnOf(1, [2])] }));
    });
    expect(screen.getAllByText("Already here")).toHaveLength(1);
    expect(screen.getByText("Already here")).toBeVisible();
    expect(screen.getByText("More to come")).not.toBeVisible();
    act(() => recovery.resync());
    expect(screen.getByText("More to come")).toBeVisible();
    expect(screen.getByText(/^Worked for/)).toBeInTheDocument();
  });

  it("grows as it comes and shows once when it is kept", async () => {
    const streams = createLiveStreamStore();
    const input = makeUserMessage({ id: 1, text: "write" });
    const turn = turnOf(1, [], { status: "running", outcome: null, endedAt: null, durationMs: null });
    const session = makeSession({ status: "running", activity: "working", activeTurnId: turn.id });
    const view = show(sourceOf([input], { streams, session, turns: [turn] }));
    const push = (delta: string, streamSeq: number) => act(() => streams.applyStreamEvent({ type: "session.stream", sessionId: 1, conversationId: 1, streamSeq, mode: streamSeq === 1 ? "reset" : "append", delta }));
    const lineOf = (name: string | RegExp) => screen.queryByText(name);
    push("First part", 1);
    push(" and more", 2);
    expect(await screen.findByText("First part and")).toBeInTheDocument();
    const reply = makeMessage({ id: 2, text: "First part and more" });
    act(() => {
      streams.announce(reply, true);
      streams.clearConversation(1);
    });
    await act(async () => view.show(sourceOf([input, reply], { streams, turns: [turnOf(1, [2])] })));
    expect(screen.getAllByText("First part and more")).toHaveLength(1);
    // The work ends on the page when its last text has appeared.
    expect(lineOf(/^Worked for/)).toBeNull();
    expect(document.querySelectorAll('[data-work="now"]')).toHaveLength(1);
    expect(await screen.findByText(/^Worked for/, undefined, { timeout: 4_000 })).toBeInTheDocument();
    expect(document.querySelectorAll('[data-work="now"]')).toHaveLength(0);
    expect(screen.getAllByText("First part and more")).toHaveLength(1);
  });

  it.each([
    ["runs a command", { activity: "working", step: { type: "tool_use", name: "Bash", input: { command: "pnpm test" } } }, "Writing", "ok", /^Worked for/],
    ["stops", { activity: "stopping" }, "Stopping", "interrupted", /^Stopped after/],
    ["fails", { activity: "working" }, "Writing", "failed", /^Stopped after/],
  ] as const)("counts no more once the work is over while its text still appears, when it %s", async (_, state, words, outcome, over) => {
    const streams = createLiveStreamStore();
    const input = makeUserMessage({ id: 1, text: "write" });
    const turn = turnOf(1, [], { status: "running", outcome: null, endedAt: null, durationMs: null });
    const startedAt = Date.now() - 9_000;
    const session = makeSession({ status: "running", activeTurnId: turn.id, stepStartedAt: startedAt, ...state });
    const view = show(sourceOf([input], { streams, session, turns: [turn] }));
    const line = () => document.querySelector<HTMLElement>('[data-work="now"]');
    expect(line()!.querySelector(".t-quiet-time") !== null).toBe(state.activity !== "stopping");
    const reply = makeMessage({ id: 2, text: "A text that is still to appear" });
    act(() => streams.announce(reply, true));
    await act(async () => view.show(sourceOf([input, reply], { streams, turns: [turnOf(1, [2], { outcome })] })));
    expect(line()).toHaveTextContent(new RegExp(`^${words}$`));
    expect(await screen.findByText(over, undefined, { timeout: 4_000 })).toBeInTheDocument();
    expect(line()).toBeNull();
  });

  it("has one line about the work when the turn ends before the session says so", () => {
    const [input, reply] = [makeUserMessage({ id: 1, text: "write" }), makeMessage({ id: 2, text: "Done" })];
    const turn = turnOf(1, [2], { status: "running", outcome: null, endedAt: null, durationMs: null });
    const session = makeSession({ status: "running", activity: "working", activeTurnId: turn.id });
    const lines = () => [...document.querySelectorAll('[data-work="now"], [data-work="done"]')].map((line) => (line as HTMLElement).dataset.work);
    const view = show(sourceOf([input, reply], { session, turns: [turn] }));
    expect(lines()).toEqual(["now"]);
    view.show(sourceOf([input, reply], { session, turns: [turnOf(1, [2])] }));
    expect(lines()).toEqual(["done"]);
  });

  it("puts the line of finished work close over its reply only, and over what it opens", () => {
    const [input, reply] = [makeUserMessage({ id: 1, text: "write" }), makeMessage({ id: 3, text: "Done" })];
    const isClose = () => document.querySelector('[data-work="done"]')!.classList.contains("nc-over");
    const view = show(sourceOf([input, makeToolMessage({ id: 2 }), reply], { turns: [turnOf(1, [2, 3])] }));
    expect(isClose()).toBe(true);
    view.show(sourceOf([input, makeToolMessage({ id: 2 })], { turns: [turnOf(1, [2])] }));
    expect(isClose()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Worked for 3m" }));
    expect(isClose()).toBe(true);
  });

  it("puts no icon before news from the system", () => {
    const news = [
      makeSystemMessage({ id: 1, text: "Files attached", event: { event: "folder.attached", projectId: 1, folderId: 2, path: "/work/app" } }),
      makeSystemMessage({ id: 2, text: "Check changed", event: { event: "persona.changed", pmId: 1, personaChangeId: 3, revertOf: null } }),
    ];
    for (const message of news) {
      const view = show(sourceOf([message]));
      expect(screen.getByText(message.text).closest(".t-quiet")!.querySelector("svg, .t-slot")).toBeNull();
      view.unmount();
    }
  });

  it("starts a short conversation at the top in the right column too", () => {
    const styles = document.head.appendChild(document.createElement("style"));
    styles.textContent = LAYOUT_CSS;
    onTestFinished(() => styles.remove());
    const topOfColumn = (place: "main" | "panel") => {
      const view = render(<div data-look="new" data-area="chat"><QueryClientProvider client={new QueryClient()}><ChatLog device="" place={place} source={sourceOf(talk(1))} /></QueryClientProvider></div>);
      const { marginTop, minHeight } = getComputedStyle(log().firstElementChild!);
      const { display } = getComputedStyle(log());
      expect(log()).toHaveAttribute("data-scrolls", "chat");
      view.unmount();
      return { marginTop, minHeight, display };
    };
    expect(topOfColumn("panel")).toEqual(topOfColumn("main"));
  });

  it("shows a message at once that a recovery brings", () => {
    const streams = createLiveStreamStore();
    const input = makeUserMessage({ id: 1, text: "write" });
    const view = show(sourceOf([input], { streams }));
    const reply = makeMessage({ id: 2, text: "Done meanwhile" });
    act(() => streams.announce(reply, false));
    view.show(sourceOf([input, reply], { streams, turns: [turnOf(1, [2])] }));
    expect(screen.getByText("Done meanwhile").closest(".nc-playing")).toBeNull();
    expect(screen.getByText(/^Worked for/)).toBeInTheDocument();
  });
});
