import { HUB_EXIT, SELF_RELOAD_AGENT_PATH, hubPath } from "../shared/hub.ts";
import { HUB_CLI_STDIN_IDLE_MS, HUB_CLI_TIMEOUT_MS } from "../shared/limits.ts";
import { ROUTER_DISPATCH_AGENT_PATH } from "../shared/router.ts";
import { HUB_COMMAND } from "../shared/names.ts";
import { taskGraphSkillBody } from "../shared/task-graph-skill.ts";
import { validateTriggerBody } from "../shared/trigger.ts";
import { UsageError, type Parsed } from "./args.ts";
import { renderHelpIndex, renderScopedHelp, resolveHelpTarget } from "./registry.ts";
import { HUB_USAGE, commandUsageFor } from "./usage.ts";
import { post, readAllStdin, type HubEndpointTarget } from "./transport.ts";
import { parseCommand } from "./parse.ts";
import { commandNotice } from "./parse-core.ts";
import { missingProtections, workerProtections, type Protection } from "../shared/worker-protection.ts";
import { WORK_CAPABILITIES, type WorkCapabilities } from "../shared/task-groups.ts";
import { line, usageError, type HubIo } from "./run.ts";

const hub = HUB_COMMAND;

async function probeWorkCapabilities(io: HubIo, target: HubEndpointTarget, token: string): Promise<number | { capabilities?: WorkCapabilities; turnId?: number | null }> {
  const reply = await post(target, hubPath("status"), token, "{}", io.timeoutMs ?? HUB_CLI_TIMEOUT_MS);
  if (reply.kind !== "response") {
    io.stderr.write("无法确认目标设备能力，未发送操作请求。\n");
    return HUB_EXIT.unreachable;
  }
  try {
    const status = JSON.parse(reply.body);
    if (status?.ok === false && typeof status.message === "string") {
      io.stderr.write(line(status.message));
      return HUB_EXIT.rejected;
    }
    if (reply.status === 200 && status?.ok === true && status.data?.role === "pm") return { capabilities: status.data.workCapabilities, turnId: status.data.turnId };
  } catch {
    // Missing or unreadable device capabilities must keep the operation disabled.
  }
  return {};
}

function capabilityRefusal(required: Protection[], capabilities: WorkCapabilities | undefined, needs: { triggerEvents: boolean; triggerDelivery: boolean; queue: boolean; resume: boolean }): string | null {
  if (needs.resume && (capabilities?.version !== 1 || capabilities.manualResume !== true)) return "目标设备不支持按停止编号恢复，请升级后重试。未发送操作请求。\n";
  if (needs.triggerDelivery && (capabilities?.version !== 1 || capabilities.triggerDelivery !== true)) return "目标设备不支持设置触发器送达方式，请升级后重试。未发送操作请求。\n";
  if (needs.triggerEvents && (capabilities?.version !== 1 || capabilities.triggerEvents !== true)) {
    return "目标设备不支持内部事件触发器或已停用此功能，请检查后台设置或升级后重试。未发送操作请求。\n";
  }
  if (needs.queue && (capabilities?.version !== 1 || capabilities.workerQueue !== true)) {
    return "目标设备不支持排队派工，请升级后重试。未发送操作请求。\n";
  }
  const missing = missingProtections(required, capabilities);
  return missing.length
    ? `目标设备不支持所需保护（${missing.join("、")}），请升级后重试。未发送操作请求。\n`
    : missingProtections(required, WORK_CAPABILITIES).length ? "当前客户端不支持所需保护，请升级后重试。未发送操作请求。\n" : null;
}

export function parseFullCommand(io: HubIo) {
  const usage = (reason: string, includeHelp = true) => {
    usageError(io, reason);
    if (includeHelp) io.stderr.write(commandUsageFor(io.argv));
    return HUB_EXIT.usage;
  };

  const notice = commandNotice(io.argv);
  if (notice !== null) return usage(notice, false);

  const helpTarget = resolveHelpTarget(io.argv);
  if (helpTarget !== null) {
    switch (helpTarget.kind) {
      case "index":
        io.stdout.write(renderHelpIndex());
        return HUB_EXIT.ok;
      case "all":
        io.stdout.write(HUB_USAGE);
        return HUB_EXIT.ok;
      case "graph-manual":
        io.stdout.write(taskGraphSkillBody());
        return HUB_EXIT.ok;
      case "entries":
        io.stdout.write(renderScopedHelp(helpTarget.entries));
        return HUB_EXIT.ok;
      case "unknown": {
        const hint = helpTarget.suggestions.length > 0 ? `（你是不是想查 ${helpTarget.suggestions.join("、")}？）` : "";
        io.stderr.write(line(`${hub}：没有找到「${helpTarget.query}」的帮助${hint}。看命令索引运行 ${hub} help，看全部展开运行 ${hub} help --all`));
        return HUB_EXIT.usage;
      }
    }
  }

  let parsed: Parsed;
  try {
    parsed = parseCommand(io.argv, io.env, io.cwd);
  } catch (err) {
    if (err instanceof UsageError) return usage(err.message);
    throw err;
  }

  const required = workerProtections(parsed.command, parsed.body);
  if (typeof required === "string") return usage(required);
  return {
    parsed,
    prepare: (endpoint: HubEndpointTarget, token: string) => prepareCommand(io, parsed, required, usage, endpoint, token),
  };
}

async function prepareCommand(io: HubIo, parsed: Parsed, required: Protection[], usage: (reason: string) => number, endpointTarget: HubEndpointTarget, token: string) {
  const triggerEvents = parsed.command === "trigger.test" ||
    ((parsed.command === "trigger.add" || parsed.command === "trigger.edit") && parsed.body.event !== undefined) ||
    (parsed.command === "worker.start" && parsed.body.confirmStart !== undefined);
  const queue = parsed.body.queue !== undefined;
  const triggerDelivery = parsed.body.immediate !== undefined;
  const resume = parsed.command === "resume" || parsed.body.resume !== undefined;
  const body: Record<string, unknown> = { ...parsed.body };
  const follow = parsed.command === "worker.send" || parsed.command === "worker.end";
  const results = parsed.command === "ack" || (parsed.command === "status" && body.after !== undefined);
  if (follow || results || required.length || queue || triggerDelivery || triggerEvents || resume) {
    const probed = await probeWorkCapabilities(io, endpointTarget, token);
    if (typeof probed === "number") return probed;
    const refusal = capabilityRefusal(required, probed.capabilities, { triggerEvents, triggerDelivery, queue, resume });
    if (refusal !== null) {
      io.stderr.write(refusal);
      return HUB_EXIT.rejected;
    }
    if ((follow || results) && probed.turnId === undefined) {
      io.stderr.write("目标设备不支持结果跟进，请升级后重试。未发送操作请求。\n");
      return HUB_EXIT.rejected;
    }
    if (required.includes("workerSearch")) {
      if (probed.turnId == null) {
        io.stderr.write("--search 需要主人发起的当前项目经理轮次。未发送派工请求。\n");
        return HUB_EXIT.rejected;
      }
      body.turnId = probed.turnId;
    }
    if (follow && probed.turnId != null) body.turnId = probed.turnId;
  }
  if (parsed.textSource !== null && parsed.textField !== undefined) {
    let text: string;
    try {
      text = parsed.textSource.kind === "stdin" ? await readAllStdin(io.stdin(), io.stdinIdleMs ?? HUB_CLI_STDIN_IDLE_MS) : parsed.textSource.value;
    } catch (err) {
      if (err instanceof UsageError) return usage(err.message);
      throw err;
    }
    if (text.trim() === "" && parsed.textOptional !== true) {
      return usage(parsed.textSource.kind === "stdin" ? "标准输入读到的正文是空的" : `--${parsed.textField} 的正文是空的`);
    }
    if (parsed.body.event !== undefined && parsed.textField === "body") {
      const checked = validateTriggerBody(text);
      if (!checked.ok) return usage(checked.error);
    }
    if (text.trim() !== "") body[parsed.textField] = parsed.textPrefix !== undefined ? `${parsed.textPrefix}\n${text}` : text;
  }

  const routePath =
    parsed.command === "router.dispatch"
      ? ROUTER_DISPATCH_AGENT_PATH
      : parsed.command === "self.reload"
        ? SELF_RELOAD_AGENT_PATH
        : hubPath(parsed.command);
  return { body, routePath };
}
