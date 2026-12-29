import { handoverPoint } from "./handover-threshold.ts";
import { recoverLegacyResults } from "./pm-results.ts";
import { enqueueSystemWakeupIn } from "./system-wakeups.ts";
import { toolActivityMode } from "../../shared/step-labels.ts";
import { activitySnapshot, createActivities, settleActivity, type ActivityBook } from "./tool-activity.ts";
import { createStreamChannel } from "./stream-channel.ts";
import { sanitizeAgentText } from "../../shared/agent-text.ts";
import type { StopSource, TurnId } from "../../shared/turn.ts";
import type { StopId } from "../../shared/ledger.ts";
import type { RecoveryResend } from "./turns.ts";
import { randomUUID } from "node:crypto";
import type {
  AgentSessionRow,
  AgentStep,
  ApiRetryInfo,
  ConversationId,
  MessageId,
  PmId,
  RateLimitInfo,
  SessionActivity,
  SessionId,
  SessionState,
  WorkerId,
} from "../../shared/domain.ts";
import type { AgentTextDeltaEvent, AgentToolResultEvent, BackgroundTaskInfo } from "../../shared/driver.ts";
import { clearRateLimitRejection, isQuotaExhausted } from "../../shared/domain.ts";
import {
  MIN_TOOL_STEP_VISIBLE_MS,
  SESSION_STEPS_KEEP,
} from "../../shared/limits.ts";
import { deleteLegacyPendingSessionSend, promotePendingSessionSends } from "../actions/index.ts";
import { getAgentSession, toAgentSessionRow } from "../store/index.ts";
import type { AgentSessionDbRow } from "../store/index.ts";
import type { LedgerContext, Pending } from "./context.ts";
import { stepOfTool } from "./tool-summary.ts";
import { HANDOVER_SETTING_VENDOR, type AgentVendor } from "../../shared/vendors.ts";
import { CHECKLIST_REMINDER_SQL, retireChecklistReminders } from "./checklist-reminders.ts";

export interface LiveSession {
  handoverEligible?: boolean;
  book?: ActivityBook;
  activity: SessionActivity;
  currentTool: string | null;
  rateLimit?: RateLimitInfo | null;
  rateLimitReported?: boolean;
  apiRetry?: ApiRetryInfo | null;
  step?: AgentStep | null;
  stepStartedAt?: number | null;
  openTools?: LiveTool[];
  backgroundTasks?: number;
  backgroundTaskList?: readonly BackgroundTaskInfo[];
  streaming?: boolean;
  thinkingActive?: boolean;
  inTurnBackground?: boolean;
  toolStepAt?: number;
  stopId?: StopId | null;
  /** Who asked for the stop in progress; a turn the vendor opens while stopping is the one that stop ends. */
  stopSource?: StopSource | null;
  settledStopId?: StopId;
}

interface LiveTool {
  toolUseId: string;
  step: ToolStep;
  startedAt: number | null;
}

type ToolStep = Extract<AgentStep, { type: "tool_use" }>;

const THINKING: AgentStep = { type: "thinking" };

const RECOVER_UNTAKEN_MESSAGES_SQL = `
SELECT m.id, m.session_id, m.sender, m.status FROM messages m
JOIN agent_sessions s ON s.id = m.session_id
LEFT JOIN workers w ON w.id = s.worker_id
LEFT JOIN pm_archives pa ON pa.pm_id = COALESCE(s.pm_id, w.pm_id)
WHERE pa.pm_id IS NULL
  AND NOT ${CHECKLIST_REMINDER_SQL}
  AND NOT EXISTS (SELECT 1 FROM worker_sandbox_approvals a WHERE a.worker_id = w.id AND a.status = 'pending')
  AND (w.id IS NULL OR (w.status = 'open' AND (w.workspace = 'main' OR w.base_commit IS NOT NULL)))
  AND (m.status != 'processing' OR NOT EXISTS (SELECT 1 FROM turn_inputs i WHERE i.message_id = m.id AND i.taken_at IS NOT NULL))
  AND NOT EXISTS (
    SELECT 1 FROM turn_completions c, json_each(c.event, '$.messageIds') ids
    WHERE c.session_id = m.session_id AND ids.value = m.id
      AND NOT (COALESCE(json_extract(c.event, '$.shutdown'), 0) = 1 AND ((s.role = 'worker' AND NOT EXISTS (SELECT 1 FROM worker_side_chats sc WHERE sc.worker_id = s.worker_id)) OR m.sender = 'system'))
  )
  AND (
    m.status IN ('delivered', 'processing')
    OR (m.status = 'queued' AND NOT EXISTS (
      SELECT 1 FROM actions a
      WHERE a.type = 'session.send' AND a.status IN ('pending', 'running')
        AND (
          a.dedupe_key = (CAST(m.session_id AS TEXT) || ':' || CAST(m.id AS TEXT))
          OR a.dedupe_key = (m.session_id || ':' || m.id || ':' || CASE WHEN json_valid(m.meta) THEN json_extract(m.meta, '$.workerExecution') END)
          OR (a.dedupe_key = CAST(m.id AS TEXT) AND json_extract(a.params, '$.sessionId') = m.session_id)
        )
    ))
  )
ORDER BY m.id`;

function sameToolStep(a: AgentStep | null | undefined, b: AgentStep | null | undefined): boolean {
  if (a?.type !== "tool_use" || b?.type !== "tool_use" || a.name !== b.name) return false;
  const ak = Object.keys(a.input);
  const bk = Object.keys(b.input);
  if (ak.length !== bk.length) return false;
  return ak.every((k) => a.input[k as keyof typeof a.input] === b.input[k as keyof typeof b.input]);
}

/** Stopping and preparing states are never overwritten. */
export const working = (at: number | null, currentTool: string | null, step?: AgentStep) => (l: LiveSession) => {
  if (l.activity !== "stopping" && l.activity !== "preparing") l.activity = "working";
  l.inTurnBackground = false;
  l.currentTool = currentTool;
  l.apiRetry = null;
  const next = step ?? l.step ?? THINKING;
  if (l.step?.type !== next.type || l.stepStartedAt === undefined) l.stepStartedAt = at;
  l.step = next;
};

export const backgroundWaiting = (at: number) => (l: LiveSession) => {
  if (l.activity !== "working" && l.activity !== "background") return;
  if ((l.backgroundTasks ?? 0) <= 0 || (l.openTools?.length ?? 0) > 0 || l.streaming) return;
  if (l.activity !== "background") l.stepStartedAt = at;
  l.activity = "background";
  l.inTurnBackground = true;
  l.thinkingActive = false;
  l.currentTool = null;
  l.apiRetry = null;
  l.step = null;
  l.toolStepAt = undefined;
};

function shownTool(tools: readonly LiveTool[] | undefined): LiveTool | undefined {
  return tools?.findLast((tool) => tool.startedAt !== null) ?? tools?.at(-1);
}

const showTool = (l: LiveSession, tool: LiveTool) => {
  working(tool.startedAt, tool.step.name, tool.step)(l);
  l.stepStartedAt = tool.startedAt;
};

export const toolStarted = (toolUseId: string, step: ToolStep, startedAt: number | null) => (l: LiveSession) => {
  const tool = { toolUseId, step, startedAt };
  l.openTools = [...(l.openTools ?? []).filter((t) => t.toolUseId !== toolUseId), tool].slice(-SESSION_STEPS_KEEP);
  showTool(l, shownTool(l.openTools) ?? tool);
};

export const toolRunning = (toolUseId: string, startedAt: number) => (l: LiveSession): void => {
  const tool = l.openTools?.find((t) => t.toolUseId === toolUseId);
  if (l.book) l.book = { ...l.book, version: l.book.version + 1, calls: l.book.calls.map(c =>
    c.toolUseId === toolUseId && c.startedAt === null ? { ...c, startedAt } : c) };
  if (!tool || tool.startedAt !== null) return;
  toolStarted(toolUseId, tool.step, startedAt)(l);
};

export const clearStreaming = (l: LiveSession) => {
  l.streaming = false;
};

export const idle = (l: LiveSession) => {
  if (l.book) l.book = settleActivity(l.book, l.activity === "stopping");
  if (l.stopId != null) {
    l.settledStopId = l.settledStopId === undefined ? l.stopId : Math.max(l.settledStopId, l.stopId);
  }
  l.activity = "idle";
  l.currentTool = null;
  l.apiRetry = null;
  l.step = null;
  l.stepStartedAt = null;
  l.openTools = [];
  l.toolStepAt = undefined;
  l.thinkingActive = false;
  l.inTurnBackground = false;
  l.stopId = null;
  l.stopSource = null;
  clearStreaming(l);
};

export type LedgerSessions = ReturnType<typeof createLedgerSessions>;

type StagedLive = WeakMap<Pending, Map<SessionId, LiveSession>>;

// Live state becomes visible only after commit, so a rolled-back transaction leaves no in-memory trace.
function stageLive(staged: StagedLive, p: Pending, sessionId: SessionId, next: LiveSession): void {
  const pending = staged.get(p) ?? new Map<SessionId, LiveSession>();
  staged.set(p, pending);
  pending.set(sessionId, next);
}

const stagedOf = (staged: StagedLive, p: Pending | null, sessionId: SessionId) => (p === null ? undefined : staged.get(p)?.get(sessionId));

/** Returns whether a pending tool hold timer should keep running. */
function stampToolStep(prev: LiveSession, next: LiveSession, hadHold: boolean, now: () => number): boolean {
  const holdsTool = next.activity === "working" && next.step?.type === "tool_use";
  const hasOpenTools = (next.openTools?.length ?? 0) > 0;
  if (!holdsTool) next.toolStepAt = undefined;
  else if (hasOpenTools && (hadHold || !sameToolStep(prev.step, next.step) || next.toolStepAt === undefined)) next.toolStepAt = now();
  return holdsTool && !hasOpenTools;
}

function hasRateLimitRejection(info: RateLimitInfo | null | undefined): boolean {
  if (info === null || info === undefined) return false;
  if (isQuotaExhausted(info)) return true;
  if (typeof info.windows !== "object" || info.windows === null || Array.isArray(info.windows)) return false;
  return Object.values(info.windows).some((w) => w != null && w.status === "rejected");
}

function clearBackgroundTasks(ctx: LedgerContext, p: Pending) {
  const { db } = ctx;
  for (const row of db.all<{ id: number; conversationId: number; count: number }>(
    `SELECT s.id,s.conversation_id conversationId,sum(b.count) count FROM session_background_tasks b
     JOIN agent_sessions old ON old.id=b.session_id JOIN agent_sessions s ON s.conversation_id=old.conversation_id
     WHERE s.role='pm' AND s.id=(SELECT max(id) FROM agent_sessions WHERE conversation_id=s.conversation_id)
       AND s.status!='ended' AND NOT EXISTS(SELECT 1 FROM pm_archives WHERE pm_id=s.pm_id) GROUP BY s.id`)) {
    enqueueSystemWakeupIn(ctx, p, row, { conversationId: row.conversationId, source: "background_restart", ref: randomUUID(),
      text: `重启时有 ${row.count} 个后台命令中断了，还需要的话重新跑。` });
  }
  if (ctx.workerExit) {
    db.run(`DELETE FROM session_background_tasks WHERE session_id NOT IN (
      SELECT id FROM agent_sessions WHERE worker_id IN (
        SELECT worker_id FROM worker_launch_guards UNION SELECT worker_id FROM worker_executions))`);
  } else db.run("DELETE FROM session_background_tasks");
}

function hiddenSession(db: LedgerContext["db"], session: AgentSessionRow) {
  return session.conversationId === null || (session.role === "pm" && db.get(
    `SELECT 1 AS x FROM messages WHERE session_id = ? AND sender = 'system' AND kind = 'text'
       AND json_extract(meta, '$.event') = 'handover.requested' AND json_extract(meta, '$.writing') = 1 LIMIT 1`,
    session.id,
  ) !== undefined);
}

function statusChange(session: SessionState, previous?: string) {
  const { toolActivity, ...compat } = session;
  const prefix = JSON.stringify({ ...compat, lastEventAt: null }) + "\n";
  const key = prefix + JSON.stringify(toolActivity);
  if (key === previous) return null;
  const { sessionId, activeTurnId } = session;
  const input = previous?.startsWith(prefix)
    ? { type: "session.activity" as const, data: { sessionId, activeTurnId, toolActivity } }
    : { type: "session.status" as const, data: { session } };
  return { key, input };
}

function stageStatus(p: Pending, session: SessionState, previous?: string) {
  const change = statusChange(session, p.pushed.get(session.sessionId) ?? previous);
  if (!change) return;
  p.pushed.set(session.sessionId, change.key);
  p.changes.push(change.input);
}

function safeSession(db: LedgerContext["db"], id: SessionId) {
  try {
    return getAgentSession(db, id);
  } catch {
    return null;
  }
}

export function createLedgerSessions(
  ctx: LedgerContext,
  onForget?: (id: SessionId) => void,
  activeTurnIdOf?: (id: SessionId) => TurnId | null,
  onStopSettled?: (id: SessionId) => void,
) {
  const { db, now, write, emitChange, enqueue, pushed } = ctx;
  const live = new Map<SessionId, LiveSession>();
  const channel = createStreamChannel({ now });
  const toolHoldTimers = new Map<SessionId, ReturnType<typeof setTimeout>>();

  const clearStream = channel.clear;

  const cancelToolHoldTimer = (sessionId: SessionId) => {
    const timer = toolHoldTimers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      toolHoldTimers.delete(sessionId);
    }
  };

  const hasToolHold = (sessionId: SessionId): boolean => toolHoldTimers.has(sessionId);

  const forgetSession = (sessionId: SessionId) => {
    clearStream(sessionId);
    cancelToolHoldTimer(sessionId);
    activities.forget(sessionId);
    live.delete(sessionId);
    pushed.delete(sessionId);
    onForget?.(sessionId);
  };

  const clearAllStreaming = () => {
    channel.close();
    activities.close();
    for (const timer of toolHoldTimers.values()) clearTimeout(timer);
    toolHoldTimers.clear();
    for (const l of live.values()) {
      clearStreaming(l);
      l.toolStepAt = undefined;
    }
  };

  const currentSession = (conversationId: ConversationId): AgentSessionRow | null => {
    const row = db.get<AgentSessionDbRow>(
      "SELECT * FROM agent_sessions WHERE conversation_id = ? ORDER BY generation DESC LIMIT 1",
      conversationId,
    );
    return row === undefined ? null : toAgentSessionRow(row);
  };

  const staged: StagedLive = new WeakMap();
  const liveOf = (id: SessionId): LiveSession => stagedOf(staged, ctx.activePending(), id) ?? live.get(id) ?? { activity: "idle", currentTool: null };

  const workingSessionIds = (): SessionId[] => [...live].filter(([, l]) => l.activity !== "idle").map(([id]) => id);

  const sessionState = (row: AgentSessionRow, l = liveOf(row.id)): SessionState => {
    const turnId = activeTurnIdOf?.(row.id) ?? null;
    return {
      sessionId: row.id,
      ...(row.role === "pm" && row.vendor === HANDOVER_SETTING_VENDOR.id ? { handoverAt: handoverPoint(ctx, row.vendor, l.handoverEligible) } : {}),
      conversationId: row.conversationId,
      pmId: row.pmId,
      generation: row.generation,
      status: row.status,
      activity: l.activity,
      currentTool: l.currentTool,
      rateLimit: l.rateLimit !== undefined ? l.rateLimit : row.rateLimit,
      apiRetry: l.apiRetry ?? null,
      usage: row.usage,
      ...(activeTurnIdOf ? { activeTurnId: turnId, toolActivity: activitySnapshot(l, turnId) } : {}),
      vendor: row.vendor,
      model: row.model,
      effort: row.effort,
      step: l.step ?? null,
      stepStartedAt: l.stepStartedAt ?? null,
      lastEventAt: row.lastEventAt,
      ...(l.stopId != null ? { stopId: l.stopId } : {}),
      ...(l.settledStopId !== undefined ? { settledStopId: l.settledStopId } : {}),
    };
  };

  const updateLive = (p: Pending, sessionId: SessionId, mutate: (l: LiveSession) => void) => {
    const row = getAgentSession(db, sessionId);
    if (row === null) return;
    const prev = liveOf(sessionId);
    const next = { ...prev };
    mutate(next);
    const keepsHold = stampToolStep(prev, next, toolHoldTimers.has(sessionId), now);
    const stopSettled = prev.activity === "stopping" && next.activity === "idle";
    if (stopSettled) promotePendingSessionSends(db, sessionId, now());
    stageLive(staged, p, sessionId, next);
    p.after.push(() => {
      if (!next.streaming) clearStream(sessionId);
      if (!keepsHold) cancelToolHoldTimer(sessionId);
      live.set(sessionId, next);
      if (stopSettled) onStopSettled?.(sessionId);
      if (stopSettled) ctx.workerExit?.recheck(sessionId);
    });
    stageStatus(p, sessionState(row, next), pushed.get(sessionId));
  };

  const dropRateLimitRejection = (p: Pending, sessionId: SessionId): boolean => {
    const row = getAgentSession(db, sessionId);
    if (row === null) return false;
    const l = liveOf(sessionId);
    const rowExhausted = hasRateLimitRejection(row.rateLimit);
    const liveExhausted = l.rateLimit !== undefined && hasRateLimitRejection(l.rateLimit);
    if (!rowExhausted && !liveExhausted) return false;
    const info = l.rateLimit !== undefined ? l.rateLimit : row.rateLimit;
    const cleared = info === null ? null : clearRateLimitRejection(info);
    db.run("UPDATE agent_sessions SET rate_limit = ? WHERE id = ?", cleared === null ? null : JSON.stringify(cleared), sessionId);
    updateLive(p, sessionId, (next) => {
      next.rateLimit = cleared;
      next.rateLimitReported = false;
    });
    return true;
  };

  const clearVendorRateLimitRejections = (vendor: AgentVendor): number =>
    write((p) => {
      const ids = new Set<SessionId>();
      for (const row of db.all<{ id: SessionId }>("SELECT id FROM agent_sessions WHERE vendor = ? AND rate_limit IS NOT NULL", vendor)) {
        ids.add(row.id);
      }
      for (const [id, l] of live) {
        if (l.rateLimit !== undefined && hasRateLimitRejection(l.rateLimit) && getAgentSession(db, id)?.vendor === vendor) {
          ids.add(id);
        }
      }
      let cleared = 0;
      for (const id of ids) {
        if (dropRateLimitRejection(p, id)) cleared++;
      }
      return cleared;
    });

  const flushSessionStatusNow = (sessionId: SessionId, knownRow?: AgentSessionRow) => {
    const row = knownRow ?? safeSession(db, sessionId);
    if (row === null) return;
    const change = statusChange(sessionState(row), pushed.get(sessionId));
    if (!change) return;
    pushed.set(sessionId, change.key);
    emitChange(change.input);
  };

  const activities = createActivities(ctx, live, activeTurnIdOf, flushSessionStatusNow, updateLive);

  /** Tool previews only update in-memory state and never write to SQLite. */
  const applyToolPreview = (
    session: AgentSessionRow,
    preview: { toolUseId?: string; name: string; input?: unknown },
  ) => {
    if (preview.name === "" || hiddenSession(db, session)) return;
    const sessionId = session.id;
    const prev = liveOf(sessionId);
    // Only upgrade a running turn; stopping, preparing and idle stay as they are.
    if (prev.activity !== "working" && prev.activity !== "background") return;

    clearStream(sessionId);
    cancelToolHoldTimer(sessionId);

    const step = stepOfTool(preview.name, preview.input);
    const next: LiveSession = { ...prev, thinkingActive: false };
    clearStreaming(next);

    if (preview.toolUseId !== undefined && next.openTools?.some((t) => t.toolUseId === preview.toolUseId)) {
      next.openTools = next.openTools.map((t) => (t.toolUseId === preview.toolUseId ? { ...t, step } : t));
      const tool = shownTool(next.openTools);
      if (tool) showTool(next, tool);
    } else {
      working(now(), preview.name, step)(next);
      next.stepStartedAt = null;
    }

    if (!sameToolStep(prev.step, next.step) || next.toolStepAt === undefined) {
      next.toolStepAt = now();
    }
    live.set(sessionId, next);
    flushSessionStatusNow(sessionId, session);
  };

  const finishTools = (p: Pending, session: AgentSessionRow, event: AgentToolResultEvent) => {
    const sessionId = session.id;
    const { toolUseIds, at } = event;
    const tracked = toolActivityMode(session.vendor) !== undefined;
    const finish = (l: LiveSession) => { if (tracked) activities.finish(p, sessionId, l, event); };
    const prev = liveOf(sessionId);
    const open = prev.openTools ?? [];
    const remaining = open.filter((t) => !toolUseIds.includes(t.toolUseId));
    if (remaining.length === open.length || event.parentToolUseId !== undefined) {
      if (tracked && (prev.book || activeTurnIdOf?.(sessionId))) updateLive(p, sessionId, finish);
      return;
    }
    const tool = shownTool(remaining);
    if (tool) {
      updateLive(p, sessionId, (l) => {
        finish(l);
        clearStreaming(l);
        l.openTools = remaining;
        showTool(l, tool);
      });
      return;
    }

    const currentNow = now();
    const shownAt = prev.toolStepAt;
    const elapsed = shownAt === undefined ? MIN_TOOL_STEP_VISIBLE_MS : currentNow - shownAt;
    if (prev.activity === "working" && prev.step?.type === "tool_use" && elapsed < MIN_TOOL_STEP_VISIBLE_MS) {
      const heldStep = prev.step;
      updateLive(p, sessionId, (l) => {
        finish(l);
        clearStreaming(l);
        l.openTools = [];
        working(at, l.currentTool, heldStep)(l);
        l.toolStepAt = shownAt;
      });
      cancelToolHoldTimer(sessionId);
      const delay = Math.max(1, MIN_TOOL_STEP_VISIBLE_MS - Math.max(0, elapsed));
      toolHoldTimers.set(
        sessionId,
        setTimeout(() => {
          toolHoldTimers.delete(sessionId);
          const cur = live.get(sessionId);
          if (
            cur === undefined ||
            cur.activity !== "working" ||
            (cur.openTools?.length ?? 0) > 0 ||
            cur.streaming ||
            cur.step?.type !== "tool_use"
          ) {
            return;
          }
          const row = safeSession(db, sessionId);
          if (row === null) return;
          // A dwell timer is not a new event, so other states such as apiRetry stay untouched.
          const next: LiveSession = { ...cur };
          if ((next.backgroundTasks ?? 0) > 0 && !next.thinkingActive) {
            backgroundWaiting(now())(next);
          } else {
            next.step = THINKING;
            next.stepStartedAt = now();
            next.toolStepAt = undefined;
          }
          live.set(sessionId, next);
          flushSessionStatusNow(sessionId, row);
        }, delay),
      );
      return;
    }
    updateLive(p, sessionId, (l) => {
      finish(l);
      clearStreaming(l);
      l.openTools = [];
      if ((l.backgroundTasks ?? 0) > 0 && !l.thinkingActive) {
        backgroundWaiting(at)(l);
      } else {
        working(at, l.currentTool, THINKING)(l);
      }
    });
  };

  const applyStreamingDelta = (session: AgentSessionRow, { delta, reset, startedAt, at }: AgentTextDeltaEvent) => {
    const cleanDelta = sanitizeAgentText(delta);
    if (!cleanDelta && !reset && startedAt === undefined) return;
    if (session.conversationId === null || hiddenSession(db, session)) return;
    const prev = liveOf(session.id);
    if (prev.activity === "stopping") return;
    const nextStreaming = cleanDelta.trim() !== "" || (!reset && Boolean(prev.streaming));
    if (prev.streaming !== nextStreaming || startedAt !== undefined || (reset && nextStreaming)) {
      const next = { ...prev, streaming: nextStreaming };
      if (next.streaming || startedAt !== undefined) {
        cancelToolHoldTimer(session.id);
        next.toolStepAt = undefined;
        next.thinkingActive = false;
        working(at, null, { type: "text" })(next);
        if (startedAt !== undefined) next.stepStartedAt = startedAt;
      }
      live.set(session.id, next);
      flushSessionStatusNow(session.id, session);
    }
    channel.push({ sessionId: session.id, conversationId: session.conversationId, delta: cleanDelta, reset });
  };

  const insertSession = (
    p: Pending,
    fields: {
      role?: "pm" | "worker";
      conversationId: ConversationId;
      pmId: PmId | null;
      workerId?: WorkerId;
      cwd: string;
      addDirs: string[];
      generation: number;
      vendor: AgentVendor;
      model: string | null;
      effort: string | null;
    },
  ): AgentSessionRow => {
    const t = now();
    const id = db.run(
      `INSERT INTO agent_sessions (role, conversation_id, pm_id, worker_id, vendor, vendor_session_id, cwd, add_dirs, generation, model, effort,
                                   created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      fields.role ?? "pm",
      fields.conversationId,
      fields.pmId,
      fields.workerId ?? null,
      fields.vendor,
      randomUUID(),
      fields.cwd,
      JSON.stringify(fields.addDirs),
      fields.generation,
      fields.model,
      fields.effort,
      t,
      t,
    ).lastInsertRowid;
    const row = getAgentSession(db, id)!;
    p.changes.push({ type: "session.created", data: { session: sessionState(row) } });
    return row;
  };

  const recoverAfterRestart = (recoverTurns: (p: Pending) => RecoveryResend[], afterResends: (p: Pending) => void) => write((p) => {
    retireChecklistReminders(db);
    recoverLegacyResults(db);
    clearBackgroundTasks(ctx, p);
    db.run(`UPDATE pm_agenda_cursors SET last_message_id=NULL WHERE last_message_id IN
      (SELECT id FROM messages WHERE status='delivered')`);
    type Recoverable = { id: MessageId; session_id: SessionId; sender: string; status: string };
    const taken = recoverTurns(p).flatMap(({ messageId }) => {
      const row = db.get<Recoverable>(
        `SELECT id, session_id, sender, status FROM messages WHERE id = ? AND NOT ${CHECKLIST_REMINDER_SQL}`, messageId,
      );
      return row === undefined ? [] : [row];
    });
    const rows = [...taken, ...db.all<Recoverable>(RECOVER_UNTAKEN_MESSAGES_SQL)].sort((a, b) => a.id - b.id);
    const resentMessageIds: MessageId[] = [];
    const requeuedMessageIds: MessageId[] = [];
    // Resume the oldest interrupted message first.
    const recoveredSessionIds: SessionId[] = [];
    for (const row of rows) {
      const executionId = ctx.workerExit?.gate.inputId(row.session_id, row.id);
      if (ctx.workerExit?.allowed(row.session_id, undefined, executionId) === false) continue;
      const resend = row.status !== "queued";
      (resend ? resentMessageIds : requeuedMessageIds).push(row.id);
      const recovery = resend && !recoveredSessionIds.includes(row.session_id);
      if (recovery) recoveredSessionIds.push(row.session_id);
      const source = row.sender === "system" ? "system" : "user";
      if (resend) deleteLegacyPendingSessionSend(db, row.session_id, row.id);
      enqueue(p, {
        type: "session.send",
        params: {
          sessionId: row.session_id, messageId: row.id, source, executionId,
          ...(resend ? { resend: true } : {}), ...(recovery ? { recovery: true } : {}),
        },
      });
    }
    afterResends(p);
    return { resentMessageIds, requeuedMessageIds, recoveredSessionIds };
  });

  return {
    activities,
    currentSession,
    liveOf,
    /** Who asked for the stop still in progress on this session, if any. */
    pendingStopSource: (id: SessionId): StopSource | null => {
      const l = liveOf(id);
      return l.activity === "stopping" ? l.stopSource ?? null : null;
    },
    workingSessionIds,
    sessionState: (row: AgentSessionRow) => {
      const text = channel.previewOf(row.id);
      return { ...sessionState(row), ...(text && { streamingText: text }) };
    },
    channel,
    updateLive,
    publishStatus: (p: Pending, row: AgentSessionRow) => stageStatus(p, sessionState(row)),
    dropRateLimitRejection,
    clearVendorRateLimitRejections,
    applyStreamingDelta,
    applyToolPreview,
    finishTools,
    hasToolHold,
    clearStream,
    cancelToolHoldTimer,
    clearAllStreaming,
    forgetSession,
    insertSession,
    recoverAfterRestart,
  };
}
