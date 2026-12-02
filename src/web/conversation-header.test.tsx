import { render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { ProjectTerminalTrigger } from "./components/ProjectTerminalPane.tsx";
import { WorkPanelDetailHeader } from "./components/WorkPanel.tsx";
import { SideChatHeaderButton } from "./components/SideChatTriggers.tsx";
import { WorkerDetailHeader } from "./components/WorkerDetail.tsx";
import { HEADER_ICON, HEADER_TOOL_CLASS } from "./limits.ts";
import { FakeApi, installFakeWebSocket, makeConvSnapshot, makeFolder, makePm, makeProject, makeSnapshot } from "./test-utils.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function boot(coarse: boolean, withProject = true) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: coarse && query.includes("coarse"), addEventListener() {}, removeEventListener() {} }));
  history.replaceState(null, "", "/#/c/1");
  const project = withProject ? { projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 })], folders: [makeFolder({ projectId: 1 })] } : {};
  new FakeApi(makeSnapshot({ ...project, pms: [makePm({ id: 1, name: "Fern" })], conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "Fern" } })] })).install();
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

  it("leaves the tools slot empty when the conversation has no tools, so the compact grid adds no second row", async () => {
    boot(false, false);
    const toggle = await screen.findByRole("button", { name: "Show work panel" });
    expect(toggle.closest("header")?.querySelector(".chat-head-tools")).toBeEmptyDOMElement();
  });

  it("keeps one flat row on a touch phone with the toggle last", async () => {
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

  it("gives the three header tools one color, height, and hover recipe", async () => {
    boot(false);
    const state = { visible: true, label: "Open terminal", expanded: false, disabled: false, runningDot: false } as const;
    const { unmount } = render(<ProjectTerminalTrigger state={state} onToggle={() => {}} />);
    const terminal = screen.getByRole("button", { name: "Open terminal" });
    unmount();
    const side = await screen.findByRole("button", { name: "Side chat" });
    const files = await screen.findByRole("button", { name: "Browse project files" });
    for (const button of [side, terminal, files]) for (const name of HEADER_TOOL_CLASS.split(" ")) expect(button).toHaveClass(name);
    expect(side).toHaveClass("side-chat-trigger", "min-w-7", "gap-0");
    expect(terminal).toHaveClass("w-7");
    expect(files).toHaveClass("w-7");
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

describe("conversation header container query", () => {
  it("switches .chat-head to a two-row grid below 32rem of conversation width", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toMatch(/\.chat-main\s*\{[^}]*container:\s*chat\s*\/\s*inline-size/);
    const block = /@container chat \(max-width: 32rem\)\s*\{\s*\.chat-head\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(block).toMatch(/grid-template-areas:\s*"lead toggle"\s*"tools tools"/);
    expect(css).toMatch(/\.chat-head-tools:empty\s*\{\s*display:\s*none/);
  });

  it("reveals the Side chat label on desktop hover and keyboard focus while staying collapsed on touch, ultra-narrow chat, and reduced motion", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toMatch(/\.side-chat-trigger-label\s*\{[^}]*grid-template-columns:\s*0fr;[^}]*opacity:\s*0;/s);
    expect(css).toMatch(/@media \(hover: hover\) and \(pointer: fine\)\s*\{[\s\S]*?\.side-chat-trigger:hover:not\(:disabled\) \.side-chat-trigger-label\s*\{[^}]*grid-template-columns:\s*1fr;/);
    expect(css).toMatch(/\.side-chat-trigger:focus-visible:not\(:disabled\) \.side-chat-trigger-label\s*\{[^}]*grid-template-columns:\s*1fr;/);
    expect(css).toMatch(/@container chat \(max-width: 14rem\)\s*\{[\s\S]*?grid-template-columns:\s*0fr;/);
    expect(css).toMatch(/@media \(pointer: coarse\)\s*\{[\s\S]*?\.side-chat-trigger:focus-visible:not\(:disabled\) \.side-chat-trigger-label\s*\{[^}]*grid-template-columns:\s*0fr;/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.side-chat-trigger,\s*\.side-chat-trigger-label,[\s\S]*?transition:\s*none;/);
  });
});
