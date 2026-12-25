import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountStatusView, DeviceInfo } from "../shared/index.ts";
import { App } from "./App.tsx";
import { resetAutoReloadForTests } from "./auto-reload.ts";
import { useChatHost } from "./chat-host.tsx";
import { FileDropZone } from "./components/FileDropZone.tsx";
import { startDesktop } from "./desktop-start.ts";
import { SettingsWindow } from "./next/settings/index.tsx";
import type { DesktopViews } from "./next/views.tsx";
import { resetQueryClient } from "./query-client.ts";
import { heldFolder } from "./test-folders.ts";
import { pointerClick } from "./test-pointer.ts";
import { FakeApi, FakeWebSocket, installFakeWebSocket, makeAttachment, makeConvSnapshot, makePm, makeProject, makeSnapshot, makeUserMessage, makeWorkerConversation } from "./test-utils.ts";
import { readDropped } from "./upload.ts";

const views = vi.hoisted(() => {
  vi.stubEnv("MODE", "desktop-progress");
  return {} as DesktopViews;
});
vi.mock("./next/views.tsx", () => ({ desktopViews: views }));

const KEY = "agent-hub.desktopProgress.v1";
const READING = "A folder is still being added. Try again when it is done.";
const STAGED = "Send or remove the attached files first.";
const MAC: DeviceInfo = { id: "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", name: "Office Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null };

type User = ReturnType<typeof userEvent.setup>;
type Look = "legacy" | "new";

/** What the new desktop shows here: its own Settings, and the parts of today's desktop for the chat. */
const shown: DesktopViews = {
  settings: (props) => (
    <SettingsWindow {...props} />
  ),
  workbench: ({ content }) => <><Chat /><button onClick={content.openSettings}>Settings</button></>,
};
function Chat() {
  const { add, files } = useChatHost().staging.of("1");
  return (
    <FileDropZone onFiles={add}>
      <textarea aria-label="Message" onPaste={(event) => readDropped(event.clipboardData, add)} />
      {files.map(({ key, file }) => <p key={key}>{file.name}</p>)}
    </FileDropZone>
  );
}

beforeEach(() => {
  sessionStorage.clear();
  // jsdom loads nothing, and says so.
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("min-width"), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
});
afterEach(() => {
  cleanup();
  resetAutoReloadForTests();
  resetQueryClient();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.startShell;
});

async function boot(look: Look, hash = "#/c/1", prepare?: (api: FakeApi) => void) {
  if (look === "new") sessionStorage.setItem(KEY, "new");
  Object.assign(views, shown);
  history.replaceState(null, "", `/${hash}`);
  const api = new FakeApi(makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" })],
    projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
    conversations: [
      makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1, meta: { attachments: [makeAttachment({ name: "plan.txt" })] } })], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } }),
      { ...makeConvSnapshot([], { workerId: 88, conversation: makeWorkerConversation({ id: 101, pmId: 1, projectId: 10, title: "Layout" }) }), workerKind: "side_chat" },
    ],
  }));
  // General tells about a failed check in an alert of its own.
  api.update = () => ({ status: 200, body: { status: "up_to_date", installKind: "bundled", currentVersion: "0.7.0", checkedAt: 1 } });
  prepare?.(api);
  api.install();
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).endsWith("/api/devices") ? Promise.resolve(Response.json({ devices: [MAC] })) : api.fetch(input, init));
  installFakeWebSocket();
  startDesktop(1);
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).not.toHaveLength(0));
  act(() => FakeWebSocket.last.open());
  return userEvent.setup();
}

const press = async (user: User, name: string | RegExp) => user.click(await screen.findByRole("button", { name }));
/** What the window has stored while it stays, and once it changes. */
const same = (look: Look) => (look === "new" ? "new" : null);
const other = (look: Look) => (look === "new" ? null : "new");
const stored = () => sessionStorage.getItem(KEY);

/** Presses the one way to the other desktop, from wherever it is. */
async function go(user: User, look: Look) {
  if (!screen.queryByRole("dialog", { name: "Settings" })) await press(user, "Settings");
  await user.click(await screen.findByRole(look === "new" ? "button" : "tab", { name: "General" }));
  await user.click(await screen.findByRole("switch", { name: "New desktop" }));
}

interface Form {
  readonly hash?: string;
  readonly field: string;
  readonly text: string;
  readonly open?: (user: User) => Promise<void>;
  /** What happens to the form between typing and switching. */
  readonly then?: (user: User) => Promise<void>;
}
const field = (name: string) => screen.findByLabelText<HTMLInputElement>(name, { selector: "input, textarea" });

async function expectQuestion(look: Look, { hash, field: name, text, open, then }: Form) {
  const user = await boot(look, hash);
  await open?.(user);
  await user.clear(await field(name));
  await user.type(await field(name), text);
  await then?.(user);
  const answer = async (name: string) => {
    await go(user, look);
    const button = await screen.findByRole("button", { name });
    expect(stored()).toBe(same(look));
    await pointerClick(button);
  };
  await answer("Keep editing");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Discard" })).toBeNull());
  expect(stored()).toBe(same(look));
  await answer("Discard");
  expect(stored()).toBe(other(look));
}

const WORDS = {
  legacy: { name: "Device name", ownRelay: "Relay…", defaultRelay: "Default relay" },
  new: { name: "Computer name", ownRelay: "Use my own relay", defaultRelay: "Use default" },
} as const;
const openComputers = async (user: User, look: Look) => {
  await press(user, "Settings");
  if (look === "new") return press(user, "Computers");
  const tab = screen.queryByRole("tab", { name: "Computers" });
  if (tab) await user.click(tab);
};
const openRename = async (user: User, look: Look) => {
  await openComputers(user, look);
  if (look === "legacy") return press(user, "Rename Office Mac");
  await press(user, "More for Office Mac");
  await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
};
const openRelay = async (user: User, look: Look) => {
  await openComputers(user, look);
  await press(user, WORDS[look].ownRelay);
};
const computersOn = (look: Look): Record<string, Form> => {
  const relay: Form = { field: "Relay URL", text: "https://relay.example.com", open: (user) => openRelay(user, look) };
  return {
    "a computer's name": { field: WORDS[look].name, text: "Studio Mac", open: (user) => openRename(user, look) },
    "a relay address": relay,
    "a relay address put away for the default one": { ...relay, then: (user) => press(user, WORDS[look].defaultRelay) },
  };
};

describe.each(["legacy", "new"] as const)("computers on the %s desktop", (look) => {
  it.each(Object.entries(computersOn(look)))("asks before it gives up %s", (_, form) => expectQuestion(look, form));

  it("does not ask about a name that is the same, or an empty address", async () => {
    const user = await boot(look);
    await openRename(user, look);
    await press(user, WORDS[look].ownRelay);
    await go(user, look);
    expect(stored()).toBe(other(look));
  });

  it("does not ask once the name and the address were cancelled", async () => {
    const user = await boot(look);
    await openRename(user, look);
    await user.type(await field(WORDS[look].name), "2");
    await press(user, "Cancel");
    await press(user, WORDS[look].ownRelay);
    await user.type(await field("Relay URL"), "https://relay.example.com");
    await user.clear(await field("Relay URL"));
    await go(user, look);
    expect(stored()).toBe(other(look));
  });
});

describe("Settings of the new desktop", () => {
  const { "a computer's name": name, "a relay address": relay } = computersOn("new") as { "a computer's name": Form; "a relay address": Form };
  const ways: Record<string, (user: User) => unknown> = {
    "the cross": (user) => press(user, "Close"),
    "a press outside": (user) => user.click(document.querySelector(".t-scrim")!),
    Escape: async (user) => {
      act(() => screen.getByRole("button", { name: "Computers" }).focus());
      await user.keyboard("{Escape}");
    },
    // The first page of Settings comes before the one with the computers.
    "Back in the browser": async () => {
      act(() => history.back());
      await waitFor(() => expect(location.hash).toBe("#/settings"));
      act(() => history.back());
    },
  };
  const cases = [["a name", name], ["a relay address", relay]].flatMap(([what, form]) => Object.keys(ways).map((way) => [way, what, form] as [string, string, Form]));
  const settings = () => screen.queryByRole("dialog", { name: "Settings", hidden: true });

  it.each(cases)("asks when %s would give up %s", async (way, _, form) => {
    const user = await boot("new");
    await form.open!(user);
    await user.clear(await field(form.field));
    await user.type(await field(form.field), form.text);
    await ways[way]!(user);
    await pointerClick(await screen.findByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(location.hash).toMatch(/^#\/settings/);
    if (way.startsWith("Back")) await press(user, "Computers");
    expect(await field(form.field)).toHaveValue(form.text);
    await ways[way]!(user);
    await pointerClick(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(settings()).toBeNull());
    expect(location.hash).toBe("#/c/1");
  });

  it.each(Object.keys(ways))("closes with %s when nothing was typed", async (way) => {
    const user = await boot("new");
    await openRename(user, "new");
    await ways[way]!(user);
    await waitFor(() => expect(settings()).toBeNull());
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(location.hash).toBe("#/c/1");
  });

  it("cancels only the name with Escape inside its field", async () => {
    const user = await boot("new");
    await name.open!(user);
    await user.type(await field(name.field), "2");
    await user.keyboard("{Escape}");
    expect(screen.queryByLabelText(name.field)).toBeNull();
    expect(settings()).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe.each(["legacy", "new"] as const)("a sign-in on the %s desktop of a single computer", (look) => {
  const signingIn = (): AccountStatusView => ({ state: "signing_in", userCode: "ABCD-EFGH", verificationUri: "https://example.test/device", expiresAt: Date.now() + 60_000 });
  const reason = async () => (await screen.findByRole("alert")).textContent;

  it.each(["answer", "event"])("stays until it has ended, though its page closed before it began, with the %s first", async (first) => {
    let account: AccountStatusView = { state: "signed_out", lastError: null };
    let answer!: () => void;
    const user = await boot(look, undefined, (api) => {
      api.account = () => ({ status: 200, body: account });
      api.accountLogin = () => new Promise((resolve) => { answer = () => resolve({ status: 200, body: account }); });
    });
    const tell = (next: AccountStatusView) => act(async () => { account = next; FakeWebSocket.last.push({ type: "account.updated" }); });
    await openComputers(user, look);
    await press(user, "Sign in with GitHub");
    if (look === "new") await press(user, "Close");
    await go(user, look);
    expect(await reason()).toContain("Something is still being sent.");
    if (first === "event") await tell(signingIn());
    else account = signingIn();
    await act(async () => answer());
    if (first === "answer") await tell(account);
    await go(user, look);
    await waitFor(async () => expect(await reason()).toContain("Finish or cancel the sign-in first."));
    expect(stored()).toBe(same(look));
    await tell({ state: "signed_out", lastError: null });
    await go(user, look);
    await waitFor(() => expect(stored()).toBe(other(look)));
  });
});

const chooseIn = async (user: User, label: string, option: string) => {
  await user.click(await screen.findByRole("combobox", { name: label }));
  await user.click(await screen.findByRole("option", { name: option }));
};
const openInterval = async (user: User) => {
  await press(user, "New");
  await chooseIn(user, "Repeat", "Every");
};
const underPreview = (user: User) => press(user, /plan\.txt/);
const NEW_FILE: Form = { hash: "#/pm/1/memory", field: "File path", text: "notes/plan.md", open: (user) => press(user, "New") };
const forms: Record<string, Form> = {
  "a new trigger": { hash: "#/pm/1/triggers", field: "Task", text: "Look at the build", open: (user) => press(user, "New") },
  "a model of its own": { hash: "#/pm/1/model", field: "Model name", text: "opus-next", open: async (user) => {
    await user.click(await screen.findByRole("combobox", { name: "Model" }));
    await user.click(await screen.findByRole("option", { name: "Custom" }));
  } },
  "the worktree setup": { hash: "#/pm/1/worktree", field: "Worktree setup", text: "pnpm install" },
  "the memory": { hash: "#/pm/1/memory", field: "Memory", text: "Short answers" },
  "a new memory file": NEW_FILE,
  "a side chat title": { hash: "#/w/101", field: "Side chat title", text: "Grid", open: async (user) => { await press(user, "More worker actions"); await press(user, "Rename"); } },
  "a summary for the project manager": { hash: "#/w/101", field: "Summary", text: "Use the grid", open: (user) => press(user, "Send to PM") },
};
describe("the schedule of a new trigger that is not shown", () => {
  const daily = (user: User) => chooseIn(user, "Repeat", "Daily at");
  const change = {
    "an interval": { hash: "#/pm/1/triggers", field: "Interval", text: "37", open: openInterval, then: daily },
    "a unit": { hash: "#/pm/1/triggers", field: "Interval", text: "1", open: openInterval, then: async (user) => { await chooseIn(user, "Unit", "minutes"); await daily(user); } },
    "a time": { hash: "#/pm/1/triggers", field: "Time", text: "10:30", open: (user) => press(user, "New"), then: (user) => chooseIn(user, "Repeat", "Every") },
  } satisfies Record<string, Form>;
  it.each(Object.entries(change))("asks before it gives up %s", (_, form) => expectQuestion("legacy", form));

  it("does not ask once everything is back to what it was", async () => {
    const user = await boot("legacy", "#/pm/1/triggers");
    await openInterval(user);
    await user.clear(await field("Interval"));
    await user.type(await field("Interval"), "37");
    await chooseIn(user, "Unit", "minutes");
    await user.clear(await field("Interval"));
    await user.type(await field("Interval"), "1");
    await chooseIn(user, "Unit", "hours");
    await daily(user);
    await go(user, "legacy");
    expect(stored()).toBe("new");
  });
});

describe("the work panel of the current desktop", () => {
  it.each(Object.entries(forms))("asks before it gives up %s", (_, form) => expectQuestion("legacy", form));
  it.each([["the memory", forms["the memory"]!], ["a new memory file", NEW_FILE], ["a new trigger", forms["a new trigger"]!]])("asks about %s also while a file covers it", (_, form) =>
    expectQuestion("legacy", { ...form, then: underPreview }));
});

const ways = {
  dropped: (dataTransfer: ReturnType<typeof heldFolder>["data"]) => fireEvent.drop(screen.getByLabelText("Message"), { dataTransfer }),
  pasted: (clipboardData: ReturnType<typeof heldFolder>["data"]) => fireEvent.paste(screen.getByLabelText("Message"), { clipboardData }),
};
describe.each(["legacy", "new"] as const)("a folder on the %s desktop", (look) => {
  const stays = async (user: User, why: string) => {
    await go(user, look);
    expect(await screen.findByRole("alert")).toHaveTextContent(why);
    expect(stored()).toBe(same(look));
  };

  it.each(Object.keys(ways) as (keyof typeof ways)[])("that was %s stays until it is read, and so do its files", async (way) => {
    const user = await boot(look);
    await screen.findByLabelText("Message");
    const folder = heldFolder(["one.txt", "two.txt"]);
    ways[way](folder.data);
    await stays(user, READING);
    folder.give();
    await waitFor(() => expect(screen.getByText("one.txt")).toBeInTheDocument());
    await stays(user, STAGED);
  });

  it.each([["is empty", [], false], ["cannot be read", ["one.txt"], true]] as const)("that %s stays only until that is known", async (_, names, broken) => {
    const user = await boot(look);
    await screen.findByLabelText("Message");
    const folder = heldFolder(names, { broken });
    ways.dropped(folder.data);
    await stays(user, READING);
    folder.give();
    await act(async () => {});
    await go(user, look);
    expect(stored()).toBe(other(look));
  });
});
