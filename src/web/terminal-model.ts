import type { QueryClient } from "@tanstack/react-query";
import {
  terminalTargetOf,
  type DeviceId,
  type Pm,
  type PmId,
  type ProjectFolder,
  type TerminalCloseReason,
  type TerminalId,
  type TerminalSessionStatus,
  type TerminalSessionSummary,
  type TerminalTarget,
} from "../shared/index.ts";
import { DARK_COLORS, SOLID_COLOR_TOKENS, type ResolvedTheme } from "../shared/ui-tokens.ts";

import { TERMINAL_CHAT_MIN_REM, TERMINAL_PANE_HEIGHT_REM, TERMINAL_PANE_DEFAULT_MAX_RATIO, TERMINAL_PANE_DRAG_MAX_RATIO } from "./limits.ts";
import { queryGenerationOf } from "./query-client.ts";

export const TERMINAL_HEIGHT_STORAGE_KEY = "agent-hub.terminalHeight";

export const projectTerminalKey = (device: DeviceId | null, pmId: PmId) =>
  ["project-terminal", device, pmId] as const;

export const projectTerminalGenId = (device: DeviceId | null, pmId: PmId) =>
  `project-terminal:${device ?? ""}:${pmId}`;

export async function invalidateProjectTerminal(qc: QueryClient, device: DeviceId | null, pmId: PmId): Promise<void> {
  const state = queryGenerationOf(qc, projectTerminalGenId(device, pmId));
  const next = Math.max(state.gen, state.latest) + 1;
  state.gen = next;
  state.latest = next;
  const filter = { queryKey: projectTerminalKey(device, pmId), exact: true };
  await qc.cancelQueries(filter);
  await qc.invalidateQueries(filter);
}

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

export function terminalThemeOf(theme: ResolvedTheme): TerminalThemePalette {
  if (theme === "dark") return {
    background: DARK_COLORS["--background"], foreground: DARK_COLORS["--foreground"],
    cursor: DARK_COLORS["--brand-ink"], selectionBackground: DARK_COLORS["--slot-hover"],
    black: "#8994a5", brightBlack: "#a2adbf", red: "#ff9787", brightRed: "#ffb6aa",
    green: "#66daa9", brightGreen: "#93f6c8", yellow: "#ffd07c", brightYellow: "#ffe09e",
    blue: "#87c3ff", brightBlue: "#b6dbff", magenta: "#dbacff", brightMagenta: "#efcaff",
    cyan: "#7cdde6", brightCyan: "#abf3ff", white: "#d8dee9", brightWhite: "#ffffff",
  };
  const colors = SOLID_COLOR_TOKENS;
  return {
    background: colors["--background"], foreground: colors["--foreground"], cursor: colors["--brand-ink"],
    selectionBackground: colors["--border-strong"],
    black: "#1c1917", brightBlack: "#6b635b", red: "#9c3b2e", brightRed: "#a84434",
    green: "#15733a", brightGreen: "#15803d", yellow: "#8a5200", brightYellow: "#945700",
    blue: "#1d5bbf", brightBlue: "#2563eb", magenta: "#7e22ce", brightMagenta: "#8b2fc9",
    cyan: "#0e7474", brightCyan: "#0f766e", white: "#5c544d", brightWhite: "#4a423b",
  };
}

export interface TerminalEligibilityInput {
  readonly routerActive: boolean;
  readonly pm: Pick<Pm, "id" | "archivedAt"> | null;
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
  readonly cleanupPending?: boolean;
  readonly cleanupFailed?: boolean;
  readonly design?: true;
  readonly open: boolean;
  readonly phase: TerminalViewPhase;
  readonly pmId: PmId | null;
  readonly terminalId: TerminalId | null;
  readonly target: TerminalTarget | null;
  readonly folderName: string | null;
  readonly cwd: string | null;
  readonly status: TerminalSessionStatus | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly closeReason: TerminalCloseReason | null;
  readonly errorMessage: string | null;
  readonly requestSeq: number;
}

export type TerminalHeaderModel =
  | { readonly kind: "label"; readonly label: string; readonly title: string | undefined }
  | {
      readonly kind: "select";
      readonly selectedKey: string;
      readonly options: readonly { readonly key: string; readonly label: string; readonly title?: string }[];
    };

export type TerminalUiEvent =
  | { readonly type: "open_requested"; readonly pmId: PmId; readonly target: TerminalTarget; readonly requestSeq: number; readonly design?: true }
  | { readonly type: "attaching"; readonly terminal: TerminalSessionSummary; readonly requestSeq: number }
  | { readonly type: "opened"; readonly terminal: TerminalSessionSummary; readonly requestSeq: number }
  | { readonly type: "open_failed"; readonly message: string; readonly requestSeq: number }
  | { readonly type: "hide" }
  | {
      readonly type: "exited";
      readonly cleanupPending?: boolean;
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
  target: null,
  folderName: null,
  cwd: null,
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
  return !input.routerActive && input.pm !== null && input.pm.archivedAt == null;
}

function folderLabelOf(folder: Pick<ProjectFolder, "path">): string {
  return folder.path.split(/[\\/]/).filter(Boolean).at(-1) ?? folder.path;
}

export function resolveNextTerminalTarget(
  folders: readonly Pick<ProjectFolder, "id" | "isMain">[],
  preferred?: TerminalTarget | null,
): TerminalTarget {
  if (preferred?.kind === "folder" && folders.some((f) => f.id === preferred.folderId)) return preferred;
  const main = folders.find((f) => f.isMain) ?? folders[0];
  return main ? { kind: "folder", folderId: main.id } : { kind: "home" };
}

export function terminalHeaderModel(state: TerminalPaneState, folders: readonly ProjectFolder[]): TerminalHeaderModel {
  if (state.target?.kind === "home") {
    const homeLabel = state.folderName || "~";
    const homeTitle = state.cwd ?? undefined;
    if ((state.phase === "connecting" || state.phase === "running") && folders.length > 0) {
      return {
        kind: "select",
        selectedKey: "home",
        options: [
          { key: "home", label: homeLabel, ...(homeTitle !== undefined ? { title: homeTitle } : {}) },
          ...folders.map((f) => ({ key: String(f.id), label: folderLabelOf(f), title: f.path })),
        ],
      };
    }
    return { kind: "label", label: homeLabel, title: homeTitle };
  }
  if (state.target?.kind === "folder") {
    const folderId = state.target.folderId;
    const current = folders.find((f) => f.id === folderId);
    if (folders.length > 1 && current) {
      return {
        kind: "select",
        selectedKey: String(current.id),
        options: folders.map((f) => ({ key: String(f.id), label: folderLabelOf(f), title: f.path })),
      };
    }
    if (current) return { kind: "label", label: folderLabelOf(current), title: current.path };
    if (state.folderName) return { kind: "label", label: state.folderName, title: state.cwd ?? undefined };
  }
  const fallback = folders.find((f) => f.isMain) ?? folders[0];
  if (fallback) return { kind: "label", label: state.folderName || folderLabelOf(fallback), title: state.cwd ?? fallback.path };
  return { kind: "label", label: state.folderName || "~", title: state.cwd ?? undefined };
}

export function terminalExitMessage(state: Pick<TerminalPaneState, "errorMessage" | "closeReason" | "exitCode">): string {
  if (state.errorMessage) return state.errorMessage;
  if (state.closeReason === "folder_detached") return "Project folder was detached";
  if (state.closeReason === "idle_timeout") return "Terminal closed after inactivity";
  if (state.closeReason === "daemon_shutdown") return "Daemon restarted";
  if (state.closeReason === "spawn_failed") return "Could not start shell";
  return state.exitCode === null ? "Shell exited" : `Shell exited with code ${state.exitCode}`;
}

export function terminalOpenErrorMessage(code: unknown, target: TerminalTarget): string {
  if (code === "busy") return "Too many active terminals";
  if (code === "not_found") return target.kind === "home" ? "Home directory unavailable" : "Project folder not found";
  if (code === "conflict") return "The project or terminal has changed";
  if (code === "network") return "Computer is offline";
  return "Could not open terminal";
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
      return {
        ...INITIAL_TERMINAL_PANE_STATE,
        design: event.design,
        open: true,
        phase: "connecting",
        pmId: event.pmId,
        target: event.target,
        folderName: event.target.kind === "home" ? "~" : null,
        requestSeq: event.requestSeq,
      };
    case "attaching":
    case "opened": {
      const t = event.terminal;
      if (event.requestSeq !== state.requestSeq || t.pmId !== state.pmId) return state;
      return {
        ...state,
        terminalId: t.id,
        target: terminalTargetOf(t),
        design: t.design,
        cleanupPending: t.cleanupPending,
        cleanupFailed: t.cleanupFailed,
        folderName: t.folderName,
        cwd: t.cwd,
        phase: event.type === "attaching" || t.status === "starting" ? "connecting" : t.status,
        status: t.status,
        exitCode: t.exitCode,
        signal: t.signal,
        closeReason: t.closeReason,
        errorMessage: null,
      };
    }
    case "open_failed":
      return event.requestSeq === state.requestSeq ? { ...state, phase: "error", errorMessage: event.message } : state;
    case "hide":
      return { ...state, open: false };
    case "exited":
      return event.terminalId === state.terminalId ? { ...state, phase: "exited", status: "exited", cleanupPending: event.cleanupPending,
        exitCode: event.exitCode, signal: event.signal, closeReason: event.reason } : state;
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
