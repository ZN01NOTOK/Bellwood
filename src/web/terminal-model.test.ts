import { describe, expect, it } from "vitest";
import type { TerminalSessionSummary } from "../shared/index.ts";
import {
  INITIAL_TERMINAL_DIALOG_STATE,
  isTerminalEligible,
  isTerminalToggleShortcut,
  reduceTerminalState,
  shouldForwardEscapeToTerminal,
  terminalTriggerStateOf,
  terminalWarmTheme,
} from "./terminal-model.ts";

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
    for (const key of colorKeys) {
      expect(contrastRatio(theme[key], theme.background), key).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("terminal eligibility and trigger state (T1, T11)", () => {
  it("hides the trigger on Router, archived PMs, and folderless PMs", () => {
    expect(isTerminalEligible({ routerActive: true, pm: { id: 1, archivedAt: null }, folders: [{ id: 1, path: "/repo", isMain: true }], readOnly: false })).toBe(false);
    expect(isTerminalEligible({ routerActive: false, pm: { id: 1, archivedAt: 1000 }, folders: [{ id: 1, path: "/repo", isMain: true }], readOnly: false })).toBe(false);
    expect(isTerminalEligible({ routerActive: false, pm: { id: 1, archivedAt: null }, folders: [], readOnly: false })).toBe(false);
    expect(isTerminalEligible({ routerActive: false, pm: { id: 1, archivedAt: null }, folders: [{ id: 1, path: "/repo", isMain: true }], readOnly: false })).toBe(true);
  });

  it("disables the trigger on offline remote computers and marks running background shells", () => {
    const offline = terminalTriggerStateOf(
      { routerActive: false, pm: { id: 1, archivedAt: null }, folders: [{ id: 1, path: "/repo", isMain: true }], readOnly: true },
      false,
    );
    expect(offline.visible).toBe(true);
    expect(offline.disabled).toBe(true);

    const running = terminalTriggerStateOf(
      { routerActive: false, pm: { id: 1, archivedAt: null }, folders: [{ id: 1, path: "/repo", isMain: true }], readOnly: false },
      true,
    );
    expect(running.visible).toBe(true);
    expect(running.disabled).toBe(false);
    expect(running.running).toBe(true);
  });
});

describe("terminal state machine and keyboard rules (T2, T5, T8)", () => {
  it("correlates open, hide, exited, and stale responses strictly by requestSeq and terminalId", () => {
    const connecting = reduceTerminalState(INITIAL_TERMINAL_DIALOG_STATE, {
      type: "open_requested",
      pmId: 7,
      folderId: 201,
      requestSeq: 2,
    });
    expect(connecting.open).toBe(true);
    expect(connecting.phase).toBe("connecting");

    // Stale response from an older requestSeq must be ignored.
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

    // Hide keeps terminalId and status so the header green dot stays visible.
    const hidden = reduceTerminalState(running, { type: "hide" });
    expect(hidden.open).toBe(false);
    expect(hidden.terminalId).toBe("term-42");
    expect(hidden.status).toBe("running");

    // Mismatched exited terminalId must not clobber the active session.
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
