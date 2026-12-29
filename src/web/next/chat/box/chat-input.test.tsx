import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import { bundledModelCatalog, DEFAULT_AGENT_VENDOR, MAX_MESSAGE_BYTES, serverInfoFor } from "../../../../shared/index.ts";
import type { FileEntry } from "../../../../shared/index.ts";
import { localClient } from "../../../client.ts";
import { DeviceReadsProvider } from "../../../data-view.ts";
import type { DeviceRead } from "../../../data-view.ts";
import { DeviceScope } from "../../../device-scope.tsx";
import type { DeviceKey } from "../../../devices.ts";
import { SETTLE_MS } from "../../../limits.ts";
import { ModelCatalogProvider } from "../../../models.tsx";
import type { ReadsStore } from "../../../read-view.ts";
import type { PendingMessage } from "../../../state.ts";
import { FakeApi, fakeDropData, fakeFileEntry, fakeFolderEntry, makeConversation, makeMessage, makePm, makeSession, makeSnapshot, makeUserMessage, makeWorkerConversation } from "../../../test-utils.ts";
import { useDraftStore, useStagingStore } from "../../../upload.ts";
import { useDesktopFileDrops } from "../../../useFileDrop.ts";
import { ChatInput } from "../index.tsx";
import type { ChatInputProps, InputCommands, InputSource } from "../index.tsx";

const ONLINE: DeviceRead = { status: "online", lastOnlineAt: 0, writable: true };
const RECONNECTING: DeviceRead = { ...ONLINE, status: "reconnecting", writable: false };
const OFFLINE: DeviceRead = { ...ONLINE, status: "offline", writable: false };

const FILES: FileEntry[] = [{ path: "src/pay/index.ts", root: "main", insert: "src/pay/index.ts" }, { path: "src/user/index.ts", root: "main", insert: "src/user/index.ts" }];
const CATALOGS = [{ ...bundledModelCatalog(DEFAULT_AGENT_VENDOR), label: "Claude Code", availability: "available", models: [{ id: "opus", label: "Opus", description: null, efforts: ["low", "high"] }], defaultModel: "Opus", defaultEfforts: ["low", "high"], efforts: ["low", "high"] }];

const sourceOf = (over: Partial<InputSource> & { id?: number } = {}): InputSource => {
  const { id = 1, ...rest } = over;
  return { view: { conversation: makeConversation({ id }), messages: [makeMessage({ id: 1, conversationId: id })], hasMore: false } as InputSource["view"], session: null, pending: [], pm: makePm(), personaRev: 0, project: "Billing", computer: "Tokyo", worker: null, ...rest };
};
const viewOf = (messages: InputSource["view"]["messages"], conversation = makeConversation()) => ({ conversation, messages, hasMore: false }) as InputSource["view"];
const unsent = (over: Partial<PendingMessage> = {}): PendingMessage => ({ clientId: "c1", conversationId: 1, pmId: 1, text: "Ship it", attachments: [], phase: "failed", createdAt: 1, ...over });
const working = makeSession({ status: "running", activity: "working", activeTurnId: 7 });

type Props = Partial<Pick<ChatInputProps, "place" | "autoFocus" | "dropZone" | "notice" | "onOpenReports" | "onManageProviders">>;

/** The box with the real drafts and staged files around it, as the shell keeps them. */
function show(source: InputSource = sourceOf(), props: Props = {}, first: DeviceRead = ONLINE) {
  const reads = createStore<ReadonlyMap<DeviceKey, DeviceRead>>(() => new Map([["", first]]));
  const value: ReadsStore = reads;
  const commands = { send: vi.fn<InputCommands["send"]>(), stop: vi.fn<InputCommands["stop"]>(() => new Promise(() => {})), rewind: vi.fn<InputCommands["rewind"]>(() => null), retrySend: vi.fn<InputCommands["retrySend"]>(), actions: { retry: {}, onRetryMessage: vi.fn() } };
  const kept = {} as { drafts: ReturnType<typeof useDraftStore<string>>; staging: ReturnType<typeof useStagingStore<string>> };
  function Shell({ now, more }: { now: InputSource | null; more: Props }) {
    useDesktopFileDrops();
    kept.drafts = useDraftStore<string>(false);
    kept.staging = useStagingStore<string>();
    if (!now) return null;
    const key = String(now.view.conversation.id);
    return <ChatInput device="" source={now} commands={commands} draft={kept.drafts.of(key)} staging={kept.staging.of(key)} {...props} {...more} />;
  }
  const at = (now: InputSource | null, more: Props = {}) => (
    <DeviceScope client={localClient} server={serverInfoFor("linux")}><ModelCatalogProvider><DeviceReadsProvider value={value}>
      <input aria-label="Search" />
      <div ref={zone} data-testid="zone"><Shell now={now} more={more} /></div>
    </DeviceReadsProvider></ModelCatalogProvider></DeviceScope>
  );
  const view = render(at(source));
  return {
    commands, kept,
    show: (now: InputSource | null, more?: Props) => view.rerender(at(now, more)),
    device: (read: DeviceRead) => act(() => reads.setState(new Map([["", read]]), true)),
  };
}

const zone = createRef<HTMLDivElement>();
const box = () => screen.getByLabelText<HTMLTextAreaElement>("Message");
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const press = (key: string, init: object = {}) => fireEvent.keyDown(box(), { key, ...init });
const flush = (ms = 10) => act(() => vi.advanceTimersByTimeAsync(ms));
/** A button on the edge takes no press in its first half second. */
const pressOnEdge = async (name: string) => { await flush(SETTLE_MS); fireEvent.click(button(name)); await flush(); };
const isOff = (el: HTMLElement) => el.getAttribute("aria-disabled") === "true";
const drop = (files: File[]) => fireEvent.drop(zone.current!, { dataTransfer: fakeDropData(files) });
const text = (name: string) => new File(["x"], name, { type: "text/plain" });
const stubPointer = (pointer: "fine" | "coarse") => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === `(pointer: ${pointer})`, addEventListener() {}, removeEventListener() {} }));

let api: FakeApi;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
  stubPointer("fine");
  api = new FakeApi(makeSnapshot());
  api.models = () => ({ status: 200, body: { catalogs: CATALOGS } });
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.endsWith("/commands")) return Promise.resolve(Response.json({ commands: [{ name: "compact", description: "" }] }));
    if (url.pathname.endsWith("/files")) return Promise.resolve(Response.json({ entries: FILES.filter(({ path }) => path.includes(url.searchParams.get("q")!)) }));
    return api.fetch(input, init);
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("long drafts", () => {
  it("shows the last line after input and composition, leaving edits in the middle alone", () => {
    show();
    const field = box();
    field.focus();
    let height = 300;
    Object.defineProperties(field, { scrollHeight: { get: () => height }, clientHeight: { value: 200 } });
    type("first\nlast\n");
    expect(field.scrollTop).toBe(100);
    fireEvent.compositionStart(field);
    height = 325;
    type("first\nlast\n尾");
    expect(field.scrollTop).toBe(100);
    fireEvent.compositionEnd(field);
    expect(field.scrollTop).toBe(125);
    field.scrollTop = 40;
    fireEvent.change(field, { target: { value: "first!\nlast\n尾", selectionStart: 6, selectionEnd: 6 } });
    expect(field.scrollTop).toBe(40);
    expect(field.selectionStart).toBe(6);
  });

  it("follows reflow only at the end, even when scrolling up leaves the caret there", () => {
    type Resize = (entries: { target: Element; contentRect: { width: number; height: number } }[]) => void;
    const callbacks = new Set<Resize>();
    vi.stubGlobal("ResizeObserver", class {
      readonly callback: Resize;
      constructor(callback: Resize) { this.callback = callback; }
      observe(node: Element) { if (node instanceof HTMLTextAreaElement) callbacks.add(this.callback); }
      disconnect() { callbacks.delete(this.callback); }
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    show();
    const field = box();
    field.focus();
    let height = 300;
    Object.defineProperties(field, { scrollHeight: { get: () => height }, clientHeight: { value: 200 } });
    type("first\nlast");
    const resize = (queuedScroll = false) => {
      height += 50;
      if (queuedScroll) fireEvent.scroll(field);
      const entry = { target: field, contentRect: { width: 400, height: 200 } };
      act(() => { for (const callback of callbacks) callback([entry]); });
    };
    field.scrollTop = 100;
    fireEvent.scroll(field);
    resize();
    expect(field.scrollTop).toBe(150);
    resize(true);
    expect(field.scrollTop).toBe(200);
    field.scrollTop = 120;
    fireEvent.scroll(field);
    resize();
    expect(field.selectionStart).toBe(field.value.length);
    expect(field.scrollTop).toBe(120);
    field.scrollTop = 250;
    fireEvent.scroll(field);
    field.setSelectionRange(2, field.value.length);
    resize();
    expect(field.scrollTop).toBe(250);
    expect(field.selectionStart).toBe(2);
  });
});

describe("sending", () => {
  it("sends what is there once, with the spaces around it cut off", () => {
    const { commands } = show();
    expect(isOff(button("Send"))).toBe(true);
    type("   ");
    press("Enter");
    expect(commands.send).not.toHaveBeenCalled();
    type("  Ship it \n");
    press("Enter");
    press("Enter", { repeat: true });
    expect(commands.send).toHaveBeenCalledExactlyOnceWith(1, "Ship it", []);
    fireEvent.click(button("Send"));
    expect(commands.send).toHaveBeenCalledTimes(2);
  });

  it("leaves Enter to an input method and to a new line", () => {
    const { commands } = show();
    type("ni");
    fireEvent.compositionStart(box());
    press("Enter");
    fireEvent.compositionEnd(box());
    press("Enter", { keyCode: 229 });
    expect(press("Enter", { shiftKey: true })).toBe(true);
    expect(commands.send).not.toHaveBeenCalled();
    press("Enter");
    expect(commands.send).toHaveBeenCalledTimes(1);
  });

  it.each(["commit", "blur"])("holds one row until composition ends by %s", (end) => {
    const { commands } = show();
    type("ni");
    fireEvent.compositionStart(box());
    type("你\n好");
    expect(box()).toHaveAttribute("data-single");
    press("Enter");
    expect(commands.send).not.toHaveBeenCalled();
    if (end === "commit") fireEvent.compositionEnd(box());
    else fireEvent.blur(box());
    expect(box()).not.toHaveAttribute("data-single");
    expect(box()).toHaveValue("你\n好");
    type("你");
    expect(box()).toHaveAttribute("data-single");
  });

  it("sends only with the button on touch, where Enter is a new line", () => {
    stubPointer("coarse");
    const { commands } = show(sourceOf(), { autoFocus: true });
    expect(box()).not.toHaveFocus();
    type("Ship it");
    expect(press("Enter")).toBe(true);
    expect(commands.send).not.toHaveBeenCalled();
    fireEvent.click(button("Send"));
    expect(commands.send).toHaveBeenCalledTimes(1);
  });

  it("does not send more than the limit, and says why for as long as it is so", async () => {
    const { commands } = show();
    type("x".repeat(MAX_MESSAGE_BYTES + 1));
    expect(screen.getByRole("alert")).toHaveTextContent("This message is too long");
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
    press("Enter");
    expect(commands.send).not.toHaveBeenCalled();
    type("x");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("takes text but sends nothing while the computer reconnects or a Worker is set up", () => {
    const { commands, device, show: next } = show(sourceOf(), {}, RECONNECTING);
    type("Ship it");
    press("Enter");
    expect(isOff(button("Send"))).toBe(true);
    device(ONLINE);
    expect(box()).toHaveValue("Ship it");
    expect(isOff(button("Send"))).toBe(false);
    next(sourceOf({ view: viewOf([], makeWorkerConversation({ id: 1 })), worker: { phase: "preparing", outcome: null } }));
    press("Enter");
    expect(commands.send).not.toHaveBeenCalled();
  });
});

describe("the lists", () => {
  it("marks a command, takes it with Enter without sending it, and closes with Escape", async () => {
    const { commands } = show(sourceOf({ session: working }));
    type("/");
    await flush();
    const list = screen.getByRole("listbox", { name: "Commands" });
    expect(within(list).getAllByRole("option").map((row) => row.textContent)).toEqual(["/hub:worker", "/compact"]);
    expect(isOff(button("Send"))).toBe(true);
    press("ArrowDown");
    expect(box()).toHaveAttribute("aria-activedescendant", within(list).getByRole("option", { name: "/compact" }).id);
    press("Escape");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(commands.stop).not.toHaveBeenCalled();
    type("");
    type("/com");
    await flush();
    press("Enter");
    expect(box().value).toMatch(/^\/compact ?$/);
    expect(commands.send).not.toHaveBeenCalled();
  });

  it.each(["Enter", "Tab"])("commits a crossing before pointermove returns and lets the keyboard take over with %s", async (key) => {
    const { commands } = show();
    box().focus();
    type("/");
    await flush();
    const compact = screen.getByRole("option", { name: "/compact" });
    const worker = screen.getByRole("option", { name: "/hub:worker" });
    const selected = () => [compact.ariaSelected, box().getAttribute("aria-activedescendant")];
    const observe = vi.fn(selected);
    document.addEventListener("pointermove", observe, { once: true });
    fireEvent.pointerEnter(compact);
    fireEvent.pointerMove(compact);
    expect(observe.mock.results[0]?.value).toEqual(["true", compact.id]);
    press("ArrowUp");
    fireEvent.pointerMove(compact);
    expect(selected()).toEqual(["false", worker.id]);
    fireEvent.pointerLeave(compact);
    fireEvent.pointerEnter(compact);
    fireEvent.pointerMove(compact);
    expect(selected()).toEqual(["true", compact.id]);
    press(key, { isComposing: true });
    expect(box()).toHaveValue("/");
    press(key);
    expect(box().value).toMatch(/^\/compact ?$/);
    expect(box()).toHaveFocus();
    expect(commands.send).not.toHaveBeenCalled();
  });

  it("keeps the arrow selection when the list opened under a stationary pointer", async () => {
    const { commands } = show();
    box().focus();
    type("/");
    await flush();
    const worker = screen.getByRole("option", { name: "/hub:worker" });
    const compact = screen.getByRole("option", { name: "/compact" });
    fireEvent.pointerEnter(worker, { clientX: 40 });
    press("ArrowDown");
    fireEvent.pointerMove(worker, { clientX: 41 });
    expect(box()).toHaveAttribute("aria-activedescendant", compact.id);
    expect(compact).toHaveAttribute("aria-selected", "true");
    press("Enter");
    expect(box().value).toMatch(/^\/compact ?$/);
    expect(commands.send).not.toHaveBeenCalled();
  });

  it("ignores a press that began on another command in the same slot", async () => {
    const { commands } = show();
    type("/com");
    await flush();
    const old = screen.getByRole("option", { name: "/compact" });
    const mouse = { pointerType: "mouse", pointerId: 1, button: 0 };
    fireEvent.pointerDown(old, mouse);
    type("/hub");
    await flush();
    const next = screen.getByRole("option", { name: "/hub:worker" });
    fireEvent.pointerUp(next, mouse);
    fireEvent.click(next, { detail: 1 });
    expect(box()).toHaveValue("/hub");
    fireEvent.pointerDown(next, mouse);
    fireEvent.pointerUp(next, mouse);
    fireEvent.click(next, { detail: 1 });
    expect(box()).toHaveValue("/hub:worker ");
    expect(commands.send).not.toHaveBeenCalled();
  });

  it("tells two files with one name apart, and puts the picked one where you were", async () => {
    show();
    type("Look at @index");
    await flush(200);
    fireEvent.click(within(screen.getByRole("listbox", { name: "Files" })).getByRole("option", { name: "src/user/index.ts" }));
    expect(box().value).toContain("Look at src/user/index.ts");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("says when nothing fits, and Enter still sends", async () => {
    const { commands } = show();
    type("Mail @nobody");
    await flush(200);
    expect(screen.getByRole("listbox")).toHaveTextContent("No matches");
    press("Enter");
    expect(commands.send).toHaveBeenCalledExactlyOnceWith(1, "Mail @nobody", []);
  });

  it("picks the model for Workers step by step and keeps it with the draft until it is removed", async () => {
    const { kept } = show();
    type("/hub:worker ");
    await flush();
    press("Enter");
    press("ArrowDown");
    press("Enter");
    press("Enter");
    expect(kept.drafts.of("1").getPick()).toEqual({ vendor: DEFAULT_AGENT_VENDOR, model: "opus", effort: null });
    expect(box()).toHaveValue("");
    fireEvent.click(button("Remove the Worker model"));
    expect(kept.drafts.of("1").getPick()).toBeNull();
  });
});

describe("changing a file search", () => {
  async function start() {
    const shell = show(sourceOf({ session: working }));
    box().focus();
    type("Read @i");
    await flush(200);
    expect(screen.getAllByRole("option")).toHaveLength(2);
    return shell;
  }

  const hold = () => {
    let reply!: (res: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(new Promise((resolve) => { reply = resolve; }));
    return reply;
  };

  it("does not carry a previous menu to another word or a new conversation", async () => {
    const { commands, show: next } = await start();
    type("Read @in");
    type("Read @in @i");
    expect(press("Tab")).toBe(true);
    const reply = hold();
    await flush(200);
    next(sourceOf({ id: 2 }));
    type("Read @i");
    reply(Response.json({ entries: FILES }));
    await flush();
    expect(screen.queryByRole("listbox")).toBeNull();
    press("Enter");
    expect(commands.send).toHaveBeenCalledExactlyOnceWith(2, "Read @i", []);
  });

  it("uses the returned insertion in the middle of a word and keeps the tail", async () => {
    await start();
    const reply = hold();
    fireEvent.change(box(), { target: { value: "Read @indexLater today", selectionStart: 11, selectionEnd: 11 } });
    press("Enter");
    await flush(200);
    reply(Response.json({ entries: [{ root: "main", path: "index notes.md", insert: '@"./index notes.md"' }] }));
    await flush();
    press("Tab");
    expect(box()).toHaveValue('Read @"./index notes.md" today');
    expect(box().selectionStart).toBe(box().value.indexOf("today"));
  });

  it("allows an explicit send while waiting and drops old empty results", async () => {
    const { commands } = await start();
    type("Read @absent");
    fireEvent.click(button("Send"));
    expect(commands.send).toHaveBeenCalledExactlyOnceWith(1, "Read @absent", []);
    await flush(200);
    expect(screen.getByRole("listbox")).toHaveTextContent("No matches");
    type("Read @absent2");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(press("Tab")).toBe(true);
    press("Enter");
    expect(commands.send).toHaveBeenLastCalledWith(1, "Read @absent2", []);
  });

  it.each(["Enter", "Tab"])("takes %s only after a fresh press on the new results", async (key) => {
    const { commands } = await start();
    const old = screen.getAllByRole("option")[0]!;
    const touch = { pointerType: "touch", pointerId: 3, button: 0, isPrimary: true };
    fireEvent.pointerDown(old, touch);
    const reply = hold();
    type("Read @in");
    expect(press(key)).toBe(false);
    expect(box()).toHaveValue("Read @in");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(box()).not.toHaveAttribute("aria-activedescendant");
    expect(box()).not.toHaveAttribute("aria-controls");
    type("Read @index");
    await flush(200);
    expect(press(key)).toBe(false);
    expect(press("Enter", { keyCode: 229 })).toBe(true);
    expect(press("Enter", { isComposing: true })).toBe(true);
    expect(press("Enter", { shiftKey: true })).toBe(true);
    expect(press("Tab", { shiftKey: true })).toBe(true);
    expect(box()).toHaveFocus();
    expect(box().selectionStart).toBe(11);
    reply(Response.json({ entries: [FILES[1]] }));
    await flush();
    expect(screen.getByRole("option")).toHaveTextContent("src/user/index.ts");
    expect(old).not.toBeInTheDocument();
    fireEvent.pointerUp(screen.getByRole("option"), touch);
    fireEvent.click(screen.getByRole("option"), { detail: 1 });
    press(key, { repeat: true });
    expect(box()).toHaveValue("Read @index");
    press(key);
    expect(box()).toHaveValue("Read src/user/index.ts ");
    expect(commands.send).not.toHaveBeenCalled();
  });

  it("does not join a cancelled search or accept its late answer", async () => {
    await start();
    const first = hold();
    type("Read @in");
    await flush(200);
    const second = hold();
    type("Read @ind");
    await flush(200);
    type("Read @in");
    await flush(200);
    expect(screen.getAllByRole("option")).toHaveLength(2);
    first(Response.json({ entries: [] }));
    second(Response.json({}, { status: 500 }));
    await flush();
    expect(screen.getAllByRole("option")).toHaveLength(2);
  });

  it.each(["field", "window"])("dismisses from the %s before stopping", async (target) => {
    const { commands } = await start();
    const reply = hold();
    type("Read @in");
    await flush(200);
    fireEvent.keyDown(target === "field" ? box() : document.body, { key: "Escape" });
    reply(Response.json({ entries: FILES }));
    await flush();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(commands.stop).not.toHaveBeenCalled();
    expect(commands.rewind).not.toHaveBeenCalled();
    press("Escape");
    expect(commands.stop).toHaveBeenCalledTimes(1);
  });

  it("releases the keys on failure and retries on the next edit", async () => {
    const { commands } = await start();
    const reply = hold();
    type("Read @in");
    await flush(200);
    press("Enter");
    reply(Response.json({}, { status: 500 }));
    await flush();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(commands.send).not.toHaveBeenCalled();
    press("Enter");
    expect(commands.send).toHaveBeenCalledExactlyOnceWith(1, "Read @in", []);
    type("Read @index");
    await flush(200);
    expect(screen.getAllByRole("option")).toHaveLength(2);
  });
});

describe("stopping", () => {
  it("stops with nothing written, and sends once something is", () => {
    const { commands } = show(sourceOf({ session: working }));
    type("And this");
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(isOff(button("Send"))).toBe(false);
    type("");
    fireEvent.click(button("Stop"));
    expect(commands.stop).toHaveBeenCalledExactlyOnceWith(1);
    fireEvent.click(button("Stopping"));
    expect(commands.stop).toHaveBeenCalledTimes(1);
  });

  it("says when it did not stop and tries again", async () => {
    const { commands } = show(sourceOf({ session: working }));
    commands.stop.mockRejectedValueOnce(new Error("gone"));
    fireEvent.click(button("Stop"));
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t stop it");
    await pressOnEdge("Try again");
    expect(commands.stop).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("stops on Escape from anywhere, and takes the message back on the next one", () => {
    const { commands } = show(sourceOf({ session: working }));
    commands.rewind.mockReturnValueOnce({ text: "Ship it", workerPick: null });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(commands.stop).toHaveBeenCalledTimes(1);
    expect(commands.rewind).not.toHaveBeenCalled();
    type("Later");
    press("Escape");
    expect(commands.stop).toHaveBeenCalledTimes(1);
    expect(commands.rewind).toHaveBeenCalledExactlyOnceWith(1, true, "Later");
    expect(box()).toHaveValue("Ship it\nLater");
  });

  it("leaves Escape to another field and to an open window", () => {
    const { commands } = show(sourceOf({ session: working }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search" }), { key: "Escape" });
    const open = document.body.appendChild(document.createElement("div"));
    open.setAttribute("role", "dialog");
    fireEvent.keyDown(document.body, { key: "Escape" });
    open.remove();
    expect(commands.stop).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(commands.stop).toHaveBeenCalledTimes(1);
  });
});

describe("files", () => {
  it("uses the staged object URL, closes on removal and never sends from preview or retry", async () => {
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test/draft");
    const release = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const { commands, kept } = show(sourceOf(), { dropZone: zone });
    drop([new File(["sample"], "draft.png", { type: "image/png" })]);
    const opener = button("draft.png");
    fireEvent.click(opener);
    const image = () => screen.getByRole("dialog").querySelector("img")!;
    fireEvent.error(image());
    fireEvent.click(button("Try again"));
    expect(image()).toHaveAttribute("src", "blob:test/draft");
    fireEvent.load(image());
    expect(screen.queryByRole("group", { name: "File actions" })).toBeNull();
    fireEvent.click(button("Close"));
    await flush();
    expect(opener).toHaveFocus();
    fireEvent.click(opener);
    const slot = kept.staging.of("1");
    act(() => slot.remove(slot.files[0]!.key));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith("blob:test/draft");
    expect(commands.send).not.toHaveBeenCalled();
  });

  const names = () => within(screen.getByRole("list", { name: "Files to send" })).getAllByRole("listitem").map((row) => row.textContent);

  it("rejects external files outside the conversation even when the last message vanished", () => {
    const { commands, device } = show(sourceOf(), { dropZone: zone });
    const message = zone.current!.appendChild(document.createElement("p"));
    const dataTransfer = { ...fakeDropData([text("one.txt")]), dropEffect: "none" };
    const hint = () => screen.queryByText("Drop to add files");
    fireEvent.dragEnter(message, { dataTransfer });
    expect(hint()).toBeInTheDocument();
    expect(dataTransfer.dropEffect).toBe("copy");
    message.remove();
    expect(fireEvent.dragOver(document.body, { dataTransfer })).toBe(false);
    expect(hint()).toBeNull();
    expect(dataTransfer.dropEffect).toBe("none");
    expect(fireEvent.drop(document.body, { dataTransfer })).toBe(false);
    fireEvent.dragOver(box(), { dataTransfer });
    expect(hint()).toBeInTheDocument();
    fireEvent.blur(window);
    expect(hint()).toBeNull();
    fireEvent.dragOver(box(), { dataTransfer });
    device(RECONNECTING);
    expect(hint()).toBeNull();
    fireEvent.drop(box(), { dataTransfer });
    expect(screen.queryByRole("list", { name: "Files to send" })).toBeNull();
    expect(commands.send).not.toHaveBeenCalled();
  });

  it("leaves text, links, local drags and drops claimed by a child alone", () => {
    show(sourceOf(), { dropZone: zone });
    for (const type of ["text/plain", "text/uri-list"]) {
      expect(fireEvent.drop(box(), { dataTransfer: { types: [type] } })).toBe(true);
    }
    const dataTransfer = fakeDropData([text("one.txt")]);
    fireEvent.dragStart(box(), { dataTransfer });
    expect(fireEvent.drop(box(), { dataTransfer })).toBe(true);
    fireEvent.dragEnd(box());
    box().addEventListener("drop", event => event.preventDefault(), { once: true });
    fireEvent.drop(box(), { dataTransfer });
    expect(screen.queryByRole("list", { name: "Files to send" })).toBeNull();
    fireEvent.drop(box(), { dataTransfer });
    expect(names()).toEqual(["one.txt"]);
  });

  it("takes them from the clipboard, from the whole conversation and from the file window", () => {
    show(sourceOf(), { dropZone: zone });
    fireEvent.paste(box(), { clipboardData: fakeDropData([text("a.txt")]) });
    fireEvent.dragEnter(zone.current!, { dataTransfer: fakeDropData([text("b.txt")]) });
    expect(screen.getByText("Drop to add files")).toBeInTheDocument();
    drop([text("b.txt")]);
    expect(screen.queryByText("Drop to add files")).toBeNull();
    fireEvent.change(screen.getByLabelText("Choose files"), { target: { files: [text("c.txt")] } });
    expect(names()).toEqual(["a.txt", "b.txt", "c.txt"]);
    fireEvent.click(button("Remove b.txt"));
    expect(names()).toEqual(["a.txt", "c.txt"]);
    expect(isOff(button("Send"))).toBe(false);
  });

  it("leaves text on the clipboard to the field", () => {
    show();
    expect(fireEvent.paste(box(), { clipboardData: { files: [], items: [], types: ["text/plain"] } })).toBe(true);
  });

  it("holds everything still during an upload, and keeps all of it when that fails", async () => {
    const { commands } = show(sourceOf(), { dropZone: zone });
    let fail!: (reason: Error) => void;
    commands.send.mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    type("Look");
    drop([text("a.txt")]);
    press("Enter");
    await flush();
    expect(box()).toHaveAttribute("readonly");
    drop([text("late.txt")]);
    press("Enter");
    expect(commands.send).toHaveBeenCalledTimes(1);
    fail(new Error('"a.txt" failed to upload: no space'));
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t upload a.txt");
    expect(names()).toEqual(["a.txt"]);
    type("Look here");
    expect(screen.getByRole("alert")).toBeInTheDocument();
    await pressOnEdge("Try again");
    expect(commands.send).toHaveBeenLastCalledWith(1, "Look here", [expect.objectContaining({ name: "a.txt" })]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["is read", [fakeFileEntry(text("a.txt"))], false, ["a.txt"]],
    ["turns out to be empty", [], false, []],
    ["cannot be read", [], true, []],
  ])("lets you write but not send until a folder %s", async (_, inside, broken, taken) => {
    const { commands } = show();
    const folder = fakeFolderEntry("shots", inside, { broken });
    let begin!: () => void;
    const held = new Promise<void>((resolve) => { begin = resolve; });
    const createReader = () => {
      const reader = (folder as unknown as FileSystemDirectoryEntry).createReader();
      return { readEntries: (...done: Parameters<typeof reader.readEntries>) => void held.then(() => reader.readEntries(...done)) };
    };
    fireEvent.paste(box(), { clipboardData: fakeDropData([{ ...folder, createReader } as typeof folder]) });
    type("Look");
    expect([box().value, box().readOnly, isOff(button("Send"))]).toEqual(["Look", false, true]);
    press("Enter");
    fireEvent.click(button("Send"));
    expect(commands.send).not.toHaveBeenCalled();
    begin();
    await flush();
    expect(isOff(button("Send"))).toBe(false);
    press("Enter");
    expect(commands.send).toHaveBeenCalledExactlyOnceWith(1, "Look", taken.map((name) => expect.objectContaining({ name })));
  });

  it("takes no folder during an upload, rather than losing it once it is read", async () => {
    const { commands, kept } = show();
    commands.send.mockReturnValueOnce(new Promise<void>(() => {}));
    type("Look");
    fireEvent.paste(box(), { clipboardData: fakeDropData([text("a.txt")]) });
    press("Enter");
    const add = vi.spyOn(kept.staging.of("1"), "add");
    fireEvent.paste(box(), { clipboardData: fakeDropData([fakeFolderEntry("shots", [fakeFileEntry(text("b.txt"))])]) });
    await flush();
    expect(add).not.toHaveBeenCalled();
    expect(names()).toEqual(["a.txt"]);
  });

  it("says which files it did not take until you go on", () => {
    show(sourceOf(), { dropZone: zone });
    drop([new File([], "empty.txt")]);
    expect(screen.getByRole("status")).toHaveTextContent("empty.txt");
    type("Go on");
    expect(screen.queryByText(/empty\.txt/)).toBeNull();
  });
});

describe("a message that was not sent", () => {
  it("goes out again as the same one, and says so until it did", async () => {
    const { commands, show: next } = show(sourceOf({ pending: [unsent()] }));
    expect(screen.getByRole("alert")).toHaveTextContent("Not sent, Tokyo didn’t answer");
    await pressOnEdge("Try again");
    expect(commands.retrySend).toHaveBeenCalledExactlyOnceWith("c1");
    next(sourceOf({ pending: [unsent({ phase: "sending" })] }));
    expect(button("Try again")).toHaveAttribute("aria-busy", "true");
    next(sourceOf());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("gives the words of a refused one back once, above what you wrote since", () => {
    const pending = [unsent({ failure: "rejected", reason: { text: "No such command", raw: "" } })];
    const { show: next } = show();
    type("Later");
    next(sourceOf({ pending }));
    expect(box()).toHaveValue("Ship it\nLater");
    expect(screen.getByRole("alert")).toHaveTextContent("Not sent. No such command");
    type("Fixed");
    next(null);
    next(sourceOf({ pending }));
    expect(box()).toHaveValue("Fixed");
  });

  it("asks the computer to deliver a stored one again", async () => {
    const { commands } = show(sourceOf({ view: viewOf([makeUserMessage({ id: 4, status: "failed", failureReason: "exit 1" })]) }));
    expect(screen.getByRole("alert")).toHaveTextContent("Not sent");
    await pressOnEdge("Try again");
    expect(commands.actions.onRetryMessage).toHaveBeenCalledExactlyOnceWith(4);
  });

  it("takes the place of what waits, which comes back after it", async () => {
    const waiting: InputSource["waiting"] = { cards: [{ key: "0.1//1/m:7", kind: "step", step: { key: "0.1//1/m:7", askMessageId: 7, text: "Sign in", blockerId: 3 } }], isComplete: true, hasMessages: true };
    const { show: next } = show(sourceOf({ waiting }));
    expect(screen.getByRole("group", { name: "Permission" })).toHaveTextContent("Tell me when you’re done");
    next(sourceOf({ waiting, pending: [unsent()] }));
    expect(screen.queryByRole("group", { name: "Permission" })).toBeNull();
    await pressOnEdge("Dismiss");
    expect(button("Done")).toBeInTheDocument();
  });
});

describe("when nobody can write", () => {
  it("keeps the draft of a computer that is gone, and gives it back", async () => {
    const { device } = show(sourceOf());
    type("Half a sentence");
    device(OFFLINE);
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.getByText(/^Tokyo is offline/)).toBeInTheDocument();
    expect(screen.getByText("Not sent: Half a sentence")).toBeInTheDocument();
    await pressOnEdge("Dismiss");
    expect(screen.queryByText(/Half a sentence/)).toBeNull();
    device(ONLINE);
    expect(box()).toHaveValue("Half a sentence");
  });

  it("keeps an archive closed and waits for permission to write before offering restore", () => {
    const { device } = show(sourceOf({ pm: makePm({ archivedAt: 5 }) }), {}, RECONNECTING);
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
    device(ONLINE);
    expect(button("Restore")).toBeInTheDocument();
    device(OFFLINE);
    expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
  });

  it("restores an archived project, and says when that failed", async () => {
    let status = 500;
    api.unarchivePm = () => (status === 200 ? { status, body: { pm: makePm() } } : { status, body: { error: "no" } });
    show(sourceOf({ pm: makePm({ archivedAt: 5 }) }));
    await pressOnEdge("Restore");
    expect(screen.getByText("Couldn’t restore this project")).toBeInTheDocument();
    status = 200;
    await pressOnEdge("Try again");
    expect(api.callsTo("POST", /\/pms\/1\/unarchive$/)).toHaveLength(2);
    expect(screen.getByText("Archived")).toBeInTheDocument();
  });

  it("throws away what an ended Worker never got only when you say so", async () => {
    const open = sourceOf({ view: viewOf([], makeWorkerConversation({ id: 1 })), worker: { phase: "open", outcome: null } });
    const { kept, show: next } = show(open);
    type("One more thing");
    next({ ...open, worker: { phase: "ended", outcome: null } });
    expect(screen.getByText("Ended")).toBeInTheDocument();
    expect(kept.drafts.of("1").get()).toBe("One more thing");
    await pressOnEdge("Dismiss");
    expect(kept.drafts.of("1").get()).toBe("");
  });
});

describe("focus", () => {
  it("comes on request, and not from a field that someone types in", () => {
    const { show: next } = show(sourceOf(), { autoFocus: true });
    expect(box()).toHaveFocus();
    const search = screen.getByRole("textbox", { name: "Search" });
    search.focus();
    next(sourceOf({ id: 2 }));
    expect(search).toHaveFocus();
  });

  it("comes back with the box only if it was there", () => {
    const { device } = show();
    device(OFFLINE);
    device(ONLINE);
    expect(box()).not.toHaveFocus();
    box().focus();
    device(OFFLINE);
    device(ONLINE);
    expect(box()).toHaveFocus();
  });
});

describe("whose it is", () => {
  it("keeps text, files and a late failure with their own conversation", async () => {
    const { commands, show: next } = show(sourceOf(), { dropZone: zone });
    let fail!: (reason: Error) => void;
    commands.send.mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    type("For one");
    drop([text("one.txt")]);
    press("Enter");
    next(sourceOf({ id: 2 }));
    expect(box()).toHaveValue("");
    expect(box()).not.toHaveAttribute("readonly");
    expect(screen.queryByText("one.txt")).toBeNull();
    fail(new Error("No answer"));
    await flush();
    expect(screen.queryByRole("alert")).toBeNull();
    type("For two");
    next(sourceOf());
    expect(box()).toHaveValue("For one");
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t upload one.txt");
  });

  it("drops a file into the conversation that is open now", () => {
    const { kept, show: next } = show(sourceOf(), { dropZone: zone });
    next(sourceOf({ id: 2 }));
    drop([text("two.txt")]);
    expect(kept.staging.of("1").files).toEqual([]);
    expect(kept.staging.of("2").files.map(({ file }) => file.name)).toEqual(["two.txt"]);
  });
});

describe("the model", () => {
  const change = async () => {
    fireEvent.click(button(/^Model: /));
    await flush();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Effort: Default" }), { key: "ArrowRight" });
    await flush();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
    await flush();
    fireEvent.click(button("Save"));
    await flush();
  };

  it("is saved for the project manager and applies after the turn that runs", async () => {
    show(sourceOf({ session: working }));
    fireEvent.click(button(/^Model: /));
    await flush();
    expect(screen.getByRole("dialog", { name: "Change model" }).querySelector(".t-model-line")).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await flush();
    await change();
    const [call] = api.callsTo("PUT", /\/pms\/1\/persona$/);
    expect(call!.body).toEqual({ vendor: DEFAULT_AGENT_VENDOR, model: null, effort: "low" });
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("stays open with the choice when it could not be saved", async () => {
    api.putPersona = () => ({ status: 500, body: { error: "no" } });
    show();
    await change();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Effort: Low" })).toBeInTheDocument();
  });

  it("is not in the side panel or with a Worker", () => {
    const { show: next } = show(sourceOf(), { place: "panel" });
    expect(screen.queryByRole("button", { name: /^Model: / })).toBeNull();
    next(sourceOf({ view: viewOf([], makeWorkerConversation({ id: 1 })), worker: { phase: "open", outcome: null } }), { place: "main" });
    expect(screen.queryByRole("button", { name: /^Model: / })).toBeNull();
  });
});
