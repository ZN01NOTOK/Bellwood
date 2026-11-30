// Invariant: terminal UI state correlates every event by server-issued terminalId and keeps ANSI colors >= 4.5:1 against --panel (#f7f4ed).
import type {
  Pm,
  PmId,
  ProjectFolder,
  TerminalCloseReason,
  TerminalId,
  TerminalSessionStatus,
  TerminalSessionSummary,
} from "../shared/index.ts";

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
  readonly running: boolean;
  readonly label: string;
}

export type TerminalViewPhase = "closed" | "connecting" | "running" | "exited" | "disconnected" | "error";

export interface TerminalDialogState {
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

export const INITIAL_TERMINAL_DIALOG_STATE: TerminalDialogState = {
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

/**
 * Postcondition: returns true only when viewing an unarchived PM outside Router that has at least one attached project folder.
 */
export function isTerminalEligible(input: TerminalEligibilityInput): boolean {
  throw new Error("Not implemented");
}

/**
 * Postcondition: computes trigger visibility, disabled state for offline remote computers, running-dot indicator, and accessible label.
 */
export function terminalTriggerStateOf(input: TerminalEligibilityInput, running: boolean): TerminalTriggerState {
  throw new Error("Not implemented");
}

/**
 * Precondition: state is the current TerminalDialogState and event is a typed UI or server event.
 * Postcondition: returns the next TerminalDialogState, ignoring stale responses whose requestSeq or terminalId does not match the active session.
 */
export function reduceTerminalState(state: TerminalDialogState, event: TerminalUiEvent): TerminalDialogState {
  throw new Error("Not implemented");
}

/**
 * Postcondition: returns true when Escape should be forwarded to the shell PTY rather than dismissing the floating dialog.
 */
export function shouldForwardEscapeToTerminal(input: {
  readonly phase: TerminalViewPhase;
  readonly focusInsideSurface: boolean;
}): boolean {
  throw new Error("Not implemented");
}

/**
 * Postcondition: returns true only for the Ctrl+` shortcut without Alt/Shift/Meta modifiers and outside IME composition.
 */
export function isTerminalToggleShortcut(event: {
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
