import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceInfo, StateSnapshot } from "../shared/index.ts";
import type { ChatHostValue } from "./chat-host.tsx";
import type { ShellContent } from "./components/WorkPanelShell.tsx";
import type { DesktopViews, SettingsWindowProps } from "./next/views.tsx";
import type { FakeApi } from "./test-utils.ts";
import { MOBILE_SHELL_QUERY } from "./useMediaQuery.ts";

const KEY = "agent-hub.desktopProgress.v1";
const BACK = "Back to current desktop";
const LOCAL: DeviceInfo = { id: "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", name: "Office Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null };
const REMOTE: DeviceInfo = { ...LOCAL, id: "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f", name: "Tokyo", self: false, link: "relay" };

beforeEach(() => {
  sessionStorage.clear();
  vi.resetModules();
});
afterEach(() => {
  cleanup();
  vi.doUnmock("./next/views.tsx");
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.startShell;
});

interface Boot {
  hash?: string;
  /** What this window stored before it loaded. */
  stored?: "new" | null;
  mode?: string;
  size?: [number, number];
  views?: DesktopViews;
  finished?: number;
  remote?: boolean;
  setup?: (api: FakeApi) => void;
  snapshot?: Partial<StateSnapshot>;
}

/** Loads the page the way main.tsx does, with the build mode and the finished screens of the test. */
async function boot({ hash = "#/c/1", stored = "new", mode = "desktop-progress", size: [width, height] = [1280, 800], views = {}, finished = 1, remote = false, setup, snapshot }: Boot = {}) {
  vi.stubEnv("MODE", mode);
  if (stored) sessionStorage.setItem(KEY, stored);
  history.replaceState(null, "", `/${hash}`);
  const size = { width, height };
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() { return query === MOBILE_SHELL_QUERY && (size.width <= 599 || size.height <= 599); },
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
  }));
  vi.doMock("./next/views.tsx", () => ({ desktopViews: views }));
  const [{ App }, { startDesktop }, utils] = await Promise.all([import("./App.tsx"), import("./desktop-start.ts"), import("./test-utils.ts")]);
  const { FakeApi, installFakeWebSocket, makeConvSnapshot, makePm, makeProject, makeSnapshot } = utils;
  const api = new FakeApi(makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" })],
    projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
    conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
    ...snapshot,
  }));
  api.install();
  if (remote) {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
      if (url.pathname === "/api/devices") return Promise.resolve(Response.json({ devices: [LOCAL, REMOTE] }));
      return api.fetch(new URL(url.pathname.replace(`/d/${REMOTE.id}`, "") + url.search, url), init);
    }));
  }
  setup?.(api);
  installFakeWebSocket();
  startDesktop(finished);
  // A component that waits for a promise only goes on inside an awaited act.
  const view = await act(async () => render(<App />));
  return {
    api,
    user: userEvent.setup(),
    resize: (nextWidth: number, nextHeight: number) => act(() => {
      Object.assign(size, { width: nextWidth, height: nextHeight });
      listeners.forEach((cb) => cb());
    }),
    shell: () => view.container.querySelector("[data-shell]")?.getAttribute("data-shell") ?? null,
    writes: () => api.calls.filter(({ method }) => method !== "GET"),
  };
}

const back = () => screen.findByRole("button", { name: BACK });

describe("the way in", () => {
  it.each([
    ["a normal build, whatever is stored or finished", { mode: "production" }],
    ["a progress build without a finished screen", { finished: 0 }],
  ] as const)("stays closed in %s", async (_, over) => {
    const { shell, user } = await boot(over);
    await user.click(await screen.findByRole("button", { name: "Settings" }));
    const settings = await screen.findByRole("dialog", { name: "Settings" });
    expect(within(settings).getByRole("switch", { name: "Notifications" })).toBeInTheDocument();
    expect(within(settings).queryByRole("switch", { name: "New desktop" })).toBeNull();
    expect(shell()).toBe("desktop");
    expect(screen.queryByRole("button", { name: BACK })).toBeNull();
  });

  it("is one switch in General that stores the choice at the same address", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { user, writes } = await boot({ stored: null });
    await user.click(await screen.findByRole("button", { name: "Settings" }));
    const toggle = await screen.findByRole("switch", { name: "New desktop" });
    expect(toggle).not.toBeChecked();
    const before = location.hash;
    await user.click(toggle);
    expect(sessionStorage.getItem(KEY)).toBe("new");
    expect(location.hash).toBe(before);
    expect(writes()).toEqual([]);
  });

  it("never shows on a phone, and a phone keeps its shell when it widens", async () => {
    const { resize, shell } = await boot({ size: [390, 844] });
    expect(await screen.findByRole("textbox", { name: "Message" })).toBeInTheDocument();
    expect(shell()).toBe("mobile");
    resize(1280, 844);
    expect(shell()).toBe("mobile");
    expect(screen.queryByRole("button", { name: BACK })).toBeNull();
  });
});

describe("the new desktop", () => {
  it("shows what is missing instead of the outgoing desktop, and starts nothing", async () => {
    const { shell, writes } = await boot();
    expect(await back()).toBeInTheDocument();
    expect(screen.getByRole("main")).toHaveTextContent("Not ready yet");
    expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(shell()).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("goes back through the stored choice", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { user } = await boot();
    await user.click(await back());
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it("says why it stays when the choice cannot be stored", async () => {
    const { user } = await boot();
    const button = await back();
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new DOMException("denied", "SecurityError"); });
    await user.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("This window can't save the choice, so nothing changed.");
  });

  it("covers an unfinished Settings address and closes back to the page below", async () => {
    const { user } = await boot({ hash: "#/settings/providers", views: { workbench: () => <p>Chat</p> } });
    const settings = await screen.findByRole("region", { name: "Settings" });
    expect(settings).toHaveTextContent("Not ready yet");
    await user.click(within(settings).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(location.hash).not.toContain("settings"));
    expect(screen.queryByRole("region", { name: "Settings" })).toBeNull();
    expect(screen.getByRole("main")).toBeVisible();
  });

  it("opens in Settings while that is the only finished screen, once, with the values of the current desktop", async () => {
    const seen: SettingsWindowProps[] = [];
    const { user } = await boot({ views: { settings: (props) => {
      seen.push(props);
      return props.open && <div role="dialog" aria-label="Settings"><button onClick={props.onClose}>Close</button><button onClick={() => props.onSectionChange("providers")}>Providers</button></div>;
    } } });
    const settings = await screen.findByRole("dialog", { name: "Settings" });
    expect(seen.at(-1)).toMatchObject({ open: true, device: "", devices: null, localServer: expect.anything(), notify: expect.anything(), rename: { rename: null }, relayDraft: { open: false } });
    await user.click(within(settings).getByRole("button", { name: "Providers" }));
    expect(location.hash).toBe("#/settings/providers");
    expect(seen.at(-1)!.section).toBe("providers");
    await user.click(within(settings).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(location.hash).toBe("#/c/1"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("main")).toHaveTextContent("Not ready yet");
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("dialog", { name: "Settings" })).toBeInTheDocument();
  });

  it("keeps the main window, its draft and the chat values under Settings", async () => {
    const hosts: ChatHostValue[] = [];
    let content!: ShellContent;
    const { useChatHost } = await import("./chat-host.tsx");
    const Chat = () => {
      hosts.push(useChatHost());
      return <textarea aria-label="Draft" />;
    };
    const { user } = await boot({ views: {
      workbench: (props) => { content = props.content; return <Chat />; },
      settings: ({ open, onClose }) => open && <div role="dialog" aria-label="Settings"><button onClick={onClose}>Close</button></div>,
    } });
    const draft = await screen.findByRole("textbox", { name: "Draft" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.type(draft, "Half a sentence");
    const first = hosts.at(-1)!;
    expect(first).toEqual({ drafts: content.drafts, staging: content.staging, send: content.send, actions: content.actions, loadOlder: content.handleLoadOlder, streams: expect.anything(),
      openManageProviders: content.openManageProviders, stop: expect.any(Function), rewind: expect.any(Function), retrySend: expect.any(Function), computer: expect.any(String) });
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("dialog", { name: "Settings" });
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("textbox", { name: "Draft" })).toBe(draft);
    expect(draft).toHaveValue("Half a sentence");
    expect(hosts.at(-1)!.drafts).toBe(first.drafts);
    expect(hosts.at(-1)!.staging).toBe(first.staging);
  });

  it("keeps the focused field when a keyboard makes a tablet as low as a phone", async () => {
    const { resize, user, shell } = await boot({ views: { workbench: () => <textarea aria-label="Draft" /> } });
    const draft = await screen.findByRole("textbox", { name: "Draft" });
    await user.type(draft, "Half a sentence");
    for (const [width, height] of [[1280, 420], [599, 800], [480, 800], [1280, 800]] as const) {
      resize(width, height);
      expect(screen.getByRole("textbox", { name: "Draft" })).toBe(draft);
      expect(document.activeElement).toBe(draft);
      expect([shell(), (draft as HTMLTextAreaElement).value]).toEqual([null, "Half a sentence"]);
    }
  });
});

describe("the project of the address", () => {
  const workbench: DesktopViews["workbench"] = ({ place }) => (
    <p role={place.kind === "failed" ? "alert" : undefined}>
      {place.kind === "chat" ? `Chat ${place.target.device || "here"} ${place.target.conversationId}` : place.kind === "failed" ? place.text : `Place ${place.kind}`}
    </p>
  );

  it.each(["#/c/1", "#/pm/1", "#/pm/1/persona", "#/pm/1/files"])("is found from %s", async (hash) => {
    await boot({ hash, views: { workbench } });
    expect(await screen.findByText("Chat here 1")).toBeInTheDocument();
  });

  it("belongs to its computer, though another one has the same number", async () => {
    await boot({ hash: `#/d/${REMOTE.id}/c/1`, remote: true, views: { workbench } });
    expect(await screen.findByText(`Chat ${REMOTE.id} 1`)).toBeInTheDocument();
    expect(screen.queryByText("Chat here 1")).toBeNull();
  });

  it.each(["#/c/404", "#/pm/404"])("is never replaced by another one for %s", async (hash) => {
    await boot({ hash, views: { workbench } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Project not available yet");
    expect(screen.queryByText(/^Chat/)).toBeNull();
  });

  it.each(["#/router", "#/pm/404/files"])("is absent on Router, where %s ends up", async (hash) => {
    await boot({ hash, views: { workbench } });
    expect(await screen.findByText("Place none")).toBeInTheDocument();
    expect(location.hash).toBe("#/router");
    expect(screen.queryByText(/^Chat/)).toBeNull();
  });
});

describe("before there is a workbench", () => {
  it.each([
    [401, { error: "unauthorized" }, "Not signed in"],
    [500, { error: "boom" }, "Try again"],
  ] as const)("keeps the way back when the first load answers %s", async (status, body, text) => {
    await boot({ setup: (api) => { api.state = () => ({ status, body }); } });
    expect(await back()).toBeInTheDocument();
    expect(await screen.findByText(text)).toBeInTheDocument();
  });
});

describe("a new desktop that breaks", () => {
  const broken: DesktopViews = { workbench: () => { throw new Error("broken view"); } };
  beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

  it("forgets the choice at once and goes back in this window without storage", async () => {
    const { user, shell, api } = await boot({ views: broken });
    expect(await screen.findByText("The new desktop could not open")).toBeInTheDocument();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new DOMException("denied", "SecurityError"); });
    const loads = api.callsTo("GET", /^\/api\/state$/).length;
    await user.click(await back());
    expect(await screen.findByRole("textbox", { name: "Message" })).toBeInTheDocument();
    expect(shell()).toBe("desktop");
    expect(document.documentElement.dataset.startShell).toBeUndefined();
    expect(api.callsTo("GET", /^\/api\/state$/)).toHaveLength(loads);
  });

  it("tries again by storing the choice anew", async () => {
    const { user } = await boot({ views: broken });
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    expect(sessionStorage.getItem(KEY)).toBe("new");
  });
});

it("connects a slot for every area with a finished screen", async () => {
  vi.doUnmock("./next/views.tsx");
  const [{ desktopViews }, settings, profile, chat, workbench] = await Promise.all([
    import("./next/views.tsx"), import("./next/settings/screens.ts"), import("./next/profile/screens.ts"), import("./next/chat/screens.ts"), import("./next/workbench/screens.ts"),
  ]);
  expect(desktopViews.settings !== undefined).toBe(settings.screens.length > 0);
  expect(desktopViews.workbench !== undefined).toBe([chat, profile, workbench].some(({ screens }) => screens.length > 0));
});
