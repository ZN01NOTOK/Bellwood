import { vi } from "vitest";
import type { DeviceInfo } from "../shared/index.ts";
import { OSAKA, SELF, TOKYO, device, print } from "./test-reads.ts";
import { FakeApi, makeConvSnapshot, makeMessage, makePm, makeProject, makeSession, makeSnapshot, makeWorkerConversation } from "./test-utils.ts";

export interface Project { id: number; createdAt: number; name: string; conversation: number }

/** What this computer, two paired ones and the account answer. */
export interface World {
  local: Project[];
  tokyo?: Project[] | "offline";
  osaka?: Project[];
  devices?: DeviceInfo[];
  /** Null: the account cannot be read. A promise answers late. */
  account?: string | null | Promise<string>;
  /** Runs Router. This computer does when nobody is named. */
  routerHost?: string;
  /** Every project manager of this computer is at work. */
  working?: true;
}

export const FIRST: Project = { id: 1, createdAt: 10, name: "First", conversation: 1 };
export const REPLACED: Project = { ...FIRST, createdAt: 20, name: "Replacement" };
export const OTHER: Project = { id: 3, createdAt: 11, name: "Other", conversation: 3 };
export const WORKER = 50;

/** Every project has its own conversation, and its own Worker 50 above that number. */
const snapshotOf = (projects: Project[], working = false) => makeSnapshot({
  pms: projects.map(({ id, name, createdAt }) => makePm({ id, name, createdAt })),
  projects: projects.map(({ id, name, conversation }) => makeProject({ id, name, pmId: id, conversationId: conversation })),
  sessions: working ? projects.map(({ id, conversation }) => makeSession({ sessionId: id, conversationId: conversation, pmId: id, status: "running", activity: "working" })) : [],
  conversations: projects.flatMap(({ id, name, conversation, createdAt }) => [
    makeConvSnapshot([makeMessage({ id: conversation, conversationId: conversation, text: `Welcome to ${name}` })], { conversation: { id: conversation, pmId: id, title: name, createdAt } }),
    makeConvSnapshot([], { conversation: makeWorkerConversation({ id: conversation + WORKER, pmId: id, projectId: id, title: `Job of ${name}`, createdAt }), workerId: conversation }),
  ]),
});
export const paired = (tokyo = "b") => [device(SELF), device(TOKYO, { fingerprint: print(tokyo) }), device(OSAKA, { fingerprint: print("c") })];
export const fleet = (over: Partial<World> = {}): World => ({ local: [OTHER], tokyo: [FIRST], osaka: [FIRST], devices: paired(), account: "a", ...over });
const accountView = (letter: string, feishuHolder: string | null) => ({
  state: "signed_in", login: { provider: "github", userId: "1", login: "alice" }, accountId: `acct_${letter.repeat(26)}`, relayUrl: "https://relay.example",
  relay: "connected", devices: [], approvals: [], centerPriority: [], feishuHolder,
});

/** Answers every request from `world` until it is called again. `upload` replaces what each computer does with a file. */
export function serve({ local, tokyo = "offline", osaka = [], devices, account = "a", routerHost, working }: World, upload?: FakeApi["upload"]) {
  const apiOf = (projects: Project[]) => Object.assign(new FakeApi(snapshotOf(projects, working)), upload && { upload });
  const here = apiOf(local);
  const remotes = new Map([[TOKYO, tokyo], [OSAKA, osaka]].map(([id, projects]) => [id, projects === "offline" ? null : apiOf(projects as Project[])]));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, search } = new URL(String(input), "http://localhost");
    if (pathname === "/api/devices") return devices === undefined ? Response.json({ error: "not found" }, { status: 404 }) : Response.json({ devices });
    if (pathname === "/api/account") return account === null ? Response.json({ error: "busy" }, { status: 503 }) : Response.json(accountView(await account, routerHost ?? null));
    const [, id, path] = /^\/d\/([^/]+)(\/.*)$/.exec(pathname) ?? [];
    if (id === undefined) return here.fetch(input, init);
    return remotes.get(id)?.fetch(path + search, init) ?? Response.json({ error: "offline", code: "device_offline" }, { status: 502 });
  }));
}
