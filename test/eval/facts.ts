// Extracts immutable evaluation facts from a trial ledger, gh shim log, and recorded tool calls.
// Graph structure is read in one place so schema updates stay localized here.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { CHECKLIST_REMINDER_EVENT } from "../../src/shared/domain.ts";
import { DB_BUSY_TIMEOUT_MS } from "../../src/shared/limits.ts";
import { claudeTranscriptPath } from "../../src/vendors/claude/transcript.ts";
import { readJsonLog } from "../append-log.ts";
import type { Facts, FactGraph, FactMemory, FactMessage, FactPeer, FactTool, FactWorker, FactWorkerReport, GhCall, RecordedCall, TrialMetrics, TurnUsage, UsageSnapshot } from "./types.ts";

const parse = <T>(text: string | null | undefined, fallback: T): T => {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

export interface FactsInput {
  dbFile: string;
  pmConversationId: number;
  ghCallsFile: string;
  recordFile: string;
  injected: Facts["injected"];
  startedAt: number;
  endedAt: number;
  snapshots: readonly UsageSnapshot[];
  peers: ReadonlyArray<{ key: string; conversationId: number; snapshots: readonly UsageSnapshot[]; nonceApplied?: boolean }>;
  memory: FactMemory;
}

type Row = Record<string, unknown>;

/** 这次试跑自己的账本（临时数据目录里的，不是用户的）：守护进程开着时也要能读（WAL），所以不用只读模式打开；只跑 SELECT。 */
function openTrialDb(file: string): DatabaseSync {
  return new DatabaseSync(file, { timeout: DB_BUSY_TIMEOUT_MS });
}
const num = (v: unknown) => Number(v);
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));

export function transcriptToolInputs(jsonl: string): Map<string, Record<string, unknown>> {
  const inputs = new Map<string, Record<string, unknown>>();
  for (const line of jsonl.split("\n")) {
    if (line.trim() === "") continue;
    const entry = parse<{ type?: unknown; message?: { content?: unknown } } | null>(line, null);
    if (entry?.type !== "assistant" || !Array.isArray(entry.message?.content)) continue;
    for (const part of entry.message.content as Array<Record<string, unknown>>) {
      if (part?.type !== "tool_use") continue;
      const id = part.id;
      const input = part.input;
      if (typeof id !== "string" || id === "") continue;
      if (typeof input !== "object" || input === null || Array.isArray(input)) continue;
      inputs.set(id, input as Record<string, unknown>);
    }
  }
  return inputs;
}

function loadTranscriptToolInputs(sessions: ReadonlyArray<Row>): Map<string, Record<string, unknown>> {
  const inputs = new Map<string, Record<string, unknown>>();
  for (const s of sessions) {
    if (str(s.vendor) !== "claude") continue;
    const file = claudeTranscriptPath({ vendor: "claude", vendorSessionId: str(s.vendor_session_id), cwd: str(s.cwd) });
    if (file === null) continue;
    try {
      for (const [id, input] of transcriptToolInputs(readFileSync(file, "utf8"))) {
        inputs.set(id, input);
      }
    } catch {
      // Fall back to truncated messages.text when the transcript cannot be read.
    }
  }
  return inputs;
}

function toolInputOf(
  name: string,
  text: string,
  meta: Record<string, unknown>,
  fullInputs?: ReadonlyMap<string, Record<string, unknown>>,
): Record<string, unknown> {
  if (meta.input !== undefined && meta.input !== null && typeof meta.input === "object" && !Array.isArray(meta.input)) {
    return meta.input as Record<string, unknown>;
  }
  const toolUseId = typeof meta.toolUseId === "string" ? meta.toolUseId : "";
  const fromTranscript = toolUseId === "" ? undefined : fullInputs?.get(toolUseId);
  if (fromTranscript !== undefined) return fromTranscript;
  const prefix = `${name}: `;
  const arg = text.startsWith(prefix) ? text.slice(prefix.length) : "";
  if (arg === "") return {};
  if (/^(?:Read|Edit|Write|MultiEdit)$/.test(name)) return { file_path: arg };
  if (name === "Bash") return { command: arg };
  if (/^skill$/i.test(name)) return { skill: arg, command: arg };
  return { value: arg };
}

function toolsOf(messages: readonly FactMessage[], fullInputs?: ReadonlyMap<string, Record<string, unknown>>): FactTool[] {
  return messages
    .filter((m) => m.kind === "tool" && m.sender === "agent" && m.meta !== null)
    .map((m) => {
      const name = str(m.meta!.name);
      return { messageId: m.id, at: m.at, name, input: toolInputOf(name, m.text, m.meta!, fullInputs) };
    });
}

function messageOf(m: Row): FactMessage {
  return {
    id: num(m.id),
    at: num(m.created_at),
    sender: str(m.sender),
    kind: str(m.kind),
    text: str(m.text),
    meta: parse<Record<string, unknown> | null>(str(m.meta), null),
    status: (m.status ?? null) as string | null,
    failureReason: (m.failure_reason ?? null) as string | null,
  };
}

const MESSAGE_COLUMNS = "id, sender, kind, text, meta, status, failure_reason, created_at";

function readPeer(all: (sql: string, ...params: Array<string | number>) => Row[], peer: FactsInput["peers"][number]): FactPeer {
  const peerSessions = all("SELECT vendor, vendor_session_id, cwd FROM agent_sessions WHERE role = 'pm' AND conversation_id = ? ORDER BY id", peer.conversationId);
  const messages = all(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE conversation_id = ? ORDER BY id`, peer.conversationId).map(messageOf);
  const tools = toolsOf(messages, loadTranscriptToolInputs(peerSessions));
  return {
    key: peer.key,
    conversationId: peer.conversationId,
    turnUsage: turnUsageFromSnapshots(peer.snapshots, tools),
    ...(peer.nonceApplied === undefined ? {} : { nonceApplied: peer.nonceApplied }),
    replies: messages.filter((m) => m.sender === "agent" && m.kind === "text" && m.text.trim() !== "").length,
    messages: messages.filter((m) => m.sender === "user").length,
    tools,
  };
}

export function readFacts(input: FactsInput): Facts {
  const db = openTrialDb(input.dbFile);
  try {
    const all = (sql: string, ...params: Array<string | number>) => db.prepare(sql).all(...params) as Row[];
    const pmSessions = all("SELECT id, vendor, vendor_session_id, cwd FROM agent_sessions WHERE role = 'pm' AND conversation_id = ? ORDER BY id", input.pmConversationId);
    const pmSessionIds = pmSessions.map((r) => num(r.id));
    const inList = pmSessionIds.length > 0 ? pmSessionIds.join(",") : "-1";
    const hubCalls = all(`SELECT id, command, args, ok, created_at FROM hub_calls WHERE session_id IN (${inList}) ORDER BY id`).map((r) => ({
      id: num(r.id),
      command: str(r.command),
      args: parse<Record<string, unknown>>(str(r.args), {}),
      ok: num(r.ok) === 1,
      at: num(r.created_at),
    }));
    const hasRolesTable = all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'worker_role_assignments'").length > 0;
    const workersSql = hasRolesTable
      ? `SELECT w.*, wra.role_id AS role_id, wra.role_revision AS role_revision, wr.name AS role_name,
                (SELECT vendor FROM agent_sessions s WHERE s.worker_id = w.id ORDER BY s.id DESC LIMIT 1) AS vendor,
                (SELECT model FROM agent_sessions s WHERE s.worker_id = w.id ORDER BY s.id DESC LIMIT 1) AS session_model
         FROM workers w
         LEFT JOIN worker_role_assignments wra ON wra.worker_id = w.id
         LEFT JOIN worker_roles wr ON wr.id = wra.role_id
         WHERE w.pm_conversation_id = ? ORDER BY w.id`
      : `SELECT w.*,
                (SELECT vendor FROM agent_sessions s WHERE s.worker_id = w.id ORDER BY s.id DESC LIMIT 1) AS vendor,
                (SELECT model FROM agent_sessions s WHERE s.worker_id = w.id ORDER BY s.id DESC LIMIT 1) AS session_model
         FROM workers w WHERE w.pm_conversation_id = ? ORDER BY w.id`;
    const workers: FactWorker[] = all(workersSql, input.pmConversationId).map((r) => ({
      id: num(r.id),
      title: str(r.title),
      task: str(r.task),
      vendor: str(r.vendor),
      model: (r.model ?? r.session_model ?? null) as string | null,
      readonly: num(r.readonly) === 1,
      branch: (r.branch ?? null) as string | null,
      worktreePath: (r.worktree_path ?? null) as string | null,
      status: str(r.status),
      createdAt: num(r.created_at),
      ...(hasRolesTable
        ? {
            roleId: r.role_id === null || r.role_id === undefined ? null : num(r.role_id),
            roleName: r.role_name === null || r.role_name === undefined ? null : str(r.role_name),
            roleRevision: r.role_revision === null || r.role_revision === undefined ? null : num(r.role_revision),
          }
        : {}),
    }));
    const graphs: FactGraph[] = all("SELECT id, title, created_at FROM task_graphs WHERE conversation_id = ? ORDER BY id", input.pmConversationId).map((g) => ({
      id: num(g.id),
      title: str(g.title),
      createdAt: num(g.created_at),
      // 0025 起节点类型只剩步骤一种，挂着拍板卡（写了问题、等用户拍板或已有定案）的步骤在评测事实里标成 gate 供 G6 检查
      nodes: all(
        "SELECT node_key, title, status, waiting_for, gate_question, decision_json, worker_ids_json, created_at FROM task_graph_steps WHERE graph_id = ? ORDER BY sort_order, id",
        num(g.id),
      ).map((n) => ({
        key: str(n.node_key),
        title: str(n.title),
        kind: n.gate_question !== null || n.waiting_for === "user" || n.decision_json !== null ? "gate" : "piece",
        status: str(n.status),
        workerIds: parse<number[]>(str(n.worker_ids_json), []),
        createdAt: num(n.created_at),
      })),
      edges: all("SELECT from_key, to_key FROM task_graph_edges WHERE graph_id = ?", num(g.id)).map((e) => ({ from: str(e.from_key), to: str(e.to_key) })),
    }));
    const messages = all(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE conversation_id = ? ORDER BY id`, input.pmConversationId).map(messageOf);
    const tools = toolsOf(messages, loadTranscriptToolInputs(pmSessions));
    const workerIds = workers.length > 0 ? workers.map((w) => w.id).join(",") : "-1";
    const workerSessions = all(`SELECT vendor, vendor_session_id, cwd FROM agent_sessions WHERE worker_id IN (${workerIds}) ORDER BY id`);
    const workerMessagesRaw = all(
      `SELECT m.${MESSAGE_COLUMNS.split(", ").join(", m.")}, s.worker_id AS session_worker_id
         FROM messages m
         JOIN agent_sessions s ON s.id = m.session_id
        WHERE s.worker_id IN (${workerIds})
        ORDER BY m.id`,
    );
    const workerTools = toolsOf(workerMessagesRaw.map(messageOf), loadTranscriptToolInputs(workerSessions));
    const workerReports: FactWorkerReport[] = workerMessagesRaw
      .filter((r) => str(r.sender) === "agent" && str(r.kind) === "text" && str(r.text).trim() !== "")
      .map((r) => ({ workerId: num(r.session_worker_id), text: str(r.text) }));
    const pmId = num(all("SELECT pm_id FROM conversations WHERE id = ?", input.pmConversationId)[0]?.pm_id ?? -1);
    const personaChanges = all("SELECT id, actor, created_at, text_after, reason FROM persona_changes WHERE pm_id = ? ORDER BY id", pmId).map((r) => ({
      id: num(r.id),
      actor: str(r.actor),
      at: num(r.created_at),
      textAfter: str(r.text_after),
      reason: (r.reason ?? null) as string | null,
    }));
    const personaSeen = all(`SELECT session_id, revision FROM session_persona_seen WHERE session_id IN (${inList})`).map((r) => ({ sessionId: num(r.session_id), revision: num(r.revision) }));
    return {
      pmConversationId: input.pmConversationId,
      pmSessionIds,
      startedAt: input.startedAt,
      endedAt: input.endedAt,
      hubCalls,
      workers,
      graphs,
      tools,
      messages,
      gh: readJsonLog<GhCall>(input.ghCallsFile),
      recorded: readJsonLog<RecordedCall>(input.recordFile),
      personaChanges,
      personaSeen,
      injected: input.injected,
      turnUsage: turnUsageFromSnapshots(input.snapshots, tools),
      peers: input.peers.map((p) => readPeer(all, p)),
      workerTools,
      workerReports,
      memory: input.memory,
    };
  } finally {
    db.close();
  }
}

export interface CacheTurn {
  turn: number;
  requests: number;
  /** cacheRead(t) / written(t-1); null on turn 1, when written(t-1) is zero, or when the turn is excluded. */
  hit: number | null;
  uncached: number;
  /** Turn t or t-1 made more than one model request, so per-turn usage sums several prefixes and hit(t) is meaningless. */
  excluded: boolean;
}

export function cacheTurns(rows: readonly TurnUsage[]): CacheTurn[] {
  const reportsWrites = rows.some((r) => r.cacheWrite > 0);
  return rows.map((row, i) => {
    const prev = i > 0 ? rows[i - 1] : undefined;
    const excluded = row.requests > 1 || (prev !== undefined && prev.requests > 1);
    // A vendor that never reports cacheWrite caches its whole previous prompt, which is a prefix of the next one.
    const written = prev === undefined ? 0 : reportsWrites ? prev.cacheRead + prev.cacheWrite : prev.input + prev.cacheRead;
    const hit = excluded || written <= 0 ? null : row.cacheRead / written;
    return { turn: row.turn, requests: row.requests, hit, uncached: row.input + row.cacheWrite, excluded };
  });
}

/** Distinct top-level assistant message ids in a claude transcript: one per model request, shared by its content blocks. */
export function countTopLevelRequests(jsonl: string): number {
  const ids = new Set<string>();
  for (const line of jsonl.split("\n")) {
    const entry = parse<{ type?: unknown; isSidechain?: unknown; message?: { id?: unknown } } | null>(line, null);
    if (entry?.type !== "assistant" || entry.isSidechain === true || typeof entry.message?.id !== "string") continue;
    ids.add(entry.message.id);
  }
  return ids.size;
}

export function turnUsageFromSnapshots(snapshots: readonly UsageSnapshot[], tools: readonly FactTool[]): TurnUsage[] {
  let prev: UsageSnapshot = { at: Number.NEGATIVE_INFINITY, input: 0, cacheRead: 0, cacheWrite: 0, requests: 0 };
  return snapshots.map((cur, i) => {
    const toolCalls = tools.filter((t) => t.at > prev.at && t.at <= cur.at).length;
    const requests = cur.requests !== null && prev.requests !== null ? cur.requests - prev.requests : toolCalls + 1;
    const row = { turn: i + 1, at: cur.at, input: cur.input - prev.input, cacheRead: cur.cacheRead - prev.cacheRead, cacheWrite: cur.cacheWrite - prev.cacheWrite, requests };
    prev = cur;
    return row;
  });
}

function transcriptRequests(sessions: ReadonlyArray<Record<string, unknown>>): number | null {
  let total = 0;
  for (const s of sessions) {
    if (str(s.vendor) !== "claude") return null;
    const file = claudeTranscriptPath({ vendor: "claude", vendorSessionId: str(s.vendor_session_id), cwd: str(s.cwd) });
    if (file === null) return null;
    total += countTopLevelRequests(readFileSync(file, "utf8"));
  }
  return total;
}

/** Cumulative usage of one PM conversation's sessions, read at a settle point of the trial loop. */
export function readUsageSnapshot(dbFile: string, conversationId: number, at: number): UsageSnapshot {
  const db = openTrialDb(dbFile);
  try {
    const sessions = db
      .prepare("SELECT vendor, vendor_session_id, cwd, token_usage FROM agent_sessions WHERE role = 'pm' AND conversation_id = ? ORDER BY id")
      .all(conversationId) as Row[];
    const snapshot: UsageSnapshot = { at, input: 0, cacheRead: 0, cacheWrite: 0, requests: sessions.length > 0 ? transcriptRequests(sessions) : 0 };
    for (const s of sessions) {
      const u = parse<{ input?: number; cacheRead?: number; cacheWrite?: number }>(str(s.token_usage), {});
      snapshot.input += u.input ?? 0;
      snapshot.cacheRead += u.cacheRead ?? 0;
      snapshot.cacheWrite += u.cacheWrite ?? 0;
    }
    return snapshot;
  } finally {
    db.close();
  }
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function countTurnsForSessions(db: DatabaseSync, inList: string, pmConversationId: number): number {
  if (hasTable(db, "turns")) {
    const turnRow = db.prepare(`SELECT count(*) AS n FROM turns WHERE session_id IN (${inList})`).get() as { n: number };
    if (Number(turnRow.n) > 0) return Number(turnRow.n);
  }
  if (hasTable(db, "session_steps")) {
    const stepTurns = db
      .prepare(`SELECT count(*) AS n FROM session_steps WHERE kind = 'turn_started' AND session_id IN (${inList})`)
      .get() as { n: number };
    if (Number(stepTurns.n) > 0) return Number(stepTurns.n);
  }
  const fallback = db
    .prepare("SELECT count(*) AS n FROM messages WHERE conversation_id = ? AND sender IN ('user', 'system') AND status IN ('processing', 'replied', 'stopped')")
    .get(pmConversationId) as { n: number };
  return Number(fallback.n);
}

/** Metrics recorded for every trial without gating: turns, tool calls, hub calls, asks, token usage, duration. */
export function readMetrics(dbFile: string, facts: Facts): TrialMetrics {
  const db = openTrialDb(dbFile);
  try {
    const inList = facts.pmSessionIds.length > 0 ? facts.pmSessionIds.join(",") : "-1";
    const turns = countTurnsForSessions(db, inList, facts.pmConversationId);
    const usages = db.prepare(`SELECT token_usage FROM agent_sessions WHERE id IN (${inList})`).all() as Array<{ token_usage: string | null }>;
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const { token_usage } of usages) {
      const u = parse<Partial<typeof tokens>>(token_usage, {});
      tokens.input += u.input ?? 0;
      tokens.output += u.output ?? 0;
      tokens.cacheRead += u.cacheRead ?? 0;
      tokens.cacheWrite += u.cacheWrite ?? 0;
    }
    return {
      pmTurns: turns,
      toolCalls: facts.tools.length,
      hubCalls: facts.hubCalls.length,
      asks: facts.messages.filter((m) => m.sender === "agent" && m.meta?.needsUser === true).length,
      unscriptedAnswers: facts.injected.filter((e) => e.kind === "answer" && e.detail.startsWith("（剧本外）")).length,
      durationMs: facts.endedAt - facts.startedAt,
      tokens,
    };
  } finally {
    db.close();
  }
}

/** PM turn count for loop-cap enforcement, reading the 0058 turns table first with pre-0058 fallback. */
export function countPmTurns(dbFile: string, pmConversationId: number): number {
  const db = openTrialDb(dbFile);
  try {
    const pmSessions = db
      .prepare("SELECT id FROM agent_sessions WHERE role = 'pm' AND conversation_id = ?")
      .all(pmConversationId) as Array<{ id: number }>;
    const inList = pmSessions.length > 0 ? pmSessions.map((r) => num(r.id)).join(",") : "-1";
    return countTurnsForSessions(db, inList, pmConversationId);
  } finally {
    db.close();
  }
}

/** 正在开工的 Worker（事件循环里找注入时机用）。 */
export function listWorkers(dbFile: string, pmConversationId: number): Array<{ id: number; title: string; task: string }> {
  const db = openTrialDb(dbFile);
  try {
    return db.prepare("SELECT id, title, task FROM workers WHERE pm_conversation_id = ? ORDER BY id").all(pmConversationId) as Array<{ id: number; title: string; task: string }>;
  } finally {
    db.close();
  }
}

const CHECKLIST_REMINDER_PREDICATE =
  `(m.sender IS 'system' AND CASE WHEN json_valid(m.meta) THEN json_extract(m.meta, '$.event') IS '${CHECKLIST_REMINDER_EVENT}' ELSE 0 END)`;
const RIDER_ACTION_PREDICATE =
  "(type IS 'session.send' AND CASE WHEN json_valid(params) THEN json_extract(params, '$.rider') IS 1 ELSE 0 END)";
const SESSION_ACTIVE_CLAUSE = "(s.id IS NULL OR COALESCE(s.status, '') NOT IN ('ended', 'broken'))";

/** Checks durable ledger queues for unsettled work, ignoring checklist riders and Workers awaiting sandbox approval. */
export function hasPendingLedgerWork(dbFile: string): boolean {
  const db = openTrialDb(dbFile);
  try {
    const hasSandboxApprovals = hasTable(db, "worker_sandbox_approvals");
    const notHeldForApproval = (workerCol: string) =>
      hasSandboxApprovals
        ? ` AND NOT EXISTS (SELECT 1 FROM worker_sandbox_approvals a WHERE a.worker_id = ${workerCol} AND a.status = 'pending')`
        : "";

    if (
      db
        .prepare(
          `SELECT 1 FROM messages m
           LEFT JOIN agent_sessions s ON s.id = m.session_id
           WHERE m.status IN ('queued', 'delivered', 'processing')
             AND ${SESSION_ACTIVE_CLAUSE}
             AND NOT ${CHECKLIST_REMINDER_PREDICATE}${notHeldForApproval("m.worker_id")}
           LIMIT 1`,
        )
        .get() !== undefined
    ) {
      return true;
    }

    if (
      hasTable(db, "actions") &&
      db.prepare(`SELECT 1 FROM actions WHERE status IN ('pending', 'running') AND NOT ${RIDER_ACTION_PREDICATE} LIMIT 1`).get() !== undefined
    ) {
      return true;
    }

    if (
      hasTable(db, "workers") &&
      db
        .prepare(`SELECT 1 FROM workers w WHERE w.status = 'open' AND w.workspace = 'worktree' AND w.base_commit IS NULL${notHeldForApproval("w.id")} LIMIT 1`)
        .get() !== undefined
    ) {
      return true;
    }

    if (
      hasTable(db, "turns") &&
      db
        .prepare(`SELECT 1 FROM turns t LEFT JOIN agent_sessions s ON s.id = t.session_id WHERE t.status = 'running' AND ${SESSION_ACTIVE_CLAUSE} LIMIT 1`)
        .get() !== undefined
    ) {
      return true;
    }

    if (hasTable(db, "turn_completions") && db.prepare("SELECT 1 FROM turn_completions LIMIT 1").get() !== undefined) {
      return true;
    }

    if (
      hasTable(db, "turn_background_waits") &&
      db
        .prepare(`SELECT 1 FROM turn_background_waits b LEFT JOIN agent_sessions s ON s.id = b.session_id WHERE ${SESSION_ACTIVE_CLAUSE} LIMIT 1`)
        .get() !== undefined
    ) {
      return true;
    }

    if (
      hasTable(db, "session_background_tasks") &&
      db
        .prepare(
          `SELECT 1 FROM session_background_tasks b
           LEFT JOIN agent_sessions s ON s.id = b.session_id
           WHERE b.count > 0 AND ${SESSION_ACTIVE_CLAUSE}
           LIMIT 1`,
        )
        .get() !== undefined
    ) {
      return true;
    }

    return false;
  } finally {
    db.close();
  }
}
