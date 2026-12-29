import { MAX_TASK_BYTES } from "../../shared/limits.ts";
import { publishTriggerResultsIn } from "./trigger-event-summary.ts";
import type { TriggerEventReminder, TriggerEventRule } from "../../shared/trigger-event.ts";
import type { CheckFacts } from "../triggers/check-protocol.ts";
import type { LedgerContext, Pending } from "./context.ts";
import { bindTriggerRemindersIn, enqueueFixedWakesIn } from "./trigger-delivery.ts";
import { recordTriggerEventRunsIn, updateTriggerEventRunIn, type NewTriggerEventRun } from "./trigger-event-runs.ts";
import { triggerHistory, type HistoryMatch } from "./trigger-history.ts";
import { activeTriggerEvents } from "./trigger-store.ts";
import { stageResourceWork } from "./workers/manual-resume.ts";
import type { WorkerTriggerFact } from "./workers/types.ts";

type Schedule = (p: Pending, item: TriggerEventReminder, facts: CheckFacts) => void;

function eventStatus(fact: WorkerTriggerFact) {
  if (fact.status === "unformatted") return null;
  return fact.kind === "review-result" ? fact.reportedVerdict ?? fact.status : fact.status;
}

function checkFacts(fact: WorkerTriggerFact, history: ReturnType<typeof triggerHistory>): CheckFacts {
  const { kind, workerId, messageId, role, groupId, reportedCommit, prUrl } = fact;
  if (kind === "worker-brief") throw new Error("Unexpected check on first brief");
  return {
    event: {
      kind, workerId, messageId, role: role ?? null, groupId: groupId ?? null,
      status: kind === "turn-failed" ? "failed" : eventStatus(fact) ?? null,
      reportedCommit: reportedCommit ?? null, prUrl: prUrl ?? null,
    },
    history: history.scriptHistory(),
  };
}

function evidence(rule: TriggerEventRule, fact: WorkerTriggerFact, result: Extract<HistoryMatch, { result: "match" }>) {
  const details = [
    fact.groupId && `任务组 #${fact.groupId}`,
    eventStatus(fact),
    rule.event.nth && `第 ${rule.event.nth} 次符合条件的交回`,
    result.workerIds?.map((id, i) => `Worker #${id}（消息 #${result.messageIds![i]}）`).join(" → "),
  ];
  return details.filter(Boolean).join("，");
}

export function matchTriggerEventIn(ctx: LedgerContext, p: Pending, fact: WorkerTriggerFact, schedule: Schedule) {
  const { db } = ctx;
  const { pmId, kind, sourceId, messageId, workerId, groupId } = fact;
  const firedAt = ctx.now();
  const rules = activeTriggerEvents(db, pmId, kind, firedAt);
  if (!rules.length) return;
  const history = triggerHistory(db, pmId, { ...fact, groupId: groupId ?? null });
  const attached: TriggerEventReminder[] = [];
  const wakes = new Map<number | null, TriggerEventReminder[]>();
  const runs: NewTriggerEventRun[] = [];
  const matches: { rule: TriggerEventRule; reason: string }[] = [];
  let facts: CheckFacts | undefined;
  for (const rule of rules) {
    const { event, revision, id: triggerId } = rule;
    const result = history.match(event);
    if (result.result === "no_match") continue;
    const wake = !!(event.wake || event.check);
    const key = { pmId, triggerId, revision, kind, sourceId, sourceMessageId: messageId, workerId, groupId };
    const reason = result.result === "unknown" ? result.reason : evidence(rule, fact, result);
    const silent = !wake && !fact.sourceMessageId;
    runs.push({
      ...key, delivery: wake ? "wake" : "attached", firedAt,
      status: result.result === "unknown" ? "unknown" : silent ? "cancelled" : "checking",
      reason: silent && result.result === "match" ? "原流程未通知 PM" : reason || undefined,
    });
    if (!silent && result.result === "match") matches.push({ rule, reason });
  }
  const ids = recordTriggerEventRunsIn(db, runs);
  for (const { rule, reason } of matches) {
    const { event, revision, name, id: triggerId } = rule;
    const runId = ids.get(triggerId);
    if (!runId) continue;
    const item = { pmId, triggerId, revision, kind, sourceId, sourceMessageId: messageId, workerId, groupId, runId, name,
      body: reason ? `依据：${reason}\n${rule.body}` : rule.body };
    if (event.check) {
      try {
        const input = facts ??= checkFacts(fact, history);
        stageResourceWork(db, p, staged => schedule(staged, item, input));
      } catch {
        updateTriggerEventRunIn(db, runId, { status: "failed", reason: "launch", updatedAt: firedAt });
      }
    } else if (event.wake) {
      const group = wakes.get(rule.expiresAt) ?? [];
      group.push(item);
      wakes.set(rule.expiresAt, group);
    } else attached.push(item);
  }
  for (const group of wakes.values()) {
    let batch: TriggerEventReminder[] = [];
    let bytes = 0;
    for (const item of group) {
      const size = Buffer.byteLength(JSON.stringify(item));
      if (bytes + size > MAX_TASK_BYTES) {
        enqueueFixedWakesIn(ctx, p, batch);
        batch = [];
        bytes = 0;
      }
      batch.push(item);
      bytes += size;
    }
    enqueueFixedWakesIn(ctx, p, batch);
  }
  bindTriggerRemindersIn(ctx, p, messageId, attached);
  publishTriggerResultsIn(db, p, [...ids.values()]);
}
