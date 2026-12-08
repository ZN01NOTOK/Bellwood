import { LRUCache } from "lru-cache";
import { hasReportQuestion, parseWorkerReport } from "../shared/index.ts";

// Invariant: Worker detail shows the summary, optional collapsible body prose, the open question, and the files.

export interface LeanReport {
  summary: string;
  /** Report prose before the block (or legacy handoff fallback) when non-empty and distinct from summary. */
  body: string | null;
  /** The report's question field as one line, or null when it is empty or says there is none. */
  question: string | null;
}

const LEAN_REPORT_CACHE_MAX = 512;
const cache = new LRUCache<string, { value: LeanReport | null }>({ max: LEAN_REPORT_CACHE_MAX });

function collapseLine(raw: string): string {
  return raw.replace(/\s+/gu, " ").trim();
}

/**
 * Postcondition: returns null when text is not a formatted Worker report, so the message renders as ordinary Markdown.
 * Otherwise keeps the summary, optional distinct body prose, and the question; status, PR, deviation, and field labels
 * are dropped, and the files show as chips from the message's own sent files. The same text returns the same object.
 */
export function leanReportOf(text: string): LeanReport | null {
  const hit = cache.get(text);
  if (hit !== undefined) return hit.value;
  const parsed = parseWorkerReport(text);
  let value: LeanReport | null = null;
  if (parsed.kind === "ok") {
    const summary = parsed.report.summary.trim();
    const rawBody = parsed.report.body.trim();
    const body = rawBody !== "" && collapseLine(rawBody) !== collapseLine(summary) ? rawBody : null;
    const question = hasReportQuestion(parsed.report.questions) ? collapseLine(parsed.report.questions) : null;
    value = {
      summary,
      body,
      question: question === "" ? null : question,
    };
  }
  cache.set(text, { value });
  return value;
}
