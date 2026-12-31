import { triggerEventsEnabled } from "./trigger-event-gate.ts";
import { HUB_HELP_ONLY_COMMANDS } from "../../shared/hub.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { formatDurationShort, scheduledTimeText } from "../../shared/schedule.ts";
import { triggerClockOf, triggerSourceLabel, type TriggerRecord, type TriggerRunState, type TriggerRunSummary } from "../../shared/trigger.ts";
import type { TriggerEvent, TriggerEventRunStatus } from "../../shared/trigger-event.ts";

const LIST_FINISHED_MAX = 10;

const FINISHED_TEXT = { completed: "已完成", expired: "已到期", failed: "已停用（命令没跑成）", closed: "已关闭（关联的图或 Worker 结束了）" } as const;

function stateText(trigger: TriggerRecord, now: number): string {
  if (trigger.status !== "active") return FINISHED_TEXT[trigger.status];
  if (!trigger.enabled) return "已暂停";
  return trigger.nextFireAt === null ? "在等事件" : `下次 ${scheduledTimeText(trigger.nextFireAt, now)}`;
}

function lastFireText(trigger: TriggerRecord, now: number): string {
  if (trigger.event && trigger.lastError) return trigger.lastError;
  if (trigger.event && trigger.lastFireAt === null) return `运行记录见 ${HUB_COMMAND} trigger show ${trigger.id}`;
  if (trigger.lastStatus === null || trigger.lastFireAt === null) return "还没触发过";
  const status = {
    sent: "已发出",
    unknown: "无法判断",
    suppressed: "已抑制",
    skipped: trigger.event ? "已跳过" : "跳过（上一条还没处理完）",
    failed: trigger.lastError === null ? "没跑成" : `没跑成（${trigger.lastError}）`,
  }[trigger.lastStatus];
  return `上次 ${scheduledTimeText(trigger.lastFireAt, now)} ${status}`;
}

function traits(trigger: TriggerRecord, now: number): string[] {
  const clock = triggerClockOf(trigger.command);
  return [
    trigger.immediate ? "立即送达" : "排队送达",
    ...(trigger.once && clock?.kind !== "after" ? ["只等一次"] : []),
    ...(clock === null && !trigger.once ? [`每小时最多 ${trigger.maxPerHour} 条`] : []),
    ...(trigger.expiresAt === null || trigger.status !== "active" ? [] : [`${scheduledTimeText(trigger.expiresAt, now)} 到期`]),
    ...(trigger.graphId === null ? [] : [`图 #${trigger.graphId}`]),
    ...(trigger.workerId === null ? [] : [`Worker #${trigger.workerId}`]),
  ];
}

export function triggerSummaryText(trigger: TriggerRecord, now: number): string {
  const source = trigger.event ? eventText(trigger.event) : triggerSourceLabel(trigger.command);
  return [source, stateText(trigger, now), ...traits(trigger, now)].join("，");
}

function eventText(event: TriggerEvent): string {
  const { kind, role, roleId, status, groupId, nth, serial, check, wake } = event;
  const delivery = kind === "worker-brief" ? "随首次任务说明交给 Worker"
    : kind === "before-worker-start" ? "派工前返回给项目经理"
    : check || wake ? "单独通知项目经理" : "随原通知交给项目经理";
  return [`内部事件 ${kind}`, role && `角色 ${role} (#${roleId})`, groupId && `组 #${groupId}`, status,
    nth && `同一 Worker 第 ${nth} 次`, serial && `同组先后派出 ${serial} 人`, check && "脚本检查", delivery].filter(Boolean).join("，");
}

export function eventCheckNotice(event?: TriggerEvent): string {
  return event?.check ? "\n检查命令可读取有限的事件和历史资料，在项目主目录的只读沙箱中运行，能联网并可能使用本机登录权限。只使用可信命令，脚本文件可能变化。系统中断时可能漏查。" : "";
}

export function reportStatusNotice(event?: TriggerEvent): string {
  if (!event?.status || (event.kind !== "report" && event.kind !== "before-worker-start")) return "";
  return "\nWorkers who report in plain language provide no status. To count their reports, omit --status.";
}

export function triggerReceiptText(trigger: TriggerRecord, now: number): string {
  if (trigger.event) return `已建触发器 #${trigger.id}“${trigger.name}”：${triggerSummaryText(trigger, now)}。${eventCheckNotice(trigger.event)}${reportStatusNotice(trigger.event)}\n${HUB_HELP_ONLY_COMMANDS["trigger.test"]}`;
  const clock = triggerClockOf(trigger.command);
  const what = clock !== null
    ? "到点会把任务说明发到你的对话里"
    : trigger.once
      ? "命令输出第一行或退出就叫醒你，到期没等到也会告诉你"
      : "命令每输出一行算一次事件，攒成一批叫醒你；命令退出会自动重启，连续失败会停用并告诉你";
  const life = trigger.expiresAt === null ? "" : `\n有效期 ${formatDurationShort(trigger.expiresAt - now)}，要改用 ${HUB_COMMAND} trigger edit ${trigger.id} --expires <时长>。`;
  return `已建触发器 #${trigger.id}“${trigger.name}”：${triggerSummaryText(trigger, now)}。${what}。${life}`;
}

const listLine = (trigger: TriggerRecord, now: number): string =>
  `#${trigger.id} ${trigger.name}，${triggerSummaryText(trigger, now)}，${lastFireText(trigger, now)}`;

export function triggerListText(triggers: readonly TriggerRecord[], now: number): string {
  if (triggers.length === 0) return `你还没有触发器。要定时或等外部事件，用 ${HUB_COMMAND} trigger add。`;
  const open = triggers.filter((trigger) => trigger.status === "active");
  const finished = triggers.filter((trigger) => trigger.status !== "active").sort((a, b) => b.updatedAt - a.updatedAt);
  return [
    ...(open.length === 0 ? ["没有进行中的触发器。"] : ["你的触发器：", ...open.map((trigger) => listLine(trigger, now))]),
    ...(finished.length === 0 ? [] : [`最近结束的（共 ${finished.length} 个）：`, ...finished.slice(0, LIST_FINISHED_MAX).map((trigger) => listLine(trigger, now))]),
    HUB_HELP_ONLY_COMMANDS["trigger.show"], HUB_HELP_ONLY_COMMANDS["trigger.edit"], ...(triggerEventsEnabled() ? [HUB_HELP_ONLY_COMMANDS["trigger.test"]] : []),
  ].join("\n");
}

const RUN_STATE_TEXT: Record<TriggerRunState, string> = {
  waiting: "已发出（等处理）",
  read: "已发出（已处理）",
  failed: "没跑成",
  cleaned: "这次触发的记录已清理",
};

const EVENT_STATES: Record<TriggerEventRunStatus, string> = {
  checking: "检查中", prepared: "已准备", sent: "已发送", no_match: "未命中", unknown: "无法判断",
  suppressed: "已抑制", cancelled: "已撤销", failed: "执行失败",
};

function runText(run: TriggerRunSummary, now: number): string {
  const message = run.messageId === null ? "" : `，消息 #${run.messageId}`;
  const preview = run.replyPreview === null ? "" : `\n  回复：${run.replyPreview}`;
  if (run.eventRun) {
    const { kind, sourceId, status, reason, durationMs, workerId, revision } = run.eventRun;
    return [`- ${scheduledTimeText(run.firedAt, now)}`, `${kind} #${sourceId}`, workerId && `Worker #${workerId}`, `规则版本 ${revision}`,
      EVENT_STATES[status], reason, durationMs != null && `${durationMs} ms`].filter(Boolean).join("，") + message + (preview || "，回复未知");
  }
  return `- ${scheduledTimeText(run.firedAt, now)}，${RUN_STATE_TEXT[run.state]}${message}${preview}`;
}

export function triggerShowText(trigger: TriggerRecord, runs: readonly TriggerRunSummary[], now: number): string {
  return [
    `触发器 #${trigger.id}「${trigger.name}」，${triggerSummaryText(trigger, now)}`,
    ...(!trigger.event || trigger.lastError ? [lastFireText(trigger, now)] : []),
    ...(trigger.event?.check ? [`--check ${trigger.event.check}${eventCheckNotice(trigger.event)}`] : []),
    "",
    "任务说明：",
    trigger.body,
    "",
    "最近触发：",
    ...(runs.length === 0 ? ["没有触发记录。"] : runs.map((run) => runText(run, now))),
    "",
    HUB_HELP_ONLY_COMMANDS["trigger.edit"],
  ].join("\n");
}
