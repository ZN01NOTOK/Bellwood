import { tmpdir } from "node:os";
import { truncateChars, type AgentSessionRow, type SessionId } from "../../shared/domain.ts";
import type { DriverEvent } from "../../shared/driver.ts";
import { TURN_TOOLS_MAX_PER_SESSION, TURN_TOOL_TARGET_MAX_CHARS } from "../../shared/limits.ts";
import { describeStep, filePathOf, pickStepInput, toolCategory } from "../../shared/step-labels.ts";
import type { TurnId } from "../../shared/turn.ts";
import { countOutputRows, type LedgerContext, type Pending } from "./context.ts";
import { storedStepSummary } from "./steps.ts";
import { displayInput, oneLine, stepOfTool } from "./tool-summary.ts";

export type TurnToolStatus = "pending" | "running" | "done" | "unconfirmed";

export interface TurnToolRecord {
  readonly turnId: TurnId;
  readonly toolUseId: string;
  readonly name: string;
  readonly summary: string | null;
  readonly target: string | null;
  readonly status: TurnToolStatus;
  readonly recordedAt: number;
  readonly startedAt: number | null;
  readonly endedAt: number | null;
}

export type ToolEvent = Extract<DriverEvent, { type: "agent.tool" | "agent.tool_running" | "agent.tool_result" }>;

export interface LedgerTurnTools {
  afterDriverEvent(p: Pending, session: AgentSessionRow, runningTurnId: TurnId | null, event: ToolEvent): void;
  closeOpen(turnId: TurnId, at: number): void;
  trimSession(sessionId: SessionId): void;
  count(turnId: TurnId): number;
  lastActivityAt(turnId: TurnId): number | null;
  openToolsOf(turnId: TurnId): TurnToolRecord[];
  toolsOf(turnId: TurnId): TurnToolRecord[];
  sessionTools(sessionId: SessionId): TurnToolRecord[];
}

const COLUMNS = `tt.turn_id AS turnId, tt.tool_use_id AS toolUseId, tt.name, tt.summary, tt.target, tt.status,
  tt.recorded_at AS recordedAt, tt.started_at AS startedAt, tt.ended_at AS endedAt`;
const OPEN = "status IN ('pending', 'running')";
const PATH_KEYS = ["file_path", "notebook_path", "AbsolutePath", "TargetFile", "Path"];
const ARG_KEYS = ["command", "CommandLine", "pattern", "url", "query", "path", "SearchPath", "description", "prompt"];
const SKIPPED_TARGET_SEGMENTS = new Set([".git", "node_modules"]);

type CanonicalPath =
  | { readonly kind: "relative"; readonly segments: readonly string[] }
  | { readonly kind: "posix"; readonly segments: readonly string[] }
  | { readonly kind: "drive"; readonly drive: string; readonly segments: readonly string[] }
  | { readonly kind: "unc"; readonly share: string; readonly segments: readonly string[] };

function resolveSegments(parts: readonly string[]): string[] | null {
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out;
}

function normalizePosixSegments(segments: readonly string[]): readonly string[] {
  // On macOS, /tmp and /var symlink to /private/tmp and /private/var; align both for root matching.
  if (segments.length >= 2 && segments[0] === "private" && (segments[1] === "tmp" || segments[1] === "var")) {
    return segments.slice(1);
  }
  return segments;
}

function parseCanonicalPath(raw: string): CanonicalPath | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes("\0")) return null;
  const slash = trimmed.replaceAll("\\", "/");
  if (/^[A-Za-z]:/.test(slash)) {
    if (slash.length > 2 && slash[2] !== "/") return null;
    const segments = resolveSegments(slash.slice(2).split("/"));
    if (segments === null) return null;
    return { kind: "drive", drive: slash[0]!.toLowerCase(), segments };
  }
  if (slash.startsWith("//")) {
    const parts = slash.slice(2).split("/");
    const host = parts[0];
    const share = parts[1];
    if (!host || !share) return null;
    const segments = resolveSegments(parts.slice(2));
    if (segments === null) return null;
    return { kind: "unc", share: `${host.toLowerCase()}/${share.toLowerCase()}`, segments };
  }
  if (slash.startsWith("/")) {
    const segments = resolveSegments(slash.split("/"));
    if (segments === null) return null;
    return { kind: "posix", segments: normalizePosixSegments(segments) };
  }
  const segments = resolveSegments(slash.split("/"));
  if (segments === null) return null;
  return { kind: "relative", segments };
}

function samePath(a: CanonicalPath, b: CanonicalPath): boolean {
  if (a.kind !== b.kind || a.segments.length !== b.segments.length) return false;
  if (a.kind === "drive" && b.kind === "drive") {
    return a.drive === b.drive && a.segments.every((seg, i) => seg.toLowerCase() === b.segments[i]!.toLowerCase());
  }
  if (a.kind === "unc" && b.kind === "unc") {
    return a.share === b.share && a.segments.every((seg, i) => seg.toLowerCase() === b.segments[i]!.toLowerCase());
  }
  return a.segments.every((seg, i) => seg === b.segments[i]);
}

function bareTempRoots(): CanonicalPath[] {
  const candidates = ["/tmp", "/private/tmp", "/var/tmp", "C:/Windows/Temp", "C:/Temp", tmpdir()];
  const parsed: CanonicalPath[] = [];
  for (const c of candidates) {
    const p = parseCanonicalPath(c);
    if (p !== null && p.kind !== "relative") parsed.push(p);
  }
  return parsed;
}

function relativeUnderRoot(target: CanonicalPath, root: CanonicalPath): readonly string[] | null {
  if (target.kind !== root.kind || target.kind === "relative") return null;
  if (target.segments.length <= root.segments.length) return null;
  if (target.kind === "drive" && root.kind === "drive") {
    if (target.drive !== root.drive) return null;
    for (let i = 0; i < root.segments.length; i++) {
      if (target.segments[i]!.toLowerCase() !== root.segments[i]!.toLowerCase()) return null;
    }
    return target.segments.slice(root.segments.length);
  }
  if (target.kind === "unc" && root.kind === "unc") {
    if (target.share !== root.share) return null;
    for (let i = 0; i < root.segments.length; i++) {
      if (target.segments[i]!.toLowerCase() !== root.segments[i]!.toLowerCase()) return null;
    }
    return target.segments.slice(root.segments.length);
  }
  for (let i = 0; i < root.segments.length; i++) {
    if (target.segments[i] !== root.segments[i]) return null;
  }
  return target.segments.slice(root.segments.length);
}

export function normalizeTurnToolTarget(rawPath: string | undefined, roots: readonly string[]): string | null {
  if (rawPath === undefined) return null;
  const parsed = parseCanonicalPath(rawPath);
  if (parsed === null) return null;

  const tempRoots = bareTempRoots();
  const validRoots: CanonicalPath[] = [];
  let sawBareTempRoot = false;
  for (const rawRoot of roots) {
    const parsedRoot = parseCanonicalPath(rawRoot);
    if (parsedRoot === null || parsedRoot.kind === "relative") continue;
    if (tempRoots.some((tmp) => samePath(parsedRoot, tmp))) {
      sawBareTempRoot = true;
      continue;
    }
    validRoots.push(parsedRoot);
  }

  let relSegments: readonly string[] | null = null;
  if (parsed.kind === "relative") {
    if (sawBareTempRoot && validRoots.length === 0) return null;
    relSegments = parsed.segments;
  } else {
    for (const root of validRoots) {
      const rel = relativeUnderRoot(parsed, root);
      if (rel !== null) {
        relSegments = rel;
        break;
      }
    }
  }

  if (relSegments === null || relSegments.length === 0) return null;
  if (relSegments.some((seg) => SKIPPED_TARGET_SEGMENTS.has(seg.toLowerCase()))) return null;
  return truncateChars(relSegments.join("/"), TURN_TOOL_TARGET_MAX_CHARS);
}

function toolLine(name: string, input: unknown): string {
  const valueOf = (key: string): unknown => input !== null && typeof input === "object" && !Array.isArray(input)
    ? Object.getOwnPropertyDescriptor(input, key)?.value : undefined;
  const label = describeStep(stepOfTool(name, input));
  if (PATH_KEYS.some((key) => {
    const value = valueOf(key);
    return typeof value === "string" && oneLine(value) !== "";
  })) return label;
  for (const key of ARG_KEYS) {
    const value = valueOf(key);
    if (typeof value === "string" && oneLine(value) !== "") return `${label}: ${oneLine(value)}`;
  }
  return label;
}

export function createLedgerTurnTools({ db }: LedgerContext): LedgerTurnTools {
  const extractTarget = (session: AgentSessionRow, name: string, input: unknown): string | null => {
    const category = toolCategory(name);
    if (category !== "read" && category !== "edit") return null;
    const rawPath = filePathOf(pickStepInput(input));
    if (rawPath === undefined) return null;
    const direct = normalizeTurnToolTarget(rawPath, [session.cwd]);
    if (direct !== null || session.conversationId === null) return direct;
    const mainFolder = db.get<{ path: string }>(
      `SELECT pf.path
         FROM conversations c
         JOIN project_folders pf ON pf.project_id = c.project_id AND pf.is_main = 1 AND pf.removed_at IS NULL
        WHERE c.id = ? LIMIT 1`,
      session.conversationId,
    )?.path;
    return mainFolder !== undefined && mainFolder !== session.cwd
      ? normalizeTurnToolTarget(rawPath, [mainFolder])
      : null;
  };

  return {
    afterDriverEvent(p, session, runningTurnId, event) {
      if (event.parentToolUseId !== undefined) return;
      if (event.type === "agent.tool_result") {
        if (event.toolUseIds.length === 0) return;
        const { changes } = db.run(
          `UPDATE turn_tools SET status = 'done', ended_at = ?
           WHERE status <> 'done'
             AND EXISTS (SELECT 1 FROM turns WHERE id = turn_tools.turn_id AND session_id = ?)
             AND tool_use_id IN (SELECT value FROM json_each(?))`,
          event.at, session.id, JSON.stringify(event.toolUseIds),
        );
        countOutputRows(p, changes);
        return;
      }
      if (event.type === "agent.tool_running") {
        const { changes } = db.run(
          `UPDATE turn_tools SET status = 'running', started_at = ?
           WHERE EXISTS (SELECT 1 FROM turns WHERE id = turn_tools.turn_id AND session_id = ?)
             AND tool_use_id = ? AND status = 'pending'`,
          event.startedAt ?? event.at, session.id, event.toolUseId,
        );
        countOutputRows(p, changes);
        return;
      }
      if (runningTurnId === null) return;
      const target = extractTarget(session, event.name, event.input);
      const { changes } = db.run(
        `INSERT INTO turn_tools (turn_id, tool_use_id, name, summary, target, status, recorded_at, started_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM turn_tools tt JOIN turns t ON t.id = tt.turn_id
           WHERE t.session_id = ? AND tt.tool_use_id = ?
         )`,
        runningTurnId, event.toolUseId, event.name, storedStepSummary(toolLine(event.name, displayInput(session.vendor, event.input))), target,
        event.pending ? "pending" : "running", event.at, event.pending ? null : event.startedAt ?? event.at,
        session.id, event.toolUseId,
      );
      countOutputRows(p, changes);
    },
    closeOpen(turnId, at) {
      db.run(`UPDATE turn_tools SET status = 'unconfirmed', ended_at = ? WHERE turn_id = ? AND ${OPEN}`, at, turnId);
    },
    trimSession(sessionId) {
      db.run(
        `DELETE FROM turn_tools WHERE rowid IN (
           SELECT tt.rowid FROM turns t JOIN turn_tools tt ON tt.turn_id = t.id
           WHERE t.session_id = ? AND t.status = 'ended'
           ORDER BY t.id DESC, tt.rowid DESC LIMIT -1 OFFSET ?
         )`,
        sessionId, TURN_TOOLS_MAX_PER_SESSION,
      );
    },
    count: (id) => db.get<{ n: number }>("SELECT count(*) AS n FROM turn_tools WHERE turn_id = ?", id)?.n ?? 0,
    lastActivityAt: (id) => db.get<{ at: number | null }>(
      "SELECT max(max(recorded_at, coalesce(started_at, recorded_at), coalesce(ended_at, recorded_at))) AS at FROM turn_tools WHERE turn_id = ?", id,
    )?.at ?? null,
    openToolsOf: (id) => db.all<TurnToolRecord>(
      `SELECT ${COLUMNS} FROM turn_tools tt WHERE tt.turn_id = ? AND ${OPEN} ORDER BY tt.rowid DESC LIMIT ?`,
      id, TURN_TOOLS_MAX_PER_SESSION,
    ).reverse(),
    toolsOf: (id) => db.all<TurnToolRecord>(
      `SELECT ${COLUMNS} FROM turn_tools tt WHERE tt.turn_id = ? ORDER BY tt.rowid DESC LIMIT ?`,
      id, TURN_TOOLS_MAX_PER_SESSION,
    ).reverse(),
    sessionTools: (id) => db.all<TurnToolRecord>(
      `SELECT ${COLUMNS} FROM turns t JOIN turn_tools tt ON tt.turn_id = t.id WHERE t.session_id = ?
       ORDER BY t.id DESC, tt.rowid DESC LIMIT ?`, id, TURN_TOOLS_MAX_PER_SESSION,
    ).reverse(),
  };
}
