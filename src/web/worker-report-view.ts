import { LRUCache } from "lru-cache";
import { hasReportQuestion, isReportFieldNone, parseWorkerReport } from "../shared/index.ts";
import { extractReportPrUrl } from "../shared/markdown.ts";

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

export interface FullReport extends LeanReport {
  /** The pull request as a link that is safe to open, or null when there is none. */
  pr: string | null;
  /** Where the work left the plan, or null when it did not. */
  deviation: string | null;
}

/** Everything a Worker's report says to the reader. Null when the text is not a formatted report. */
export function fullReportOf(text: string): FullReport | null {
  const lean = leanReportOf(text);
  const parsed = lean && parseWorkerReport(text);
  if (!lean || parsed?.kind !== "ok") return null;
  const { pr, deviation } = parsed.report;
  return { ...lean, pr: extractReportPrUrl(pr), deviation: deviation === null || isReportFieldNone(deviation) ? null : collapseLine(deviation) };
}

/** What the link to a pull request says: its number when the address has one. */
export function pullRequestName(url: string): string {
  const number = /\/(?:pull|pulls|merge_requests|pull-requests|pullrequest)\/(\d+)(?:[/?#]|$)/u.exec(url)?.[1];
  return number === undefined ? "Pull request" : `Pull request #${number}`;
}
