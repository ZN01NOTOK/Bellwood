// Invariant: terminal wire frames and dimensions are validated at this shared boundary before reaching any PTY or UI canvas.
import type { PmId } from "./domain.ts";

export type TerminalId = string;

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

export interface TerminalSessionSummary {
  readonly id: TerminalId;
  readonly pmId: PmId;
  readonly folderId: number;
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
  readonly folderId?: number;
  readonly cols?: number;
  readonly rows?: number;
  readonly clientId?: string;
}

export interface OpenTerminalResponse {
  readonly terminal: TerminalSessionSummary;
  readonly reused: boolean;
}

export interface ListTerminalsResponse {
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
      readonly terminalId: TerminalId;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly reason: TerminalCloseReason;
    }
  | { readonly type: "error"; readonly code: string; readonly message: string }
  | { readonly type: "pong" };

/**
 * Precondition: cols and rows are optional numbers from client or resize events.
 * Postcondition: returns integer dimensions clamped to [TERMINAL_COLS_MIN..TERMINAL_COLS_MAX] and [TERMINAL_ROWS_MIN..TERMINAL_ROWS_MAX], defaulting non-finite inputs to 80x24.
 */
export function clampTerminalDimensions(_cols?: number, _rows?: number): TerminalDimensions {
  throw new Error("Not implemented");
}

/**
 * Precondition: raw is a UTF-8 WebSocket text message received from a terminal client.
 * Postcondition: returns a validated TerminalClientFrame, or null when JSON is malformed, type is unknown, or input exceeds TERMINAL_WS_INPUT_MAX_BYTES.
 */
export function parseTerminalClientFrame(_raw: string): TerminalClientFrame | null {
  throw new Error("Not implemented");
}

/**
 * Precondition: frame is a well-formed TerminalServerFrame.
 * Postcondition: returns the compact JSON string sent over the terminal WebSocket.
 */
export function serializeTerminalServerFrame(_frame: TerminalServerFrame): string {
  throw new Error("Not implemented");
}

/**
 * Precondition: buffer holds the tail bytes of a UTF-8 terminal ring buffer that may start mid-codepoint after truncation.
 * Postcondition: drops leading UTF-8 continuation bytes (0x80..0xBF) when truncated and decodes valid UTF-8 text without introducing leading replacement noise.
 */
export function trimUtf8ReplayHead(_buffer: Uint8Array, _truncated: boolean): string {
  throw new Error("Not implemented");
}
