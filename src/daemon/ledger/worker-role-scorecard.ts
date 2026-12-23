import { CONFIRM_PASS_OPTION, type ProjectId, type WorkerId } from "../../shared/domain.ts";
import {
  ROLE_SCORECARD_LONG_WINDOW_MS,
  ROLE_SCORECARD_REVISIONS_MAX,
  ROLE_SCORECARD_SCAN_MAX_WORKERS,
  ROLE_SCORECARD_SHORT_WINDOW_MS,
} from "../../shared/limits.ts";
import type { ReviewFact, ReviewVerdict } from "../../shared/review.ts";
import type { WorkerRoleId } from "../../shared/memory.ts";
import { parseWorkerReport } from "../../shared/worker.ts";
import type {
  RoleRevisionComparison,
  RoleRevisionScore,
  WorkerRoleBareBaseline,
  WorkerRoleScorecard,
} from "../../shared/worker-roles.ts";
import type { Db } from "../store/index.ts";
import { readStoredArtifact, workerIdsOf } from "./task-graphs/rows.ts";
import { TURN_STOPPED } from "./workers/text.ts";

const SQL_IN_CHUNK = 400;
const START_TIMEOUT_RE = /^start_timeout\b/i;

interface ScannedWorkerRow {
  id: number;
  worker_conversation_id: number;
  status: string;
  review_json: string | null;
  created_at: number;
  role_id: number | null;
  role_revision: number | null;
  purged: number;
}

interface WorkerEventRow {
  worker_id: number;
  kind: string;
  sender: string;
  text: string;
  meta: string | null;
  created_at: number;
}

interface PmSendRow {
  conversation_id: number;
  pm_msg_count: number;
  pm_send_count: number;
  checkpoint_reject_count: number;
}

interface StepRow {
  id: number;
  graph_id: number;
  conversation_id: number;
  node_key: string;
  status: string;
  skipped: number;
  confirm: number;
  review: number;
  active_worker_id: number | null;
  worker_ids_json: string;
  artifact_json: string | null;
  updated_at: number;
}

interface EdgeRow {
  graph_id: number;
  from_key: string;
  to_key: string;
}

interface CheckpointRejectionRow {
  meta: string;
  updated_at: number;
}

interface GraphStepEntry {
  step: StepRow;
  workerIds: WorkerId[];
  verdicts: VerdictEvent[];
  hasDownstreamReview: boolean;
}

interface VerdictEvent {
  verdict: ReviewVerdict;
  createdAt: number;
}

interface WorkerFacts {
  confirmedStep: boolean;
  checkpointRejected: boolean;
  replacedInStep: boolean;
  inReviewStep: boolean;
  reworked: boolean;
  timedOut: boolean;
  hadProblem: boolean;
  isReviewWorker: boolean;
  reviewVerdicts: VerdictEvent[];
  hasDeliveredReview: boolean;
  deliveredReviewFailed: boolean;
}

function emptyFacts(isReviewWorker: boolean): WorkerFacts {
  return {
    confirmedStep: false,
    checkpointRejected: false,
    replacedInStep: false,
    inReviewStep: false,
    reworked: false,
    timedOut: false,
    hadProblem: false,
    isReviewWorker,
    reviewVerdicts: [],
    hasDeliveredReview: false,
    deliveredReviewFailed: false,
  };
}

function parseMeta(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function forEachChunk<T>(items: readonly T[], fn: (chunk: readonly T[]) => void): void {
  for (let i = 0; i < items.length; i += SQL_IN_CHUNK) {
    fn(items.slice(i, i + SQL_IN_CHUNK));
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(",");
}

function uniqueStepWorkerIds(step: Pick<StepRow, "worker_ids_json" | "active_worker_id">): WorkerId[] {
  const seen = new Set<WorkerId>();
  const ordered: WorkerId[] = [];
  for (const id of workerIdsOf(step)) {
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  if (step.active_worker_id !== null && !seen.has(step.active_worker_id)) {
    ordered.push(step.active_worker_id);
  }
  return ordered;
}

function collectMessageFacts(
  db: Db,
  workers: readonly ScannedWorkerRow[],
  factsByWorker: Map<WorkerId, WorkerFacts>,
): void {
  const workerIds = workers.map((w) => w.id);
  const workerByConv = new Map<number, WorkerId>();
  for (const w of workers) workerByConv.set(w.worker_conversation_id, w.id);

  forEachChunk(workerIds, (chunk) => {
    const rows = db.all<WorkerEventRow>(
      `SELECT worker_id, kind, sender, text, meta, created_at
         FROM messages
        WHERE worker_id IN (${placeholders(chunk.length)})
          AND (
            (kind = 'worker' AND json_valid(meta) AND meta ->> '$.event' IN ('report', 'turn_failed', 'worktree_failed'))
            OR (sender = 'system' AND kind = 'text' AND json_valid(meta) AND meta ->> '$.event' = 'worker.max_time_exceeded')
          )
        ORDER BY id ASC`,
      ...chunk,
    );
    for (const row of rows) {
      const facts = factsByWorker.get(row.worker_id);
      if (facts === undefined) continue;
      const meta = parseMeta(row.meta);
      const event = typeof meta?.event === "string" ? meta.event : "";
      if (event === "worker.max_time_exceeded") {
        facts.timedOut = true;
        continue;
      }
      if (event === "worktree_failed") {
        facts.hadProblem = true;
        continue;
      }
      if (event === "turn_failed") {
        const summary = typeof meta?.summary === "string" ? meta.summary : "";
        if (START_TIMEOUT_RE.test(summary)) facts.timedOut = true;
        if (summary !== TURN_STOPPED) facts.hadProblem = true;
        continue;
      }
      if (event === "report") {
        const status = typeof meta?.status === "string" ? meta.status : "";
        if (status === "problem" || status === "gave_up" || status === "unformatted") {
          facts.hadProblem = true;
        }
        const fact = meta?.reviewFact as ReviewFact | undefined;
        if (fact && fact.verification !== "verified") continue;
        const parsed = parseWorkerReport(row.text);
        if (parsed.kind === "ok" && parsed.report.verdict !== null) {
          facts.reviewVerdicts.push({ verdict: parsed.report.verdict, createdAt: row.created_at });
        }
      }
    }
  });

  const convIds = workers.map((w) => w.worker_conversation_id);
  forEachChunk(convIds, (chunk) => {
    const rows = db.all<PmSendRow>(
      `SELECT conversation_id,
              COUNT(*) AS pm_msg_count,
              SUM(CASE WHEN dedupe_key LIKE 'pm:worker:%' AND dedupe_key NOT LIKE 'pm:worker:%:task' THEN 1 ELSE 0 END) AS pm_send_count,
              SUM(CASE WHEN dedupe_key LIKE 'pm:worker:%:gate-decide:%' AND text LIKE '【用户检查点打回】%' THEN 1 ELSE 0 END) AS checkpoint_reject_count
         FROM messages
        WHERE conversation_id IN (${placeholders(chunk.length)})
          AND sender = 'pm'
          AND kind = 'text'
          AND dedupe_key NOT LIKE 'user-blocker-resumed:%'
          AND (dedupe_key NOT LIKE 'pm:worker:%:gate-decide:%' OR text LIKE '【用户检查点打回】%')
        GROUP BY conversation_id`,
      ...chunk,
    );
    for (const row of rows) {
      const workerId = workerByConv.get(row.conversation_id);
      if (workerId === undefined) continue;
      const facts = factsByWorker.get(workerId);
      if (facts === undefined) continue;
      if (row.checkpoint_reject_count > 0) {
        facts.checkpointRejected = true;
        facts.reworked = true;
      }
      if (row.pm_send_count > 0 || row.pm_msg_count > 1) {
        facts.reworked = true;
      }
    }
  });
}

function collectCheckpointRejections(
  db: Db,
  pmConvIds: readonly number[],
  cutoff14d: number,
  stepsByGraph: ReadonlyMap<number, ReadonlyMap<string, GraphStepEntry>>,
  workerCreatedAt: ReadonlyMap<WorkerId, number>,
  factsByWorker: Map<WorkerId, WorkerFacts>,
): void {
  forEachChunk(pmConvIds, (chunk) => {
    const rows = db.all<CheckpointRejectionRow>(
      `SELECT meta, updated_at
         FROM messages
        WHERE conversation_id IN (${placeholders(chunk.length)})
          AND sender = 'agent'
          AND kind = 'text'
          AND updated_at >= ?
          AND json_valid(meta)
          AND json_type(meta, '$.gateRef.checkpoint') IS 'true'
          AND json_type(meta, '$.answered') IS 'true'
          AND json_type(meta, '$.closed') IS NOT 'true'
          AND json_type(meta, '$.dismissed') IS NOT 'true'
          AND meta ->> '$.chosenOption' IS NOT ?
        ORDER BY id DESC
        LIMIT ?`,
      ...chunk,
      cutoff14d,
      CONFIRM_PASS_OPTION,
      ROLE_SCORECARD_SCAN_MAX_WORKERS,
    );
    for (const row of rows) {
      const meta = parseMeta(row.meta);
      const rawGateRef = meta?.gateRef;
      const gateRef =
        rawGateRef !== null && typeof rawGateRef === "object" && !Array.isArray(rawGateRef)
          ? (rawGateRef as Record<string, unknown>)
          : null;
      if (
        gateRef?.checkpoint !== true ||
        typeof gateRef.graphId !== "number" ||
        typeof gateRef.nodeKey !== "string" ||
        meta?.answered !== true ||
        meta?.closed === true ||
        meta?.dismissed === true ||
        meta?.chosenOption === CONFIRM_PASS_OPTION
      ) {
        continue;
      }
      const entry = stepsByGraph.get(gateRef.graphId)?.get(gateRef.nodeKey);
      if (entry === undefined || entry.workerIds.length === 0) continue;
      const targetWid = matchReviewedUpstreamWorker(entry.workerIds, workerCreatedAt, row.updated_at);
      const facts = factsByWorker.get(targetWid);
      if (facts === undefined) continue;
      facts.checkpointRejected = true;
      facts.reworked = true;
    }
  });
}

function collectGraphFacts(
  db: Db,
  projectId: ProjectId,
  cutoff14d: number,
  workerCreatedAt: ReadonlyMap<WorkerId, number>,
  factsByWorker: Map<WorkerId, WorkerFacts>,
): void {
  const steps = db.all<StepRow>(
    `SELECT s.id, s.graph_id, g.conversation_id, s.node_key, s.status, s.skipped, s.confirm, s.review,
            s.active_worker_id, s.worker_ids_json, s.artifact_json, s.updated_at
       FROM task_graph_steps s
       JOIN task_graphs g ON g.id = s.graph_id
      WHERE g.project_id = ? AND g.updated_at >= ?
      ORDER BY s.id DESC
      LIMIT ?`,
    projectId,
    cutoff14d,
    ROLE_SCORECARD_SCAN_MAX_WORKERS,
  );
  if (steps.length === 0) return;

  const stepsByGraph = new Map<number, Map<string, GraphStepEntry>>();
  const pmConvIds = new Set<number>();
  for (const step of steps) {
    pmConvIds.add(step.conversation_id);
    const workerIds = uniqueStepWorkerIds(step);
    if (workerIds.length > 1) {
      for (let i = 0; i < workerIds.length - 1; i++) {
        const facts = factsByWorker.get(workerIds[i]!);
        if (facts !== undefined) facts.reworked = true;
      }
    }
    if (step.confirm === 1 && step.review === 0 && step.status === "done" && step.skipped === 0) {
      const lastId = workerIds.at(-1);
      const lastFacts = lastId !== undefined ? factsByWorker.get(lastId) : undefined;
      if (lastFacts !== undefined) lastFacts.confirmedStep = true;
    }

    const verdicts: VerdictEvent[] = [];
    if (step.review === 1) {
      for (const wid of workerIds) {
        const facts = factsByWorker.get(wid);
        if (facts !== undefined) {
          facts.isReviewWorker = true;
          facts.inReviewStep = true;
          for (const v of facts.reviewVerdicts) verdicts.push(v);
        }
      }
      const artifactVerdict = readStoredArtifact(step.artifact_json).artifact?.reviewVerdict;
      if (artifactVerdict === "PASS" || artifactVerdict === "FAIL") {
        const lastWid = workerIds.at(-1);
        const lastFacts = lastWid !== undefined ? factsByWorker.get(lastWid) : undefined;
        if (lastFacts !== undefined && lastFacts.reviewVerdicts.length === 0) {
          const ev: VerdictEvent = { verdict: artifactVerdict, createdAt: step.updated_at };
          lastFacts.reviewVerdicts.push(ev);
          verdicts.push(ev);
        } else if (verdicts.length === 0) {
          verdicts.push({ verdict: artifactVerdict, createdAt: step.updated_at });
        }
      }
    }

    let graphMap = stepsByGraph.get(step.graph_id);
    if (graphMap === undefined) {
      graphMap = new Map();
      stepsByGraph.set(step.graph_id, graphMap);
    }
    graphMap.set(step.node_key, { step, workerIds, verdicts, hasDownstreamReview: false });
  }

  const graphIds = [...stepsByGraph.keys()];
  forEachChunk(graphIds, (chunk) => {
    const edges = db.all<EdgeRow>(
      `SELECT graph_id, from_key, to_key
         FROM task_graph_edges
        WHERE graph_id IN (${placeholders(chunk.length)})`,
      ...chunk,
    );
    for (const edge of edges) {
      const graphMap = stepsByGraph.get(edge.graph_id);
      if (graphMap === undefined) continue;
      const fromEntry = graphMap.get(edge.from_key);
      const toEntry = graphMap.get(edge.to_key);
      if (fromEntry === undefined || toEntry === undefined) continue;
      if (fromEntry.step.review !== 0 || toEntry.step.review !== 1) continue;
      fromEntry.hasDownstreamReview = true;
      if (fromEntry.workerIds.length === 0 || toEntry.verdicts.length === 0) continue;

      for (const ev of toEntry.verdicts) {
        const targetWid = matchReviewedUpstreamWorker(fromEntry.workerIds, workerCreatedAt, ev.createdAt);
        const facts = factsByWorker.get(targetWid);
        if (facts === undefined) continue;
        facts.hasDeliveredReview = true;
        if (ev.verdict === "FAIL") facts.deliveredReviewFailed = true;
      }
    }
  });

  // Only steps with an objective First-pass anchor count replaced attempts in settled14d so unverified plain steps cannot lock at 0%.
  for (const graphMap of stepsByGraph.values()) {
    for (const entry of graphMap.values()) {
      if (entry.workerIds.length <= 1) continue;
      if (entry.step.confirm !== 1 && entry.step.review !== 1 && !entry.hasDownstreamReview) continue;
      for (let i = 0; i < entry.workerIds.length - 1; i++) {
        const facts = factsByWorker.get(entry.workerIds[i]!);
        if (facts !== undefined) facts.replacedInStep = true;
      }
    }
  }

  collectCheckpointRejections(db, [...pmConvIds], cutoff14d, stepsByGraph, workerCreatedAt, factsByWorker);
}

function matchReviewedUpstreamWorker(
  upstreamWorkerIds: readonly WorkerId[],
  workerCreatedAt: ReadonlyMap<WorkerId, number>,
  verdictAt: number,
): WorkerId {
  if (upstreamWorkerIds.length === 1) return upstreamWorkerIds[0]!;
  let matched: WorkerId | null = null;
  for (const wid of upstreamWorkerIds) {
    const created = workerCreatedAt.get(wid);
    if (created !== undefined && created <= verdictAt) matched = wid;
  }
  return matched ?? upstreamWorkerIds[0]!;
}

function evaluateWorker(facts: WorkerFacts) {
  const hasAsReviewerVerdict = facts.isReviewWorker && facts.reviewVerdicts.length > 0;
  const asReviewerFailed = hasAsReviewerVerdict && facts.reviewVerdicts.some((v) => v.verdict === "FAIL");
  const hasReviewStepVerdict = facts.inReviewStep && hasAsReviewerVerdict;
  // First-pass only scores runs with an objective verification anchor (downstream review, explicit confirm checkpoint, anchored step takeover, or verified review step), never self-reported done.
  const settled =
    facts.confirmedStep ||
    facts.checkpointRejected ||
    facts.replacedInStep ||
    facts.hasDeliveredReview ||
    hasReviewStepVerdict;
  const firstPass =
    settled &&
    (facts.confirmedStep || (facts.hasDeliveredReview && !facts.deliveredReviewFailed) || hasReviewStepVerdict) &&
    !facts.checkpointRejected &&
    !facts.replacedInStep &&
    !facts.reworked &&
    !facts.deliveredReviewFailed &&
    !facts.timedOut &&
    !facts.hadProblem;
  return {
    settled,
    firstPass,
    reworked: facts.reworked,
    timedOut: facts.timedOut,
    hadProblem: facts.hadProblem,
    hasDeliveredReview: facts.hasDeliveredReview,
    deliveredReviewFailed: facts.deliveredReviewFailed,
    hasAsReviewerVerdict,
    asReviewerFailed,
  };
}

function aggregateBaseline(
  workers: readonly ScannedWorkerRow[],
  factsByWorker: ReadonlyMap<WorkerId, WorkerFacts>,
  lastUsedAt: number | null,
  cutoff7d: number,
): WorkerRoleBareBaseline {
  let uses7d = 0;
  let observed14d = 0;
  let settled14d = 0;
  let firstPass14d = 0;
  let deliveredFail = 0;
  let deliveredTotal = 0;
  let reviewerFail = 0;
  let reviewerTotal = 0;
  let reworkCount = 0;
  let timeoutCount = 0;
  let problemCount = 0;

  for (const w of workers) {
    if (w.created_at >= cutoff7d) uses7d++;
    // Purged conversations lost worker messages; count them in Runs only to avoid distorting rates.
    if (w.purged === 1) continue;
    observed14d++;
    const ev = evaluateWorker(factsByWorker.get(w.id)!);
    if (ev.settled) settled14d++;
    if (ev.firstPass) firstPass14d++;
    if (ev.hasDeliveredReview) {
      deliveredTotal++;
      if (ev.deliveredReviewFailed) deliveredFail++;
    }
    if (ev.hasAsReviewerVerdict) {
      reviewerTotal++;
      if (ev.asReviewerFailed) reviewerFail++;
    }
    if (ev.reworked) reworkCount++;
    if (ev.timedOut) timeoutCount++;
    if (ev.hadProblem) problemCount++;
  }

  const uses14d = workers.length;
  return {
    uses7d,
    uses14d,
    lastUsedAt,
    settled14d,
    firstPass14d,
    deliveredReviewFail: { count: deliveredFail, total: deliveredTotal },
    asReviewerFail: { count: reviewerFail, total: reviewerTotal },
    rework: { count: reworkCount, total: observed14d },
    timeout: { count: timeoutCount, total: observed14d },
    problem: { count: problemCount, total: observed14d },
  };
}

function buildRevisionBreakdown(
  workers: readonly ScannedWorkerRow[],
  factsByWorker: ReadonlyMap<WorkerId, WorkerFacts>,
): { byRevision: RoleRevisionScore[]; revisionComparison: RoleRevisionComparison | null } {
  const buckets = new Map<
    number,
    {
      uses: number;
      settled: number;
      firstPass: number;
      rework: number;
      deliveredReviewFail: number;
      deliveredReviewTotal: number;
    }
  >();

  for (const w of workers) {
    const rev = w.role_revision;
    if (rev === null) continue;
    let bucket = buckets.get(rev);
    if (bucket === undefined) {
      bucket = { uses: 0, settled: 0, firstPass: 0, rework: 0, deliveredReviewFail: 0, deliveredReviewTotal: 0 };
      buckets.set(rev, bucket);
    }
    bucket.uses++;
    if (w.purged === 1) continue;
    const ev = evaluateWorker(factsByWorker.get(w.id)!);
    if (ev.settled) bucket.settled++;
    if (ev.firstPass) bucket.firstPass++;
    if (ev.reworked) bucket.rework++;
    if (ev.hasDeliveredReview) {
      bucket.deliveredReviewTotal++;
      if (ev.deliveredReviewFailed) bucket.deliveredReviewFail++;
    }
  }

  const sortedAll = [...buckets.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([revision, b]): RoleRevisionScore => ({ revision, ...b }));

  const settledRevs = sortedAll.filter((r) => r.settled > 0);
  let revisionComparison: RoleRevisionComparison | null = null;
  if (settledRevs.length >= 2) {
    const afterEntry = settledRevs[0]!;
    const beforeEntries = settledRevs.slice(1);
    const beforeCount = beforeEntries.reduce((sum, r) => sum + r.firstPass, 0);
    const beforeTotal = beforeEntries.reduce((sum, r) => sum + r.settled, 0);
    revisionComparison = {
      beforeRevisionMax: beforeEntries[0]!.revision,
      currentRevision: afterEntry.revision,
      before: { count: beforeCount, total: beforeTotal },
      after: { count: afterEntry.firstPass, total: afterEntry.settled },
    };
  }

  return {
    byRevision: sortedAll.slice(0, ROLE_SCORECARD_REVISIONS_MAX),
    revisionComparison,
  };
}

export interface ProjectScorecardContext {
  scorecardFor(roleId: WorkerRoleId, revision: number): WorkerRoleScorecard;
  bareBaseline(): WorkerRoleBareBaseline;
}

export function buildProjectScorecardContext(db: Db, projectId: ProjectId, nowMs: number): ProjectScorecardContext {
  const cutoff7d = nowMs - ROLE_SCORECARD_SHORT_WINDOW_MS;
  const cutoff14d = nowMs - ROLE_SCORECARD_LONG_WINDOW_MS;

  const lastUsedRows = db.all<{ role_id: number | null; last_used_at: number | null }>(
    `SELECT wra.role_id AS role_id, MAX(w.created_at) AS last_used_at
       FROM (
         SELECT id, created_at
           FROM workers
          WHERE project_id = ? AND project_id IS NOT NULL AND kind = 'task'
          ORDER BY id DESC
          LIMIT ?
       ) w
       LEFT JOIN worker_role_assignments wra ON wra.worker_id = w.id
      GROUP BY wra.role_id`,
    projectId,
    ROLE_SCORECARD_SCAN_MAX_WORKERS,
  );
  const lastUsedByRole = new Map<number | null, number | null>();
  for (const row of lastUsedRows) lastUsedByRole.set(row.role_id, row.last_used_at);

  const scanned = db.all<ScannedWorkerRow>(
    `SELECT w.id, w.worker_conversation_id, w.status, w.review_json, w.created_at,
            wra.role_id, wra.role_revision,
            CASE WHEN cp.conversation_id IS NOT NULL THEN 1 ELSE 0 END AS purged
       FROM workers w
       LEFT JOIN worker_role_assignments wra ON wra.worker_id = w.id
       LEFT JOIN conversation_purges cp ON cp.conversation_id = w.worker_conversation_id
      WHERE w.project_id = ? AND w.project_id IS NOT NULL AND w.kind = 'task' AND w.created_at >= ?
      ORDER BY w.created_at DESC, w.id DESC
      LIMIT ?`,
    projectId,
    cutoff14d,
    ROLE_SCORECARD_SCAN_MAX_WORKERS,
  );

  const factsByWorker = new Map<WorkerId, WorkerFacts>();
  const workerCreatedAt = new Map<WorkerId, number>();
  const workersByRole = new Map<number | null, ScannedWorkerRow[]>();
  const unpurged: ScannedWorkerRow[] = [];
  for (const w of scanned) {
    factsByWorker.set(w.id, emptyFacts(w.review_json !== null));
    workerCreatedAt.set(w.id, w.created_at);
    if (w.purged === 0) unpurged.push(w);
    const key = w.role_id ?? null;
    let bucket = workersByRole.get(key);
    if (bucket === undefined) {
      bucket = [];
      workersByRole.set(key, bucket);
    }
    bucket.push(w);
  }

  if (scanned.length > 0) {
    if (unpurged.length > 0) collectMessageFacts(db, unpurged, factsByWorker);
    collectGraphFacts(db, projectId, cutoff14d, workerCreatedAt, factsByWorker);
  }

  let cachedBare: WorkerRoleBareBaseline | null = null;
  const bareBaseline = (): WorkerRoleBareBaseline => {
    if (cachedBare !== null) return cachedBare;
    cachedBare = aggregateBaseline(
      workersByRole.get(null) ?? [],
      factsByWorker,
      lastUsedByRole.get(null) ?? null,
      cutoff7d,
    );
    return cachedBare;
  };

  const scorecardFor = (roleId: WorkerRoleId, revision: number): WorkerRoleScorecard => {
    const roleWorkers = workersByRole.get(roleId) ?? [];
    const base = aggregateBaseline(roleWorkers, factsByWorker, lastUsedByRole.get(roleId) ?? null, cutoff7d);
    const { byRevision, revisionComparison } = buildRevisionBreakdown(roleWorkers, factsByWorker);
    return {
      ...base,
      revisionCount: Math.max(0, revision - 1),
      byRevision,
      revisionComparison,
    };
  };

  return { scorecardFor, bareBaseline };
}
