// Invariant: terminal wire frames and dimensions are validated at this shared boundary before reaching any PTY or UI canvas.
import { TERMINAL_COLS_MAX, TERMINAL_COLS_MIN, TERMINAL_ROWS_MAX, TERMINAL_ROWS_MIN, TERMINAL_WS_FRAME_MAX_BYTES, TERMINAL_WS_INPUT_MAX_BYTES } from "./limits.ts";
import type { PmId, ProjectFolderId } from "./domain.ts";
export { DESIGN } from "../vendors/claude/design.ts";

export type TerminalId = string;

export type TerminalTarget =
  | { readonly kind: "folder"; readonly folderId: ProjectFolderId }
  | { readonly kind: "home" };

export const TERMINAL_STATUSES = ["starting", "running", "exited"] as const;
export type TerminalSessionStatus = (typeof TERMINAL_STATUSES)[number];

export type TerminalCloseReason =
  | "process_exited"
  | "user_ended"
  | "idle_timeout"
  | "pm_archived"
  | "folder_detached"
  | "daemon_shutdown"
  | "spawn_failed";

export interface TerminalDimensions {
  readonly cols: number;
  readonly rows: number;
}

export interface DesignTarget {
  readonly bootId: string;
  readonly pmId: PmId;
  readonly folderId: ProjectFolderId;
  readonly key: string;
}

export interface TerminalSessionSummary {
  readonly designTarget?: DesignTarget;
  readonly cleanupFailed?: boolean;
  readonly cleanupPending?: boolean;
  readonly design?: true;
  readonly id: TerminalId;
  readonly pmId: PmId;
  readonly folderId: ProjectFolderId | null;
  readonly folderName: string;
  readonly cwd: string;
  readonly status: TerminalSessionStatus;
  readonly cols: number;
  readonly rows: number;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly closeReason: TerminalCloseReason | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly exitedAt: number | null;
}

export interface OpenTerminalRequest {
  readonly design?: true;
  readonly folderId?: ProjectFolderId | null;
  readonly cols?: number;
  readonly rows?: number;
  readonly clientId?: string;
}

export function terminalTargetOf(summary: Pick<TerminalSessionSummary, "folderId">): TerminalTarget {
  return summary.folderId === null ? { kind: "home" } : { kind: "folder", folderId: summary.folderId };
}

export function sameTerminalTarget(a: TerminalTarget, b: TerminalTarget): boolean {
  return a.kind === "home" ? b.kind === "home" : b.kind === "folder" && a.folderId === b.folderId;
}

export interface OpenTerminalResponse {
  readonly terminal: TerminalSessionSummary;
  readonly reused: boolean;
}

export interface ListTerminalsResponse {
  readonly recovering?: boolean;
  readonly bootId?: string;
  readonly receiptId?: TerminalId | null;
  readonly designAvailable?: boolean;
  readonly terminals: readonly TerminalSessionSummary[];
}

export type TerminalClientFrame =
  | { readonly type: "input"; readonly data: string }
  | { readonly type: "resize"; readonly cols: number; readonly rows: number }
  | { readonly type: "ping" };

export type TerminalServerFrame =
  | { readonly type: "ready"; readonly terminal: TerminalSessionSummary; readonly replay: string }
  | { readonly type: "output"; readonly data: string }
  | {
      readonly type: "exited";
      readonly cleanupPending?: boolean;
      readonly terminalId: TerminalId;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly reason: TerminalCloseReason;
    }
  | { readonly type: "error"; readonly code: string; readonly message: string }
  | { readonly type: "pong" };

export function clampTerminalDimensions(cols?: number, rows?: number): TerminalDimensions {
  const clamp = (n: number | undefined, fallback: number, min: number, max: number) =>
    typeof n === "number" && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
  return { cols: clamp(cols, 80, TERMINAL_COLS_MIN, TERMINAL_COLS_MAX), rows: clamp(rows, 24, TERMINAL_ROWS_MIN, TERMINAL_ROWS_MAX) };
}

export function parseTerminalClientFrame(raw: string): TerminalClientFrame | null {
  if (raw.length > TERMINAL_WS_FRAME_MAX_BYTES) return null;
  try {
    const frame = JSON.parse(raw);
    if (frame?.type === "ping") return { type: "ping" };
    if (frame?.type === "resize" && typeof frame.cols === "number" && typeof frame.rows === "number") {
      return { type: "resize", ...clampTerminalDimensions(frame.cols, frame.rows) };
    }
    if (frame?.type === "input" && typeof frame.data === "string" && new TextEncoder().encode(frame.data).length <= TERMINAL_WS_INPUT_MAX_BYTES) {
      return { type: "input", data: frame.data };
    }
  } catch {
    return null;
  }
  return null;
}

export function serializeTerminalServerFrame(frame: TerminalServerFrame): string {
  return JSON.stringify(frame);
}

export function trimUtf8ReplayHead(buffer: Uint8Array, truncated: boolean): string {
  let start = 0;
  while (truncated && start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
  return new TextDecoder().decode(buffer.subarray(start));
}
