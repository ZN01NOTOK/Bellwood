import { agentTextOf } from "./attachments.ts";
import { truncateChars } from "./domain.ts";
import { feishuDeliveryOriginOf, feishuDeliveryPrefixes } from "./feishu.ts";
import type { Message, WorkerId, WorkerEvent, WorkerLineStatus } from "./domain.ts";
import {
  MAX_NODE_ARTIFACT_COMMIT_CHARS,
  PM_DELIVERED_WORKER_REPORT_BODY_MAX_CHARS,
  PM_DELIVERED_WORKER_REPORT_MAX_CHARS,
  WORKER_BRANCH_SLUG_CHARS,
  WORKER_LINE_SUMMARY_CHARS,
} from "./limits.ts";
import { HUB_COMMAND, WORKER_BRANCH_PREFIX } from "./names.ts";
import {
  REVIEW_SHA_FIELD,
  REVIEW_VERDICT_FIELD,
  parseReviewCommit,
  parseReviewVerdict,
  type ReviewVerdict,
} from "./review.ts";
import { isAgentVendor } from "./vendors.ts";
import type { AgentVendor } from "./vendors.ts";

export const REPORT_START = "=== 汇报 ===";
export const REPORT_END = "=== 汇报结束 ===";

export const WORKER_REPORT_STATUSES = ["done", "problem", "gave_up"] as const;
export type WorkerReportStatus = (typeof WORKER_REPORT_STATUSES)[number];

export const WORKER_REPORT_STATUS_LABELS: Readonly<Record<WorkerReportStatus, string>> = {
  done: "做完了",
  problem: "有问题",
  gave_up: "放弃了",
};

export const UNFORMATTED_LABEL = "没按格式";

export type PlainReport = "returned" | "empty" | "invalid";

export function plainReportOf(line: { status: string | null; summary: string | null; reviewFact?: unknown }, ordinary = true): PlainReport | undefined {
  if (line.status !== "unformatted") return;
  if (!ordinary || line.reviewFact) return "invalid";
  return typeof line.summary === "string" && line.summary.trim() ? "returned" : "empty";
}

export const PLAIN_REPORT_LABELS = { returned: "已交回", empty: "没有留下说明", invalid: UNFORMATTED_LABEL };
export const PLAIN_REPORT_LABELS_EN = { returned: "Reported", empty: "No reply", invalid: "Invalid report" };

export const WORKER_REPORT_FORMAT = `${REPORT_START}
状态: 做完了 | 有问题 | 放弃了
摘要: 一两句概括结果
${REPORT_END}`;

export interface WorkerReport {
  readonly status: WorkerReportStatus;
  readonly summary: string;
  /** Markdown prose before the report block (replaces the removed handoff field; falls back to it on historical rows). */
  readonly body: string;
  readonly pr: string | null;
  readonly deviation: string | null;
  readonly files: string;
  readonly questions: string;
  readonly verdict: ReviewVerdict | null;
  readonly verifiedCommit: string | null;
  /** Read-only compatibility fallback when reading historical messages written before auto-HEAD collection. */
  readonly legacyCommit: string | null;
}

export type ParsedWorkerReport = { kind: "ok"; report: WorkerReport } | { kind: "unformatted"; summary: string };

type FieldKey = "状态" | "摘要" | "提交" | "PR" | "测试" | "偏离" | "交棒" | "文件" | "问题" | "结论" | "验证提交";
const FIELD_LINE = /^([-*>\s]*)(?:\*\*)?(状态|摘要|提交|PR|pr|测试|偏离|交棒|文件|问题|结论|验证提交)\s*(?:\*\*)?\s*[:：]\s*(?:\*\*)?\s*(.*)$/u;
const CODE_FENCE_OPEN = /^\s*(`{3,}|~{3,})/u;
const EDGE_PUNCTUATION = /^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu;
const NO_COMMIT = "无";
const NO_PR_PREFIX = /^无(?:$|[（(\s，,。；;：:—-])/u;
const NONE_WORDS = new Set(["无", "没有", "暂无", "none", "n/a"]);
const NONE_WITH_PAREN = /^无\s*[（(][^）)\r\n]*[）)][。.\s]*$/u;

export function isReportFieldNone(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === "") return true;
  if (NONE_WITH_PAREN.test(trimmed)) return true;
  const stripped = trimmed.replace(EDGE_PUNCTUATION, "").trim().toLowerCase();
  return stripped === "" || NONE_WORDS.has(stripped);
}

export function hasReportQuestion(questions: string): boolean {
  return !isReportFieldNone(questions);
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

export function firstLineSummary(text: string): string {
  const line = text.split("\n").find((l) => l.trim() !== "") ?? "";
  return truncateChars(collapseWhitespace(line), WORKER_LINE_SUMMARY_CHARS);
}

function lastBlock(text: string): { start: number; end: number; content: string } | null {
  let end = text.lastIndexOf(REPORT_END);
  while (end !== -1) {
    const start = text.lastIndexOf(REPORT_START, end);
    if (start !== -1) return { start, end, content: text.slice(start + REPORT_START.length, end) };
    end = end === 0 ? -1 : text.lastIndexOf(REPORT_END, end - 1);
  }
  return null;
}

export function parseWorkerReport(text: string, strictReview = false): ParsedWorkerReport {
  const normalized = text.replaceAll("\r\n", "\n");
  const block = lastBlock(normalized);
  const unformatted = (): ParsedWorkerReport => ({ kind: "unformatted", summary: firstLineSummary(normalized) });
  if (block === null) return unformatted();
  const values: Partial<Record<FieldKey, string>> = {};
  let current: FieldKey | null = null;
  let topStyle: { indent: number; hasBullet: boolean; hasQuote: boolean } | null = null;
  let inFence: { char: "`" | "~"; len: number } | null = null;
  for (const line of block.content.split("\n")) {
    if (inFence !== null) {
      if (current !== null) values[current] = `${values[current]}\n${line}`;
      const trimmed = line.trim();
      if (
        trimmed.length >= inFence.len &&
        [...trimmed].every((ch) => ch === inFence!.char)
      ) {
        inFence = null;
      }
      continue;
    }
    if (current !== null) {
      const openFence = CODE_FENCE_OPEN.exec(line);
      if (openFence !== null) {
        const marker = openFence[1]!;
        inFence = { char: marker[0] as "`" | "~", len: marker.length };
        values[current] = `${values[current]}\n${line}`;
        continue;
      }
    }
    const match = FIELD_LINE.exec(line.trimEnd());
    if (match !== null) {
      const prefix = match[1]!;
      const leadingWs = prefix.match(/^\s*/u)?.[0] ?? "";
      const indent = leadingWs.replace(/\t/g, "  ").length;
      const hasBullet = /[-*]/u.test(prefix);
      const hasQuote = prefix.includes(">");
      const isNestedContinuation =
        topStyle !== null &&
        current !== null &&
        (indent > topStyle.indent ||
          (!topStyle.hasBullet && hasBullet) ||
          (!topStyle.hasQuote && hasQuote));
      if (current !== null && isNestedContinuation) {
        values[current] = `${values[current]}\n${line}`;
      } else {
        if (topStyle === null) {
          topStyle = { indent, hasBullet, hasQuote };
        } else if (indent < topStyle.indent) {
          topStyle.indent = indent;
        }
        const rawKey = match[2]!;
        current = (rawKey.toUpperCase() === "PR" ? "PR" : rawKey) as FieldKey;
        if (strictReview && current !== "文件" && values[current] !== undefined) return unformatted();
        values[current] = match[3]!;
      }
    } else if (current !== null) {
      values[current] = `${values[current]}\n${line}`;
    }
  }
  const field = (key: FieldKey) => (values[key] ?? "").trim();
  const statusText = field("状态").replace(EDGE_PUNCTUATION, "");
  const status = WORKER_REPORT_STATUSES.find((s) => WORKER_REPORT_STATUS_LABELS[s] === statusText);
  const summary = field("摘要");
  if (status === undefined || summary === "") return unformatted();
  const commit = field("提交");
  const commitStripped = commit.replace(EDGE_PUNCTUATION, "").trim();
  const legacyCommit =
    commit === "" ||
    commitStripped === "" ||
    commit.startsWith(NO_COMMIT) ||
    NONE_WORDS.has(commitStripped.toLowerCase())
      ? null
      : commit;
  const prRaw = field("PR");
  const prStripped = prRaw.replace(EDGE_PUNCTUATION, "").trim();
  const pr =
    prRaw === "" || prStripped === "" || NO_PR_PREFIX.test(prRaw) || NONE_WORDS.has(prStripped.toLowerCase())
      ? null
      : prRaw;
  const filesRaw = field("文件");
  const questionsRaw = field("问题");
  const deviationRaw = field("偏离");
  const deviation = isReportFieldNone(deviationRaw) ? null : deviationRaw;
  const prose = normalized.slice(0, block.start).trim();
  const legacyHandoffRaw = field("交棒");
  const legacyHandoff = isReportFieldNone(legacyHandoffRaw) ? "" : legacyHandoffRaw;
  const body =
    prose === ""
      ? legacyHandoff
      : legacyHandoff === "" || prose.includes(legacyHandoff)
        ? prose
        : `${prose}\n\n${legacyHandoff}`;
  return {
    kind: "ok",
    report: {
      status,
      summary,
      body,
      pr,
      deviation,
      files: isReportFieldNone(filesRaw) ? "" : filesRaw,
      questions: isReportFieldNone(questionsRaw) ? "" : questionsRaw,
      verdict: strictReview && !/^(PASS|FAIL)$/.test(field("结论")) ? null : parseReviewVerdict(field("结论")),
      verifiedCommit: strictReview ? field("验证提交").toLowerCase() || null : parseReviewCommit(field("验证提交")),
      legacyCommit,
    },
  };
}

export function workerReportHeader(workerId: WorkerId, title: string): string {
  return `【Worker #${workerId}（${title}）的汇报】`;
}

function reportHeaders(workerId: WorkerId, title: string): string[] {
  return [workerReportHeader(workerId, title), `【Worker #${workerId} ${String.fromCharCode(0xb7)} ${title} 的汇报】`];
}

export function isWorkerReportHeader(workerId: WorkerId, title: string, header: string): boolean {
  return reportHeaders(workerId, title).includes(header);
}

const GRAPH_WAIT_ENVELOPE_HEAD = /^【任务图 #\d+[^\n]*等你处理】[^\n]*\n\n/u;
const GRAPH_WAIT_ENVELOPE_TAIL = /\n\n(?:回答或打回|换人)：[^\n]+。$/u;

/** PM-only nudge appended to an off-graph Worker's done report; stripped wherever the report body is shown. */
export function offGraphDoneTail(workerId: WorkerId): string {
  return `【系统】Worker #${workerId} 这轮做完了：不再需要就 ${HUB_COMMAND} worker end ${workerId} 收工；要另派人审指定版本，用 ${HUB_COMMAND} worker start 加 --review-branch 和 --expect-commit；后面还要接合并等有依赖的步骤，用任务图接上（${HUB_COMMAND} graph create，或 ${HUB_COMMAND} worker start --node 补进已有图）。`;
}

function legacyDoneTail(workerId: WorkerId): string {
  return `【系统】Worker #${workerId} 这轮做完了：不再需要就 ${HUB_COMMAND} worker end ${workerId} 收工；后面还要接审查、合并等有依赖的步骤，用任务图接上（${HUB_COMMAND} graph create，或 ${HUB_COMMAND} worker start --node 补进已有图）。`;
}

function stripOffGraphDoneTail(workerId: WorkerId, body: string): { body: string; tail: string | null } {
  const tail = [offGraphDoneTail(workerId), legacyDoneTail(workerId)].find(t => body.endsWith(`\n\n${t}`));
  return tail ? { body: body.slice(0, -(tail.length + 2)), tail } : { body, tail: null };
}

export function reportContent(worker: { id: WorkerId; title: string }, text: string): string {
  const header = reportHeaders(worker.id, worker.title).find((prefix) => text.startsWith(`${prefix}\n\n`));
  return header === undefined ? text : text.slice(header.length + 2);
}

export function unwrapWorkerReportText(worker: { id: WorkerId; title: string }, text: string): string {
  let body = reportContent(worker, text);
  if (GRAPH_WAIT_ENVELOPE_HEAD.test(body)) {
    body = body.replace(GRAPH_WAIT_ENVELOPE_HEAD, "").replace(GRAPH_WAIT_ENVELOPE_TAIL, "");
  }
  return stripOffGraphDoneTail(worker.id, body).body;
}

const SEE_FULL_REPORT = "（见完整汇报）";

function previewCommit(commit: string | null): string | null {
  return commit !== null && (commit.includes("\n") || [...commit].length > MAX_NODE_ARTIFACT_COMMIT_CHARS)
    ? SEE_FULL_REPORT
    : commit;
}

function splitWorkerReportEnvelope(
  worker: { id: WorkerId; title: string },
  text: string,
): { header: string | null; waitHead: string | null; payload: string; waitTail: string | null } {
  const matchedHeader = reportHeaders(worker.id, worker.title).find((prefix) => text.startsWith(`${prefix}\n\n`)) ?? null;
  let rest = matchedHeader === null ? text : text.slice(matchedHeader.length + 2);
  let waitHead: string | null = null;
  let waitTail: string | null = null;
  // A review mismatch echoes the entire field, including newlines, before the report.
  const mismatch = /^【任务图 #\d+[^\n]*等你处理】Worker #\d+：审查的“验证提交”写的是 /u.exec(rest);
  if (mismatch !== null) {
    const parsed = parseWorkerReport(rest);
    const commit = parsed.kind === "ok" ? parsed.report.verifiedCommit : null;
    if (commit !== null && rest.startsWith(commit, mismatch[0].length)) {
      rest = mismatch[0] + previewCommit(commit) + rest.slice(mismatch[0].length + commit.length);
    }
  }
  const headMatch = GRAPH_WAIT_ENVELOPE_HEAD.exec(rest);
  if (headMatch !== null) {
    waitHead = headMatch[0].trimEnd();
    rest = rest.slice(headMatch[0].length);
    const tailMatch = GRAPH_WAIT_ENVELOPE_TAIL.exec(rest);
    if (tailMatch !== null) {
      waitTail = tailMatch[0].trimStart();
      rest = rest.slice(0, tailMatch.index);
    }
  } else {
    const stripped = stripOffGraphDoneTail(worker.id, rest);
    rest = stripped.body;
    waitTail = stripped.tail;
  }
  return { header: matchedHeader, waitHead, payload: rest, waitTail };
}

function formatReportTail(report: WorkerReport): string {
  return [
    REPORT_START,
    `状态: ${WORKER_REPORT_STATUS_LABELS[report.status]}`,
    `摘要: ${report.summary}`,
    ...(report.verdict !== null ? [`${REVIEW_VERDICT_FIELD}: ${report.verdict}`] : []),
    ...(report.verifiedCommit !== null ? [`${REVIEW_SHA_FIELD}: ${report.verifiedCommit}`] : []),
    ...(report.pr !== null ? [`PR: ${report.pr}`] : []),
    ...(report.deviation !== null ? [`偏离: ${report.deviation}`] : []),
    ...(report.files !== "" ? [`文件: ${report.files}`] : []),
    ...(report.questions !== "" ? [`问题: ${report.questions}`] : []),
    REPORT_END,
  ].join("\n");
}

function compactReportTail(report: WorkerReport, budget: number, bodyChars: number): string {
  const intactBody = bodyChars <= PM_DELIVERED_WORKER_REPORT_BODY_MAX_CHARS ? bodyChars : 0;
  const verifiedCommit = previewCommit(report.verifiedCommit);
  const full = formatReportTail({ ...report, verifiedCommit });
  if ([...full].length + intactBody <= budget) return full;

  const files = report.files.split("\n").filter((line) => line.trim() !== "");
  const marker = "（部分文件已省略）";
  const core = {
    ...report,
    verifiedCommit,
    summary: truncateChars(report.summary, 200),
    deviation: report.deviation === null ? null : truncateChars(report.deviation, 200),
    questions: truncateChars(report.questions, 240),
    files: report.files === "" ? "" : "（文件列表已省略）",
  };
  let tail = formatReportTail(core);
  if (core.pr !== null) {
    const first = files.length > 1 ? `${files[0]}\n${marker}` : files[0] ?? "";
    const fileReserve = Math.max(0, [...first].length - [...core.files].length);
    const spare = budget - [...tail].length;
    const withoutPr = spare + [...core.pr].length - SEE_FULL_REPORT.length;
    const reserve = fileReserve <= withoutPr ? fileReserve : 0;
    if (spare < reserve || (spare < reserve + intactBody && withoutPr >= reserve + intactBody)) {
      core.pr = SEE_FULL_REPORT;
      tail = formatReportTail(core);
    }
  }
  if (files.length === 0) return tail;

  const available = budget - [...tail].length + [...core.files].length;
  const allFiles = files.join("\n");
  if ([...allFiles].length + (files.length > 1 ? intactBody : 0) <= available) {
    return formatReportTail({ ...core, files: allFiles });
  }

  let remaining = available - [...marker].length;
  const lines: string[] = [];
  for (const line of files) {
    const cost = [...line].length + 1;
    if (cost > remaining) continue;
    // Give the first complete file line priority over the body preview.
    if (lines.length === 0) remaining -= Math.min(bodyChars, PM_DELIVERED_WORKER_REPORT_BODY_MAX_CHARS);
    lines.push(line);
    remaining -= cost;
    if (remaining <= 0) break;
  }
  return lines.length === 0 ? tail : formatReportTail({ ...core, files: [...lines, marker].join("\n") });
}

function sliceChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  return [...text].slice(0, maxChars).join("").trimEnd();
}

/** Projects an oversized PM-delivered Worker report to stay bounded without mutating the full report stored in SQLite. */
export function projectDeliveredWorkerReport(text: string, worker: { id: WorkerId; title: string; natural?: boolean }, reportNumber?: number): string {
  if ([...text].length <= PM_DELIVERED_WORKER_REPORT_MAX_CHARS) return text;
  const index = reportNumber === undefined ? "" : ` ${reportNumber}`;
  const readFull = `需要看全文运行 ${HUB_COMMAND} worker show ${worker.id} --report${index}`;
  if (worker.natural) {
    const body = reportContent(worker, text);
    const prefix = text.slice(0, text.length - body.length);
    const chars = [...body];
    const hint = (n: number) => `\n…（省略 ${n} 字，${readFull}）…\n`;
    const space = PM_DELIVERED_WORKER_REPORT_MAX_CHARS - [...prefix + hint(chars.length)].length;
    const keep = Math.max(0, Math.min(space, PM_DELIVERED_WORKER_REPORT_BODY_MAX_CHARS));
    return prefix + chars.slice(0, Math.ceil(keep / 2)).join("") + hint(chars.length - keep)
      + chars.slice(chars.length - Math.floor(keep / 2)).join("");
  }
  const { header, waitHead, payload, waitTail } = splitWorkerReportEnvelope(worker, text);
  const headParts = [header, waitHead].filter((part): part is string => part !== null);
  const tailParts = waitTail === null ? [] : [waitTail];
  const envelopeChars =
    headParts.reduce((n, s) => n + [...s].length + 2, 0) +
    tailParts.reduce((n, s) => n + [...s].length + 2, 0);
  const parsed = parseWorkerReport(payload);

  if (parsed.kind !== "ok") {
    const totalChars = [...payload.trim()].length;
    const hint = `…（正文共 ${totalChars} 字已截断，${readFull}）`;
    const budget = Math.min(
      PM_DELIVERED_WORKER_REPORT_BODY_MAX_CHARS,
      Math.max(0, PM_DELIVERED_WORKER_REPORT_MAX_CHARS - envelopeChars - [...hint].length - 1),
    );
    const preview = sliceChars(payload.trim(), budget);
    const bodyBlock = preview === "" ? hint : `${preview}\n${hint}`;
    return [...headParts, bodyBlock, ...tailParts].join("\n\n");
  }

  const r = parsed.report;
  const bodyChars = [...r.body].length;
  const hint = `…（正文共 ${bodyChars} 字已截断，${readFull}）`;
  const budget = PM_DELIVERED_WORKER_REPORT_MAX_CHARS - envelopeChars - [...hint].length - 4;
  const bodyReserve = Math.min(bodyChars, PM_DELIVERED_WORKER_REPORT_BODY_MAX_CHARS);
  const tailBlock = compactReportTail(r, budget, bodyChars);
  const bodyLimit = Math.max(0, Math.min(bodyReserve, budget - [...tailBlock].length));
  if (bodyChars > bodyLimit) {
    const preview = sliceChars(r.body, bodyLimit);
    const bodyBlock = preview === "" ? hint : `${preview}\n${hint}`;
    return [...headParts, bodyBlock, tailBlock, ...tailParts].join("\n\n");
  }
  const middle = [r.body, tailBlock, `（汇报已精简，${readFull}）`].filter(Boolean);
  return [...headParts, ...middle, ...tailParts].join("\n\n");
}

export const USER_TO_WORKER_TAG = "【用户直接对你说】";

export interface WorkerPick {
  vendor: AgentVendor;
  model: string | null;
  effort: string | null;
}

export const WORKER_PICK_NOTE_START = "【用户指定：";

export function workerPickNote(pick: WorkerPick): string {
  const flags = [`--vendor ${pick.vendor}`, ...(pick.model === null ? [] : [`--model ${pick.model}`]), ...(pick.effort === null ? [] : [`--effort ${pick.effort}`])];
  return `${WORKER_PICK_NOTE_START}这条消息里派的 Worker 用 ${flags.join(" ")}】`;
}

export function workerPickOf(message: { meta: Record<string, unknown> | null }): WorkerPick | null {
  const raw = message.meta?.workerPick;
  if (typeof raw !== "object" || raw === null) return null;
  const { vendor, model, effort } = raw as Record<string, unknown>;
  if (!isAgentVendor(vendor) || (model !== null && typeof model !== "string") || (effort !== null && typeof effort !== "string")) return null;
  return { vendor, model, effort };
}

export function deliveryParts(message: Pick<Message, "workerId" | "sender" | "text" | "meta">): { prefixes: string[]; text: string } {
  const text = agentTextOf(message);
  const prefixes: string[] = [];
  if (message.sender === "user") {
    if (message.workerId !== null) prefixes.push(USER_TO_WORKER_TAG);
    const pick = workerPickOf(message);
    if (pick !== null) prefixes.push(workerPickNote(pick));
    const origin = feishuDeliveryOriginOf(message);
    if (origin !== null) prefixes.push(...feishuDeliveryPrefixes(origin));
  }
  if (message.sender === "system" && typeof message.meta?.directChatSummary === "string") prefixes.push(message.meta.directChatSummary);
  return { prefixes, text };
}

const EVENT_LABELS: Readonly<Record<Exclude<WorkerEvent, "report">, string>> = {
  started: "已派出",
  turn_failed: "这一轮没做完",
  worktree_failed: "建 worktree 失败",
  ended: "已收工",
  user_message: "你对它说",
  side_chat_returned: "回传结论",
};

export function workerLineText(line: {
  title: string;
  event: WorkerEvent;
  status: WorkerLineStatus | null;
  summary: string | null;
  readonly: boolean;
  plain?: PlainReport;
}): string {
  const fallback = PLAIN_REPORT_LABELS[line.plain ?? "invalid"];
  const state =
    line.event === "report"
      ? line.status === null || line.status === "unformatted"
        ? fallback
        : WORKER_REPORT_STATUS_LABELS[line.status]
      : EVENT_LABELS[line.event];
  const suffix = line.event === "started" && line.readonly ? "（只读）" : "";
  const summary = line.summary === null ? "" : truncateChars(collapseWhitespace(line.summary), WORKER_LINE_SUMMARY_CHARS);
  const detail = summary === "" ? "" : `：${summary}`;
  return `Worker「${line.title}」${state}${suffix}${detail}`;
}

export function workerBranchName(workerId: WorkerId, title: string): string {
  const slug = [...title.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "")]
    .slice(0, WORKER_BRANCH_SLUG_CHARS)
    .join("")
    .replace(/-+$/, "");
  return slug === "" ? `${WORKER_BRANCH_PREFIX}${workerId}` : `${WORKER_BRANCH_PREFIX}${workerId}-${slug}`;
}
