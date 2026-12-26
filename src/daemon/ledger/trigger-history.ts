import type { WorkerLineStatus } from "../../shared/domain.ts";
import type { Db } from "../store/index.ts";
import { groupWindow, messageWindow, type HistoryRow, type HistoryWindow } from "./trigger-history-read.ts";

export interface HistoryRule {
  kind: "report" | "review-result" | "turn-failed" | "worker-brief" | "before-worker-start";
  roleId?: number | null;
  role?: string | null;
  groupId?: number | null;
  status?: WorkerLineStatus | null;
  nth?: number | null;
  serial?: number | null;
}

export interface HistoryFact {
  kind: HistoryRule["kind"];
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

function filter(rule: HistoryRule, fact: HistoryFact): HistoryMatch {
  if (rule.kind !== fact.kind || (rule.roleId != null && rule.roleId !== fact.roleId)) return no;
  if (rule.role && rule.roleId == null) return unknown("role_unresolved");
  if (rule.groupId != null && fact.groupId !== rule.groupId) return fact.groupId == null ? unknown("group_missing") : no;
  if (rule.status != null && fact.kind !== "before-worker-start") {
    if (fact.status == null) return unknown("status_missing");
    if (rule.status !== fact.status) return no;
  }
  return yes;
}

function ordinary(row: HistoryRow) {
  return row.event === "report" && row.verification == null && row.status != null && row.status !== "unformatted";
}

function nth(rule: HistoryRule, fact: HistoryFact, history: HistoryWindow): HistoryMatch {
  const { rows, truncated } = history;
  const last = rows.at(-1);
  if (!last || last.messageId !== fact.messageId || last.workerId !== fact.workerId || !ordinary(last)) return unknown("report_missing");
  let count = 0;
  let missing = false;
  for (const row of rows) {
    if (!row.messageId || row.status == null) missing = true;
    if (!ordinary(row) || (rule.status != null && row.status !== rule.status)) continue;
    if (rule.groupId != null && !row.groupKnown) missing = true;
    if (rule.groupId == null || rule.groupId === row.groupId) count++;
  }
  if (count > rule.nth!) return no;
  if (missing || truncated) return unknown(missing ? "report_missing" : "history_truncated");
  return count === rule.nth ? yes : no;
}

function serial(rule: HistoryRule, fact: HistoryFact, history: HistoryWindow): HistoryMatch {
  const before = fact.kind === "before-worker-start";
  const last = history.rows.at(-1);
  if (!before && (!last || last.eventId !== fact.throughEventId || !ordinary(last) ||
      last.workerId !== fact.workerId || last.messageId !== fact.messageId)) return unknown("report_missing");
  const dispatched = new Map<number, number>();
  const seen = new Set<number>();
  const chain: HistoryRow[] = [];
  let gap = history.truncated ? "history_truncated" : "";
  for (const row of history.rows) {
    if (row.dispatch && row.workerId) dispatched.set(row.workerId, row.dispatch);
    if (row.action !== "report") continue;
    if (!row.workerId || !row.messageId || row.status == null) {
      gap = "report_missing";
      continue;
    }
    if (!ordinary(row) || (rule.roleId != null && row.roleId !== rule.roleId) ||
        (rule.status != null && row.status !== rule.status)) continue;
    if (seen.has(row.workerId)) {
      if (!before && row === last) return no;
      continue;
    }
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
  function groupHistory() {
    if (fact.groupId == null || fact.throughEventId == null) return undefined;
    return group ??= read("group", fact.groupId, fact.throughEventId);
  }
  function workerHistory() {
    if (fact.workerId == null || fact.messageId == null) return undefined;
    return worker ??= read("worker", fact.workerId, fact.messageId);
  }
  function match(rule: HistoryRule): HistoryMatch {
    const simple = filter(rule, fact);
    if (simple.result !== "match") return simple;
    if (rule.nth) {
      const history = workerHistory();
      return history ? nth(rule, fact, history) : unknown("worker_history_missing");
    }
    if (rule.serial) {
      if (fact.groupId == null) return unknown("group_missing");
      const history = groupHistory();
      return history ? serial(rule, fact, history) : unknown("group_history_missing");
    }
    return yes;
  }
  function scriptHistory() {
    const scope = fact.groupId != null && fact.throughEventId != null ? "group" : "worker";
    const history = scope === "group" ? groupHistory() : workerHistory();
    const items = [];
    let complete = !!history && !history.truncated;
    for (const row of history?.rows ?? []) {
      if (scope === "group" && row.action !== "report") continue;
      if (!row.messageId || !row.workerId || !row.status) complete = false;
      if (!ordinary(row) || (fact.messageId != null && row.messageId! > fact.messageId)) continue;
      items.push({ kind: "report" as const, workerId: row.workerId, role: row.role, status: row.status });
    }
    return {
      scope, throughEventId: scope === "group" ? fact.throughEventId : null,
      throughMessageId: fact.messageId ?? null, complete, items,
    };
  }
  return { match, scriptHistory };
}
