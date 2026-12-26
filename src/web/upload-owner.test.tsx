import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { resetAutoReloadForTests } from "./auto-reload.ts";
import { queryClient, resetQueryClient } from "./query-client.ts";
import { FIRST, OTHER, REPLACED, fleet, hear, paired, serve, settle, type World } from "./test-fleet.ts";
import { OSAKA, SELF, TOKYO, device } from "./test-reads.ts";
import { installFakeWebSocket, makeAttachment, makeConvSnapshot, makeWorkerConversation, type Reply } from "./test-utils.ts";
import { MOBILE_SHELL_QUERY } from "./useMediaQuery.ts";

beforeAll(async () => { await import("./next/index.tsx"); });

const TEXT = "read these";
const names = (count: number) => Array.from({ length: count }, (_, i) => `f${i}.txt`);

/** Uploads that have started, over every world served, and how to answer those still out. */
let started: string[];
let waiting: ((reply?: Reply) => void)[];
let sent: { path: string; body: { attachmentIds?: string[] } }[];
let mobile: boolean;

/** Serves `world` with uploads that stay out until they are answered, and records what else is sent. */
function serveSlowly(world: World) {
  serve(world, (name) => new Promise((resolve) => {
    started.push(name!);
    waiting.push((reply = { status: 200, body: makeAttachment({ id: name!, name: name! }) }) => resolve(reply));
  }));
  const answer = fetch;
  let created = false;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/side-chats") && init?.method === "POST") created = true;
    if (created && path.startsWith("/api/conversations/lookup?")) {
      const chat = makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 99 }), workerId: 99 });
      return Promise.resolve(Response.json({ conversations: [{ ...chat, workerKind: "side_chat" }], sessions: [] }));
    }
    if (/\/(messages|commands|side-chats)$/.test(path) && init?.method === "POST") sent.push({ path, body: JSON.parse(String(init.body)) });
    return answer(input, init);
  });
}
async function answerUploads(reply?: Reply) {
  while (waiting.length > 0) {
    waiting.splice(0).forEach((finish) => finish(reply));
    await settle();
  }
}

// Hidden screens leave the document, so plain selectors see what the user does, much faster than by role in the whole App.
const all = <T extends Element>(selector: string) => [...document.querySelectorAll<T>(selector)];
const main = () => all<HTMLTextAreaElement>('textarea[aria-label="Message"]').at(-1)!;
const press = (label: string) => fireEvent.click(all(`button[aria-label="${label}"]`).at(-1)!);
const files = () => all('button[aria-label^="Remove f"]').length;
const errors = () => all('[role="alert"]').map((alert) => alert.querySelector("[title]")?.getAttribute("title") ?? alert.textContent);
/** A phone goes back to the list when the open project is removed, which shows no composer. */
const onScreen = () => ({ text: all("textarea").length === 0 ? "" : main().value, files: files(), errors: errors() });
const EMPTY = { text: "", files: 0, errors: [] };

async function open(world: World, hash: string) {
  window.history.replaceState(null, "", `/${hash}`);
  serveSlowly(world);
  await act(async () => render(<QueryClientProvider client={queryClient}><App /></QueryClientProvider>));
  await waitFor(() => expect(main()).toBeEnabled());
  await settle();
}
async function change(world: World) {
  serveSlowly(world);
  await hear(world);
}
async function compose(count: number) {
  fireEvent.change(main(), { target: { value: main().value + TEXT } });
  fireEvent.change(screen.getAllByLabelText("Choose files").at(-1)!, { target: { files: names(count).map((name) => new File(["x"], name)) } });
  await settle();
  expect(files()).toBe(count);
}
async function pickFirst() {
  fireEvent.change(main(), { target: { value: "@Firs", selectionStart: 5 } });
  fireEvent.click(within(await screen.findByRole("listbox")).getByRole("option", { name: /First/ }));
  await waitFor(() => expect(all('button[aria-label="Let Router pick the project"]')).toHaveLength(1));
}

const HERE = "#/c/1";
const ON_TOKYO = `#/d/${TOKYO}/c/1`;
const local = (...projects: World["local"]): World => ({ local: projects });

const senders = {
  "a conversation": { hash: HERE },
  "a side chat": { hash: HERE, prepare: async () => { press("Side chat"); await settle(); } },
  "a draft moved to a side chat": { hash: HERE, narrow: true, send: () => press("Move draft to side chat") },
  Router: { hash: "#/router", prepare: pickFirst },
} satisfies Record<string, { hash: string; narrow?: true; prepare?: () => Promise<void>; send?: () => void }>;
type Sender = keyof typeof senders;
const SENDERS = Object.keys(senders) as Sender[];

/** Leaves a message with `count` files out, as many of them uploading as may at once. */
async function sending(who: Sender, world: World, count: number, hash?: string) {
  const { hash: usual, narrow, prepare, send } = { narrow: false, prepare: undefined, send: undefined, ...senders[who] };
  mobile = narrow;
  await open(narrow ? { ...world, working: true } : world, hash ?? usual);
  await prepare?.();
  await compose(count);
  if (send) send(); else press("Send");
  await settle();
  expect([started, sent]).toEqual([names(Math.min(count, 3)), []]);
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  installFakeWebSocket();
  [started, waiting, sent, mobile] = [[], [], [], false];
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: mobile && query === MOBILE_SHELL_QUERY, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
});
afterEach(() => {
  cleanup();
  resetAutoReloadForTests();
  resetQueryClient();
  vi.unstubAllGlobals();
});

describe.each(SENDERS)("files sent from %s", (who) => {
  it.each([
    ["is removed", 5, [OTHER]], ["is replaced under the same number", 5, [REPLACED, OTHER]],
    // With one file nothing is left to queue, so only the last step can stop.
    ["is replaced under the same number", 1, [REPLACED, OTHER]],
  ] as const)("start nothing new once their project %s (%d files)", async (_how, count, left) => {
    await sending(who, local(FIRST, OTHER), count);
    await change(local(...left));
    const empty = !mobile && left.length === 1 ? { ...EMPTY, errors: ["Project not available yet"] } : EMPTY;
    const next = who === "Router" ? { text: TEXT, files: count, errors: [expect.stringContaining("isn't available right now")] } : empty;
    if (who !== "Router") expect(onScreen()).toEqual(empty);
    await answerUploads();
    expect([started, sent]).toEqual([names(Math.min(count, 3)), []]);
    expect(onScreen()).toEqual(next);
  });

  it("all go, in order, when another project ends", async () => {
    await sending(who, local(FIRST, OTHER), 5);
    await change(local(FIRST));
    await answerUploads();
    expect(started).toEqual(names(5));
    expect(sent.map(({ body }) => body.attachmentIds)).toEqual([names(5)]);
    expect(errors()).toEqual([]);
  });

  it("stay with the text and can be sent again when an upload fails", async () => {
    await sending(who, local(FIRST, OTHER), 5);
    await answerUploads({ status: 503, body: { error: "busy" } });
    expect(sent).toEqual([]);
    expect(onScreen()).toEqual({ text: TEXT, files: 5, errors: [expect.any(String)] });
    started = [];
    if (who === "a draft moved to a side chat") press("Move draft to side chat"); else press("Send");
    await settle();
    await answerUploads();
    expect(started).toEqual(names(5));
    expect(sent.map(({ body }) => body.attachmentIds)).toEqual([names(5)]);
    expect(errors()).toEqual([]);
  });
});

it.each<[Sender, string, World]>((["a conversation", "a side chat"] as const).flatMap((who) => [
  [who, "its project is replaced", fleet({ tokyo: [REPLACED] })],
  [who, "that computer is reinstalled", fleet({ devices: paired("d") })],
  [who, "that computer is no longer paired", fleet({ devices: [device(SELF), device(OSAKA)] })],
  [who, "another account signs in", fleet({ account: "b" })],
]))("files sent from %s on another computer start nothing new once %s", async (who, _how, after) => {
  await sending(who, fleet(), 5, ON_TOKYO);
  await change(after);
  await answerUploads();
  expect([started, sent, files(), errors()]).toEqual([names(3), [], 0, []]);
});

describe("files for Router on another computer", () => {
  const hosted = (over: Partial<World> = {}) => fleet({ tokyo: [FIRST, OTHER], routerHost: TOKYO, ...over });
  const start = async () => {
    await open(hosted(), "#/router");
    await compose(5);
    press("Send");
    await settle();
    expect(started).toEqual(names(3));
  };

  it.each([["is reinstalled", hosted({ devices: paired("d") })], ["is no longer paired", hosted({ devices: [device(SELF), device(OSAKA)] })], ["belongs to another account", hosted({ account: "b" })]])("start nothing new once it %s, and stay with the text", async (_how, after) => {
    await start();
    await change(after);
    await answerUploads();
    expect([started, sent]).toEqual([names(3), []]);
    expect(onScreen()).toEqual({ text: TEXT, files: 5, errors: [expect.stringContaining("Router host changed")] });
  });

  it("all go when a project there ends that the message does not name", async () => {
    await start();
    await change(hosted({ tokyo: [REPLACED, OTHER] }));
    await answerUploads();
    expect(started).toEqual(names(5));
    expect(sent.map(({ path }) => path)).toEqual([`/d/${TOKYO}/api/router/commands`]);
  });
});

it("a side chat not sent yet closes with its text and files when its project is replaced, and only then", async () => {
  await open(local(FIRST, OTHER), HERE);
  press("Side chat");
  await settle();
  await compose(2);
  await change(local(FIRST, { ...OTHER, createdAt: 99 }));
  expect(onScreen()).toEqual({ text: TEXT, files: 2, errors: [] });
  await change(local(REPLACED, OTHER));
  expect(onScreen()).toEqual(EMPTY);
  press("Side chat");
  await settle();
  expect(onScreen()).toEqual(EMPTY);
});

it("an earlier failure to move a draft is not shown to the next project", async () => {
  await sending("a draft moved to a side chat", local(FIRST, OTHER), 1);
  await answerUploads({ status: 503, body: { error: "busy" } });
  expect(errors()).toHaveLength(1);
  await change(local(REPLACED, OTHER));
  expect(onScreen()).toEqual(EMPTY);
});

it("what is typed for the next project stays when the last one's upload finishes late", async () => {
  await open(local(FIRST, OTHER), HERE);
  fireEvent.change(screen.getAllByLabelText("Choose files").at(-1)!, { target: { files: [new File(["x"], "f0.txt")] } });
  press("Send");
  await settle();
  await change(local(REPLACED, OTHER));
  fireEvent.change(main(), { target: { value: "for the new one" } });
  await answerUploads();
  await change(local(REPLACED));
  expect(onScreen()).toEqual({ ...EMPTY, text: "for the new one" });
  expect(sent).toEqual([]);
});

it("the next project can move a draft of its own while the last one's files are still out", async () => {
  await sending("a draft moved to a side chat", local(FIRST, OTHER), 5);
  await change({ ...local(REPLACED, OTHER), working: true });
  const old = waiting.splice(0);
  await compose(1);
  press("Move draft to side chat");
  await settle();
  expect([started.length, waiting.length]).toEqual([4, 1]);
  old.forEach((finish) => finish());
  await settle();
  // Still busy with its own file, whatever became of the old ones.
  expect(all('button[aria-label="Side chat"]').at(-1)).toBeDisabled();
  await answerUploads();
  expect(started).toHaveLength(4);
  expect(sent.map(({ body }) => body.attachmentIds)).toEqual([names(1)]);
});

async function visit(hash: string) {
  window.location.hash = hash;
  await settle();
  await settle();
}

it("locks both destinations and Enter across visits only for the draft being moved", async () => {
  await sending("a draft moved to a side chat", fleet({ local: [FIRST, OTHER] }), 1);
  const enter = () => fireEvent.keyDown(main(), { key: "Enter" });
  for (const hash of [ON_TOKYO, "#/c/" + OTHER.conversation]) {
    await visit(hash);
    expect(onScreen()).toEqual(EMPTY);
    fireEvent.change(main(), { target: { value: "another chat" } });
    enter();
    await settle();
  }
  expect(sent.map(({ path }) => path)).toEqual([`/d/${TOKYO}/api/conversations/1/messages`, `/api/conversations/${OTHER.conversation}/messages`]);
  await visit(HERE);
  expect(onScreen()).toEqual({ ...EMPTY, text: TEXT, files: 1 });
  enter();
  press("Send");
  press("Move draft to side chat");
  await settle();
  expect(started).toEqual(names(1));
  expect(all('button[aria-label="Move draft to side chat"]').at(-1)).toBeDisabled();
  expect(all('button[aria-label="Send"]').at(-1)).toBeDisabled();
  fireEvent.change(main(), { target: { value: "next" } });
  press("Remove f0.txt");
  await compose(1);
  await answerUploads();
  expect(sent.map(({ path }) => path).slice(2)).toEqual(["/api/pms/1/side-chats"]);
  expect(onScreen()).toEqual({ ...EMPTY, text: "next" + TEXT, files: 1 });
});

function failMoves() {
  const answer = fetch;
  const ids: string[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith("/side-chats") || init?.method !== "POST") return answer(input, init);
    ids.push(JSON.parse(String(init.body)).clientId);
    return Promise.resolve(Response.json({ error: "busy" }, { status: 503 }));
  });
  const move = async () => {
    press("Move draft to side chat");
    await settle();
    await answerUploads();
    expect(errors()).toHaveLength(1);
  };
  return { ids, move };
}

it("remembers a files-only move failure across visits and changes the retry id for new files or text", async () => {
  mobile = true;
  await open({ ...local(FIRST, OTHER), working: true }, HERE);
  const { ids, move } = failMoves();
  const file = new File(["x"], "f0.txt");
  const attach = (chosen = file) => fireEvent.change(screen.getAllByLabelText("Choose files").at(-1)!, { target: { files: [chosen] } });
  attach();
  await move();
  await visit("#/settings");
  expect(files()).toBe(0);
  await visit(HERE);
  expect(onScreen()).toEqual({ text: "", files: 1, errors: [expect.any(String)] });
  await move();
  press("Remove f0.txt");
  attach();
  await move();
  press("Remove f0.txt");
  attach(new File(["x"], "f0.txt"));
  await move();
  fireEvent.change(main(), { target: { value: TEXT } });
  await move();
  expect(ids).toHaveLength(5);
  expect(ids[0]).toBeTruthy();
  expect(ids[1]).toBe(ids[0]);
  expect(new Set(ids).size).toBe(4);
});

it.each(["retry", "Send", "clear", "replace", "command", "files"])("distinguishes identical text across visits after %s", async action => {
  mobile = true;
  await open({ ...local(FIRST, OTHER), working: true }, HERE);
  const text = action === "command" ? "/help" : TEXT;
  const write = (value: string) => fireEvent.change(main(), { target: { value } });
  const { ids, move } = failMoves();
  write(text);
  await move();
  if (action === "clear" || action === "replace") write(action === "clear" ? "" : "replacement");
  else if (action !== "retry") {
    if (action === "files") fireEvent.change(screen.getAllByLabelText("Choose files").at(-1)!, { target: { files: [new File(["x"], "f0.txt")] } });
    press("Send");
    await settle();
    await answerUploads();
    expect(sent).toHaveLength(1);
    expect(main().value).toBe("");
  }
  if (action !== "retry") write(text);
  await visit("#/c/" + OTHER.conversation);
  write("elsewhere");
  await visit(HERE);
  expect(main().value).toBe(text);
  expect(errors()).toHaveLength(action === "retry" ? 1 : 0);
  await move();
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBeTruthy();
  expect(ids[1] === ids[0]).toBe(action === "retry");
  await visit("#/c/" + OTHER.conversation);
  expect(main().value).toBe("elsewhere");
});

it("keeps retyped words when a normal upload succeeds in another project", async () => {
  mobile = true;
  await open({ ...local(FIRST, OTHER), working: true }, HERE);
  await compose(1);
  press("Send");
  await settle();
  fireEvent.change(main(), { target: { value: "" } });
  fireEvent.change(main(), { target: { value: TEXT } });
  await visit("#/c/" + OTHER.conversation);
  await answerUploads();
  expect(sent.map(send => send.path)).toEqual(["/api/conversations/1/messages"]);
  await visit(HERE);
  expect(onScreen()).toEqual({ ...EMPTY, text: TEXT });
});

it("removes only the sent attachment when the same file is staged again during a move", async () => {
  mobile = true;
  await open({ ...local(FIRST, OTHER), working: true }, HERE);
  const file = new File(["x"], "f0.txt");
  const attach = () => fireEvent.change(screen.getAllByLabelText("Choose files").at(-1)!, { target: { files: [file] } });
  attach();
  press("Move draft to side chat");
  await settle();
  expect(started).toEqual(names(1));
  press("Remove f0.txt");
  attach();
  await visit("#/c/" + OTHER.conversation);
  await answerUploads();
  expect(sent.map(send => send.path)).toEqual(["/api/pms/1/side-chats"]);
  expect(onScreen()).toEqual(EMPTY);
  await visit(HERE);
  expect(onScreen()).toEqual({ ...EMPTY, files: 1 });
});
