import type { PmId, SystemMessageMeta, TaskGraphId } from "../../shared/domain.ts";
import type { HubArgs, HubCommand, HubResult } from "../../shared/hub.ts";
import {
  TRIGGER_EXPIRES_MAX_MS, TRIGGER_LINK_EXPIRES_DEFAULT_MS, TRIGGER_MAX_PER_HOUR_CAP, TRIGGER_MAX_PER_HOUR_DEFAULT, TRIGGERS_RETAIN_PER_PM,
} from "../../shared/limits.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { formatDurationShort } from "../../shared/schedule.ts";
import {
  nextTriggerTime, parseTriggerClock, triggerSourceLabel, validateTriggerBody, validateTriggerCommand, validateTriggerName,
  type TriggerClock, type TriggerId, type TriggerRecord,
} from "../../shared/trigger.ts";
import { formatWin32MxcUnavailableMessage } from "../../shared/win32-mxc.ts";
import { getWin32MxcSupportStatus } from "../driver/write-scope.ts";
import type { ActiveTrigger, TriggerChange } from "../triggers/runner.ts";
import { assertHubLimitAmount, fail, type LedgerContext, type Pending } from "./context.ts";
import type { LedgerMessages } from "./messages.ts";
import type { LedgerPersona } from "./persona.ts";
import type { LedgerSessions } from "./sessions.ts";
import { createTriggerFire } from "./trigger-fire.ts";
import { recentTriggerRuns, withCleanedLastRun } from "./trigger-runs.ts";
import { TRIGGER_SELECT, hasPendingTriggerMessage, pruneTriggersIn, toTrigger, triggerRow, type TriggerDbRow } from "./trigger-store.ts";
import { createTriggerSignals, type TriggerSignals } from "./trigger-signals.ts";
import { triggerListText, triggerReceiptText, triggerShowText, triggerSummaryText } from "./trigger-text.ts";

export type TriggerCommand = Extract<HubCommand, `trigger.${string}`>;
export type LedgerTriggers = ReturnType<typeof createLedgerTriggers>;

/** The ledger side of the trigger runner; `load` is the only read of the whole rule set. */
export interface TriggerRunnerLedger extends Pick<TriggerSignals, "onChanged" | "onTargetIdle"> {
  load(): ActiveTrigger[];
  commit(rule: ActiveTrigger, change: TriggerChange): void;
  hasPendingMessage(id: TriggerId): boolean;
  isTargetBusy(pmId: PmId): boolean;
  cwdOf(pmId: PmId): string | null;
}

interface Caller {
  pmId: PmId;
}

interface RuleLimits {
  maxPerHour?: number;
  expiresMs?: number;
}

function checked<T>(result: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!result.ok) throw fail("invalid", result.error);
  return result.value;
}

function checkLimits(clock: TriggerClock | null, { maxPerHour, expiresMs }: RuleLimits): void {
  if (maxPerHour !== undefined) {
    if (clock !== null) throw fail("invalid", "--max-per-hour 只管外部命令，hub clock 不用写");
    if (!Number.isInteger(maxPerHour) || maxPerHour < 1 || maxPerHour > TRIGGER_MAX_PER_HOUR_CAP) {
      throw fail("invalid", `--max-per-hour 要是 1 到 ${TRIGGER_MAX_PER_HOUR_CAP} 的整数`);
    }
  }
  if (expiresMs === undefined) return;
  if (clock?.kind === "after") throw fail("invalid", "hub clock --after 到点就结束，不用写 --expires");
  if (!Number.isInteger(expiresMs) || expiresMs <= 0 || expiresMs > TRIGGER_EXPIRES_MAX_MS) {
    throw fail("invalid", `--expires 要在 ${formatDurationShort(TRIGGER_EXPIRES_MAX_MS)} 以内`);
  }
}

const isLinkLive = (ctx: LedgerContext, row: TriggerDbRow): boolean =>
  (row.graph_id === null || ctx.db.get("SELECT 1 FROM task_graphs WHERE id = ? AND status = 'active'", row.graph_id) !== undefined) &&
  (row.worker_id === null || ctx.db.get("SELECT 1 FROM workers WHERE id = ? AND status = 'open'", row.worker_id) !== undefined);

function assertCommandRunnable(ctx: LedgerContext, clock: TriggerClock | null): void {
  if (clock !== null || ctx.readonlyKernelSandboxed()) return;
  const clockOnly = "这里只能用 hub clock 定时";
  throw fail("conflict", ctx.workerPlatform === "win32"
    ? formatWin32MxcUnavailableMessage(getWin32MxcSupportStatus(), { suffix: `--on 直接执行 shell 命令，无法降级为非内核只读模式；${clockOnly}` })
    : `这台电脑建不起由系统完整把关的只读沙箱，--on 的命令没法安全地跑；${clockOnly}`);
}

function toActiveRule(row: TriggerDbRow): ActiveTrigger {
  return {
    id: row.id, revision: row.revision, pmId: row.pm_id, name: row.name, command: row.command, body: row.body, once: row.once === 1,
    graphId: row.graph_id, workerId: row.worker_id,
    expiresAt: row.expires_at, nextFireAt: row.next_fire_at, lastFireAt: row.last_fire_at, maxPerHour: row.max_per_hour,
  };
}

function createTriggerRunnerLedger(
  ctx: LedgerContext, sessions: LedgerSessions, persona: LedgerPersona, signals: TriggerSignals,
  commit: TriggerRunnerLedger["commit"], isSessionBusy: ((sessionId: number) => boolean) | undefined,
): TriggerRunnerLedger {
  const { db } = ctx;
  return {
    commit, onChanged: signals.onChanged, onTargetIdle: signals.onTargetIdle,
    load: () => db.all<TriggerDbRow>(
      "SELECT * FROM triggers t WHERE enabled = 1 AND NOT EXISTS (SELECT 1 FROM trigger_events WHERE trigger_id = t.id) AND NOT EXISTS (SELECT 1 FROM pm_archives a WHERE a.pm_id = t.pm_id) ORDER BY id",
    ).map(toActiveRule),
    hasPendingMessage: (id) => hasPendingTriggerMessage(db, id),
    isTargetBusy(pmId) {
      const conversation = persona.privateConversation(pmId);
      const session = conversation === null ? null : sessions.currentSession(conversation.id);
      return session !== null && (sessions.liveOf(session.id).activity !== "idle" || (isSessionBusy?.(session.id) ?? false));
    },
    cwdOf: (pmId) => db.get<{ path: string }>(
      `SELECT f.path FROM projects p JOIN project_folders f ON f.project_id = p.id AND f.is_main = 1 AND f.removed_at IS NULL
        WHERE p.pm_id = ? AND p.status = 'active' ORDER BY p.id LIMIT 1`,
      pmId,
    )?.path ?? null,
  };
}

export function createLedgerTriggers(
  ctx: LedgerContext, sessions: LedgerSessions, messages: LedgerMessages, persona: LedgerPersona,
  hooks: { publishGraph: (p: Pending, graphId: TaskGraphId) => void; isSessionBusy?: (sessionId: number) => boolean },
) {
  const { db, now, write } = ctx;
  const signals = createTriggerSignals(ctx);
  const fire = createTriggerFire(ctx, sessions, messages, persona, (p, row) => {
    if (row.graph_id !== null) hooks.publishGraph(p, row.graph_id);
    pruneTriggersIn(db, p, now(), TRIGGERS_RETAIN_PER_PM);
  });

  const own = (pmId: PmId, id: TriggerId): TriggerDbRow => {
    const row = triggerRow(db, id);
    if (row === null) throw fail("not_found", `没有编号 ${id} 的触发器`);
    if (row.pm_id !== pmId) throw fail("forbidden", `触发器 #${id} 不是你建的，管不着`);
    return row;
  };

  /** Publishes a user-made change; `row` is the trigger as it was, since a removed one cannot be read back. */
  const changedIn = (p: Pending, row: TriggerDbRow, removed = false) => {
    if (removed) p.changes.push({ type: "trigger.removed", data: { triggerId: row.id } });
    const updated = removed ? null : fire.pushUpdated(p, row.id);
    if (row.graph_id !== null) hooks.publishGraph(p, row.graph_id);
    p.after.push(() => signals.changed(updated?.enabled === 1 && !updated.event_json ? toActiveRule(updated) : row.id));
  };

  const noteStanding = (p: Pending, row: Pick<TriggerDbRow, "pm_id" | "once">, meta: SystemMessageMeta, text: string) => {
    if (row.once === 1) return;
    const conversation = persona.privateConversation(row.pm_id);
    if (conversation === null) throw new Error(`pm ${row.pm_id} has no conversation`);
    messages.insertSystemMessage(p, conversation.id, meta, text);
  };

  const assertRoom = (pmId: PmId) => {
    const open = db.get<{ n: number }>(
      "SELECT count(*) AS n FROM triggers WHERE pm_id = ? AND (status = 'active' OR (status = 'failed' AND once = 0))", pmId,
    )!.n;
    assertHubLimitAmount("trigger.count", open + 1, "conflict");
  };

  const assertLinkOwned = (pmId: PmId, { graphId, workerId }: HubArgs<"trigger.add">) => {
    if (graphId !== undefined && workerId !== undefined) throw fail("invalid", "--graph 和 --worker 只能写一个");
    if (graphId !== undefined && db.get("SELECT 1 FROM task_graphs WHERE id = ? AND pm_id = ? AND status = 'active'", graphId, pmId) === undefined) {
      throw fail("not_found", `没有进行中的图 #${graphId}，或者它不是你的图`);
    }
    if (workerId !== undefined && db.get("SELECT 1 FROM workers WHERE id = ? AND pm_id = ? AND status = 'open'", workerId, pmId) === undefined) {
      throw fail("not_found", `没有在干活的 Worker #${workerId}，或者它不是你派的`);
    }
  };

  const addIn = (p: Pending, caller: Caller, args: HubArgs<"trigger.add">): HubResult<"trigger.add"> => {
    persona.assertPmNotArchived(caller.pmId);
    const name = checked(validateTriggerName(args.name));
    const body = checked(validateTriggerBody(args.body));
    const { command, clock } = checked(validateTriggerCommand(args.on));
    checkLimits(clock, args);
    assertCommandRunnable(ctx, clock);
    assertLinkOwned(caller.pmId, args);
    assertRoom(caller.pmId);
    const t = now();
    const once = args.once === true || clock?.kind === "after";
    const waits = clock === null && (once || args.graphId !== undefined || args.workerId !== undefined);
    // Something is waiting on it, so it must end and say so even when its command never does.
    const expiresMs = args.expiresMs ?? (waits ? TRIGGER_LINK_EXPIRES_DEFAULT_MS : null);
    const id = db.run(
      `INSERT INTO triggers (pm_id, name, command, body, once, max_per_hour, expires_at, next_fire_at, graph_id, worker_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      caller.pmId, name, command, body, once ? 1 : 0, args.maxPerHour ?? TRIGGER_MAX_PER_HOUR_DEFAULT,
      expiresMs === null ? null : t + expiresMs, clock === null ? null : nextTriggerTime(clock, t),
      args.graphId ?? null, args.workerId ?? null, t, t,
    ).lastInsertRowid;
    const row = triggerRow(db, id)!;
    changedIn(p, row);
    noteStanding(p, row, { event: "trigger.created", triggerId: id, name }, `已建触发器：${triggerSourceLabel(command)}，${name}`);
    const trigger = toTrigger(row);
    return { text: triggerReceiptText(trigger, t), data: { trigger } };
  };

  const list = (caller: Caller): HubResult<"trigger.list"> => {
    const triggers = db.all<TriggerDbRow>(`${TRIGGER_SELECT} WHERE t.pm_id = ? ORDER BY t.id`, caller.pmId).map(toTrigger);
    return { text: triggerListText(triggers, now()), data: { triggers } };
  };

  const show = (caller: Caller, args: HubArgs<"trigger.show">): HubResult<"trigger.show"> => {
    const trigger = toTrigger(own(caller.pmId, args.triggerId));
    const conversation = persona.privateConversation(caller.pmId);
    const runs = withCleanedLastRun(trigger, conversation === null ? [] : recentTriggerRuns(db, conversation.id, trigger.id));
    return { text: triggerShowText(trigger, runs, now()), data: { trigger, runs } };
  };

  const editIn = (p: Pending, caller: Caller, args: HubArgs<"trigger.edit">): HubResult<"trigger.edit"> => {
    persona.assertPmNotArchived(caller.pmId);
    const row = own(caller.pmId, args.triggerId);
    if ([args.name, args.on, args.body, args.maxPerHour, args.expiresMs].every((value) => value === undefined)) {
      throw fail("invalid", "至少要改一项：--name、--on、--max-per-hour、--expires 或 --stdin");
    }
    if (row.status === "closed") throw fail("conflict", `触发器 #${row.id} 关联的图或 Worker 已经结束，要再用请新建一个`);
    const name = args.name === undefined ? row.name : checked(validateTriggerName(args.name));
    const body = args.body === undefined ? row.body : checked(validateTriggerBody(args.body));
    const source = checked(validateTriggerCommand(args.on ?? row.command));
    const commandChanged = source.command !== row.command;
    checkLimits(source.clock, args);
    if (commandChanged) assertCommandRunnable(ctx, source.clock);
    const t = now();
    const maxPerHour = args.maxPerHour ?? row.max_per_hour;
    // A lifetime set for a command means nothing to a clock that ends by itself.
    const keptExpiry = source.clock?.kind === "after" ? null : row.expires_at;
    const waits = commandChanged && source.clock === null && (row.once === 1 || row.graph_id !== null || row.worker_id !== null);
    const expiresAt = args.expiresMs !== undefined ? t + args.expiresMs : keptExpiry ?? (waits ? t + TRIGGER_LINK_EXPIRES_DEFAULT_MS : null);
    const restart = commandChanged || maxPerHour !== row.max_per_hour;
    if (!restart && name === row.name && body === row.body && expiresAt === row.expires_at) {
      return { text: `触发器 #${row.id}“${row.name}”和现在一样，没有改动。`, data: { trigger: toTrigger(row) } };
    }
    db.run(
      `UPDATE triggers SET name = ?, command = ?, body = ?, once = ?, max_per_hour = ?, expires_at = ?, next_fire_at = ?, revision = ?, updated_at = ? WHERE id = ?`,
      name, source.command, body, source.clock?.kind === "after" ? 1 : row.once, maxPerHour, expiresAt,
      !commandChanged ? row.next_fire_at : source.clock === null ? null : nextTriggerTime(source.clock, t),
      restart ? row.revision + 1 : row.revision, t, row.id,
    );
    changedIn(p, row);
    const trigger = toTrigger(triggerRow(db, row.id)!);
    const hint = trigger.status === "active" ? "" : `它已经结束，要重新启动用 ${HUB_COMMAND} trigger resume ${row.id}。`;
    return { text: `已修改触发器 #${trigger.id}“${trigger.name}”：${triggerSummaryText(trigger, t)}。${hint}`, data: { trigger } };
  };

  const pauseIn = (p: Pending, caller: Caller, args: HubArgs<"trigger.pause">): HubResult<"trigger.pause"> => {
    persona.assertPmNotArchived(caller.pmId);
    const row = own(caller.pmId, args.triggerId);
    if (row.status !== "active") return { text: `触发器 #${row.id}“${row.name}”已经结束，不用暂停。`, data: { trigger: toTrigger(row) } };
    if (row.enabled === 1) {
      db.run("UPDATE triggers SET enabled = 0, revision = revision + 1, updated_at = ? WHERE id = ?", now(), row.id);
      changedIn(p, row);
    }
    return { text: `触发器 #${row.id}“${row.name}”已暂停，恢复用 ${HUB_COMMAND} trigger resume ${row.id}。`, data: { trigger: toTrigger(triggerRow(db, row.id)!) } };
  };

  const resumeIn = (p: Pending, caller: Caller, args: HubArgs<"trigger.resume">): HubResult<"trigger.resume"> => {
    persona.assertPmNotArchived(caller.pmId);
    const row = own(caller.pmId, args.triggerId);
    const t = now();
    if (row.enabled === 0) {
      if (row.status === "closed" || !isLinkLive(ctx, row)) throw fail("conflict", `触发器 #${row.id} 关联的图或 Worker 已经结束，要再用请新建一个`);
      if (row.expires_at !== null && row.expires_at <= t) {
        throw fail("conflict", `触发器 #${row.id} 已经过期，先用 ${HUB_COMMAND} trigger edit ${row.id} --expires <时长> 给它新的有效期`);
      }
      if (row.status !== "active" && !(row.status === "failed" && row.once === 0)) assertRoom(row.pm_id);
      const clock = parseTriggerClock(row.command);
      assertCommandRunnable(ctx, clock);
      db.run(
        "UPDATE triggers SET enabled = 1, status = 'active', revision = revision + 1, next_fire_at = ?, updated_at = ? WHERE id = ?",
        clock === null ? null : nextTriggerTime(clock, t), t, row.id,
      );
      changedIn(p, row);
    }
    const trigger = toTrigger(triggerRow(db, row.id)!);
    return { text: `触发器 #${row.id}“${row.name}”在运行：${triggerSummaryText(trigger, t)}。`, data: { trigger } };
  };

  const removeIn = (p: Pending, caller: Caller, args: HubArgs<"trigger.remove">): HubResult<"trigger.remove"> => {
    persona.assertPmNotArchived(caller.pmId);
    const row = own(caller.pmId, args.triggerId);
    db.run("DELETE FROM triggers WHERE id = ?", row.id);
    changedIn(p, row, true);
    noteStanding(p, row, { event: "trigger.removed", triggerId: row.id, name: row.name }, `已删除触发器：${row.name}`);
    return { text: `已删除触发器 #${row.id}“${row.name}”。`, data: { trigger: toTrigger(row) } };
  };

  const hubIn = (p: Pending, caller: Caller, command: TriggerCommand, args: unknown): HubResult<TriggerCommand> => {
    switch (command) {
      case "trigger.add": return addIn(p, caller, args as HubArgs<"trigger.add">);
      case "trigger.list": return list(caller);
      case "trigger.show": return show(caller, args as HubArgs<"trigger.show">);
      case "trigger.edit": return editIn(p, caller, args as HubArgs<"trigger.edit">);
      case "trigger.pause": return pauseIn(p, caller, args as HubArgs<"trigger.pause">);
      case "trigger.resume": return resumeIn(p, caller, args as HubArgs<"trigger.resume">);
      case "trigger.remove": return removeIn(p, caller, args as HubArgs<"trigger.remove">);
    }
  };

  const owner = (id: TriggerId): Caller => {
    const row = triggerRow(db, id);
    if (row === null) throw fail("not_found", `没有编号 ${id} 的触发器`);
    return { pmId: row.pm_id };
  };

  const userApi = {
    addTrigger: (pmId: PmId, args: HubArgs<"trigger.add">): TriggerRecord =>
      write((p) => {
        if (db.get("SELECT 1 AS x FROM pms WHERE id = ?", pmId) === undefined) throw fail("not_found", `没有编号 ${pmId} 的项目经理`);
        return addIn(p, { pmId }, args).data.trigger;
      }),
    setTriggerEnabled: (triggerId: TriggerId, enabled: boolean): TriggerRecord =>
      write((p) => (enabled ? resumeIn : pauseIn)(p, owner(triggerId), { triggerId }).data.trigger),
    removeTrigger: (triggerId: TriggerId): void => {
      write((p) => {
        removeIn(p, owner(triggerId), { triggerId });
      });
    },
  };

  return {
    hubIn, userApi, sessionIdle: signals.sessionIdle,
    afterDriverEvent: fire.afterDriverEvent, actionFailedIn: fire.actionFailedIn,
    all: (): TriggerRecord[] => db.all<TriggerDbRow>(`${TRIGGER_SELECT} ORDER BY t.id`).map(toTrigger),
    runner: createTriggerRunnerLedger(ctx, sessions, persona, signals, fire.commit, hooks.isSessionBusy),
  };
}
