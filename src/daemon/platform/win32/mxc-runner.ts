// Runs inside fusa-run's kill-on-close Job and bridges the MXC container's stdio to the parent.
import { readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import {
  HUB_CLI_TIMEOUT_MS,
  WIN_MXC_BRIDGE_MAX_CONCURRENT_CONNS,
  WIN_MXC_BRIDGE_MAX_REQUEST_BYTES,
  WIN_MXC_REQUEST_FILE_MAX_BYTES,
} from "../../../shared/limits.ts";
import { isWindowsNamedPipe } from "../../../shared/paths.ts";
import { buildWin32MxcCommandLine, type MxcRunnerConfig } from "./mxc-readonly.ts";
import { normalizePathForComparison } from "./path-key.ts";
import { firstEnvKey } from "./windows-cmd-shim-resolution.ts";

export function parseMxcRunnerCliArgs(argv: readonly string[]): MxcRunnerConfig {
  const flag = argv[0];
  const val = argv[1];
  if (!flag || !val) {
    throw new Error("Usage: mxc-runner.ts <--config-base64 <b64> | --config-file <path>>");
  }
  let rawJson: string;
  if (flag === "--config-base64") {
    if (Buffer.byteLength(val, "utf8") > WIN_MXC_REQUEST_FILE_MAX_BYTES * 2) {
      throw new Error("MXC inline base64 config exceeds maximum size");
    }
    rawJson = Buffer.from(val, "base64").toString("utf8");
  } else if (flag === "--config-file") {
    try {
      const size = statSync(val).size;
      if (size > WIN_MXC_REQUEST_FILE_MAX_BYTES) {
        throw new Error(`MXC config file exceeds ${WIN_MXC_REQUEST_FILE_MAX_BYTES} bytes`);
      }
      rawJson = readFileSync(val, "utf8");
    } finally {
      try {
        unlinkSync(val);
      } catch {
      }
    }
  } else {
    throw new Error(`Unknown mxc-runner flag: ${flag}`);
  }
  return JSON.parse(rawJson) as MxcRunnerConfig;
}

export interface LoopbackPipeBridge {
  endpoint: string;
  close(): Promise<void>;
}

export interface LoopbackPipeBridgeOptions {
  idleTimeoutMs?: number;
  maxRequestBytes?: number;
  maxConcurrentConns?: number;
}

export async function startHubPipeLoopbackBridge(
  pipePath: string,
  options?: LoopbackPipeBridgeOptions,
): Promise<LoopbackPipeBridge> {
  const idleTimeoutMs = options?.idleTimeoutMs ?? HUB_CLI_TIMEOUT_MS;
  const maxRequestBytes = options?.maxRequestBytes ?? WIN_MXC_BRIDGE_MAX_REQUEST_BYTES;
  const maxConcurrent = options?.maxConcurrentConns ?? WIN_MXC_BRIDGE_MAX_CONCURRENT_CONNS;
  const activeSockets = new Set<Socket>();
  let activePairs = 0;
  const server: Server = createServer((client) => {
    if (activePairs >= maxConcurrent) {
      client.destroy();
      return;
    }
    activePairs += 1;
    activeSockets.add(client);
    const upstream = createConnection(pipePath);
    activeSockets.add(upstream);
    let pairClosed = false;
    const cleanup = () => {
      if (!pairClosed) {
        pairClosed = true;
        activePairs = Math.max(0, activePairs - 1);
      }
      activeSockets.delete(client);
      activeSockets.delete(upstream);
    };
    const destroyBoth = () => {
      client.destroy();
      upstream.destroy();
    };
    client.setTimeout(idleTimeoutMs, destroyBoth);
    upstream.setTimeout(idleTimeoutMs, destroyBoth);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", cleanup);
    upstream.on("close", cleanup);

    let inboundBytes = 0;
    client.on("data", (chunk: Buffer) => {
      inboundBytes += chunk.length;
      if (inboundBytes > maxRequestBytes) {
        destroyBoth();
        return;
      }
      if (!upstream.write(chunk)) {
        client.pause();
        upstream.once("drain", () => client.resume());
      }
    });
    client.once("end", () => upstream.end());
    upstream.pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to bind loopback TCP bridge for HUB_SOCK");
  }
  return {
    endpoint: `tcp://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of activeSockets) sock.destroy();
        activeSockets.clear();
        server.close(() => resolve());
      }),
  };
}

export function buildContainerEnv(
  baseEnv: NodeJS.ProcessEnv,
  shimEnv?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const caseInsensitive = platform === "win32";
  const merged: Record<string, string> = {};
  for (const src of [baseEnv, shimEnv]) {
    if (!src) continue;
    for (const [k, v] of Object.entries(src)) {
      if (typeof v !== "string" || k.length === 0 || k.includes("=")) continue;
      if (caseInsensitive) {
        const lower = k.toLowerCase();
        for (const existing of Object.keys(merged)) {
          if (existing.toLowerCase() === lower && existing !== k) delete merged[existing];
        }
      }
      merged[k] = v;
    }
  }
  return merged;
}

async function runMain(argv: readonly string[]): Promise<number> {
  const cfg = parseMxcRunnerCliArgs(argv);
  const cwd = process.cwd();
  const { command, extraEnv } = buildWin32MxcCommandLine(cfg.program, cfg.args, {
    cwd,
    env: process.env,
  });
  const containerEnv = buildContainerEnv(process.env, extraEnv, "win32");

  let hubBridge: LoopbackPipeBridge | null = null;
  let proc: Awaited<ReturnType<typeof import("@microsoft/mxc-sdk/v1").spawn>> | undefined;
  try {
    const hubSockKey = firstEnvKey(containerEnv, "HUB_SOCK");
    const hubSockVal = hubSockKey ? containerEnv[hubSockKey] : undefined;
    if (hubSockVal && isWindowsNamedPipe(hubSockVal)) {
      hubBridge = await startHubPipeLoopbackBridge(hubSockVal);
      if (hubSockKey && hubSockKey !== "HUB_SOCK") delete containerEnv[hubSockKey];
      containerEnv.HUB_SOCK = hubBridge.endpoint;
    }

    const mxc = await import("@microsoft/mxc-sdk/v1");
    const request: ContainerRequest = {
      command,
      containment: { type: "processcontainer" },
      workingDirectory: cwd,
      environment: containerEnv,
      inheritDefaultEnvironment: true,
      filesystem: cfg.filesystem,
      network: cfg.network,
      ui: cfg.ui,
    };

    proc = await mxc.spawn(request, { telemetry: { enabled: false } });
    const stdinStream = proc.standardInput;
    const stdoutStream = proc.standardOutput;
    const stderrStream = proc.standardError;

    const outputDone: Promise<void>[] = [];
    if (stdoutStream) {
      outputDone.push(
        new Promise<void>((resolve) => {
          stdoutStream.on("data", (chunk: Buffer) => {
            process.stdout.write(chunk);
          });
          stdoutStream.once("end", resolve);
          stdoutStream.once("close", resolve);
          stdoutStream.once("error", () => resolve());
        }),
      );
    }
    if (stderrStream) {
      outputDone.push(
        new Promise<void>((resolve) => {
          stderrStream.on("data", (chunk: Buffer) => {
            process.stderr.write(chunk);
          });
          stderrStream.once("end", resolve);
          stderrStream.once("close", resolve);
          stderrStream.once("error", () => resolve());
        }),
      );
    }
    if (stdinStream) {
      stdinStream.on("error", () => {});
      process.stdin.pipe(stdinStream);
    }

    const onStopSignal = () => {
      try {
        proc?.kill();
      } catch {
      }
    };
    process.on("SIGINT", onStopSignal);
    process.on("SIGTERM", onStopSignal);
    process.on("SIGBREAK", onStopSignal);

    try {
      const waitRes = await proc.wait();
      await Promise.allSettled(outputDone);
      return waitRes.exitCode;
    } finally {
      process.off("SIGINT", onStopSignal);
      process.off("SIGTERM", onStopSignal);
      process.off("SIGBREAK", onStopSignal);
    }
  } finally {
    try {
      proc?.dispose();
    } catch {
    }
    if (hubBridge) {
      await hubBridge.close();
    }
  }
}

function realOrSelf(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

if (
  process.argv[1] &&
  normalizePathForComparison(realOrSelf(fileURLToPath(import.meta.url))) ===
    normalizePathForComparison(realOrSelf(process.argv[1]))
) {
  runMain(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[fusa-mxc-runner] ${msg}\n`);
      process.exitCode = 1;
    });
}
