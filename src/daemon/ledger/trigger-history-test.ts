import { TASK_GROUP_SCAN_ROWS, TRIGGER_RATE_WINDOW_MS, TRIGGER_TRIAL_CONTEXT_ROWS, TRIGGER_TRIAL_EXAMPLES } from "../../shared/limits.ts";
import type { TriggerEvent, TriggerEventTestResult } from "../../shared/trigger-event.ts";
import type { Db } from "../store/index.ts";
import { historyReader, triggerHistory, type HistoryFact, type HistoryMatch, type HistoryReader } from "./trigger-history.ts";
import { groupWindow, messageWindow, startWindow, type HistoryRow, type HistoryWindow } from "./trigger-history-read.ts";

function sample(db: Db, pmId: number, rule: TriggerEvent) {
  if (rule.kind === "worker-brief" || (rule.kind === "before-worker-start" && rule.groupId == null)) {
    return { scope: "workers", ...startWindow(db, pmId) };
  }
  if (rule.groupId != null && rule.kind !== "turn-failed") {
    return { scope: "group", ...groupWindow(db, pmId, rule.groupId, Number.MAX_SAFE_INTEGER, rule.kind === "before-worker-start") };
  }
  return { scope: "messages", ...messageWindow(db, pmId, Number.MAX_SAFE_INTEGER) };
}

// Replay newest first. An older fact can only see a prefix of the same bounded sample.
function replayReader(db: Db, pmId: number, base: ReturnType<typeof sample>, rule: TriggerEvent) {
  const windows = new Map<string, HistoryWindow>();
  if (base.scope === "group") windows.set("group" + rule.groupId, base);
  const load = historyReader(db, pmId);
  let contextRows = 0;
  let complete = !base.truncated;
  const read: HistoryReader = (scope, id, through) => {
    const key = scope + id;
    let window = windows.get(key);
    if (!window) {
      if (contextRows + TASK_GROUP_SCAN_ROWS > TRIGGER_TRIAL_CONTEXT_ROWS) return undefined;
      window = load(scope, id, through);
      if (!window) return undefined;
      contextRows += window.rows.length;
      windows.set(key, window);
    }
    if (window.truncated) complete = false;
    const rows = window.rows.filter(r => r.id <= through);
    return { rows, truncated: window.truncated };
  };
  return { read, complete: () => complete };
}

function candidate(kind: TriggerEvent["kind"], row: HistoryRow): HistoryFact | undefined {
  const { workerId, roleId, messageId, status, eventId } = row;
  const id = kind === "worker-brief" ? row.briefGroupId : row.groupId;
  const groupId = id ?? (row.groupKnown ? null : undefined);
  if (!workerId) return;
  if (kind === "before-worker-start") {
    if (!row.dispatch || !groupId || row.explicitGroupStart === 0) return;
    return { kind, workerId, roleId, groupId, throughEventId: row.dispatch - 1 };
  }
  if (kind === "worker-brief") {
    if (row.waiting) return;
    return { kind, workerId, roleId, messageId, groupId };
  }
  if (kind === "turn-failed") {
    if (row.event !== "turn_failed" || row.stopped === 1) return;
    return { kind, workerId, roleId, messageId, groupId };
  }
  if (row.event !== "report" && row.action !== "report") return;
  if (kind === "review-result") {
    if (row.verification !== "verified" && row.verification !== "graph-result" && row.verification !== "unconfirmed") return;
  } else if ((row.verification != null && row.verification !== "report-unconfirmed") || status === "unformatted") return;
  return { kind, workerId, roleId, groupId, status, messageId, throughEventId: eventId };
}

function missingEvidence(fact: HistoryFact, row: HistoryRow) {
  if (fact.kind === "before-worker-start") return row.explicitGroupStart === 1 ? undefined : "dispatch_scope_missing";
  if (!fact.messageId) return "source_missing";
  if (fact.kind === "turn-failed" && row.stopped < 0) return "stop_source_missing";
  if (fact.kind === "review-result" && row.verification === "unconfirmed") return "review_unconfirmed";
  if (fact.kind === "report" && row.verification === "report-unconfirmed") return "report_unconfirmed";
}

function peakHour(times: number[]) {
  times.sort((a, b) => a - b);
  let peak = 0;
  let left = 0;
  for (const [i, at] of times.entries()) {
    while (at - times[left]! >= TRIGGER_RATE_WINDOW_MS) left++;
    peak = Math.max(peak, i + 1 - left);
  }
  return peak;
}

export function testTriggerHistory(db: Db, pmId: number, event: TriggerEvent, groupId?: number): TriggerEventTestResult {
  if (groupId != null && event.groupId != null && event.groupId !== groupId) throw new Error("Task group conflicts with trigger scope");
  const scoped = { ...event, groupId: groupId ?? event.groupId };
  const base = sample(db, pmId, scoped);
  const reader = replayReader(db, pmId, base, scoped);
  const examples: TriggerEventTestResult["examples"] = [];
  const times: number[] = [];
  const covered: number[] = [];
  let unknown = 0;
  for (const row of base.rows.toReversed()) {
    const at = (event.kind === "worker-brief" ? row.briefAt : event.kind === "review-result" ? row.checkedAt : null) ?? row.at;
    if (at != null) covered.push(at);
    const fact = candidate(event.kind, row);
    if (!fact) continue;
    const reason = missingEvidence(fact, row);
    const rule = base.scope === "group" ? event : scoped;
    const check = triggerHistory(db, pmId, fact, reader.read);
    const result = check.match(reason ? { ...rule, nth: undefined, serial: undefined } : rule);
    const outcome: HistoryMatch = reason && result.result !== "no_match" ? { result: "unknown", reason } : result;
    if (outcome.result === "no_match") continue;
    if (outcome.result === "unknown") unknown++;
    else times.push(at);
    if (examples.length < TRIGGER_TRIAL_EXAMPLES) {
      examples.push({
        kind: event.kind, sourceId: fact.messageId ? String(fact.messageId) : "event:" + (row.dispatch ?? row.id),
        sourceMessageId: row.silent ? undefined : fact.messageId ?? undefined, workerId: fact.workerId ?? undefined, groupId: fact.groupId ?? undefined,
        result: outcome.result, reason: outcome.result === "unknown" ? outcome.reason : event.check ? "check_not_run" : undefined,
      });
    }
  }
  return {
    scanned: base.rows.length, matched: times.length, unknown, complete: reader.complete() && !unknown,
    from: covered.length ? Math.min(...covered) : null, through: covered.length ? Math.max(...covered) : null,
    peakPerHour: peakHour(times), examples,
  };
}
