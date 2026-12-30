import { ownerInput } from "./search-grant.ts";
import { WAITING_ASK_QUESTION_CHARS, WAITING_ASKS_LISTED_MAX } from "../../shared/limits.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import type { AgendaFooter } from "../../shared/pm-agenda.ts";
import type { Db } from "../store/index.ts";

export function withAskReminder(db: Db, session: number, ids: readonly number[], footer: AgendaFooter): AgendaFooter {
  const inputs = db.all<{ id: number; pm: number; meta: string | null }>(
    `SELECT m.id, s.pm_id pm, m.meta FROM messages m JOIN agent_sessions s ON s.id=m.session_id
      WHERE s.role='pm' AND s.id=? AND m.conversation_id=s.conversation_id AND m.worker_id IS NULL
        AND m.id IN (SELECT value FROM json_each(?)) AND m.sender='user' AND m.kind='text'
        AND length(trim(m.text))>0 AND (m.meta IS NULL OR json_valid(m.meta)) ORDER BY m.id`, session, JSON.stringify(ids));
  const first = inputs[0];
  if (!first || inputs.length !== ids.length || !inputs.every(i => ownerInput(i.meta))) return footer;
  const cards = db.all<{ id: number; message: number; question: string }>(
    `SELECT i.id, m.id message, substr(i.question,1,?) question FROM router_items i
      JOIN messages m ON m.id=i.ask_message_id JOIN agent_sessions s ON s.id=m.session_id AND s.pm_id=i.pm_id
      LEFT JOIN messages prior ON prior.id=m.meta->>'$.askHintIn'
      WHERE i.pm_id=? AND i.kind='decision' AND i.status='pending' AND m.id<?
        AND m.sender='agent' AND m.meta->>'$.needsUser'=1 AND m.meta->>'$.gateRef' IS NULL
        AND (m.meta->>'$.askHintIn' IS NULL OR prior.status IN ('queued','failed'))
      ORDER BY i.id LIMIT ?`, WAITING_ASK_QUESTION_CHARS, first.pm, first.id, WAITING_ASKS_LISTED_MAX + 1);
  if (!cards.length) return footer;
  // A follow-up may join earlier inputs that are no longer in this batch.
  const active = db.all<{ valid: number; meta: string | null }>(
    `SELECT sender='user' AND kind='text' AND worker_id IS NULL valid, meta
       FROM messages WHERE session_id=? AND status IN ('delivered','processing')`, session);
  if (!active.every(i => i.valid && ownerInput(i.meta))) return footer;
  const shown = cards.slice(0, WAITING_ASKS_LISTED_MAX);
  const lines = shown.map(({ id, question }) =>
    `【系统】Card #${id} is still waiting (${JSON.stringify(question.split(/\r?\n/, 1)[0])}). If this message answers it, handle the answer and run ${HUB_COMMAND} ask close ${id}. Otherwise leave it open.`);
  if (cards.length > shown.length) lines.push(`See ${HUB_COMMAND} ask list for the rest.`);
  const askHints = shown.map(card => card.message);
  if (footer.kind === "none") return { kind: "hint", askHints, text: lines.join("\n") };
  return { ...footer, askHints, text: [footer.text, ...lines].filter(Boolean).join("\n") };
}
