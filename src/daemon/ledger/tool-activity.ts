import type { AgentSessionRow, SessionId } from "../../shared/domain.ts";
import type { AgentToolEvent, AgentToolResultEvent, ToolUpdate } from "../../shared/driver.ts";
import { SESSION_STEPS_KEEP, TOOL_ACTIVITY_INTERVAL_MS, TOOL_ACTIVITY_LIMIT, TOOL_ACTIVITY_MAX_BYTES } from "../../shared/limits.ts";
import { describeStep, filePathOf, pickStepInput, toolAction, toolActivityMode } from "../../shared/step-labels.ts";
import { activityFile, activitySite, activityTitle, toolIdentifier, type ActivitySnapshot, type Outcome, type ToolFact, type ToolRecord } from "../../shared/tool-activity.ts";
import type { TurnId } from "../../shared/turn.ts";
import type { LedgerContext, Pending } from "./context.ts";
import { toMessage, type MessageDbRow } from "./rows.ts";
import type { LiveSession } from "./sessions.ts";

interface Call {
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
  base: string;
  title?: string | null;
  command: boolean;
}

export interface ActivityBook {
  calls: readonly Call[];
  version: number;
  overflow?: TurnId;
  ended?: readonly { toolUseId: string; executionId?: string; parent?: string; outcome: Outcome; label?: string; id?: number }[];
}

function factLabel({ action, target }: ToolFact) {
  switch (action) {
    case "read": return `Reading ${target ?? "file"}`;
    case "edit": return `Editing ${target ?? "file"}`;
    case "write": return `Writing ${target ?? "file"}`;
    case "list": return "Listing files";
    case "search": return "Searching files";
    case "web": return "Working with the web";
    case "query": return "Searching the web";
    case "open": return `Opening ${target ?? "web page"}`;
    case "find": return target ? `Finding text on ${target}` : "Finding text on page";
    case "command": return "Running command";
    case "tool": return "Using tool";
  }
}

function describeCall(event: AgentToolEvent) {
  const name = toolIdentifier(event.name);
  const input = pickStepInput(event.input);
  const args = event.input as Record<string, unknown> | null;
  const action = name && toolAction(name);
  const title = name === "Bash" || name === "Agent" ? activityTitle(args?.description) : null;
  if (event.fact) return { base: factLabel(event.fact), title };
  if (name === "webSearch") return { base: "Working with the web", title };
  if (name === "WebFetch") return { base: factLabel({ action: "open", target: activitySite(args?.url) }), title };
  const file = action === "read" || action === "edit" || action === "write" ? activityFile(filePathOf(input)) : undefined;
  const safe = { file_path: file, server: toolIdentifier(input.server), tool: toolIdentifier(input.tool) };
  const base = name ? describeStep({ type: "tool_use", name, input: safe }) : "Using tool";
  return { base, title };
}

export function activitySnapshot(l: LiveSession, turnId: TurnId | null): ActivitySnapshot | undefined {
  const book = l.book;
  if (!book || (l.activity !== "working" && l.activity !== "background")) return;
  const current = book.calls.filter(c => c.turnId === turnId);
  const parents = new Set(book.calls.filter(c => c.startedAt !== null).map(c => c.parent));
  const running = current.filter(c => !c.background && c.startedAt !== null && !parents.has(c.toolUseId));
  const background = book.calls.filter(c => c.background && !parents.has(c.toolUseId)).length;
  const primary = running.at(-1) ?? current.findLast(c => !c.background) ?? current.at(-1);
  const ordered = primary ? [primary, ...current.toReversed().filter(c => c !== primary)] : [];
  const items = ordered.slice(0, TOOL_ACTIVITY_LIMIT).map(c => ({
    id: c.id, label: c.title ?? c.base, startedAt: c.startedAt, background: c.background,
  }));
  const snapshot: ActivitySnapshot = { turnId, version: book.version, items, total: running.length, background, ...(book.overflow === turnId && { more: true }) };
  while (items.length > 1 && Buffer.byteLength(JSON.stringify(snapshot)) > TOOL_ACTIVITY_MAX_BYTES) items.pop();
  return snapshot;
}

function replace(l: LiveSession, calls: Call[], overflow = l.book?.overflow) {
  l.book = { ended: l.book?.ended, version: (l.book?.version ?? 0) + 1, calls, overflow };
}

function match(calls: readonly Call[], event: ToolUpdate): Call | undefined {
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
    const row = ctx.db.get<MessageDbRow>(
      `UPDATE messages SET meta = json_set(meta, '$.activity', json(?)), updated_at = ?
       WHERE id = ? AND session_id = ? AND kind = 'tool' AND json_extract(meta, '$.toolUseId') = ? RETURNING *`,
      JSON.stringify(record), ctx.now(), call.id, sessionId, call.toolUseId,
    );
    if (row) p.changes.push({ type: "message.updated", data: { message: toMessage(row) } });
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

  function describe(session: AgentSessionRow, event: AgentToolEvent) {
    const mode = toolActivityMode(session.vendor);
    if (!mode) return null;
    const turnId = activeTurn?.(session.id);
    return turnId && event.toolUseId ? { ...describeCall(event), turnId, mode } : null;
  }

  function start(p: Pending, l: LiveSession, session: AgentSessionRow, event: AgentToolEvent, id: number, label: NonNullable<ReturnType<typeof describe>>) {
    const { turnId, mode, ...description } = label;
    if (l.activity === "stopping") return;
    const calls = l.book?.calls ?? [];
    if (calls.some(c => c.toolUseId === event.toolUseId && c.parent === event.parentToolUseId && c.executionId === event.executionId)) return;
    const closed = l.book?.ended?.find(c => c.toolUseId === event.toolUseId && c.executionId === event.executionId && c.parent === event.parentToolUseId);
    if (closed) {
      save(ctx, p, session.id, { id, toolUseId: event.toolUseId }, { label: closed.label ?? label.title ?? label.base, outcome: closed.outcome });
      return;
    }
    const parent = calls.find(c => c.toolUseId === event.parentToolUseId && c.executionId === event.executionId);
    if (event.parentToolUseId && !parent) return;
    const call: Call = {
      id, turnId: parent?.turnId ?? turnId, toolUseId: event.toolUseId, executionId: event.executionId,
      parent: event.parentToolUseId, background: parent?.background ?? false, updatedAt: event.at,
      startedAt: event.pending || mode === "proposed" ? null : event.startedAt ?? event.at,
      command: event.name === "commandExecution", ...description,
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
      const label = event.fact ? factLabel(event.fact) : c.title ?? c.base;
      const outcome = outcomeOf(c.toolUseId);
      save(ctx, p, id, c, { label, outcome });
      ended.push({ toolUseId: c.toolUseId, executionId: c.executionId, parent: c.parent, outcome, label, id: c.id });
      return false;
    });
    for (const toolUseId of ids) {
      if (!ended.some(c => c.toolUseId === toolUseId && c.parent === event.parentToolUseId && c.executionId === event.executionId)) ended.push({
        toolUseId, parent: event.parentToolUseId, executionId: event.executionId,
        outcome: outcomeOf(toolUseId), label: event.fact && factLabel(event.fact),
      });
    }
    if (remaining.length !== calls.length) replace(l, remaining);
    l.book = { calls: [], version: 0, ...l.book, ended: ended.slice(-SESSION_STEPS_KEEP) };
  }

  function progress(id: SessionId, event: ToolUpdate) {
    const l = live.get(id);
    const calls = l?.book?.calls;
    if (!l || !calls || l.activity === "stopping") return;
    const call = match(calls, event);
    if (!call || (event.historyOnly && !event.outcome)) {
      const closed = l.book?.ended?.find(c => c.toolUseId === event.toolUseId && c.executionId === event.executionId && c.parent === event.parentToolUseId);
      if (closed?.id && event.historyOnly && !event.outcome && event.title && closed.label !== event.title) {
        const { id: messageId, toolUseId, outcome } = closed;
        const label = activityTitle(event.title);
        if (label) {
          ctx.write(p => save(ctx, p, id, { id: messageId, toolUseId }, { label, outcome }));
          closed.label = label;
        }
      } else if (closed?.id && closed.label && closed.outcome === "received" && event.outcome) {
        const outcome = event.outcome;
        const { id: messageId, toolUseId, label } = closed;
        ctx.write(p => save(ctx, p, id, { id: messageId, toolUseId }, { label, outcome }));
        closed.outcome = outcome;
      }
      return;
    }
    if (event.outcome !== undefined) {
      const label = event.title === undefined || event.at < call.updatedAt ? call.title : activityTitle(event.title);
      ctx.write(p => {
        save(ctx, p, id, call, { label: label ?? call.base, outcome: event.outcome });
        updateLive(p, id, next => replace(next, calls.filter(c => c !== call && (c.background || c.parent !== call.toolUseId || c.executionId !== call.executionId))));
      });
      return;
    }
    if (event.at < call.updatedAt) return;
    const title = event.title === undefined ? call.title : activityTitle(event.title);
    const prior = call.title?.match(/^(.*) (\d+) of (\d+)$/);
    const count = title?.match(/^(.*) (\d+) of (\d+)$/);
    if (prior && count && prior[1] === count[1] && prior[3] === count[3] && Number(count[2]) < Number(prior[2])) return;
    const next = { ...call, updatedAt: event.at, startedAt: call.startedAt ?? event.startedAt ?? event.at,
      taskId: event.taskId ?? call.taskId, runId: event.runId ?? call.runId,
      background: event.background ?? (call.background || l.backgroundTaskList?.some(t => t.id === event.taskId) === true), title };
    if (next.title === call.title && next.background === call.background && next.startedAt === call.startedAt &&
        next.taskId === call.taskId && next.runId === call.runId) return;
    replace(l, calls.map(c => c === call ? next : c));
    if (title === null && call.title != null || next.background !== call.background) {
      forget(id);
      flush(id);
    } else if (!timers.has(id)) {
      timers.set(id, setTimeout(() => {
        timers.delete(id);
        flush(id);
      }, TOOL_ACTIVITY_INTERVAL_MS));
    }
  }
  return { describe, start, finish, progress, forget, close: () => { for (const id of timers.keys()) forget(id); } };
}
