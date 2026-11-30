import type { HubArgs, HubResult, WorkerSearchHit } from "../../shared/hub.ts";
import {
  WORKER_SEARCH_CONTEXT_CHARS,
  WORKER_SEARCH_DEFAULT_LIMIT,
} from "../../shared/limits.ts";
import { unwrapWorkerReportText } from "../../shared/worker.ts";
import { hubLimitMaximum } from "../../shared/hub-limits.ts";
import { assertHubLimit, assertHubLimitAmount, fail } from "./context.ts";
import type { LedgerContext } from "./context.ts";
import type { WorkerDbRow } from "./rows.ts";

interface ReportRow {
  id: number;
  text: string;
  created_at: number;
}

function reportBody(worker: Pick<WorkerDbRow, "id" | "title">, text: string): string {
  return unwrapWorkerReportText(worker, text);
}

export function snippetOf(text: string, keywords: string[]): string {
  const chars = [...text.replace(/\s+/g, " ")];
  const lower = chars.map((c) => c.toLowerCase()).join("");
  const first = keywords.map((k) => lower.indexOf(k)).filter((i) => i >= 0);
  const at = first.length === 0 ? 0 : Math.min(...first);
  const matchLen = Math.min([...keywords.find((k) => lower.indexOf(k) === at) ?? ""].length, WORKER_SEARCH_CONTEXT_CHARS);
  const startChar = [...lower.slice(0, at)].length;
  const room = WORKER_SEARCH_CONTEXT_CHARS - matchLen;
  let from = Math.max(0, startChar - Math.floor(room / 2));
  const to = Math.min(chars.length, from + WORKER_SEARCH_CONTEXT_CHARS);
  from = Math.max(0, to - WORKER_SEARCH_CONTEXT_CHARS);
  return `${from > 0 ? "…" : ""}${chars.slice(from, to).join("").trim()}${to < chars.length ? "…" : ""}`;
}

export function createLedgerWorkerSearch(ctx: LedgerContext) {
  const { db } = ctx;

  const reportsOf = (workerId: number): ReportRow[] =>
    db.all<ReportRow>(
      `SELECT id, text, created_at FROM messages WHERE worker_id = ? AND kind = 'worker' AND json_extract(meta, '$.event') = 'report' ORDER BY id`,
      workerId,
    );

  const reportText = (worker: WorkerDbRow, n: number | "latest"): string => {
    if (n !== "latest" && (!Number.isSafeInteger(n) || n < 1)) throw fail("invalid", "--report 的 N 要写正整数（第几轮汇报，和 search 里的“汇报 #N”一致）");
    const reports = reportsOf(worker.id);
    if (reports.length === 0) throw fail("invalid", `Worker #${worker.id}“${worker.title}”还没有汇报过`);
    const row = reports[n === "latest" ? reports.length - 1 : n - 1];
    if (row === undefined) throw fail("invalid", `Worker #${worker.id}“${worker.title}”只汇报过 ${reports.length} 次，没有第 ${n} 轮`);
    const summary = db.get<{ summary: string | null }>("SELECT json_extract(meta, '$.directChatSummary') AS summary FROM messages WHERE id = ?", row.id)?.summary;
    const body = reportBody(worker, row.text);
    return summary == null ? body : `${summary}\n\n${body}`;
  };

  const search = (caller: { pmId: number }, args: HubArgs<"worker.search">): HubResult<"worker.search"> => {
    const { keywords, limit = WORKER_SEARCH_DEFAULT_LIMIT } = args;
    if (!Array.isArray(keywords) || keywords.length === 0 || keywords.some((k) => typeof k !== "string" || k.trim() === "")) {
      throw fail("invalid", "要至少一个关键词，且不能是空的");
    }
    assertHubLimit("worker.searchKeywords", keywords);
    for (const keyword of keywords) assertHubLimit("worker.searchKeyword", keyword);
    if (!Number.isSafeInteger(limit) || limit < 1) throw fail("invalid", "--limit 要写正整数");
    assertHubLimitAmount("worker.searchLimit", limit);
    const words = keywords.map((k) => k.trim().toLowerCase());
    const matches = (text: string) => {
      const lower = text.toLowerCase();
      return words.every((w) => lower.includes(w));
    };

    const rows = db.all<WorkerDbRow>("SELECT * FROM workers WHERE pm_id = ? ORDER BY id", caller.pmId);
    const reportsByWorker = new Map<number, ReportRow[]>();
    if (rows.length > 0) {
      for (const r of db.all<ReportRow & { worker_id: number }>(
        `SELECT m.worker_id, m.id, m.text, m.created_at FROM messages m
         JOIN workers w ON w.id = m.worker_id
         WHERE w.pm_id = ? AND m.kind = 'worker' AND json_extract(m.meta, '$.event') = 'report'
         ORDER BY m.id`,
        caller.pmId,
      )) {
        let list = reportsByWorker.get(r.worker_id);
        if (list === undefined) {
          list = [];
          reportsByWorker.set(r.worker_id, list);
        }
        list.push(r);
      }
    }

    const found: Array<{ at: number; order: number; hit: WorkerSearchHit }> = [];
    for (const w of rows) {
      const base = { workerId: w.id, title: w.title, status: w.status === "ended" ? "已收工" : "进行中" };
      if (matches(w.title)) found.push({ at: w.created_at, order: 0, hit: { ...base, where: "title", snippet: snippetOf(w.title, words) } });
      if (matches(w.task)) found.push({ at: w.created_at, order: 1, hit: { ...base, where: "task", snippet: snippetOf(w.task, words) } });
      (reportsByWorker.get(w.id) ?? []).forEach((r, i) => {
        const body = reportBody(w, r.text);
        if (matches(body)) found.push({ at: r.created_at, order: 2 + i, hit: { ...base, where: "report", report: i + 1, snippet: snippetOf(body, words) } });
      });
    }
    found.sort((a, b) => b.at - a.at || b.hit.workerId - a.hit.workerId || b.order - a.order);
    const hits = found.slice(0, limit).map((f) => f.hit);
    const label = keywords.map((k) => `“${k}”`).join(" ");
    if (hits.length === 0) return { text: `没有搜到同时包含 ${label} 的 Worker 标题、任务说明或汇报。`, data: { hits } };
    const lines = hits.map((h) => {
      const where = h.where === "title" ? "标题" : h.where === "task" ? "任务" : `汇报 #${h.report}`;
      return `#${h.workerId}“${h.title}”，${h.status}，${where}：${h.snippet}`;
    });
    const more = found.length > hits.length ? `（还有 ${found.length - hits.length} 处没列，用 --limit 调大，上限 ${hubLimitMaximum("worker.searchLimit")}）` : "";
    return { text: `搜到 ${found.length} 处包含 ${label}，最新的在前${more}：\n${lines.join("\n")}`, data: { hits } };
  };

  return { search, reportText };
}
