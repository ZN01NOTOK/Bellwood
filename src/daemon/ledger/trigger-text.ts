import { HUB_HELP_ONLY_COMMANDS } from "../../shared/hub.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { formatDurationShort, scheduledTimeText } from "../../shared/schedule.ts";
import { triggerClockOf, triggerSourceLabel, type TriggerRecord, type TriggerRunState, type TriggerRunSummary } from "../../shared/trigger.ts";

const LIST_FINISHED_MAX = 10;

const FINISHED_TEXT = { completed: "已完成", expired: "已到期", failed: "已停用（命令没跑成）", closed: "已关闭（关联的图或 Worker 结束了）" } as const;

function stateText(trigger: TriggerRecord, now: number): string {
  if (trigger.status !== "active") return FINISHED_TEXT[trigger.status];
  if (!trigger.enabled) return "已暂停";
  return trigger.nextFireAt === null ? "在等事件" : `下次 ${scheduledTimeText(trigger.nextFireAt, now)}`;
}

function lastFireText(trigger: TriggerRecord, now: number): string {
  if (trigger.lastStatus === null || trigger.lastFireAt === null) return "还没触发过";
  const status = {
    sent: "已发出",
    skipped: "跳过（上一条还没处理完）",
    failed: trigger.lastError === null ? "没跑成" : `没跑成（${trigger.lastError}）`,
  }[trigger.lastStatus];
  return `上次 ${scheduledTimeText(trigger.lastFireAt, now)} ${status}`;
}

function traits(trigger: TriggerRecord, now: number): string[] {
  const clock = triggerClockOf(trigger.command);
  return [
    ...(trigger.once && clock?.kind !== "after" ? ["只等一次"] : []),
    ...(clock === null && !trigger.once ? [`每小时最多 ${trigger.maxPerHour} 条`] : []),
    ...(trigger.expiresAt === null || trigger.status !== "active" ? [] : [`${scheduledTimeText(trigger.expiresAt, now)} 到期`]),
    ...(trigger.graphId === null ? [] : [`图 #${trigger.graphId}`]),
    ...(trigger.workerId === null ? [] : [`Worker #${trigger.workerId}`]),
  ];
}

export function triggerSummaryText(trigger: TriggerRecord, now: number): string {
  return [triggerSourceLabel(trigger.command), stateText(trigger, now), ...traits(trigger, now)].join("，");
}

export function triggerReceiptText(trigger: TriggerRecord, now: number): string {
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
    HUB_HELP_ONLY_COMMANDS["trigger.show"], HUB_HELP_ONLY_COMMANDS["trigger.edit"],
  ].join("\n");
}

const RUN_STATE_TEXT: Record<TriggerRunState, string> = {
  waiting: "已发出（等处理）",
  read: "已发出（已处理）",
  failed: "没跑成",
  cleaned: "这次触发的记录已清理",
};

function runText(run: TriggerRunSummary, now: number): string {
  const message = run.messageId === null ? "" : `，消息 #${run.messageId}`;
  const preview = run.replyPreview === null ? "" : `\n  回复：${run.replyPreview}`;
  return `- ${scheduledTimeText(run.firedAt, now)}，${RUN_STATE_TEXT[run.state]}${message}${preview}`;
}

export function triggerShowText(trigger: TriggerRecord, runs: readonly TriggerRunSummary[], now: number): string {
  return [
    `触发器 #${trigger.id}「${trigger.name}」，${triggerSummaryText(trigger, now)}`,
    lastFireText(trigger, now),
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
