import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountStatusView, DeviceInfo } from "../shared/index.ts";
import { App } from "./App.tsx";
import { resetAutoReloadForTests } from "./auto-reload.ts";
import { useChatHost } from "./chat-host.tsx";
import { FileDropZone } from "./components/FileDropZone.tsx";
import { startShell } from "./desktop-start.ts";
import { useConversationFilePreview } from "./file-preview-host.tsx";
import { useDesktopRetry } from "./desktop-retry.ts";
import { UnsavedGuardProvider } from "./unsaved-guard.tsx";
import { MOBILE_SHELL_QUERY } from "./useMediaQuery.ts";
import { SettingsWindow } from "./next/settings/index.tsx";
import type { DesktopViews } from "./next/views.tsx";
import { resetQueryClient } from "./query-client.ts";
import { heldFolder } from "./test-folders.ts";
import { pointerClick } from "./test-pointer.ts";
import { FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makePm, makeProject, makeSnapshot, makeWorkerConversation } from "./test-utils.ts";
import { readDropped } from "./upload.ts";

const views = vi.hoisted(() => {
  return {} as DesktopViews;
});
vi.mock("./next/views.tsx", () => ({ desktopViews: views }));
// The conversation is offscreen on a phone. Open its preview through the same host while the work panel owns the screen.
vi.mock(import("./mobile/MobileShell.tsx"), async (original) => {
  const { MobileShell } = await original();
  return { MobileShell: (props) => {
    const { openFile } = useConversationFilePreview();
    return <><MobileShell {...props} /><button onClick={() => openFile({ name: "plan.txt", url: "/plan.txt", mime: "text/plain", size: 1, target: null })}>Preview plan.txt</button></>;
  } };
});

const load = vi.fn();
let retry: ReturnType<typeof useDesktopRetry>;
const READING = "A folder is still being added. Try again when it is done.";
const STAGED = "Send or remove the attached files first.";
const MAC: DeviceInfo = { id: "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", name: "Office Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null };

type User = ReturnType<typeof userEvent.setup>;
type Shell = "mobile" | "desktop";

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
});
afterEach(() => {
  cleanup();
  resetAutoReloadForTests();
  resetQueryClient();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.startShell;
});

async function boot(shell: Shell, hash = "#/c/1", prepare?: (api: FakeApi) => void) {
  load.mockClear();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: shell === "mobile" ? query === MOBILE_SHELL_QUERY : query.includes("min-width"), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  Object.assign(views, shown);
  history.replaceState(null, "", `/${hash}`);
  const api = new FakeApi(makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" })],
    projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
    conversations: [
      makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } }),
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
  startShell();
  renderHook(() => { retry = useDesktopRetry(load); }, { wrapper: UnsavedGuardProvider });
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).not.toHaveLength(0));
  act(() => FakeWebSocket.last.open());
  return userEvent.setup();
}

const press = async (user: User, name: string | RegExp) => user.click(await screen.findByRole("button", { name }));
const go = () => act(() => retry.retry());

interface Form {
  readonly hash?: string;
  readonly field: string;
  readonly text: string;
  readonly open?: (user: User) => Promise<void>;
  readonly then?: (user: User) => Promise<void>;
}
const field = (name: string) => screen.findByLabelText<HTMLInputElement>(name, { selector: "input, textarea" });

async function expectQuestion(shell: Shell, { hash, field: name, text, open, then }: Form) {
  const user = await boot(shell, hash);
  await open?.(user);
  await user.clear(await field(name));
  await user.type(await field(name), text);
  await then?.(user);
  const answer = async (name: string) => {
    if (shell === "desktop") { await press(user, "General"); await press(user, "Close"); }
    else go();
    const question = await screen.findByRole(shell === "mobile" ? "dialog" : "alertdialog");
    const button = within(question).getByRole("button", { name });
    expect(load).not.toHaveBeenCalled();
    await pointerClick(button);
  };
  await answer("Keep editing");
  await waitFor(() => expect(screen.queryByRole(shell === "mobile" ? "dialog" : "alertdialog")).toBeNull());
  expect(load).not.toHaveBeenCalled();
  await answer("Discard");
  if (shell === "desktop") await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
  else expect(load).toHaveBeenCalledTimes(1);
}

const openComputers = async (user: User) => {
  await press(user, "Settings");
  await press(user, "Computers");
};
const openRename = async (user: User) => {
  await openComputers(user);
  await press(user, "More for Office Mac");
  await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
};
const openRelay = async (user: User) => {
  await openComputers(user);
  await press(user, "Use my own relay");
};
const computersOn = (): Record<string, Form> => {
  const relay: Form = { field: "Relay URL", text: "https://relay.example.com", open: (user) => openRelay(user) };
  return {
    "a computer's name": { field: "Computer name", text: "Studio Mac", open: (user) => openRename(user) },
    "a relay address": relay,
    "a relay address put away for the default one": { ...relay, then: (user) => press(user, "Use default") },
  };
};

describe("computers on the desktop", () => {
  it.each(Object.entries(computersOn()))("asks before it gives up %s", (_, form) => expectQuestion("desktop", form));

  it("does not ask about a name that is the same, or an empty address", async () => {
    const user = await boot("desktop");
    await openRename(user);
    await press(user, "Use my own relay");
    await press(user, "Close");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
  });

  it("does not ask once the name and the address were cancelled", async () => {
    const user = await boot("desktop");
    await openRename(user);
    await user.type(await field("Computer name"), "2");
    await press(user, "Cancel");
    await press(user, "Use my own relay");
    await user.type(await field("Relay URL"), "https://relay.example.com");
    await user.clear(await field("Relay URL"));
    await press(user, "Close");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
  });
});

describe("Settings of the new desktop", () => {
  const { "a computer's name": name, "a relay address": relay } = computersOn() as { "a computer's name": Form; "a relay address": Form };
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
    const user = await boot("desktop");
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
    const user = await boot("desktop");
    await openRename(user);
    await ways[way]!(user);
    await waitFor(() => expect(settings()).toBeNull());
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(location.hash).toBe("#/c/1");
  });

  it("cancels only the name with Escape inside its field", async () => {
    const user = await boot("desktop");
    await name.open!(user);
    await user.type(await field(name.field), "2");
    await user.keyboard("{Escape}");
    expect(screen.queryByLabelText(name.field)).toBeNull();
    expect(settings()).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("a sign-in on a single computer", () => {
  const signingIn = (): AccountStatusView => ({ state: "signing_in", userCode: "ABCD-EFGH", verificationUri: "https://example.test/device", expiresAt: Date.now() + 60_000 });

  it.each(["answer", "event"])("stays until it has ended, though its page closed before it began, with the %s first", async (first) => {
    let account: AccountStatusView = { state: "signed_out", lastError: null };
    let answer!: () => void;
    const user = await boot("desktop", undefined, (api) => {
      api.account = () => ({ status: 200, body: account });
      api.accountLogin = () => new Promise((resolve) => { answer = () => resolve({ status: 200, body: account }); });
    });
    const tell = (next: AccountStatusView) => act(async () => { account = next; FakeWebSocket.last.push({ type: "account.updated" }); });
    await openComputers(user);
    await press(user, "Sign in with GitHub");
    await press(user, "Close");
    go();
    expect(retry.problem).toContain("Something is still being sent.");
    if (first === "event") await tell(signingIn());
    else account = signingIn();
    await act(async () => answer());
    if (first === "answer") await tell(account);
    await waitFor(() => { go(); expect(retry.problem).toContain("Finish or cancel the sign-in first."); });
    expect(load).not.toHaveBeenCalled();
    await tell({ state: "signed_out", lastError: null });
    await waitFor(() => { go(); expect(load).toHaveBeenCalledTimes(1); });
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
const underPreview = async (user: User) => {
  await press(user, "Preview plan.txt");
  await screen.findByRole("heading", { name: "plan.txt" });
};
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
  it.each(Object.entries(change))("asks before it gives up %s", (_, form) => expectQuestion("mobile", form));

  it("does not ask once everything is back to what it was", async () => {
    const user = await boot("mobile", "#/pm/1/triggers");
    await openInterval(user);
    await user.clear(await field("Interval"));
    await user.type(await field("Interval"), "37");
    await chooseIn(user, "Unit", "minutes");
    await user.clear(await field("Interval"));
    await user.type(await field("Interval"), "1");
    await chooseIn(user, "Unit", "hours");
    await daily(user);
    go();
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("the work panel of the phone", () => {
  it.each(Object.entries(forms))("asks before it gives up %s", (_, form) => expectQuestion("mobile", form));
  it.each([["the memory", forms["the memory"]!], ["a new memory file", NEW_FILE], ["a new trigger", forms["a new trigger"]!]])("asks about %s also while a file covers it", (_, form) =>
    expectQuestion("mobile", { ...form, then: underPreview }));
});

const ways = {
  dropped: (dataTransfer: ReturnType<typeof heldFolder>["data"]) => fireEvent.drop(screen.getByLabelText("Message"), { dataTransfer }),
  pasted: (clipboardData: ReturnType<typeof heldFolder>["data"]) => fireEvent.paste(screen.getByLabelText("Message"), { clipboardData }),
};
describe.each(["mobile", "desktop"] as const)("a folder on the %s shell", (shell) => {
  const stays = (why: string) => {
    go();
    expect(retry.problem).toBe(why);
    expect(load).not.toHaveBeenCalled();
  };

  it.each(Object.keys(ways) as (keyof typeof ways)[])("that was %s stays until it is read, and so do its files", async (way) => {
    await boot(shell);
    await screen.findByLabelText("Message");
    const folder = heldFolder(["one.txt", "two.txt"]);
    ways[way](folder.data);
    stays(READING);
    folder.give();
    await waitFor(() => expect(screen.getByText("one.txt")).toBeInTheDocument());
    stays(STAGED);
  });

  it.each([["is empty", [], false], ["cannot be read", ["one.txt"], true]] as const)("that %s stays only until that is known", async (_, names, broken) => {
    await boot(shell);
    await screen.findByLabelText("Message");
    const folder = heldFolder(names, { broken });
    ways.dropped(folder.data);
    stays(READING);
    folder.give();
    await act(async () => {});
    go();
    expect(load).toHaveBeenCalledTimes(1);
  });
});
