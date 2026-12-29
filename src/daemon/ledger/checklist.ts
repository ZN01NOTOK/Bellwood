import { randomUUID } from "node:crypto";
import { CHECKLIST_MESSAGE_KIND, applyChecklistUpdate, checklistOf, sameChecklist, turnChecklist, type ChecklistMessageMeta } from "../../shared/checklist.ts";
import type { AgentSessionRow, SessionId } from "../../shared/domain.ts";
import type { AgentChecklistEvent, AgentToolResultEvent } from "../../shared/driver.ts";
import { hubChecklistUpdate, type HubChecklistRequest } from "../../shared/hub-checklist.ts";
import { toolAction } from "../../shared/step-labels.ts";
import { heldChanges, noteTool, releaseAllCalls, requestCall, routeUpdate, settleCalls, type ChecklistCalls, type ListedChange } from "./checklist-calls.ts";
import { countOutputRows, fail, type LedgerContext, type Pending } from "./context.ts";
import { parseMessageMeta } from "./rows.ts";
import type { LedgerTurns } from "./turns.ts";

export const PROCESS_MESSAGE_KINDS_SQL = `('tool', '${CHECKLIST_MESSAGE_KIND}')`;

interface ChecklistMessageFields {
  kind: typeof CHECKLIST_MESSAGE_KIND;
  text: string;
  meta: ChecklistMessageMeta;
  dedupeKey: string;
}

type InsertChecklist = (p: Pending, session: AgentSessionRow, fields: ChecklistMessageFields) => boolean;
export type ChecklistTurns = Pick<LedgerTurns, "recordChecklistOutputIn" | "lastWorkOf" | "noteWorkIn">;

export function createLedgerChecklist({ db, now }: LedgerContext, insert: InsertChecklist, turns: () => ChecklistTurns) {
  /** Forgotten when a turn or session ends; a daemon crash loses only steps that were not listed yet. */
  const pending = new Map<SessionId, ChecklistCalls>();
  const isOpen = (session: AgentSessionRow) => session.conversationId !== null && session.status !== "ended";
  const itemsOf = (raw: string | null) => checklistOf({ kind: CHECKLIST_MESSAGE_KIND, meta: parseMessageMeta(CHECKLIST_MESSAGE_KIND, raw) }) ?? [];
  const current = (sessionId: SessionId) =>
    itemsOf(db.get<{ snapshot: string }>("SELECT snapshot FROM session_checklists WHERE session_id = ?", sessionId)?.snapshot ?? null);

  const store = (p: Pending, session: AgentSessionRow, { uuid, update, activity }: ListedChange) => {
    const prev = current(session.id);
    const checklist = applyChecklistUpdate(prev, update);
    if (sameChecklist(prev, checklist)) return;
    const baseline = itemsOf(db.get<{ baseline: string }>("SELECT baseline FROM session_checklist_turns WHERE session_id = ?", session.id)?.baseline ?? null);
    const { visible, unchanged } = turnChecklist(baseline, checklist);
    const inserted = insert(p, session, {
      kind: CHECKLIST_MESSAGE_KIND,
      text: "",
      meta: { checklist: visible, ...(activity && { activity }) },
      dedupeKey: `checklist:${session.id}:${uuid}`,
    });
    if (inserted) {
      turns().recordChecklistOutputIn(p, session);
      const snapshot = db.run(
        `INSERT INTO session_checklists (session_id, snapshot) VALUES (?, ?)
         ON CONFLICT (session_id) DO UPDATE SET snapshot = excluded.snapshot`,
        session.id,
        JSON.stringify({ checklist }),
      );
      countOutputRows(p, snapshot.changes);
      if (unchanged !== baseline) {
        const result = db.run("UPDATE session_checklist_turns SET baseline = ? WHERE session_id = ?", JSON.stringify({ checklist: unchanged }), session.id);
        countOutputRows(p, result.changes);
      }
    }
  };

  /** The list as if every confirmed step were listed. Work changes it; listing held steps later does not. */
  const listWithHeld = (sessionId: SessionId, calls: ChecklistCalls) =>
    heldChanges(calls).reduce((list, { update }) => applyChecklistUpdate(list, update), current(sessionId));

  // The copy replaces the pending calls only after the commit, so a rolled-back write leaves them unchanged.
  const change = (p: Pending, session: AgentSessionRow, run: (calls: ChecklistCalls) => ListedChange[]) => {
    if (!isOpen(session)) return;
    const calls = structuredClone(pending.get(session.id) ?? new Map()) as ChecklistCalls;
    const work = turns().lastWorkOf(session.id);
    const before = listWithHeld(session.id, calls);
    const changes = run(calls);
    p.after.push(() => {
      if (calls.size === 0) pending.delete(session.id);
      else pending.set(session.id, calls);
    });
    for (const listed of changes) store(p, session, listed);
    turns().noteWorkIn(p, session, sameChecklist(before, listWithHeld(session.id, calls)) ? work : null);
  };
  const changePending = (p: Pending, session: AgentSessionRow, run: (calls: ChecklistCalls) => ListedChange[]) => {
    if (pending.has(session.id)) change(p, session, run);
  };

  const apply = (p: Pending, session: AgentSessionRow, { uuid, update, parentToolUseId }: AgentChecklistEvent) => {
    if (parentToolUseId !== undefined) return;
    change(p, session, (calls) => {
      if (update.kind === "request") return requestCall(calls, update);
      const listed = routeUpdate(calls, update);
      return listed === null ? [] : [{ uuid, update: listed }];
    });
  };

  const fromHub = (p: Pending, session: AgentSessionRow, request: HubChecklistRequest): void => {
    if (!isOpen(session)) throw fail("conflict", "会话已关闭，不能更新进度清单");
    const result = hubChecklistUpdate(request, current(session.id));
    if (!result.ok) throw fail("invalid", result.error);
    apply(p, session, { type: "agent.checklist", uuid: randomUUID(), update: result.update, at: now() });
  };

  const endTurn = (sessionId: SessionId): void => {
    db.run(
      `INSERT INTO session_checklist_turns (session_id, baseline)
       SELECT session_id, snapshot FROM session_checklists WHERE session_id = ?
       ON CONFLICT (session_id) DO UPDATE SET baseline = excluded.baseline`,
      sessionId,
    );
  };

  return {
    apply, fromHub, endTurn,
    noteTool: (p: Pending, session: AgentSessionRow, toolUseId: string) => changePending(p, session, (calls) => { noteTool(calls, toolUseId); return []; }),
    settle: (p: Pending, session: AgentSessionRow, event: AgentToolResultEvent) =>
      changePending(p, session, (calls) => settleCalls(calls, event.toolUseIds, event.checklist)),
    /** Lists every confirmed step and forgets the rest, so a late result cannot reach the next turn. */
    release: (p: Pending, session: AgentSessionRow) => changePending(p, session, releaseAllCalls),
    forget: (sessionId: SessionId) => { pending.delete(sessionId); },
  };
}

export function isChecklistToolCall(name: string): boolean {
  const action = toolAction(name);
  return action === "todo" || action === "todo_read";
}
