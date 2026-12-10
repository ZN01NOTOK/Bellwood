import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { writableStandardCaches } from "../../../daemon/driver/sandbox-runtime.ts";
import {
  RequestError,
  client,
  methods,
  type AnyMessage,
  type SessionNotification,
  type Stream,
} from "@agentclientprotocol/sdk/unstable";
import type { ReadonlySandboxInput } from "../../../daemon/driver/write-scope.ts";
import { MAX_MESSAGE_BYTES, PRODUCT_NAME, vendorSpec, type ChecklistUpdate, type ReadonlyPolicy } from "../../../shared/index.ts";
import { realpathOrSelf, type AcpProc } from "./driver-state.ts";
import { decideAcpPermission, describeAcpPermissionTool, isAcpPermissionAllowed } from "./protocol.ts";
import type { AcpDriverConfig, AcpLaunchContext } from "./types.ts";

export function buildAcpReadonlySandboxInput(
  sandboxCfg: AcpDriverConfig["readonlySandbox"],
  launch: AcpLaunchContext,
  policy: ReadonlyPolicy,
  sessionTmpDir: string,
): { input: ReadonlySandboxInput } {
  const tmpDir = realpathOrSelf(sessionTmpDir);

  const { row } = launch;
  const homeDir = realpathOrSelf(homedir());
  const realCwd = realpathOrSelf(row.cwd);
  const roProtectedRoots = launch.files.writeScope?.protectedRoots ?? policy.protectedRoots;
  const caches = writableStandardCaches(homeDir, { ...policy, protectedRoots: roProtectedRoots });
  const extraDirs = sandboxCfg?.writableDirs?.(homeDir, realCwd, launch) ?? [];
  const writableDirs = [...new Set([...caches, ...extraDirs.filter(d => existsSync(d)).map(realpathOrSelf)])];
  const writableFileGlobs = [
    ...(sandboxCfg?.writableFileGlobs?.(homeDir, realCwd, launch) ?? []),
  ];
  const secretPaths = [...new Set((sandboxCfg?.hiddenPaths?.(homeDir, realCwd, launch) ?? []).map(realpathOrSelf))];

  return {
    input: {
      tmpDir,
      ...(policy.stateDir ? { stateDir: policy.stateDir } : {}),
      ...(roProtectedRoots ? { protectedRoots: roProtectedRoots } : {}),
      writableDirs,
      writableFileGlobs,
      writableFileRegexes: [],
      ...(secretPaths.length > 0 ? { secretPaths } : {}),
      ...(policy.workerReadBoundary ? { workerReadBoundary: policy.workerReadBoundary } : {}),
    },
  };
}

export function createAcpStdioStream(
  child: ChildProcessWithoutNullStreams,
  handlers: { onWriteFailure(): void; onPromptWritten(): void },
): { stream: Stream; readableController: ReadableStreamDefaultController<AnyMessage> | null } {
  let readableController: ReadableStreamDefaultController<AnyMessage> | null = null;
  const readable = new ReadableStream<AnyMessage>({
    start(controller) {
      readableController = controller;
    },
    cancel() {
      readableController = null;
    },
  });
  const writable = new WritableStream<AnyMessage>({
    write: (message) => {
      if (child.stdin.destroyed || child.stdin.writableEnded) {
        handlers.onWriteFailure();
        throw new Error("ACP stdin is closed");
      }
      const serialized = JSON.stringify(message)
        .replaceAll(" ", "\\u2028")
        .replaceAll(" ", "\\u2029");
      return new Promise<void>((resolve, reject) => {
        child.stdin.write(`${serialized}\n`, (error) => {
          if (error) {
            handlers.onWriteFailure();
            reject(error);
            return;
          }
          if ("method" in message && message.method === "session/prompt") {
            handlers.onPromptWritten();
          }
          resolve();
        });
      });
    },
  });
  return { stream: { readable, writable }, readableController };
}

export function createAcpClientApp(
  config: AcpDriverConfig,
  deps: {
    proc(): AcpProc;
    isShuttingDown(): boolean;
    onSessionUpdate(params: SessionNotification): void;
    onChecklist(update: ChecklistUpdate): void;
  },
): ReturnType<typeof client> {
  const clientInfo = config.clientInfo ?? { name: PRODUCT_NAME, version: "0.0.0" };
  const fromExtension = vendorSpec(config.vendor).checklist.sources.includes("extension") ? config.checklist?.fromExtension : undefined;
  return client({ name: clientInfo.name })
    .onRequest(methods.client.session.requestPermission, async (ctx) => {
      const proc = deps.proc();
      const closing = proc.closing !== null || deps.isShuttingDown();
      const outcome = await decideAcpPermission(
        {
          vendor: config.vendor,
          request: ctx.params,
          readonlyPolicy: proc.readonlyPolicy,
          closing,
          signal: ctx.signal,
        },
        config.permissions,
      );
      if (
        !closing &&
        proc.closing === null &&
        !deps.isShuttingDown() &&
        !ctx.signal.aborted &&
        !isAcpPermissionAllowed(ctx.params, outcome)
      ) {
        proc.deniedPermission = {
          tool: describeAcpPermissionTool(ctx.params),
          readonly: proc.readonlyPolicy !== null,
          preDenyTextBufferLen: proc.textBuffer.length,
        };
      }
      return { outcome };
    })
    .onRequest(methods.client.elicitation.create, async (ctx) => {
      if (config.extensions?.onElicitation) {
        return config.extensions.onElicitation(ctx.params, ctx.signal);
      }
      return { action: "decline" };
    })
    .onRequest("*", async (ctx) => {
      const checklist = fromExtension?.(ctx.method, ctx.params);
      if (checklist) {
        if (!ctx.signal.aborted) deps.onChecklist(checklist);
        return {};
      }
      if (config.extensions?.onBlockingRequest) {
        const proc = deps.proc();
        const result = await config.extensions.onBlockingRequest({
          method: ctx.method,
          params: ctx.params,
          requestId: ctx.requestId,
          signal: ctx.signal,
          agent: ctx.agent,
          sessionId: proc.acpSessionId,
          readonlyPolicy: proc.readonlyPolicy,
        });
        if (result !== undefined) return result;
      }
      throw RequestError.methodNotFound(ctx.method);
    })
    .onNotification(methods.client.session.update, (ctx) => {
      deps.onSessionUpdate(ctx.params);
    })
    .onNotification("*", (ctx) => {
      const checklist = fromExtension?.(ctx.method, ctx.params);
      if (checklist) {
        deps.onChecklist(checklist);
        return;
      }
      config.extensions?.onNotification?.({
        method: ctx.method,
        params: ctx.params,
        sessionId: deps.proc().acpSessionId,
      });
    });
}

// JSON escaping can inflate text up to 6x; reserve extra room for the envelope.
export function guardAcpFrameSize(child: ChildProcessWithoutNullStreams, onOverflow: () => void): void {
  let partialLineBytes = 0;
  let overflowed = false;
  child.stdout.prependListener("data", (chunk: string) => {
    if (overflowed) return;
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf("\n", start);
      partialLineBytes += Buffer.byteLength(nl < 0 ? chunk.slice(start) : chunk.slice(start, nl));
      if (partialLineBytes > MAX_MESSAGE_BYTES * 8) {
        overflowed = true;
        child.stdout.destroy();
        onOverflow();
        return;
      }
      if (nl < 0) break;
      partialLineBytes = 0;
      start = nl + 1;
    }
  });
}
