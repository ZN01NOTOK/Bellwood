import type { TriggerEventReminder, TriggerEventRule } from "../../shared/trigger-event.ts";
import type { CheckFacts } from "../triggers/check-protocol.ts";
import type { LedgerContext, Pending } from "./context.ts";
import { bindTriggerRemindersIn, enqueueTriggerWakeIn } from "./trigger-delivery.ts";
import { recordTriggerEventRunIn, updateTriggerEventRunIn } from "./trigger-event-runs.ts";
import { triggerHistory, type HistoryMatch } from "./trigger-history.ts";
import { activeTriggerEvents } from "./trigger-store.ts";
import type { WorkerTriggerFact } from "./workers/types.ts";

type Schedule = (p: Pending, item: TriggerEventReminder, facts: CheckFacts) => void;

function checkFacts(fact: WorkerTriggerFact, history: ReturnType<typeof triggerHistory>): CheckFacts {
  const { kind, workerId, messageId, role, groupId, reportedCommit, prUrl, status, reportedVerdict } = fact;
  if (kind === "worker-brief") throw new Error("Unexpected check on first brief");
  return {
    event: {
      kind, workerId, messageId, role: role ?? null, groupId: groupId ?? null,
      status: kind === "turn-failed" ? "failed" : reportedVerdict ?? status ?? null,
      reportedCommit: reportedCommit ?? null, prUrl: prUrl ?? null,
    },
    history: history.scriptHistory(),
  };
}

function evidence(rule: TriggerEventRule, fact: WorkerTriggerFact, result: Extract<HistoryMatch, { result: "match" }>) {
  const details = [
    fact.groupId && `任务组 #${fact.groupId}`,
    fact.reportedVerdict ?? fact.status,
    rule.event.nth && `第 ${rule.event.nth} 次符合条件的交回`,
    result.workerIds?.map((id, i) => `Worker #${id}（消息 #${result.messageIds![i]}）`).join(" → "),
  ];
  return details.filter(Boolean).join("，");
}

export function matchTriggerEventIn(ctx: LedgerContext, p: Pending, fact: WorkerTriggerFact, schedule?: Schedule) {
  const { db } = ctx;
  const { pmId, kind, sourceId, messageId, workerId, groupId } = fact;
  const firedAt = ctx.now();
  const rules = activeTriggerEvents(db, pmId, kind, firedAt);
  if (!rules.length) return;
  const history = triggerHistory(db, pmId, fact);
  const attached: TriggerEventReminder[] = [];
  let facts: CheckFacts | undefined;
  for (const rule of rules) {
    const { event, revision, name, id: triggerId } = rule;
    const result = history.match(event);
    if (result.result === "no_match") continue;
    const wake = !!(event.wake || event.check);
    const key = { pmId, triggerId, revision, kind, sourceId, sourceMessageId: messageId, workerId, groupId };
    const reason = result.result === "unknown" ? result.reason : evidence(rule, fact, result);
    const silent = !wake && !fact.sourceMessageId;
    const runId = recordTriggerEventRunIn(db, {
      ...key, delivery: wake ? "wake" : "attached", firedAt,
      status: result.result === "unknown" ? "unknown" : silent ? "cancelled" : "checking",
      reason: silent && result.result === "match" ? "原流程未通知 PM" : reason || undefined,
    });
    if (!runId || result.result === "unknown" || silent) continue;
    const item = { ...key, runId, name, body: reason ? `依据：${reason}\n${rule.body}` : rule.body };
    if (event.check) {
      if (schedule) schedule(p, item, facts ??= checkFacts(fact, history));
      else updateTriggerEventRunIn(db, runId, { status: "failed", reason: "检查服务未接入", updatedAt: firedAt });
    } else if (wake) enqueueTriggerWakeIn(ctx, p, item);
    else attached.push(item);
  }
  bindTriggerRemindersIn(ctx, p, messageId, attached);
}
