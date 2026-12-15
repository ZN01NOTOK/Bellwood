import { describe, expect, it } from "vitest";
import type { TerminalSessionSummary } from "../shared/index.ts";
import {
  TERMINAL_CHAT_MIN_REM,
  TERMINAL_PANE_DEFAULT_MAX_RATIO,
  TERMINAL_PANE_DRAG_MAX_RATIO,
  TERMINAL_PANE_HEIGHT_REM,
  TERMINAL_XTERM_SCROLLBACK_LINES,
} from "./limits.ts";
import {
  clampTerminalPaneHeightPx,
  INITIAL_TERMINAL_PANE_STATE,
  isTerminalEligible,
  isTerminalToggleShortcut,
  readTerminalPaneHeightRem,
  reduceTerminalState,
  resolveNextTerminalTarget,
  shouldForwardEscapeToTerminal,
  TERMINAL_HEIGHT_STORAGE_KEY,
  terminalExitMessage,
  terminalHeaderModel,
  terminalOpenErrorMessage,
  terminalTriggerStateOf,
  terminalThemeOf,
} from "./terminal-model.ts";
import { UI_SCALE_ROOT_PX, UI_SCALES } from "./ui-scale.ts";

function relativeLuminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const channels = [16, 8, 0].map((shift) => {
    const c = ((n >> shift) & 255) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
}

function contrastRatio(hexA: string, hexB: string): number {
  const [l1, l2] = [relativeLuminance(hexA), relativeLuminance(hexB)].sort((a, b) => b - a);
  return (l1! + 0.05) / (l2! + 0.05);
}

const SAMPLE_TERMINAL: TerminalSessionSummary = {
  id: "term-42",
  pmId: 7,
  folderId: 201,
  folderName: "harborpay",
  cwd: "/Users/alex/work/harborpay",
  status: "running",
  cols: 100,
  rows: 30,
  exitCode: null,
  signal: null,
  closeReason: null,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  exitedAt: null,
};

describe("terminal theme contrast", () => {
  it.each(["original", "bay", "carbon"] as const)("keeps foreground, cursor and ANSI colors at or above 4.5:1 on %s", (name) => {
    const theme = terminalThemeOf(name);
    expect(theme.background).toBe(name === "carbon" ? "#111114" : name === "bay" ? "#edf4fa" : "#f7f4ed");
    const colorKeys = [
      "foreground",
      "cursor",
      "black",
      "brightBlack",
      "red",
      "brightRed",
      "green",
      "brightGreen",
      "yellow",
      "brightYellow",
      "blue",
      "brightBlue",
      "magenta",
      "brightMagenta",
      "cyan",
      "brightCyan",
      "white",
      "brightWhite",
    ] as const;
    expect(TERMINAL_XTERM_SCROLLBACK_LINES).toBeGreaterThan(0);
    expect(TERMINAL_XTERM_SCROLLBACK_LINES).toBeLessThanOrEqual(5_000);
    for (const key of colorKeys) {
      expect(contrastRatio(theme[key], theme.background), key).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("terminal eligibility and trigger state (T1, T12)", () => {
  it("hides the trigger on Router and archived PMs, and allows unarchived PMs with or without folders", () => {
    expect(isTerminalEligible({ routerActive: true, pm: { id: 1, archivedAt: null }, readOnly: false })).toBe(false);
    expect(isTerminalEligible({ routerActive: false, pm: { id: 1, archivedAt: 1000 }, readOnly: false })).toBe(false);
    expect(isTerminalEligible({ routerActive: false, pm: null, readOnly: false })).toBe(false);
    expect(isTerminalEligible({ routerActive: false, pm: { id: 1, archivedAt: null }, readOnly: false })).toBe(true);
  });

  it("shows the green running dot only when collapsed with an active shell, and disables when offline", () => {
    const eligible = { routerActive: false, pm: { id: 1, archivedAt: null }, readOnly: false };
    const offline = terminalTriggerStateOf({ ...eligible, readOnly: true }, { open: false, running: false });
    expect(offline.visible).toBe(true);
    expect(offline.disabled).toBe(true);
    expect(offline.runningDot).toBe(false);

    const collapsedRunning = terminalTriggerStateOf(eligible, { open: false, running: true });
    expect(collapsedRunning.expanded).toBe(false);
    expect(collapsedRunning.runningDot).toBe(true);

    const expandedRunning = terminalTriggerStateOf(eligible, { open: true, running: true });
    expect(expandedRunning.expanded).toBe(true);
    expect(expandedRunning.runningDot).toBe(false);
  });
});

describe("target resolution, header model, and exit copy for folderless and hot-bound PMs", () => {
  const mainFolder = { id: 101, projectId: 1, path: "/Users/alex/work/harborpay", isMain: true, addedAt: 1, removedAt: null };
  const extraFolder = { id: 102, projectId: 1, path: "/Users/alex/work/docs", isMain: false, addedAt: 2, removedAt: null };

  it("resolves preferred attached folder, else main folder, else home", () => {
    expect(resolveNextTerminalTarget([], null)).toEqual({ kind: "home" });
    expect(resolveNextTerminalTarget([], { kind: "folder", folderId: 101 })).toEqual({ kind: "home" });
    expect(resolveNextTerminalTarget([mainFolder, extraFolder], { kind: "folder", folderId: 102 })).toEqual({ kind: "folder", folderId: 102 });
    expect(resolveNextTerminalTarget([mainFolder], { kind: "folder", folderId: 102 })).toEqual({ kind: "folder", folderId: 101 });
    expect(resolveNextTerminalTarget([mainFolder], { kind: "home" })).toEqual({ kind: "folder", folderId: 101 });
  });

  it("renders static ~ when folderless, upgrades to Select on hot bind, and preserves detached folder names", () => {
    const homeRunning = {
      ...INITIAL_TERMINAL_PANE_STATE,
      open: true,
      phase: "running" as const,
      pmId: 1,
      terminalId: "t-home",
      target: { kind: "home" as const },
      folderName: "~",
      cwd: "/Users/alex",
      status: "running" as const,
      requestSeq: 1,
    };
    expect(terminalHeaderModel(homeRunning, [])).toEqual({ kind: "label", label: "~", title: "/Users/alex" });
    expect(terminalHeaderModel(homeRunning, [mainFolder])).toEqual({
      kind: "select",
      selectedKey: "home",
      options: [
        { key: "home", label: "~", title: "/Users/alex" },
        { key: "101", label: "harborpay", title: "/Users/alex/work/harborpay" },
      ],
    });
    expect(terminalHeaderModel({ ...homeRunning, phase: "exited", status: "exited" }, [mainFolder])).toEqual({
      kind: "label",
      label: "~",
      title: "/Users/alex",
    });

    const folderRunning = {
      ...homeRunning,
      target: { kind: "folder" as const, folderId: 101 },
      folderName: "harborpay",
      cwd: "/Users/alex/work/harborpay",
    };
    expect(terminalHeaderModel(folderRunning, [mainFolder])).toEqual({ kind: "label", label: "harborpay", title: "/Users/alex/work/harborpay" });
    expect(terminalHeaderModel(folderRunning, [mainFolder, extraFolder])).toEqual({
      kind: "select",
      selectedKey: "101",
      options: [
        { key: "101", label: "harborpay", title: "/Users/alex/work/harborpay" },
        { key: "102", label: "docs", title: "/Users/alex/work/docs" },
      ],
    });
    expect(terminalHeaderModel({ ...folderRunning, phase: "exited", status: "exited", closeReason: "folder_detached" }, [])).toEqual({
      kind: "label",
      label: "harborpay",
      title: "/Users/alex/work/harborpay",
    });

    const erroredDetached = {
      ...INITIAL_TERMINAL_PANE_STATE,
      open: true,
      phase: "error" as const,
      pmId: 1,
      target: { kind: "folder" as const, folderId: 102 },
      errorMessage: "Project folder not found",
      requestSeq: 1,
    };
    expect(terminalHeaderModel(erroredDetached, [mainFolder])).toEqual({
      kind: "label",
      label: "harborpay",
      title: "/Users/alex/work/harborpay",
    });
    expect(terminalHeaderModel(erroredDetached, [])).toEqual({
      kind: "label",
      label: "~",
      title: undefined,
    });
  });

  it("distinguishes home and folder 404 messages and detached folder exit copy", () => {
    expect(terminalOpenErrorMessage("not_found", { kind: "home" })).toBe("Home directory unavailable");
    expect(terminalOpenErrorMessage("not_found", { kind: "folder", folderId: 101 })).toBe("Project folder not found");
    expect(terminalOpenErrorMessage("busy", { kind: "home" })).toBe("Too many active terminals");
    expect(terminalExitMessage({ errorMessage: null, closeReason: "folder_detached", exitCode: null })).toBe("Project folder was detached");
    expect(terminalExitMessage({ errorMessage: null, closeReason: "process_exited", exitCode: 1 })).toBe("Shell exited with code 1");
  });
});

describe("bottom-pane height clamping across 560px windows and all four UI scales (T3, T8)", () => {
  it("preserves the upper chat floor and usable terminal height at 960x560 and 1440x900 across Compact, Default, Large, and XL", () => {
    for (const scale of UI_SCALES) {
      const remPx = UI_SCALE_ROOT_PX[scale];
      const body560 = Math.floor(560 - 40 - 12 - 2.75 * remPx);
      const initial560 = clampTerminalPaneHeightPx({ preferredRem: null, bodyHeightPx: body560, remPx, dragged: false });
      expect(initial560.heightPx, `${scale} 560px min`).toBeGreaterThanOrEqual(Math.floor(TERMINAL_PANE_HEIGHT_REM.min * remPx));
      expect(body560 - initial560.heightPx, `${scale} 560px chat floor`).toBeGreaterThanOrEqual(Math.floor(TERMINAL_CHAT_MIN_REM * remPx) - 1);

      const draggedTall560 = clampTerminalPaneHeightPx({ preferredRem: 99, bodyHeightPx: body560, remPx, dragged: true });
      expect(draggedTall560.heightPx, `${scale} 560px max drag`).toBeLessThanOrEqual(initial560.maxHeightPx);
      expect(body560 - draggedTall560.heightPx, `${scale} 560px chat floor on max drag`).toBeGreaterThanOrEqual(Math.floor(TERMINAL_CHAT_MIN_REM * remPx) - 1);

      const body900 = Math.floor(900 - 40 - 12 - 2.75 * remPx);
      const initial900 = clampTerminalPaneHeightPx({ preferredRem: null, bodyHeightPx: body900, remPx, dragged: false });
      expect(initial900.heightPx, `${scale} 900px default ratio`).toBeLessThanOrEqual(Math.ceil(body900 * TERMINAL_PANE_DEFAULT_MAX_RATIO));

      const draggedTall900 = clampTerminalPaneHeightPx({ preferredRem: TERMINAL_PANE_HEIGHT_REM.max, bodyHeightPx: body900, remPx, dragged: true });
      expect(draggedTall900.heightPx, `${scale} 900px drag ratio`).toBeLessThanOrEqual(Math.ceil(body900 * TERMINAL_PANE_DRAG_MAX_RATIO));
    }
  });

  it("reads persisted rem heights safely and returns null on missing or corrupt storage", () => {
    const map = new Map<string, string>();
    const storage: Pick<Storage, "getItem"> = { getItem: (k) => map.get(k) ?? null };
    expect(readTerminalPaneHeightRem(storage)).toBeNull();

    map.set(TERMINAL_HEIGHT_STORAGE_KEY, "not-a-number");
    expect(readTerminalPaneHeightRem(storage)).toBeNull();

    map.set(TERMINAL_HEIGHT_STORAGE_KEY, "120");
    expect(readTerminalPaneHeightRem(storage)).toBe(TERMINAL_PANE_HEIGHT_REM.max);

    map.set(TERMINAL_HEIGHT_STORAGE_KEY, "2");
    expect(readTerminalPaneHeightRem(storage)).toBe(TERMINAL_PANE_HEIGHT_REM.min);

    map.set(TERMINAL_HEIGHT_STORAGE_KEY, "22.5");
    expect(readTerminalPaneHeightRem(storage)).toBe(22.5);
  });
});

describe("terminal state machine and keyboard rules (T2, T6, T9)", () => {
  it("correlates open, hide, exited, and stale responses strictly by requestSeq and terminalId", () => {
    const connecting = reduceTerminalState(INITIAL_TERMINAL_PANE_STATE, {
      type: "open_requested",
      pmId: 7,
      target: { kind: "folder", folderId: 201 },
      requestSeq: 2,
    });
    expect(connecting.open).toBe(true);
    expect(connecting.phase).toBe("connecting");
    expect(connecting.target).toEqual({ kind: "folder", folderId: 201 });

    const homeConnecting = reduceTerminalState(INITIAL_TERMINAL_PANE_STATE, {
      type: "open_requested",
      pmId: 7,
      target: { kind: "home" },
      requestSeq: 1,
    });
    expect(homeConnecting.folderName).toBe("~");

    const ignored = reduceTerminalState(connecting, {
      type: "opened",
      terminal: SAMPLE_TERMINAL,
      requestSeq: 1,
    });
    expect(ignored).toBe(connecting);

    const running = reduceTerminalState(connecting, {
      type: "opened",
      terminal: SAMPLE_TERMINAL,
      requestSeq: 2,
    });
    expect(running.phase).toBe("running");
    expect(running.terminalId).toBe("term-42");
    expect(running.folderName).toBe("harborpay");
    expect(running.cwd).toBe("/Users/alex/work/harborpay");

    const hidden = reduceTerminalState(running, { type: "hide" });
    expect(hidden.open).toBe(false);
    expect(hidden.terminalId).toBe("term-42");
    expect(hidden.status).toBe("running");

    const wrongExit = reduceTerminalState(running, {
      type: "exited",
      terminalId: "term-other",
      exitCode: 1,
      signal: null,
      reason: "process_exited",
    });
    expect(wrongExit).toBe(running);

    const exited = reduceTerminalState(running, {
      type: "exited",
      terminalId: "term-42",
      exitCode: 1,
      signal: null,
      reason: "process_exited",
    });
    expect(exited.phase).toBe("exited");
    expect(exited.exitCode).toBe(1);
    expect(exited.folderName).toBe("harborpay");
    expect(exited.cwd).toBe("/Users/alex/work/harborpay");
  });

  it("forwards Escape to the shell only while running with focus inside the terminal surface", () => {
    expect(shouldForwardEscapeToTerminal({ phase: "running", focusInsideSurface: true })).toBe(true);
    expect(shouldForwardEscapeToTerminal({ phase: "running", focusInsideSurface: false })).toBe(false);
    expect(shouldForwardEscapeToTerminal({ phase: "exited", focusInsideSurface: true })).toBe(false);
  });

  it("matches only Ctrl+` outside IME composition", () => {
    expect(isTerminalToggleShortcut({ key: "`", code: "Backquote", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe(true);
    expect(isTerminalToggleShortcut({ key: "`", code: "Backquote", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, isComposing: true })).toBe(false);
    expect(isTerminalToggleShortcut({ key: "`", code: "Backquote", ctrlKey: true, metaKey: true, altKey: false, shiftKey: false })).toBe(false);
    expect(isTerminalToggleShortcut({ key: "t", code: "KeyT", ctrlKey: false, metaKey: true, altKey: false, shiftKey: true })).toBe(false);
  });
});
