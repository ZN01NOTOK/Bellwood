import { SEARCH_FLAGS, SEARCH_CONTINUE_FLAGS } from "../shared/search-input.ts";
import { SEARCH_SCOPES } from "../shared/hub.ts";
import { checkHubLimitAmount, formatHubLimitViolations } from "../shared/hub-limits.ts";
import { HUB_COMMAND } from "../shared/names.ts";
import { CAPABILITY_KINDS, type CapabilityKind } from "../shared/pm-capabilities.ts";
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
  textSourceOf,
} from "./args.ts";

const hub = HUB_COMMAND;

export function parseCoreCommand({ group, action, rest, positionals, values, env, cwd }: GroupArgs): Parsed | undefined {
  if (group === "status") {
    allowOnly(values, ["after"], "status");
    expectPositionals(positionals.slice(1), 0, "status");
    const body = values.after === undefined ? {} : { after: idOf(values.after, "status", "--after") };
    return { command: "status", body, textSource: null };
  }
  if (group === "ack") {
    allowOnly(values, [], "ack");
    const messageIds = positionals.slice(1).map(raw => idOf(raw, "ack", "消息"));
    if (!messageIds.length) throw new UsageError("ack 需要消息编号");
    return { command: "ack", body: { messageIds }, textSource: null };
  }
  if (group === "resume") {
    allowOnly(values, [], "resume");
    expectPositionals(positionals.slice(1), 1, "resume");
    return { command: "resume", body: { stopId: idOf(positionals[1], "resume", "停止") }, textSource: null };
  }
  if (group === "search") {
    allowOnly(values, [...SEARCH_FLAGS], "search");
    const keywords = positionals.slice(1);
    if (values.cursor !== undefined) {
      allowOnly(values, SEARCH_CONTINUE_FLAGS, "search");
      if (keywords.length || !values.cursor) throw new UsageError("--cursor <续页码> 要单独使用");
      return { command: "search", body: { cursor: values.cursor }, textSource: null };
    }
    if (values.after !== undefined && (keywords.length || values.at !== undefined)) {
      throw new UsageError("--after 只用于 --scope user 或 chat 的无关键词浏览");
    }
    if (values.at !== undefined) {
      if (keywords.length > 0) throw new UsageError("--at 不能和关键词同时用");
      if (values.scope !== undefined) throw new UsageError("--at 不能和 --scope 同时用");
      if (values.limit !== undefined) throw new UsageError("--at 不能和 --limit 同时用");
      const match = /^(a)?(\d+)(?:-(\d+))?$/.exec(values.at);
      const at = idOf(match?.[2], "search", "消息");
      const body: Record<string, unknown> = { at };
      if (match?.[1]) body.answer = true;
      if (match?.[3]) {
        const end = idOf(match[3], "search", "消息");
        if (end < at || body.answer || values.around !== undefined) throw new UsageError("区间用 --at 起始消息号-结束消息号，不能加 --around");
        body.end = end;
      }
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
    if (!keywords.length && values.scope !== "user" && values.scope !== "chat") {
      throw new UsageError(`${hub} search 无关键词浏览仅支持 --scope user 或 chat，也可用 --at <消息号>`);
    }
    const body: Record<string, unknown> = keywords.length ? { keywords } : {};
    if (values.after !== undefined) body.after = idOf(values.after, "search", "--after");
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

const TRIGGER_HELP = `查看、暂停、删除用 ${hub} trigger list|pause|remove，完整用法运行 ${hub} help trigger`;

const COMMAND_NOTICES: ReadonlyMap<string, string> = new Map([
  ["schedule", `${hub} schedule 已并入 ${hub} trigger，原来的定时任务都还在，编号不变。
新建定时：${hub} trigger add --name <名> --on "${hub} clock --daily 09:00" --stdin（每隔一段时间写 --every 2h）。
${TRIGGER_HELP}`],
  ["watch", `${hub} watch 已并入 ${hub} trigger，还在盯的条件已自动转成触发器。
等一次结果：${hub} trigger add --name <名> --once --on "<命令>" --stdin；过一会儿叫醒：--on "${hub} clock --after 30m"。
${TRIGGER_HELP}`],
  ["clock", `${hub} clock 是 ${hub} trigger 的内置时钟，单独运行不起作用。
把它写进 --on：${hub} trigger add --name <名> --on "${hub} clock --daily 09:00" --stdin（也可以写 --every 2h 或 --after 30m）。
${TRIGGER_HELP}`],
]);

/** Postcondition: for a retired command or the built-in clock, run directly or looked up in help, returns what to use instead. */
export function commandNotice(argv: readonly string[]): string | null {
  return COMMAND_NOTICES.get((argv[0] === "help" ? argv[1] : argv[0]) ?? "") ?? null;
}
