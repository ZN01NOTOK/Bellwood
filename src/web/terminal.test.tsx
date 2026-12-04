import { fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ProjectFolder } from "../shared/index.ts";
import { ProjectTerminalPane, ProjectTerminalTrigger } from "./components/ProjectTerminalPane.tsx";
import { TERMINAL_PANE_KEY_STEP_PX } from "./limits.ts";
import type { TerminalPaneState } from "./terminal-model.ts";

const FOLDERS: readonly ProjectFolder[] = [
  { id: 101, projectId: 1, path: "/Users/alex/work/harborpay", isMain: true, addedAt: 1, removedAt: null },
  { id: 102, projectId: 1, path: "/Users/alex/work/harborpay-docs", isMain: false, addedAt: 2, removedAt: null },
];

const RUNNING_STATE: TerminalPaneState = {
  open: true,
  phase: "running",
  pmId: 1,
  terminalId: "term-1",
  target: { kind: "folder", folderId: 101 },
  folderName: "harborpay",
  cwd: "/Users/alex/work/harborpay",
  status: "running",
  exitCode: null,
  signal: null,
  closeReason: null,
  errorMessage: null,
  requestSeq: 1,
};

const EXITED_ERROR_STATE: TerminalPaneState = {
  ...RUNNING_STATE,
  phase: "exited",
  status: "exited",
  exitCode: 1,
  closeReason: "process_exited",
};

describe("ProjectTerminalTrigger (T1, T2)", () => {
  it("renders nothing when ineligible, sets aria-expanded when open, and shows the running dot only when collapsed and running", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();

    const { rerender, container } = render(
      <ProjectTerminalTrigger state={{ visible: false, disabled: false, expanded: false, runningDot: false, label: "Open terminal" }} onToggle={onToggle} />,
    );
    expect(container).toBeEmptyDOMElement();

    rerender(
      <ProjectTerminalTrigger state={{ visible: true, disabled: false, expanded: false, runningDot: false, label: "Open terminal" }} onToggle={onToggle} />,
    );
    const btn = screen.getByRole("button", { name: "Open terminal" });
    expect(btn).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("terminal-running-dot")).toBeNull();
    await user.click(btn);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <ProjectTerminalTrigger state={{ visible: true, disabled: false, expanded: false, runningDot: true, label: "Open terminal (running)" }} onToggle={onToggle} />,
    );
    expect(screen.getByTestId("terminal-running-dot")).toBeInTheDocument();

    rerender(
      <ProjectTerminalTrigger state={{ visible: true, disabled: false, expanded: true, runningDot: false, label: "Hide terminal" }} onToggle={onToggle} />,
    );
    expect(screen.getByRole("button", { name: "Hide terminal" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByTestId("terminal-running-dot")).toBeNull();
  });
});

describe("ProjectTerminalPane desktop inline bottom pane and 390x844 mobile sheet (T1, T2, T3, T6, T12)", () => {
  it("renders zero DOM when collapsed and renders an inline resizable warm-paper bottom pane (no modal dialog) when expanded on desktop", async () => {
    const user = userEvent.setup();
    const onHide = vi.fn();
    const onEnd = vi.fn();
    const onClear = vi.fn();
    const onResizeHeightPx = vi.fn();
    const onCommitHeightPx = vi.fn();
    const onResetHeight = vi.fn();

    const { rerender, container } = render(
      <ProjectTerminalPane
        state={{ ...RUNNING_STATE, open: false }}
        folders={FOLDERS}
        mobile={false}
        heightPx={280}
        minHeightPx={166}
        maxHeightPx={520}
        outputLines={[]}
        onResizeHeightPx={onResizeHeightPx}
        onCommitHeightPx={onCommitHeightPx}
        onResetHeight={onResetHeight}
        onHide={onHide}
        onEnd={onEnd}
        onRestart={vi.fn()}
        onClear={onClear}
        onSelectFolder={vi.fn()}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();

    rerender(
      <ProjectTerminalPane
        state={RUNNING_STATE}
        folders={FOLDERS}
        mobile={false}
        heightPx={280}
        minHeightPx={166}
        maxHeightPx={520}
        outputLines={["~/work/harborpay $ git status -sb", "## main...origin/main"]}
        onResizeHeightPx={onResizeHeightPx}
        onCommitHeightPx={onCommitHeightPx}
        onResetHeight={onResetHeight}
        onHide={onHide}
        onEnd={onEnd}
        onRestart={vi.fn()}
        onClear={onClear}
        onSelectFolder={vi.fn()}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );

    expect(screen.queryByRole("dialog")).toBeNull();
    const separator = screen.getByRole("separator", { name: "Resize terminal" });
    expect(separator).toHaveAttribute("aria-orientation", "horizontal");
    fireEvent.keyDown(separator, { key: "ArrowUp" });
    expect(onCommitHeightPx).toHaveBeenCalledWith(280 + TERMINAL_PANE_KEY_STEP_PX);
    fireEvent.keyDown(separator, { key: "ArrowDown" });
    expect(onCommitHeightPx).toHaveBeenCalledWith(280 - TERMINAL_PANE_KEY_STEP_PX);
    fireEvent.doubleClick(separator);
    expect(onResetHeight).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "End" }));
    expect(onEnd).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Hide terminal" }));
    expect(onHide).toHaveBeenCalledTimes(1);
  });

  it("shows an inline recovery bar with Restart when the shell exits with a non-zero code", async () => {
    const user = userEvent.setup();
    const onRestart = vi.fn();

    render(
      <ProjectTerminalPane
        state={EXITED_ERROR_STATE}
        folders={[FOLDERS[0]!]}
        mobile={false}
        heightPx={280}
        minHeightPx={166}
        maxHeightPx={520}
        outputLines={["exit 1"]}
        onResizeHeightPx={vi.fn()}
        onCommitHeightPx={vi.fn()}
        onResetHeight={vi.fn()}
        onHide={vi.fn()}
        onEnd={vi.fn()}
        onRestart={onRestart}
        onClear={vi.fn()}
        onSelectFolder={vi.fn()}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );

    expect(screen.getByText(/exited with code 1/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "End" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Restart" }));
    expect(onRestart).toHaveBeenCalledTimes(1);
  });

  it("renders the mobile fullScreen touch accessory bar sending Ctrl+C, Tab, Esc, arrows, and Clear (T12)", async () => {
    const user = userEvent.setup();
    const onInput = vi.fn();
    const onClear = vi.fn();

    render(
      <ProjectTerminalPane
        state={RUNNING_STATE}
        folders={[FOLDERS[0]!]}
        mobile
        heightPx={280}
        minHeightPx={166}
        maxHeightPx={520}
        outputLines={["$ "]}
        onResizeHeightPx={vi.fn()}
        onCommitHeightPx={vi.fn()}
        onResetHeight={vi.fn()}
        onHide={vi.fn()}
        onEnd={vi.fn()}
        onRestart={vi.fn()}
        onClear={onClear}
        onSelectFolder={vi.fn()}
        onInput={onInput}
        onResize={vi.fn()}
      />,
    );

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Ctrl+C" }));
    expect(onInput).toHaveBeenLastCalledWith("\x03");
    await user.click(screen.getByRole("button", { name: "Tab" }));
    expect(onInput).toHaveBeenLastCalledWith("\t");
    await user.click(screen.getByRole("button", { name: "Esc" }));
    expect(onInput).toHaveBeenLastCalledWith("\x1b");
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("renders static ~ header with cwd tooltip when folderless, upgrades to Select on hot-bound folder, and retains detached folder name on exit", () => {
    const homeRunning: TerminalPaneState = {
      ...RUNNING_STATE,
      target: { kind: "home" },
      folderName: "~",
      cwd: "/Users/alex",
    };
    const { rerender } = render(
      <ProjectTerminalPane
        state={homeRunning}
        folders={[]}
        mobile={false}
        heightPx={280}
        minHeightPx={166}
        maxHeightPx={520}
        outputLines={["~ $ pwd", "/Users/alex"]}
        onResizeHeightPx={vi.fn()}
        onCommitHeightPx={vi.fn()}
        onResetHeight={vi.fn()}
        onHide={vi.fn()}
        onEnd={vi.fn()}
        onRestart={vi.fn()}
        onClear={vi.fn()}
        onSelectFolder={vi.fn()}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    expect(screen.queryByRole("combobox", { name: "Project folder" })).toBeNull();
    const tilde = screen.getByText("~");
    expect(tilde).toHaveAttribute("title", "/Users/alex");

    rerender(
      <ProjectTerminalPane
        state={homeRunning}
        folders={[FOLDERS[0]!]}
        mobile={false}
        heightPx={280}
        minHeightPx={166}
        maxHeightPx={520}
        outputLines={["~ $ pwd"]}
        onResizeHeightPx={vi.fn()}
        onCommitHeightPx={vi.fn()}
        onResetHeight={vi.fn()}
        onHide={vi.fn()}
        onEnd={vi.fn()}
        onRestart={vi.fn()}
        onClear={vi.fn()}
        onSelectFolder={vi.fn()}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    expect(screen.getByRole("combobox", { name: "Project folder" })).toHaveTextContent("~");

    rerender(
      <ProjectTerminalPane
        state={{ ...RUNNING_STATE, phase: "exited", status: "exited", closeReason: "folder_detached" }}
        folders={[]}
        mobile={false}
        heightPx={280}
        minHeightPx={166}
        maxHeightPx={520}
        outputLines={[]}
        onResizeHeightPx={vi.fn()}
        onCommitHeightPx={vi.fn()}
        onResetHeight={vi.fn()}
        onHide={vi.fn()}
        onEnd={vi.fn()}
        onRestart={vi.fn()}
        onClear={vi.fn()}
        onSelectFolder={vi.fn()}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    expect(screen.queryByRole("combobox", { name: "Project folder" })).toBeNull();
    expect(screen.getByText("harborpay")).toHaveAttribute("title", "/Users/alex/work/harborpay");
    expect(screen.getByText("Project folder was detached")).toBeInTheDocument();
  });
});
