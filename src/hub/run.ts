import type { Readable } from "node:stream";
import { ENV_HUB_SESSION_GRANT, ENV_HUB_SOCK, ENV_HUB_TOKEN } from "../shared/hub-env.ts";
import { HUB_EXIT, hubPath } from "../shared/hub-protocol.ts";
import { HUB_CLI_TIMEOUT_MS } from "../shared/limits.ts";
import type { MemoryFinding } from "../shared/memory-audit.ts";
import { HUB_COMMAND, PRODUCT_ID } from "../shared/names.ts";
import { UsageError, helpArgs } from "./options.ts";
import { parseSearchArgs } from "./parse-search.ts";
import { TIMEOUT_REASON, parseHubEndpoint, post } from "./transport.ts";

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
  onSearch?: () => void;
}

// Must match the daemon's token charset: Node throws on other characters in request headers.
const TOKEN_CHARS = /^[A-Za-z0-9_-]+$/;

const INTERNAL_MESSAGE = "出了意外的错，这条命令没有跑完。重试一次；还不行，把现象告诉用户";
const NO_ANSWER_MESSAGE = `请求已经发给 ${PRODUCT_ID}，但没等到回应`;
const MAYBE_EXECUTED_HINT = `请求可能已经执行，请先用 \`${hub} status\` 确认，别直接重试`;

export function line(text: string): string {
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

async function parseInvocation(io: HubIo) {
  if (io.argv[0] !== "search" || helpArgs(io.argv)) {
    const { parseFullCommand } = await import("./full.ts");
    return parseFullCommand(io);
  }
  try {
    const parsed = parseSearchArgs(io.argv, io.env, io.cwd);
    return { parsed, prepare: () => ({ body: parsed.body, routePath: hubPath("search") }) };
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    const { commandUsageFor } = await import("./usage.ts");
    const code = usageError(io, err.message);
    io.stderr.write(commandUsageFor(io.argv));
    return code;
  }
}

export function usageError(io: HubIo, reason: string) {
  io.stderr.write(line(`${hub}：${reason}`));
  return HUB_EXIT.usage;
}

export async function runHub(io: HubIo): Promise<number> {
  const invocation = await parseInvocation(io);
  if (typeof invocation === "number") return invocation;
  const { parsed } = invocation;
  const rawToken = io.env[ENV_HUB_TOKEN];
  const useFallbackGrant = rawToken === undefined || rawToken === "";
  const tokenSource = useFallbackGrant ? ENV_HUB_SESSION_GRANT : ENV_HUB_TOKEN;
  const token = useFallbackGrant ? io.env[ENV_HUB_SESSION_GRANT] : rawToken;
  const socketPath = io.env[ENV_HUB_SOCK];
  if (token === undefined || token === "") return usageError(io, `没有设 ${ENV_HUB_TOKEN}：${hub} 只能在 ${PRODUCT_ID} 启动的会话里用`);
  if (!TOKEN_CHARS.test(token)) return usageError(io, `${tokenSource} 里有不该有的字符，不是 ${PRODUCT_ID} 发的令牌`);
  if (socketPath === undefined || socketPath === "") return usageError(io, `没有设 ${ENV_HUB_SOCK}：${hub} 只能在 ${PRODUCT_ID} 启动的会话里用`);
  const endpointTarget = parseHubEndpoint(socketPath);
  if (endpointTarget === null) {
    return usageError(io, `${ENV_HUB_SOCK} 不是合法的本机守护进程地址（只允许本机 socket / 命名管道或 tcp://127.0.0.1:<端口>）`);
  }

  const request = await invocation.prepare(endpointTarget, token);
  if (typeof request === "number") return request;
  const { body, routePath } = request;
  if (parsed.command === "search") io.onSearch?.();
  const outcome = await post(endpointTarget, routePath, token, JSON.stringify(body), io.timeoutMs ?? HUB_CLI_TIMEOUT_MS);
  if (outcome.kind === "not-sent") return usageError(io, "请求没发出去：令牌或参数里有不能放进请求的字符");
  if (outcome.kind === "unreachable") {
    const { LOCAL_ERRORS } = await import("../shared/errors.ts");
    io.stderr.write(`${LOCAL_ERRORS.network.text}。${LOCAL_ERRORS.network.hint}\n`);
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
        const { formatMemoryFindings } = await import("../shared/memory-audit.ts");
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
