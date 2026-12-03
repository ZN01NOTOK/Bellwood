import type {
  Pm,
  PmId,
  ProjectFolder,
  TerminalCloseReason,
  TerminalId,
  TerminalSessionStatus,
  TerminalSessionSummary,
} from "../shared/index.ts";

import { TERMINAL_CHAT_MIN_REM, TERMINAL_PANE_HEIGHT_REM, TERMINAL_PANE_DEFAULT_MAX_RATIO, TERMINAL_PANE_DRAG_MAX_RATIO } from "./limits.ts";

export const TERMINAL_HEIGHT_STORAGE_KEY = "agent-hub.terminalHeight";

export interface TerminalThemePalette {
  readonly background: string;
  readonly foreground: string;
  readonly cursor: string;
  readonly selectionBackground: string;
  readonly black: string;
  readonly brightBlack: string;
  readonly red: string;
  readonly brightRed: string;
  readonly green: string;
  readonly brightGreen: string;
  readonly yellow: string;
  readonly brightYellow: string;
  readonly blue: string;
  readonly brightBlue: string;
  readonly magenta: string;
  readonly brightMagenta: string;
  readonly cyan: string;
  readonly brightCyan: string;
  readonly white: string;
  readonly brightWhite: string;
}

/**
 * Postcondition: returns the warm-paper terminal ANSI palette where foreground, cursor, and all 16 ANSI colors meet WCAG AA (>= 4.5:1) contrast against --panel (#f7f4ed).
 */
export function terminalWarmTheme(): TerminalThemePalette {
  return {
    background: "#f7f4ed", foreground: "#1c1917", cursor: "#4a2e00", selectionBackground: "#d9cbb4",
    black: "#1c1917", brightBlack: "#6b635b", red: "#9c3b2e", brightRed: "#a84434",
    green: "#15733a", brightGreen: "#15803d", yellow: "#8a5200", brightYellow: "#945700",
    blue: "#1d5bbf", brightBlue: "#2563eb", magenta: "#7e22ce", brightMagenta: "#8b2fc9",
    cyan: "#0e7474", brightCyan: "#0f766e", white: "#5c544d", brightWhite: "#4a423b",
  };
}

export interface TerminalEligibilityInput {
  readonly routerActive: boolean;
  readonly pm: Pick<Pm, "id" | "archivedAt"> | null;
  readonly folders: readonly Pick<ProjectFolder, "id" | "path" | "isMain">[];
  readonly readOnly: boolean;
}

export interface TerminalTriggerState {
  readonly visible: boolean;
  readonly disabled: boolean;
  readonly expanded: boolean;
  readonly runningDot: boolean;
  readonly label: string;
}

export type TerminalViewPhase = "closed" | "connecting" | "running" | "exited" | "disconnected" | "error";

export interface TerminalPaneState {
  readonly open: boolean;
  readonly phase: TerminalViewPhase;
  readonly pmId: PmId | null;
  readonly terminalId: TerminalId | null;
  readonly folderId: number | null;
  readonly status: TerminalSessionStatus | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly closeReason: TerminalCloseReason | null;
  readonly errorMessage: string | null;
  readonly requestSeq: number;
}

export type TerminalUiEvent =
  | { readonly type: "open_requested"; readonly pmId: PmId; readonly folderId: number; readonly requestSeq: number }
  | { readonly type: "attaching"; readonly terminal: TerminalSessionSummary; readonly requestSeq: number }
  | { readonly type: "opened"; readonly terminal: TerminalSessionSummary; readonly requestSeq: number }
  | { readonly type: "open_failed"; readonly message: string; readonly requestSeq: number }
  | { readonly type: "hide" }
  | {
      readonly type: "exited";
      readonly terminalId: TerminalId;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly reason: TerminalCloseReason;
    }
  | { readonly type: "disconnected"; readonly terminalId: TerminalId; readonly message: string }
  | { readonly type: "ended"; readonly terminalId: TerminalId };

export const INITIAL_TERMINAL_PANE_STATE: TerminalPaneState = {
  open: false,
  phase: "closed",
  pmId: null,
  terminalId: null,
  folderId: null,
  status: null,
  exitCode: null,
  signal: null,
  closeReason: null,
  errorMessage: null,
  requestSeq: 0,
};

export interface TerminalPaneHeightInput {
  readonly preferredRem: number | null;
  readonly bodyHeightPx: number;
  readonly remPx: number;
  readonly dragged: boolean;
}

export interface TerminalPaneHeightBounds {
  readonly heightPx: number;
  readonly minHeightPx: number;
  readonly maxHeightPx: number;
}

export function isTerminalEligible(input: TerminalEligibilityInput): boolean {
  return !input.routerActive && input.pm !== null && input.pm.archivedAt == null && input.folders.length > 0;
}

export function terminalTriggerStateOf(input: TerminalEligibilityInput, { open, running }: { open: boolean; running: boolean }): TerminalTriggerState {
  return {
    visible: isTerminalEligible(input), disabled: input.readOnly, expanded: open, runningDot: running && !open,
    label: open ? "Hide terminal" : running ? "Open terminal (running)" : "Open terminal",
  };
}

export function clampTerminalPaneHeightPx({ preferredRem, bodyHeightPx, remPx, dragged }: TerminalPaneHeightInput): TerminalPaneHeightBounds {
  const maxHeightPx = Math.max(0, Math.min(bodyHeightPx - TERMINAL_CHAT_MIN_REM * remPx, TERMINAL_PANE_HEIGHT_REM.max * remPx, bodyHeightPx * TERMINAL_PANE_DRAG_MAX_RATIO));
  const minHeightPx = Math.min(maxHeightPx, TERMINAL_PANE_HEIGHT_REM.min * remPx);
  const preferred = (preferredRem ?? TERMINAL_PANE_HEIGHT_REM.default) * remPx;
  const cap = dragged ? maxHeightPx : bodyHeightPx * TERMINAL_PANE_DEFAULT_MAX_RATIO;
  return { heightPx: Math.min(maxHeightPx, Math.max(minHeightPx, Math.min(preferred, cap))), minHeightPx, maxHeightPx };
}

export function readTerminalPaneHeightRem(storage: Pick<Storage, "getItem"> | undefined): number | null {
  try {
    const value = storage?.getItem(TERMINAL_HEIGHT_STORAGE_KEY)?.trim();
    if (!value || !Number.isFinite(Number(value))) return null;
    return Math.min(TERMINAL_PANE_HEIGHT_REM.max, Math.max(TERMINAL_PANE_HEIGHT_REM.min, Number(value)));
  } catch {
    return null;
  }
}

export function reduceTerminalState(state: TerminalPaneState, event: TerminalUiEvent): TerminalPaneState {
  switch (event.type) {
    case "open_requested":
      return { ...INITIAL_TERMINAL_PANE_STATE, open: true, phase: "connecting", pmId: event.pmId, folderId: event.folderId, requestSeq: event.requestSeq };
    case "attaching":
    case "opened": {
      const t = event.terminal;
      if (event.requestSeq !== state.requestSeq || t.pmId !== state.pmId) return state;
      return { ...state, terminalId: t.id, folderId: t.folderId, phase: event.type === "attaching" || t.status === "starting" ? "connecting" : t.status,
        status: t.status, exitCode: t.exitCode, signal: t.signal, closeReason: t.closeReason, errorMessage: null };
    }
    case "open_failed":
      return event.requestSeq === state.requestSeq ? { ...state, phase: "error", errorMessage: event.message } : state;
    case "hide":
      return { ...state, open: false };
    case "exited":
      return event.terminalId === state.terminalId ? { ...state, phase: "exited", status: "exited", exitCode: event.exitCode, signal: event.signal, closeReason: event.reason } : state;
    case "ended":
      return event.terminalId === state.terminalId ? INITIAL_TERMINAL_PANE_STATE : state;
    case "disconnected":
      return event.terminalId === state.terminalId ? { ...state, phase: "disconnected", errorMessage: event.message } : state;
  }
}

export function shouldForwardEscapeToTerminal(input: { phase: TerminalViewPhase; focusInsideSurface: boolean }): boolean {
  return input.focusInsideSurface && (input.phase === "connecting" || input.phase === "running");
}

export function isTerminalToggleShortcut(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey"> & { code?: string; isComposing?: boolean }): boolean {
  return !event.isComposing && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && (event.key === "`" || event.code === "Backquote");
}
