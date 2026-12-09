// Arm C1: reconnects the original agy session read-only (requestPermission -> cancelled, no plan mode, no UUID copy) to preserve server-side KV cache.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ClientConnection,
  type LoadSessionRequest,
} from "@agentclientprotocol/sdk/unstable";
import { EMPTY_TOKEN_USAGE, PRODUCT_NAME } from "../../shared/index.ts";
import { closeAndWaitChild, killChildAndWait, termGroupAfterExit } from "../../daemon/driver/process.ts";
import { buildChildEnv } from "../../daemon/driver/protocol.ts";
import { ForkUnsupportedError, withoutHubEnv } from "../../daemon/handover/forker.ts";
import type { ForkHandle, ForkSource, ForkWriteResult, SessionForker } from "../../daemon/handover/forker.ts";
import { spawnOwnedProcess } from "../../daemon/platform/index.ts";
import { trackChild } from "../../daemon/process-ledger.ts";
import { applyAcpConfigOptions, decideAcpContinuationFallback, supportsAcpLoadSession } from "../_common/acp/handshake.ts";
import { mergeAcpPromptUsage } from "../_common/acp/protocol.ts";
import { agyAcpConfigOptions, agyAdditionalDirs, isAgySessionNotFoundError } from "./acp-config.ts";
import { existingAgyGeminiDir } from "./gemini-dir.ts";
import { agyIsolatedHomeEnv } from "./paths.ts";
import { existingAgyPromptRules } from "./rules.ts";

export const AGY_HANDOVER_FORKER_ID = "agy-same-session";
const STDERR_TAIL_CHARS = 2_000;
const CLOSE_SESSION_GRACE_MS = 200;

export interface AgyHandoverOptions {
  platform?: string;
}

export function buildAgyHandoverAcpArgs(geminiDir?: string | null): readonly string[] {
  return geminiDir ? ["acp", "--sandbox=false", "--gemini-dir", geminiDir] : ["acp", "--sandbox=false"];
}

export function resolveAgyHandoverAdditionalDirs(src: ForkSource): string[] {
  const rules = src.launch.promptFile.trim() && existingAgyPromptRules(src.launch.promptFile);
  return agyAdditionalDirs(src.cwd, rules ? [...src.addDirs, rules] : src.addDirs);
}

function throwHandoverError(error: unknown, sessionId: string): never {
  if (error instanceof RequestError && (error.code === -32601 || isAgySessionNotFoundError(error))) {
    throw new ForkUnsupportedError(`agy 无法打开原对话 ${sessionId}`);
  }
  throw error;
}

interface ActivePromptHandle {
  conn: ClientConnection | null;
  prompting: boolean;
}

async function closeAcpSessionGracefully(conn: ClientConnection, sessionId: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      conn.agent.request(methods.agent.session.close, { sessionId }).catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_SESSION_GRACE_MS);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function promptHandover(
  child: ChildProcessWithoutNullStreams,
  src: ForkSource,
  sessionId: string,
  prompt: string,
  signal: AbortSignal,
  active: ActivePromptHandle,
): Promise<ForkWriteResult> {
  let text = "";
  let contextUsed: number | null = null;
  const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
  const conn = client({ name: PRODUCT_NAME })
    .onRequest(methods.client.session.requestPermission, () => ({ outcome: { outcome: "cancelled" } }))
    .onNotification(methods.client.session.update, ({ params }) => {
      const { update } = params;
      if (!active.prompting || params.sessionId !== sessionId) return;
      if (update.sessionUpdate === "usage_update" && update.used > 0) contextUsed = update.used;
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        text += update.content.text;
      }
    })
    .connect(stream);
  active.conn = conn;

  const init = await conn.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
  const dirs = resolveAgyHandoverAdditionalDirs(src);
  if (dirs.length && !init.agentCapabilities?.sessionCapabilities?.additionalDirectories) {
    throw new ForkUnsupportedError("agy 无法为交接会话加载附加目录");
  }
  const params: LoadSessionRequest = { sessionId, cwd: src.cwd, mcpServers: [], ...(dirs.length ? { additionalDirectories: dirs } : {}) };
  const resumed = await conn.agent.request(methods.agent.session.resume, params).catch(async (error: unknown) => {
    const decision = decideAcpContinuationFallback({
      stage: "resume",
      error,
      supportsLoadSession: supportsAcpLoadSession(init),
      fallbackToNewOnFailure: false,
      isSessionNotFound: isAgySessionNotFoundError,
      lifecycle: {
        procClosing: child.killed,
        streamEnded: child.stdout.readableEnded || child.stdout.destroyed,
        childExited: child.exitCode !== null || child.signalCode !== null,
        shuttingDown: false,
        stopRequested: false,
        sessionEnded: false,
        aborted: signal.aborted,
      },
    });
    if (decision.kind === "load_session") {
      try {
        const loaded = await conn.agent.request(methods.agent.session.load, params);
        // Drain replay notifications before accepting prompt output.
        await Promise.resolve();
        await Promise.resolve();
        return loaded;
      } catch (loadError) {
        signal.throwIfAborted();
        throwHandoverError(loadError, sessionId);
      }
    }
    if (decision.reason === "not_recoverable") throwHandoverError(error, sessionId);
    throw error;
  });

  // Never switch to plan mode: Arm C2 swallows reply text and doubles latency.
  const proc = { acpConn: conn, configOptions: resumed.configOptions ?? [] };
  await applyAcpConfigOptions(proc, sessionId, src, agyAcpConfigOptions(), (message) => console.warn(message));
  active.prompting = true;
  const result = await conn.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: prompt }] });
  active.prompting = false;
  if (result.stopReason !== "end_turn") throw new Error(`agy 交接提前结束（${result.stopReason}）`);
  if (!signal.aborted && init.agentCapabilities?.sessionCapabilities?.close) {
    await closeAcpSessionGracefully(conn, sessionId);
  }
  return { text, usage: mergeAcpPromptUsage(EMPTY_TOKEN_USAGE, EMPTY_TOKEN_USAGE, result.usage, contextUsed) ?? { ...EMPTY_TOKEN_USAGE } };
}

export function createAgyHandoverForker(options: AgyHandoverOptions = {}): SessionForker {
  const platform = options.platform ?? process.platform;

  return {
    id: AGY_HANDOVER_FORKER_ID,
    kind: "same_session",

    async fork(src: ForkSource, signal: AbortSignal): Promise<ForkHandle> {
      signal.throwIfAborted();
      const sessionId = src.vendorSessionId.trim();
      if (sessionId === "") throw new ForkUnsupportedError("原会话没有 agy 会话编号");
      return { forkId: sessionId };
    },

    async write(src: ForkSource, fork: ForkHandle, prompt: string, signal: AbortSignal): Promise<ForkWriteResult> {
      signal.throwIfAborted();
      const sessionId = fork.forkId.trim();
      if (sessionId === "") throw new ForkUnsupportedError("原会话没有 agy 会话编号");
      const baseEnv = buildChildEnv(process.env, withoutHubEnv(src.launch).env);
      const env = {
        ...baseEnv,
        ...agyIsolatedHomeEnv({
          userHome: baseEnv.HOME ?? homedir(),
          platform,
          env: baseEnv,
          exists: existsSync,
        }),
      };
      const geminiDir = existingAgyGeminiDir(src.launch.promptFile);
      const spawned = spawnOwnedProcess(src.executablePath, [...buildAgyHandoverAcpArgs(geminiDir)], {
        cwd: src.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const child: ChildProcessWithoutNullStreams = spawned.child;
      trackChild(child, "handover:agy", { detached: spawned.detached });
      child.once("exit", () => termGroupAfterExit(child));
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS)));
      const active: ActivePromptHandle = { conn: null, prompting: false };
      let onAbort!: () => void;
      const stopped = new Promise<never>((_, reject) => {
        onAbort = () => {
          if (active.prompting && active.conn) {
            void active.conn.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
          }
          reject(signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        child.once("error", reject);
        child.once("close", (code, sig) => reject(new Error(`agy 退出 ${code ?? sig}`)));
      });
      let succeeded = false;
      const promptPromise = promptHandover(child, src, sessionId, prompt, signal, active);
      promptPromise.catch(() => {});
      try {
        try {
          const result = await Promise.race([promptPromise, stopped]);
          succeeded = true;
          return result;
        } finally {
          signal.removeEventListener("abort", onAbort);
          try {
            active.conn?.close(new Error("agy handover finished"));
          } catch {
          }
          if (succeeded && !signal.aborted) {
            await closeAndWaitChild(child, { graceMs: CLOSE_SESSION_GRACE_MS, signal });
          } else {
            await killChildAndWait(child);
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        if (stderr.trim() && error instanceof Error && !(error instanceof ForkUnsupportedError)) {
          throw new Error(`${error.message}：${stderr.trim()}`, { cause: error });
        }
        throw error;
      }
    },

    async remove(_fork: ForkHandle): Promise<void> {
      // Original agy session files stay intact for continuation or audit.
    },
  };
}

export const AGY_FORKERS: readonly SessionForker[] = [createAgyHandoverForker()];
