import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import type { PendingDecision, TaskGraph } from "../shared/index.ts";
import { App } from "./App.tsx";
import { resetAutoReloadForTests } from "./auto-reload.ts";
import { localClient } from "./client.ts";
import { AttachmentList } from "./components/Attachments.tsx";
import { ForwardReply } from "./components/ForwardReply.tsx";
import { StepUserActionCard } from "./components/GraphActions.tsx";
import { RouterDecisionCard } from "./components/RouterDecisionCard.tsx";
import { RouterTurnRow } from "./components/RouterTurnRow.tsx";
import { ContentOwner } from "./device-scope.tsx";
import { queryClient, resetQueryClient } from "./query-client.ts";
import { holdRead, revokeReadScope, scopeCovers, type ReadScope, type ReadTarget } from "./read-scope.ts";
import type { RouterTurnEntry } from "./router-stream.ts";
import { initialState, type HubState } from "./state.ts";
import { FIRST, OTHER, REPLACED, WORKER, fleet, hear, paired, serve, settle, type World } from "./test-fleet.ts";
import { OSAKA, SELF, TOKYO, device } from "./test-reads.ts";
import { FakeWebSocket, installFakeWebSocket, makeAttachment, makeConversation, makeMessage, makeUserMessage, makeWaitingCard } from "./test-utils.ts";

const OLD = { ...FIRST, files: "old" };
const NEXT = { ...REPLACED, files: "new" };
const local = (...projects: World["local"]): World => ({ local: projects });

/** Answers for file texts that are still out. */
let texts: (() => void)[];
/** What the page showed in the first commit that had both the old project's files and the next project in it. */
let mixed: string;

const FOLDER = /\/api\/pms\/(\d+)\/files\/list$/;
const FILE = /\/api\/(?:uploads|sent-files)\/[^/]+\/([^/]+)$|\/files\/content$/;
/** Serves `world`, with a folder per project and file texts that stay out until they are answered. */
function serveFiles(world: World) {
  serve(world);
  const answer = fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(input), "http://localhost");
    const file = FILE.exec(pathname);
    if (file && init?.method === "HEAD") return Promise.resolve(new Response());
    if (file) return new Promise<Response>((resolve) => texts.push(() => resolve(new Response(`text of ${file[1] ?? searchParams.get("path")}`))));
    const pmId = Number(FOLDER.exec(pathname)?.[1] ?? NaN);
    const files = world.local.find(({ id }) => id === pmId)?.files;
    if (files === undefined) return answer(input, init);
    return Promise.resolve(Response.json({ pmId, folderId: pmId, relPath: "", truncated: false, nextCursor: null, entries: ["notes.md", "map.png"].map((end) => ({ name: `${files}-${end}`, relPath: `${files}-${end}`, kind: "file", size: 40, mtimeMs: 1, mime: null, previewKind: null })) }));
  });
}
async function open(world: World, hash: string) {
  window.history.replaceState(null, "", `/${hash}`);
  serveFiles(world);
  await act(async () => render(<QueryClientProvider client={queryClient}><App /></QueryClientProvider>));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
  await screen.findByRole("navigation", { name: "Projects" });
  await settle();
  await settle();
}
async function change(world: World) {
  serveFiles(world);
  await hear(world);
}
async function answerTexts() {
  texts.splice(0).forEach((answer) => answer());
  await settle();
}
async function press(target: Element | undefined) {
  fireEvent.click(target!);
  await settle();
}
const button = (name: RegExp | string) => press(screen.getAllByRole("button", { name }).at(-1));
const page = () => document.body.outerHTML;
const opened = () => [...document.querySelectorAll('[role="dialog"], section[aria-label^="old-"]')].map((e) => e.getAttribute("aria-label") ?? e.querySelector("h2")?.textContent);

const HERE = "#/c/1";
const openers = {
  "an attachment": { hash: HERE, file: "old-plan.md", open: () => button(/old-plan/) },
  "a linked file": { hash: HERE, file: "old-report.md", open: () => button("old-report.md") },
  "an image in the text": { hash: HERE, file: "old-shot.png", image: true, open: () => button("the shot") },
  "a Worker's file": { hash: `#/w/${FIRST.conversation + WORKER}`, file: "old-note.md", open: () => button("old-note.md") },
  "a project file": { hash: HERE, file: "old-notes.md", open: async () => { await button("Files"); await button(/^old-notes/); } },
  "a project image": { hash: HERE, file: "old-map.png", image: true, open: async () => { await button("Files"); await button(/^old-map/); } },
  "a file of a Router report": { hash: "#/router", file: "old-summary.md", open: () => button("old-summary.md") },
} satisfies Record<string, { hash: string; file: string; image?: true; open: () => Promise<void> }>;
type Opener = keyof typeof openers;
const OPENERS = Object.keys(openers) as Opener[];

async function openFrom(who: Opener, world: World, hash: string = openers[who].hash) {
  await open(world, hash);
  await openers[who].open();
  expect(opened()).toEqual([openers[who].file]);
}

beforeAll(async () => { await import("./next/index.tsx"); });
beforeEach(() => {
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: 1280 });
  sessionStorage.clear();
  localStorage.clear();
  installFakeWebSocket();
  [texts, mixed] = [[], ""];
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  // jsdom lays nothing out, and a virtual list shows no rows without a height.
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
  const observer = new MutationObserver(() => { if (mixed === "" && page().includes("Replacement") && page().includes("old-")) mixed = page(); });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  return () => observer.disconnect();
});
afterEach(() => {
  Reflect.deleteProperty(document.documentElement, "clientWidth");
  cleanup();
  resetAutoReloadForTests();
  resetQueryClient();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each(OPENERS)("%s that is open", (who) => {
  const { file, image } = { image: false, ...openers[who] };

  it.each(image ? ["shown"] : ["shown", "still out"])("leaves nothing behind once its project is replaced under the same number (text %s)", async (text) => {
    await openFrom(who, local(OLD, OTHER));
    if (text === "shown") await answerTexts();
    await change(local(NEXT, OTHER));
    expect(page()).not.toContain("old-");
    await answerTexts();
    expect(page()).not.toContain("old-");
    expect(mixed).toBe("");
  });

  it("stays, and still gets its text, when another project ends", async () => {
    await openFrom(who, local(OLD, OTHER));
    await change(local(OLD));
    expect(opened()).toEqual([file]);
    if (image) return;
    await answerTexts();
    expect(page()).toContain(`text of ${file}`);
  });
});

it.each<[string, World, boolean]>([
  ["is reinstalled", fleet({ tokyo: [NEXT], devices: paired("d") }), false],
  ["is no longer paired", fleet({ devices: [device(SELF), device(OSAKA)] }), false],
  ["belongs to another account", fleet({ tokyo: [NEXT], account: "b" }), false],
  ["is read again", fleet({ tokyo: [OLD] }), true],
  ["is away", fleet({ tokyo: "offline" }), true],
  ["is not the one that is unpaired", fleet({ tokyo: [OLD], devices: [device(SELF), device(TOKYO)] }), true],
])("a file from another computer goes or stays with it: it %s", async (_how, after, stays) => {
  await openFrom("a linked file", fleet({ tokyo: [OLD] }), `#/d/${TOKYO}/c/1`);
  await change(after);
  await answerTexts();
  expect(opened()).toEqual(stays ? ["old-report.md"] : []);
  expect(page().includes("text of old-")).toBe(stays);
});

it("a cleaned up Worker takes its own file along and no other", async () => {
  await openFrom("a Worker's file", local(OLD, OTHER));
  await change(local({ ...OLD, workerCleared: true }, OTHER));
  expect(opened()).toEqual([]);
  cleanup();
  await openFrom("an attachment", local(OLD, OTHER));
  await change(local({ ...OLD, workerCleared: true }, OTHER));
  expect(opened()).toEqual(["old-plan.md"]);
});

describe.each(["a linked file", "a project file"] as const)("Back to a page where %s was open", (who) => {
  const back = async () => {
    await act(async () => { window.history.back(); await new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true })); });
    await settle();
  };
  const leaveOpen = async () => {
    await open(local(OLD, OTHER), "#/c/3");
    await button(/^First/);
    await openers[who].open();
    expect(opened()).toEqual([openers[who].file]);
    await button(/^Other/);
    expect(opened()).toEqual([]);
  };

  it("does not bring it up for the next project of that number", async () => {
    await leaveOpen();
    await change(local(NEXT, OTHER));
    await back();
    expect(page()).toContain("Replacement");
    expect(page()).not.toContain("old-");
    expect(mixed).toBe("");
  });

  it("brings it up again after another project was replaced", async () => {
    await leaveOpen();
    await change(local(OLD, { ...OTHER, createdAt: 99 }));
    await back();
    expect(opened()).toEqual([openers[who].file]);
  });
});

const project = (pmId: number): ReadScope => ({ kind: "project", device: "", pmId, projectIds: [pmId], conversationIds: [] });
const conversation = (conversationId: number): ReadScope => ({ kind: "conversation", device: "", pmId: 1, conversationId });
const deliverables = [{ label: "the file", id: "f".repeat(16), name: "kept.md", mime: "text/markdown", size: 1, href: "kept.md", origin: null }];
const attachments = [makeAttachment({ name: "the file" })];

describe("a file opened from", () => {
  const node = { key: "ship", title: "Ship", status: "waiting", waitingFor: "user", gateQuestion: "Ship?", gateOptions: [], gateSummaryMd: null, gateRecommended: null, gateAskMessageId: null, artifact: { deliverables }, workerIds: [], activeWorkerId: null };
  const graph = { id: 7, pmId: 1, projectId: 1, title: "Release", status: "active", nodes: [node], edges: [] } as unknown as TaskGraph;
  const decision: PendingDecision = { key: "k", deviceId: "", pmId: 1, pmName: "First", projectId: 1, projectName: null, conversationId: 1, question: "Ship?", context: "", options: [], askMessageId: null, deliverables, createdAt: 1, updatedAt: 1, source: { kind: "ask" } as never };
  const asked = [makeUserMessage({ id: 10, meta: { replyId: 11 } }), makeMessage({ id: 11, text: "[the file](kept.md)", meta: { files: [{ href: "kept.md", path: "/kept.md", id: "f".repeat(16), name: "kept.md", size: 1, mime: "text/markdown", status: "saved", mtime: 1 }] } })];
  const store = createStore<HubState>(() => ({ ...initialState, phase: "ready", connection: "open", conversations: { 1: { conversation: makeConversation({ id: 1 }), messages: asked, hasMore: false } } }));
  const turn: RouterTurnEntry = { kind: "turn", key: "t", clientId: "c", createdAt: 1, inputText: "", attachments, status: "sending", command: null, destinations: [], live: true };
  const none = () => {};

  it.each<[string, () => ReactElement, ReadScope[], ReadScope | null]>([
    ["a step of a task graph", () => <StepUserActionCard graph={graph} node={graph.nodes[0]!} />, [project(2)], project(1)],
    ["a question in Router", () => <RouterDecisionCard entry={{ card: makeWaitingCard(), decision, deviceKey: "", deviceId: "", deviceName: "", self: true, online: true, look: {} as never }} multiDevice={false} busy={false} error={null} onNoteFocus={none} onNoteChange={none} onSubmit={none} onOpenConversation={none} />, [project(2), conversation(2)], project(1)],
    ["a reply shown in Router", () => <ForwardReply dest={{ key: "d", deviceKey: "", deviceName: "", self: true, worker: false, conversationId: 1, name: "First", projectName: null, pmId: 1, opLabel: null, forwardMessageId: 10 }} stores={() => store} client={localClient} onOpenConversation={none} />, [project(2), conversation(2)], project(1)],
    ["what the user sent to Router", () => <RouterTurnRow entry={turn} multiDevice={false} clientForDevice={() => localClient} storeForDevice={() => store} retryPending={false} retryError={undefined} onRetryCommand={none} onRetryUnsent={none} onOpenConversation={none} onOpenWorker={none} />, [project(1), project(2), conversation(1)], { kind: "session" }],
    ["a place that does not say whose it is", () => <AttachmentList attachments={attachments} />, [{ kind: "account" }], project(2)],
    ["a conversation", () => <ContentOwner pmId={1} conversationId={1}><AttachmentList attachments={attachments} /></ContentOwner>, [project(2), conversation(2)], conversation(1)],
  ])("%s stays until its own owner ends", async (_where, content, others, own) => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    render(<QueryClientProvider client={queryClient}>{content()}</QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button", { name: /the file/ }));
    for (const scope of others) act(() => revokeReadScope(scope));
    expect(screen.queryAllByRole("dialog")).toHaveLength(1);
    if (own) act(() => revokeReadScope(own));
    expect(screen.queryAllByRole("dialog")).toHaveLength(0);
  });
});

it("what is held ends with the same scopes that clear what is kept", () => {
  const targets: ReadTarget[] = [{ device: "" }, { device: "", pmId: 1 }, { device: "", pmId: 1, conversationId: 1 }, { device: "", conversationId: 1 }, { device: "", unattributed: true }, { device: "", conversationId: 1, unattributed: true }, { device: TOKYO, pmId: 1 }];
  const scopes: ReadScope[] = [{ kind: "session" }, { kind: "account" }, { kind: "device", device: TOKYO }, { kind: "device", device: "" }, project(1), project(2), conversation(1), conversation(2)];
  for (const scope of scopes) {
    const held = targets.map((target) => holdRead(target));
    revokeReadScope(scope);
    expect(held.map((still) => still())).toEqual(targets.map((target) => !scopeCovers(scope, target)));
  }
});
