import { randomUUID } from "node:crypto";
import { protectionFields, startProtectionFlags } from "./parse-protection.ts";
import { groupStartFields } from "./parse-group.ts";
import { requestId, startConfirmationError } from "../shared/task-group-input.ts";
import { workerDesignConflict } from "../shared/worker-protection.ts";
import { workerQueueConflict } from "../shared/worker-queue.ts";
import { validateAskOptions } from "../shared/domain.ts";
import { checkWorkerGroup } from "../shared/worker-group.ts";
import { checkHubLimitAmount, formatHubLimitViolations } from "../shared/hub-limits.ts";
import { HUB_COMMAND } from "../shared/names.ts";
import { workerCapabilitiesOf } from "../shared/pm-capabilities.ts";
import { AGENT_VENDORS, isAgentVendor } from "../shared/vendors.ts";
import { checkWorkerRoleName, normalizeWorkerRoleName } from "../shared/worker-role-name.ts";
import {
  UsageError,
  type Parsed,
  type GroupArgs,
  fileArgsOf,
  allowOnly,
  expectPositionals,
  idOf,
  workerIdOf,
  maxTimeMsOf,
  effortOf,
  requireStdin,
} from "./args.ts";

const hub = HUB_COMMAND;

export function parseWorkerCommand({ group, action, rest, values }: GroupArgs): Parsed | undefined {
  if (group === "worker" && action === "start") {
    allowOnly(
      values,
      [...startProtectionFlags, "queue", "title", "group", "new-group", "group-id", "include", "request-id", "confirm-start", "role", "vendor", "model", "effort", "clear-effort", "max-time", "readonly", "design", "caps", "allow", "no-outer-sandbox", "no-worktree", "node", "graph", "stdin"],
      "worker start",
    );
    expectPositionals(rest, 0, "worker start");
    const takeover = values.node !== undefined;
    if (values.title === undefined && !takeover) throw new UsageError(`${hub} worker start 要 --title <标题>`);
    if (values.role !== undefined) {
      const roleErr = checkWorkerRoleName(values.role);
      if (roleErr !== null) throw new UsageError(roleErr);
    }
    if (values.vendor !== undefined && !isAgentVendor(values.vendor)) {
      throw new UsageError(`--vendor 只能是 ${AGENT_VENDORS.join("、")}`);
    }
    if (values["clear-effort"] && values.effort !== undefined) throw new UsageError("--effort 和 --clear-effort 不能同时用");
    const normalizedEffort = values["clear-effort"] ? null : effortOf(values.vendor, values.effort);
    if (values.graph !== undefined && values.node === undefined) {
      throw new UsageError(`${hub} worker start 传 --graph 时要同时传 --node <节点>`);
    }
    const body: Record<string, unknown> = values.title === undefined ? {} : { title: values.title };
    const confirm = values["confirm-start"];
    const error = startConfirmationError(confirm, values["group-id"], values["request-id"]);
    if (error) throw new UsageError(error);
    if (confirm !== undefined) body.confirmStart = confirm;
    const queueRequestId = values.queue === undefined ? undefined : (values["request-id"] ?? randomUUID());
    const protection = protectionFields(values);
    Object.assign(body, groupStartFields(values, protection.requestId ?? queueRequestId), protection);
    if (queueRequestId !== undefined) Object.assign(body, { queue: values.queue, requestId: body.requestId ?? queueRequestId });
    if (values.group !== undefined) {
      const error = checkWorkerGroup(values.group, takeover);
      if (error !== null) throw new UsageError(error);
      body.group = values.group.trim();
    }
    if (values.role !== undefined) body.role = normalizeWorkerRoleName(values.role);
    if (values.vendor !== undefined) body.vendor = values.vendor;
    if (values.model !== undefined) body.model = values.model;
    if (normalizedEffort !== undefined) body.effort = normalizedEffort;
    if (values["max-time"] !== undefined) body.maxTimeMs = maxTimeMsOf(values["max-time"]);
    if (values.readonly === true) body.readonly = true;
    if (values.design === true) body.design = true;
    if (values.caps !== undefined || values.allow !== undefined) {
      const caps = workerCapabilitiesOf(values.caps, values.allow);
      if ("error" in caps) throw new UsageError(caps.error.replace(/\bcaps\b/g, "--caps").replace(/\ballow\b/g, "--allow"));
      body.caps = caps.mode;
      if (caps.mode === "custom") body.allow = caps.allow;
    }
    if (values["no-outer-sandbox"] === true) body.noOuterSandbox = true;
    if (values["no-worktree"] === true) body.noWorktree = true;
    if (values.node !== undefined) {
      if (values.node.trim() === "") throw new UsageError("--node 不能是空的");
      body.node = values.node.trim();
    }
    if (values.graph !== undefined) body.graphId = idOf(values.graph, "worker start", "任务图");
    const conflict = workerQueueConflict(body) ?? workerDesignConflict(body);
    if (conflict !== null) throw new UsageError(conflict);
    if (takeover) {
      return { command: "worker.start", body, textSource: values.stdin === true ? { kind: "stdin" } : null, textField: "task", textOptional: true };
    }
    const textSource = requireStdin(values, "worker start");
    return { command: "worker.start", body, textSource, textField: "task" };
  }
  if (group === "worker" && action === "send") {
    allowOnly(values, ["max-time", "stdin", "request-id", "resume"], "worker send");
    expectPositionals(rest, 1, "worker send");
    const workerId = workerIdOf(rest[0], "worker send");
    if (values["request-id"] !== undefined && !requestId.safeParse(values["request-id"]).success) throw new UsageError("请核对 --request-id");
    const body: Record<string, unknown> = { workerId, requestId: values["request-id"] ?? randomUUID() };
    if (values["max-time"] !== undefined) body.maxTimeMs = maxTimeMsOf(values["max-time"]);
    if (values.resume !== undefined) body.resume = idOf(values.resume, "worker send", "停止");
    return { command: "worker.send", body, textSource: requireStdin(values, "worker send"), textField: "text" };
  }
  if (group === "worker" && action === "max-time") {
    allowOnly(values, [], "worker max-time");
    expectPositionals(rest, 2, "worker max-time");
    const workerId = workerIdOf(rest[0], "worker max-time");
    const maxTimeMs = maxTimeMsOf(rest[1] ?? "");
    return { command: "worker.max-time", body: { workerId, maxTimeMs }, textSource: null };
  }
  if (group === "worker" && action === "end") {
    allowOnly(values, ["keep-worktree", "request-id"], "worker end");
    expectPositionals(rest, 1, "worker end");
    const id = values["request-id"] ?? randomUUID();
    if (!requestId.safeParse(id).success) throw new UsageError("请核对 --request-id");
    const body: Record<string, unknown> = { workerId: workerIdOf(rest[0], "worker end"), requestId: id };
    if (values["keep-worktree"]) body.keepWorktree = true;
    return { command: "worker.end", body, textSource: null };
  }
  if (group === "worker" && action === "list") {
    allowOnly(values, ["vendor", "role"], "worker list");
    expectPositionals(rest, 0, "worker list");
    const { vendor, role } = values;
    if (vendor !== undefined && !isAgentVendor(vendor)) throw new UsageError(`--vendor 只能是 ${AGENT_VENDORS.join("、")}`);
    const body: Record<string, unknown> = {};
    if (vendor !== undefined) body.vendor = vendor;
    if (role !== undefined) {
      const roleErr = checkWorkerRoleName(role);
      if (roleErr !== null) throw new UsageError(roleErr);
      body.role = normalizeWorkerRoleName(role);
    }
    return { command: "worker.list", body, textSource: null };
  }
  if (group === "worker" && action === "show") {
    allowOnly(values, ["workspace", "task", "report"], "worker show");
    if (values.task === true && values.report === true) throw new UsageError("--task 和 --report 只能用一个");
    expectPositionals(rest, values.report === true && rest.length === 2 ? 2 : 1, "worker show");
    const body: Record<string, unknown> = { workerId: workerIdOf(rest[0], "worker show") };
    if (values.workspace) body.workspace = true;
    if (values.task === true) body.task = true;
    if (values.report === true) {
      if (rest[1] !== undefined && (!/^[1-9][0-9]*$/.test(rest[1]) || !Number.isSafeInteger(Number(rest[1])))) {
        throw new UsageError("--report 后面的 N 要写正整数（第几轮汇报，和 search 里的“汇报 #N”一致）");
      }
      body.report = rest[1] === undefined ? "latest" : Number(rest[1]);
    }
    return { command: "worker.show", body, textSource: null };
  }
  if (group === "worker" && action === "log") {
    allowOnly(values, ["last", "stats"], "worker log");
    expectPositionals(rest, 1, "worker log");
    const body: Record<string, unknown> = { workerId: workerIdOf(rest[0], "worker log") };
    if (values.stats === true) {
      if (values.last !== undefined) throw new UsageError("--stats 汇总全部步骤，不能和 --last 一起用");
      body.stats = true;
      return { command: "worker.log", body, textSource: null };
    }
    if (values.last !== undefined) {
      if (!/^[1-9][0-9]*$/.test(values.last)) throw new UsageError("--last 要写正整数");
      const violation = checkHubLimitAmount("worker.logSteps", Number(values.last));
      if (violation !== null) throw new UsageError(formatHubLimitViolations([violation]));
      body.last = Number(values.last);
    }
    return { command: "worker.log", body, textSource: null };
  }
  return undefined;
}

export function parseAskCommand({ group, action, rest, positionals, values, env, cwd }: GroupArgs): Parsed | undefined {
  if (group === "ask" && action === "list") {
    allowOnly(values, [], "ask list");
    expectPositionals(rest, 0, "ask list");
    return { command: "ask.list", body: {}, textSource: null };
  }
  if (group === "ask" && (action === "close" || action === "show")) {
    const what = `ask ${action}`;
    const command = `ask.${action}` as const;
    allowOnly(values, ["message"], what);
    if (values.message !== undefined) {
      expectPositionals(rest, 0, what);
      return { command, body: { messageId: idOf(values.message, what, "消息") }, textSource: null };
    }
    expectPositionals(rest, 1, what);
    return { command, body: { itemId: idOf(rest[0], what, "卡") }, textSource: null };
  }
  if (group === "ask") {
    allowOnly(values, ["node", "graph", "option", "recommended", "replace", "file", "stdin"], "ask");
    expectPositionals(positionals.slice(1), 0, "ask");
    const body: Record<string, unknown> = {};
    const files = fileArgsOf(values.file, env, cwd);
    if (files !== undefined) body.files = files;
    if (values.graph !== undefined && (values.node === undefined || values.node.trim() === "")) {
      throw new UsageError("--graph 要配合 --node <步骤> 一起用");
    }
    if (values.node !== undefined) {
      const node = values.node.trim();
      if (node === "") throw new UsageError("--node 不能为空");
      if (values.replace !== undefined) throw new UsageError("--replace 不能和 --node 一起用");
      body.node = node;
      if (values.graph !== undefined) body.graphId = idOf(values.graph, "ask", "任务图");
    } else if (values.replace !== undefined) {
      body.replaceItemId = idOf(values.replace, "ask", "卡片");
    }
    let options: string[] | undefined;
    if (values.option !== undefined) {
      const checked = validateAskOptions(values.option, body.node === undefined ? "ask.options" : "ask.stepOptions");
      if (!checked.ok) throw new UsageError(checked.error);
      options = checked.options;
      body.options = checked.options;
    }
    if (values.recommended !== undefined) {
      const rec = values.recommended.trim();
      if (rec === "") throw new UsageError("--recommended 不能是空的");
      if (options === undefined) throw new UsageError("--recommended 要配合 --option <选项>... 一起用");
      let matched = options.find((o) => o === rec);
      if (matched === undefined && /^[1-9][0-9]*$/.test(rec)) {
        const oneBased = Number(rec);
        if (oneBased >= 1 && oneBased <= options.length) matched = options[oneBased - 1];
      }
      if (matched === undefined) {
        throw new UsageError(`--recommended 要写某个选项原文或 1 到 ${options.length} 的序号`);
      }
      body.recommended = matched;
    }
    return { command: "ask", body, textSource: requireStdin(values, "ask"), textField: "text" };
  }
  return undefined;
}
