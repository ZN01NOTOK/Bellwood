import { truncateChars } from "./domain.ts";
import {
  PM_AGENDA_GRAPHS_MAX,
  PM_AGENDA_LABEL_MAX_CHARS,
  PM_AGENDA_QUIET_END_HOUR,
  PM_AGENDA_QUIET_START_HOUR,
  PM_AGENDA_REMIND_AFTER_MS,
  PM_AGENDA_STEP_LINES_MAX,
} from "./limits.ts";
import { HUB_COMMAND } from "./names.ts";
import type { PmId, TaskGraphId, TaskNodeKey, WorkerId } from "./domain.ts";
import type { TriggerId } from "./trigger.ts";

export type AgendaStepState =
  | { kind: "running"; workerId: WorkerId | null; slot: string | null }
  | { kind: "waiting_pm"; reason: string }
  | { kind: "waiting_user"; reason: string }
  | { kind: "queued_slot"; slot: string; position: number; holder: NonNullable<import("./domain.ts").TaskNode["slotQueue"]>["holder"] };

export interface AgendaStepLine {
  key: TaskNodeKey;
  title: string;
  state: AgendaStepState;
  since: number;
}

export interface AgendaGraphBlock {
  graphId: TaskGraphId;
  title: string;
  stepCount: number;
  doneCount: number;
  pendingCount: number;
  doneKeys?: readonly TaskNodeKey[];
  /** Every step is done and the graph is still active: it waits for the PM to deliver. */
  readyToFinish: boolean;
  /** Running, waiting, and queued steps only; done and not-started steps are counted, not listed. */
  steps: AgendaStepLine[];
  triggerId: TriggerId | null;
  needsPm: boolean;
  oldestNeedsPmSince: number | null;
}

export type AgendaOutsideItem =
  | {
    kind: "worker_report"; messageId: number; taken: boolean; workerId: WorkerId; title: string; outcome: "done" | "problem" | "gave_up" | "returned" | "unparsed" | "turn_failed"; since: number;
    /** A trigger linked to this Worker: the report waits on it, not on the PM. */
    triggerId?: TriggerId;
  }
  | { kind: "trigger_result"; messageId: number; taken: boolean; title: string; since: number }
  | { kind: "worker_running"; workerId: WorkerId; title: string; since: number }
  /** A one-time trigger still waiting for its event; repeating ones are standing rules, not work in progress. */
  | { kind: "trigger"; triggerId: TriggerId; name: string; since: number; graphId: TaskGraphId | null; workerId: WorkerId | null };

export interface PmAgenda {
  pmId: PmId;
  at: number;
  /** Graphs that need the PM first, oldest wait first; then the rest by most recent change. */
  graphs: AgendaGraphBlock[];
  omittedGraphs: number;
  outside: AgendaOutsideItem[];
  moreResults?: string;
  userCards: number;
}

export interface AgendaLine {
  ref: string;
  needsPm: boolean;
  text: string;
}

export interface AgendaCounts {
  needsPm: number;
  running: number;
  queued: number;
  triggers: number;
  userCards: number;
  oldestNeedsPmSince: number | null;
}

export type AgendaFooter = (
  | { kind: "none" }
  | { kind: "hint"; quiet?: never; text: string }
  | { kind: "quiet"; quiet: number[]; text: string }
  | { kind: "snapshot"; quiet?: number[]; version: number; lines: AgendaLine[]; text: string; compactionId?: number }
) & { askHints?: number[]; resultHint?: { messageId: number; compactionId: number } };

export const PM_AGENDA_PREAMBLE_HEADING = "## 该你做的（账本实时状态；和上面的交接或记录冲突时以这里为准）";


const timeOf = (at: number): string => {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

export const agendaLabel = (text: string): string =>
  truncateChars(text.replace(/\s+/gu, " ").trim(), PM_AGENDA_LABEL_MAX_CHARS);

export const readyAgendaRef = (id: TaskGraphId, since: number): string => `graph:${id}:ready@${since}`;

export const isGraphReadyNeedsPm = (graph: Pick<AgendaGraphBlock, "readyToFinish" | "triggerId" | "oldestNeedsPmSince">): boolean =>
  graph.readyToFinish && graph.triggerId === null && graph.oldestNeedsPmSince !== null;

export const isStepNeedsPm = (step: Pick<AgendaStepLine, "state">): boolean =>
  step.state.kind === "waiting_pm";

export const isOutsideWorkerNeedsPm = (item: Extract<AgendaOutsideItem, { kind: "worker_report" }>): boolean =>
  item.triggerId === undefined;

export const isGraphBlockNeedsPm = (graph: Pick<AgendaGraphBlock, "readyToFinish" | "triggerId" | "oldestNeedsPmSince" | "steps">): boolean =>
  isGraphReadyNeedsPm(graph) || graph.steps.some(isStepNeedsPm);

const atSince = (since: number | null): string => since === null ? "" : `（${timeOf(since)} 起）`;

function stepText(step: AgendaStepLine): string {
  const s = step.state;
  switch (s.kind) {
    case "running":
      return ["在跑", s.workerId === null ? "" : `Worker #${s.workerId}`, s.slot === null ? "" : `名额 ${s.slot}`].filter(Boolean).join("，");
    case "waiting_pm":
      return `等你处理${s.reason ? `，${agendaLabel(s.reason)}` : ""}${atSince(step.since)}`;
    case "waiting_user":
      return `等用户${s.reason ? `，${agendaLabel(s.reason)}` : ""}${atSince(step.since)}`;
    case "queued_slot":
      if ("busy" in s.holder) return `排队等名额 ${s.slot}（第 ${s.position} 位，本机资源正忙）`;
      return `排队等名额 ${s.slot}（第 ${s.position} 位，被图 #${s.holder.graphId} 的 ${s.holder.nodeKey} 占着）`;
  }
}

function graphHeading(graph: AgendaGraphBlock): string {
  const label = `图 #${graph.graphId}「${agendaLabel(graph.title)}」`;
  if (graph.readyToFinish) {
    const state = graph.triggerId === null ? "全部做完，等你验收交付" : `在等触发器 #${graph.triggerId}`;
    return `${label}${graph.stepCount} 个步骤，${state}${atSince(graph.oldestNeedsPmSince)}`;
  }
  const tags: string[] = [];
  for (const [kind, label] of [["waiting_pm", "要你处理"], ["running", "在跑"], ["waiting_user", "等用户"], ["queued_slot", "排队"]] as const) {
    const count = graph.steps.filter((step) => step.state.kind === kind).length;
    if (count > 0) tags.push(`${label} ${count} 个`);
  }
  if (graph.doneCount > 0) tags.push(`完了 ${graph.doneCount} 个`);
  if (graph.pendingCount > 0) tags.push(`没轮到 ${graph.pendingCount} 个`);
  return `${label}${graph.stepCount} 个步骤${tags.length === 0 ? "" : `，${tags.join("，")}`}`;
}

function outsideLine(item: AgendaOutsideItem): AgendaLine {
  if (item.kind === "trigger") {
    const link = item.graphId !== null ? `（图 #${item.graphId}）` : item.workerId !== null ? `（Worker #${item.workerId}）` : "";
    return { ref: `trigger:${item.triggerId}@${item.since}`, needsPm: false, text: `在等触发器 #${item.triggerId}「${agendaLabel(item.name)}」${link}${atSince(item.since)}` };
  }
  if (item.kind === "worker_running") {
    return {
      ref: `worker:${item.workerId}:running@${item.since}`, needsPm: false,
      text: `Worker #${item.workerId}「${agendaLabel(item.title)}」在跑${atSince(item.since)}`,
    };
  }
  const ref = `result:${item.messageId}@${item.since}`;
  const label = `消息 #${item.messageId}${item.taken ? "" : "（未收下）"}`;
  if (item.kind === "trigger_result") return { ref, needsPm: true, text: `${label} 触发器「${agendaLabel(item.title)}」` };
  const outcome = {
    done: "汇报做完了，等你验收", problem: "汇报有问题，等你处理", gave_up: "汇报放弃了，等你处理",
    returned: "已交回，等你查看", unparsed: "没有留下说明，等你处理", turn_failed: "本轮失败，等你处理",
  }[item.outcome];
  const waiting = item.triggerId === undefined ? "" : `，在等触发器 #${item.triggerId}`;
  return {
    ref, needsPm: isOutsideWorkerNeedsPm(item),
    text: `${label} Worker #${item.workerId}「${agendaLabel(item.title)}」${outcome}${waiting}${atSince(item.since)}`,
  };
}

export function agendaLinesOf(agenda: PmAgenda): AgendaLine[] {
  const lines: AgendaLine[] = [];
  for (const graph of agenda.graphs.slice(0, PM_AGENDA_GRAPHS_MAX)) {
    const prefix = `graph:${graph.graphId}`;
    lines.push({
      ref: graph.readyToFinish ? readyAgendaRef(graph.graphId, graph.oldestNeedsPmSince ?? 0) : prefix,
      needsPm: isGraphReadyNeedsPm(graph),
      text: graphHeading(graph),
    });
    for (const step of graph.steps.slice(0, PM_AGENDA_STEP_LINES_MAX)) {
      lines.push({
        ref: `${prefix}:step:${step.key}:${step.state.kind}@${step.since}`,
        needsPm: isStepNeedsPm(step),
        text: `图 #${graph.graphId}「${agendaLabel(graph.title)}」${step.key}：${stepText(step)}`,
      });
    }
    const omitted = Math.max(0, graph.steps.length - PM_AGENDA_STEP_LINES_MAX);
    if (omitted > 0) lines.push({ ref: `${prefix}:more`, needsPm: false, text: `图 #${graph.graphId}另有 ${omitted} 个步骤` });
  }
  for (const item of agenda.outside) lines.push(outsideLine(item));
  if (agenda.userCards > 0) lines.push({ ref: "user-cards", needsPm: false, text: `等用户：${agenda.userCards} 张卡（${HUB_COMMAND} ask list）` });
  const omitted = agenda.omittedGraphs + Math.max(0, agenda.graphs.length - PM_AGENDA_GRAPHS_MAX);
  if (omitted > 0) lines.push({ ref: "more-graphs", needsPm: false, text: `另有 ${omitted} 张图` });
  return lines;
}

export const needsPmAgendaLinesOf = (agenda: PmAgenda): AgendaLine[] =>
  agendaLinesOf(agenda).filter((line) => line.needsPm);

export function agendaCountsOf(agenda: PmAgenda): AgendaCounts {
  const counts: AgendaCounts = { needsPm: 0, running: 0, queued: 0, triggers: 0, userCards: agenda.userCards, oldestNeedsPmSince: null };
  const wait = (since: number | null) => {
    counts.needsPm++;
    if (since !== null) counts.oldestNeedsPmSince = Math.min(counts.oldestNeedsPmSince ?? since, since);
  };
  for (const graph of agenda.graphs) {
    if (isGraphReadyNeedsPm(graph)) wait(graph.oldestNeedsPmSince);
    for (const step of graph.steps) {
      if (isStepNeedsPm(step)) wait(step.since);
      else if (step.state.kind === "running") counts.running++;
      else if (step.state.kind === "queued_slot") counts.queued++;
    }
  }
  for (const item of agenda.outside) {
    if (item.kind === "trigger") counts.triggers++;
    else if (item.kind === "worker_running") counts.running++;
    else if (item.kind === "trigger_result" || isOutsideWorkerNeedsPm(item)) wait(item.since);
  }
  return counts;
}

export const RESULT_FOLLOW_UP = `已收下的结果，办完或已成功转交、挂好卡、设好跟进后再停止提醒。一次性触发器用 ${HUB_COMMAND} ack <消息号>。Worker 续发或收工通常会自动记下，本轮中途收到的汇报若仍待跟进，用同一命令补记。ack 不代表验收。还没安排的先留着。`;

export function formatPmAgenda(agenda: PmAgenda, _now: number, guidance = true): string {
  const graphs = agenda.graphs.slice(0, PM_AGENDA_GRAPHS_MAX);
  const omitted = agenda.omittedGraphs + agenda.graphs.length - graphs.length;
  const lines = [`任务图（${graphs.length + omitted} 张，要你动手的排前面）：`];
  if (graphs.length === 0) lines.push("无活跃的图");
  for (const graph of graphs) {
    lines.push(`- ${graphHeading(graph)}`);
    for (const step of graph.steps.slice(0, PM_AGENDA_STEP_LINES_MAX)) lines.push(`  - ${step.key}：${stepText(step)}`);
    const omittedSteps = Math.max(0, graph.steps.length - PM_AGENDA_STEP_LINES_MAX);
    if (omittedSteps > 0) lines.push(`  另有 ${omittedSteps} 个步骤`);
  }
  if (omitted > 0) lines.push(`另有 ${omitted} 张图`);
  const results = agenda.outside.filter(item => "messageId" in item);
  if (results.length) lines.push("没了结：", ...results.map(item => "- " + outsideLine(item).text));
  if (guidance && results.length) lines.push(RESULT_FOLLOW_UP);
  if (agenda.moreResults) lines.push(agenda.moreResults);
  const other = agenda.outside.filter(item => !("messageId" in item));
  if (other.length || agenda.userCards) lines.push("图外：");
  for (const item of other) lines.push(`- ${outsideLine(item).text}`);
  if (agenda.userCards) lines.push(`- 等用户：${agenda.userCards} 张卡（${HUB_COMMAND} ask list）`);
  return lines.join("\n");
}

export const preambleAgendaSection = (agenda: PmAgenda, now: number): string =>
  `${PM_AGENDA_PREAMBLE_HEADING}\n\n${formatPmAgenda(agenda, now, false)}`;

export function isAgendaQuietHours(now: number): boolean {
  const hour = new Date(now).getHours();
  return PM_AGENDA_QUIET_START_HOUR > PM_AGENDA_QUIET_END_HOUR
    ? hour >= PM_AGENDA_QUIET_START_HOUR || hour < PM_AGENDA_QUIET_END_HOUR
    : hour >= PM_AGENDA_QUIET_START_HOUR && hour < PM_AGENDA_QUIET_END_HOUR;
}

export function agendaRefSince(ref: string): number | null {
  const match = /@(\d+)$/u.exec(ref);
  return match === null ? null : Number(match[1]);
}

function waitedAgeText(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem === 0 ? `${hours} 小时` : `${hours} 小时 ${rem} 分钟`;
}

export function overdueAgendaNoticeText(agenda: PmAgenda, refs: readonly string[], now: number): string {
  const wanted = new Set(refs);
  const waitMinutes = Math.floor(PM_AGENDA_REMIND_AFTER_MS / 60_000);
  const lines = needsPmAgendaLinesOf(agenda)
    .filter((line) => wanted.has(line.ref))
    .map((line) => {
      const since = agendaRefSince(line.ref);
      const age = since === null ? "" : `，已等 ${waitedAgeText(now - since)}`;
      return `- ${line.text}${age}`;
    });
  if (agenda.moreResults) lines.push(agenda.moreResults);
  if (refs.some(ref => ref.startsWith("result:"))) lines.push(RESULT_FOLLOW_UP);
  return [`【这些事等你处理超过 ${waitMinutes} 分钟了】`, ...lines].join("\n");
}

export const appendDeliverySuffix = (text: string, suffix: string): string =>
  suffix === "" ? text : `${text}\n\n${suffix}`;
