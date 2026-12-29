import { enqueueSystemWakeupIn } from "./system-wakeups.ts";
import type { LedgerSessions } from "./sessions.ts";
import type { LedgerPersona } from "./persona.ts";
import type { AgentSessionRow, PmId } from "../../shared/domain.ts";
import type { HubArgs, HubResult } from "../../shared/hub.ts";
import { validateTriggerEvent, type TriggerEvent } from "../../shared/trigger-event.ts";
import type { Db } from "../store/index.ts";
import { fail, type LedgerContext, type Pending } from "./context.ts";
import { requireGroup } from "./task-groups.ts";
import { triggerEventsEnabled } from "./trigger-event-gate.ts";
import { testTriggerHistory } from "./trigger-history-test.ts";
import { toTrigger, triggerRow, type TriggerDbRow } from "./trigger-store.ts";
import { assertWorkCaller } from "./work-requests.ts";

export interface TriggerCaller {
  pmId: PmId;
  session?: AgentSessionRow;
  guest?: boolean;
}

export function assertEventOwner(db: Db, caller: TriggerCaller): void {
  if (caller.guest || caller.session?.role === "worker") throw fail("forbidden", "访客和侧聊不能访问内部事件规则");
  if (caller.session) assertWorkCaller(db, caller.session);
}

export function resolveTriggerEvent(
  ctx: LedgerContext, caller: TriggerCaller, input: unknown, existing?: TriggerEvent, trial = false,
): TriggerEvent {
  assertEventOwner(ctx.db, caller);
  if (!triggerEventsEnabled()) throw fail("conflict", "内部事件触发器已停用，只能查看、暂停或删除");
  const { roleId, ...stored } = existing ?? {};
  const checked = validateTriggerEvent(input === undefined ? stored : input);
  if (!checked.ok) throw fail("invalid", checked.error);
  const event = checked.value;
  if (event.check && !trial && !ctx.readonlyKernelSandboxed()) throw fail("conflict", "--check 需要完整的系统只读沙箱");
  if (event.groupId !== undefined) requireGroup(ctx.db, caller.pmId, event.groupId);
  if (event.role === undefined) return event;
  const id = input === undefined ? roleId : undefined;
  if (input === undefined && id === undefined) throw fail("conflict", "角色编号缺失，请重新指定 --event 和 --role");
  const role = ctx.db.get<{ id: number; name: string }>(
    `SELECT r.id, r.name FROM worker_roles r JOIN projects p ON p.id = r.project_id
     WHERE p.pm_id = ? AND p.status = 'active' AND r.archived_at IS NULL AND ${id === undefined ? "r.name" : "r.id"} = ?`,
    caller.pmId, id ?? event.role,
  );
  if (!role) throw fail("not_found", "当前项目没有这个角色，请重新指定 --event 和 --role");
  return { ...event, role: role.name, roleId: role.id };
}

export function testTriggerEvent(
  ctx: LedgerContext, caller: TriggerCaller, args: HubArgs<"trigger.test">, row?: TriggerDbRow,
): HubResult<"trigger.test"> {
  if ((args.triggerId === undefined) === (args.event === undefined)) throw fail("invalid", "试算要在触发器编号和 --event 中选一个");
  if (row && !row.event_json) throw fail("invalid", "只能试算内部事件规则");
  const event = resolveTriggerEvent(ctx, caller, args.event, row && toTrigger(row).event, true);
  if (args.groupId !== undefined) {
    if (!Number.isSafeInteger(args.groupId) || args.groupId <= 0) throw fail("invalid", "任务组编号必须是正整数");
    requireGroup(ctx.db, caller.pmId, args.groupId);
    if (event.groupId !== undefined && event.groupId !== args.groupId) throw fail("invalid", "试算范围与规则的任务组不一致");
  }
  const data = testTriggerHistory(ctx.db, caller.pmId, event, args.groupId);
  const range = data.from == null || data.through == null ? "没有覆盖时间" : `${new Date(data.from).toISOString()} 至 ${new Date(data.through).toISOString()}`;
  const text = [
    `历史试算（${range}），读取 ${data.scanned} 条${data.complete ? "" : "，历史不完整"}。`,
    `符合 ${data.matched} 次，无法判断 ${data.unknown} 次，最密的一小时 ${data.peakPerHour} 次。`,
    ...data.examples.map(item => `Worker #${item.workerId ?? "?"}，${item.result} ${item.reason ?? ""}`),
    "只试算事件条件，没有运行脚本或发送提醒。",
  ].join("\n");
  return { text, data };
}

export function pauseRoleTriggersIn(db: Db, p: Pending, pmId: PmId, roleId: number, now: number): void {
  const rows = db.all<{ id: number }>(
    `UPDATE triggers SET enabled = 0, revision = revision + 1, updated_at = ?, last_error = ?
      WHERE pm_id = ? AND status = 'active' AND EXISTS (
        SELECT 1 FROM trigger_events e WHERE e.trigger_id = triggers.id AND json_extract(e.event_json, '$.roleId') = ?
      ) RETURNING id`,
    now, "角色已删除，请重新指定 --event 和 --role 后恢复", pmId, roleId,
  );
  for (const { id } of rows) p.changes.push({ type: "trigger.updated", data: { trigger: toTrigger(triggerRow(db, id)!) } });
}

export function upgradeReportTriggers(ctx: LedgerContext, p: Pending, sessions: LedgerSessions, persona: LedgerPersona) {
  const { db } = ctx;
  const reason = "普通 Worker 现在直接交回正文，不再填写汇报状态。";
  // Older writers can create rules after the schema upgrade. Preserve later manual resumes.
  const added = db.all<{ trigger_id: number }>(`INSERT INTO report_rule_upgrades(trigger_id,pending)
    SELECT t.id,t.enabled FROM triggers t JOIN trigger_events e ON e.trigger_id=t.id
    WHERE t.status='active' AND e.event_json->>'$.kind'='report' AND e.event_json->>'$.status' IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM report_rule_upgrades WHERE trigger_id=t.id)
    RETURNING trigger_id`);
  for (const row of added) {
    db.run(`UPDATE triggers SET enabled=0,revision=revision+1,last_error=?,updated_at=? WHERE id=? AND enabled=1`,
      reason, ctx.now(), row.trigger_id);
  }
  const affected = db.all<{ pm: number; ids: string }>(`SELECT t.pm_id pm,json_group_array(t.id ORDER BY t.id) ids
    FROM triggers t JOIN report_rule_upgrades u ON u.trigger_id=t.id WHERE u.pending=1
      AND NOT EXISTS (SELECT 1 FROM pm_archives WHERE pm_id=t.pm_id) GROUP BY t.pm_id`);
  for (const { pm, ids } of affected) {
    const conversation = persona.privateConversation(pm);
    const session = conversation && sessions.currentSession(conversation.id);
    if (!session || !conversation || session.status === "ended") continue;
    const list: number[] = JSON.parse(ids);
    enqueueSystemWakeupIn(ctx, p, session, {
      conversationId: conversation.id, source: "report_upgrade", ref: ids,
      text: `【系统】${reason}升级时已暂停按汇报状态筛选的触发器 #${list.join("、#")}，条件保留。请逐条检查，再决定是否修改或恢复。`,
    });
    db.run("UPDATE report_rule_upgrades SET pending=0 WHERE trigger_id IN (SELECT value FROM json_each(?))", ids);
  }
}
