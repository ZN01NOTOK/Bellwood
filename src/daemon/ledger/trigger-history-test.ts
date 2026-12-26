import { TASK_GROUP_SCAN_ROWS, TRIGGER_RATE_WINDOW_MS, TRIGGER_TRIAL_CONTEXT_ROWS, TRIGGER_TRIAL_EXAMPLES } from "../../shared/limits.ts";
import type { Db } from "../store/index.ts";
import { historyReader, triggerHistory, type HistoryFact, type HistoryMatch, type HistoryReader, type HistoryRule } from "./trigger-history.ts";
import { groupWindow, messageWindow, startWindow, type HistoryRow, type HistoryWindow } from "./trigger-history-read.ts";

function sample(db: Db, pmId: number, rule: HistoryRule) {
  if (rule.kind === "worker-brief" || (rule.kind === "before-worker-start" && rule.groupId == null)) {
    return { scope: "workers", ...startWindow(db, pmId) };
  }
  if (rule.groupId != null && rule.kind !== "turn-failed") {
    return { scope: "group", ...groupWindow(db, pmId, rule.groupId, Number.MAX_SAFE_INTEGER) };
  }
  return { scope: "messages", ...messageWindow(db, pmId, Number.MAX_SAFE_INTEGER) };
}

// Replay newest first. An older fact can only see a prefix of the same bounded sample.
function replayReader(db: Db, pmId: number, base: ReturnType<typeof sample>, rule: HistoryRule) {
  const windows = new Map<string, HistoryWindow>();
  if (base.scope === "group") windows.set("group" + rule.groupId, base);
  const load = historyReader(db, pmId);
  let contextRows = 0;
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
    const rows = window.rows.filter(r => r.id <= through);
    return { rows, truncated: window.truncated };
  };
  return { read, count: () => contextRows };
}

function candidate(kind: HistoryRule["kind"], row: HistoryRow): HistoryFact | undefined {
  const { workerId, roleId, groupId, messageId, status, eventId } = row;
  if (!workerId) return;
  if (kind === "before-worker-start") {
    if (!row.dispatch || !groupId) return;
    return { kind, workerId, roleId, groupId, throughEventId: row.dispatch - 1 };
  }
  if (kind === "worker-brief") return { kind, workerId, roleId, messageId };
  if (kind === "turn-failed") {
    if (row.event !== "turn_failed" || row.stopped) return;
    return { kind, workerId, roleId, messageId };
  }
  if (row.event !== "report" && row.action !== "report") return;
  if (kind === "review-result") {
    if (row.verification !== "verified") return;
  } else if (row.verification != null || status === "unformatted") return;
  return { kind, workerId, roleId, groupId, status, messageId, throughEventId: eventId };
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

export function testTriggerHistory(db: Db, pmId: number, rule: HistoryRule, groupId?: number) {
  if (groupId != null && rule.groupId != null && rule.groupId !== groupId) throw new Error("Task group conflicts with trigger scope");
  const scoped = { ...rule, groupId: groupId ?? rule.groupId };
  const base = sample(db, pmId, scoped);
  const reader = replayReader(db, pmId, base, scoped);
  const examples: { at: number; workerId: number; messageId: number | null; outcome: HistoryMatch }[] = [];
  const reasons: Record<string, number> = {};
  const times: number[] = [];
  const workers = new Set<number>();
  const covered: number[] = [];
  let unknown = 0;
  let evaluated = 0;
  for (const row of base.rows.toReversed()) {
    const at = (rule.kind === "worker-brief" ? row.briefAt : rule.kind === "review-result" ? row.checkedAt : null) ?? row.at;
    if (at != null) covered.push(at);
    const fact = candidate(rule.kind, row);
    if (!fact) continue;
    evaluated++;
    const missing = rule.kind !== "before-worker-start" && !fact.messageId;
    const outcome: HistoryMatch = missing ? { result: "unknown", reason: "source_missing" }
      : triggerHistory(db, pmId, fact, reader.read).match(scoped);
    if (outcome.result === "unknown") {
      unknown++;
      reasons[outcome.reason] = (reasons[outcome.reason] ?? 0) + 1;
    } else if (outcome.result === "match") {
      times.push(at);
      workers.add(row.workerId!);
    }
    if (outcome.result !== "no_match" && examples.length < TRIGGER_TRIAL_EXAMPLES) {
      examples.push({ at, workerId: row.workerId!, messageId: fact.messageId ?? null, outcome });
    }
  }
  return {
    scope: base.scope, scanned: base.rows.length, contextRows: reader.count(), truncated: base.truncated,
    from: covered.length ? Math.min(...covered) : null, to: covered.length ? Math.max(...covered) : null,
    evaluated, matches: times.length, workers: workers.size, peakHour: peakHour(times), unknown, reasons, examples,
  };
}
