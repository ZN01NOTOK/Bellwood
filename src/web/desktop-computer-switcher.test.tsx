import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceInfo, Message, StateSnapshot } from "../shared/index.ts";
import { App } from "./App.tsx";
import { LOCAL_DEVICE, OFFLINE_AFTER_MS } from "./devices.ts";
import { projectListHeaderModeOf, type ProjectListComputerSwitcher } from "./project-list.ts";
import {
  FakeApi,
  FakeWebSocket,
  installFakeWebSocket,
  makeConvSnapshot,
  makeMessage,
  makePm,
  makeProject,
  makeSession,
  makeSnapshot,
  makeUserMessage,
} from "./test-utils.ts";
import { MOBILE_SHELL_QUERY } from "./useMediaQuery.ts";

const MAC_ID = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d";
const TOKYO_ID = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";

const DEFAULT_MAC: DeviceInfo = {
  id: MAC_ID,
  name: "Mac",
  platform: "darwin",
  self: true,
  online: true,
  link: "local",
  fingerprint: null,
};

const DEFAULT_TOKYO: DeviceInfo = {
  id: TOKYO_ID,
  name: "东京",
  platform: "linux",
  self: false,
  online: true,
  link: "relay",
  fingerprint: null,
};

function makeDeviceSnapshot(pmName: string, messages: Message[] = [makeUserMessage({ id: 1, conversationId: 1, text: `${pmName} hello`, createdAt: 30_000 })]): StateSnapshot {
  return makeSnapshot({
    pms: [makePm({ id: 1, name: pmName })],
    conversations: [makeConvSnapshot(messages, { conversation: { id: 1, pmId: 1, title: pmName } })],
    sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 })],
  });
}

function makeLargeSnapshot(count: number, prefix: string): StateSnapshot {
  const pms = Array.from({ length: count }, (_, idx) => {
    const id = idx + 1;
    const pinnedAt = id <= 3 ? id * 100 : null;
    const archivedAt = id > count - 3 ? 1_000 : null;
    return makePm({ id, name: `${prefix} PM ${id}`, pinnedAt, archivedAt });
  });
  const projects = pms.map((pm) =>
    makeProject({
      id: pm.id,
      pmId: pm.id,
      conversationId: pm.id,
      name: `project-${pm.id}`,
      status: pm.archivedAt === null ? "active" : "archived",
    }),
  );
  const conversations = pms.map((pm) =>
    makeConvSnapshot(
      [makeUserMessage({ id: pm.id * 10, conversationId: pm.id, text: `Hello ${pm.name}`, createdAt: pm.id * 1_000 })],
      { conversation: { id: pm.id, pmId: pm.id, projectId: pm.id, title: pm.name } },
    ),
  );
  const sessions = pms.map((pm) => makeSession({ sessionId: pm.id, conversationId: pm.id, pmId: pm.id }));
  return makeSnapshot({ pms, projects, conversations, sessions });
}

class MultiDeviceFleet {
  readonly local: FakeApi;
  readonly remote: FakeApi;
  devices: DeviceInfo[] | null;
  remoteOffline = false;

  constructor(local: StateSnapshot, remote: StateSnapshot, devices: DeviceInfo[] | null = [DEFAULT_MAC, DEFAULT_TOKYO]) {
    this.local = new FakeApi(local);
    this.remote = new FakeApi(remote);
    this.devices = devices;
  }

  install(): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:1");
        if (url.pathname === "/api/devices" && (init?.method ?? "GET") === "GET") {
          return this.devices === null ? Response.json({ error: "not found" }, { status: 404 }) : Response.json({ devices: this.devices });
        }
        const proxied = /^\/d\/([^/]+)(\/.*)$/.exec(url.pathname);
        if (proxied) {
          if (proxied[1] !== TOKYO_ID) return Response.json({ error: "not found", code: "not_found" }, { status: 404 });
          if (this.remoteOffline) return Response.json({ error: "offline", code: "device_offline" }, { status: 502 });
          return this.remote.fetch(`${proxied[2]}${url.search}`, init);
        }
        return this.local.fetch(input, init);
      }),
    );
  }
}

function stubViewport(initial: { width: number; height: number; coarse: boolean }) {
  const state = { ...initial };
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      if (query === MOBILE_SHELL_QUERY) return state.coarse && Math.min(state.width, state.height) < 600;
      const max = /^\(max-width: (\d+)px\)$/.exec(query);
      if (max !== null) return state.width <= Number(max[1]);
      return false;
    },
    media: query,
    onchange: null,
    addListener: (cb: () => void) => listeners.add(cb),
    removeListener: (cb: () => void) => listeners.delete(cb),
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
    dispatchEvent: () => true,
  }));
  const setViewport = (next: { width: number; height: number; coarse: boolean }) => {
    state.width = next.width;
    state.height = next.height;
    state.coarse = next.coarse;
    act(() => listeners.forEach((cb) => cb()));
  };
  return { setViewport };
}

const socketsFor = (target: "local" | "remote") =>
  FakeWebSocket.instances.filter((ws) => (target === "remote" ? ws.url.includes(`/d/${TOKYO_ID}/api/ws`) : !ws.url.includes("/d/")));

async function bootApp(fleet: MultiDeviceFleet, viewport = { width: 1280, height: 800, coarse: false }) {
  const media = stubViewport(viewport);
  fleet.install();
  installFakeWebSocket();
  const rendered = render(<App />);
  await waitFor(() => expect(socketsFor("local").length).toBeGreaterThanOrEqual(1));
  act(() => socketsFor("local").at(-1)!.open());
  if (!fleet.remoteOffline && fleet.devices && fleet.devices.length > 1) {
    await waitFor(() => expect(socketsFor("remote").length).toBeGreaterThanOrEqual(1));
    act(() => socketsFor("remote").at(-1)!.open());
  }
  return { rendered, media };
}

const workspaceRail = () => screen.getByRole("navigation", { name: "Workspace" });
const railComputerButton = (name: string) => within(workspaceRail()).getByRole("button", { name: new RegExp(`^${name}(?:,|$)`) });
const listSection = (computerName: string) => screen.getByRole("region", { name: computerName });

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  window.history.replaceState(null, "", "/");
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.webkit;
});

describe("desktop computer switcher removal acceptance (new and changed behavior)", () => {
  it("returns switcher only for touch-phone page layout with two or more computers in projectListHeaderModeOf", () => {
    const sampleSwitcher: ProjectListComputerSwitcher = {
      computers: [
        { key: LOCAL_DEVICE, name: "Mac", platform: "darwin", status: "online", badge: 0 },
        { key: TOKYO_ID, name: "东京", platform: "linux", status: "online", badge: 0 },
      ],
      onSelectComputer: vi.fn(),
      onManageComputers: vi.fn(),
    };
    expect(projectListHeaderModeOf("column", 0)).toBe("heading");
    expect(projectListHeaderModeOf("column", 1)).toBe("heading");
    expect(projectListHeaderModeOf("column", sampleSwitcher.computers.length)).toBe("heading");
    expect(projectListHeaderModeOf("column", 5)).toBe("heading");
    expect(projectListHeaderModeOf("column", -1)).toBe("heading");

    expect(projectListHeaderModeOf("page", 0)).toBe("heading");
    expect(projectListHeaderModeOf("page", 1)).toBe("heading");
    expect(projectListHeaderModeOf("page", -2)).toBe("heading");
    expect(projectListHeaderModeOf("page", sampleSwitcher.computers.length)).toBe("switcher");
    expect(projectListHeaderModeOf("page", 4)).toBe("switcher");
  });

  it("renders a static heading with no computer switcher button or popover on desktop with multiple linked computers", async () => {
    const user = userEvent.setup();
    const fleet = new MultiDeviceFleet(makeDeviceSnapshot("小林"), makeDeviceSnapshot("阿青"));
    await bootApp(fleet);

    await within(workspaceRail()).findByRole("button", { name: /^东京/ });
    await user.click(railComputerButton("Mac"));

    const section = listSection("Mac");
    const header = section.querySelector("header")!;
    const heading = within(header).getByRole("heading", { level: 1, name: "Mac" });
    expect(heading).toHaveClass("min-w-0", "truncate");
    expect(within(header).queryByRole("button", { name: /Switch computer/ })).toBeNull();
    expect(within(header).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["New project manager"]);

    await user.click(heading);
    expect(screen.queryByRole("dialog", { name: "Computers" })).toBeNull();
  });

  it("truncates a long desktop computer name inside a plain heading beside the shrink-0 New PM button without switcher chrome", async () => {
    const user = userEvent.setup();
    const longName = "Yuxin Zhang's MacBook Pro";
    const fleet = new MultiDeviceFleet(
      makeDeviceSnapshot("小林"),
      makeDeviceSnapshot("阿青"),
      [
        { ...DEFAULT_MAC, name: longName },
        { ...DEFAULT_TOKYO, name: "Tokyo Mini" },
      ],
    );
    await bootApp(fleet);

    await within(workspaceRail()).findByRole("button", { name: /^Tokyo Mini/ });
    await user.click(railComputerButton(longName));

    const header = listSection(longName).querySelector("header")!;
    const heading = within(header).getByRole("heading", { level: 1, name: longName });
    expect(heading).toHaveAttribute("title", longName);
    expect(heading).toHaveClass("min-w-0", "truncate");
    expect(heading.parentElement).toHaveClass("flex", "min-w-0", "flex-1", "items-center");
    expect(heading.parentElement).not.toHaveClass("-ml-1.5");
    expect(within(header).queryByRole("button", { name: /Switch computer/ })).toBeNull();
    expect(within(header).getByRole("button", { name: "New project manager" })).toHaveClass("shrink-0");
    expect(header).toHaveAttribute("data-window-drag");
  });

  it("closes an open touch-phone computer drawer when switching to desktop and keeps it closed on returning to touch phone", async () => {
    const user = userEvent.setup();
    const ask = makeMessage({ id: 5, conversationId: 1, text: "Need approval", meta: { needsUser: true }, dedupeKey: "ask:1:5" });
    const fleet = new MultiDeviceFleet(
      makeDeviceSnapshot("本机经理", [ask]),
      makeDeviceSnapshot("东京经理"),
      [
        { ...DEFAULT_MAC, name: "Studio Mac" },
        { ...DEFAULT_TOKYO, name: "Tokyo Mini" },
      ],
    );
    const { media } = await bootApp(fleet, { width: 390, height: 844, coarse: true });

    const mobileTrigger = await screen.findByRole("button", { name: "Switch computer (Studio Mac)" });
    await user.click(mobileTrigger);
    expect(await screen.findByRole("dialog", { name: "Computers" })).toBeInTheDocument();

    media.setViewport({ width: 1280, height: 800, coarse: false });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Computers" })).toBeNull());
    await user.click(railComputerButton("Studio Mac"));

    const desktopHeader = listSection("Studio Mac").querySelector("header")!;
    expect(within(desktopHeader).getByRole("heading", { level: 1, name: "Studio Mac" })).toBeInTheDocument();
    expect(within(desktopHeader).queryByRole("button", { name: /Switch computer/ })).toBeNull();
    expect(railComputerButton("Tokyo Mini")).toBeInTheDocument();

    media.setViewport({ width: 390, height: 844, coarse: true });
    window.history.replaceState(null, "", "/");
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(await screen.findByRole("button", { name: "Switch computer (Studio Mac)" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Computers" })).toBeNull();
  });

  it("restores a remote computer route after reload with a static desktop heading and highlighted AppRail tile", async () => {
    window.history.replaceState(null, "", `/#/d/${TOKYO_ID}/c/1`);
    const fleet = new MultiDeviceFleet(makeDeviceSnapshot("小林"), makeDeviceSnapshot("阿青"));
    await bootApp(fleet);

    await waitFor(() => expect(screen.getByRole("main").querySelector("h1")?.textContent).toBe("阿青"));
    expect(railComputerButton("东京")).toHaveAttribute("aria-current", "true");
    const header = listSection("东京").querySelector("header")!;
    expect(within(header).getByRole("heading", { level: 1, name: "东京" })).toBeInTheDocument();
    expect(within(header).queryByRole("button", { name: /Switch computer/ })).toBeNull();
  });

  it("keeps desktop ProjectList header static when a second computer links live after resync", async () => {
    const user = userEvent.setup();
    const fleet = new MultiDeviceFleet(makeDeviceSnapshot("小林"), makeDeviceSnapshot("阿青"), [DEFAULT_MAC]);
    await bootApp(fleet);

    await user.click(railComputerButton("Mac"));
    const header = listSection("Mac").querySelector("header")!;
    expect(within(header).getByRole("heading", { level: 1, name: "Mac" })).toBeInTheDocument();

    fleet.devices = [DEFAULT_MAC, DEFAULT_TOKYO];
    act(() => socketsFor("local").at(-1)!.push({ type: "resync" }));

    expect(await within(workspaceRail()).findByRole("button", { name: /^东京/ })).toBeInTheDocument();
    expect(within(header).getByRole("heading", { level: 1, name: "Mac" })).toBeInTheDocument();
    expect(within(header).queryByRole("button", { name: /Switch computer/ })).toBeNull();
  });

  it("deletes dead desktop popover code, duplicate allDevices state, and desktop switcher ui-polish screens", () => {
    const switcherSrc = readFileSync("src/web/components/ComputerSwitcher.tsx", "utf8");
    expect(switcherSrc).not.toMatch(/\bPopover(?:Content|Trigger)?\b/);
    expect(switcherSrc).not.toContain('"popover"');
    expect(switcherSrc).toContain("DrawerContent");

    const projectListSrc = readFileSync("src/web/components/ProjectList.tsx", "utf8");
    expect(projectListSrc).toContain("projectListHeaderModeOf");
    expect(projectListSrc).toMatch(/switcher\?:\s*never/);
    expect(projectListSrc).not.toMatch(/\bvariant=\{/);

    const shellModelSrc = readFileSync("src/web/shell-model.ts", "utf8");
    expect(shellModelSrc).not.toMatch(/\ballDevices\b/);

    const screensSrc = readFileSync("test/ui-polish/screens.ts", "utf8");
    expect(screensSrc).not.toContain('"sidebar.switcher-hover"');
    expect(screensSrc).toMatch(/s\("sidebar\.switcher",[^\n]*,\s*M,\s*/);
  });
});

describe("desktop computer switcher removal regression (unchanged rules)", () => {
  it("keeps the local theme when switching between remote and local computers", async () => {
    const user = userEvent.setup();
    await bootApp(new MultiDeviceFleet(makeDeviceSnapshot("小林"), makeDeviceSnapshot("阿青")));
    await user.click(railComputerButton("东京"));
    await screen.findByRole("region", { name: "东京" });
    await user.click(railComputerButton("Settings"));
    await user.click(await screen.findByRole("radio", { name: "Bay Blue" }));
    await user.keyboard("{Escape}");
    await user.click(railComputerButton("Mac"));
    await screen.findByRole("region", { name: "Mac" });
    expect(document.documentElement.dataset.uiTheme).toBe("bay");
    await user.click(railComputerButton("Settings"));
    expect(await screen.findByRole("radio", { name: "Bay Blue" })).toBeChecked();
    await user.click(screen.getByRole("radio", { name: "Original" }));
  });

  it("switches computers via left AppRail across two consecutive turns, handles offline peers, and opens Settings Computers from Account", async () => {
    const user = userEvent.setup();
    const fleet = new MultiDeviceFleet(makeDeviceSnapshot("小林"), makeDeviceSnapshot("阿青"));
    await bootApp(fleet);

    await within(workspaceRail()).findByRole("button", { name: /^东京/ });
    await user.click(railComputerButton("Mac"));
    const composer = await screen.findByRole("textbox", { name: "Message" });
    await user.type(composer, "First turn on Mac{Enter}");
    await waitFor(() => expect(fleet.local.callsTo("POST", /^\/api\/conversations\/1\/messages$/)).toHaveLength(1));
    await user.type(composer, "Second turn on Mac{Enter}");
    await waitFor(() => expect(fleet.local.callsTo("POST", /^\/api\/conversations\/1\/messages$/)).toHaveLength(2));

    await user.click(railComputerButton("东京"));
    await waitFor(() => expect(window.location.hash).toBe(`#/d/${TOKYO_ID}/c/1`));
    expect(screen.getByRole("main").querySelector("h1")?.textContent).toBe("阿青");
    expect(railComputerButton("东京")).toHaveAttribute("aria-current", "true");

    await user.click(railComputerButton("Mac"));
    await waitFor(() => expect(window.location.hash).toBe("#/c/1"));
    expect(screen.getByRole("main").querySelector("h1")?.textContent).toBe("小林");

    await user.click(within(workspaceRail()).getByRole("button", { name: "Account" }));
    const settingsDialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(within(settingsDialog).getByRole("tab", { name: "Computers" })).toHaveAttribute("aria-selected", "true");
  });

  it("keeps touch-phone ComputerSwitcher bottom drawer working for switching, offline viewing, back navigation, and Manage computers…", async () => {
    const user = userEvent.setup();
    const ask = makeMessage({ id: 5, conversationId: 1, text: "Approve deploy", meta: { needsUser: true }, dedupeKey: "ask:1:5" });
    const fleet = new MultiDeviceFleet(
      makeDeviceSnapshot("本机经理", [ask]),
      makeDeviceSnapshot("东京经理"),
      [
        { ...DEFAULT_MAC, name: "Studio Mac" },
        { ...DEFAULT_TOKYO, name: "Tokyo Mini" },
      ],
    );
    await bootApp(fleet, { width: 390, height: 844, coarse: true });

    const switcherBtn = await screen.findByRole("button", { name: "Switch computer (Studio Mac)" });
    await user.click(switcherBtn);
    const drawer = await screen.findByRole("dialog", { name: "Computers" });
    expect(document.querySelector("[data-slot='drawer-content']")).not.toBeNull();
    expect(document.querySelector("[data-slot='popover-content']")).toBeNull();

    const macRow = within(drawer).getByRole("button", { name: /Studio Mac.*Online.*1/ });
    expect(macRow).toHaveAttribute("aria-current", "true");
    const onlineWord = within(macRow).getByText("Online");
    expect(onlineWord).toHaveClass("info-val");

    await user.click(within(drawer).getByRole("button", { name: /Tokyo Mini.*Online/ }));
    expect(await screen.findByRole("button", { name: "Switch computer (Tokyo Mini)" })).toBeInTheDocument();

    const remotePm = await within(screen.getByRole("region", { name: "Project managers" })).findByRole("button", { name: /^东京经理/ });
    await user.click(remotePm);
    await waitFor(() => expect(window.location.hash).toBe(`#/d/${TOKYO_ID}/c/1`));

    await user.click(await screen.findByRole("button", { name: "Back" }));
    await waitFor(() => expect(window.location.hash).toBe(""));
    expect(screen.getByRole("button", { name: "Switch computer (Tokyo Mini)" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Switch computer (Tokyo Mini)" }));
    const reopenedDrawer = await screen.findByRole("dialog", { name: "Computers" });
    await user.click(within(reopenedDrawer).getByRole("button", { name: "Manage computers…" }));
    expect(await screen.findByRole("heading", { name: "Computers" })).toBeInTheDocument();
  });

  it("renders a static heading on touch phone when only a single computer is linked", async () => {
    const fleet = new MultiDeviceFleet(makeDeviceSnapshot("本机经理"), makeDeviceSnapshot("东京经理"), [DEFAULT_MAC]);
    await bootApp(fleet, { width: 390, height: 844, coarse: true });

    expect(await screen.findByRole("heading", { level: 1, name: "Mac" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Switch computer/ })).toBeNull();
  });

  it("keeps desktop single-computer header dragging intact via data-window-drag", async () => {
    const user = userEvent.setup();
    const postWindowDrag = vi.fn();
    window.webkit = { messageHandlers: { windowDrag: { postMessage: postWindowDrag } } };
    const fleet = new MultiDeviceFleet(makeDeviceSnapshot("小林"), makeDeviceSnapshot("阿青"), [DEFAULT_MAC]);
    await bootApp(fleet);

    await user.click(railComputerButton("Mac"));
    const heading = within(listSection("Mac")).getByRole("heading", { level: 1, name: "Mac" });
    act(() => {
      heading.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1 }));
    });
    expect(postWindowDrag).toHaveBeenCalledTimes(1);
    expect(postWindowDrag).toHaveBeenLastCalledWith({ doubleClick: false });
  });

  it("handles large PM lists, 404 /api/devices, unknown device platforms, and offline transitions cleanly", async () => {
    const user = userEvent.setup();
    const fleet = new MultiDeviceFleet(
      makeLargeSnapshot(25, "Local"),
      makeLargeSnapshot(12, "Remote"),
      [
        { ...DEFAULT_MAC, platform: "freebsd" },
        { ...DEFAULT_TOKYO, platform: "unknown-os" },
      ],
    );
    await bootApp(fleet);

    await within(workspaceRail()).findByRole("button", { name: /^东京/ });
    await user.click(railComputerButton("Mac"));
    expect(within(screen.getByRole("region", { name: "Pinned" })).getAllByRole("button", { name: /^Local PM/ })).toHaveLength(3);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fleet.remoteOffline = true;
    act(() => socketsFor("remote").at(-1)!.drop());
    act(() => void vi.advanceTimersByTime(OFFLINE_AFTER_MS + 1_000));
    expect(railComputerButton("东京")).toHaveAccessibleName(/offline/i);
    vi.useRealTimers();

    await user.click(railComputerButton("东京"));
    await waitFor(() => expect(window.location.hash).toBe(`#/d/${TOKYO_ID}/c/9`));
    expect(screen.getByRole("region", { name: "东京" })).toBeInTheDocument();
  });

  it("falls back safely on an older daemon where GET /api/devices returns 404", async () => {
    const user = userEvent.setup();
    const fleet = new MultiDeviceFleet(makeDeviceSnapshot("小林"), makeDeviceSnapshot("阿青"), null);
    await bootApp(fleet);

    await user.click(railComputerButton("This computer"));
    expect(await screen.findByRole("heading", { level: 1, name: "This computer" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Switch computer/ })).toBeNull();
  });
});
