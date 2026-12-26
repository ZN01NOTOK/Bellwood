import type { WorkerLineStatus } from "../../shared/domain.ts";
import { TRIGGERS_PER_PM_MAX } from "../../shared/limits.ts";
import type { TriggerEvent, TriggerEventKind } from "../../shared/trigger-event.ts";
import { WORKER_REPORT_STATUSES, type WorkerReportStatus } from "../../shared/worker.ts";
import type { Db } from "../store/index.ts";
import { groupWindow, messageWindow, type HistoryRow, type HistoryWindow } from "./trigger-history-read.ts";

export interface HistoryFact {
  kind: TriggerEventKind;
  workerId?: number | null;
  roleId: number | null;
  groupId?: number | null;
  status?: WorkerLineStatus | null;
  messageId?: number | null;
  throughEventId?: number | null;
}

export type HistoryMatch =
  | { result: "match"; workerIds?: number[]; messageIds?: number[] }
  | { result: "no_match" }
  | { result: "unknown"; reason: string };

const no = { result: "no_match" } as const;
const yes = { result: "match" } as const;
const unknown = (reason: string): HistoryMatch => ({ result: "unknown", reason });

const statuses = new Set<string | null | undefined>(WORKER_REPORT_STATUSES);
const validStatus = (status: WorkerLineStatus | null | undefined): status is WorkerReportStatus => statuses.has(status);

function filter(rule: TriggerEvent, fact: HistoryFact): HistoryMatch {
  if (rule.kind !== fact.kind || (rule.roleId != null && rule.roleId !== fact.roleId)) return no;
  if (fact.kind === "report" && fact.status === "unformatted") return no;
  if (fact.kind === "report" && !validStatus(fact.status)) return unknown("status_missing");
  if (rule.role && rule.roleId == null) return unknown("role_unresolved");
  if (rule.groupId != null && fact.groupId !== rule.groupId) return fact.groupId == null ? unknown("group_missing") : no;
  if (rule.status != null && fact.kind !== "before-worker-start") {
    if (fact.status == null) return unknown("status_missing");
    if (rule.status !== fact.status) return no;
  }
  return yes;
}

function ordinary(row: HistoryRow): row is HistoryRow & { workerId: number; messageId: number; status: WorkerReportStatus } {
  return row.workerId != null && row.messageId != null && row.event === "report" && row.verification == null && validStatus(row.status);
}

function nth(rule: TriggerEvent, fact: HistoryFact, history: HistoryWindow): HistoryMatch {
  const { rows, truncated } = history;
  const last = rows.at(-1);
  if (!last || last.messageId !== fact.messageId || last.workerId !== fact.workerId || !ordinary(last)) return unknown("report_missing");
  let count = 0;
  let missing = false;
  for (const row of rows) {
    if (!row.messageId || (row.status !== "unformatted" && !validStatus(row.status))) missing = true;
    if (!ordinary(row) || (rule.status != null && row.status !== rule.status)) continue;
    if (rule.groupId != null && !row.groupKnown) missing = true;
    if (rule.groupId == null || rule.groupId === row.groupId) count++;
    if (count > rule.nth!) return no;
  }
  if (last.eventId != null && last.eventId > (last.evidenceEnd ?? 0)) return unknown("history_truncated");
  if (missing || truncated) return unknown(missing ? "report_missing" : "history_truncated");
  return count === rule.nth ? yes : no;
}

function serial(rule: TriggerEvent, fact: HistoryFact, history: HistoryWindow): HistoryMatch {
  const before = fact.kind === "before-worker-start";
  const last = history.rows.at(-1);
  if (!before && (!last || last.eventId !== fact.throughEventId || !ordinary(last) ||
      last.workerId !== fact.workerId || last.messageId !== fact.messageId)) return unknown("report_missing");
  if (!before && history.rows.some(row => row !== last && row.workerId === fact.workerId &&
      ordinary(row) && (rule.status == null || rule.status === row.status))) return no;
  const dispatched = new Map<number, number>();
  const seen = new Set<number>();
  const uncertain = new Set<number>();
  const chain: HistoryRow[] = [];
  let gap = history.truncated ? "history_truncated" : "";
  for (const row of history.rows) {
    if (row.dispatch && row.workerId) dispatched.set(row.workerId, row.dispatch);
    if (row.action !== "report") continue;
    if (!row.workerId || !row.messageId || row.event !== "report" || (row.status !== "unformatted" && !validStatus(row.status))) {
      gap = "report_missing";
      if (row.workerId) uncertain.add(row.workerId);
      continue;
    }
    if (uncertain.has(row.workerId)) continue;
    if (!ordinary(row) || (rule.roleId != null && row.roleId !== rule.roleId) ||
        (rule.status != null && row.status !== rule.status)) continue;
    if (seen.has(row.workerId)) continue;
    seen.add(row.workerId);
    const start = dispatched.get(row.workerId);
    if (!start) {
      gap ||= "dispatch_unverified";
      continue;
    }
    if (start > (chain.at(-1)?.id ?? 0)) chain.push(row);
  }
  if (!before && chain.at(-1) !== last) return gap ? unknown(gap) : no;
  if (chain.length < rule.serial!) return gap ? unknown(gap) : no;
  const evidence = chain.slice(-rule.serial!);
  return { result: "match", workerIds: evidence.map(r => r.workerId!), messageIds: evidence.map(r => r.messageId!) };
}

export type HistoryReader = (scope: "group" | "worker", id: number, through: number) => HistoryWindow | undefined;

export function historyReader(db: Db, pmId: number): HistoryReader {
  return (scope, id, through) => scope === "group" ? groupWindow(db, pmId, id, through) : messageWindow(db, pmId, through, id);
}

// One instance belongs to one trusted business fact, including both immutable cutoffs.
export function triggerHistory(db: Db, pmId: number, fact: HistoryFact, read = historyReader(db, pmId)) {
  let group: HistoryWindow | undefined;
  let worker: HistoryWindow | undefined;
  const decisions = new Map<string, HistoryMatch>();
  function groupHistory() {
    if (fact.groupId == null || fact.throughEventId == null) return undefined;
    return group ??= read("group", fact.groupId, fact.throughEventId);
  }
  function workerHistory() {
    if (fact.workerId == null || fact.messageId == null) return undefined;
    return worker ??= read("worker", fact.workerId, fact.messageId);
  }
  function match(rule: TriggerEvent): HistoryMatch {
    const simple = filter(rule, fact);
    if (simple.result !== "match" || (!rule.nth && !rule.serial)) return simple;
    const key = [rule.roleId, rule.groupId, rule.status, rule.nth, rule.serial].join("/");
    const prior = decisions.get(key);
    if (prior) return prior;
    const outcome = evaluate(rule);
    if (decisions.size < TRIGGERS_PER_PM_MAX) decisions.set(key, outcome);
    return outcome;
  }
  function evaluate(rule: TriggerEvent): HistoryMatch {
    if (rule.nth) {
      const history = workerHistory();
      return history ? nth(rule, fact, history) : unknown("worker_history_missing");
    }
    if (fact.groupId == null) return unknown("group_missing");
    const history = groupHistory();
    return history ? serial(rule, fact, history) : unknown("group_history_missing");
  }
  function scriptHistory() {
    const scope: "group" | "worker" = fact.groupId != null && fact.throughEventId != null ? "group" : "worker";
    const history = scope === "group" ? groupHistory() : workerHistory();
    const items = [];
    let complete = !!history && !history.truncated;
    for (const row of history?.rows ?? []) {
      if (scope === "group" && row.action !== "report") continue;
      if (!row.messageId || !row.workerId || !row.status) complete = false;
      if (!ordinary(row) || (fact.messageId != null && row.messageId > fact.messageId)) continue;
      items.push({ kind: "report" as const, workerId: row.workerId, role: row.role, status: row.status });
    }
    return {
      scope, throughEventId: scope === "group" ? fact.throughEventId : null,
      throughMessageId: fact.messageId ?? null, complete, items,
    };
  }
  return { match, scriptHistory };
}
