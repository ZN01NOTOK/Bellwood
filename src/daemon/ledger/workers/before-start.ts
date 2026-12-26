import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { LedgerRequestError } from "../../../shared/ledger.ts";
import { truncateChars } from "../../../shared/domain.ts";
import { TRIGGER_EVENT_ATTACH_MAX, TRIGGER_EVENT_ATTACH_MAX_CHARS, WORKER_START_CONFIRM_TTL_MS } from "../../../shared/limits.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import type { TriggerCheckResult, TriggerEventRule } from "../../../shared/trigger-event.ts";
import type { ResolvedWorkerRole } from "../../../shared/worker-roles.ts";
import type { Db } from "../../store/index.ts";
import type { ProjectDbRow } from "../rows.ts";
import { recordTriggerEventRunIn, triggerEventRateLimit, triggerEventRunId, type NewTriggerEventRun } from "../trigger-event-runs.ts";
import { activeTriggerEvents } from "../trigger-store.ts";
import { triggerHistory } from "../trigger-history.ts";
import type { WorkersCtx } from "./types.ts";
import type { Pending } from "../context.ts";
import { publishTriggerResultsIn } from "../trigger-event-summary.ts";

interface StartScope {
  pmId: number;
  projectId: number;
  groupId: number;
  roleId: number | null;
  requestId: string;
  now: number;
}

// factsKey includes the latest relevant report even when the displayed chain is unchanged.
export type BeforeWorkerStart = (scope: StartScope, rules: readonly TriggerEventRule[]) =>
  readonly (TriggerCheckResult & { triggerId: number; factsKey: string })[];

function matchHistory(db: Db, scope: StartScope, rules: readonly TriggerEventRule[]): ReturnType<BeforeWorkerStart> {
  const { pmId, roleId, groupId } = scope;
  // A follow-up advances this group's cutoff even when the serial chain still uses the first report.
  const throughEventId = db.get<{ id: number }>(
    "SELECT coalesce(max(id),0) id FROM task_group_events WHERE group_id=?", groupId,
  )!.id;
  const history = triggerHistory(db, pmId, { kind: "before-worker-start", roleId, groupId, throughEventId });
  return rules.map(({ id: triggerId, event }) => {
    const result = history.match(event);
    const base = { triggerId, factsKey: String(throughEventId) };
    if (result.result !== "match") return { ...base, ...result };
    const evidence = result.workerIds?.map(id => `#${id}`).join("、");
    return { ...base, result: "match", evidence: evidence ? `G${groupId} 先后交回的 Worker ${evidence}` : undefined,
      factsKey: JSON.stringify([throughEventId, result.messageIds]) };
  });
}

type StartRun = NewTriggerEventRun & { replaces?: number };

function saveRuns(db: Db, p: Pending, runs: StartRun[]) {
  if (!runs.length) return;
  const changes = p.changes.length;
  try {
    db.transaction(() => {
      const ids = runs.map(run => {
        // A newly visible reminder needs one receipt dated from its first display.
        const id = recordTriggerEventRunIn(db, run);
        if (id !== null && run.replaces !== undefined) {
          db.run("DELETE FROM trigger_event_runs WHERE id=? AND status='suppressed' AND counted_at IS NULL", run.replaces);
        }
        return id;
      }).filter(id => id !== null);
      publishTriggerResultsIn(db, p, ids);
    });
  } catch (error) {
    p.changes.length = changes;
    if (!db.inTransaction) throw error;
    console.error("Could not record before-worker-start trigger runs");
  }
}

export class WorkerStartReminder extends LedgerRequestError {
  private readonly runs: StartRun[];
  private readonly summary: string;

  constructor(summary: string, detail: string, runs: StartRun[]) {
    super("conflict", detail ? summary + "\n" + detail : summary);
    this.summary = summary;
    this.runs = runs;
  }

  // The rejected dispatch rolls back. Only the subsequent hub call audit commits.
  auditIn(db: Db, p: Pending) {
    saveRuns(db, p, this.runs);
    return this.summary;
  }
}

const secret = randomBytes(32);

function confirmed(token: string, now: number, sign: (at: number) => string) {
  const [issued, mac] = token.split(".");
  const at = Number(issued);
  if (!Number.isSafeInteger(at) || at > now || now - at >= WORKER_START_CONFIRM_TTL_MS) return false;
  const actual = Buffer.from(mac ?? "");
  const expected = Buffer.from(sign(at));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function evaluate(db: Db, match: BeforeWorkerStart | undefined, scope: StartScope, digest: string, roleRevision?: number) {
  const { pmId, groupId, requestId, now } = scope;
  const kind = "before-worker-start";
  const rules = activeTriggerEvents(db, pmId, kind, now);
  const facts: [number, number, string][] = [];
  const visible: { rule: TriggerEventRule; evidence: string }[] = [];
  const runs: StartRun[] = [];
  if (!rules.length) return { facts, visible, runs };
  const matches = match ? match(scope, rules) : matchHistory(db, scope, rules);
  const results = new Map(matches.map(r => [r.triggerId, r]));
  for (const rule of rules) {
    const result = results.get(rule.id);
    if (!result || result.result === "no_match") continue;
    const identity = JSON.stringify([scope.projectId, digest, scope.roleId, roleRevision, result.factsKey]);
    const sourceId = `${requestId}:${createHash("sha256").update(identity).digest("base64url")}`;
    const key = { pmId, triggerId: rule.id, revision: rule.revision, kind, sourceId, groupId } as const;
    const show = visible.length < TRIGGER_EVENT_ATTACH_MAX;
    const prior = triggerEventRunId(db, key);
    if (prior !== null) {
      // The first response may have been lost and consumed the last available rate slot.
      if (!db.get("SELECT 1 FROM trigger_event_runs WHERE id=? AND status='sent'", prior)) continue;
    } else {
      const base = { ...key, delivery: kind, firedAt: now } as const;
      // Omission must remain distinct from rate suppression after receipt details are pruned.
      const omitted = { ...base, sourceId: sourceId + ":omitted" };
      const previous = triggerEventRunId(db, omitted);
      if (result.result === "unknown") {
        if (previous === null) runs.push({ ...base, status: "unknown", reason: result.reason });
        continue;
      }
      if ((show || previous === null) && triggerEventRateLimit(db, pmId, rule.id, false, now)) {
        if (previous === null) runs.push({ ...base, status: "suppressed", reason: "已达每小时提醒上限" });
        continue;
      }
      if (show) runs.push({ ...base, status: "sent", reason: result.evidence, replaces: previous ?? undefined });
      else if (previous === null) runs.push({ ...omitted, status: "suppressed", reason: "派工前提醒数量超限" });
    }
    if (result.result !== "match") continue;
    facts.push([rule.id, rule.revision, sourceId]);
    if (show) visible.push({ rule, evidence: result.evidence || `任务组 G${groupId}` });
  }
  return { facts, visible, runs };
}

function reminderText({ visible, facts }: ReturnType<typeof evaluate>, summary: string, instructions: string) {
  const omitted = facts.length - visible.length;
  const tail = omitted ? `另省略 ${omitted} 条提醒。\n${instructions}` : instructions;
  const available = TRIGGER_EVENT_ATTACH_MAX_CHARS - [...summary].length - [...tail].length - 1;
  const perRule = Math.floor(available / visible.length) - 2;
  const lines = visible.map(({ rule, evidence }) => {
    const prefix = `触发器 #${rule.id}：`;
    const reason = truncateChars(`\n依据：${evidence}`, Math.floor(perRule / 2));
    const body = truncateChars(rule.body, perRule - [...prefix].length - [...reason].length);
    return prefix + body + reason;
  });
  return [...lines, tail].join("\n\n");
}

export function checkBeforeStart(
  w: WorkersCtx, p: Pending, project: ProjectDbRow, role: ResolvedWorkerRole | null,
  request: { groupId: number; requestId: string; digest: string }, token?: string,
) {
  const now = w.now();
  const { groupId, requestId, digest } = request;
  const scope = { pmId: project.pm_id, projectId: project.id, groupId, roleId: role?.roleId ?? null, requestId, now };
  let result: ReturnType<typeof evaluate>;
  try {
    result = w.db.transaction(() => evaluate(w.db, w.options.beforeWorkerStart, scope, digest, role?.revision));
  } catch (error) {
    if (!w.db.inTransaction) throw error;
    (w.options.log ?? console.error)(`before-worker-start failed for PM #${scope.pmId} G${groupId} request ${requestId}`);
    if (token !== undefined) throw new LedgerRequestError("conflict", "尚未派出 Worker。无法核对原确认，请稍后重试。");
    return;
  }
  const { facts, runs } = result;
  if (!facts.length) {
    if (token === undefined) return saveRuns(w.db, p, runs);
    throw new WorkerStartReminder("尚未派出 Worker。原提醒已失效，请重新核对。",
      `仍需派工时保留 --request-id ${requestId} 和原参数，去掉 --confirm-start 再试。`, runs);
  }
  const sign = (at: number) => createHmac("sha256", secret)
    .update(JSON.stringify([at, scope.pmId, project.id, project.updated_at, facts])).digest("base64url");
  if (token !== undefined && confirmed(token, now, sign)) return saveRuns(w.db, p, runs);
  const summary = `尚未派出 Worker（G${groupId}，请求号 ${requestId}）。${token === undefined ? "" : "原确认已失效，请重新核对。"}`;
  const instructions = `确认继续时，在 ${WORKER_START_CONFIRM_TTL_MS / 60_000} 分钟内重跑原 ${HUB_COMMAND} worker start 命令，保留原参数和标准输入，以下两项各写一次：\n--request-id ${requestId} --confirm-start ${now}.${sign(now)}`;
  throw new WorkerStartReminder(summary, reminderText(result, summary, instructions), runs);
}
