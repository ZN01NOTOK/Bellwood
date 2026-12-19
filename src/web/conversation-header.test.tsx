import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { ProjectTerminalTrigger } from "./components/ProjectTerminalPane.tsx";
import { WorkPanelDetailHeader } from "./components/WorkPanel.tsx";
import { SideChatHeaderButton } from "./components/SideChatTriggers.tsx";
import { WorkerDetailHeader } from "./components/WorkerDetail.tsx";
import { HEADER_ICON, HEADER_TOOL_CLASS, SHELL_CHAT_MIN_REM } from "./limits.ts";
import { FakeApi, installFakeWebSocket, makeConvSnapshot, makeFolder, makePm, makeProject, makeSnapshot } from "./test-utils.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function boot(coarse: boolean, opts: { withProject?: boolean; archived?: boolean } = {}) {
  const { withProject = true, archived = false } = opts;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: coarse && query.includes("coarse"), addEventListener() {}, removeEventListener() {} }));
  history.replaceState(null, "", "/#/c/1");
  const project = withProject ? { projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 })], folders: [makeFolder({ projectId: 1 })] } : {};
  new FakeApi(makeSnapshot({ ...project, pms: [makePm({ id: 1, name: "Fern", archivedAt: archived ? 1 : null })], conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "Fern" } })] })).install();
  installFakeWebSocket();
  return render(<App />);
}

describe("conversation header slots", () => {
  it("keeps the work panel toggle in its own slot beside the tools on desktop", async () => {
    boot(false);
    const toggle = await screen.findByRole("button", { name: "Show work panel" });
    const header = toggle.closest("header");
    expect(header).toHaveClass("chat-head");
    expect(toggle.closest(".chat-head-toggle")).not.toBeNull();
    expect(toggle.closest(".chat-head-tools")).toBeNull();
    const tools = header?.querySelector(".chat-head-tools");
    expect(tools).not.toBeNull();
    for (const name of ["Side chat", "Browse project files"]) expect(within(tools as HTMLElement).getByRole("button", { name })).toBeInTheDocument();
  });

  it.each([false, true])("reveals an overflowing project name only on desktop keyboard focus (mobile: %s)", async (mobile) => {
    boot(mobile);
    const profile = await screen.findByRole("button", { name: "View Fern's profile" });
    const title = within(profile).getByRole("heading", { name: "Fern" });
    let width = 80;
    Object.defineProperties(title, { clientWidth: { get: () => width }, scrollWidth: { get: () => 80 } });
    act(() => profile.focus());
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => profile.blur());
    width = 40;
    act(() => profile.focus());
    if (mobile) {
      expect(screen.queryByRole("tooltip")).toBeNull();
      return;
    }
    expect(screen.getByRole("tooltip")).toHaveTextContent("Fern");
    expect(profile).toHaveAccessibleDescription("Fern");
    fireEvent.keyDown(profile, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(profile).toHaveFocus();
  });

  it("leaves the tools slot empty when an archived conversation has no tools, so the compact grid adds no second row", async () => {
    boot(false, { withProject: false, archived: true });
    const toggle = await screen.findByRole("button", { name: "Show work panel" });
    expect(toggle.closest("header")?.querySelector(".chat-head-tools")).toBeEmptyDOMElement();
  });

  it("shows Side chat and Open terminal and hides Browse project files for an unarchived PM with no project", async () => {
    boot(false, { withProject: false });
    const toggle = await screen.findByRole("button", { name: "Show work panel" });
    const tools = toggle.closest("header")?.querySelector(".chat-head-tools") as HTMLElement;
    expect(within(tools).getByRole("button", { name: "Side chat" })).toBeInTheDocument();
    expect(within(tools).getByRole("button", { name: "Open terminal" })).toBeInTheDocument();
    expect(within(tools).queryByRole("button", { name: "Browse project files" })).toBeNull();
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
    const state = { visible: true, label: "Open terminal", expanded: false, disabled: false, runningDot: false } as const;
    const { unmount } = render(<ProjectTerminalTrigger state={state} onToggle={() => {}} />);
    const terminal = screen.getByRole("button", { name: "Open terminal" });
    unmount();
    const side = await screen.findByRole("button", { name: "Side chat" });
    const files = await screen.findByRole("button", { name: "Browse project files" });
    for (const button of [side, terminal, files]) for (const name of HEADER_TOOL_CLASS.split(" ")) expect(button).toHaveClass(name);
    for (const button of [side, terminal, files]) expect(button).toHaveClass("size-8", "rounded-full");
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

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractAtRuleBodies(css: string, prelude: string): string[] {
  const clean = stripCssComments(css);
  const escaped = prelude.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const matcher = new RegExp(`(?:^|[}{;\\s])${escaped}\\s*\\{`, "g");
  const bodies: string[] = [];
  for (const match of clean.matchAll(matcher)) {
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let quote: string | null = null;
    for (let i = open; i < clean.length; i++) {
      const ch = clean[i];
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        bodies.push(clean.slice(open + 1, i));
        break;
      }
    }
  }
  return bodies;
}

describe("conversation header container query", () => {
  it("switches .chat-head to a two-row grid below 17rem so desktop 3-column headers stay single-row", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    const clean = stripCssComments(css);
    expect(clean).toMatch(/(?:^|[}{;\s])\.chat-main\s*\{[^}]*container:\s*chat\s*\/\s*inline-size/);
    const wrapRem = 17;
    expect(wrapRem).toBeLessThan(SHELL_CHAT_MIN_REM);
    const compactBlocks = extractAtRuleBodies(css, `@container chat (max-width: ${wrapRem}rem)`);
    expect(
      compactBlocks.some((body) =>
        /(?:^|[}{;\s])\.chat-head(?![-\w])[^{}]*\{[^}]*grid-template-areas:\s*"lead toggle"\s*"tools tools"/.test(body),
      ),
    ).toBe(true);
    expect(clean).toMatch(/(?:^|[}{;\s])\.chat-head-tools:empty\s*\{\s*display:\s*none/);
  });

});
