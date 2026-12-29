import type { Readable } from "node:stream";
import { LOCAL_ERRORS } from "../shared/errors.ts";
import { ENV_HUB_SESSION_GRANT, ENV_HUB_SOCK, ENV_HUB_TOKEN, HUB_EXIT, SELF_RELOAD_AGENT_PATH, hubPath } from "../shared/hub.ts";
import { HUB_CLI_STDIN_IDLE_MS, HUB_CLI_TIMEOUT_MS } from "../shared/limits.ts";
import { formatMemoryFindings, type MemoryFinding } from "../shared/memory-audit.ts";
import { ROUTER_DISPATCH_AGENT_PATH } from "../shared/router.ts";
import { HUB_COMMAND, PRODUCT_ID } from "../shared/names.ts";
import { taskGraphSkillBody } from "../shared/task-graph-skill.ts";
import { validateTriggerBody } from "../shared/trigger.ts";
import { UsageError, type Parsed } from "./args.ts";
import { renderHelpIndex, renderScopedHelp, resolveHelpTarget } from "./registry.ts";
import { HUB_USAGE, commandUsageFor } from "./usage.ts";
import { TIMEOUT_REASON, readAllStdin, parseHubEndpoint, post, type HubEndpointTarget } from "./transport.ts";
import { parseCommand } from "./parse.ts";
import { commandNotice } from "./parse-core.ts";
import { missingProtections, workerProtections, type Protection } from "../shared/worker-protection.ts";
import { WORK_CAPABILITIES, type WorkCapabilities } from "../shared/task-groups.ts";

export { HUB_COMMAND_SPECS, HUB_USAGE, commandUsageFor, type HubCommandSpec } from "./usage.ts";
export { parseHubEndpoint, parseLoopbackTcpEndpoint, type HubEndpointTarget } from "./transport.ts";

const hub = HUB_COMMAND;

export interface HubIo {
  argv: string[];
  env: Record<string, string | undefined>;
  cwd: string;
  stdin: () => Readable;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  timeoutMs?: number;
  stdinIdleMs?: number;
}

// Must match the daemon's token charset: Node throws on other characters in request headers.
const TOKEN_CHARS = /^[A-Za-z0-9_-]+$/;

const UNREACHABLE_MESSAGE = `${LOCAL_ERRORS.network.text}。${LOCAL_ERRORS.network.hint}`;
const INTERNAL_MESSAGE = "出了意外的错，这条命令没有跑完。重试一次；还不行，把现象告诉用户";
const NO_ANSWER_MESSAGE = `请求已经发给 ${PRODUCT_ID}，但没等到回应`;
const MAYBE_EXECUTED_HINT = `请求可能已经执行，请先用 \`${hub} status\` 确认，别直接重试`;

function line(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}

function retryHint(io: HubIo, id: unknown) {
  if (id) io.stderr.write(`同一次操作重试请保留原参数和 --request-id ${id}\n`);
}

function memoryStdout(text: string): string {
  if (text === "") return "";
  // set --stdin consumes one line ending; a final CR may belong to the body.
  return text + (text.endsWith("\r") ? "\r\n" : "\n");
}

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

export async function runHub(io: HubIo): Promise<number> {
  const usage = (reason: string, includeHelp = true) => {
    io.stderr.write(line(`${hub}：${reason}`));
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
  const rawToken = io.env[ENV_HUB_TOKEN];
  const useFallbackGrant = rawToken === undefined || rawToken === "";
  const tokenSource = useFallbackGrant ? ENV_HUB_SESSION_GRANT : ENV_HUB_TOKEN;
  const token = useFallbackGrant ? io.env[ENV_HUB_SESSION_GRANT] : rawToken;
  const socketPath = io.env[ENV_HUB_SOCK];
  if (token === undefined || token === "") return usage(`没有设 ${ENV_HUB_TOKEN}：${hub} 只能在 ${PRODUCT_ID} 启动的会话里用`, false);
  if (!TOKEN_CHARS.test(token)) return usage(`${tokenSource} 里有不该有的字符，不是 ${PRODUCT_ID} 发的令牌`, false);
  if (socketPath === undefined || socketPath === "") return usage(`没有设 ${ENV_HUB_SOCK}：${hub} 只能在 ${PRODUCT_ID} 启动的会话里用`, false);
  const endpointTarget = parseHubEndpoint(socketPath);
  if (endpointTarget === null) {
    return usage(`${ENV_HUB_SOCK} 不是合法的本机守护进程地址（只允许本机 socket / 命名管道或 tcp://127.0.0.1:<端口>）`, false);
  }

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
  const outcome = await post(endpointTarget, routePath, token, JSON.stringify(body), io.timeoutMs ?? HUB_CLI_TIMEOUT_MS);
  if (outcome.kind === "not-sent") return usage("请求没发出去：令牌或参数里有不能放进请求的字符", false);
  if (outcome.kind === "unreachable") {
    io.stderr.write(`${UNREACHABLE_MESSAGE}\n`);
    return HUB_EXIT.unreachable;
  }
  if (outcome.kind === "no-answer") {
    retryHint(io, body.requestId);
    io.stderr.write(`${NO_ANSWER_MESSAGE}${outcome.reason === TIMEOUT_REASON ? `（${TIMEOUT_REASON}）` : ""}。${MAYBE_EXECUTED_HINT}\n`);
    return HUB_EXIT.unreachable;
  }

  let response: unknown;
  try {
    response = JSON.parse(outcome.body);
  } catch {
    response = null;
  }
  const r = response as { ok?: unknown; text?: unknown; message?: unknown; data?: unknown } | null;
  if (r !== null && typeof r === "object" && r.ok === true && typeof r.text === "string") {
    if (parsed.command === "memory.show") {
      io.stdout.write(memoryStdout(r.text));
      const findings = (r.data as { findings?: readonly MemoryFinding[] } | undefined)?.findings;
      if (Array.isArray(findings) && findings.length > 0) {
        io.stderr.write(`记忆体检发现 ${findings.length} 项待整理：\n${formatMemoryFindings(findings, "zh")}\n`);
      }
    } else {
      io.stdout.write(line(r.text));
    }
    return HUB_EXIT.ok;
  }
  if (r !== null && typeof r === "object" && r.ok === false && typeof r.message === "string") {
    if ((parsed.command.startsWith("group.") || body.requestId) && /未知命令|多了 (newGroup|groupId|include|requestId)/u.test(r.message)) {
      io.stderr.write("当前服务不支持任务组，请升级后重试。\n");
    }
    io.stderr.write(line(r.message));
    return HUB_EXIT.rejected;
  }
  io.stderr.write(`${PRODUCT_ID} 的回答看不懂（HTTP ${outcome.status}）\n`);
  retryHint(io, body.requestId);
  return HUB_EXIT.rejected;
}

export async function runHubSafely(io: HubIo): Promise<number> {
  try {
    return await runHub(io);
  } catch {
    io.stderr.write(`${hub}：${INTERNAL_MESSAGE}\n`);
    return HUB_EXIT.internal;
  }
}
