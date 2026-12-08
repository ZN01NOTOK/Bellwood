import { existsSync } from "node:fs";
import { truncateChars, type MessageId, type SessionId, type TaskGraphId, type TaskNodeKey, type WorkerId } from "../../../shared/domain.ts";
import {
  formatHandoffNavEntries,
  type UpstreamGitNav,
  type UpstreamNavEntry,
  type UpstreamToolNav,
  type UpstreamToolNavCommand,
} from "../../../shared/handoff-nav.ts";
import type { WorkerHubStatusUpstream } from "../../../shared/hub.ts";
import type { WorkerHandoffNavSourceTarget, WorkerHandoffNavTarget } from "../../../shared/ledger.ts";
import {
  HANDOFF_NAV_CMD_MAX_CHARS,
  HANDOFF_NAV_COMMANDS_MAX,
  HANDOFF_NAV_READS_MAX,
  TURN_TOOLS_MAX_PER_SESSION,
} from "../../../shared/limits.ts";
import { parseReviewTarget } from "../../../shared/review.ts";
import { toolCategory } from "../../../shared/step-labels.ts";
import { extractReportPrUrl, parseWorkerReport, unwrapWorkerReportText } from "../../../shared/worker.ts";
import type { Db } from "../../store/index.ts";
import { toMessage, type MessageDbRow } from "../rows.ts";
import { upstreamReportFilePath, type DirectUpstreamEntry, type UpstreamSourceInfo } from "../task-graph-handoff.ts";
import { taskDedupeKey } from "../workers/text.ts";
import { decisionOf, lastWorkerIdOf, readStoredArtifact, workerIdsOf } from "./rows.ts";
import { buildGraphMaps, getGraphRow, lastReportText, mainFolderOf } from "./store.ts";
import type { GraphMaps, KeyAdjacency, TaskGraphCtx, TaskGraphDbRow, TaskNodeDbRow } from "./types.ts";
import { resolveImplicitReviewTarget } from "./workspace.ts";

interface ReportFields {
  summary: string | null;
  legacyCommit: string | null;
  pr: string | null;
  body: string;
  rawBody: string;
}

const RUNNING_COMMAND_PREFIX = "Running command: ";
const SHELL_COMPOUND_RE = /&&|\|\||[;|\n]/;
const SIMPLE_NAV_CMD_RE = /^(?:ls|ll|la|dir|pwd|whoami|date|true|false|cd)(?:\s|$)/i;
const GIT_NAV_CMD_RE = /^git(?:\s+-C\s+\S+)?\s+(?:status(?:\s|$)|branch\s+--show-current(?:\s|$))/i;
const HUB_NAV_CMD_RE = /^hub\s+(?:status|checklist)(?:\s|$)/i;

export function isNavigationNoiseCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (trimmed === "") return true;
  if (HUB_NAV_CMD_RE.test(trimmed)) return true;
  if (SHELL_COMPOUND_RE.test(trimmed)) return false;
  return SIMPLE_NAV_CMD_RE.test(trimmed) || GIT_NAV_CMD_RE.test(trimmed);
}

interface TurnToolRow {
  rowId: number;
  name: string;
  summary: string | null;
  target: string | null;
  status: string;
  startedAt: number | null;
  endedAt: number | null;
}

export function collectUpstreamToolNav(db: Db, workerId: WorkerId | null): UpstreamToolNav | null {
  if (workerId === null) return null;
  const sessionId = db.get<{ id: SessionId }>(
    "SELECT id FROM agent_sessions WHERE worker_id = ? ORDER BY id DESC LIMIT 1",
    workerId,
  )?.id;
  if (sessionId === undefined) return null;

  const rows = db.all<TurnToolRow>(
    `SELECT tt.rowid AS rowId, tt.name, tt.summary, tt.target, tt.status,
            tt.started_at AS startedAt, tt.ended_at AS endedAt
       FROM turns t
       JOIN turn_tools tt ON tt.turn_id = t.id
      WHERE t.session_id = ?
      ORDER BY t.id DESC, tt.rowid DESC
      LIMIT ?`,
    sessionId,
    TURN_TOOLS_MAX_PER_SESSION,
  );

  const readCounts = new Map<string, { count: number; lastRowId: number }>();
  const commands: UpstreamToolNavCommand[] = [];
  const seenCommands = new Set<string>();

  for (const row of rows) {
    const category = toolCategory(row.name);
    if (category === "read" && row.target !== null && row.target !== "") {
      const prev = readCounts.get(row.target);
      if (prev === undefined) {
        readCounts.set(row.target, { count: 1, lastRowId: row.rowId });
      } else {
        prev.count += 1;
        if (row.rowId > prev.lastRowId) prev.lastRowId = row.rowId;
      }
      continue;
    }
    if (category === "command" && row.summary !== null && row.summary.startsWith(RUNNING_COMMAND_PREFIX)) {
      const rawCmd = row.summary.slice(RUNNING_COMMAND_PREFIX.length).replace(/\s+/gu, " ").trim();
      if (isNavigationNoiseCommand(rawCmd)) continue;
      const cmd = truncateChars(rawCmd, HANDOFF_NAV_CMD_MAX_CHARS);
      if (seenCommands.has(cmd)) continue;
      seenCommands.add(cmd);
      if (commands.length < HANDOFF_NAV_COMMANDS_MAX) {
        const durationSec =
          row.startedAt !== null && row.endedAt !== null && row.endedAt >= row.startedAt
            ? Math.round((row.endedAt - row.startedAt) / 100) / 10
            : null;
        commands.push({
          cmd,
          status: row.status === "done" ? "done" : "unconfirmed",
          durationSec,
        });
      }
    }
  }

  const topReads = [...readCounts.entries()]
    .sort((a, b) => b[1].count - a[1].count || b[1].lastRowId - a[1].lastRowId || a[0].localeCompare(b[0]))
    .slice(0, HANDOFF_NAV_READS_MAX)
    .map(([path, info]) => ({ path, count: info.count }));

  if (topReads.length === 0 && commands.length === 0) return null;
  return { topReads, commands };
}

function lastWorkerReport(db: Db, graphRow: TaskGraphDbRow, workerId: number, workerTitle: string): ReportFields {
  const out: ReportFields = { summary: null, legacyCommit: null, pr: null, body: "", rawBody: "" };
  const text = lastReportText(db, graphRow.conversation_id, workerId);
  if (text === undefined) return out;
  out.rawBody = unwrapWorkerReportText({ id: workerId, title: workerTitle }, text);
  const parsed = parseWorkerReport(out.rawBody);
  if (parsed.kind === "ok") {
    out.summary = parsed.report.summary;
    out.legacyCommit = parsed.report.legacyCommit;
    out.pr = parsed.report.pr;
    out.body = parsed.report.body;
  } else if (parsed.summary) {
    out.summary = parsed.summary;
  }
  return out;
}

function fullReportMarkdown(node: TaskNodeDbRow, rawBody: string, summary: string | null | undefined): string {
  const pmNote = node.pm_note;
  const parts = [`# 上游步骤「${node.title}」（${node.node_key}）完整汇报`];
  if (rawBody.trim() !== "") parts.push(rawBody.trim());
  if (pmNote && pmNote.trim() !== "") parts.push(`## 项目经理放行补充\n\n${pmNote.trim()}`);
  if (rawBody.trim() === "" && (!pmNote || pmNote.trim() === "") && summary) parts.push(summary);
  return parts.join("\n\n") + "\n";
}

function buildUpstreamSourceInfo(db: Db, graphRow: TaskGraphDbRow, node: TaskNodeDbRow): UpstreamSourceInfo {
  const { artifact } = readStoredArtifact(node.artifact_json);
  const lastWid = lastWorkerIdOf(node);
  let workerBranch: string | null = null;
  let report: ReportFields = { summary: null, legacyCommit: null, pr: null, body: "", rawBody: "" };
  if (lastWid !== null) {
    const w = db.get<{ title: string; branch: string | null }>("SELECT title, branch FROM workers WHERE id = ?", lastWid);
    workerBranch = w?.branch ?? null;
    report = lastWorkerReport(db, graphRow, lastWid, w?.title ?? node.title);
  }
  const summary = artifact?.summary?.trim() || report.summary;
  return {
    key: node.node_key,
    title: node.title,
    workerId: lastWid,
    summary: summary ?? null,
    commit: (artifact?.commit?.trim() || report.legacyCommit) ?? null,
    pr: (artifact?.prUrl?.trim() || report.pr) ?? null,
    branch: (artifact?.branch?.trim() || workerBranch) ?? null,
    body: report.body,
    pmNote: node.pm_note,
    fullReportMarkdown: fullReportMarkdown(node, report.rawBody, summary),
    decision: decisionOf(node),
    gateQuestion: node.gate_question,
  };
}

function traceNearestNonSkippedAncestorNodes(
  startKey: TaskNodeKey,
  byKey: ReadonlyMap<TaskNodeKey, TaskNodeDbRow>,
  incoming: KeyAdjacency,
): TaskNodeDbRow[] {
  const queue = [...(incoming.get(startKey) ?? [])];
  const visited = new Set<TaskNodeKey>();
  const found: TaskNodeDbRow[] = [];
  while (queue.length > 0) {
    const k = queue.shift()!;
    if (visited.has(k)) continue;
    visited.add(k);
    const n = byKey.get(k);
    if (n === undefined) continue;
    if (n.skipped === 1) queue.push(...(incoming.get(k) ?? []));
    else if (n.status === "done") found.push(n);
  }
  found.sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  return found;
}

export function collectDirectUpstreams(
  db: Db,
  graphRow: TaskGraphDbRow,
  stepKey: TaskNodeKey,
  byKey: ReadonlyMap<TaskNodeKey, TaskNodeDbRow>,
  incoming: KeyAdjacency,
): DirectUpstreamEntry[] {
  const upKeys = [...(incoming.get(stepKey) ?? [])];
  upKeys.sort((a, b) => {
    const na = byKey.get(a);
    const nb = byKey.get(b);
    return (na?.sort_order ?? 0) - (nb?.sort_order ?? 0) || (na?.id ?? 0) - (nb?.id ?? 0);
  });
  return upKeys.flatMap((uk): DirectUpstreamEntry[] => {
    const u = byKey.get(uk);
    if (u === undefined) return [];
    if (u.skipped === 0) return [{ kind: "active", source: buildUpstreamSourceInfo(db, graphRow, u) }];
    const { artifact } = readStoredArtifact(u.artifact_json);
    const skipReason = artifact?.summary ? artifact.summary.replace(/^已跳过[:：]\s*/u, "").trim() || null : null;
    return [
      {
        kind: "skipped",
        key: u.node_key,
        title: u.title,
        skipReason,
        decision: decisionOf(u),
        gateQuestion: u.gate_question,
        tracedSources: traceNearestNonSkippedAncestorNodes(u.node_key, byKey, incoming).map((n) => buildUpstreamSourceInfo(db, graphRow, n)),
      },
    ];
  });
}

function collectNavSourceNodes(stepKey: TaskNodeKey, maps: GraphMaps): TaskNodeDbRow[] {
  const upKeys = [...(maps.incoming.get(stepKey) ?? [])];
  upKeys.sort((a, b) => {
    const na = maps.byKey.get(a);
    const nb = maps.byKey.get(b);
    return (na?.sort_order ?? 0) - (nb?.sort_order ?? 0) || (na?.id ?? 0) - (nb?.id ?? 0);
  });
  const seen = new Set<TaskNodeKey>();
  const out: TaskNodeDbRow[] = [];
  const push = (node: TaskNodeDbRow) => {
    if (seen.has(node.node_key)) return;
    seen.add(node.node_key);
    out.push(node);
  };
  for (const uk of upKeys) {
    const u = maps.byKey.get(uk);
    if (u === undefined) continue;
    if (u.skipped === 0) push(u);
    else for (const ancestor of traceNearestNonSkippedAncestorNodes(u.node_key, maps.byKey, maps.incoming)) push(ancestor);
  }
  return out;
}

interface SourceGitInfo {
  branch: string | null;
  worktreePath: string | null;
  baseCommit: string | null;
  recordedHead: string | null;
}

function workerGitInfoOfStep(db: Db, node: TaskNodeDbRow): SourceGitInfo {
  const { artifact } = readStoredArtifact(node.artifact_json);
  const lastWid = lastWorkerIdOf(node);
  const w =
    lastWid === null
      ? undefined
      : db.get<{ branch: string | null; worktree_path: string | null; base_commit: string | null; review_json: string | null }>(
          "SELECT branch, worktree_path, base_commit, review_json FROM workers WHERE id = ?",
          lastWid,
        );
  const artifactBranch = artifact?.branch?.trim() || null;
  const workerBranch = w?.branch || null;
  const branch = artifactBranch ?? workerBranch;
  const sameWorkerBranch = artifactBranch === null || workerBranch === null || artifactBranch === workerBranch;
  const worktreePath = sameWorkerBranch ? (w?.worktree_path || null) : null;
  const baseCommit = sameWorkerBranch ? (w?.base_commit || null) : null;
  const recordedHead = artifact?.commit?.trim() || null;
  return { branch, worktreePath, baseCommit, recordedHead };
}

function applyExplicitBranch(gitInfo: SourceGitInfo, explicitBranch: string | null): SourceGitInfo {
  if (explicitBranch === null || gitInfo.branch === explicitBranch) return gitInfo;
  return { branch: explicitBranch, worktreePath: null, baseCommit: null, recordedHead: null };
}

function sourceNodeGitInfo(db: Db, node: TaskNodeDbRow, maps: GraphMaps): SourceGitInfo {
  if (node.review === 0) return workerGitInfoOfStep(db, node);
  const explicitBranch = node.base?.trim() || null;
  const target = resolveImplicitReviewTarget(node.node_key, maps);
  if (target.kind === "step") {
    const codeNode = maps.byKey.get(target.stepKey);
    if (codeNode !== undefined) {
      return applyExplicitBranch(workerGitInfoOfStep(db, codeNode), explicitBranch);
    }
  }
  if (explicitBranch !== null) {
    return { branch: explicitBranch, worktreePath: null, baseCommit: null, recordedHead: null };
  }
  if (target.kind === "branch") {
    return { branch: target.branch, worktreePath: null, baseCommit: null, recordedHead: null };
  }
  const lastWid = lastWorkerIdOf(node);
  const reviewJson = lastWid === null ? null : db.get<{ review_json: string | null }>("SELECT review_json FROM workers WHERE id = ?", lastWid)?.review_json ?? null;
  const reviewBranch = parseReviewTarget(reviewJson)?.branch ?? null;
  return { branch: reviewBranch, worktreePath: null, baseCommit: null, recordedHead: null };
}

function reviewStepBranch(db: Db, node: TaskNodeDbRow, excludeWorkerId: WorkerId | null): string | null {
  const explicit = node.base?.trim() ?? "";
  if (explicit !== "") return explicit;
  const { artifact } = readStoredArtifact(node.artifact_json);
  const artifactBranch = artifact?.branch?.trim() ?? "";
  if (artifactBranch !== "") return artifactBranch;
  const workerIds = workerIdsOf(node);
  for (let i = workerIds.length - 1; i >= 0; i--) {
    const wid = workerIds[i]!;
    if (excludeWorkerId !== null && wid === excludeWorkerId) continue;
    const reviewJson = db.get<{ review_json: string | null }>("SELECT review_json FROM workers WHERE id = ?", wid)?.review_json ?? null;
    const branch = parseReviewTarget(reviewJson)?.branch ?? null;
    if (branch !== null) return branch;
  }
  return null;
}

function latestHistoricalWorkerId(node: TaskNodeDbRow, currentWorkerId: WorkerId): number {
  let latest = -1;
  for (const wid of workerIdsOf(node)) {
    if (wid < currentWorkerId && wid > latest) latest = wid;
  }
  return latest;
}

function latestEarlierVerifiedCommit(
  db: Db,
  graphId: TaskGraphId,
  currentStep: TaskNodeDbRow,
  currentWorkerId: WorkerId,
  targetBranch: string,
): string | null {
  const candidates = db
    .all<TaskNodeDbRow>(
      `SELECT s.*, NULL AS role
         FROM task_graph_steps s
        WHERE s.graph_id = ? AND s.review = 1 AND s.skipped = 0 AND s.status <> 'cancelled'
        ORDER BY s.id DESC`,
      graphId,
    )
    .map((cand) => ({ cand, latestWorkerId: latestHistoricalWorkerId(cand, currentWorkerId) }))
    .sort((a, b) => b.latestWorkerId - a.latestWorkerId || b.cand.id - a.cand.id);
  for (const { cand, latestWorkerId } of candidates) {
    if (latestWorkerId < 0) continue;
    const sameStep = cand.id === currentStep.id;
    const { artifact } = readStoredArtifact(cand.artifact_json);
    const verified = artifact?.verifiedCommit?.trim() ?? "";
    if (verified === "") continue;
    const candBranch = reviewStepBranch(db, cand, sameStep ? currentWorkerId : null);
    if (candBranch === targetBranch) return verified;
  }
  return null;
}

function queuedWorkerTaskMessage(db: Db, messageId: MessageId): { message: MessageDbRow; workerId: WorkerId } | null {
  const row = db.get<MessageDbRow>(
    "SELECT * FROM messages WHERE id = ? AND sender = 'pm' AND status = 'queued' AND worker_id IS NOT NULL",
    messageId,
  );
  if (row === undefined || row.worker_id === null) return null;
  if (row.dedupe_key !== taskDedupeKey(row.worker_id)) return null;
  if (toMessage(row).meta?.navEnriched === true) return null;
  return { message: row, workerId: row.worker_id };
}

function activeGraphStepForWorker(db: Db, workerId: WorkerId): { graphRow: TaskGraphDbRow; step: TaskNodeDbRow } | null {
  const step =
    db.get<TaskNodeDbRow>(
      `SELECT s.*, sr.role AS role
         FROM task_graph_steps s
         JOIN task_graphs g ON g.id = s.graph_id
         LEFT JOIN task_graph_step_roles sr ON sr.step_id = s.id
        WHERE g.status = 'active' AND s.active_worker_id = ?
        ORDER BY s.id DESC LIMIT 1`,
      workerId,
    ) ??
    db.get<TaskNodeDbRow>(
      `SELECT s.*, sr.role AS role
         FROM task_graph_steps s
         JOIN task_graphs g ON g.id = s.graph_id
         LEFT JOIN task_graph_step_roles sr ON sr.step_id = s.id
         JOIN json_each(s.worker_ids_json) j ON j.value = ?
        WHERE g.status = 'active'
        ORDER BY s.id DESC LIMIT 1`,
      workerId,
    );
  if (step === undefined) return null;
  const graphRow = getGraphRow(db, step.graph_id);
  if (graphRow === undefined || graphRow.status !== "active") return null;
  return { graphRow, step };
}

export function workerHandoffNavTarget(db: Db, messageId: MessageId): WorkerHandoffNavTarget | null {
  const queued = queuedWorkerTaskMessage(db, messageId);
  if (queued === null) return null;
  const found = activeGraphStepForWorker(db, queued.workerId);
  if (found === null) return null;
  const { graphRow, step } = found;
  const maps = buildGraphMaps(db, graphRow.id);
  const sourceNodes = collectNavSourceNodes(step.node_key, maps);
  const isReviewStep = step.review === 1;
  const repoFolder = mainFolderOf(db, graphRow.project_id);

  if (sourceNodes.length === 0) {
    const explicitBranch = isReviewStep ? step.base?.trim() || null : null;
    if (explicitBranch === null) return null;
    const prevVerifiedSha = latestEarlierVerifiedCommit(db, graphRow.id, step, queued.workerId, explicitBranch);
    return {
      graphId: graphRow.id,
      workerId: queued.workerId,
      repoFolder,
      sources: [
        {
          key: step.node_key,
          title: step.title,
          workerId: null,
          branch: explicitBranch,
          worktreePath: null,
          baseCommit: null,
          recordedHead: null,
          prevVerifiedSha,
          isReviewStep: true,
        },
      ],
    };
  }

  const explicitReviewBase = isReviewStep ? step.base?.trim() || null : null;
  const sources: WorkerHandoffNavSourceTarget[] = sourceNodes.map((node) => {
    const gitInfo = applyExplicitBranch(sourceNodeGitInfo(db, node, maps), explicitReviewBase);
    const prevVerifiedSha =
      isReviewStep && gitInfo.branch !== null
        ? latestEarlierVerifiedCommit(db, graphRow.id, step, queued.workerId, gitInfo.branch)
        : null;
    return {
      key: node.node_key,
      title: node.title,
      workerId: lastWorkerIdOf(node),
      branch: gitInfo.branch,
      worktreePath: gitInfo.worktreePath,
      baseCommit: gitInfo.baseCommit,
      recordedHead: gitInfo.recordedHead,
      prevVerifiedSha,
      isReviewStep,
    };
  });

  return { graphId: graphRow.id, workerId: queued.workerId, repoFolder, sources };
}

export function enrichWorkerHandoffNav(
  g: TaskGraphCtx,
  messageId: MessageId,
  input: { gitByKey?: Readonly<Record<string, UpstreamGitNav | null>> },
): void {
  g.write((p) => {
    // Re-check inside the transaction because git probing ran asynchronously and the message may have been stopped or already enriched.
    const queued = queuedWorkerTaskMessage(g.db, messageId);
    if (queued === null) return;
    const target = workerHandoffNavTarget(g.db, messageId);
    const entries: UpstreamNavEntry[] =
      target === null
        ? []
        : target.sources.map((src) => ({
            key: src.key,
            title: src.title,
            manifest: {
              git: input.gitByKey?.[src.key] ?? null,
              tools: collectUpstreamToolNav(g.db, src.workerId),
            },
          }));
    const navBlock = formatHandoffNavEntries(entries);
    const t = g.now();
    if (navBlock === null) {
      g.db.run(
        "UPDATE messages SET meta = json_set(COALESCE(meta, '{}'), '$.navEnriched', json('true')), updated_at = ? WHERE id = ?",
        t,
        queued.message.id,
      );
      return;
    }
    const nextText = `${queued.message.text}\n\n${navBlock}`;
    const updated = g.db.get<MessageDbRow>(
      "UPDATE messages SET text = ?, meta = json_set(COALESCE(meta, '{}'), '$.navEnriched', json('true')), updated_at = ? WHERE id = ? RETURNING *",
      nextText,
      t,
      queued.message.id,
    )!;
    p.changes.push({ type: "message.updated", data: { message: toMessage(updated) } });
  });
}

function reportFileOf(launchDir: string, sessionId: SessionId, key: TaskNodeKey): string | null {
  if (launchDir === "") return null;
  let candidate: string | null;
  try {
    candidate = upstreamReportFilePath(launchDir, sessionId, key);
  } catch {
    candidate = null;
  }
  return candidate !== null && existsSync(candidate) ? candidate : null;
}

function activeUpstreamStatus(source: UpstreamSourceInfo, launchDir: string, sessionId: SessionId): WorkerHubStatusUpstream {
  const reportFile = reportFileOf(launchDir, sessionId, source.key);
  const prUrl = extractReportPrUrl(source.pr) ?? source.pr;
  return {
    key: source.key,
    title: source.title,
    skipped: false,
    summary: source.summary,
    branch: source.branch,
    prUrl: prUrl ?? null,
    reportFile,
  };
}

export function upstreamStatusEntries(
  direct: readonly DirectUpstreamEntry[],
  launchDir: string,
  sessionId: SessionId,
): WorkerHubStatusUpstream[] {
  const upstream: WorkerHubStatusUpstream[] = [];
  for (const entry of direct) {
    if (entry.kind === "active") {
      upstream.push(activeUpstreamStatus(entry.source, launchDir, sessionId));
      continue;
    }
    upstream.push({
      key: entry.key,
      title: entry.title,
      skipped: true,
      summary: entry.skipReason ? `已跳过：${entry.skipReason}` : "已跳过",
      branch: null,
      prUrl: null,
      reportFile: null,
    });
    for (const traced of entry.tracedSources) {
      if (upstream.some((u) => u.key === traced.key)) continue;
      upstream.push(activeUpstreamStatus(traced, launchDir, sessionId));
    }
  }
  return upstream;
}
