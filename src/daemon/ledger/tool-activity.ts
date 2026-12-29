import type { AgentSessionRow, SessionId } from "../../shared/domain.ts";
import type { AgentToolEvent, AgentToolResultEvent, ToolUpdate } from "../../shared/driver.ts";
import { SESSION_STEPS_KEEP, TOOL_ACTIVITY_INTERVAL_MS, TOOL_ACTIVITY_LIMIT, TOOL_ACTIVITY_MAX_BYTES } from "../../shared/limits.ts";
import { isAgentVendor, vendorSpec } from "../../shared/vendors.ts";
import { actionFact, toolPercent, toolPhase, publicFact, toolIdentifier, toolUseCount, type ActivitySnapshot, type Outcome, type ToolFact, type ToolRecord } from "../../shared/tool-activity.ts";
import type { TurnId } from "../../shared/turn.ts";
import type { LedgerContext, Pending } from "./context.ts";
import type { LiveSession } from "./sessions.ts";

interface Call {
  phase?: ToolUpdate["phase"];
  percent?: number;
  childSession?: string;
  delegates?: boolean;
  id: number;
  turnId: TurnId;
  executionId?: string;
  toolUseId: string;
  parent?: string;
  taskId?: string;
  runId?: string;
  background: boolean;
  startedAt: number | null;
  updatedAt: number;
  fact: ToolFact;
  toolUses?: number;
  command: boolean;
}

type Identity = Pick<Call, "toolUseId" | "parent" | "executionId" | "taskId" | "runId">;
type Receipt = Identity & Partial<Pick<Call, "fact" | "id">> & { outcome: Outcome; confirmed?: true; priorTurn?: true };

export interface ActivityBook {
  calls: readonly Call[];
  version: number;
  overflow?: TurnId;
  ended?: readonly Receipt[];
}

export function settleActivity(book: ActivityBook, stopping: boolean): ActivityBook {
  const ended: Receipt[] = [];
  for (const receipt of book.ended ?? []) {
    const { id, fact, outcome, toolUseId, parent, executionId, taskId, runId } = receipt;
    if (receipt.confirmed || outcome !== "failed" || !taskId || !id || !fact) continue;
    ended.push({ id, fact, outcome, toolUseId, parent, executionId, taskId, runId, priorTurn: true });
  }
  return { version: book.version + 1, calls: stopping ? [] : book.calls.filter(c => c.background || c.command), ended };
}

function describeCall(event: AgentToolEvent, actions: Readonly<Record<string, string>>): ToolFact {
  if (event.fact) return publicFact(event.fact);
  const name = toolIdentifier(event.name);
  const action = name && Object.hasOwn(actions, name) ? actions[name] : undefined;
  const input = event.input as Record<string, unknown> | null;
  return actionFact(action, name, { file_path: input?.file_path, notebook_path: input?.notebook_path, url: input?.url });
}

export function activitySnapshot(l: LiveSession, turnId: TurnId | null): ActivitySnapshot | undefined {
  const book = l.book;
  if (!book || (l.activity !== "working" && l.activity !== "background")) return;
  const current = book.calls.filter(c => c.turnId === turnId);
  const parents = new Set(book.calls.filter(c => c.startedAt !== null).map(c => c.parent));
  const running = current.filter(c => !c.background && c.startedAt !== null && !parents.has(c.toolUseId));
  const children = new Set(running.flatMap(c => c.childSession ? [c.childSession] : []));
  const wrappers = Math.min(children.size, running.filter(c => c.delegates).length);
  const background = book.calls.filter(c => c.background && !parents.has(c.toolUseId)).length;
  const primary = running.at(-1) ?? current.findLast(c => !c.background) ?? current.at(-1);
  const ordered = primary ? [primary, ...current.toReversed().filter(c => c !== primary)] : [];
  const items = ordered.slice(0, TOOL_ACTIVITY_LIMIT).map(c => ({
    id: c.id, fact: c.fact, phase: c.phase, percent: c.percent, toolUses: c.toolUses, startedAt: c.startedAt, background: c.background,
  }));
  const snapshot: ActivitySnapshot = { turnId, version: book.version, items, total: running.length - wrappers, background, ...(book.overflow === turnId && { more: true }) };
  while (items.length > 1 && Buffer.byteLength(JSON.stringify(snapshot)) > TOOL_ACTIVITY_MAX_BYTES) items.pop();
  return snapshot;
}

function replace(l: LiveSession, calls: Call[], overflow = l.book?.overflow) {
  l.book = { ended: l.book?.ended, version: (l.book?.version ?? 0) + 1, calls, overflow };
}

function match<T extends Identity>(calls: readonly T[], event: ToolUpdate): T | undefined {
  const matches = calls.filter(c => c.executionId === event.executionId &&
    (c.parent === event.parentToolUseId || (event.parentToolUseId === undefined && !!event.taskId && c.taskId === event.taskId)) &&
    (event.toolUseId ? c.toolUseId === event.toolUseId : !!event.taskId && c.taskId === event.taskId) &&
    (!c.taskId || !event.taskId || c.taskId === event.taskId) &&
    (!c.runId || !event.taskId || c.runId === event.runId));
  return matches.length === 1 ? matches[0] : undefined;
}

function save(ctx: LedgerContext, p: Pending, sessionId: SessionId, call: Pick<Call, "id" | "toolUseId">, record: ToolRecord) {
  // A failed display update must not roll back the tool receipt.
  try {
    const row = ctx.db.get<{ conversationId: number; updatedAt: number }>(
      `UPDATE messages SET meta = json_set(meta, '$.activity', json(?)), updated_at = ?
       WHERE id = ? AND session_id = ? AND kind = 'tool' AND json_extract(meta, '$.toolUseId') = ?
       RETURNING conversation_id AS conversationId, updated_at AS updatedAt`,
      JSON.stringify(record), ctx.now(), call.id, sessionId, call.toolUseId,
    );
    if (row) p.changes.push({ type: "tool.updated", data: { ...row, messageId: call.id, activity: record } });
  } catch {
    return;
  }
}

export function createActivities(
  ctx: LedgerContext, live: Map<SessionId, LiveSession>, activeTurn: ((id: SessionId) => TurnId | null) | undefined,
  flush: (id: SessionId) => void,
  updateLive: (p: Pending, id: SessionId, mutate: (l: LiveSession) => void) => void,
) {
  const timers = new Map<SessionId, ReturnType<typeof setTimeout>>();
  function forget(id: SessionId) {
    clearTimeout(timers.get(id));
    timers.delete(id);
  }

  function invalidate(id: SessionId) {
    const current = live.get(id);
    if (!current?.book?.calls.length) return;
    forget(id);
    replace(current, []);
    flush(id);
  }

  function describe(session: AgentSessionRow, event: AgentToolEvent) {
    const tools = isAgentVendor(session.vendor) ? vendorSpec(session.vendor).tools : undefined;
    if (!tools?.activity) return null;
    const turnId = activeTurn?.(session.id);
    if (!turnId || !event.toolUseId) return null;
    const command = event.name === "commandExecution" && tools.actions.commandExecution === "command";
    return { fact: describeCall(event, tools.actions), turnId, mode: tools.activity, command };
  }

  function start(p: Pending, l: LiveSession, session: AgentSessionRow, event: AgentToolEvent, id: number, description: NonNullable<ReturnType<typeof describe>>) {
    const { turnId, mode, fact } = description;
    if (l.activity === "stopping") return;
    const calls = l.book?.calls ?? [];
    if (calls.some(c => c.toolUseId === event.toolUseId && c.parent === event.parentToolUseId && c.executionId === event.executionId)) return;
    const closed = l.book?.ended?.find(c => !c.priorTurn && c.toolUseId === event.toolUseId && c.executionId === event.executionId && c.parent === event.parentToolUseId);
    if (closed) {
      save(ctx, p, session.id, { id, toolUseId: event.toolUseId }, { fact: closed.fact ?? fact, outcome: closed.outcome });
      return;
    }
    const parent = calls.find(c => c.toolUseId === event.parentToolUseId && c.executionId === event.executionId);
    if (event.parentToolUseId && !parent) return;
    const call: Call = {
      childSession: event.childSession, delegates: event.delegates,
      id, turnId: parent?.turnId ?? turnId, toolUseId: event.toolUseId, executionId: event.executionId,
      parent: event.parentToolUseId, background: parent?.background ?? false, updatedAt: event.at,
      startedAt: event.pending || mode === "proposed" ? null : event.startedAt ?? event.at,
      command: description.command, fact,
    };
    replace(l, [...calls, call].slice(-SESSION_STEPS_KEEP), calls.length >= SESSION_STEPS_KEEP ? turnId : l.book?.overflow);
  }

  function finish(p: Pending, id: SessionId, l: LiveSession, event: AgentToolResultEvent) {
    const calls = l.book?.calls ?? [];
    const ended = [...(l.book?.ended ?? [])];
    const outcomeOf = (key: string): Outcome => event.outcomes && Object.hasOwn(event.outcomes, key) ? event.outcomes[key]! : "received";
    const ids = new Set(event.toolUseIds);
    const remaining = calls.filter(c => {
      if (!ids.has(c.toolUseId) || c.executionId !== event.executionId || c.parent !== event.parentToolUseId) return true;
      ids.delete(c.toolUseId);
      if (c.background && c.taskId) return true;
      const fact = event.fact ? publicFact(event.fact) : c.fact;
      const outcome = outcomeOf(c.toolUseId);
      save(ctx, p, id, c, { fact, outcome });
      ended.push({ ...c, outcome, fact });
      return false;
    });
    for (const toolUseId of ids) {
      if (!ended.some(c => !c.priorTurn && c.toolUseId === toolUseId && c.parent === event.parentToolUseId && c.executionId === event.executionId)) ended.push({
        toolUseId, parent: event.parentToolUseId, executionId: event.executionId,
        outcome: outcomeOf(toolUseId), fact: event.fact && publicFact(event.fact),
      });
    }
    if (remaining.length !== calls.length) replace(l, remaining);
    l.book = { calls: [], version: 0, ...l.book, ended: ended.slice(-SESSION_STEPS_KEEP) };
  }

  function progress(id: SessionId, event: ToolUpdate) {
    const l = live.get(id);
    const calls = l?.book?.calls;
    if (!l || !calls || (l.activity === "stopping" && !event.outcome)) return;
    const call = match(calls, event);
    const outcome = event.outcome;
    // An explicit task binding takes precedence over an unbound call in a later turn.
    const prior = call && !call.taskId && event.taskId && l.book?.ended?.some(c => c.priorTurn &&
      c.taskId === event.taskId && c.toolUseId === event.toolUseId && c.executionId === event.executionId);
    if (!call || prior) {
      if (!outcome) return;
      const closed = match(l.book?.ended ?? [], event);
      if (!closed?.id || !closed.fact || closed.confirmed) return;
      // A stopped task also returns a generic tool error, in either order.
      const taskError = closed.outcome === "failed" && closed.taskId && closed.taskId === event.taskId;
      if (closed.outcome !== "received" && !(taskError && (outcome === "cancelled" || outcome === "failed"))) return;
      const { id: messageId, toolUseId, fact } = closed;
      if (closed.outcome !== outcome) ctx.write(p => save(ctx, p, id, { id: messageId, toolUseId }, { fact, outcome }));
      closed.outcome = outcome;
      closed.confirmed = true;
      return;
    }
    if (outcome) {
      ctx.write(p => {
        save(ctx, p, id, call, { fact: call.fact, outcome });
        updateLive(p, id, next => {
          replace(next, calls.filter(c => c !== call && (c.background || c.parent !== call.toolUseId || c.executionId !== call.executionId)));
          const ended = [...(next.book!.ended ?? []), { ...call, outcome, confirmed: true as const }];
          next.book!.ended = ended.slice(-SESSION_STEPS_KEEP);
        });
      });
      return;
    }
    if (event.at < call.updatedAt) return;
    const toolUses = event.toolUses === undefined ? call.toolUses : toolUseCount(event.toolUses) ?? undefined;
    if (toolUses !== undefined && call.toolUses !== undefined && toolUses < call.toolUses) return;
    const percent = toolPercent(event.percent);
    const next = { ...call, updatedAt: event.at, startedAt: call.startedAt ?? (event.proposed ? null : event.startedAt ?? event.at),
      fact: event.fact ? publicFact(event.fact) : call.fact, phase: toolPhase(event.phase) ?? call.phase,
      percent: percent === undefined ? call.percent : Math.max(percent, call.percent ?? 0),
      taskId: event.taskId ?? call.taskId, runId: event.runId ?? call.runId,
      background: event.background ?? (call.background || l.backgroundTaskList?.some(t => t.id === event.taskId) === true), toolUses };
    if (next.fact === call.fact && next.phase === call.phase && next.percent === call.percent &&
        next.toolUses === call.toolUses && next.background === call.background && next.startedAt === call.startedAt &&
        next.taskId === call.taskId && next.runId === call.runId) return;
    replace(l, calls.map(c => c === call ? next : c));
    if (toolUses === undefined && call.toolUses !== undefined || next.background !== call.background) {
      forget(id);
      flush(id);
    } else if (!timers.has(id)) {
      timers.set(id, setTimeout(() => {
        timers.delete(id);
        flush(id);
      }, TOOL_ACTIVITY_INTERVAL_MS));
    }
  }
  return { describe, start, finish, progress, forget, invalidate, close: () => { for (const id of timers.keys()) forget(id); } };
}
