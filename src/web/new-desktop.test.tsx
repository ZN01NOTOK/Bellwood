import { readFileSync } from "node:fs";
import { act, cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceInfo, StateSnapshot } from "../shared/index.ts";
import type { ChatHostValue } from "./chat-host.tsx";
import type { ShellContent } from "./components/WorkPanelShell.tsx";
import type { DesktopViews } from "./next/views.tsx";
import type { FakeApi } from "./test-utils.ts";
import { DESKTOP_RETRY_AFTER_MS } from "./limits.ts";
import { SIGNED_OUT_TEST_ID } from "./shell-gate.ts";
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.startShell;
});

const DEFAULT_VIEWS: DesktopViews = {
  workbench: ({ content }) => <button onClick={content.openSettings}>Settings</button>,
  settings: ({ open, onClose }) => open && <div role="dialog" aria-label="Settings"><button onClick={onClose}>Close</button></div>,
};

interface Boot {
  hash?: string;
  /** What this window stored before it loaded. */
  stored?: string | null;
  size?: [number, number];
  views?: Partial<DesktopViews>;
  remote?: boolean;
  setup?: (api: FakeApi) => void;
  snapshot?: Partial<StateSnapshot>;
}

async function boot({ hash = "#/c/1", stored = null, size: [width, height] = [1280, 800], views = {}, remote = false, setup, snapshot }: Boot = {}) {
  if (stored) sessionStorage.setItem(KEY, stored);
  history.replaceState(null, "", `/${hash}`);
  const size = { width, height };
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() { return query === MOBILE_SHELL_QUERY && (size.width <= 599 || size.height <= 599); },
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
  }));
  vi.doMock("./next/views.tsx", () => ({ desktopViews: { ...DEFAULT_VIEWS, ...views } }));
  const [{ App }, { startShell }, utils] = await Promise.all([import("./App.tsx"), import("./desktop-start.ts"), import("./test-utils.ts")]);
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
  startShell();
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


describe("the way in", () => {
  it.each([null, "legacy", "new", "unknown"])("opens the same desktop with %s stored", async (stored) => {
    const { user, writes } = await boot({ stored });
    await user.click(await screen.findByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(document.documentElement.dataset.startShell).toBe("desktop");
    expect(sessionStorage.getItem(KEY)).toBe(stored);
    expect(writes()).toEqual([]);
  });

  it("never shows on a phone, and a phone keeps its shell when it widens", async () => {
    const { resize, shell } = await boot({ size: [390, 844] });
    expect(await screen.findByRole("textbox", { name: "Message" })).toBeInTheDocument();
    expect(shell()).toBe("mobile");
    resize(1280, 844);
    expect(shell()).toBe("mobile");
  });
});

describe("the new desktop", () => {
  it("keeps the main window, its draft and the chat values under Settings", async () => {
    const hosts: ChatHostValue[] = [];
    let content!: ShellContent;
    const { useChatHost } = await import("./chat-host.tsx");
    const Chat = () => {
      hosts.push(useChatHost());
      return <textarea aria-label="Draft" />;
    };
    const { user } = await boot({ views: {
      workbench: (props) => { content = props.content; return <><Chat /><button onClick={content.openSettings}>Settings</button></>; },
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
  ] as const)("has no way back when the first load answers %s", async (status, body, text) => {
    await boot({ setup: (api) => { api.state = () => ({ status, body }); } });
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: BACK })).toBeNull();
  });

  describe.each([null, "legacy", "new"])("with %s stored", (stored) => {
    it.each([
      ["signed out", 401, () => screen.findByText("Not signed in"), 1],
      ["failed", 500, () => screen.findByRole("button", { name: /^(Try again|Retry)$/ }), 0],
      ["loading", null, () => screen.findByRole("img", { name: "Loading" }), 0],
    ] as const)("marks the page for the Mac app only when signed out: %s", async (_, status, shown, marks) => {
      await boot({ stored, setup: (api) => { api.state = () => status === null ? new Promise(() => {}) : { status, body: { error: "x" } }; } });
      expect(await shown()).toBeInTheDocument();
      expect(screen.queryAllByTestId(SIGNED_OUT_TEST_ID)).toHaveLength(marks);
    });
  });

  it("carries the mark that the Mac app looks for", () => {
    const looked = [...readFileSync("apps/macos/MainWindowController.swift", "utf8").matchAll(/data-testid=\\?"([^"\\]+)/g)].map(([, id]) => id);
    expect(looked).toEqual([SIGNED_OUT_TEST_ID, SIGNED_OUT_TEST_ID]);
  });

  it("retries the failed state request in the same desktop", async () => {
    const { user } = await boot({ setup: (api) => {
      const state = api.state;
      api.state = () => { api.state = state; return { status: 500, body: { error: "boom" } }; };
    } });
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Settings" })).toBeInTheDocument();
  });

  it("offers a retry from a load only once it takes long", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await boot({ setup: (api) => { api.state = () => new Promise(() => {}); } });
      act(() => { vi.advanceTimersByTime(DESKTOP_RETRY_AFTER_MS - 1); });
      expect(screen.getByRole("img", { name: "Loading" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a new desktop that breaks", () => {
  beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

  it("retries a failed render in place without storage or a second state load", async () => {
    let broken = true;
    const { user, api } = await boot({ views: { workbench: () => {
      if (broken) throw new Error("broken view");
      return <p>Ready again</p>;
    } } });
    expect(await screen.findByText("The desktop could not open")).toBeInTheDocument();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("denied", "SecurityError"); });
    const loads = api.callsTo("GET", /^\/api\/state$/).length;
    const retry = () => user.click(screen.getByRole("button", { name: "Try again" }));
    await retry();
    expect(screen.queryByRole("button", { name: BACK })).toBeNull();
    broken = false;
    await retry();
    expect(await screen.findByText("Ready again")).toBeInTheDocument();
    expect(document.documentElement.dataset.startShell).toBe("desktop");
    expect(api.callsTo("GET", /^\/api\/state$/)).toHaveLength(loads);
  });
});
