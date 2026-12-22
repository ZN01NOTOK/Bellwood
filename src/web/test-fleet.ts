import { act } from "@testing-library/react";
import { vi } from "vitest";
import { sentFileMime, type DeviceInfo } from "../shared/index.ts";
import { queryClient } from "./query-client.ts";
import { OSAKA, SELF, TOKYO, device, print } from "./test-reads.ts";
import { FakeApi, FakeWebSocket, makeAttachment, makeConvSnapshot, makeFolder, makeMessage, makePm, makeProject, makeSession, makeSnapshot, makeUserMessage, makeWorkerConversation } from "./test-utils.ts";

export interface Project {
  id: number;
  createdAt: number;
  name: string;
  conversation: number;
  /** Every place that can show a file has some whose names start with this. */
  files?: string;
  /** Its Worker's conversation was cleaned up. */
  workerCleared?: true;
}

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

const sentFile = (name: string) => ({ href: name, path: `/work/${name}`, id: "c".repeat(16), name, size: 40, mime: sentFileMime(name), status: "saved", mtime: 1 });
/** Message numbers are the same whatever the files are called, as after a ledger was set up again. */
const messagesOf = ({ name, conversation, files }: Project) => [
  makeMessage({ id: conversation, conversationId: conversation, text: `Welcome to ${name}` }),
  ...(files === undefined ? [] : [
    makeUserMessage({ id: conversation + 100, conversationId: conversation, meta: { attachments: [makeAttachment({ name: `${files}-plan.md`, mime: "text/markdown" })] } }),
    makeMessage({ id: conversation + 101, conversationId: conversation, text: `[the report](${files}-report.md) ![the shot](${files}-shot.png)`, meta: { files: [`${files}-report.md`, `${files}-shot.png`].map(sentFile) } }),
  ]),
];
const workerMessagesOf = ({ conversation, files, workerCleared }: Project) => files === undefined || workerCleared ? [] : [
  makeMessage({ id: conversation + 200, conversationId: conversation + WORKER, workerId: conversation, text: `[the note](${files}-note.md)`, meta: { files: [sentFile(`${files}-note.md`)] } }),
];
const reportOf = ({ id, conversation, files }: Project) => ({
  id, kind: "report" as const, status: "unread" as const, pmId: id, projectId: id, conversationId: conversation, summary: "Finished", links: [], createdAt: 1, updatedAt: 1,
  deliverables: [{ label: "the summary", id: "f".repeat(16), name: `${files}-summary.md`, mime: "text/markdown", size: 40, href: `${files}-summary.md`, origin: null }],
});

/** Every project has its own conversation, and its own Worker 50 above that number. */
const snapshotOf = (projects: Project[], working = false) => makeSnapshot({
  pms: projects.map(({ id, name, createdAt }) => makePm({ id, name, createdAt })),
  projects: projects.map(({ id, name, conversation }) => makeProject({ id, name, pmId: id, conversationId: conversation })),
  folders: projects.filter(({ files }) => files !== undefined).map(({ id }) => makeFolder({ id, projectId: id })),
  router: { ...makeSnapshot().router, items: projects.filter(({ files }) => files !== undefined).map(reportOf) },
  sessions: working ? projects.map(({ id, conversation }) => makeSession({ sessionId: id, conversationId: conversation, pmId: id, status: "running", activity: "working" })) : [],
  conversations: projects.flatMap((project) => {
    const { id, name, conversation, createdAt, workerCleared } = project;
    return [
      makeConvSnapshot(messagesOf(project), { conversation: { id: conversation, pmId: id, title: name, createdAt } }),
      makeConvSnapshot(workerMessagesOf(project), {
        conversation: makeWorkerConversation({ id: conversation + WORKER, pmId: id, projectId: id, title: `Job of ${name}`, createdAt, ...(workerCleared && { purgedAt: 90 }) }), workerId: conversation,
      }),
    ];
  }),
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

const live = () => FakeWebSocket.instances.filter((ws) => ws.readyState === 1);

const ANSWERS_ARRIVE_MS = 20;

/** Lets every waiting connection through and the answers that are not held arrive. */
export const settle = () => act(async () => {
  for (const ws of FakeWebSocket.instances) if (ws.readyState === 0) ws.open();
  await new Promise((resolve) => setTimeout(resolve, ANSWERS_ARRIVE_MS));
});

/** The open page hears of the world served last the way it does in use. */
export async function hear({ account, devices }: World) {
  act(() => live().forEach((ws) => ws.push({ type: "resync" })));
  if (account !== undefined) await act(() => queryClient.invalidateQueries({ queryKey: ["account"] }));
  // The list of computers is read again whenever the connection to this one returns.
  if (devices !== undefined) act(() => live().filter((ws) => !ws.url.includes("/d/")).forEach((ws) => ws.drop()));
  await settle();
  await settle();
}
