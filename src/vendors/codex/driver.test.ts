// OpenAI Codex App-Server 驱动层测试：覆盖握手、流式事件、恢复回退、打断与 Worker 记忆保护审批。
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readJsonLog } from "../../../test/append-log.ts";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import {
  DriverError,
  EMPTY_TOKEN_USAGE,
  buildReadonlyConnectorPolicy,
  buildReadonlyPolicy,
  workerWriteScope,
  RELAUNCH_NOTE,
  type AgentSessionPatch,
  type AgentSessionRow,
  type DriverEvent,
  type LaunchFiles,
  type ReadonlyPolicy,
  type SessionCapabilities,
  type SessionId,
  type SessionStore,
} from "../../shared/index.ts";
import { buildWin32MxcFilesystemPolicy } from "../../daemon/platform/win32/mxc-readonly.ts";
import type { ReadonlySandboxInput } from "../../daemon/driver/write-scope.ts";
import { createCodexDriver, type CodexDriver, type CodexDriverOptions } from "./driver.ts";
import { buildSandboxPolicy, decideFileChangeApproval, extractFileChangePaths } from "./protocol.ts";
import { makePersonaFixture, type PersonaFixture } from "../../daemon/driver/persona-fixture.ts";
import { fakePreambleLedger, PREAMBLE } from "../../daemon/driver/preamble-fixture.ts";

class MemorySessionStore implements SessionStore {
  readonly rows = new Map<SessionId, AgentSessionRow>();
  readonly patches: Array<{ id: SessionId; patch: AgentSessionPatch }> = [];

  add(row: AgentSessionRow): void {
    this.rows.set(row.id, row);
  }
  get(id: SessionId): AgentSessionRow | null {
    return this.rows.get(id) ?? null;
  }
  update(id: SessionId, patch: AgentSessionPatch): AgentSessionRow {
    const row = this.rows.get(id);
    if (!row) throw new Error(`no session ${id}`);
    this.patches.push({ id, patch });
    const next = { ...row, ...patch, updatedAt: Date.now() };
    this.rows.set(id, next);
    return next;
  }
  listWithProcess(): AgentSessionRow[] {
    return [...this.rows.values()].filter((r) => r.pid !== null);
  }
}

export interface FakeCodexTurnScript {
  startGate?: string;
  interruptOnSigint?: boolean;
  /** 收到 turn/start 后如果为 true 则等待 turn/interrupt 才发 turn/completed(interrupted)。 */
  waitForInterrupt?: boolean;
  /** 如果为 true，收到 turn/interrupt 也不回 turn/completed（测超时强杀）。 */
  ignoreInterrupt?: boolean;
  /** 推理增量列表。 */
  reasoningDeltas?: string[];
  /** 工具调用列表。 */
  tools?: Array<{
    id: string;
    type: "commandExecution" | "fileChange" | "webSearch" | "mcpToolCall" | "collabToolCall" | "collabAgentToolCall";
    command?: string;
    cwd?: string;
    /** commandExecution 跑完的输出原文（app-server 的 ThreadItem.aggregatedOutput）。 */
    aggregatedOutput?: string | null;
    changes?: Array<{ path: string; kind?: { type: string; move_path?: string | null } }>;
    /** item/fileChange/patchUpdated：模型还在生成补丁时推的结构化 changes（每项一次通知）。 */
    patchUpdates?: Array<Array<{ path: string; kind?: { type: string }; diff?: string }>>;
    query?: string;
    server?: string;
    tool?: string;
    arguments?: Record<string, unknown>;
  }>;
  /** 工具条目的 item/completed 等反向 RPC 请求都回了再发（真 codex 的审批在条目开始和结束之间）。默认开始后马上结束。 */
  toolsCompleteAfterRequests?: boolean;
  replayToolFromTurnId?: string;
  /** 反向 RPC 请求列表（在完成本轮前发给客户端并等待响应）。 */
  serverRequests?: Array<{
    id: number | string;
    method: string;
    params: Record<string, unknown>;
  }>;
  /** agentMessage 的分段 delta。 */
  messageDeltas?: string[];
  /** 自定义 agentMessage 的 item.id（用于测跨轮相同 item.id 不撞车）。 */
  messageItemId?: string;
  /** item/completed 里的完整文本（不填则用 messageDeltas 拼接）。 */
  completedMessageText?: string;
  /** 若为 true，不发 agentMessage 的 item/completed，测 turn/completed 兜底补发。 */
  skipMessageCompleted?: boolean;
  /** token 用量通知。 */
  tokenUsage?: {
    last: { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens?: number; outputTokens: number };
    total: { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens?: number; outputTokens: number };
  };
  /** holdFile 放行前依次发出的多条 tokenUsage 通知（用于验证轮中实时 observe）。 */
  preHoldTokenUsages?: Array<{
    /** 换成别的线程 / 轮次发（模拟子 agent 线程的用量通知）。 */
    threadId?: string;
    turnId?: string;
    last?: { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens?: number; outputTokens: number };
    total?: { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens?: number; outputTokens: number };
  }>;
  /** 收尾阶段依次发出的多条 tokenUsage 通知。 */
  tokenUsages?: Array<{
    last?: { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens?: number; outputTokens: number };
    total?: { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens?: number; outputTokens: number };
  }>;
  /** 额度通知。 */
  rateLimits?: {
    primary?: { usedPercent: number; windowDurationMins: number; resetsAt: number };
    secondary?: { usedPercent: number; windowDurationMins: number; resetsAt: number };
  };
  /** 结束状态，默认 completed。 */
  status?: "completed" | "interrupted" | "failed";
  /** 失败时的错误消息。 */
  errorMessage?: string;
  /**
   * 一轮中途 steer（docs/mid-turn-messages.md 第 8 节）：先出一个正在跑的命令（commandExecution item/started），等这个文件出现才算跑完
   * （item/completed），跑完后把这期间 steer 进来的各出一个 userMessage item（同一轮取走）。等的时候 turn/interrupt 就以 interrupted 结束，
   * steer 进来没取走的静默丢掉（和真 codex 一样）。
   */
  holdFile?: string;
  /** steer 收下了，但这一轮直到结束都没出它的 userMessage（模拟“收下的同一刻这一轮恰好结束”）。 */
  dropSteers?: boolean;
  /** 这一轮里的 turn/steer 一律回 “no active turn to steer”（模拟刚好结束）。 */
  rejectSteer?: boolean;
  /**
   * 这一轮里的 turn/steer 先不回，等这一轮的 turn/completed 发出去之后才回（模拟回执晚于这一轮结束）：ok 回成功、error 回
   * “no active turn to steer”。这些 steer 都没被取走（没有 userMessage）。
   */
  deferSteerReply?: "ok" | "error";
}

export interface FakeCodexScript {
  /** thread/start 返回的线程 ID，默认 "thread-new-1"。 */
  startThreadId?: string;
  /** thread/resume 是否报错（模拟 not found / no rollout found）。 */
  failResumeWith?: string;
  /**
   * thread/resume 回执后立刻补发的一条 thread/tokenUsage/updated（真机 codex-cli 0.167.1 实测：恢复后会带着恢复前最后一轮的 turnId
   * 原样重放那一轮最后一条 total/last）。
   */
  resumeReplayTokenUsage?: { turnId: string; tokenUsage: Record<string, unknown> };
  /** skills/extraRoots/set 是否报错（模拟没有这个实验接口的老版本 codex）。 */
  failSkillsRootsWith?: string;
  /** Reply to config/read: an error message or the result body. */
  configRead?: { error: string } | { result: unknown };
  /** 每轮剧本（按顺序取，取完用最后一个或默认成功）。 */
  turns?: FakeCodexTurnScript[];
}

export interface FakeCodexLogEntry {
  kind: "argv" | "rpc_in" | "rpc_out" | "signal" | "probe";
  pid: number;
  /** probe：FAKE_CODEX_PROBE 写没写成。 */
  ok?: boolean;
  code?: string;
  argv?: string[];
  cwd?: string;
  msg?: Record<string, unknown>;
  signal?: string;
}

const FAKE_CODEX_SOURCE = `
const fs = require("node:fs");

const logFile = process.env.FAKE_CODEX_LOG;
const scriptFile = process.env.FAKE_CODEX_SCRIPT;
const script = scriptFile && fs.existsSync(scriptFile) ? JSON.parse(fs.readFileSync(scriptFile, "utf8")) : {};

function appendLog(entry) {
  if (!logFile) return;
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
}

appendLog({ kind: "argv", argv: process.argv.slice(2), cwd: process.cwd() });
// FAKE_CODEX_PROBE：启动时试着写这个文件，记下写没写成（测 Worker 的可写范围）
if (process.env.FAKE_CODEX_PROBE) {
  try {
    fs.writeFileSync(process.env.FAKE_CODEX_PROBE, "probe");
    appendLog({ kind: "probe", ok: true });
  } catch (e) {
    appendLog({ kind: "probe", ok: false, code: e.code });
  }
}

function send(obj) {
  appendLog({ kind: "rpc_out", msg: obj });
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

process.on("SIGINT", () => {
  appendLog({ kind: "signal", signal: "SIGINT" });
  if (currentTurn?.turnScript.interruptOnSigint) {
    currentTurn.aborted = true;
    completeTurn(currentTurn.threadId, currentTurn.turnId, "interrupted");
  }
  process.stdout.write("", () => process.exit(0));
});

let turnIndex = 0;
let activeTurn = null;
/** 正在跑的一轮（turn/start 到 turn/completed 之间），turn/steer 只认它。 */
let currentTurn = null;
/** steer 进来还没取走的。 */
let steered = [];
/** deferSteerReply：还没回的 turn/steer（这一轮结束后回）。 */
let deferredSteers = [];
let userMessageSeq = 0;

function echoUserMessage(threadId, turnId, input) {
  const item = { id: "um-" + ++userMessageSeq, type: "userMessage", content: input };
  send({ jsonrpc: "2.0", method: "item/started", params: { threadId, turnId, item } });
  send({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId, item } });
}

/** 当前命令跑完（或这次模型回复写完）：steer 进来的各出一个 userMessage item，同一轮取走。 */
function takeSteers(threadId, turnId, turnScript) {
  if (turnScript.dropSteers) return false;
  const taken = steered.splice(0);
  for (const s of taken) echoUserMessage(threadId, turnId, s.input);
  return taken.length > 0;
}

function completeTurn(threadId, turnId, status, errorMessage) {
  currentTurn = null;
  steered = [];
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { threadId, turn: { id: turnId, status, ...(errorMessage ? { error: { message: errorMessage } } : {}) } },
  });
  for (const d of deferredSteers.splice(0)) {
    if (d.reply === "ok") send({ jsonrpc: "2.0", id: d.id, result: { turnId } });
    else send({ jsonrpc: "2.0", id: d.id, error: { code: -32600, message: "no active turn to steer" } });
  }
}
let currentThreadId = script.startThreadId || "thread-new-1";
const pendingServerRequests = new Map();

function runTurn(turnId, threadId, turnScript, input) {
  const me = (currentTurn = { turnId, threadId, turnScript, holding: false, aborted: false });
  echoUserMessage(threadId, turnId, input || []);
  const stepReasoning = () => {
    const deltas = turnScript.reasoningDeltas || [];
    if (deltas.length > 0) {
      send({
        jsonrpc: "2.0",
        method: "item/started",
        params: { threadId, turnId, item: { id: "reason-1", type: "reasoning" } },
      });
      deltas.forEach((delta, i) => {
        send({
          jsonrpc: "2.0",
          method: "item/reasoning/summaryTextDelta",
          params: { threadId, turnId, itemId: "reason-1", summaryIndex: 0, delta },
        });
      });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: { threadId, turnId, item: { id: "reason-1", type: "reasoning" } },
      });
    }
  };

  const stepTools = () => {
    const tools = turnScript.tools || [];
    for (const tool of tools) {
      send({
        jsonrpc: "2.0",
        method: "item/started",
        params: { threadId, turnId, item: { ...tool, status: "inProgress" } },
      });
      for (const changes of tool.patchUpdates || []) {
        send({
          jsonrpc: "2.0",
          method: "item/fileChange/patchUpdated",
          params: { threadId, turnId, itemId: tool.id, changes },
        });
      }
      if (!turnScript.toolsCompleteAfterRequests) completeTool(tool);
    }
  };
  const completeTool = (tool, completedTurnId = turnId) =>
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId, turnId: completedTurnId, item: { ...tool, status: "completed" } },
    });

  const finishTurn = () => {
    const deltas = turnScript.messageDeltas || [];
    const msgId = turnScript.messageItemId || \`msg-\${turnId}\`;
    if (deltas.length > 0 || turnScript.completedMessageText) {
      send({
        jsonrpc: "2.0",
        method: "item/started",
        params: { threadId, turnId, item: { id: msgId, type: "agentMessage" } },
      });
      for (const delta of deltas) {
        send({
          jsonrpc: "2.0",
          method: "item/agentMessage/delta",
          params: { threadId, turnId, itemId: msgId, delta },
        });
      }
      if (!turnScript.skipMessageCompleted) {
        const finalText =
          typeof turnScript.completedMessageText === "string"
            ? turnScript.completedMessageText
            : deltas.join("");
        send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: { threadId, turnId, item: { id: msgId, type: "agentMessage", text: finalText } },
        });
      }
    }

    if (turnScript.tokenUsage) {
      send({
        jsonrpc: "2.0",
        method: "thread/tokenUsage/updated",
        params: { threadId, turnId, tokenUsage: turnScript.tokenUsage },
      });
    }
    for (const tu of turnScript.tokenUsages || []) {
      send({
        jsonrpc: "2.0",
        method: "thread/tokenUsage/updated",
        params: { threadId, turnId, tokenUsage: tu },
      });
    }

    if (turnScript.rateLimits) {
      send({
        jsonrpc: "2.0",
        method: "account/rateLimits/updated",
        params: { rateLimits: turnScript.rateLimits },
      });
    }

    // 这次模型回复写完时还有 steer 进来的：同一轮读到，再回一句
    if (takeSteers(threadId, turnId, turnScript)) {
      const ackId = "msg-ack-" + turnId;
      send({ jsonrpc: "2.0", method: "item/started", params: { threadId, turnId, item: { id: ackId, type: "agentMessage" } } });
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId, item: { id: ackId, type: "agentMessage", text: "ack" } } });
    }

    if (turnScript.waitForInterrupt) {
      activeTurn = { turnId, threadId, turnScript };
      return;
    }

    activeTurn = null;
    completeTurn(threadId, turnId, turnScript.status || "completed", turnScript.errorMessage);
  };

  const afterHold = () => {
    stepTools();
    if (turnScript.replayToolFromTurnId) {
      for (const tool of turnScript.tools || []) completeTool(tool, turnScript.replayToolFromTurnId);
    }
    const reqs = [...(turnScript.serverRequests || [])];
    const sendNextReq = () => {
      if (me.aborted) return;
      if (reqs.length === 0) {
        if (turnScript.toolsCompleteAfterRequests) for (const tool of turnScript.tools || []) completeTool(tool);
        finishTurn();
        return;
      }
      const req = reqs.shift();
      pendingServerRequests.set(req.id, () => sendNextReq());
      send({
        jsonrpc: "2.0",
        id: req.id,
        method: req.method,
        params: { threadId, turnId, ...req.params },
      });
    };
    sendNextReq();
  };

  stepReasoning();
  for (const tu of turnScript.preHoldTokenUsages || []) {
    const { threadId: otherThreadId, turnId: otherTurnId, ...usage } = tu;
    send({
      jsonrpc: "2.0",
      method: "thread/tokenUsage/updated",
      params: { threadId: otherThreadId || threadId, turnId: otherTurnId || turnId, tokenUsage: usage },
    });
  }
  if (turnScript.holdFile) {
    const hold = { id: "hold-" + turnId, type: "commandExecution", command: "sleep 8", cwd: process.cwd() };
    send({ jsonrpc: "2.0", method: "item/started", params: { threadId, turnId, item: { ...hold, status: "inProgress" } } });
    me.holding = true;
    const timer = setInterval(() => {
      if (me.aborted) return clearInterval(timer);
      if (!fs.existsSync(turnScript.holdFile)) return;
      clearInterval(timer);
      me.holding = false;
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId, item: { ...hold, status: "completed" } } });
      takeSteers(threadId, turnId, turnScript);
      afterHold();
    }, 20);
    return;
  }
  afterHold();
}


async function handleMessage(msg) {
  appendLog({ kind: "rpc_in", msg });

  // Client response to server request
  if (msg.id !== undefined && msg.method === undefined) {
    const next = pendingServerRequests.get(msg.id);
    if (next) {
      pendingServerRequests.delete(msg.id);
      next(msg);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { userAgent: "codex/0.160.0", codexHome: process.cwd() },
    });
    return;
  }

  if (msg.method === "initialized") {
    return;
  }

  if (msg.method === "skills/extraRoots/set") {
    send(script.failSkillsRootsWith
      ? { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: script.failSkillsRootsWith } }
      : { jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "config/read") {
    const reply = script.configRead || { result: { config: { mcp_servers: {} } } };
    send(reply.error
      ? { jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: reply.error } }
      : { jsonrpc: "2.0", id: msg.id, result: reply.result });
    return;
  }

  if (msg.method === "thread/start") {
    currentThreadId = script.startThreadId || "thread-new-1";
    send({
      jsonrpc: "2.0",
      method: "thread/started",
      params: { thread: { id: currentThreadId } },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { thread: { id: currentThreadId, model: msg.params?.model || "gpt-5.4" } },
    });
    return;
  }

  if (msg.method === "thread/resume") {
    if (script.failResumeWith) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32600, message: script.failResumeWith },
      });
      return;
    }
    currentThreadId = msg.params?.threadId || currentThreadId;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { thread: { id: currentThreadId, model: msg.params?.model || "gpt-5.4" } },
    });
    if (script.resumeReplayTokenUsage) {
      send({
        jsonrpc: "2.0",
        method: "thread/tokenUsage/updated",
        params: { threadId: currentThreadId, ...script.resumeReplayTokenUsage },
      });
    }
    return;
  }

  if (msg.method === "turn/start") {
    const idx = turnIndex++;
    const turns = script.turns || [];
    const turnScript = turns[idx] || turns[turns.length - 1] || { messageDeltas: ["ok"] };
    const turnId = \`turn-\${idx + 1}\`;
    const threadId = msg.params?.threadId || currentThreadId;
    while (turnScript.startGate && !fs.existsSync(turnScript.startGate)) await new Promise(resolve => setTimeout(resolve, 10));
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { turn: { id: turnId, status: "inProgress" } },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId, turn: { id: turnId, status: "inProgress" } },
    });
    runTurn(turnId, threadId, turnScript, msg.params?.input);
    return;
  }

  if (msg.method === "turn/steer") {
    const p = msg.params || {};
    if (!currentTurn || currentTurn.turnScript.rejectSteer) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "no active turn to steer" } });
      return;
    }
    if (currentTurn.turnScript.deferSteerReply) {
      deferredSteers.push({ id: msg.id, reply: currentTurn.turnScript.deferSteerReply });
      return;
    }
    if (p.expectedTurnId !== currentTurn.turnId) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "expected active turn id " + p.expectedTurnId + " but found " + currentTurn.turnId } });
      return;
    }
    steered.push({ input: p.input || [] });
    send({ jsonrpc: "2.0", id: msg.id, result: { turnId: currentTurn.turnId } });
    return;
  }

  if (msg.method === "turn/interrupt") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {},
    });
    if (activeTurn && !activeTurn.turnScript.ignoreInterrupt) {
      const { turnId, threadId } = activeTurn;
      activeTurn = null;
      completeTurn(threadId, turnId, "interrupted");
    } else if (currentTurn && currentTurn.holding && !currentTurn.turnScript.ignoreInterrupt) {
      // 命令跑着时打断：这一轮以 interrupted 结束，steer 进来没取走的静默丢了
      currentTurn.aborted = true;
      completeTurn(currentTurn.threadId, currentTurn.turnId, "interrupted");
    }
    return;
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) handleMessage(JSON.parse(line));
  }
});
process.stdin.on("end", () => {
  process.exit(0);
});
`;

interface CodexTestHarness {
  dir: string;
  stateDir: string;
  store: MemorySessionStore;
  driver: CodexDriver;
  events: Array<{ sessionId: SessionId; event: DriverEvent }>;
  waitFor<T extends DriverEvent["type"]>(
    type: T,
    pred?: (e: Extract<DriverEvent, { type: T }>) => boolean,
    count?: number,
  ): Promise<Extract<DriverEvent, { type: T }>>;
  of<T extends DriverEvent["type"]>(type: T): Array<Extract<DriverEvent, { type: T }>>;
  log(): FakeCodexLogEntry[];
  rpcIn(): Array<Record<string, unknown>>;
  addSession(patch?: Partial<AgentSessionRow>): AgentSessionRow;
  setReadonly(sessionId: SessionId, readonly: boolean | ReadonlyPolicy): void;
  cleanup(): Promise<void>;
}

/** 本用例建过的所有 harness（一个用例里可以建好几个，afterEach 要全清：只清最后一个的话前面的假进程会留在机器上）。 */
const harnesses: CodexTestHarness[] = [];
let nextSessionId = 1;

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

function makeCodexHarness(
  options: {
    script?: FakeCodexScript;
    driver?: Partial<CodexDriverOptions>;
    personaRevision?: () => number;
    capabilityFingerprint?: () => Promise<string>;
    sandboxMode?: () => LaunchFiles["outerSandbox"];
    /** 数据目录放在临时目录下的这个子目录里（默认就是临时目录本身）：真包 OS 沙箱时，假 codex 的日志、剧本得在数据目录外。 */
    dataDirName?: string;
    /** 假 codex 启动时试着往数据目录里写这个文件（FAKE_CODEX_PROBE），结果记进日志。 */
    probeInDataDir?: string;
    /** 项目经理会话带产品技能目录（LaunchFiles.skillsDir = 启动目录/skills）。 */
    skills?: boolean;
    capabilities?: SessionCapabilities;
  } = {},
): CodexTestHarness {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-codex-driver-")));
  const dataDir = options.dataDirName ? join(dir, options.dataDirName) : dir;
  const stateDir = join(dataDir, "state");
  mkdirSync(stateDir, { recursive: true });

  const logFile = join(dir, "fake-codex.log");
  const scriptFile = join(dir, "script.json");
  writeFileSync(scriptFile, JSON.stringify(options.script ?? {}));

  const fakeCodexBin = writeExecutableNodeScript(join(dir, "fake-codex"), FAKE_CODEX_SOURCE);

  const store = new MemorySessionStore();
  const readonlyMap = new Map<SessionId, boolean | ReadonlyPolicy>();

  const driver = createCodexDriver({
    executablePath: fakeCodexBin,
    store,
    prepareLaunch: async (session) => {
      const launchDir = join(stateDir, "launch", String(session.id));
      mkdirSync(launchDir, { recursive: true });
      const promptFile = join(launchDir, "prompt.md");
      writeFileSync(promptFile, `你是 ${session.role}。`);
      const readonly = readonlyMap.get(session.id) ?? false;
      // codex 不要设置文件（daemon.ts 没写 launchFiles，launch.ts 不生成）
      const files: LaunchFiles = {
        promptFile,
        env: {
          HUB_TOKEN: `tok-${session.id}`,
          HUB_SOCK: join(dir, "run", "hub.sock"),
          PATH: `/custom/bin:${process.env.PATH ?? ""}`,
        },
        fingerprint: `fp-${session.role}-${readonly ? "ro" : "rw"}`,
      };
      if (options.sandboxMode) files.outerSandbox = options.sandboxMode();
      if (options.personaRevision) files.personaRevision = options.personaRevision();
      if (options.capabilityFingerprint) {
        files.capabilityCheck = {
          fingerprint: await options.capabilityFingerprint(),
          currentFingerprint: options.capabilityFingerprint,
        };
      }
      if (options.skills && session.role === "pm") files.skillsDir = join(launchDir, "skills");
      if (options.capabilities) files.capabilities = options.capabilities;
      // 数据目录默认是临时目录本身：state/、别的会话的 workspace/<编号> 都在里面（和 launch.ts 一样用 workerWriteScope）
      const writeScope = workerWriteScope({ role: session.role, dataDir, cwd: session.cwd });
      if (writeScope !== null) files.writeScope = writeScope;
      if (!readonly) return files;
      const tmpDir = join(dir, "session-tmp", String(session.id));
      mkdirSync(tmpDir, { recursive: true });
      const connectors = options.capabilities && buildReadonlyConnectorPolicy({ workerMode: "none", capabilities: options.capabilities });
      const policy =
        typeof readonly === "object"
          ? readonly
          : buildReadonlyPolicy({ homeDir: "/Users/u", stateDir, ...(connectors && { connectors }) });
      return { ...files, readonly: policy, tmpDir };
    },
    env: {
      FAKE_CODEX_LOG: logFile,
      FAKE_CODEX_SCRIPT: scriptFile,
      ...(options.probeInDataDir ? { FAKE_CODEX_PROBE: join(dataDir, options.probeInDataDir) } : {}),
    },
    // 默认在协议单测里模拟 macOS 且不包外层进程沙箱（测 codex 自己的沙箱参数与审批逻辑），免得受宿主/嵌套沙箱影响；真包沙箱的用例显式覆写
    platform: "darwin",
    writeScopeSpawn: (base) => ({ ...base, osSandboxed: false }),
    ...options.driver,
  });

  const events: CodexTestHarness["events"] = [];
  const waiters: Array<() => void> = [];
  driver.onEvent((sessionId, event) => {
    events.push({ sessionId, event });
    for (const w of waiters.splice(0)) w();
  });

  const of = <T extends DriverEvent["type"]>(type: T) =>
    events.map((e) => e.event).filter((e): e is Extract<DriverEvent, { type: T }> => e.type === type);

  const waitFor: CodexTestHarness["waitFor"] = (type, pred = () => true, count = 1) =>
    new Promise((resolve) => {
      const check = () => {
        const hits = of(type).filter(pred);
        if (hits.length >= count) resolve(hits[count - 1]!);
        else waiters.push(check);
      };
      check();
    });

  const log = () => readJsonLog<FakeCodexLogEntry>(logFile);

  const addSession = (patch: Partial<AgentSessionRow> = {}): AgentSessionRow => {
    const id = nextSessionId++;
    const cwd = join(dataDir, "workspace", String(id));
    mkdirSync(cwd, { recursive: true });
    const row: AgentSessionRow = {
      id,
      role: "pm",
      conversationId: id,
      pmId: 1,
      workerId: null,
      vendor: "codex",
      vendorSessionId: `initial-uuid-${id}`,
      cwd,
      addDirs: [],
      generation: 1,
      model: "gpt-5.4",
      effort: "high",
      pid: null,
      status: "idle",
      hasCompletedTurn: false,
      lastEventAt: null,
      rateLimit: null,
      usage: { ...EMPTY_TOKEN_USAGE },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...patch,
    };
    store.add(row);
    return row;
  };

  const harness: CodexTestHarness = {
    dir,
    stateDir,
    store,
    driver,
    events,
    waitFor,
    of,
    log,
    rpcIn: () => log().flatMap((e) => (e.kind === "rpc_in" && e.msg ? [e.msg] : [])),
    addSession,
    setReadonly: (sessionId, ro) => readonlyMap.set(sessionId, ro),
    cleanup: async () => {
      await driver.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  harnesses.push(harness);
  return harness;
}

it("uses the original turn for a replayed result after the item ID was reused", async () => {
  const tool = { id: "reused", type: "commandExecution" as const, command: "pwd" };
  const t = makeCodexHarness({ script: { turns: [
    { tools: [tool] },
    { tools: [tool], toolsCompleteAfterRequests: true, replayToolFromTurnId: "turn-1" },
  ] } });
  const s = t.addSession();
  await t.driver.send(s.id, user(1, "First"));
  await t.waitFor("turn.ended");
  await t.driver.send(s.id, user(2, "Second"));
  await t.waitFor("turn.ended", undefined, 2);

  const ids = t.of("agent.tool").map((tool) => tool.toolUseId);
  expect(new Set(ids).size).toBe(2);
  expect(t.of("agent.tool_result").map((result) => result.toolUseIds)).toEqual([[ids[0]], [ids[0]], [ids[1]]]);
});

const user = (id: number, text: string, extra: Partial<{ prefixes: string[]; resend: boolean; recovery: boolean }> = {}) => ({
  messageIds: [id],
  source: "user" as const,
  text,
  ...extra,
});

const expectedContextConfig = {
  model_context_window: 500_000,
  model_auto_compact_token_limit_scope: "body_after_prefix",
  model_auto_compact_token_limit: 500_000,
};

describe("CodexDriver 首次启动握手与完整一轮事件流", () => {
  it("完成 initialize → initialized → thread/start 握手、更新 vendorSessionId、发送 turn/start 并处理完整事件流", async () => {
    const t = makeCodexHarness({
      script: {
        startThreadId: "thr_codex_001",
        turns: [
          {
            reasoningDeltas: ["先分析", "再实现"],
            tools: [
              { id: "call-cmd-1", type: "commandExecution", command: "pnpm typecheck", cwd: "/tmp/work", aggregatedOutput: "tsc 通过\n" },
              { id: "call-file-1", type: "fileChange", changes: [{ path: "src/index.ts" }] },
              { id: "call-web-1", type: "webSearch", query: "codex jsonrpc" },
            ],
            messageDeltas: ["你好，", "我是 ", "Codex！"],
            tokenUsage: {
              last: { inputTokens: 120, cachedInputTokens: 30, outputTokens: 45 },
              total: { inputTokens: 120, cachedInputTokens: 30, outputTokens: 45 },
            },
            rateLimits: {
              primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1793619600 },
              secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1793646000 },
            },
          },
        ],
      },
    });

    const s = t.addSession({ addDirs: ["/tmp/extra-dir"], model: "gpt-5.4", effort: "high" });
    await expect(t.driver.send(s.id, user(10, "请帮我检查代码"))).resolves.toEqual({ kind: "written" });

    const ended = await t.waitFor("turn.ended");
    expect(ended).toMatchObject({
      ok: true,
      interrupted: false,
      messageIds: [10],
    });

    // 1. 检查启动命令参数
    const argvEntry = t.log().find((e) => e.kind === "argv");
    expect(argvEntry?.argv).toEqual(["-c", "tools.update_plan.enabled=true", "app-server", "--listen", "stdio://"]);

    // 2. 检查握手与请求顺序
    const rpcs = t.rpcIn();
    expect(rpcs.map((r) => r.method)).toEqual(["initialize", "initialized", "thread/start", "turn/start"]);

    expect(rpcs[0]).toMatchObject({
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        clientInfo: { name: "agent-hub", title: "Agent Hub", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      },
    });

    expect(rpcs[2]).toMatchObject({
      jsonrpc: "2.0",
      method: "thread/start",
      params: {
        cwd: s.cwd,
        model: "gpt-5.4",
        developerInstructions: "你是 pm。",
        sandbox: "danger-full-access",
        approvalPolicy: "on-request",
        config: {
          ...expectedContextConfig,
          "shell_environment_policy.inherit": "all",
          "shell_environment_policy.set": expect.objectContaining({
            HUB_TOKEN: `tok-${s.id}`,
          }),
        },
      },
    });

    expect(rpcs[3]).toMatchObject({
      jsonrpc: "2.0",
      method: "turn/start",
      params: {
        threadId: "thr_codex_001",
        input: [{ type: "text", text: "请帮我检查代码" }],
        cwd: s.cwd,
        model: "gpt-5.4",
        effort: "high",
        summary: "detailed",
        sandboxPolicy: {
          type: "dangerFullAccess",
        },
      },
    });

    // 3. 检查 vendorSessionId 更新与事件
    const updatedRow = t.store.get(s.id)!;
    expect(updatedRow.vendorSessionId).toBe("thr_codex_001");
    expect(updatedRow.hasCompletedTurn).toBe(true);

    expect(t.of("session.started")[0]).toMatchObject({
      resumed: false,
      model: "gpt-5.4",
    });
    expect(t.of("message.delivered")[0]!.messageIds).toEqual([10]);
    expect(t.of("message.processing")[0]!.messageIds).toEqual([10]);

    // 4. reasoning -> agent.thinking（带跨轮唯一且本轮稳定的 uuid）
    const thinkings = t.of("agent.thinking");
    expect(thinkings.length).toBeGreaterThanOrEqual(1);
    expect(thinkings[0]!.uuid).toMatch(/^[0-9a-f-]{36}:turn-1:1:reason-1$/);

    // 5. tools -> agent.tool & agent.tool_result
    const tools = t.of("agent.tool");
    expect(tools).toHaveLength(3);
    expect(tools[0]).toMatchObject({
      uuid: expect.stringMatching(/"call-cmd-1"\]$/u),
      toolUseId: expect.stringMatching(/"call-cmd-1"\]$/u),
      name: "commandExecution",
      input: { command: "pnpm typecheck", cwd: "/tmp/work" },
    });
    expect(tools[1]).toMatchObject({
      uuid: expect.stringMatching(/"call-file-1"\]$/u),
      toolUseId: expect.stringMatching(/"call-file-1"\]$/u),
      name: "fileChange",
      input: expect.objectContaining({ file_path: "src/index.ts" }),
    });
    expect(tools[2]).toMatchObject({
      uuid: expect.stringMatching(/"call-web-1"\]$/u),
      toolUseId: expect.stringMatching(/"call-web-1"\]$/u),
      name: "webSearch",
      input: { query: "codex jsonrpc" },
    });

    const toolResults = t.of("agent.tool_result");
    expect(toolResults.map((r) => r.toolUseIds)).toEqual(tools.map((tool) => [tool.toolUseId]));
    // 返回原文：commandExecution 的 aggregatedOutput（spec 的 outputField）；没有的不带
    expect(toolResults.map((r) => r.outputs)).toEqual([{ [tools[0]!.toolUseId]: "tsc 通过\n" }, undefined, undefined]);

    // 6. agentMessage delta 实时发出 agent.text_delta，并在 item/completed 发出完整的一条 agent.text
    expect(t.of("agent.text_delta").map((e) => ({ delta: e.delta, reset: e.reset }))).toEqual([
      { delta: "你好，", reset: true },
      { delta: "我是 ", reset: undefined },
      { delta: "Codex！", reset: undefined },
    ]);
    const texts = t.of("agent.text");
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatchObject({
      uuid: expect.stringMatching(/^[0-9a-f-]{36}:turn-1:1:msg-turn-1$/),
      text: "你好，我是 Codex！",
    });

    // 7. tokenUsage 与 rateLimits
    expect(updatedRow.usage).toEqual({
      input: 90,
      cacheRead: 30,
      cacheWrite: 0,
      output: 45,
      context: 120,
    });
    expect(updatedRow.rateLimit).toEqual({
      status: "allowed",
      resetsAt: 1793619600,
      windows: {
        five_hour: { utilization: 0.35, resetsAt: 1793619600, status: "allowed" },
        seven_day: { utilization: 0.6, resetsAt: 1793646000, status: "allowed" },
      },
    });
    expect(t.of("rate_limit")[0]!.info).toEqual(updatedRow.rateLimit);
  });

  it("一轮中途因额度耗尽失败（turn/completed 带 usage limit 错误）：把上一次 99% 的窗口更新为 100% rejected 并再发一条 rate_limit", async () => {
    const t = makeCodexHarness({
      script: {
        turns: [
          {
            rateLimits: {
              primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 1794219196 },
              secondary: { usedPercent: 16, windowDurationMins: 10080, resetsAt: 1794805996 },
            },
            status: "failed",
            errorMessage:
              "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 6:13 PM.",
          },
        ],
      },
    });
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "审查 PR"));
    await t.waitFor("turn.ended");

    const updatedRow = t.store.get(s.id)!;
    expect(updatedRow.rateLimit).toEqual({
      status: "rejected",
      resetsAt: 1794219196,
      windows: {
        five_hour: { utilization: 1, resetsAt: 1794219196, status: "rejected" },
        seven_day: { utilization: 0.16, resetsAt: 1794805996, status: "allowed" },
      },
    });
    expect(t.of("rate_limit").at(-1)!.info).toEqual(updatedRow.rateLimit);
  });
});

describe("CodexDriver 项目经理会话的产品技能（skills/extraRoots/set）", () => {
  it("有 skillsDir：initialized 之后先发 skills/extraRoots/set（只这一个目录），回了再 thread/start", async () => {
    const t = makeCodexHarness({ skills: true });
    const s = t.addSession();
    await expect(t.driver.send(s.id, user(10, "你好"))).resolves.toEqual({ kind: "written" });
    await t.waitFor("turn.ended");
    const rpcs = t.rpcIn();
    expect(rpcs.map((r) => r.method)).toEqual(["initialize", "initialized", "skills/extraRoots/set", "thread/start", "turn/start"]);
    expect(rpcs[2]).toMatchObject({ params: { extraRoots: [join(t.stateDir, "launch", String(s.id), "skills")] } });
  });

  it("老版本 codex 没有这个接口（报错）：照常建线程、开工，只记一行日志（提示词里有路径，照样能读）", async () => {
    const lines: string[] = [];
    const t = makeCodexHarness({ skills: true, script: { failSkillsRootsWith: "unknown method" }, driver: { log: (l) => lines.push(l) } });
    const s = t.addSession();
    await expect(t.driver.send(s.id, user(10, "你好"))).resolves.toEqual({ kind: "written" });
    await t.waitFor("turn.ended");
    expect(t.rpcIn().map((r) => r.method)).toEqual(["initialize", "initialized", "skills/extraRoots/set", "thread/start", "turn/start"]);
    expect(lines.some((l) => l.includes("skills/extraRoots/set 失败"))).toBe(true);
  });

  it("Worker（没有 skillsDir）：不发 skills/extraRoots/set", async () => {
    const t = makeCodexHarness({ skills: true });
    const s = t.addSession({ role: "worker", pmId: null, workerId: 3 });
    await expect(t.driver.send(s.id, user(10, "你好"))).resolves.toEqual({ kind: "written" });
    await t.waitFor("turn.ended");
    expect(t.rpcIn().map((r) => r.method)).not.toContain("skills/extraRoots/set");
  });
});

describe("CodexDriver read-only Worker with a disabled plugin MCP server", () => {
  const capabilities: SessionCapabilities = {
    deny: { skills: [], mcp: ["codex_app"], connectors: [], plugins: ["fixture@local"], pluginOf: { skills: {}, mcp: { codex_app: "fixture@local" } } },
    allow: { skills: [], mcp: [] },
  };
  const readonlyWorker = (script: FakeCodexScript = {}) => {
    const t = makeCodexHarness({ capabilities, script });
    const s = t.addSession({ role: "worker", pmId: null, workerId: 3 });
    t.setReadonly(s.id, true);
    return { t, s };
  };

  it("reads the config at the thread cwd before thread/start and keeps the plugin-only disable out of the top-level table", async () => {
    const { t, s } = readonlyWorker();
    await expect(t.driver.send(s.id, user(10, "你好"))).resolves.toEqual({ kind: "written" });
    await t.waitFor("turn.ended");
    const rpcs = t.rpcIn();
    expect(rpcs.map((r) => r.method)).toEqual(["initialize", "initialized", "config/read", "thread/start", "turn/start"]);
    expect(rpcs[2]).toMatchObject({ params: { cwd: s.cwd } });
    const config = (rpcs[3]!.params as { config: Record<string, unknown> }).config;
    expect(config).toMatchObject({ ...expectedContextConfig, default_permissions: "hub_readonly" });
    expect(Object.keys(config).filter((key) => key.includes("codex_app"))).toEqual([]);
  });

  it("keeps the top-level disable when config/read reports a standalone server with the same name", async () => {
    const { t, s } = readonlyWorker({ configRead: { result: { config: { mcp_servers: { codex_app: { command: "x" } } } } } });
    await t.driver.send(s.id, user(10, "你好"));
    await t.waitFor("turn.ended");
    const start = t.rpcIn().find((r) => r.method === "thread/start");
    expect(start!.params).toMatchObject({ config: { ...expectedContextConfig, "mcp_servers.codex_app.enabled": false } });
  });

  it.each([
    { label: "an error", configRead: { error: "config unreadable" }, message: "config unreadable" },
    { label: "no server table", configRead: { result: { config: { mcp_servers: [] } } }, message: "config/read returned no MCP server table" },
  ])("fails startup without opening a thread when config/read returns $label", async ({ configRead, message }) => {
    const { t, s } = readonlyWorker({ configRead });
    await expect(t.driver.start(s.id)).rejects.toThrow(message);
    expect(t.rpcIn().map((r) => r.method)).not.toContain("thread/start");
  });

  it("does not read the config for a writable Worker with the same capabilities", async () => {
    const t = makeCodexHarness({ capabilities });
    const s = t.addSession({ role: "worker", pmId: null, workerId: 3 });
    await t.driver.send(s.id, user(10, "你好"));
    await t.waitFor("turn.ended");
    const rpcs = t.rpcIn();
    expect(rpcs.map((r) => r.method)).not.toContain("config/read");
    expect(rpcs.find((r) => r.method === "thread/start")?.params).toMatchObject({ config: expectedContextConfig });
  });
});

describe("CodexDriver 会话恢复与失败回退", () => {
  it("已跑完过一轮的会话走 thread/resume", async () => {
    const t = makeCodexHarness({
      script: {
        turns: [{ messageDeltas: ["继续工作"] }],
      },
    });
    const s = t.addSession({
      hasCompletedTurn: true,
      vendorSessionId: "thr_existing_99",
    });

    await t.driver.send(s.id, user(1, "接着做"));
    await t.waitFor("turn.ended");

    const rpcs = t.rpcIn();
    expect(rpcs.map((r) => r.method)).toEqual(["initialize", "initialized", "thread/resume", "turn/start"]);
    expect(rpcs[2]).toMatchObject({
      method: "thread/resume",
      params: expect.objectContaining({
        threadId: "thr_existing_99",
        cwd: s.cwd,
        config: expect.objectContaining(expectedContextConfig),
      }),
    });
    expect(t.of("session.started")[0]).toMatchObject({ resumed: true });
    expect(t.store.get(s.id)!.vendorSessionId).toBe("thr_existing_99");
  });

  it("会话没选模型：thread/start 显式带上名单里的默认模型（不让 codex 用 config.toml 里钉死的）；选了的以选的为准", async () => {
    const t = makeCodexHarness({
      script: { turns: [{ messageDeltas: ["ok"] }] },
      driver: { defaultModel: async () => "gpt-6-luna" },
    });
    const s = t.addSession({ model: null });
    await t.driver.send(s.id, user(1, "你好"));
    await t.waitFor("turn.ended");
    expect(t.rpcIn().find((r) => r.method === "thread/start")).toMatchObject({ params: { model: "gpt-6-luna" } });
    // 不改库里的 model：界面仍显示“默认”，也不会因为它被判成“启动参数变了”而反复重启
    expect(t.store.get(s.id)!.model).toBeNull();

    const t2 = makeCodexHarness({
      script: { turns: [{ messageDeltas: ["ok"] }] },
      driver: { defaultModel: async () => "gpt-6-luna" },
    });
    const s2 = t2.addSession({ model: "gpt-5.6-terra" });
    await t2.driver.send(s2.id, user(1, "你好"));
    await t2.waitFor("turn.ended");
    expect(t2.rpcIn().find((r) => r.method === "thread/start")).toMatchObject({ params: { model: "gpt-5.6-terra" } });
  });

  it("名单里没有默认模型（问不到）：thread/start 不带 model，交给 codex 自己", async () => {
    const t = makeCodexHarness({
      script: { turns: [{ messageDeltas: ["ok"] }] },
      driver: { defaultModel: async () => null },
    });
    const s = t.addSession({ model: null });
    await t.driver.send(s.id, user(1, "你好"));
    await t.waitFor("turn.ended");
    expect(t.rpcIn().find((r) => r.method === "thread/start")?.params).not.toHaveProperty("model");
  });

  it("thread/resume 报错找不到线程时自动回退 thread/start 并更新 vendorSessionId", async () => {
    const t = makeCodexHarness({
      script: {
        failResumeWith: "thread not found: no rollout found for thr_missing",
        startThreadId: "thr_fallback_new",
        turns: [{ messageDeltas: ["新线程已启动"] }],
      },
    });
    const s = t.addSession({
      hasCompletedTurn: true,
      vendorSessionId: "thr_missing",
    });

    await t.driver.send(s.id, user(1, "你好"));
    const ended = await t.waitFor("turn.ended");
    expect(ended.ok).toBe(true);

    const rpcs = t.rpcIn();
    expect(rpcs.map((r) => r.method)).toEqual([
      "initialize",
      "initialized",
      "thread/resume",
      "thread/start",
      "turn/start",
    ]);
    expect(rpcs[3]).toMatchObject({ params: { config: expectedContextConfig } });
    expect(rpcs[4]).toMatchObject({
      method: "turn/start",
      params: expect.objectContaining({
        threadId: "thr_fallback_new",
      }),
    });
    expect(t.store.get(s.id)!.vendorSessionId).toBe("thr_fallback_new");
    expect(t.of("session.started")[0]).toMatchObject({ resumed: false });
    expect(t.of("agent.text")[0]!.text).toBe("新线程已启动");
  });
});

describe("CodexDriver 打断（interrupt）", () => {
  it("interrupt() 发送 turn/interrupt RPC 并正常收到 turn/completed(interrupted)，进程无需重启即可继续下一轮", async () => {
    const t = makeCodexHarness({
      script: {
        startThreadId: "thr_int_1",
        turns: [
          {
            messageDeltas: ["写了一半"],
            skipMessageCompleted: true,
            waitForInterrupt: true,
          },
          {
            messageDeltas: ["第二轮正常完成"],
          },
        ],
      },
    });
    const s = t.addSession();

    await t.driver.send(s.id, user(1, "第一轮长任务"));
    await t.waitFor("message.processing");
    const firstPid = t.store.get(s.id)!.pid;
    expect(firstPid).toBeGreaterThan(0);

    await t.driver.interrupt(s.id);
    const firstEnded = await t.waitFor("turn.ended");
    expect(firstEnded).toMatchObject({
      ok: false,
      interrupted: true,
      messageIds: [1],
    });
    // 未发 item/completed 的残留 delta 在 turn/completed 时被补发
    expect(t.of("agent.text")[0]).toMatchObject({ text: "写了一半" });

    // 确认发了 turn/interrupt 请求且未杀死进程
    const interruptRpc = t.rpcIn().find((r) => r.method === "turn/interrupt");
    expect(interruptRpc).toMatchObject({
      method: "turn/interrupt",
      params: { threadId: "thr_int_1", turnId: "turn-1" },
    });
    expect(t.of("session.exited")).toEqual([]);
    expect(t.store.get(s.id)!.pid).toBe(firstPid);

    // 继续发下一轮，复用同一个进程
    await expect(t.driver.send(s.id, user(2, "第二轮消息"))).resolves.toEqual({ kind: "written" });
    const secondEnded = await t.waitFor("turn.ended", undefined, 2);
    expect(secondEnded).toMatchObject({
      ok: true,
      interrupted: false,
      messageIds: [2],
    });
    expect(t.store.get(s.id)!.pid).toBe(firstPid);
    expect(t.log().filter((e) => e.kind === "argv")).toHaveLength(1);
    expect(t.of("agent.text").map((e) => e.text)).toEqual(["写了一半", "第二轮正常完成"]);
  });
});

describe("CodexDriver 反向 RPC 审批拦截（Worker 的可写范围与只读模式；记忆文件不拦）", () => {
  it("Worker 收到审批：改数据目录（state/、新建目录、别的会话的目录）返回 decline，改 AGENTS.md、自己目录、普通文件返回 accept", async () => {
    const t = makeCodexHarness({
      script: {
        turns: [
          {
            serverRequests: [
              {
                id: 901,
                method: "item/fileChange/requestApproval",
                params: { itemId: "fc-1", changes: [{ path: "AGENTS.md" }] },
              },
              {
                id: 902,
                method: "item/fileChange/requestApproval",
                params: { itemId: "fc-2", filePath: "nested/.claude/settings.json" },
              },
              {
                id: 903,
                method: "item/fileChange/requestApproval",
                params: { itemId: "fc-3", paths: ["src/feature.ts"] },
              },
              {
                id: 904,
                method: "item/commandExecution/requestApproval",
                params: { itemId: "cmd-1", command: "echo hack > AGENTS.md" },
              },
              {
                id: 905,
                method: "item/commandExecution/requestApproval",
                params: { itemId: "cmd-2", command: "pnpm vitest run" },
              },
              {
                id: 906,
                method: "item/tool/requestUserInput",
                params: { itemId: "ask-1", questions: [{ id: "q1", question: "choose" }] },
              },
            ],
            messageDeltas: ["Worker 执行完毕"],
          },
        ],
      },
    });

    const worker = t.addSession({ role: "worker", workerId: 1 });
    // 动态加几条往数据目录（临时目录本身）里写的审批请求
    const stateFile = join(t.stateDir, "personas", "pm-1.md");
    const otherSession = join(t.dir, "workspace", "999", "a.ts");
    writeFileSync(
      join(t.dir, "script.json"),
      JSON.stringify({
        turns: [
          {
            serverRequests: [
              {
                id: 901,
                method: "item/fileChange/requestApproval",
                params: { itemId: "fc-1", changes: [{ path: "AGENTS.md" }] },
              },
              {
                id: 902,
                method: "item/fileChange/requestApproval",
                params: { itemId: "fc-2", filePath: stateFile },
              },
              {
                id: 903,
                method: "item/fileChange/requestApproval",
                params: { itemId: "fc-3", paths: ["src/feature.ts"] },
              },
              {
                id: 904,
                method: "item/commandExecution/requestApproval",
                params: { itemId: "cmd-1", command: "echo hack > AGENTS.md" },
              },
              {
                id: 905,
                method: "item/commandExecution/requestApproval",
                params: { itemId: "cmd-2", command: "pnpm vitest run" },
              },
              {
                id: 906,
                method: "item/tool/requestUserInput",
                params: { itemId: "ask-1", questions: [{ id: "q1", question: "choose" }] },
              },
              {
                id: 907,
                method: "item/commandExecution/requestApproval",
                params: { itemId: "cmd-3", command: ["/bin/zsh", "-lc", `mkdir -p ${join(t.dir, "shots")}`] },
              },
              {
                id: 908,
                method: "item/fileChange/requestApproval",
                params: { itemId: "fc-4", filePath: otherSession },
              },
              {
                id: 909,
                method: "item/commandExecution/requestApproval",
                params: { itemId: "cmd-4", command: `echo ok > ${join(worker.cwd, "ok.txt")} && git commit -am x` },
              },
              {
                id: 910,
                method: "item/commandExecution/requestApproval",
                params: { itemId: "cmd-5", command: "touch x", cwd: t.dir },
              },
            ],
            messageDeltas: ["Worker 执行完毕"],
          },
        ],
      } satisfies FakeCodexScript),
    );

    await t.driver.send(worker.id, user(1, "开始干活"));
    await t.waitFor("turn.ended");

    const responses = t
      .rpcIn()
      .filter((r) => r.id !== undefined && r.method === undefined)
      .map((r) => ({ id: r.id, result: r.result }));

    expect(responses).toEqual([
      { id: 901, result: { decision: "accept" } },
      { id: 902, result: { decision: "decline" } },
      { id: 903, result: { decision: "accept" } },
      { id: 904, result: { decision: "accept" } },
      { id: 905, result: { decision: "accept" } },
      { id: 906, result: { answers: {} } },
      { id: 907, result: { decision: "decline" } },
      { id: 908, result: { decision: "decline" } },
      { id: 909, result: { decision: "accept" } },
      { id: 910, result: { decision: "decline" } },
    ]);
  });

  it("真 codex 的改文件审批只带 itemId：按这一条 item/started 里的路径判断；不知道改哪些文件的 Worker 一律 decline", async () => {
    const t = makeCodexHarness();
    const worker = t.addSession({ role: "worker", workerId: 4 });
    writeFileSync(
      join(t.dir, "script.json"),
      JSON.stringify({
        turns: [
          {
            tools: [
              { id: "fc-out", type: "fileChange", changes: [{ path: join(t.dir, "shots", "a.png"), kind: { type: "add" } }] },
              { id: "fc-in", type: "fileChange", changes: [{ path: join(worker.cwd, "ok.txt"), kind: { type: "add" } }] },
            ],
            toolsCompleteAfterRequests: true,
            serverRequests: [
              { id: 951, method: "item/fileChange/requestApproval", params: { itemId: "fc-out", reason: null, grantRoot: null } },
              { id: 952, method: "item/fileChange/requestApproval", params: { itemId: "fc-in", reason: null, grantRoot: null } },
              { id: 953, method: "item/fileChange/requestApproval", params: { itemId: "fc-unknown" } },
            ],
            messageDeltas: ["done"],
          },
        ],
      } satisfies FakeCodexScript),
    );
    await t.driver.send(worker.id, user(1, "干活"));
    await t.waitFor("turn.ended");
    const decisions = t
      .rpcIn()
      .filter((r) => r.id !== undefined && r.method === undefined)
      .map((r) => ({ id: r.id, result: r.result }));
    expect(decisions).toEqual([
      { id: 951, result: { decision: "decline" } },
      { id: 952, result: { decision: "accept" } },
      { id: 953, result: { decision: "decline" } },
    ]);
  });

  it("流式 patchUpdated 给的路径只刷新状态行，不当审批依据：item/started 没带路径的改文件审批照样 decline", async () => {
    const t = makeCodexHarness();
    const worker = t.addSession({ role: "worker", workerId: 6 });
    writeFileSync(
      join(t.dir, "script.json"),
      JSON.stringify({
        turns: [
          {
            tools: [
              {
                id: "fc-stream",
                type: "fileChange",
                changes: [],
                // 第一个在范围内，后面还有范围外的：只拿流式中途的第一个路径放行就越权了
                patchUpdates: [
                  [{ path: join(worker.cwd, "ok.txt"), kind: { type: "add" } }],
                  [
                    { path: join(worker.cwd, "ok.txt"), kind: { type: "add" } },
                    { path: join(t.stateDir, "hub.sqlite"), kind: { type: "update" } },
                  ],
                ],
              },
            ],
            toolsCompleteAfterRequests: true,
            serverRequests: [{ id: 971, method: "item/fileChange/requestApproval", params: { itemId: "fc-stream" } }],
            messageDeltas: ["done"],
          },
        ],
      } satisfies FakeCodexScript),
    );
    await t.driver.send(worker.id, user(1, "干活"));
    await t.waitFor("turn.ended");
    const decisions = t
      .rpcIn()
      .filter((r) => r.id !== undefined && r.method === undefined)
      .map((r) => ({ id: r.id, result: r.result }));
    expect(decisions).toEqual([{ id: 971, result: { decision: "decline" } }]);
    expect(t.of("agent.tool_preview")).toEqual([expect.objectContaining({ toolUseId: expect.stringMatching(/"fc-stream"\]$/u), input: { file_path: join(worker.cwd, "ok.txt") } })]);
  });

  it("改名的目标（kind.move_path，*** Move to:）也判断；grantRoot 在范围外就拒；条目结束后记下的路径删掉", async () => {
    const t = makeCodexHarness();
    const worker = t.addSession({ role: "worker", workerId: 5 });
    const own = (name: string) => join(worker.cwd, name);
    writeFileSync(
      join(t.dir, "script.json"),
      JSON.stringify({
        turns: [
          {
            tools: [
              { id: "fc-mv-out", type: "fileChange", changes: [{ path: own("a.txt"), kind: { type: "update", move_path: join(t.stateDir, "hub.sqlite") } }] },
              { id: "fc-mv-in", type: "fileChange", changes: [{ path: own("b.txt"), kind: { type: "update", move_path: own("c.txt") } }] },
              { id: "fc-grant", type: "fileChange", changes: [{ path: own("d.txt"), kind: { type: "add" } }] },
            ],
            toolsCompleteAfterRequests: true,
            serverRequests: [
              { id: 961, method: "item/fileChange/requestApproval", params: { itemId: "fc-mv-out" } },
              { id: 962, method: "item/fileChange/requestApproval", params: { itemId: "fc-mv-in" } },
              { id: 963, method: "item/fileChange/requestApproval", params: { itemId: "fc-grant", grantRoot: t.stateDir } },
              { id: 964, method: "item/fileChange/requestApproval", params: { itemId: "fc-grant", grantRoot: worker.cwd } },
            ],
            messageDeltas: ["done"],
          },
          {
            // 上一轮的条目已经结束：同一个 itemId 再来审批，路径已经删了，不知道改哪些文件 → decline
            serverRequests: [{ id: 971, method: "item/fileChange/requestApproval", params: { itemId: "fc-mv-in" } }],
            messageDeltas: ["again"],
          },
        ],
      } satisfies FakeCodexScript),
    );
    await t.driver.send(worker.id, user(1, "干活"));
    await t.waitFor("turn.ended");
    await t.driver.send(worker.id, user(2, "再来"));
    await t.waitFor("turn.ended", undefined, 2);
    const decisions = t
      .rpcIn()
      .filter((r) => r.id !== undefined && r.method === undefined)
      .map((r) => ({ id: r.id, result: r.result }));
    expect(decisions).toEqual([
      { id: 961, result: { decision: "decline" } },
      { id: 962, result: { decision: "accept" } },
      { id: 963, result: { decision: "decline" } },
      { id: 964, result: { decision: "accept" } },
      { id: 971, result: { decision: "decline" } },
    ]);
  });

  it("越出沙箱的命令：审查找到的两个绕法（只读命令打头、cd 换进数据目录）都拒", async () => {
    const t = makeCodexHarness();
    const worker = t.addSession({ role: "worker", workerId: 6 });
    // 数据目录是临时目录本身：先 cd 到它的上一级，再用相对路径 cd 进 state/（像 cd ~ && cd .agent-hub/state）
    const parent = dirname(t.dir);
    writeFileSync(
      join(t.dir, "script.json"),
      JSON.stringify({
        turns: [
          {
            serverRequests: [
              { id: 981, method: "item/commandExecution/requestApproval", params: { itemId: "c1", command: `ls ${t.dir}; find ${t.stateDir} -delete`, cwd: worker.cwd } },
              { id: 982, method: "item/commandExecution/requestApproval", params: { itemId: "c2", command: `cd ${parent} && cd ${basename(t.dir)}/state && touch x`, cwd: worker.cwd } },
              { id: 983, method: "item/commandExecution/requestApproval", params: { itemId: "c3", command: `ls ${t.dir}; echo ok > out.txt`, cwd: worker.cwd } },
            ],
            messageDeltas: ["done"],
          },
        ],
      } satisfies FakeCodexScript),
    );
    await t.driver.send(worker.id, user(1, "干活"));
    await t.waitFor("turn.ended");
    const decisions = t
      .rpcIn()
      .filter((r) => r.id !== undefined && r.method === undefined)
      .map((r) => ({ id: r.id, result: r.result }));
    expect(decisions).toEqual([
      { id: 981, result: { decision: "decline" } },
      { id: 982, result: { decision: "decline" } },
      { id: 983, result: { decision: "accept" } },
    ]);
  });

  it.runIf(process.platform === "darwin" && sandboxAllowsNestedSandbox())("macOS：Worker 的进程包进 sandbox-exec（数据目录写不了），turn 用 externalSandbox；项目经理、只读 Worker 不包", async () => {
    const t = makeCodexHarness({ dataDirName: "home", probeInDataDir: "probe.txt", driver: { platform: "darwin", writeScopeSpawn: undefined } });
    const probe = join(t.dir, "home", "probe.txt");
    const worker = t.addSession({ role: "worker", workerId: 7 });
    await t.driver.send(worker.id, user(1, "干活"));
    await t.waitFor("turn.ended");
    const pm = t.addSession({ role: "pm" });
    await t.driver.send(pm.id, user(2, "看看"));
    await t.waitFor("turn.ended", undefined, 2);
    const ro = t.addSession({ role: "worker", workerId: 8 });
    t.setReadonly(ro.id, true);
    await t.driver.send(ro.id, user(3, "只读"));
    await t.waitFor("turn.ended", undefined, 3);
    const probes = t.log().filter((e) => e.kind === "probe");
    expect(probes.map((e) => e.ok)).toEqual([false, true, true]);
    expect(probes[0]?.code).toBe("EPERM");
    expect(existsSync(probe)).toBe(true); // 项目经理写成的
    const policies = t.rpcIn().filter((r) => r.method === "turn/start").map((r) => (r.params as { sandboxPolicy: unknown }).sandboxPolicy);
    expect(policies[0]).toEqual({ type: "externalSandbox", networkAccess: "enabled" });
    expect(policies[1]).toEqual({ type: "dangerFullAccess" });
    expect(policies[2]).toBeUndefined();
  });

  it("starts an approved Worker without the outer wrapper and preserves the native sandbox and driver checks", async () => {
    const scopes: (LaunchFiles["writeScope"] | null)[] = [];
    const t = makeCodexHarness({
      sandboxMode: () => "vendor_only",
      driver: {
        platform: "darwin",
        writeScopeSpawn: (base, scope) => {
          scopes.push(scope);
          return { ...base, osSandboxed: scope !== null };
        },
      },
    });
    const worker = t.addSession({ role: "worker", workerId: 3, addDirs: [join(t.dir, "state")] });
    writeFileSync(join(t.dir, "script.json"), JSON.stringify({ turns: [{
      serverRequests: [{ id: 7, method: "item/commandExecution/requestApproval", params: {
        itemId: "command-1", command: `touch ${join(t.dir, "state", "protected")}`, cwd: worker.cwd,
      } }],
    }] } satisfies FakeCodexScript));
    await t.driver.send(worker.id, user(1, "Check the window"));
    await t.waitFor("turn.ended");
    expect(scopes).toEqual([null]);
    expect(t.rpcIn().find((rpc) => rpc.method === "turn/start")?.params).toMatchObject({
      sandboxPolicy: { type: "workspaceWrite", networkAccess: true, writableRoots: [worker.cwd] },
    });
    expect(t.rpcIn().find((rpc) => rpc.id === 7 && rpc.method === undefined)?.result).toEqual({ decision: "decline" });
  });

  it("Worker 的 turn/start 沙箱：writableRoots 只留自己的目录和数据目录外的附加目录", async () => {
    const t = makeCodexHarness();
    const outside = mkdtempSync(join(tmpdir(), "agent-hub-codex-outside-"));
    const worker = t.addSession({ role: "worker", workerId: 3, addDirs: [join(t.dir, "workspace"), outside] });
    await t.driver.send(worker.id, user(1, "干活"));
    await t.waitFor("turn.ended");
    const turnStart = t.rpcIn().find((r) => r.method === "turn/start") as { params: { sandboxPolicy: unknown } } | undefined;
    expect(turnStart?.params.sandboxPolicy).toEqual({ type: "workspaceWrite", networkAccess: true, writableRoots: [worker.cwd, outside] });
    rmSync(outside, { recursive: true, force: true });
  });

  it("PM 会话修改 AGENTS.md 时审批返回 accept（项目经理没有可写范围）；只读 Worker 一律返回 decline，沙箱靠 config 里的权限档", async () => {
    const t = makeCodexHarness({
      script: {
        turns: [
          {
            serverRequests: [
              {
                id: 801,
                method: "item/fileChange/requestApproval",
                params: { itemId: "fc-pm", changes: [{ path: "AGENTS.md" }] },
              },
            ],
            messageDeltas: ["PM 改完了"],
          },
        ],
      },
    });

    const pm = t.addSession({ role: "pm" });
    await t.driver.send(pm.id, user(1, "更新 AGENTS.md"));
    await t.waitFor("turn.ended");

    writeFileSync(
      join(t.dir, "script.json"),
      JSON.stringify({
        turns: [
          {
            serverRequests: [
              {
                id: 802,
                method: "item/fileChange/requestApproval",
                params: { itemId: "fc-ro", paths: ["src/normal.ts"] },
              },
              {
                id: 803,
                method: "item/commandExecution/requestApproval",
                params: { itemId: "cmd-ro", command: "ls -la" },
              },
            ],
            messageDeltas: ["只读 Worker 看完了"],
          },
        ],
      } satisfies FakeCodexScript),
    );

    const roWorker = t.addSession({ role: "worker", workerId: 2 });
    t.setReadonly(roWorker.id, true);
    await t.driver.send(roWorker.id, user(2, "只读审查"));
    await t.waitFor("turn.ended", undefined, 2);

    const rpcs = t.rpcIn();
    const pmResp = rpcs.find((r) => r.id === 801 && r.method === undefined);
    expect(pmResp?.result).toEqual({ decision: "accept" });

    const roFileResp = rpcs.find((r) => r.id === 802 && r.method === undefined);
    const roCmdResp = rpcs.find((r) => r.id === 803 && r.method === undefined);
    expect(roFileResp?.result).toEqual({ decision: "decline" });
    expect(roCmdResp?.result).toEqual({ decision: "decline" });

    // 检查只读 Worker 的 thread/start 与 turn/start 沙箱策略
    const threadStarts = rpcs.filter((r) => r.method === "thread/start");
    // 只读靠 config 里的权限档：传了 sandbox / sandboxPolicy，codex 会换成内置 read-only，读边界失效
    expect(threadStarts[1]?.params).toMatchObject({ approvalPolicy: "on-request", config: { default_permissions: "hub_readonly" } });
    expect(threadStarts[1]?.params).not.toHaveProperty("sandbox");
    const turnStarts = rpcs.filter((r) => r.method === "turn/start");
    expect(turnStarts[1]?.params).not.toHaveProperty("sandboxPolicy");
  });
});

describe("CodexDriver 跨轮 item.id 防撞车与残留进程清理", () => {
  it("不同轮次即使 codex 复用相同的 item.id，发出的 agent.text / agent.tool uuid 仍跨轮唯一", async () => {
    const t = makeCodexHarness({
      script: {
        turns: [
          {
            messageItemId: "item_shared_1",
            messageDeltas: ["第一轮回复"],
            tools: [{ id: "tool_shared_1", type: "commandExecution", command: "ls" }],
          },
          {
            messageItemId: "item_shared_1",
            messageDeltas: ["第二轮回复"],
            tools: [{ id: "tool_shared_1", type: "commandExecution", command: "pwd" }],
          },
        ],
      },
    });
    const s = t.addSession();

    await t.driver.send(s.id, user(1, "第一轮"));
    await t.waitFor("turn.ended", undefined, 1);

    await t.driver.send(s.id, user(2, "第二轮"));
    await t.waitFor("turn.ended", undefined, 2);

    const texts = t.of("agent.text");
    expect(texts).toHaveLength(2);
    expect(texts[0]!.uuid).not.toBe(texts[1]!.uuid);
    expect(texts.map((e) => e.text)).toEqual(["第一轮回复", "第二轮回复"]);

    const tools = t.of("agent.tool");
    expect(tools).toHaveLength(2);
    expect(tools[0]!.uuid).not.toBe(tools[1]!.uuid);
  });

  it("two driver generations resuming the same vendorSessionId never emit the same agent.text / thinking / tool uuid", async () => {
    const turn = {
      reasoningDeltas: ["想一想"],
      messageItemId: "item_shared_1",
      messageDeltas: ["回复"],
      tools: [{ id: "tool_shared_1", type: "commandExecution" as const, command: "ls" }],
    };
    const run = async (resume: boolean): Promise<string[]> => {
      const t = makeCodexHarness({ script: { startThreadId: "thread-shared", turns: [turn] } });
      const s = t.addSession({ vendorSessionId: "thread-shared", hasCompletedTurn: resume });
      await t.driver.send(s.id, user(1, "hi"));
      await t.waitFor("turn.ended");
      const uuids = [...t.of("agent.thinking"), ...t.of("agent.text"), ...t.of("agent.tool")].map((e) => e.uuid);
      await t.driver.shutdown();
      return uuids;
    };
    const before = await run(false);
    const after = await run(true);
    expect(before).toHaveLength(3);
    expect(after).toHaveLength(3);
    expect(before.filter((u) => after.includes(u))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("cleanupStale() 识别并清理残留的 codex app-server 进程且将 pid 置空", async () => {
    const t = makeCodexHarness();
    const fakeCodexBin = join(t.dir, "fake-codex");
    const staleChild = spawn(fakeCodexBin, ["app-server", "--listen", "stdio://"], {
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    await new Promise<void>((resolve, reject) => {
      staleChild.once("spawn", resolve);
      staleChild.once("error", reject);
    });
    const stalePid = staleChild.pid!;
    expect(stalePid).toBeGreaterThan(0);

    const s = t.addSession({ pid: stalePid, status: "running" });
    try {
      await t.driver.cleanupStale();

      expect(t.store.get(s.id)!.pid).toBeNull();
      expect(t.store.get(s.id)!.status).toBe("idle");
    } finally {
      try {
        process.kill(-stalePid, "SIGKILL");
      } catch {
        try {
          process.kill(stalePid, "SIGKILL");
        } catch {
          // 已退出
        }
      }
    }
  });
});

describe("不写原始日志", () => {
  it("跑完一轮：数据目录和临时目录里没有 .jsonl，也没有 logs/sessions/（原文在厂商自己的目录里）", async () => {
    const t = makeCodexHarness({ script: { turns: [{ messageDeltas: ["hi"] }] } });
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "hi"));
    await t.waitFor("turn.ended");
    const files = readdirSync(t.dir, { recursive: true }).map(String);
    expect(files.filter((f) => f.endsWith(".jsonl") || f.includes(join("logs", "sessions")))).toEqual([]);
  });
});

// ---- 一轮中途交给 codex（turn/steer，docs/mid-turn-messages.md 第 8、9 节）----

describe("CodexDriver 一轮中途用 turn/steer 交给 agent", () => {
  /** 一轮：跑一条卡在 go 文件上的命令，跑完回一句。 */
  const holdTurn = (dir: string, extra: Partial<FakeCodexTurnScript> = {}): FakeCodexTurnScript => ({
    holdFile: join(dir, "go"),
    messageDeltas: ["完"],
    ...extra,
  });
  const release = (dir: string) => writeFileSync(join(dir, "go"), "");
  /** 先建好 harness（拿到目录）再写剧本：假 codex 每次启动才读剧本。 */
  function steerHarness(turns: (dir: string) => FakeCodexTurnScript[]): CodexTestHarness {
    const t = makeCodexHarness();
    writeFileSync(join(t.dir, "script.json"), JSON.stringify({ turns: turns(t.dir) }));
    return t;
  }
  const methods = (t: CodexTestHarness) => t.rpcIn().map((r) => r.method);

  async function openingTurn(capabilityFingerprint?: () => Promise<string>) {
    const t = makeCodexHarness(capabilityFingerprint ? { capabilityFingerprint } : {});
    const startGate = join(t.dir, "start");
    const turns = [holdTurn(t.dir, { startGate }), { messageDeltas: ["ok"] }];
    writeFileSync(join(t.dir, "script.json"), JSON.stringify({ turns }));
    const { id } = t.addSession();
    await t.driver.send(id, user(1, "Start"));
    await t.waitFor("message.delivered");
    const open = async () => {
      writeFileSync(startGate, "");
      await t.waitFor("agent.tool");
    };
    return { t, id, open };
  }

  it.each([false, true])("steers a follow-up past unsent notices with capability check %s", async (check) => {
    const { t, id, open } = await openingTurn(check ? async () => "stable" : undefined);
    for (const key of [2, 3]) {
      await expect(t.driver.send(id, { messageIds: [key], source: "system", text: "Notice " + key })).resolves.toEqual({ kind: "queued" });
    }
    await open();
    for (const key of [4, 5]) {
      await expect(t.driver.send(id, user(key, "Follow " + key))).resolves.toEqual({ kind: "written", midTurn: true });
    }
    expect(t.of("turn.ended")).toEqual([]);
    expect(t.rpcIn().filter(r => r.method === "turn/steer").map(r => r.params)).toMatchObject([
      { expectedTurnId: "turn-1", input: [{ text: "Follow 4" }] },
      { expectedTurnId: "turn-1", input: [{ text: "Follow 5" }] },
    ]);
    release(t.dir);
    await t.waitFor("turn.ended", undefined, 3);
    expect(t.of("turn.ended").map(e => e.messageIds)).toEqual([[1, 4, 5], [2], [3]]);
    expect(t.of("message.delivered").flatMap(e => e.messageIds)).toEqual([1, 4, 5, 2, 3]);
  });

  it.each(["user", "command", "rider", "recovery", "capability", "auth"] as const)("keeps the %s boundary with a queued notice", async (kind) => {
    let fingerprint = "before";
    const { t, id, open } = await openingTurn(async () => fingerprint);
    const notice = { messageIds: [2], source: "system" as const, text: "Notice" };
    await t.driver.send(id, notice);
    if (kind === "user") await t.driver.send(id, user(3, "Earlier"));
    if (kind === "command") await t.driver.send(id, user(3, "/compact"));
    if (kind === "rider") await t.driver.send(id, { ...notice, messageIds: [3], rider: true });
    if (kind === "recovery") await t.driver.send(id, { ...notice, messageIds: [3], recovery: true, resend: true });
    await open();
    if (kind === "capability") fingerprint = "after";
    if (kind === "auth") t.driver.invalidateAuth();
    await expect(t.driver.send(id, user(4, "Later"))).resolves.toEqual({ kind: "queued" });
    expect(methods(t)).not.toContain("turn/steer");
    release(t.dir);
    const expected = {
      user: [[1], [3, 4], [2]], command: [[1], [3], [4], [2]], rider: [[1], [3, 4], [2]],
      recovery: [[1], [4], [2], [3]], capability: [[1], [4], [2]], auth: [[1], [4], [2]],
    }[kind];
    await t.waitFor("turn.ended", undefined, expected.length);
    expect(t.of("turn.ended").map(e => e.messageIds)).toEqual(expected);
    if (kind === "capability" || kind === "auth") expect(methods(t)).toContain("thread/resume");
  });

  it("writes a checklist rider into the active turn and acknowledges its own message ID", async () => {
    const t = steerHarness((dir) => [holdTurn(dir)]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "Start"));
    await t.waitFor("agent.tool");
    const reminder = "List the remaining steps";
    await expect(t.driver.send(s.id, { messageIds: [2], source: "system", rider: true, text: reminder }))
      .resolves.toEqual({ kind: "written", midTurn: true });
    expect(t.rpcIn().find((r) => r.method === "turn/steer")).toMatchObject({
      params: { expectedTurnId: "turn-1", input: [{ type: "text", text: reminder }] },
    });
    release(t.dir);
    expect(await t.waitFor("turn.ended")).toMatchObject({ messageIds: [1, 2] });
    expect(t.of("message.processing").find((event) => event.messageIds.includes(2))).toMatchObject({ midTurn: true });
    expect(methods(t).filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it("忙时发 turn/steer（expectedTurnId 是这一轮），回执成功算已送达（midTurn）；命令跑完出它的 userMessage → 处理中；同一轮一个 turn.ended 带两条", async () => {
    const t = steerHarness((dir) => [holdTurn(dir)]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "跑 3 条命令"));
    await t.waitFor("agent.tool");
    await expect(t.driver.send(s.id, user(2, "停下，只跑一条"))).resolves.toEqual({ kind: "written", midTurn: true });
    const steer = t.rpcIn().find((r) => r.method === "turn/steer");
    expect(steer).toMatchObject({ params: { threadId: "thread-new-1", expectedTurnId: "turn-1", input: [{ type: "text", text: "停下，只跑一条" }] } });
    expect(t.of("message.delivered").map((e) => [e.messageIds, e.midTurn])).toEqual([
      [[1], undefined],
      [[2], true],
    ]);
    expect(t.of("message.processing").map((e) => e.messageIds)).toEqual([[1]]);
    release(t.dir);
    expect(await t.waitFor("turn.ended")).toMatchObject({ ok: true, messageIds: [1, 2] });
    expect(t.of("message.processing").map((e) => e.messageIds)).toEqual([[1], [2]]);
    expect(methods(t).filter((m) => m === "turn/start")).toHaveLength(1);
  });

  it("queues a message after capabilities change and sends it on the resumed thread", async () => {
    let fingerprint = "before";
    const t = makeCodexHarness({ capabilityFingerprint: async () => fingerprint });
    writeFileSync(join(t.dir, "script.json"), JSON.stringify({ turns: [holdTurn(t.dir)] }));
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "Start"));
    await t.waitFor("agent.tool");

    fingerprint = "after";
    await expect(t.driver.send(s.id, user(2, "Use the new capability"))).resolves.toEqual({ kind: "queued" });
    expect(methods(t)).not.toContain("turn/steer");
    expect(t.of("message.delivered").map((event) => event.messageIds)).toEqual([[1]]);

    release(t.dir);
    expect(await t.waitFor("turn.ended")).toMatchObject({ messageIds: [1], ok: true });
    expect(await t.waitFor("turn.ended", undefined, 2)).toMatchObject({ messageIds: [2], ok: true });
    expect(methods(t)).toContain("thread/resume");
    expect(methods(t)).not.toContain("turn/steer");
  });

  it("连发两条：各一个 turn/steer，不拼成一条，同一轮都取走", async () => {
    const t = steerHarness((dir) => [holdTurn(dir)]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.tool");
    await t.driver.send(s.id, user(2, "再告诉我 2+2"));
    await t.driver.send(s.id, user(3, "最后带 PINEAPPLE"));
    const steers = t.rpcIn().filter((r) => r.method === "turn/steer");
    expect(steers.map((r) => (r.params as { input: Array<{ text: string }> }).input[0]!.text)).toEqual(["再告诉我 2+2", "最后带 PINEAPPLE"]);
    release(t.dir);
    expect(await t.waitFor("turn.ended")).toMatchObject({ messageIds: [1, 2, 3] });
  });

  it("报 no active turn to steer（这一轮正好结束）：退回驱动层自己的队列（queued），下一轮用 turn/start 发", async () => {
    const t = steerHarness((dir) => [holdTurn(dir, { rejectSteer: true }), { messageDeltas: ["收到"] }]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.tool");
    await expect(t.driver.send(s.id, user(2, "插一句"))).resolves.toEqual({ kind: "queued" });
    expect(t.of("message.delivered").map((e) => e.messageIds)).toEqual([[1]]);
    release(t.dir);
    await t.waitFor("turn.ended", () => true, 2);
    expect(t.of("turn.ended").map((e) => e.messageIds)).toEqual([[1], [2]]);
    expect(methods(t).filter((m) => m === "turn/start")).toHaveLength(2);
  });

  it("steer 收下了，但这一轮结束都没读到：message.requeued，再 send 用 turn/start 真的再发一次（不加重发说明）", async () => {
    const t = steerHarness((dir) => [holdTurn(dir, { dropSteers: true }), { messageDeltas: ["收到"] }]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.tool");
    await expect(t.driver.send(s.id, user(2, "插一句"))).resolves.toEqual({ kind: "written", midTurn: true });
    release(t.dir);
    expect(await t.waitFor("turn.ended")).toMatchObject({ ok: true, messageIds: [1] });
    expect(t.of("message.requeued")).toEqual([expect.objectContaining({ messageIds: [2] })]);
    // 账本重新登记的 session.send
    await expect(t.driver.send(s.id, user(2, "插一句"))).resolves.toEqual({ kind: "written" });
    expect(await t.waitFor("turn.ended", () => true, 2)).toMatchObject({ messageIds: [2] });
    const starts = t.rpcIn().filter((r) => r.method === "turn/start");
    expect((starts[1]!.params as { input: Array<{ text: string }> }).input).toEqual([{ type: "text", text: "插一句" }]);
  });

  it("checks a system delivery note before steering into an active turn", async () => {
    const t = makeCodexHarness({ driver: { canDeliverSystemMessage: () => false } });
    writeFileSync(join(t.dir, "script.json"), JSON.stringify({ turns: [holdTurn(t.dir)] }));
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "Start"));
    await t.waitFor("agent.tool");
    await t.driver.send(s.id, { messageIds: [2], source: "system", text: "Outdated delivery note" });
    expect(methods(t)).not.toContain("turn/steer");
    release(t.dir);
    expect(await t.waitFor("turn.ended")).toMatchObject({ messageIds: [1] });
  });

  it("delivers the main system input when a rider becomes stale during startup", async () => {
    let checkedRider = false;
    const t = makeCodexHarness({ driver: { canDeliverSystemMessage: (_sessionId, id) => {
      if (id !== 1) return true;
      const current = !checkedRider;
      checkedRider = true;
      return current;
    } } });
    const s = t.addSession();
    await expect(t.driver.send(s.id, { messageIds: [1], source: "system", rider: true, text: "Obsolete reminder" }))
      .resolves.toEqual({ kind: "queued" });
    await t.driver.send(s.id, { messageIds: [2], source: "system", text: "Delivery note" });
    expect(await t.waitFor("turn.ended")).toMatchObject({ messageIds: [2] });
    expect(t.rpcIn().filter((r) => r.method === "turn/start")).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ input: [{ type: "text", text: "Delivery note" }] }) }),
    ]);
  });

  it.each(["confirmed", "pending", "silent close"])("preserves a %s Codex steer on daemon shutdown", async (kind) => {
    const t = steerHarness((dir) => [holdTurn(dir, {
      interruptOnSigint: kind !== "silent close",
      ...(kind === "pending" ? { deferSteerReply: "error" } : {}),
    })]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "Start"));
    await t.waitFor("agent.tool");
    const sending = t.driver.send(s.id, user(2, "Follow up")).catch((error: unknown) => error);
    if (kind === "pending") await vi.waitFor(() => expect(methods(t)).toContain("turn/steer"), { timeout: 10_000 });
    else expect(await sending).toEqual({ kind: "written", midTurn: true });
    await t.driver.shutdown();
    if (kind === "silent close") {
      expect(t.of("session.exited")).toContainEqual(expect.objectContaining({ reason: "shutdown", messageIds: [1] }));
    } else {
      expect(t.of("turn.ended")).toContainEqual(expect.objectContaining({ shutdown: true, messageIds: [1] }));
    }
    expect(t.of("message.cancelled")).toEqual([]);
    if (kind !== "pending") {
      expect(t.of("message.requeued")).toContainEqual(expect.objectContaining({ messageIds: [2] }));
    } else {
      expect(await sending).toMatchObject({ code: "spawn_failed", retryable: true });
    }
  });

  it("停止：turn/completed interrupted 时 steer 了没读到的标已取消（message.cancelled stop），不重发", async () => {
    const t = steerHarness((dir) => [holdTurn(dir), { messageDeltas: ["不该跑"] }]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.tool");
    await t.driver.send(s.id, user(2, "以后每条都以 KIWI 结尾"));
    await t.driver.interrupt(s.id);
    expect(await t.waitFor("turn.ended")).toMatchObject({ messageIds: [1], interrupted: true });
    expect(t.of("message.cancelled")).toEqual([expect.objectContaining({ messageIds: [2], reason: "stop" })]);
    await realSleepCodex(150);
    expect(methods(t).filter((m) => m === "turn/start")).toHaveLength(1);
    expect(t.of("message.requeued")).toEqual([]);
  });

  it("停止时：自己队列里排着的用户消息标已取消、不再发；系统消息照常发；steer 了没读到的系统消息收回", async () => {
    const t = steerHarness((dir) => [holdTurn(dir), { messageDeltas: ["收到"] }]);
    const s = t.addSession();
    const system = (id: number, text: string) => ({ messageIds: [id], source: "system" as const, text });
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.tool");
    await expect(t.driver.send(s.id, system(2, "【Worker #1 的汇报】A"))).resolves.toEqual({ kind: "written", midTurn: true });
    await expect(t.driver.send(s.id, user(3, "/compact"))).resolves.toEqual({ kind: "queued" });
    await expect(t.driver.send(s.id, system(4, "【Worker #2 的汇报】B"))).resolves.toEqual({ kind: "queued" });
    await t.driver.interrupt(s.id);
    expect(await t.waitFor("turn.ended")).toMatchObject({ messageIds: [1], interrupted: true });
    expect(t.of("message.cancelled").flatMap((e) => e.messageIds)).toEqual([3]);
    expect(t.of("message.requeued").flatMap((e) => e.messageIds)).toEqual([2]);
    expect(await t.waitFor("turn.ended", () => true, 2)).toMatchObject({ messageIds: [4] });
    const inputs = t.rpcIn().filter((r) => r.method === "turn/start").map((r) => (r.params as { input: Array<{ text: string }> }).input[0]!.text);
    expect(inputs).toEqual(["开始", "【Worker #2 的汇报】B"]);
  });

  it("点了停止、这一轮还没收尾：新消息排队，不 steer", async () => {
    const t = steerHarness((dir) => [holdTurn(dir), { messageDeltas: ["好"] }]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.tool");
    const stopping = t.driver.interrupt(s.id);
    await expect(t.driver.send(s.id, user(2, "换个做法"))).resolves.toEqual({ kind: "queued" });
    await stopping;
    await t.waitFor("turn.ended", () => true, 2);
    expect(methods(t)).not.toContain("turn/steer");
    expect(t.of("turn.ended").map((e) => e.messageIds)).toEqual([[1], [2]]);
  });

  it("进程崩了：处理中的那条照旧算崩溃，steer 了没读到的出 message.requeued", async () => {
    const t = steerHarness((dir) => [holdTurn(dir), { messageDeltas: ["好"] }]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.tool");
    await t.driver.send(s.id, user(2, "插一句"));
    process.kill(t.store.get(s.id)!.pid!, "SIGKILL");
    expect(await t.waitFor("session.exited")).toMatchObject({ reason: "crash", messageIds: [1] });
    expect(t.of("message.requeued")).toEqual([expect.objectContaining({ messageIds: [2] })]);
    expect(t.of("message.cancelled")).toEqual([]);
  });

  it("设置在这一轮里变了：steer 照旧发给现在的进程（不重启）；这一轮结束后下一条才重启", async () => {
    const t = steerHarness((dir) => [holdTurn(dir), { messageDeltas: ["好"] }]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.tool");
    t.setReadonly(s.id, true);
    await expect(t.driver.send(s.id, user(2, "插一句"))).resolves.toEqual({ kind: "written", midTurn: true });
    release(t.dir);
    await t.waitFor("turn.ended");
    expect(t.log().filter((e) => e.kind === "argv")).toHaveLength(1);
    await t.driver.send(s.id, user(3, "下一条"));
    await t.waitFor("turn.ended", () => true, 2);
    expect(t.log().filter((e) => e.kind === "argv")).toHaveLength(2);
  });

  for (const reply of ["ok", "error"] as const) {
    it(`steer 的回执晚于这一轮的 turn/completed（回执${reply === "ok" ? "成功" : "报错"}）：end 照样返回，进程关掉；这条没送达`, async () => {
      const t = steerHarness((dir) => [holdTurn(dir, { deferSteerReply: reply }), { messageDeltas: ["收到"] }]);
      const s = t.addSession();
      await t.driver.send(s.id, user(1, "开始"));
      await t.waitFor("agent.tool");
      // 先挂上断言：send 会在 end 返回之前就 reject
      const sent = expect(t.driver.send(s.id, user(2, "插一句"))).rejects.toMatchObject({ code: "session_ended" });
      const ending = t.driver.end(s.id);
      release(t.dir);
      await ending;
      expect(t.store.get(s.id)!.status).toBe("ended");
      await sent;
      expect(t.of("turn.ended").map((e) => e.messageIds)).toEqual([[1]]);
      expect(t.of("message.delivered").map((e) => e.messageIds)).toEqual([[1]]);
      expect(methods(t).filter((m) => m === "turn/start")).toHaveLength(1);
    });
  }

  it("steer 的回执晚于这一轮结束、没有 end：这条退回自己的队列，下一轮用 turn/start 发", async () => {
    const t = steerHarness((dir) => [holdTurn(dir, { deferSteerReply: "ok" }), { messageDeltas: ["收到"] }]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.tool");
    const sending = t.driver.send(s.id, user(2, "插一句"));
    release(t.dir);
    // 回执到时这一轮已经结束：放回待发队列，马上用 turn/start 发（执行器下次再问就是 written）
    await expect(sending).resolves.toEqual({ kind: "queued" });
    expect(await t.waitFor("turn.ended", () => true, 2)).toMatchObject({ ok: true, messageIds: [2] });
    expect(t.of("message.delivered").map((e) => [e.messageIds, e.midTurn])).toEqual([
      [[1], undefined],
      [[2], undefined],
    ]);
  });

  it("停止时 steer 的回执还没到，回执（成功）在 turn/completed interrupted 之后才来：用户消息标已取消、send 返回 cancelled，不再发", async () => {
    const t = steerHarness((dir) => [holdTurn(dir, { deferSteerReply: "ok" }), { messageDeltas: ["不该跑"] }]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.tool");
    const sending = t.driver.send(s.id, user(2, "插一句"));
    await t.driver.interrupt(s.id);
    await expect(sending).resolves.toEqual({ kind: "cancelled" });
    expect(await t.waitFor("turn.ended")).toMatchObject({ messageIds: [1], interrupted: true });
    expect(t.of("message.cancelled")).toEqual([expect.objectContaining({ messageIds: [2], reason: "stop" })]);
    await realSleepCodex(150);
    expect(methods(t).filter((m) => m === "turn/start")).toHaveLength(1);
    expect(t.of("message.delivered").map((e) => e.messageIds)).toEqual([[1]]);
    expect(t.of("message.requeued")).toEqual([]);
  });

  it("停止时 steer 的回执还没到（回执报错）：系统消息（Worker 汇报）不取消，停止后照常用 turn/start 发", async () => {
    const t = steerHarness((dir) => [holdTurn(dir, { deferSteerReply: "error" }), { messageDeltas: ["收到汇报"] }]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.tool");
    const sending = t.driver.send(s.id, { messageIds: [2], source: "system" as const, text: "【Worker #1 的汇报】A" });
    await t.driver.interrupt(s.id);
    await expect(sending).resolves.toEqual({ kind: "queued" });
    expect(await t.waitFor("turn.ended", () => true, 2)).toMatchObject({ ok: true, messageIds: [2] });
    expect(t.of("message.cancelled")).toEqual([]);
  });

  it("点了停止、turn/interrupt 还没结果时进程崩了：steer 了没读到的用户消息标已取消，不收回重发", async () => {
    const t = steerHarness((dir) => [holdTurn(dir, { ignoreInterrupt: true }), { messageDeltas: ["不该跑"] }]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.tool");
    await expect(t.driver.send(s.id, user(2, "插一句"))).resolves.toEqual({ kind: "written", midTurn: true });
    const stopping = t.driver.interrupt(s.id);
    process.kill(t.store.get(s.id)!.pid!, "SIGKILL");
    await stopping;
    expect(await t.waitFor("session.exited")).toMatchObject({ reason: "crash", messageIds: [1] });
    expect(t.of("message.cancelled")).toEqual([expect.objectContaining({ messageIds: [2], reason: "stop" })]);
    expect(t.of("message.requeued")).toEqual([]);
  });
});

const realSleepCodex = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("CodexDriver 性格设定、模式改了不重启（下一条前面加说明）", () => {
  let f: PersonaFixture | undefined;
  afterEach(() => {
    f?.cleanup();
    f = undefined;
  });
  function personaHarness(turns: (dir: string) => FakeCodexTurnScript[] = () => [], driver: Partial<CodexDriverOptions> = {}): CodexTestHarness {
    f = makePersonaFixture();
    const t = makeCodexHarness({ driver: { personaNote: f.personaNote, ...driver }, personaRevision: f.revision });
    writeFileSync(join(t.dir, "script.json"), JSON.stringify({ turns: turns(t.dir) }));
    return t;
  }
  /** 交给 codex 的每一条（turn/start、turn/steer）的文字。 */
  const inputs = (t: CodexTestHarness) =>
    t
      .rpcIn()
      .filter((r) => r.method === "turn/start" || r.method === "turn/steer")
      .map((r) => (r.params as { input: Array<{ text: string }> }).input[0]!.text);
  const procs = (t: CodexTestHarness) => t.log().filter((e) => e.kind === "argv");
  async function turn(t: CodexTestHarness, sessionId: SessionId, id: number, text: string, n: number): Promise<void> {
    await t.driver.send(sessionId, user(id, text));
    await t.waitFor("turn.ended", undefined, n);
  }

  it("用户在资料页改：不重启，下一条前面带完整的新内容，只带一次", async () => {
    const t = personaHarness();
    const s = t.addSession();
    await turn(t, s.id, 1, "一", 1);
    f!.userEdit({ text: "以后回复都用列表。" });
    await turn(t, s.id, 2, "二", 2);
    await turn(t, s.id, 3, "三", 3);
    expect(procs(t)).toHaveLength(1);
    const [, second, third] = inputs(t);
    expect(second).toMatch(/^【系统】你的记忆刚更新了，以下面这份为准：/);
    expect(second).toContain("以后回复都用列表。");
    expect(second!.endsWith("\n\n二")).toBe(true);
    expect(third).toBe("三");
  });

  it("连改两次：只带最新的一份", async () => {
    const t = personaHarness();
    const s = t.addSession();
    await turn(t, s.id, 1, "一", 1);
    f!.userEdit({ text: "第一版" });
    f!.userEdit({ text: "第二版" });
    await turn(t, s.id, 2, "二", 2);
    expect(inputs(t)[1]).toContain("第二版");
    expect(inputs(t)[1]).not.toContain("第一版");
  });

  it("改模型还是重启（thread/resume）；恢复的线程按沿用最初的说明算，同时改的性格设定照样带", async () => {
    const t = personaHarness();
    const s = t.addSession();
    await turn(t, s.id, 1, "一", 1);
    f!.userEdit({ text: "新习惯" });
    t.store.rows.set(s.id, { ...t.store.get(s.id)!, model: "gpt-5.5" });
    await turn(t, s.id, 2, "二", 2);
    expect(procs(t)).toHaveLength(2);
    expect(t.rpcIn().filter((r) => r.method === "thread/resume")).toHaveLength(1);
    expect(inputs(t)[1]!.startsWith(`${RELAUNCH_NOTE}\n\n【系统】你的记忆刚更新了`)).toBe(true);
    expect(inputs(t)[1]).toContain("新习惯");
  });

  it("闲置关闭后 thread/resume 再起来：照样带说明、只带一次", async () => {
    const t = personaHarness(() => [], { idleCloseMs: 50 });
    const s = t.addSession();
    await turn(t, s.id, 1, "一", 1);
    await t.waitFor("session.exited");
    f!.userEdit({ text: "新习惯" });
    await turn(t, s.id, 2, "二", 2);
    await turn(t, s.id, 3, "三", 3);
    expect(procs(t)).toHaveLength(2);
    expect(t.rpcIn().filter((r) => r.method === "thread/resume")).toHaveLength(1);
    expect(inputs(t)[1]).toContain("新习惯");
    expect(inputs(t)[2]).toBe("三");
    expect(t.store.get(s.id)!.personaRevision).toBe(f!.revision());
  });

  it("新线程（thread/start；thread/resume 找不到线程退回 thread/start 也算）：按最新的拼，不带说明", async () => {
    const t = personaHarness(() => [], { idleCloseMs: 50 });
    const s = t.addSession();
    f!.userEdit({ text: "第一版" });
    await turn(t, s.id, 1, "一", 1);
    expect(inputs(t)[0]).toBe("一");
    await t.waitFor("session.exited");
    f!.userEdit({ text: "第二版" });
    writeFileSync(join(t.dir, "script.json"), JSON.stringify({ failResumeWith: "no rollout found" }));
    await turn(t, s.id, 2, "二", 2);
    expect(t.rpcIn().filter((r) => r.method === "thread/start")).toHaveLength(2);
    // 拼这一条时还以为会恢复，带上了说明（多带一次无害）；之后的不再带
    await turn(t, s.id, 3, "三", 3);
    expect(inputs(t)[2]).toBe("三");
  });

  it("撤销：带撤销后的内容", async () => {
    const t = personaHarness();
    const s = t.addSession();
    await turn(t, s.id, 1, "一", 1);
    f!.userEdit({ text: "新习惯" });
    await turn(t, s.id, 2, "二", 2);
    f!.revert();
    await turn(t, s.id, 3, "三", 3);
    expect(inputs(t)[2]).toMatch(/^【系统】你的记忆刚更新了/);
    expect(inputs(t)[2]).toContain("小林的习惯");
    expect(procs(t)).toHaveLength(1);
  });

  it("项目经理自己 hub memory set 改的：只带一句已生效", async () => {
    const t = personaHarness();
    const s = t.addSession();
    await turn(t, s.id, 1, "一", 1);
    f!.selfEdit("- [rule] 我自己记的");
    await turn(t, s.id, 2, "二", 2);
    expect(inputs(t)[1]).toBe("【系统】你刚改的记忆已生效。\n\n二");
  });

  it("turn/steer 中途交的那条带上；停止时没读到，下一条再带", async () => {
    const t = personaHarness((dir) => [{ holdFile: join(dir, "go1"), messageDeltas: ["完"] }, { holdFile: join(dir, "go2"), messageDeltas: ["完"] }, { messageDeltas: ["好"] }]);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.tool");
    f!.userEdit({ text: "第一版" });
    await expect(t.driver.send(s.id, user(2, "插一句"))).resolves.toEqual({ kind: "written", midTurn: true });
    expect(inputs(t)[1]).toContain("第一版");
    writeFileSync(join(t.dir, "go1"), "");
    expect(await t.waitFor("turn.ended")).toMatchObject({ messageIds: [1, 2] });
    await t.driver.send(s.id, user(3, "再开始"));
    await t.waitFor("agent.tool", undefined, 2);
    f!.userEdit({ text: "第二版" });
    await expect(t.driver.send(s.id, user(4, "插一句"))).resolves.toEqual({ kind: "written", midTurn: true });
    expect(inputs(t)[3]).toContain("第二版");
    await t.driver.interrupt(s.id);
    await t.waitFor("message.cancelled");
    await t.waitFor("turn.ended", undefined, 2);
    await turn(t, s.id, 5, "五", 3);
    expect(inputs(t).at(-1)).toContain("第二版");
    expect(inputs(t).at(-1)!.endsWith("\n\n五")).toBe(true);
    expect(procs(t)).toHaveLength(1);
  });
});

describe("codex-protocol 可写范围纯函数", () => {
  const scope = { dataDir: "/Users/u/.agent-hub", writableDirs: ["/Users/u/.agent-hub/worktrees/1/2"] };
  const context = { readonly: false, writeScope: scope, cwd: "/Users/u/.agent-hub/worktrees/1/2" };

  it("改名（*** Move to:）的目标也算要改的文件：源在自己的工作目录、目标是 state/hub.sqlite → decline（审查用 tsx 复现过 accept）", () => {
    const item = { changes: [{ path: "/Users/u/.agent-hub/worktrees/1/2/a.txt", kind: { type: "update", move_path: "/Users/u/.agent-hub/state/hub.sqlite" } }] };
    expect(extractFileChangePaths(item)).toEqual(["/Users/u/.agent-hub/worktrees/1/2/a.txt", "/Users/u/.agent-hub/state/hub.sqlite"]);
    expect(decideFileChangeApproval(item, context)).toBe("decline");
    expect(decideFileChangeApproval({ changes: [{ path: "a.txt", kind: { type: "update", move_path: "b.txt" } }] }, context)).toBe("accept");
    expect(decideFileChangeApproval({ changes: [{ path: "a.txt", kind: { type: "update", move_path: null } }] }, context)).toBe("accept");
  });

  it("grantRoot 落在范围外就拒", () => {
    expect(decideFileChangeApproval({ paths: ["a.txt"], grantRoot: "/Users/u/.agent-hub" }, context)).toBe("decline");
    expect(decideFileChangeApproval({ paths: ["a.txt"], grantRoot: "/Users/u/.agent-hub/worktrees/1/2" }, context)).toBe("accept");
    expect(decideFileChangeApproval({ paths: ["a.txt"], grantRoot: "/tmp" }, context)).toBe("accept");
  });

  it("sandboxPolicy：包进了 OS 沙箱（含 Windows MXC 只读）用 externalSandbox；原生只读不给（沿用线程的权限档）；PM 无 writeScope 用 dangerFullAccess；vendor_only Worker 用 workspaceWrite", () => {
    const session = { cwd: "/Users/u/.agent-hub/worktrees/1/2", addDirs: ["/Users/u/.agent-hub/worktrees/1/3", "/x"] };
    expect(buildSandboxPolicy(session, false, scope, true)).toEqual({ type: "externalSandbox", networkAccess: "enabled" });
    expect(buildSandboxPolicy(session, true, scope, true)).toEqual({ type: "externalSandbox", networkAccess: "enabled" });
    expect(buildSandboxPolicy(session, true, scope, false)).toBeNull();
    expect(buildSandboxPolicy(session, false, null, false)).toEqual({ type: "dangerFullAccess" });
    expect(buildSandboxPolicy(session, false, scope, false)).toEqual({ type: "workspaceWrite", networkAccess: true, writableRoots: [session.cwd, "/x"] });
  });
});

describe("CodexDriver Windows MXC outer read-only sandbox (Option A)", () => {
  it("fails closed on win32 when both MXC and fusa-run.exe are unavailable without spawning codex", async () => {
    const readonlySpawn = vi.fn((base: { command: string; args: string[] }) => ({ ...base, osSandboxed: false }));
    const t = makeCodexHarness({
      driver: {
        platform: "win32",
        readonlySpawn,
      },
    });
    const s = t.addSession({ role: "worker", pmId: null, workerId: 21 });
    t.setReadonly(s.id, true);

    await expect(t.driver.send(s.id, user(1, "只读审查"))).rejects.toThrow(/OS 沙箱起不来/u);
    try {
      await t.driver.send(s.id, user(2, "再试一次"));
    } catch (err) {
      expect(err).toBeInstanceOf(DriverError);
      expect((err as DriverError).code).toBe("sandbox_unavailable");
      expect(String(err)).not.toMatch(/codex/iu);
    }
    expect(readonlySpawn).toHaveBeenCalled();
    expect(t.log()).toEqual([]);
  });

  it("runs win32 read-only codex under fusa_fallback with untrusted approvalPolicy, named-pipe HUB_SOCK preserved, fileChange declined and commandExecution accepted", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "fusa-codex-win-fb-")));
    try {
      const home = join(root, "home");
      const dataDir = join(root, "agent-hub");
      const stateDir = join(dataDir, "state");
      const workDir = join(root, "repo");
      const tmpRo = join(root, "ro-tmp");
      for (const d of [join(home, ".codex"), stateDir, workDir, tmpRo]) mkdirSync(d, { recursive: true });
      const promptFile = join(root, "prompt.md");
      writeFileSync(promptFile, "你是只读 Worker");
      const policy = buildReadonlyPolicy({ homeDir: home, stateDir, protectedRoots: [dataDir] });
      const fakeLogPath = join(root, "fake-codex.log");
      const fakeScriptPath = join(root, "script.json");
      writeFileSync(
        fakeScriptPath,
        JSON.stringify({
          turns: [
            {
              serverRequests: [
                { id: 911, method: "item/commandExecution/requestApproval", params: { itemId: "c1", command: "hub status" } },
                { id: 912, method: "item/fileChange/requestApproval", params: { itemId: "f1", paths: [join(workDir, "a.txt")] } },
              ],
              messageDeltas: ["fusa-fallback-readonly-ok"],
            },
          ],
        } satisfies FakeCodexScript),
      );
      const fakeCodexBin = writeExecutableNodeScript(join(root, "fake-codex"), FAKE_CODEX_SOURCE);
      const store = new MemorySessionStore();
      const s = {
        id: 78,
        conversationId: 78,
        role: "worker" as const,
        pmId: null,
        workerId: 78,
        vendor: "codex" as const,
        vendorSessionId: "",
        model: null,
        effort: null,
        cwd: workDir,
        addDirs: [],
        status: "idle" as const,
        pid: null,
        hasCompletedTurn: false,
        generation: 1,
        usage: { ...EMPTY_TOKEN_USAGE },
        lastEventAt: null,
        rateLimit: null,
        createdAt: 1,
        updatedAt: 1,
      };
      store.add(s);
      const driver = createCodexDriver({
        executablePath: fakeCodexBin,
        store,
        platform: "win32",
        homeDir: home,
        readonlySpawn: (base) => ({ ...base, osSandboxed: true, readonlyMode: "fusa_fallback" as const }),
        env: { FAKE_CODEX_LOG: fakeLogPath, FAKE_CODEX_SCRIPT: fakeScriptPath },
        prepareLaunch: async () => ({
          promptFile,
          env: { HUB_TOKEN: "tok-win-fb", HUB_SOCK: "\\\\.\\pipe\\fusa-hub-win-fb" },
          fingerprint: "fp-win-fb",
          readonly: policy,
          tmpDir: tmpRo,
        }),
      });
      try {
        const done = new Promise<void>((resolve) => {
          driver.onEvent((_id, ev) => {
            if (ev.type === "turn.ended") resolve();
          });
        });
        await expect(driver.send(s.id, user(1, "检查"))).resolves.toEqual({ kind: "written" });
        await done;

        const rpcs = readJsonLog<FakeCodexLogEntry>(fakeLogPath)
          .filter((e) => e.kind === "rpc_in")
          .map((e) => e.msg!);
        const startReq = rpcs.find((r) => r.method === "thread/start")!.params as {
          sandbox?: string;
          approvalPolicy?: string;
          config?: Record<string, unknown>;
        };
        expect(startReq.sandbox).toBe("read-only");
        expect(startReq.approvalPolicy).toBe("untrusted");
        expect(startReq.config?.["default_permissions"]).toBeUndefined();
        expect(startReq.config?.["shell_environment_policy.set"]).toEqual(
          expect.objectContaining({ HUB_SOCK: "\\\\.\\pipe\\fusa-hub-win-fb" }),
        );

        const turnReq = rpcs.find((r) => r.method === "turn/start")!.params as {
          approvalPolicy?: string;
          sandboxPolicy?: unknown;
        };
        expect(turnReq.approvalPolicy).toBe("untrusted");
        expect(turnReq.sandboxPolicy).toEqual({ type: "externalSandbox", networkAccess: "enabled" });

        expect(rpcs.find((r) => r.id === 911 && r.method === undefined)?.result).toEqual({ decision: "accept" });
        expect(rpcs.find((r) => r.id === 912 && r.method === undefined)?.result).toEqual({ decision: "decline" });
      } finally {
        await driver.shutdown();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("wraps win32 read-only codex in MXC with no read denials, externalSandbox turn policy, MCP gating, and bridged HUB_SOCK", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "fusa-codex-win-mxc-")));
    try {
      const home = join(root, "home");
      const customCodexHome = join(root, "custom-codex");
      const dataDir = join(root, "agent-hub");
      const stateDir = join(dataDir, "state");
      const workDir = join(root, "repo");
      const tmpRo = join(root, "ro-tmp");
      for (const d of [join(home, ".codex"), join(home, ".ssh"), join(home, ".claude"), customCodexHome, stateDir, workDir, tmpRo]) {
        mkdirSync(d, { recursive: true });
      }
      const codexAuth = join(home, ".codex", "auth.json");
      const codexCreds = join(home, ".codex", ".credentials.json");
      const customAuth = join(customCodexHome, "auth.json");
      const customCreds = join(customCodexHome, ".credentials.json");
      const sshKey = join(home, ".ssh", "id_rsa");
      const claudeCreds = join(home, ".claude", ".credentials.json");
      const uiToken = join(stateDir, "ui-token");
      const repoEnv = join(workDir, ".env");
      for (const f of [codexAuth, codexCreds, customAuth, customCreds, sshKey, claudeCreds, uiToken, repoEnv]) {
        writeFileSync(f, "secret");
      }

      let capturedInput: ReadonlySandboxInput | null = null;
      const readonlySpawn = vi.fn((base: { command: string; args: string[] }, input: ReadonlySandboxInput) => {
        capturedInput = input;
        return { ...base, osSandboxed: true, readonlyMode: "mxc" as const };
      });
      const promptFile = join(root, "prompt.md");
      writeFileSync(promptFile, "你是只读 Worker");
      const policy = buildReadonlyPolicy({
        homeDir: home,
        stateDir,
        env: { codex_home: customCodexHome },
        protectedRoots: [dataDir],
        connectors: { deny: ["jenkins/build", "amplitude/*"], extraAllow: ["slack/read_note"] },
      });
      const fakeLogPath = join(root, "fake-codex.log");
      const fakeScriptPath = join(root, "script.json");
      writeFileSync(
        fakeScriptPath,
        JSON.stringify({
          turns: [
            {
              serverRequests: [
                { id: 901, method: "item/commandExecution/requestApproval", params: { itemId: "c1", command: "del a.txt" } },
                { id: 902, method: "item/fileChange/requestApproval", params: { itemId: "f1", paths: [join(workDir, "a.txt")] } },
              ],
              messageDeltas: ["mxc-readonly-ok"],
            },
          ],
        } satisfies FakeCodexScript),
      );
      const fakeCodexBin = writeExecutableNodeScript(join(root, "fake-codex"), FAKE_CODEX_SOURCE);
      const store = new MemorySessionStore();
      const s = {
        id: 77,
        conversationId: 77,
        role: "worker" as const,
        pmId: null,
        workerId: 77,
        vendor: "codex" as const,
        vendorSessionId: "",
        model: null,
        effort: null,
        cwd: workDir,
        addDirs: [],
        status: "idle" as const,
        pid: null,
        hasCompletedTurn: false,
        generation: 1,
        usage: { ...EMPTY_TOKEN_USAGE },
        lastEventAt: null,
        rateLimit: null,
        createdAt: 1,
        updatedAt: 1,
      };
      store.add(s);
      const driver = createCodexDriver({
        executablePath: fakeCodexBin,
        store,
        platform: "win32",
        homeDir: home,
        readonlySpawn,
        env: {
          FAKE_CODEX_LOG: fakeLogPath,
          FAKE_CODEX_SCRIPT: fakeScriptPath,
          codex_home: customCodexHome,
        },
        prepareLaunch: async () => ({
          promptFile,
          env: {
            HUB_TOKEN: "tok-win-ro",
            HUB_SOCK: "\\\\.\\pipe\\fusa-hub-win-ro",
          },
          fingerprint: "fp-win-ro",
          readonly: policy,
          tmpDir: tmpRo,
        }),
      });
      try {
        const done = new Promise<void>((resolve) => {
          driver.onEvent((_id, ev) => {
            if (ev.type === "turn.ended") resolve();
          });
        });
        await expect(driver.send(s.id, user(1, "检查"))).resolves.toEqual({ kind: "written" });
        await done;

        expect(readonlySpawn).toHaveBeenCalledTimes(1);
        expect(capturedInput).not.toBeNull();
        expect(capturedInput!.secretPaths).toBeUndefined();

        const mxcPolicy = buildWin32MxcFilesystemPolicy(
          {
            tmpDir: capturedInput!.tmpDir,
            stateDir: capturedInput!.stateDir,
            protectedRoots: capturedInput!.protectedRoots,
            writableDirs: capturedInput!.writableDirs,
            secretPaths: capturedInput!.secretPaths ?? [],
          },
          { driveRoots: [root] },
        );
        expect(mxcPolicy.deniedPaths).toEqual([]);

        expect(mxcPolicy.readwritePaths).toContain(tmpRo);
        expect(mxcPolicy.readwritePaths).toContain(join(home, ".codex"));
        expect(mxcPolicy.readwritePaths).toContain(customCodexHome);
        expect(mxcPolicy.readwritePaths).not.toContain(dataDir);
        expect(mxcPolicy.readwritePaths).not.toContain(stateDir);

        const rpcs = readJsonLog<FakeCodexLogEntry>(fakeLogPath)
          .filter((e) => e.kind === "rpc_in")
          .map((e) => e.msg!);
        const threadStart = rpcs.find((r) => r.method === "thread/start")!;
        const threadParams = threadStart.params as { sandbox?: string; config: Record<string, unknown> };
        expect(threadParams.sandbox).toBe("danger-full-access");
        expect(threadParams.config["default_permissions"]).toBeUndefined();
        expect(Object.keys(threadParams.config).some((k) => k.startsWith("permissions.hub_readonly."))).toBe(false);
        expect(threadParams.config["mcp_servers.amplitude.enabled"]).toBe(false);
        expect(threadParams.config["mcp_servers.jenkins.disabled_tools"]).toEqual(["build"]);
        expect(threadParams.config["mcp_servers.slack.tools.read_note.approval_mode"]).toBe("approve");
        const setEnv = threadParams.config["shell_environment_policy.set"] as Record<string, string>;
        expect(setEnv.HUB_TOKEN).toBe("tok-win-ro");
        expect(setEnv.HUB_SOCK).toBeUndefined();

        const turnStart = rpcs.find((r) => r.method === "turn/start")!;
        expect((turnStart.params as { sandboxPolicy?: unknown }).sandboxPolicy).toEqual({
          type: "externalSandbox",
          networkAccess: "enabled",
        });

        expect(rpcs.find((r) => r.id === 901 && r.method === undefined)?.result).toEqual({ decision: "decline" });
        expect(rpcs.find((r) => r.id === 902 && r.method === undefined)?.result).toEqual({ decision: "decline" });
      } finally {
        await driver.shutdown();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["darwin", "linux"] as const)("keeps native hub_readonly profile untouched on %s without calling outer readonlySpawn", async (platform) => {
    const readonlySpawn = vi.fn((base: { command: string; args: string[] }) => ({ ...base, osSandboxed: true }));
    const dataDir = "/tmp/codex-ro-driver-data";
    const t = makeCodexHarness({
      driver: { platform, readonlySpawn },
    });
    const s = t.addSession({ role: "worker", pmId: null, workerId: 22 });
    t.setReadonly(s.id, buildReadonlyPolicy({ homeDir: "/Users/u", stateDir: `${dataDir}/state`, protectedRoots: [dataDir] }));
    await expect(t.driver.send(s.id, user(1, "原生只读"))).resolves.toEqual({ kind: "written" });
    await t.waitFor("turn.ended");

    expect(readonlySpawn).not.toHaveBeenCalled();
    const start = t.rpcIn().find((r) => r.method === "thread/start")!;
    expect(start.params).not.toHaveProperty("sandbox");
    const config = (start.params as { config: Record<string, unknown> }).config;
    expect(config["default_permissions"]).toBe("hub_readonly");
    expect(config).not.toHaveProperty("permissions.hub_readonly.filesystem");
    const turn = t.rpcIn().find((r) => r.method === "turn/start")!;
    expect(turn.params).not.toHaveProperty("sandboxPolicy");
  });
});

describe("CodexDriver 换代后的开场说明（session-preamble.ts）", () => {
  /** 交给 codex 的每一条（turn/start、turn/steer）的文字。 */
  const inputs = (t: CodexTestHarness) =>
    t
      .rpcIn()
      .filter((r) => r.method === "turn/start" || r.method === "turn/steer")
      .map((r) => (r.params as { input: Array<{ text: string }> }).input[0]!.text);

  it("第一条写进去的前面带一次，之后不带；带着它的那一行处理中带 preamble 标记", async () => {
    const ledger = fakePreambleLedger();
    const t = makeCodexHarness({ driver: { sessionPreamble: ledger.sessionPreamble } });
    ledger.watch(t.driver);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "接着说"));
    await t.waitFor("turn.ended");
    await t.driver.send(s.id, { messageIds: [2], source: "system", text: "汇报" });
    await t.waitFor("turn.ended", undefined, 2);
    expect(inputs(t)).toEqual([`${PREAMBLE}\n\n接着说`, "汇报"]);
    expect(t.of("message.processing").map((e) => e.preamble ?? false)).toEqual([true, false]);
  });

  it("命令那一行不带，留给下一条", async () => {
    const ledger = fakePreambleLedger();
    const t = makeCodexHarness({ driver: { sessionPreamble: ledger.sessionPreamble } });
    ledger.watch(t.driver);
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "/compact"));
    await t.waitFor("turn.ended");
    await t.driver.send(s.id, user(2, "二"));
    await t.waitFor("turn.ended", undefined, 2);
    expect(inputs(t).at(-1)).toBe(`${PREAMBLE}\n\n二`);
  });
});

describe("找不到 codex 程序", () => {
  it("send 抛可重试的 DriverError(codex_not_found)，不是 claude_not_found", async () => {
    const t = makeCodexHarness({ driver: { executablePath: "/nonexistent/codex" } });
    const s = t.addSession();
    const err = await t.driver.send(s.id, user(1, "hi")).catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe("codex_not_found");
    expect((err as { retryable?: boolean }).retryable).toBe(true);
  });
});

describe("CodexDriver 流式补丁文件路径早捕获", () => {
  it("fileChange 的 item/started 尚无路径时，item/fileChange/patchUpdated 的第一个路径提前发 agent.tool_preview；同一路径不重复发，不重复发 agent.tool", async () => {
    const t = makeCodexHarness({
      script: {
        turns: [
          {
            tools: [
              {
                id: "fc-stream-1",
                type: "fileChange",
                changes: [],
                patchUpdates: [
                  [{ path: "src/codex-early.ts", kind: { type: "update" }, diff: "@@" }],
                  [{ path: "src/codex-early.ts", kind: { type: "update" }, diff: "@@\n+const x = 1;" }],
                  [
                    { path: "src/codex-early.ts", kind: { type: "update" }, diff: "@@\n+const x = 1;" },
                    { path: "src/other.ts", kind: { type: "add" }, diff: "+y" },
                  ],
                ],
              },
            ],
            messageDeltas: ["改好了"],
          },
        ],
      },
    });
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "改文件"));
    await t.waitFor("turn.ended");

    expect(t.of("agent.tool")).toHaveLength(1);
    expect(t.of("agent.tool_preview")).toEqual([
      expect.objectContaining({
        toolUseId: expect.stringMatching(/"fc-stream-1"\]$/u),
        name: "fileChange",
        input: { file_path: "src/codex-early.ts" },
      }),
    ]);
  });

  it("item/started 已带路径时 patchUpdated 给同一路径不再发预览", async () => {
    const t = makeCodexHarness({
      script: {
        turns: [
          {
            tools: [
              {
                id: "fc-known",
                type: "fileChange",
                changes: [{ path: "src/known.ts", kind: { type: "update" } }],
                patchUpdates: [[{ path: "src/known.ts", kind: { type: "update" }, diff: "@@" }]],
              },
            ],
            messageDeltas: ["好"],
          },
        ],
      },
    });
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "改"));
    await t.waitFor("turn.ended");
    expect(t.of("agent.tool_preview")).toEqual([]);
  });
});

describe("CodexDriver tokenUsage 口径与跨轮/恢复累计", () => {
  it("preserves a previous context after a quota failure with zero token usage", async () => {
    const total = { inputTokens: 118_111, cachedInputTokens: 115_250, outputTokens: 500 };
    const t = makeCodexHarness({ script: { turns: [
      { messageDeltas: ["Working"], tokenUsage: { last: total, total } },
      { status: "failed", errorMessage: "HTTP 429 quota exceeded", tokenUsage: {
        last: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 1 },
        total: { ...total, outputTokens: 501 },
      } },
    ] } });
    const row = t.addSession();
    await t.driver.send(row.id, user(101, "Start"));
    await t.waitFor("turn.ended");
    expect(t.store.get(row.id)?.usage.context).toBe(118_111);
    await t.driver.send(row.id, user(102, "Continue"));
    expect(await t.waitFor("turn.ended", undefined, 2)).toMatchObject({ ok: false });
    expect(t.store.get(row.id)?.usage.context).toBe(118_111);
  });

  it("含大额缓存命中时 context 等于真实 inputTokens（118111），绝不把 cachedInputTokens 再加一遍", async () => {
    const t = makeCodexHarness({
      script: {
        turns: [
          {
            messageDeltas: ["收到"],
            tokenUsage: {
              last: { inputTokens: 118_111, cachedInputTokens: 115_250, outputTokens: 500 },
              total: { inputTokens: 118_111, cachedInputTokens: 115_250, outputTokens: 500 },
            },
          },
        ],
      },
    });
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("turn.ended");
    expect(t.store.get(s.id)!.usage).toEqual({
      input: 2_861,
      cacheRead: 115_250,
      cacheWrite: 0,
      output: 500,
      context: 118_111,
    });
  });

  it("同一轮多次 thread/tokenUsage/updated（含重复相同 total）：实时 observe 与轮末 finish 口径完全一致", async () => {
    const t = makeCodexHarness();
    const holdFile = join(t.dir, "release-turn");
    writeFileSync(
      join(t.dir, "script.json"),
      JSON.stringify({
        turns: [
          {
            holdFile,
            preHoldTokenUsages: [
              {
                last: { inputTokens: 60_000, cachedInputTokens: 50_000, outputTokens: 200 },
                total: { inputTokens: 60_000, cachedInputTokens: 50_000, outputTokens: 200 },
              },
              {
                last: { inputTokens: 65_000, cachedInputTokens: 60_000, outputTokens: 300 },
                total: { inputTokens: 125_000, cachedInputTokens: 110_000, outputTokens: 500 },
              },
              {
                last: { inputTokens: 65_000, cachedInputTokens: 60_000, outputTokens: 300 },
                total: { inputTokens: 125_000, cachedInputTokens: 110_000, outputTokens: 500 },
              },
            ],
            messageDeltas: ["完成"],
          },
        ],
      }),
    );
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "多步执行"));
    await t.waitFor("agent.tool", (e) => e.toolUseId.endsWith('"hold-turn-1"]'));

    const deadline = Date.now() + 2_500;
    while (t.store.get(s.id)!.usage.context !== 65_000 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const liveUsage = { ...t.store.get(s.id)!.usage };
    expect(liveUsage).toEqual({
      input: 15_000,
      cacheRead: 110_000,
      cacheWrite: 0,
      output: 500,
      context: 65_000,
    });

    writeFileSync(holdFile, "go");
    await t.waitFor("turn.ended");
    expect(t.store.get(s.id)!.usage).toEqual(liveUsage);
  });

  it("同进程连续多轮、空闲关进程后 thread/resume 续跑、以及新建驱动实例冷恢复续跑：均只加当轮增量，不重复叠加历史 total", async () => {
    const t = makeCodexHarness({
      driver: { idleCloseMs: 60 },
      script: {
        startThreadId: "thr_multi_1",
        turns: [
          {
            messageDeltas: ["第一轮"],
            tokenUsage: {
              last: { inputTokens: 80_000, cachedInputTokens: 60_000, outputTokens: 400 },
              total: { inputTokens: 80_000, cachedInputTokens: 60_000, outputTokens: 400 },
            },
          },
          {
            messageDeltas: ["第二轮"],
            tokenUsage: {
              last: { inputTokens: 95_000, cachedInputTokens: 80_000, outputTokens: 600 },
              total: { inputTokens: 175_000, cachedInputTokens: 140_000, outputTokens: 1_000 },
            },
          },
        ],
      },
    });

    const s = t.addSession();
    await t.driver.send(s.id, user(1, "第一问"));
    await t.waitFor("turn.ended", undefined, 1);
    expect(t.store.get(s.id)!.usage).toEqual({
      input: 20_000,
      cacheRead: 60_000,
      cacheWrite: 0,
      output: 400,
      context: 80_000,
    });

    await t.driver.send(s.id, user(2, "第二问"));
    await t.waitFor("turn.ended", undefined, 2);
    expect(t.store.get(s.id)!.usage).toEqual({
      input: 35_000,
      cacheRead: 140_000,
      cacheWrite: 0,
      output: 1_000,
      context: 95_000,
    });

    // 等空闲关闭进程，走同一驱动实例下的 thread/resume 跑第三轮
    await t.waitFor("session.exited", undefined, 1);
    writeFileSync(
      join(t.dir, "script.json"),
      JSON.stringify({
        turns: [
          {
            messageDeltas: ["第三轮"],
            tokenUsage: {
              last: { inputTokens: 110_000, cachedInputTokens: 100_000, outputTokens: 500 },
              total: { inputTokens: 285_000, cachedInputTokens: 240_000, outputTokens: 1_500 },
            },
          },
        ],
      }),
    );
    await t.driver.send(s.id, user(3, "第三问"));
    await t.waitFor("turn.ended", undefined, 3);
    expect(t.rpcIn().filter((r) => r.method === "thread/resume")).toHaveLength(1);
    expect(t.store.get(s.id)!.usage).toEqual({
      input: 45_000,
      cacheRead: 240_000,
      cacheWrite: 0,
      output: 1_500,
      context: 110_000,
    });

    // 模拟守护进程重启：用全新驱动实例读取已有会话行（含历史 usage）并走 thread/resume 跑第四轮（两步 + 重复通知）
    const cold = makeCodexHarness({
      script: {
        turns: [
          {
            messageDeltas: ["第四轮"],
            tokenUsages: [
              {
                last: { inputTokens: 115_000, cachedInputTokens: 110_000, outputTokens: 300 },
                total: { inputTokens: 400_000, cachedInputTokens: 350_000, outputTokens: 1_800 },
              },
              {
                last: { inputTokens: 118_111, cachedInputTokens: 115_250, outputTokens: 200 },
                total: { inputTokens: 518_111, cachedInputTokens: 465_250, outputTokens: 2_000 },
              },
              {
                last: { inputTokens: 118_111, cachedInputTokens: 115_250, outputTokens: 200 },
                total: { inputTokens: 518_111, cachedInputTokens: 465_250, outputTokens: 2_000 },
              },
            ],
          },
        ],
      },
    });
    const persisted = t.store.get(s.id)!;
    const sCold = cold.addSession({
      vendorSessionId: persisted.vendorSessionId,
      hasCompletedTurn: true,
      usage: { ...persisted.usage },
    });
    await cold.driver.send(sCold.id, user(4, "第四问"));
    await cold.waitFor("turn.ended");
    expect(cold.rpcIn().filter((r) => r.method === "thread/resume")).toHaveLength(1);
    expect(cold.store.get(sCold.id)!.usage).toEqual({
      input: 52_861,
      cacheRead: 465_250,
      cacheWrite: 0,
      output: 2_000,
      context: 118_111,
    });
  });

  it("thread/resume 失败自动回退 thread/start 开启新线程时：保留历史 usage 并累加新线程增量，不倒退不出负数", async () => {
    const t = makeCodexHarness({
      script: {
        failResumeWith: "no rollout found for thr_old",
        startThreadId: "thr_reborn",
        turns: [
          {
            messageDeltas: ["新线程首轮"],
            tokenUsage: {
              last: { inputTokens: 12_000, cachedInputTokens: 2_000, outputTokens: 150 },
              total: { inputTokens: 12_000, cachedInputTokens: 2_000, outputTokens: 150 },
            },
          },
        ],
      },
    });
    const s = t.addSession({
      vendorSessionId: "thr_old",
      hasCompletedTurn: true,
      usage: {
        input: 30_000,
        cacheRead: 90_000,
        cacheWrite: 0,
        output: 800,
        context: 95_000,
      },
    });
    await t.driver.send(s.id, user(1, "继续"));
    await t.waitFor("turn.ended");
    expect(t.store.get(s.id)!.usage).toEqual({
      input: 40_000,
      cacheRead: 92_000,
      cacheWrite: 0,
      output: 950,
      context: 12_000,
    });
  });

  it("守护进程重启后冷 thread/resume：app-server 重放的恢复前最后一条用量只校准基线，不把上一轮最后一步再算进本轮", async () => {
    const t = makeCodexHarness();
    const holdFile = join(t.dir, "release-cold-turn");
    // 恢复前线程累计：total=285000/240000/1500，最后一步 last=110000/100000/500（对应会话行已持久化的 usage）
    writeFileSync(
      join(t.dir, "script.json"),
      JSON.stringify({
        resumeReplayTokenUsage: {
          turnId: "turn-before-restart",
          tokenUsage: {
            last: { inputTokens: 110_000, cachedInputTokens: 100_000, outputTokens: 500 },
            total: { inputTokens: 285_000, cachedInputTokens: 240_000, outputTokens: 1_500 },
          },
        },
        turns: [
          {
            holdFile,
            preHoldTokenUsages: [
              {
                last: { inputTokens: 115_000, cachedInputTokens: 110_000, outputTokens: 300 },
                total: { inputTokens: 400_000, cachedInputTokens: 350_000, outputTokens: 1_800 },
              },
            ],
            messageDeltas: ["恢复后第一轮"],
          },
        ],
      }),
    );
    const s = t.addSession({
      vendorSessionId: "thr_cold_replay",
      hasCompletedTurn: true,
      usage: { input: 45_000, cacheRead: 240_000, cacheWrite: 0, output: 1_500, context: 110_000 },
    });
    await t.driver.send(s.id, user(1, "继续"));
    await t.waitFor("agent.tool", (e) => e.toolUseId.endsWith('"hold-turn-1"]'));

    const expected = { input: 50_000, cacheRead: 350_000, cacheWrite: 0, output: 1_800, context: 115_000 };
    const deadline = Date.now() + 2_500;
    while (t.store.get(s.id)!.usage.context !== 115_000 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    // 轮中实时：只加本轮第一步（5000 未缓存 + 110000 缓存读 + 300 输出），不含重放的 110000/100000/500
    expect(t.store.get(s.id)!.usage).toEqual(expected);

    writeFileSync(holdFile, "go");
    await t.waitFor("turn.ended");
    expect(t.rpcIn().filter((r) => r.method === "thread/resume")).toHaveLength(1);
    expect(t.store.get(s.id)!.usage).toEqual(expected);
  });

  it("同一驱动实例热恢复时重放的 total 比已记录基线还旧（崩溃前最后一步没落进 rollout）：只把基线校准到重放值，不把旧 last 再算一遍", async () => {
    const t = makeCodexHarness({
      driver: { idleCloseMs: 60 },
      script: {
        startThreadId: "thr_hot_regress",
        turns: [
          {
            messageDeltas: ["第一轮"],
            tokenUsages: [
              {
                last: { inputTokens: 80_000, cachedInputTokens: 60_000, outputTokens: 400 },
                total: { inputTokens: 80_000, cachedInputTokens: 60_000, outputTokens: 400 },
              },
              {
                last: { inputTokens: 95_000, cachedInputTokens: 80_000, outputTokens: 600 },
                total: { inputTokens: 175_000, cachedInputTokens: 140_000, outputTokens: 1_000 },
              },
            ],
          },
        ],
      },
    });
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "第一问"));
    await t.waitFor("turn.ended", undefined, 1);
    const afterFirst = { input: 35_000, cacheRead: 140_000, cacheWrite: 0, output: 1_000, context: 95_000 };
    expect(t.store.get(s.id)!.usage).toEqual(afterFirst);
    await t.waitFor("session.exited", undefined, 1);

    // codex 只落盘到第一步：恢复后重放的是第一步的 total/last
    writeFileSync(
      join(t.dir, "script.json"),
      JSON.stringify({
        resumeReplayTokenUsage: {
          turnId: "turn-1",
          tokenUsage: {
            last: { inputTokens: 80_000, cachedInputTokens: 60_000, outputTokens: 400 },
            total: { inputTokens: 80_000, cachedInputTokens: 60_000, outputTokens: 400 },
          },
        },
        turns: [
          {
            messageDeltas: ["第二轮"],
            tokenUsage: {
              last: { inputTokens: 90_000, cachedInputTokens: 85_000, outputTokens: 200 },
              total: { inputTokens: 170_000, cachedInputTokens: 145_000, outputTokens: 600 },
            },
          },
        ],
      }),
    );
    await t.driver.send(s.id, user(2, "第二问"));
    await t.waitFor("turn.ended", undefined, 2);
    expect(t.rpcIn().filter((r) => r.method === "thread/resume")).toHaveLength(1);
    expect(t.store.get(s.id)!.usage).toEqual({ input: 40_000, cacheRead: 225_000, cacheWrite: 0, output: 1_200, context: 90_000 });
  });

  it("同一连接上别的线程（如子 agent）的 thread/tokenUsage/updated 不计入本会话，也不改本线程的累计基线", async () => {
    const t = makeCodexHarness();
    const holdFile = join(t.dir, "release-foreign");
    writeFileSync(
      join(t.dir, "script.json"),
      JSON.stringify({
        startThreadId: "thr_main",
        turns: [
          {
            holdFile,
            preHoldTokenUsages: [
              {
                last: { inputTokens: 60_000, cachedInputTokens: 50_000, outputTokens: 200 },
                total: { inputTokens: 60_000, cachedInputTokens: 50_000, outputTokens: 200 },
              },
              {
                threadId: "thr_subagent",
                turnId: "turn-sub-1",
                last: { inputTokens: 9_000, cachedInputTokens: 0, outputTokens: 50 },
                total: { inputTokens: 9_000, cachedInputTokens: 0, outputTokens: 50 },
              },
            ],
            tokenUsage: {
              last: { inputTokens: 65_000, cachedInputTokens: 60_000, outputTokens: 300 },
              total: { inputTokens: 125_000, cachedInputTokens: 110_000, outputTokens: 500 },
            },
            messageDeltas: ["完成"],
          },
        ],
      }),
    );
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.tool", (e) => e.toolUseId.endsWith('"hold-turn-1"]'));
    writeFileSync(holdFile, "go");
    await t.waitFor("turn.ended");
    expect(t.store.get(s.id)!.usage).toEqual({ input: 15_000, cacheRead: 110_000, cacheWrite: 0, output: 500, context: 65_000 });
  });

  it("冷启动 prepareLaunch 期间 isBusy 为真；end() 介入后抛 session_ended 且不发 turn/start", async () => {
    let releasePrepare!: () => void;
    let enteredPrepare!: () => void;
    const prepareEntered = new Promise<void>((r) => (enteredPrepare = r));
    const prepareGate = new Promise<void>((r) => (releasePrepare = r));

    const t = makeCodexHarness({
      driver: {
        prepareLaunch: async (session) => {
          enteredPrepare();
          await prepareGate;
          const promptFile = join(t.dir, `prompt-${session.id}.md`);
          writeFileSync(promptFile, "hi");
          return { promptFile, env: {}, fingerprint: "fp-codex-race" };
        },
      },
    });
    const s = t.addSession();
    const sendPromise = t.driver.send(s.id, user(1, "hello"));
    await prepareEntered;
    expect(t.driver.isBusy(s.id)).toBe(true);

    const endPromise = t.driver.end(s.id);
    releasePrepare();
    await expect(sendPromise).rejects.toThrow(/session_ended/);
    await endPromise;
    expect(t.driver.isBusy(s.id)).toBe(false);
    expect(t.rpcIn().filter((r) => r.method === "turn/start")).toHaveLength(0);
  });

  it("thread/resume 遇到 401/403 鉴权或封禁错误时抛不可重试 auth_failed 并保留原 vendorSessionId，不盲目降级 thread/start", async () => {
    for (const failResumeWith of ["401 Unauthorized: token expired", "HTTP 403 PERMISSION_DENIED: account suspended"]) {
      const t = makeCodexHarness({
        script: {
          failResumeWith,
          startThreadId: "thr_should_not_create",
        },
      });
      const s = t.addSession({
        hasCompletedTurn: true,
        vendorSessionId: "thr_saved_keep",
      });

      await expect(t.driver.send(s.id, user(1, "你好")), failResumeWith).rejects.toMatchObject({
        code: "auth_failed",
        retryable: false,
      });
      expect(t.store.get(s.id)!.vendorSessionId, failResumeWith).toBe("thr_saved_keep");
      expect(t.rpcIn().map((r) => r.method), failResumeWith).toEqual(["initialize", "initialized", "thread/resume"]);
    }
  });

  it.each([
    "request timeout",
    "connect ETIMEDOUT 198.51.100.1:443",
    "HTTP 503 Service Unavailable",
    "database is locked",
    "Failed to load thread thr_saved_keep: database is locked",
    "Internal server error",
  ])("thread/resume 遇到非白名单错误（%s）时抛 spawn_failed 并保留原 vendorSessionId", async (failResumeWith) => {
    const t = makeCodexHarness({
      script: {
        failResumeWith,
        startThreadId: "thr_should_not_create",
      },
    });
    const s = t.addSession({
      hasCompletedTurn: true,
      vendorSessionId: "thr_saved_keep",
    });

    await expect(t.driver.send(s.id, user(1, "你好")), failResumeWith).rejects.toMatchObject({
      code: "spawn_failed",
      retryable: true,
    });
    expect(t.store.get(s.id)!.vendorSessionId, failResumeWith).toBe("thr_saved_keep");
    expect(t.rpcIn().map((r) => r.method), failResumeWith).toEqual(["initialize", "initialized", "thread/resume"]);
  });

  it("thread/resume 遇到 rate_limit_exceeded 时抛不可重试 quota_exceeded 并保留原 vendorSessionId", async () => {
    const t = makeCodexHarness({
      script: {
        failResumeWith: "rate_limit_exceeded",
        startThreadId: "thr_should_not_create",
      },
    });
    const s = t.addSession({
      hasCompletedTurn: true,
      vendorSessionId: "thr_saved_keep",
    });

    await expect(t.driver.send(s.id, user(1, "你好"))).rejects.toMatchObject({
      code: "quota_exceeded",
      retryable: false,
    });
    expect(t.store.get(s.id)!.vendorSessionId).toBe("thr_saved_keep");
    expect(t.rpcIn().map((r) => r.method)).toEqual(["initialize", "initialized", "thread/resume"]);
  });

  it.each([
    "corrupt rollout file for thr_old",
    "rollout file is malformed",
    "INVALID_THINKING_SIGNATURE",
    "Failed to rebuild agent: incompatible account history",
  ])("thread/resume 命中白名单错误（%s）时回退 thread/start 并更新 vendorSessionId", async (failResumeWith) => {
    const t = makeCodexHarness({
      script: {
        failResumeWith,
        startThreadId: "thr_recovered_fresh",
        turns: [{ messageDeltas: ["recovered ok"] }],
      },
    });
    const s = t.addSession({
      hasCompletedTurn: true,
      vendorSessionId: "thr_old",
    });

    await t.driver.send(s.id, user(1, "你好"));
    const ended = await t.waitFor("turn.ended");
    expect(ended.ok, failResumeWith).toBe(true);
    expect(t.store.get(s.id)!.vendorSessionId, failResumeWith).toBe("thr_recovered_fresh");
    expect(t.rpcIn().map((r) => r.method), failResumeWith).toEqual([
      "initialize",
      "initialized",
      "thread/resume",
      "thread/start",
      "turn/start",
    ]);
  });

  it("turn/completed 命中 403 或跨账号签名损坏时退休进程，session_poisoned 下轮干净新开 thread/start", async () => {
    const t = makeCodexHarness({
      driver: { idleCloseMs: 600_000 },
      script: {
        startThreadId: "thr_new_after_poison",
        turns: [
          { status: "failed", errorMessage: "INVALID_THINKING_SIGNATURE" },
          { messageDeltas: ["new thread ok"] },
        ],
      },
    });
    const s = t.addSession({ hasCompletedTurn: true, vendorSessionId: "thr_old_poisoned" });

    await t.driver.send(s.id, user(1, "first"));
    const ended1 = await t.waitFor("turn.ended");
    await t.waitFor("session.exited");
    expect(ended1).toMatchObject({ ok: false, error: { subtype: "session_poisoned" } });
    expect(t.store.get(s.id)!.pid).toBeNull();
    expect(t.store.get(s.id)!.hasCompletedTurn).toBe(false);

    writeFileSync(
      join(t.dir, "script.json"),
      JSON.stringify({ startThreadId: "thr_new_after_poison", turns: [{ messageDeltas: ["new thread ok"] }] }),
    );
    await t.driver.send(s.id, user(2, "second"));
    const ended2 = await t.waitFor("turn.ended", undefined, 2);
    expect(ended2).toMatchObject({ ok: true });
    expect(t.store.get(s.id)!.vendorSessionId).toBe("thr_new_after_poison");
    expect(t.rpcIn().filter((r) => r.method === "thread/start")).toHaveLength(1);
  });
});
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
