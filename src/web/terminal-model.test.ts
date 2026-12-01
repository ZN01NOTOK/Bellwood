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
  shouldForwardEscapeToTerminal,
  TERMINAL_HEIGHT_STORAGE_KEY,
  terminalTriggerStateOf,
  terminalWarmTheme,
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

describe("terminal warm-paper theme contrast (Section 27)", () => {
  it("keeps foreground, cursor, and all 16 ANSI colors at or above 4.5:1 against #f7f4ed", () => {
    const theme = terminalWarmTheme();
    expect(theme.background).toBe("#f7f4ed");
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
  it("hides the trigger on Router, archived PMs, and folderless PMs", () => {
    expect(isTerminalEligible({ routerActive: true, pm: { id: 1, archivedAt: null }, folders: [{ id: 1, path: "/repo", isMain: true }], readOnly: false })).toBe(false);
    expect(isTerminalEligible({ routerActive: false, pm: { id: 1, archivedAt: 1000 }, folders: [{ id: 1, path: "/repo", isMain: true }], readOnly: false })).toBe(false);
    expect(isTerminalEligible({ routerActive: false, pm: { id: 1, archivedAt: null }, folders: [], readOnly: false })).toBe(false);
    expect(isTerminalEligible({ routerActive: false, pm: { id: 1, archivedAt: null }, folders: [{ id: 1, path: "/repo", isMain: true }], readOnly: false })).toBe(true);
  });

  it("shows the green running dot only when collapsed with an active shell, and disables when offline", () => {
    const eligible = { routerActive: false, pm: { id: 1, archivedAt: null }, folders: [{ id: 1, path: "/repo", isMain: true }], readOnly: false };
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
      folderId: 201,
      requestSeq: 2,
    });
    expect(connecting.open).toBe(true);
    expect(connecting.phase).toBe("connecting");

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
