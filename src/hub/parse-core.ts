import { SEARCH_SCOPES } from "../shared/hub.ts";
import { checkHubLimitAmount, formatHubLimitViolations } from "../shared/hub-limits.ts";
import { HUB_COMMAND } from "../shared/names.ts";
import { CAPABILITY_KINDS, type CapabilityKind } from "../shared/pm-capabilities.ts";
import { checkEveryMinutes, parseDailyTime, parseEvery, validateScheduleName } from "../shared/schedule.ts";
import { AGENT_VENDORS, isAgentVendor } from "../shared/vendors.ts";
import { checkWorkerRoleName, checkWorkerRoleSummary, normalizeWorkerRoleName, normalizeWorkerRoleSummary } from "../shared/worker-role-name.ts";
import {
  UsageError,
  type Parsed,
  type GroupArgs,
  expandPath,
  allowOnly,
  expectPositionals,
  idOf,
  requireStdin,
  textSourceOf,
} from "./args.ts";

const hub = HUB_COMMAND;

export function parseCoreCommand({ group, action, rest, positionals, values, env, cwd }: GroupArgs): Parsed | undefined {
  if (group === "status") {
    allowOnly(values, [], "status");
    expectPositionals(positionals.slice(1), 0, "status");
    return { command: "status", body: {}, textSource: null };
  }
  if (group === "search") {
    allowOnly(values, ["scope", "limit", "at", "around"], "search");
    const keywords = positionals.slice(1);
    if (values.at !== undefined) {
      if (keywords.length > 0) throw new UsageError("--at 不能和关键词同时用");
      if (values.scope !== undefined) throw new UsageError("--at 不能和 --scope 同时用");
      if (values.limit !== undefined) throw new UsageError("--at 不能和 --limit 同时用");
      const body: Record<string, unknown> = { at: idOf(values.at, "search", "消息") };
      if (values.around !== undefined) {
        if (!/^(?:0|[1-9][0-9]*)$/.test(values.around) || !Number.isSafeInteger(Number(values.around))) {
          throw new UsageError("--around 要写非负整数");
        }
        const around = Number(values.around);
        const violation = checkHubLimitAmount("search.around", around);
        if (violation !== null) throw new UsageError(formatHubLimitViolations([violation]));
        body.around = around;
      }
      return { command: "search", body, textSource: null };
    }
    if (values.around !== undefined) throw new UsageError("--around 要配合 --at <消息号> 一起用");
    if (keywords.length === 0) throw new UsageError(`${hub} search 要至少一个关键词，或用 --at <消息号> 查上下文`);
    const body: Record<string, unknown> = { keywords };
    if (values.scope !== undefined) {
      if (!(SEARCH_SCOPES as readonly string[]).includes(values.scope)) {
        throw new UsageError(`--scope 只能是 ${SEARCH_SCOPES.join("、")}`);
      }
      body.scope = values.scope;
    }
    if (values.limit !== undefined) {
      if (!/^[1-9][0-9]*$/.test(values.limit) || !Number.isSafeInteger(Number(values.limit))) {
        throw new UsageError("--limit 要写正整数");
      }
      const limit = Number(values.limit);
      const violation = checkHubLimitAmount("search.limit", limit);
      if (violation !== null) throw new UsageError(formatHubLimitViolations([violation]));
      body.limit = limit;
    }
    return { command: "search", body, textSource: null };
  }
  if (group === "models") {
    allowOnly(values, ["vendor", "refresh"], "models");
    expectPositionals(positionals.slice(1), 0, "models");
    if (values.vendor !== undefined && !isAgentVendor(values.vendor)) {
      throw new UsageError(`--vendor 只能是 ${AGENT_VENDORS.join("、")}`);
    }
    const body: Record<string, unknown> = {};
    if (values.vendor !== undefined) body.vendor = values.vendor;
    if (values.refresh === true) body.refresh = true;
    return { command: "models", body, textSource: null };
  }
  if (group === "caps") {
    allowOnly(values, ["kind", "vendor", "all"], "caps");
    expectPositionals(positionals.slice(1), 0, "caps");
    if (values.kind !== undefined && !(CAPABILITY_KINDS as readonly string[]).includes(values.kind)) {
      throw new UsageError(`--kind 只能是 ${CAPABILITY_KINDS.join("、")}`);
    }
    if (values.vendor !== undefined && !isAgentVendor(values.vendor)) {
      throw new UsageError(`--vendor 只能是 ${AGENT_VENDORS.join("、")}`);
    }
    const body: Record<string, unknown> = {};
    if (values.kind !== undefined) body.kind = values.kind as CapabilityKind;
    if (values.vendor !== undefined) body.vendor = values.vendor;
    if (values.all === true) body.all = true;
    return { command: "caps", body, textSource: null };
  }
  if (group === "project" && action === "create") {
    allowOnly(values, ["name", "folder", "description"], "project create");
    expectPositionals(rest, 0, "project create");
    if (values.folder === undefined) throw new UsageError(`${hub} project create 要 --folder <主文件夹>`);
    const body: Record<string, unknown> = { folder: expandPath(values.folder, env, cwd) };
    if (values.name !== undefined) body.name = values.name;
    if (values.description !== undefined) body.description = values.description;
    return { command: "project.create", body, textSource: null };
  }
  if (group === "project" && (action === "attach" || action === "detach")) {
    allowOnly(values, [], `project ${action}`);
    expectPositionals(rest, 1, `project ${action}`);
    return { command: `project.${action}`, body: { folder: expandPath(rest[0] as string, env, cwd) }, textSource: null };
  }
  if (group === "project" && action === "setup") {
    allowOnly(values, ["stdin", "clear"], "project setup");
    expectPositionals(rest, 0, "project setup");
    if (values.stdin === true && values.clear === true) throw new UsageError("--stdin 和 --clear 只能用一个");
    if (values.clear === true) return { command: "project.setup", body: { command: null }, textSource: null };
    if (values.stdin !== true) throw new UsageError(`${hub} project setup 要 --stdin（准备命令从标准输入读）或 --clear（清除）`);
    return { command: "project.setup", body: {}, textSource: { kind: "stdin" }, textField: "command" };
  }
  if (group === "memory" && action === "show") {
    allowOnly(values, [], "memory show");
    expectPositionals(rest, 0, "memory show");
    return { command: "memory.show", body: {}, textSource: null };
  }
  if (group === "memory" && action === "set") {
    allowOnly(values, ["reason", "text", "stdin"], "memory set");
    expectPositionals(rest, 0, "memory set");
    const textSource = textSourceOf(values);
    if (textSource === null) throw new UsageError(`${hub} memory set 要新的完整记忆（--stdin 或 --text）`);
    const body: Record<string, unknown> = {};
    if (values.reason !== undefined) body.reason = values.reason;
    return { command: "memory.set", body, textSource, textField: "text" };
  }
  if (group === "role" && action === "list") {
    allowOnly(values, [], "role list");
    expectPositionals(rest, 0, "role list");
    return { command: "role.list", body: {}, textSource: null };
  }
  if (group === "role" && action === "show") {
    allowOnly(values, [], "role show");
    expectPositionals(rest, 1, "role show");
    const nameErr = checkWorkerRoleName(rest[0]!);
    if (nameErr !== null) throw new UsageError(nameErr);
    return { command: "role.show", body: { name: normalizeWorkerRoleName(rest[0]!) }, textSource: null };
  }
  if (group === "role" && action === "set") {
    allowOnly(values, ["summary", "reason", "text", "stdin"], "role set");
    expectPositionals(rest, 1, "role set");
    const nameErr = checkWorkerRoleName(rest[0]!);
    if (nameErr !== null) throw new UsageError(nameErr);
    let summary: string | undefined;
    if (values.summary !== undefined) {
      const summaryErr = checkWorkerRoleSummary(values.summary);
      if (summaryErr !== null) throw new UsageError(summaryErr);
      summary = normalizeWorkerRoleSummary(values.summary);
    }
    const reason = values.reason?.trim() ?? "";
    if (reason === "") throw new UsageError(`${hub} role set 要 --reason <理由>`);
    const textSource = textSourceOf(values);
    if (textSource === null) throw new UsageError(`${hub} role set 要角色记忆正文（--stdin 或 --text）`);
    const body: Record<string, unknown> = { name: normalizeWorkerRoleName(rest[0]!), reason };
    if (summary !== undefined) body.summary = summary;
    return { command: "role.set", body, textSource, textField: "text" };
  }
  if (group === "role" && action === "remove") {
    allowOnly(values, ["reason"], "role remove");
    expectPositionals(rest, 1, "role remove");
    const nameErr = checkWorkerRoleName(rest[0]!);
    if (nameErr !== null) throw new UsageError(nameErr);
    const reason = values.reason?.trim() ?? "";
    if (reason === "") throw new UsageError(`${hub} role remove 要 --reason <理由>`);
    return { command: "role.remove", body: { name: normalizeWorkerRoleName(rest[0]!), reason }, textSource: null };
  }
  return undefined;
}

function parseScheduleFrequencyFlags(
  values: GroupArgs["values"],
  body: Record<string, unknown>,
  what: string,
  required: boolean,
): void {
  const hasDaily = values.daily !== undefined;
  const hasEvery = values.every !== undefined;
  if (hasDaily && hasEvery) {
    throw new UsageError(`${hub} ${what} 的频率要写 --daily HH:MM 或 --every 30m|2h，二选一`);
  }
  if (!hasDaily && !hasEvery) {
    if (required) throw new UsageError(`${hub} ${what} 的频率要写 --daily HH:MM 或 --every 30m|2h，二选一`);
    return;
  }
  if (hasDaily) {
    if (parseDailyTime(values.daily!) === null) throw new UsageError("--daily 要写成 HH:MM（24 小时制，如 09:00）");
    body.daily = values.daily;
    return;
  }
  const minutes = parseEvery(values.every!);
  if (minutes === null) throw new UsageError("--every 要写成 30m（分钟）或 2h（小时）");
  const bad = checkEveryMinutes(minutes);
  if (bad !== null) throw new UsageError(`--every：${bad}`);
  body.everyMinutes = minutes;
}

export function parseScheduleCommand({ group, action, rest, values }: GroupArgs): Parsed | undefined {
  if (group === "schedule" && action === "add") {
    allowOnly(values, ["name", "daily", "every", "stdin"], "schedule add");
    expectPositionals(rest, 0, "schedule add");
    if (values.name === undefined) throw new UsageError(`${hub} schedule add 要 --name <名>`);
    const body: Record<string, unknown> = { name: values.name };
    parseScheduleFrequencyFlags(values, body, "schedule add", true);
    return { command: "schedule.add", body, textSource: requireStdin(values, "schedule add"), textField: "prompt" };
  }
  if (group === "schedule" && action === "edit") {
    allowOnly(values, ["name", "daily", "every", "stdin"], "schedule edit");
    expectPositionals(rest, 1, "schedule edit");
    const scheduleId = idOf(rest[0], "schedule edit", "定时任务");
    const body: Record<string, unknown> = { scheduleId };
    if (values.name !== undefined) {
      const checkedName = validateScheduleName(values.name, { rejectRawControlChars: true });
      if (!checkedName.ok) throw new UsageError(checkedName.error);
      body.name = checkedName.name;
    }
    parseScheduleFrequencyFlags(values, body, "schedule edit", false);
    const hasStdin = values.stdin === true;
    if (values.name === undefined && values.daily === undefined && values.every === undefined && !hasStdin) {
      throw new UsageError(`${hub} schedule edit 至少要给一项要改的字段：--name、--daily、--every 或 --stdin`);
    }
    return hasStdin
      ? { command: "schedule.edit", body, textSource: { kind: "stdin" }, textField: "prompt" }
      : { command: "schedule.edit", body, textSource: null };
  }
  if (group === "schedule" && action === "list") {
    allowOnly(values, [], "schedule list");
    expectPositionals(rest, 0, "schedule list");
    return { command: "schedule.list", body: {}, textSource: null };
  }
  if (group === "schedule" && (action === "show" || action === "pause" || action === "resume" || action === "remove")) {
    allowOnly(values, [], `schedule ${action}`);
    expectPositionals(rest, 1, `schedule ${action}`);
    return { command: `schedule.${action}`, body: { scheduleId: idOf(rest[0], `schedule ${action}`, "定时任务") }, textSource: null };
  }
  return undefined;
}
