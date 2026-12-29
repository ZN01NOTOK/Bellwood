import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { ProjectTerminalTrigger } from "./components/ProjectTerminalPane.tsx";
import { WorkPanelDetailHeader } from "./components/WorkPanel.tsx";
import { SideChatHeaderButton } from "./components/SideChatTriggers.tsx";
import { WorkerDetailHeader } from "./components/WorkerDetail.tsx";
import { HEADER_ICON } from "./limits.ts";
import { FakeApi, installFakeWebSocket, makeConvSnapshot, makeFolder, makePm, makeProject, makeSnapshot } from "./test-utils.ts";

beforeAll(async () => { await import("./next/index.tsx"); });

afterEach(() => {
  Reflect.deleteProperty(document.documentElement, "clientWidth");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function boot(coarse: boolean, opts: { withProject?: boolean; archived?: boolean } = {}) {
  const { withProject = true, archived = false } = opts;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: coarse && query.includes("coarse"), addEventListener() {}, removeEventListener() {} }));
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: coarse ? 390 : 1280 });
  history.replaceState(null, "", "/#/c/1");
  const project = withProject ? { projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 })], folders: [makeFolder({ projectId: 1 })] } : {};
  new FakeApi(makeSnapshot({ ...project, pms: [makePm({ id: 1, name: "Fern", archivedAt: archived ? 1 : null })], conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "Fern" } })] })).install();
  installFakeWebSocket();
  return render(<App />);
}

describe("conversation header slots", () => {
  it.each([
    [{}, ["Side chat", "Terminal", "Files", "Show side panel"]],
    [{ withProject: false }, ["Side chat", "Terminal", "Show side panel"]],
    [{ withProject: false, archived: true }, ["Show side panel"]],
  ] as const)("orders the available desktop actions for %j", async (opts, names) => {
    boot(false, opts);
    const work = await screen.findByRole("button", { name: "Show side panel" });
    const header = work.closest("header")!;
    expect(within(header).getAllByRole("button").filter(button => button.hasAttribute("aria-label"))
      .map(button => button.getAttribute("aria-label"))).toEqual(names);
    await userEvent.click(work);
    expect(screen.getByRole("button", { name: "Hide side panel" })).toBeVisible();
    expect(screen.getByRole("region", { name: "Work" })).toBeVisible();
  });

  it("gives only clipped project names a desktop title", async () => {
    boot(false);
    const title = within(await screen.findByRole("heading", { name: "Fern" })).getByText("Fern");
    let width = 40;
    Object.defineProperties(title, { clientWidth: { get: () => width }, scrollWidth: { get: () => 80 } });
    fireEvent.pointerEnter(title);
    expect(title).toHaveAttribute("title", "Fern");
    width = 80;
    fireEvent.pointerEnter(title);
    expect(title).not.toHaveAttribute("title");
  });

  it("keeps the mobile profile free of desktop tooltips even when clipped", async () => {
    boot(true);
    const profile = await screen.findByRole("button", { name: "View Fern's profile" });
    const title = within(profile).getByRole("heading", { name: "Fern" });
    Object.defineProperties(title, { clientWidth: { value: 40 }, scrollWidth: { value: 80 } });
    act(() => profile.focus());
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("keeps the mobile header actions in order with the toggle last", async () => {
    boot(true);
    const toggle = await screen.findByRole("button", { name: "Show work panel" });
    const header = toggle.closest("header");
    expect(header).not.toHaveClass("chat-head");
    expect(header?.querySelector(".chat-head-tools")).toBeNull();
    const buttons = [...(header?.querySelectorAll("button") ?? [])];
    expect(buttons.at(-1)).toBe(toggle);
  });
});

describe("header line icons", () => {
  const icon = (button: HTMLElement) => button.querySelector("svg");

  it("draws the side chat and terminal triggers at one small level with a small running dot", () => {
    const state = { visible: true, label: "Open terminal", expanded: false, disabled: false, runningDot: true } as const;
    render(<><SideChatHeaderButton disabled={false} onStartSideChat={() => {}} /><ProjectTerminalTrigger state={state} onToggle={() => {}} /></>);
    for (const name of ["Side chat", "Open terminal"]) {
      const button = screen.getByRole("button", { name });
      expect(icon(button)).toHaveClass(HEADER_ICON.className);
      expect(icon(button)).toHaveAttribute("stroke-width", String(HEADER_ICON.strokeWidth));
    }
    expect(screen.getByTestId("terminal-running-dot")).toHaveClass("size-1.5");
  });

  it("lists open side chats above New side chat so a closed reader can be found again", async () => {
    const user = userEvent.setup();
    const opened: number[] = [];
    let started = 0;
    render(
      <SideChatHeaderButton
        disabled={false}
        onStartSideChat={() => { started += 1; }}
        openChats={[{ conversationId: 41, title: "Why is the build slow?", ended: false, tone: "neutral", activity: "idle" }]}
        onOpenChat={(id) => opened.push(id)}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Side chats, 1 open" }));
    const menu = await screen.findByRole("dialog", { name: "Side chats" });
    await user.click(within(within(menu).getByRole("list", { name: "Open side chats" })).getByRole("button", { name: /Why is the build slow\?/ }));
    expect(opened).toEqual([41]);
    await user.click(screen.getByRole("button", { name: "Side chats, 1 open" }));
    await user.click(await screen.findByRole("button", { name: "New side chat" }));
    expect(started).toBe(1);
  });

  it("gives the three header tools one color, height, and hover recipe", async () => {
    boot(false);
    const tools = await Promise.all(["Side chat", "Terminal", "Files"].map(name => screen.findByRole("button", { name })));
    for (const button of tools) {
      expect(button.className).toBe(tools[0]!.className);
      expect(icon(button)).toBeInTheDocument();
    }
  });

  it("draws the work panel Close and Worker detail menu at the same level", () => {
    render(
      <>
        <WorkPanelDetailHeader title="Files" backLabel="Back" onClose={() => {}} />
        <WorkerDetailHeader
          title="Layout"
          status="running"
          backLabel="Back"
          facts={{ model: null, duration: null, branch: null }}
          onBack={() => {}}
          onStop={null}
          onEnd={null}
        />
      </>,
    );
    for (const name of ["Close work panel", "More worker actions"]) {
      const button = screen.getByRole("button", { name });
      expect(icon(button)).toHaveClass(HEADER_ICON.className);
      expect(icon(button)).toHaveAttribute("stroke-width", String(HEADER_ICON.strokeWidth));
    }
  });
});
