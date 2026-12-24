import { truncateChars } from "./domain.ts";
import {
  PM_AGENDA_DELTA_LINES_MAX,
  PM_AGENDA_DELTAS_PER_SNAPSHOT,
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
    kind: "worker_report"; workerId: WorkerId; title: string; outcome: "done" | "problem" | "gave_up" | "unparsed" | "turn_failed"; since: number;
    /** A trigger linked to this Worker: the report waits on it, not on the PM. */
    triggerId?: TriggerId;
  }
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
  userCards: number;
}

/** One line the PM reads, keyed for diffing. `ref` is stable per item and includes when its current state began. */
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

export type AgendaChange =
  | { op: "add"; line: AgendaLine }
  | { op: "change"; before: AgendaLine; after: AgendaLine }
  | { op: "remove"; line: AgendaLine };

/** What one PM session has already received; advanced only after the driver reports the message written. */
export interface AgendaCursor {
  version: number;
  lines: AgendaLine[];
  deltasSinceSnapshot: number;
  deliveredAt: number;
}

export type AgendaFooter =
  | { kind: "none" }
  | { kind: "snapshot"; version: number; lines: AgendaLine[]; text: string; compactionId?: number }
  | { kind: "delta"; version: number; lines: AgendaLine[]; changes: AgendaChange[]; text: string; compactionId?: number }
  | { kind: "unchanged"; version: number; lines: AgendaLine[]; text: string };

export const PM_AGENDA_PREAMBLE_HEADING = "## 该你做的（账本实时状态；和上面的交接或记录冲突时以这里为准）";

/** Shown wherever a PM with unfinished graphs reads its agenda, so the project hears about the change before those graphs are stopped. */
export const GRAPH_SUNSET_NOTICE =
  "预告：任务图不再新建或修改，已有的图照原计划做完，仍能答题、重派、放行、跳过、取消和结束。之后的版本会停下还没做完的图：已完成的步骤和历史保留，没做完的标明“升级时停止”，不会重跑。能收尾的现在收尾；图里正在分批发布或付款的，先核清实际结果。新工作改派 Worker，相关的放进任务组。";

export const PM_AGENDA_BUSY_LINE = "【用户在你还在干活时发来这条；回复的最后一段直接回答它】";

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
  const outcome = {
    done: "汇报做完了，等你验收", problem: "汇报有问题，等你处理", gave_up: "汇报放弃了，等你处理",
    unparsed: "汇报没按格式，等你处理", turn_failed: "本轮失败，等你处理",
  }[item.outcome];
  const waiting = item.triggerId === undefined ? "" : `，在等触发器 #${item.triggerId}`;
  return {
    ref: `worker:${item.workerId}@${item.since}`, needsPm: isOutsideWorkerNeedsPm(item),
    text: `Worker #${item.workerId}「${agendaLabel(item.title)}」${outcome}${waiting}${atSince(item.since)}`,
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
    else if (isOutsideWorkerNeedsPm(item)) wait(item.since);
  }
  return counts;
}

export function diffAgendaLines(before: readonly AgendaLine[], after: readonly AgendaLine[]): AgendaChange[] {
  const previous = new Map(before.map((line) => [line.ref, line]));
  const changes: AgendaChange[] = [];
  for (const line of after) {
    const old = previous.get(line.ref);
    if (old === undefined) changes.push({ op: "add", line });
    else if (old.text !== line.text || old.needsPm !== line.needsPm) changes.push({ op: "change", before: old, after: line });
    previous.delete(line.ref);
  }
  for (const line of previous.values()) changes.push({ op: "remove", line });
  return changes;
}

function countsText(counts: AgendaCounts, compact: boolean): string {
  const main = `要你处理 ${counts.needsPm}${counts.oldestNeedsPmSince === null ? "" : `（最早 ${timeOf(counts.oldestNeedsPmSince)} 起）`}`;
  return [
    main, `在跑 ${counts.running}`,
    ...(!compact || counts.queued > 0 ? [`排队 ${counts.queued}`] : []),
    ...(!compact || counts.triggers > 0 ? [`等触发 ${counts.triggers}`] : []),
    `等用户 ${counts.userCards} 张卡`,
  ].join("，");
}

function changeLine(change: AgendaChange): string {
  switch (change.op) {
    case "add": return `+ ${change.line.text}`;
    case "change": {
      const titleEnd = change.after.text.indexOf("」");
      const prefix = change.after.text.indexOf("：", titleEnd < 0 ? 0 : titleEnd + 1);
      if (prefix < 0 || !change.before.text.startsWith(change.after.text.slice(0, prefix + 1))) return `~ ${change.after.text}`;
      return `~ ${change.after.text.slice(0, prefix + 1)}${change.before.text.slice(prefix + 1)} → ${change.after.text.slice(prefix + 1)}`;
    }
    case "remove": return `- ${change.line.text} → 已不在清单`;
  }
}

const agendaItemKey = (ref: string) =>
  /^(graph:\d+:step:.+):[^:@]+@\d+$/u.exec(ref)?.[1]
  ?? /^(graph:\d+):ready@\d+$/u.exec(ref)?.[1]
  ?? /^(worker:\d+)(?::running)?@\d+$/u.exec(ref)?.[1]
  ?? ref;

function changesForFooter(changes: readonly AgendaChange[], agenda: PmAgenda): AgendaChange[] {
  const removed = new Map<string, AgendaLine>();
  const added = new Set<string>();
  const done = new Map<string, AgendaLine>();
  for (const graph of agenda.graphs) {
    for (const key of graph.doneKeys ?? []) {
      const ref = `graph:${graph.graphId}:step:${key}`;
      done.set(ref, { ref, needsPm: false, text: `图 #${graph.graphId}「${agendaLabel(graph.title)}」${key}：完了` });
    }
  }
  for (const change of changes) {
    if (change.op === "remove") removed.set(agendaItemKey(change.line.ref), change.line);
    if (change.op === "add") added.add(agendaItemKey(change.line.ref));
  }
  const result: AgendaChange[] = [];
  for (const change of changes) {
    if (change.op === "change") {
      result.push(change);
      continue;
    }
    const key = agendaItemKey(change.line.ref);
    if (change.op === "add") {
      const before = removed.get(key);
      result.push(before === undefined ? change : { op: "change", before, after: change.line });
    } else if (!added.has(key)) {
      const after = done.get(key);
      result.push(after === undefined ? change : { op: "change", before: change.line, after });
    }
  }
  return result;
}

function changeGroup(change: AgendaChange): string {
  const line = change.op === "change" ? change.after : change.line;
  return /^(?:graph|worker):\d+(?=[:@]|$)/u.exec(line.ref)?.[0] ?? line.ref;
}

export function nextAgendaFooter(
  cursor: AgendaCursor | null,
  agenda: PmAgenda,
  { now, compactedSinceCursor }: { now: number; compactedSinceCursor: boolean },
): AgendaFooter {
  const lines = agendaLinesOf(agenda);
  const diff = diffAgendaLines(cursor?.lines ?? [], lines);
  if (lines.length === 0 && diff.length === 0 && !compactedSinceCursor) return { kind: "none" };
  const version = (cursor?.version ?? 0) + 1;
  const time = timeOf(now);
  const counts = agendaCountsOf(agenda);
  if (cursor !== null && !compactedSinceCursor && diff.length === 0) {
    return { kind: "unchanged", version: cursor.version, lines, text: `【清单 v${cursor.version} 没变，${time}】${countsText(counts, true)}` };
  }
  const snapshot = { kind: "snapshot" as const, version, lines, text: `【清单 v${version}，${time}】\n${formatPmAgenda(agenda, now)}` };
  if (cursor === null || compactedSinceCursor || cursor.deltasSinceSnapshot >= PM_AGENDA_DELTAS_PER_SNAPSHOT) return snapshot;
  const changes = changesForFooter(diff, agenda);
  const status = `现在：${countsText(counts, false)}；全文 ${HUB_COMMAND} status`;
  const text = [`【清单 v${version}，${time}，比 v${cursor.version} 变了 ${changes.length} 处】`, ...changes.map(changeLine), status].join("\n");
  if (changes.length > PM_AGENDA_DELTA_LINES_MAX || (text.length > snapshot.text.length && new Set(changes.map(changeGroup)).size > 1)) {
    return snapshot;
  }
  return { kind: "delta", version, lines, changes, text };
}

export function formatPmAgenda(agenda: PmAgenda, _now: number): string {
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
  if (graphs.length > 0) lines.push(GRAPH_SUNSET_NOTICE);
  if (agenda.outside.length > 0 || agenda.userCards > 0) {
    lines.push("图外：");
    for (const item of agenda.outside) lines.push(`- ${outsideLine(item).text}`);
    if (agenda.userCards > 0) lines.push(`- 等用户：${agenda.userCards} 张卡（${HUB_COMMAND} ask list）`);
  }
  return lines.join("\n");
}

export const preambleAgendaSection = (agenda: PmAgenda, now: number): string =>
  `${PM_AGENDA_PREAMBLE_HEADING}\n\n${formatPmAgenda(agenda, now)}`;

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
  return [`【这些事等你处理超过 ${waitMinutes} 分钟了】`, ...lines].join("\n");
}

export const appendDeliverySuffix = (text: string, suffix: string): string =>
  suffix === "" ? text : `${text}\n\n${suffix}`;
