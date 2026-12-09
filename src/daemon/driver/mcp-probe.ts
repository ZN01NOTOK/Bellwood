import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  READONLY_MCP_HTTP_MAX_BYTES, READONLY_MCP_LIST_MAX_PAGES, READONLY_MCP_MAX_TOOLS_PER_SERVER,
} from "../../shared/limits.ts";
import type { CanonicalMcpServer } from "../../vendors/daemon-types.ts";
import type { ReadonlyPolicy } from "../../shared/readonly-policy.ts";
import { removeTreeWithRetry, spawnOwnedProcess } from "../platform/index.ts";
import { trackChild } from "../process-ledger.ts";
import type { McpListedTool, ReadonlyMcpAnnotationProbeInput } from "./mcp-annotations.ts";
import { ambiguousEnv, isNpxCommand } from "./npx-cache.ts";
import { buildChildEnv } from "./protocol.ts";
import { buildMcpProbeEnv, prepareNpxLauncher } from "./sandbox-runtime.ts";
import { parseMcpToolsListResult } from "./mcp-tools-list.ts";
import { killChildAndWait } from "./process.ts";
import { readonlySandboxNeedsSecretScan, scanSecretGlobs, wrapInReadonlyOsSandbox, type ReadonlySandboxInput } from "./write-scope.ts";

type Message = { jsonrpc: "2.0"; id?: number; method: string; params?: object };
type Exchange = (msg: Message) => Promise<unknown>;
const protocolVersion = "2025-06-18";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function discover(exchange: Exchange): Promise<McpListedTool[]> {
  let id = 0;
  async function request(method: string, params: object) {
    const reply = await exchange({ jsonrpc: "2.0", id: ++id, method, params });
    if (!record(reply) || reply.id !== id || reply.error || !record(reply.result)) throw new Error("Invalid MCP response");
    return reply.result;
  }
  await request("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "agent-hub", version: "1" } });
  await exchange({ jsonrpc: "2.0", method: "notifications/initialized" });
  const tools: McpListedTool[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < READONLY_MCP_LIST_MAX_PAGES; i++) {
    const result = await request("tools/list", cursor ? { cursor } : {});
    if (!Array.isArray(result.tools)) throw new Error("Invalid MCP tool list");
    for (const raw of result.tools) {
      if (!record(raw) || raw.annotations == null) continue;
      const hints = raw.annotations;
      if (!record(hints) || ["readOnlyHint", "destructiveHint"].some((k) => k in hints && typeof hints[k] !== "boolean")) {
        throw new Error("Invalid MCP tool annotations");
      }
    }
    const page = parseMcpToolsListResult(result);
    tools.push(...page.tools.slice(0, READONLY_MCP_MAX_TOOLS_PER_SERVER + 1 - tools.length));
    if (!page.nextCursor || tools.length > READONLY_MCP_MAX_TOOLS_PER_SERVER) return tools;
    cursor = page.nextCursor;
  }
  throw new Error("MCP pagination limit reached");
}

async function httpReply(res: Response, id: number) {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("Missing MCP response body");
  const sse = res.headers.get("content-type")?.includes("text/event-stream");
  const decoder = new TextDecoder();
  let received = 0;
  let buffer = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > READONLY_MCP_HTTP_MAX_BYTES) throw new Error("MCP response too large");
      buffer += decoder.decode(chunk.value, { stream: true });
      if (!sse) continue;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const value: unknown = JSON.parse(line.slice(5));
        if (record(value) && value.id === id) return value;
      }
    }
    return JSON.parse(buffer + decoder.decode()) as unknown;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function httpProbe(server: Extract<CanonicalMcpServer, { transport: "http" }>, input: ReadonlyMcpAnnotationProbeInput, signal: AbortSignal) {
  const headers = new Headers(server.headers);
  headers.set("content-type", "application/json");
  headers.set("accept", "application/json, text/event-stream");
  if (server.bearerTokenEnvVar) {
    const key = server.bearerTokenEnvVar;
    if (/^HUB_/i.test(key) || !input.env[key]) throw new Error("Unavailable MCP credential");
    headers.set("authorization", "Bearer " + input.env[key]);
  }
  return discover(async (msg) => {
    const res = await fetch(server.url, { method: "POST", headers, body: JSON.stringify(msg), signal, redirect: "error" });
    if (!res.ok || msg.id === undefined) {
      await res.body?.cancel();
      if (!res.ok) throw new Error("MCP request failed");
      return;
    }
    const session = res.headers.get("mcp-session-id");
    if (session) headers.set("mcp-session-id", session);
    const reply: unknown = await httpReply(res, msg.id);
    if (msg.method === "initialize" && record(reply) && record(reply.result) && typeof reply.result.protocolVersion === "string") {
      headers.set("mcp-protocol-version", reply.result.protocolVersion);
    }
    return reply;
  });
}

type StdioServer = Extract<CanonicalMcpServer, { transport: "stdio" }>;

// The probe starts a not-yet-vetted third-party service, so it keeps a regular Worker's read isolation.
function probeSandbox(policy: ReadonlyPolicy, temp: string, scanned: readonly string[]): ReadonlySandboxInput {
  const boundary = policy.workerReadBoundary;
  return {
    tmpDir: temp, stateDir: policy.stateDir, protectedRoots: policy.protectedRoots,
    ...(boundary ? { dataDirScope: { ...boundary.readScope, connectable: [] } } : {}),
    ...(boundary?.isolatedReadDir ? { isolatedReadDir: { root: boundary.isolatedReadDir.root } } : {}),
    secretGlobs: policy.secretGlobs, secretPaths: [...new Set([...policy.secretPaths, ...scanned])], writableDirs: [], writableFileRegexes: [],
  };
}

export function prepareNpmCacheQuery(server: StdioServer, input: ReadonlyMcpAnnotationProbeInput) {
  const script = fileURLToPath(new URL("./npm-cache-query.ts", import.meta.url));
  // npm answers with the environment the Worker's copy of this service receives.
  return { command: process.execPath, args: [script], env: buildChildEnv(input.env, server.env) };
}

export function prepareStdioProbe(server: StdioServer, input: ReadonlyMcpAnnotationProbeInput, temp: string, scanned: readonly string[], cache?: string) {
  const env = buildMcpProbeEnv({ hostEnv: input.env, serverEnv: server.env, homeDir: input.homeDir, tmpDir: temp, useIsolatedNpmCache: true });
  if (!isNpxCommand(server.command)) return { command: server.command, args: [...server.args], env };
  const { policy } = input;
  const launch = prepareNpxLauncher({
    launchBinDir: temp, homeDir: input.homeDir, isolatedCache: join(temp, "npm-cache"), ...cache ? { cache } : {},
    secretPaths: [...policy.secretPaths, ...scanned],
    protectedRoots: [
      ...policy.protectedRoots ?? [],
      ...policy.workerReadBoundary ? [policy.workerReadBoundary.readScope.dataDir] : [],
      ...policy.stateDir ? [policy.stateDir] : [],
      ...policy.workerReadBoundary?.isolatedReadDir ? [policy.workerReadBoundary.isolatedReadDir.root] : [],
    ],
  });
  return { command: launch.command, args: [...launch.args, ...server.args], env };
}

function spawnSandboxed(launch: { command: string; args: string[]; env: Record<string, string> }, sandbox: ReadonlySandboxInput,
  input: ReadonlyMcpAnnotationProbeInput, cwd: string, signal: AbortSignal) {
  const wrapped = wrapInReadonlyOsSandbox({ command: launch.command, args: launch.args }, sandbox, process.platform, { env: input.env });
  if (!wrapped.osSandboxed) throw new Error("Read-only sandbox unavailable");
  signal.throwIfAborted();
  const { child, detached } = spawnOwnedProcess(wrapped.command, wrapped.args, { cwd, env: launch.env, stdio: ["pipe", "pipe", "pipe"] });
  trackChild(child, "probe:readonly-mcp", { detached });
  child.stderr.resume();
  return child;
}

async function sandboxedNpmCache(server: StdioServer, input: ReadonlyMcpAnnotationProbeInput, sandbox: ReadonlySandboxInput, cwd: string, signal: AbortSignal) {
  const child = spawnSandboxed(prepareNpmCacheQuery(server, input), sandbox, input, cwd, signal);
  const stop = () => child.stdout.destroy(new Error("npm cache lookup interrupted"));
  child.on("error", stop);
  signal.addEventListener("abort", stop, { once: true });
  child.stdin.end();
  let out = "";
  try {
    for await (const chunk of child.stdout.setEncoding("utf8")) {
      out += chunk;
      if (out.length > READONLY_MCP_HTTP_MAX_BYTES) throw new Error("npm cache lookup output too large");
    }
  } finally {
    signal.removeEventListener("abort", stop);
    await killChildAndWait(child);
  }
  signal.throwIfAborted();
  const { cache } = JSON.parse(out) as { cache: unknown };
  if (typeof cache !== "string") throw new Error("npm cache lookup failed");
  return cache;
}

async function stdioProbe(server: StdioServer, input: ReadonlyMcpAnnotationProbeInput, signal: AbortSignal, temp: string) {
  const { policy } = input;
  const cwd = input.cwd ?? input.homeDir;
  const scanned = readonlySandboxNeedsSecretScan(process.platform) ? await scanSecretGlobs([cwd], policy.secretGlobs) : [];
  const sandbox = probeSandbox(policy, temp, scanned);
  const npx = isNpxCommand(server.command);
  // Vendor launchers can reorder or collapse names that differ only in case before the service starts.
  if (npx && ambiguousEnv(server.env)) throw new Error("Ambiguous server environment");
  const cache = npx ? await sandboxedNpmCache(server, input, sandbox, cwd, signal) : undefined;
  const child = spawnSandboxed(prepareStdioProbe(server, input, temp, scanned, cache), sandbox, input, cwd, signal);
  const stop = () => child.stdout.destroy(new Error("MCP probe interrupted"));
  child.on("error", stop);
  child.stdin.on("error", stop);
  signal.addEventListener("abort", stop, { once: true });
  const output = child.stdout.setEncoding("utf8")[Symbol.asyncIterator]();
  let buffer = "";
  try {
    return await discover(async (msg) => {
      signal.throwIfAborted();
      child.stdin.write(JSON.stringify(msg) + "\n");
      if (msg.id === undefined) return;
      let bytes = Buffer.byteLength(buffer);
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl < 0) {
          const chunk = await output.next();
          if (chunk.done) throw new Error("MCP process closed");
          bytes += Buffer.byteLength(chunk.value);
          if (bytes > READONLY_MCP_HTTP_MAX_BYTES) throw new Error("MCP response too large");
          buffer += chunk.value;
          continue;
        }
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const reply: unknown = JSON.parse(line);
        if (record(reply) && reply.id === msg.id) return reply;
      }
    });
  } finally {
    signal.removeEventListener("abort", stop);
    await killChildAndWait(child);
  }
}

export async function probeMcpServer(server: CanonicalMcpServer, input: ReadonlyMcpAnnotationProbeInput, signal: AbortSignal) {
  if (server.transport === "http") return httpProbe(server, input, signal);
  if (server.transport !== "stdio") throw new Error("Unsupported MCP transport");
  const temp = mkdtempSync(join(realpathSync(input.tmpDir ?? tmpdir()), "bellwood-mcp-"));
  try {
    return await stdioProbe(server, input, signal, temp);
  } finally {
    await removeTreeWithRetry(temp, { repairPosixPermissions: true });
  }
}
