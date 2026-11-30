// Invariant: terminal UI state correlates every event by server-issued terminalId, clamps desktop bottom-pane height across all four UI scales down to 560px windows, and keeps ANSI colors >= 4.5:1 against --panel (#f7f4ed).
import type {
  Pm,
  PmId,
  ProjectFolder,
  TerminalCloseReason,
  TerminalId,
  TerminalSessionStatus,
  TerminalSessionSummary,
} from "../shared/index.ts";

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
  throw new Error("Not implemented");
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

/**
 * Postcondition: returns true only when viewing an unarchived PM outside Router that has at least one attached project folder.
 */
export function isTerminalEligible(_input: TerminalEligibilityInput): boolean {
  throw new Error("Not implemented");
}

/**
 * Postcondition: computes trigger visibility, disabled state for offline remote computers, expanded state, collapsed background running-dot indicator, and accessible label.
 */
export function terminalTriggerStateOf(
  _input: TerminalEligibilityInput,
  _options: { readonly open: boolean; readonly running: boolean },
): TerminalTriggerState {
  throw new Error("Not implemented");
}

/**
 * Precondition: bodyHeightPx and remPx are positive finite viewport measurements.
 * Postcondition: clamps the desktop bottom terminal pane height and drag bounds to TERMINAL_PANE_HEIGHT_REM, TERMINAL_CHAT_MIN_REM, TERMINAL_PANE_DEFAULT_MAX_RATIO (initial open), and TERMINAL_PANE_DRAG_MAX_RATIO (user drag) so upper chat and terminal stay readable across all four UI scales down to 560px windows.
 */
export function clampTerminalPaneHeightPx(_input: TerminalPaneHeightInput): TerminalPaneHeightBounds {
  throw new Error("Not implemented");
}

/**
 * Postcondition: parses a persisted rem height from storage clamped to TERMINAL_PANE_HEIGHT_REM, returning null when missing, corrupt, non-finite, or storage throws.
 */
export function readTerminalPaneHeightRem(_storage: Pick<Storage, "getItem"> | undefined): number | null {
  throw new Error("Not implemented");
}

/**
 * Precondition: state is the current TerminalPaneState and event is a typed UI or server event.
 * Postcondition: returns the next TerminalPaneState, ignoring stale responses whose requestSeq or terminalId does not match the active session.
 */
export function reduceTerminalState(_state: TerminalPaneState, _event: TerminalUiEvent): TerminalPaneState {
  throw new Error("Not implemented");
}

/**
 * Postcondition: returns true when Escape should be forwarded to the running shell PTY instead of triggering chat stop/rewind or dismissing a sheet.
 */
export function shouldForwardEscapeToTerminal(_input: {
  readonly phase: TerminalViewPhase;
  readonly focusInsideSurface: boolean;
}): boolean {
  throw new Error("Not implemented");
}

/**
 * Postcondition: returns true only for the Ctrl+` shortcut without Alt/Shift/Meta modifiers and outside IME composition.
 */
export function isTerminalToggleShortcut(_event: {
  readonly key: string;
  readonly code?: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly isComposing?: boolean;
}): boolean {
  throw new Error("Not implemented");
}
