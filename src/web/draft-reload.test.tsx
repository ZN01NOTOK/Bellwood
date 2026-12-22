import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { DeviceInfo } from "../shared/index.ts";
import { App } from "./App.tsx";
import { DRAFTS_STORAGE_KEY, resetAutoReloadForTests, saveDrafts } from "./auto-reload.ts";
import { ENDED_TARGET } from "./draft-owners.ts";
import { queryClient, resetQueryClient } from "./query-client.ts";
import { OSAKA, SELF, TOKYO, device, print } from "./test-reads.ts";
import { FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makeMessage, makePm, makeProject, makeSnapshot, makeWorkerConversation } from "./test-utils.ts";

const TEXT = "typed before the reload";

interface Project { id: number; createdAt: number; name: string; conversation: number }
interface World {
  local: Project[];
  tokyo?: Project[] | "offline";
  osaka?: Project[];
  devices?: DeviceInfo[];
  /** Null: the account cannot be read. A promise answers late. */
  account?: string | null | Promise<string>;
}

const FIRST: Project = { id: 1, createdAt: 10, name: "First", conversation: 1 };
const REPLACED: Project = { ...FIRST, createdAt: 20, name: "Replacement" };
const TOOK_NUMBER: Project = { id: 2, createdAt: 20, name: "Replacement", conversation: 1 };
const OTHER: Project = { id: 3, createdAt: 11, name: "Other", conversation: 3 };
const WORKER = 50;

/** Every project has its own conversation, and its own Worker 50 above that number. */
const snapshotOf = (projects: Project[]) => makeSnapshot({
  pms: projects.map(({ id, name, createdAt }) => makePm({ id, name, createdAt })),
  projects: projects.map(({ id, name, conversation }) => makeProject({ id, name, pmId: id, conversationId: conversation })),
  conversations: projects.flatMap(({ id, name, conversation, createdAt }) => [
    makeConvSnapshot([makeMessage({ id: conversation, conversationId: conversation, text: `Welcome to ${name}` })], { conversation: { id: conversation, pmId: id, title: name, createdAt } }),
    makeConvSnapshot([], { conversation: makeWorkerConversation({ id: conversation + WORKER, pmId: id, projectId: id, title: `Job of ${name}`, createdAt }), workerId: conversation }),
  ]),
});
const paired = (tokyo = "b") => [device(SELF), device(TOKYO, { fingerprint: print(tokyo) }), device(OSAKA, { fingerprint: print("c") })];
const fleet = (over: Partial<World> = {}): World => ({ local: [OTHER], tokyo: [FIRST], osaka: [FIRST], devices: paired(), account: "a", ...over });
const accountView = (letter: string) => ({
  state: "signed_in", login: { provider: "github", userId: "1", login: "alice" }, accountId: `acct_${letter.repeat(26)}`, relayUrl: "https://relay.example",
  relay: "connected", devices: [], approvals: [], centerPriority: [], feishuHolder: null,
});

function serve({ local, tokyo = "offline", osaka = [], devices, account = "a" }: World) {
  const here = new FakeApi(snapshotOf(local));
  const remotes = new Map([[TOKYO, tokyo], [OSAKA, osaka]].map(([id, projects]) => [id, projects === "offline" ? null : new FakeApi(snapshotOf(projects as Project[]))]));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, search } = new URL(String(input), "http://localhost");
    if (pathname === "/api/devices") return devices === undefined ? Response.json({ error: "not found" }, { status: 404 }) : Response.json({ devices });
    if (pathname === "/api/account") return account === null ? Response.json({ error: "busy" }, { status: 503 }) : Response.json(accountView(await account));
    const [, id, path] = /^\/d\/([^/]+)(\/.*)$/.exec(pathname) ?? [];
    if (id === undefined) return here.fetch(input, init);
    return remotes.get(id)?.fetch(path + search, init) ?? Response.json({ error: "offline", code: "device_offline" }, { status: 502 });
  }));
}

const boxes = () => screen.queryAllByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
const box = () => boxes().at(-1)!;
const chip = () => screen.queryByRole("button", { name: /^Remove target/ })?.getAttribute("aria-label") ?? null;
const stored = () => sessionStorage.getItem(DRAFTS_STORAGE_KEY) ?? "";
const online = () => act(async () => {
  for (const ws of FakeWebSocket.instances) if (ws.readyState === 0) ws.open();
  await new Promise((resolve) => setTimeout(resolve));
});

/** Everything any composer or target chip showed since the page opened, read after each commit. */
let shown: Set<string>;

/** Opens the page with nothing left of an earlier one but this tab's storage. */
async function open(world: World, hash: string, until: () => unknown = () => expect(box()).toBeDefined(), connect = true) {
  cleanup();
  resetAutoReloadForTests();
  resetQueryClient();
  installFakeWebSocket();
  window.history.replaceState(null, "", `/${hash}`);
  serve(world);
  shown = new Set();
  const seen = shown;
  const observer = new MutationObserver(() => {
    for (const { value } of boxes()) seen.add(value);
    if (chip() !== null) seen.add(chip()!);
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true });
  onTestFinished(() => observer.disconnect());
  render(<QueryClientProvider client={queryClient}><App /></QueryClientProvider>);
  await waitFor(until);
  if (connect) await online();
}

async function typeAndLeave(world: World, hash: string) {
  await open(world, hash);
  fireEvent.change(box(), { target: { value: TEXT } });
  saveDrafts();
  expect(stored()).toContain(TEXT);
}

/** Leaves the page again. What it stores then is all a third page could bring back. */
const storedAgain = () => {
  saveDrafts();
  return stored();
};

const LOCAL = "#/c/1";
const ON_TOKYO = `#/d/${TOKYO}/c/1`;

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
});

afterEach(() => {
  cleanup();
  resetAutoReloadForTests();
  resetQueryClient();
  vi.unstubAllGlobals();
});

it.each<[string, World, World, string]>([
  ["its project was replaced under the same number", { local: [FIRST] }, { local: [REPLACED] }, LOCAL],
  ["its number is now a conversation of another project", { local: [FIRST] }, { local: [TOOK_NUMBER] }, LOCAL],
  ["it was for a Worker of a replaced project", { local: [FIRST] }, { local: [REPLACED] }, `#/w/${1 + WORKER}`],
  ["its project on another computer was replaced", fleet(), fleet({ tokyo: [REPLACED] }), ON_TOKYO],
  ["the other computer was reinstalled under the same id", fleet(), fleet({ devices: paired("d") }), ON_TOKYO],
  ["another account is signed in", fleet(), fleet({ account: "b" }), ON_TOKYO],
])("never shows or stores a draft again when %s while the page reloads", async (_what, before, after, hash) => {
  await typeAndLeave(before, hash);
  await open(after, hash);
  await waitFor(() => expect(stored()).not.toContain(TEXT));
  expect([...shown].filter((text) => text !== "")).toEqual([]);
  expect(box()).toHaveValue("");
  expect(storedAgain()).not.toContain(TEXT);
});

it("removes a draft that nobody can open any more, and only that one", async () => {
  await typeAndLeave(fleet({ local: [OTHER, FIRST] }), LOCAL);
  const kept = { key: `${OSAKA}/1`, text: "for Osaka", pick: null, target: null, savedAt: Date.now(), owner: { pmId: 1, pmCreatedAt: 10 } };
  const gone = { ...kept, key: `${TOKYO}/1`, text: "for Tokyo" };
  sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify({ drafts: [...JSON.parse(stored()).drafts, kept, gone] }));
  await open(fleet({ devices: [device(SELF), device(OSAKA)] }), "#/c/3");
  await waitFor(() => expect(stored()).not.toContain(TEXT));
  expect(stored()).not.toContain("for Tokyo");
  expect(storedAgain()).toContain("for Osaka");
});

it.each<[string, World, World, string]>([
  ["nothing changed", { local: [FIRST] }, { local: [FIRST] }, LOCAL],
  ["the draft is for a Worker", { local: [FIRST] }, { local: [FIRST] }, `#/w/${1 + WORKER}`],
  ["another project was replaced", { local: [FIRST, OTHER] }, { local: [FIRST, { ...OTHER, createdAt: 99 }] }, LOCAL],
  ["it is on another computer", fleet(), fleet(), ON_TOKYO],
  ["the same project number was replaced on a third computer", fleet(), fleet({ osaka: [REPLACED] }), ON_TOKYO],
])("brings a draft back when %s", async (_what, before, after, hash) => {
  await typeAndLeave(before, hash);
  await open(after, hash);
  await waitFor(() => expect(box()).toHaveValue(TEXT));
  expect(storedAgain()).toContain(TEXT);
});

it("brings back a draft that an earlier version stored without its owner", async () => {
  sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify({ drafts: [{ key: "1", text: TEXT, pick: null, target: null, savedAt: Date.now() }] }));
  await open({ local: [FIRST] }, LOCAL);
  expect(box()).toHaveValue(TEXT);
});

it("keeps a draft for a computer that is offline until it answers again", async () => {
  await typeAndLeave(fleet(), ON_TOKYO);
  await open(fleet({ tokyo: "offline" }), "#/c/3");
  expect(storedAgain()).toContain(TEXT);
  await open(fleet(), ON_TOKYO);
  await waitFor(() => expect(box()).toHaveValue(TEXT));
});

it("keeps a draft out of sight while the account cannot be read, and puts it above what was typed since", async () => {
  await typeAndLeave(fleet(), ON_TOKYO);
  await open(fleet({ account: null }), ON_TOKYO);
  expect([...shown].join()).not.toContain(TEXT);
  expect(storedAgain()).toContain(TEXT);

  let answer = (_letter: string) => {};
  await open(fleet({ account: new Promise((resolve) => (answer = resolve)) }), ON_TOKYO);
  fireEvent.change(box(), { target: { value: "typed after it" } });
  expect(JSON.parse(storedAgain()).drafts).toMatchObject([{ text: "typed after it" }, { text: TEXT }]);
  await act(async () => answer("a"));
  await waitFor(() => expect(box()).toHaveValue(`${TEXT}\ntyped after it`));
});

it("does not send a restored draft to another computer before that computer has answered on this page", async () => {
  await typeAndLeave(fleet(), ON_TOKYO);
  const posts = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => String(url));
  await open(fleet(), ON_TOKYO, () => expect(box()).toHaveValue(TEXT), false);
  fireEvent.click(screen.getAllByRole("button", { name: "Send" }).at(-1)!);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(posts()).toEqual([]);
  expect(document.body.textContent + box().value).toContain(TEXT);

  await online();
  expect(posts()).toEqual([]);
  fireEvent.click(box().value === "" ? screen.getByRole("button", { name: /resend/ }) : screen.getAllByRole("button", { name: "Send" }).at(-1)!);
  await waitFor(() => expect(posts()).toEqual([`/d/${TOKYO}/api/conversations/1/messages`]));
});

it.each([
  ["on the same page", false],
  ["after one more reload", true],
])("does not take what was typed since along when the account turns out to be another one %s", async (_when, again) => {
  await typeAndLeave(fleet(), ON_TOKYO);
  let answer = (_letter: string) => {};
  const unknown = () => open(fleet({ account: new Promise((resolve) => (answer = resolve)) }), ON_TOKYO);
  await unknown();
  fireEvent.change(box(), { target: { value: "typed after it" } });
  if (again) {
    saveDrafts();
    await unknown();
    expect(box()).toHaveValue("typed after it");
  }
  expect([...shown].join()).not.toContain(TEXT);
  await act(async () => answer("b"));
  await waitFor(() => expect(stored()).not.toContain(TEXT));
  expect(box()).toHaveValue("typed after it");
  expect(storedAgain()).toContain("typed after it");
});

const toRouter = (target: string, targetOwner?: object) =>
  sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify({ drafts: [{ key: "router", text: TEXT, pick: null, target, savedAt: Date.now(), targetOwner }] }));
const FOR_FIRST = { pmId: 1, pmCreatedAt: 10, conversationCreatedAt: 10 };
const NEUTRAL = "Remove target Selected project";
const commands = () => vi.mocked(fetch).mock.calls.filter(([url, init]) => init?.method === "POST" && String(url).endsWith("/api/router/commands")).map(([, init]) => JSON.parse(String(init!.body)));

it.each<[string, World, string, string]>([
  ["stays when it is the same project", { local: [FIRST] }, "local:1", "Remove target First"],
  ["leads nowhere, and the text stays, when the project is gone", { local: [OTHER] }, "local:1", NEUTRAL],
  ["leads nowhere, and the text stays, when the project was replaced", { local: [REPLACED] }, "local:1", NEUTRAL],
  ["leads nowhere, and the text stays, when its number belongs to another project", { local: [TOOK_NUMBER] }, "local:1", NEUTRAL],
  ["stays when it is the same project on another computer", fleet(), `${TOKYO}:1`, "Remove target First"],
  ["leads nowhere, and the text stays, when that computer is no longer paired", fleet({ devices: [device(SELF), device(OSAKA)] }), `${TOKYO}:1`, NEUTRAL],
])("the project a Router message was addressed to %s", async (_what, world, target, label) => {
  toRouter(target, FOR_FIRST);
  await open(world, "#/router");
  const ended = label === NEUTRAL;
  await waitFor(() => expect([chip(), stored().includes(ENDED_TARGET)]).toEqual([label, ended]));
  expect(box()).toHaveValue(TEXT);
  // Only another computer, which answers later than this one, leaves a moment in which the target cannot be told.
  const allowed = [label, ...(world.devices === undefined ? [] : [NEUTRAL])];
  expect([...shown].filter((text) => text.startsWith("Remove target") && !allowed.includes(text))).toEqual([]);
  expect(JSON.parse(storedAgain()).drafts).toMatchObject([{ key: "router", text: TEXT, target: ended ? ENDED_TARGET : target }]);
  if (!ended) return;

  await open(world, "#/router");
  expect(stored()).not.toMatch(/"(pmId|fingerprint|account)"|First|:1"/);
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText(/isn't available right now/)).toBeInTheDocument();
  expect([chip(), box().value, commands()]).toEqual([NEUTRAL, TEXT, []]);
  fireEvent.click(screen.getByRole("button", { name: NEUTRAL }));
  await online();
  expect([chip(), commands()]).toEqual([null, []]);
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(commands()).toEqual([{ clientId: expect.any(String), text: TEXT }]));
});

it("names no project and sends nothing while the account behind a Router target is not known", async () => {
  toRouter(`${TOKYO}:1`, { ...FOR_FIRST, account: `acct_${"a".repeat(26)}` });
  await open(fleet({ account: null }), "#/router");
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText(/isn't available right now/)).toBeInTheDocument();
  expect(chip()).toBe("Remove target Selected project");
  expect(JSON.parse(storedAgain()).drafts).toMatchObject([{ text: TEXT, target: `${TOKYO}:1`, targetOwner: { account: `acct_${"a".repeat(26)}` } }]);

  let answer = (_letter: string) => {};
  await open(fleet({ account: new Promise((resolve) => (answer = resolve)) }), "#/router");
  expect(chip()).toBe("Remove target Selected project");
  await act(async () => answer("b"));
  await waitFor(() => expect(stored()).toContain(ENDED_TARGET));
  expect([chip(), box().value]).toEqual(["Remove target Selected project", TEXT]);
  expect([...shown].join()).not.toContain("First");
  expect(JSON.parse(stored()).drafts).toEqual([expect.objectContaining({ text: TEXT, target: ENDED_TARGET, owner: {}, targetOwner: {} })]);
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText(/isn't available right now/)).toBeInTheDocument();
  expect(commands()).toEqual([]);
});
