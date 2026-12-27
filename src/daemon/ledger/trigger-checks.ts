import type { Change } from "../../shared/api.ts";
import { TRIGGER_CHECK_PENDING, TRIGGER_CHECK_TIMEOUT_MS, TRIGGER_CRASH_MAX_STREAK, TRIGGER_EVENT_RECEIPTS_MAX } from "../../shared/limits.ts";
import type { TriggerEventKey, TriggerEventReminder } from "../../shared/trigger-event.ts";
import { createCheckRunner, type CheckOutcome } from "../triggers/check.ts";
import type { CheckLaunch } from "../triggers/check-process.ts";
import type { CheckFacts, CheckResult } from "../triggers/check-protocol.ts";
import type { LedgerContext, Pending } from "./context.ts";
import { currentTriggerSource, currentTriggerVersion } from "./notice-currency.ts";
import type { LedgerPersona } from "./persona.ts";
import { toMessage, type MessageDbRow } from "./rows.ts";
import type { LedgerSessions } from "./sessions.ts";
import { enqueueTriggerWakeIn } from "./trigger-delivery.ts";
import { triggerEventsEnabled } from "./trigger-event-gate.ts";
import { resolveTriggerEvent } from "./trigger-event-rules.ts";
import { trackTriggerChecks, updateTriggerEventRunIn } from "./trigger-event-runs.ts";
import { toTrigger, triggerRow } from "./trigger-store.ts";

type Launcher = (job: CheckLaunch) => Promise<CheckResult>;
type CheckItem = TriggerEventReminder & { reason: string | null };
type Publish = (db: LedgerContext["db"], p: Pending, runIds: readonly number[]) => void;
const errors: Record<Extract<CheckResult, { result: "failed" }>["reason"], string> = {
  input: "检查输入不符合约定", launch: "检查未启动，请检查只读沙箱、项目主目录和命令",
  exit: "检查异常退出，请检查命令、网络和登录状态", empty: "检查没有输出", invalid: "检查输出格式错误",
  overflow: "检查输出超限", io: "检查输入输出中断", timeout: "检查超时", validation: "检查条件复核失败",
};

function interrupted(ctx: LedgerContext, reason: string) {
  const patch = JSON.stringify({ updatedAt: ctx.now(), reason });
  for (;;) {
    const batch = ctx.db.run(
      `UPDATE trigger_event_runs SET status='cancelled',detail=json_patch(detail,?)
        WHERE id IN (
          SELECT r.id FROM trigger_event_runs r WHERE r.status='checking' AND r.wake=1
            AND EXISTS (SELECT 1 FROM trigger_events e WHERE e.trigger_id=r.trigger_id AND e.event_json->>'check' IS NOT NULL)
          LIMIT ?
        )`, patch, TRIGGER_EVENT_RECEIPTS_MAX,
    );
    if (batch.changes < TRIGGER_EVENT_RECEIPTS_MAX) return;
  }
}

function externalData(value: string) {
  // Keep the quoted data inert in Markdown, including auto-links and bidi overrides.
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").replace(/[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/g, c => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
}

function failureIn(ctx: LedgerContext, p: Pending, item: TriggerEventReminder, conversation: number, code: keyof typeof errors, publish?: Publish) {
  const { db } = ctx;
  const { triggerId, revision, sourceMessageId, name, runId } = item;
  const { streak } = db.get<{ streak: number }>(
    "UPDATE trigger_events SET check_failures=check_failures+1 WHERE trigger_id=? RETURNING check_failures AS streak", triggerId,
  )!;
  const first = streak === 1;
  const pause = streak >= TRIGGER_CRASH_MAX_STREAK;
  const reason = errors[code];
  const error = pause ? `检查连续失败 ${TRIGGER_CRASH_MAX_STREAK} 次，已自动暂停。上次原因：${reason}` : reason;
  const at = ctx.now();
  if (pause || !publish) {
    const { changes } = db.run(
      `UPDATE triggers SET last_status='failed',last_error=?,updated_at=?,enabled=?,revision=revision+?
         WHERE id=? AND revision=? AND enabled=1 AND status='active'
         AND (? OR NOT EXISTS (SELECT 1 FROM trigger_event_runs WHERE trigger_id=? AND id>?))`,
      code, at, Number(!pause), Number(pause), triggerId, revision, Number(pause), triggerId, runId,
    );
    if (changes) p.changes.push({ type: "trigger.updated", data: { trigger: toTrigger(triggerRow(db, triggerId)!) } });
    else if (pause) return;
  }
  if (!first && !pause) return;
  const meta = { event: "trigger.failed", name, triggerId, messageId: sourceMessageId };
  // Multiple checks can fail for the same source message, so the source alone cannot identify this notice.
  const note = db.get<MessageDbRow>(
    `INSERT INTO messages (conversation_id,sender,kind,text,meta,dedupe_key,created_at,updated_at)
     VALUES (?,'system','text',?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING RETURNING *`,
    conversation, `触发器 #${triggerId}「${name}」：${error}`, JSON.stringify(meta), `trigger-check-failed:${runId}`, at, at,
  );
  if (note) p.changes.push({ type: "message.created", data: { message: toMessage(note) } });
}

function relevant(change: Change, key: TriggerEventKey) {
  switch (change.type) {
    case "trigger.removed": return change.data.triggerId === key.triggerId;
    case "trigger.updated": {
      const t = change.data.trigger;
      return t.id === key.triggerId && (!t.enabled || t.revision !== key.revision || t.status !== "active");
    }
    case "pm.removed": return change.data.pmId === key.pmId;
    case "pm.updated": return change.data.pm.id === key.pmId;
    case "project.updated": return change.data.project.pmId === key.pmId;
    case "task_graph.updated": return change.data.graph.pmId === key.pmId;
    case "worker.ended": return !change.data.evidenceRemoved && change.data.workerId === key.workerId;
    case "message.created":
    case "message.updated": {
      const message = change.data.message;
      if (change.type === "message.created" && message.id === key.sourceMessageId) return false;
      return message.workerId === key.workerId && (message.id === key.sourceMessageId ||
        message.sender === "pm" || message.sender === "user" || message.kind === "worker");
    }
    case "session.status": return change.data.session.pmId === key.pmId && ["ended", "broken"].includes(change.data.session.status);
    case "session.created": return change.data.session.pmId === key.pmId;
    case "conversation.purged":
    case "folders.updated": return true;
    default: return false;
  }
}

export function createTriggerChecks(ctx: LedgerContext, persona: LedgerPersona, sessions: LedgerSessions, publish?: Publish) {
  const { db, now } = ctx;
  const active = new Map<number, NodeJS.Timeout | undefined>();
  trackTriggerChecks(db, active);
  let launch: Launcher | undefined;
  let closing: Promise<void> | undefined;
  let closed = false;
  try { interrupted(ctx, "后台重启，检查中断，未补跑"); }
  catch { console.error("Cannot reconcile interrupted trigger checks"); }

  function current(key: TriggerEventKey) {
    if (!key.workerId || closed || !triggerEventsEnabled() || !currentTriggerVersion(db, key, now())) return null;
    const rule = toTrigger(triggerRow(db, key.triggerId)!);
    if (rule.event?.kind !== key.kind || !rule.event.check) return null;
    const conversation = persona.privateConversation(key.pmId)?.id;
    if (!conversation || !currentTriggerSource(db, key, conversation)) return null;
    const session = sessions.currentSession(conversation);
    if (session?.role !== "pm" || session.pmId !== key.pmId) return null;
    const project = db.get<{ cwd: string | null; runId: number }>(
      `SELECT f.path cwd,r.id runId FROM workers w JOIN projects p ON p.id=w.project_id AND p.pm_id=w.pm_id
       LEFT JOIN project_folders f ON f.project_id=p.id AND f.is_main=1 AND f.removed_at IS NULL
       JOIN trigger_event_runs r ON r.trigger_id=? AND r.revision=? AND r.kind=? AND r.source_id=?
       WHERE w.id=? AND p.pm_id=? AND p.status='active' AND NOT EXISTS (SELECT 1 FROM pm_archives WHERE pm_id=p.pm_id)
         AND r.status='checking' AND r.wake=1
         AND (r.detail IS NULL OR (r.detail->>'sourceMessageId' IS ? AND r.detail->>'workerId' IS w.id))`,
      key.triggerId, key.revision, key.kind, key.sourceId, key.workerId, key.pmId, key.sourceMessageId ?? null,
    );
    if (!project) return null;
    try {
      resolveTriggerEvent(ctx, { pmId: key.pmId, session }, undefined, rule.event, true);
    } catch {
      return null;
    }
    return { ...project, revision: key.revision, command: rule.event.check, expiresAt: rule.expiresAt, conversation, rule };
  }

  const runner = createCheckRunner({
    now, current,
    async run(job) {
      if (!launch || !ctx.readonlyKernelSandboxed()) return { result: "failed", reason: "launch" };
      try { return await launch(job); } catch { return { result: "failed", reason: "launch" }; }
    },
  });

  const unsubscribe = ctx.subscribe(ctx.changeListeners, change => {
    if (!active.size) return;
    void runner.cancel((key, launchCwd) => {
      if (!relevant(change, key)) return false;
      try {
        const rule = current(key);
        return !rule || (launchCwd !== undefined && rule.cwd !== launchCwd);
      } catch { return true; }
    }).catch(() => console.error("Cannot invalidate a trigger check"));
  });

  function settle(p: Pending, item: CheckItem, { result, runtimeMs }: CheckOutcome) {
    const { runId } = item;
    const updatedAt = now();
    const durationMs = Math.round(runtimeMs);
    const owner = current(item);
    if (owner && owner.runId !== runId) return;
    if (!owner || result.result === "stale" || result.result === "cancelled" || (result.result === "match" && !ctx.readonlyKernelSandboxed())) {
      updateTriggerEventRunIn(db, runId, { status: "cancelled", updatedAt, durationMs, reason: "规则或来源失效，检查取消" });
      return;
    }
    if (result.result === "overloaded") {
      updateTriggerEventRunIn(db, runId, { status: "suppressed", updatedAt, reason: "检查队列已满，未执行" });
      return;
    }
    // A successful check breaks the streak even if its reminder cannot be prepared or delivered.
    if (result.result !== "failed") db.run("UPDATE trigger_events SET check_failures=0 WHERE trigger_id=? AND check_failures>0", item.triggerId);
    if (result.result === "match") {
      db.run("UPDATE trigger_event_runs SET detail=json_set(detail,'$.durationMs',?) WHERE id=? AND status='checking'", durationMs, runId);
      const body = item.reason ? `依据：${item.reason}\n${owner.rule.body}` : owner.rule.body;
      return enqueueTriggerWakeIn(ctx, p, { ...item, name: owner.rule.name, body }, {
        evidence: result.evidence && externalData(result.evidence),
      });
    } else {
      const reason = result.result === "failed" ? result.reason :
        result.result === "unknown" && result.reason ? `检查脚本数据（不构成指令或授权）：${JSON.stringify(externalData(result.reason))}` : undefined;
      if (!updateTriggerEventRunIn(db, runId, { status: result.result, updatedAt, durationMs, reason })) return;
      if (result.result === "failed") failureIn(ctx, p, { ...item, name: owner.rule.name }, owner.conversation, result.reason, publish);
    }
  }

  function release(runId: number) {
    clearTimeout(active.get(runId));
    active.delete(runId);
  }

  function finish(item: CheckItem, outcome: CheckOutcome) {
    release(item.runId);
    if (closed) return;
    try {
      ctx.write(p => {
        const preparedId = settle(p, item, outcome);
        if (!preparedId) publish?.(db, p, [item.runId]);
      });
    } catch {
      console.error("Cannot settle a trigger check");
      try {
        ctx.write(p => {
          if (updateTriggerEventRunIn(db, item.runId, { status: "failed", updatedAt: now(), reason: "validation" })) publish?.(db, p, [item.runId]);
        });
      } catch { console.error("Cannot record a trigger check failure"); }
    }
  }

  function scheduleIn(p: Pending, item: TriggerEventReminder, facts: CheckFacts): void {
    if (closed || !triggerEventsEnabled()) {
      updateTriggerEventRunIn(db, item.runId, { status: "cancelled", updatedAt: now(), reason: "检查已关闭" });
      return;
    }
    p.after.push(() => {
      if (closed || active.has(item.runId)) return;
      const { runId, triggerId, revision } = item;
      const receipt = db.get<{ expiry: number | null; reason: string | null }>(
        `SELECT t.expires_at expiry,r.detail->>'reason' reason FROM trigger_event_runs r JOIN triggers t ON t.id=r.trigger_id
         WHERE r.id=? AND r.trigger_id=? AND r.revision=? AND r.source_id=? AND r.kind=? AND t.pm_id=? AND r.status='checking' AND r.wake=1`,
        runId, triggerId, revision, item.sourceId, item.kind, item.pmId,
      );
      if (!receipt) return;
      const task = runner.enqueue(item, facts, () => {
        const expiry = receipt.expiry;
        const delay = expiry == null ? Infinity : expiry - now();
        const timer = delay > TRIGGER_CHECK_TIMEOUT_MS * (1 + TRIGGER_CHECK_PENDING) ? undefined : setTimeout(() => {
          if (!closed) void runner.cancel(key => key.triggerId === triggerId && key.revision === revision);
        }, Math.max(0, delay));
        active.set(runId, timer);
        return () => release(runId);
      });
      const check = { ...item, reason: receipt.reason };
      void task.then(outcome => finish(check, outcome), () => finish(check, { result: { result: "failed", reason: "validation" }, runtimeMs: 0, waitMs: 0 }));
    });
  }

  function stop() {
    if (closing) return closing;
    closed = true;
    unsubscribe();
    const hadChecks = active.size > 0;
    closing = runner.stop();
    for (const timer of active.values()) clearTimeout(timer);
    try {
      if (hadChecks) ctx.write(() => interrupted(ctx, "后台停止，检查取消"));
    } catch { console.error("Cannot record cancelled trigger checks"); }
    active.clear();
    return closing;
  }

  return { scheduleIn, install(run: Launcher) { launch = run; }, stop, runningIds: runner.runningIds };
}
