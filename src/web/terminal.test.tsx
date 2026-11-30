import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ProjectFolder } from "../shared/index.ts";
import { ProjectTerminalDialog, ProjectTerminalTrigger } from "./components/ProjectTerminalDialog.tsx";
import type { TerminalDialogState } from "./terminal-model.ts";

const FOLDERS: readonly ProjectFolder[] = [
  { id: 101, projectId: 1, path: "/Users/alex/work/harborpay", isMain: true, addedAt: 1, removedAt: null },
  { id: 102, projectId: 1, path: "/Users/alex/work/harborpay-docs", isMain: false, addedAt: 2, removedAt: null },
];

const RUNNING_STATE: TerminalDialogState = {
  open: true,
  phase: "running",
  pmId: 1,
  terminalId: "term-1",
  folderId: 101,
  status: "running",
  exitCode: null,
  signal: null,
  closeReason: null,
  errorMessage: null,
  requestSeq: 1,
};

const EXITED_ERROR_STATE: TerminalDialogState = {
  ...RUNNING_STATE,
  phase: "exited",
  status: "exited",
  exitCode: 1,
  closeReason: "process_exited",
};

describe("ProjectTerminalTrigger (T1, T2)", () => {
  it("renders nothing when ineligible and renders one quiet ghost icon button with optional running dot when eligible", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();

    const { rerender, container } = render(
      <ProjectTerminalTrigger state={{ visible: false, disabled: false, running: false, label: "Open terminal" }} onOpen={onOpen} />,
    );
    expect(container).toBeEmptyDOMElement();

    rerender(
      <ProjectTerminalTrigger state={{ visible: true, disabled: false, running: false, label: "Open terminal" }} onOpen={onOpen} />,
    );
    const btn = screen.getByRole("button", { name: "Open terminal" });
    expect(screen.queryByTestId("terminal-running-dot")).toBeNull();
    await user.click(btn);
    expect(onOpen).toHaveBeenCalledTimes(1);

    rerender(
      <ProjectTerminalTrigger state={{ visible: true, disabled: false, running: true, label: "Open terminal (running)" }} onOpen={onOpen} />,
    );
    expect(screen.getByTestId("terminal-running-dot")).toBeInTheDocument();
  });
});

describe("ProjectTerminalDialog desktop and 390x844 touch surfaces (T2, T5, T11)", () => {
  it("renders the desktop floating terminal sheet with Clear, End, and Close actions", async () => {
    const user = userEvent.setup();
    const onHide = vi.fn();
    const onEnd = vi.fn();
    const onClear = vi.fn();

    render(
      <ProjectTerminalDialog
        state={RUNNING_STATE}
        folders={FOLDERS}
        mobile={false}
        outputLines={["~/work/harborpay $ git status -sb", "## main...origin/main"]}
        onHide={onHide}
        onEnd={onEnd}
        onRestart={vi.fn()}
        onClear={onClear}
        onSelectFolder={vi.fn()}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "End" }));
    expect(onEnd).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(onHide).toHaveBeenCalledTimes(1);
  });

  it("shows an inline recovery bar with Restart when the shell exits with a non-zero code", async () => {
    const user = userEvent.setup();
    const onRestart = vi.fn();

    render(
      <ProjectTerminalDialog
        state={EXITED_ERROR_STATE}
        folders={[FOLDERS[0]!]}
        mobile={false}
        outputLines={["exit 1"]}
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

  it("renders the mobile fullScreen touch accessory bar sending Ctrl+C, Tab, Esc, arrows, and Clear (T11)", async () => {
    const user = userEvent.setup();
    const onInput = vi.fn();
    const onClear = vi.fn();

    render(
      <ProjectTerminalDialog
        state={RUNNING_STATE}
        folders={[FOLDERS[0]!]}
        mobile
        outputLines={["$ "]}
        onHide={vi.fn()}
        onEnd={vi.fn()}
        onRestart={vi.fn()}
        onClear={onClear}
        onSelectFolder={vi.fn()}
        onInput={onInput}
        onResize={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Ctrl+C" }));
    expect(onInput).toHaveBeenLastCalledWith("\x03");
    await user.click(screen.getByRole("button", { name: "Tab" }));
    expect(onInput).toHaveBeenLastCalledWith("\t");
    await user.click(screen.getByRole("button", { name: "Esc" }));
    expect(onInput).toHaveBeenLastCalledWith("\x1b");
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});
