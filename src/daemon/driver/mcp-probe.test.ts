import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { buildReadonlyPolicy, READONLY_MCP_HTTP_MAX_BYTES } from "../../shared/index.ts";
import { osSandboxAvailable } from "./write-scope.ts";
import { probeMcpServer } from "./mcp-probe.ts";
import type { ReadonlyMcpAnnotationProbeInput } from "./mcp-annotations.ts";

const input: ReadonlyMcpAnnotationProbeInput = {
  vendor: "agy", homeDir: tmpdir(), env: {}, servers: ["docs"],
  policy: buildReadonlyPolicy({ homeDir: tmpdir(), stateDir: tmpdir() }),
};

it("discovers paginated HTTP and SSE results within one session and rejects oversized streams", async () => {
  const methods: string[] = [];
  const sessions: (string | string[] | undefined)[] = [];
  let overflow = false;
  let annotations: unknown = null;
  async function respond(req: IncomingMessage, res: ServerResponse) {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const msg = JSON.parse(Buffer.concat(body).toString());
    methods.push(msg.method);
    sessions.push(req.headers["mcp-session-id"]);
    if (msg.method === "notifications/initialized") {
      res.writeHead(202).end();
    } else if (msg.method === "initialize") {
      res.setHeader("mcp-session-id", "current");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }));
    } else if (overflow) {
      res.write(" ".repeat(READONLY_MCP_HTTP_MAX_BYTES));
      res.end(" ");
    } else {
      const result = msg.params.cursor
        ? { tools: [{ name: "list", annotations: { readOnlyHint: true } }] }
        : { tools: [{ name: "lookup", annotations }], nextCursor: "next" };
      res.setHeader("content-type", "text/event-stream");
      res.end("data: " + JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n\n");
    }
  }
  const server = createServer((req, res) => { void respond(req, res).catch(() => res.destroy()); });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const spec = { transport: "http", url: "http://127.0.0.1:" + (server.address() as AddressInfo).port, headers: {} } as const;
    expect(await probeMcpServer(spec, input, AbortSignal.timeout(5000))).toEqual([
      { name: "lookup", annotations: null }, { name: "list", annotations: { readOnlyHint: true } },
    ]);
    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list"]);
    expect(sessions).toEqual([undefined, "current", "current", "current"]);
    annotations = { destructiveHint: "no" };
    await expect(probeMcpServer(spec, input, AbortSignal.timeout(5000))).rejects.toThrow("Invalid MCP tool annotations");
    overflow = true;
    await expect(probeMcpServer(spec, input, AbortSignal.timeout(5000))).rejects.toThrow("too large");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const canProbeStdio = process.platform === "darwin" ? sandboxAllowsNestedSandbox() : process.platform === "linux" && osSandboxAvailable("linux");

it.runIf(canProbeStdio)("lists a stdio tool inside the read-only sandbox", async () => {
  const service = `
    const lines = require('node:readline').createInterface({input: process.stdin});
    lines.on('line', line => {
      const {id, method} = JSON.parse(line);
      if (id === undefined) return;
      const result = method === 'initialize'
        ? {protocolVersion: '2025-06-18'}
        : {tools: [{name: 'lookup', annotations: {readOnlyHint: true}}]};
      console.log(JSON.stringify({jsonrpc: '2.0', id, result}));
    });
  `;
  const cwd = mkdtempSync(join(tmpdir(), "mcp-workspace-"));
  try {
    const tools = await probeMcpServer({ transport: "stdio", command: process.execPath, args: ["-e", service], env: {} },
      { ...input, cwd, policy: buildReadonlyPolicy({ homeDir: tmpdir(), stateDir: join(tmpdir(), "state"), env: {} }) },
      AbortSignal.timeout(5000));
    expect(tools).toEqual([{ name: "lookup", annotations: { readOnlyHint: true } }]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.runIf(canProbeStdio && process.getuid?.() !== 0)(
  "cleans up its private temp dir when a stdio server leaves 0o100 and 0o500 subdirectories in TMPDIR",
  async () => {
    const service = `
      const fs = require('node:fs');
      const path = require('node:path');
      const tmp = process.env.TMPDIR;
      fs.mkdirSync(path.join(tmp, 'ro-100', 'leaf'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'ro-100', 'leaf', 'a'), 'a');
      fs.mkdirSync(path.join(tmp, 'ro-500'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'ro-500', 'b'), 'b');
      fs.chmodSync(path.join(tmp, 'ro-500'), 0o500);
      fs.chmodSync(path.join(tmp, 'ro-100'), 0o100);
      const lines = require('node:readline').createInterface({input: process.stdin});
      lines.on('line', line => {
        const {id, method} = JSON.parse(line);
        if (id === undefined) return;
        const result = method === 'initialize'
          ? {protocolVersion: '2025-06-18'}
          : {tools: [{name: 'lookup', annotations: {readOnlyHint: true}}]};
        console.log(JSON.stringify({jsonrpc: '2.0', id, result}));
      });
    `;
    const cwd = mkdtempSync(join(tmpdir(), "mcp-workspace-"));
    const probeTmpRoot = mkdtempSync(join(tmpdir(), "mcp-probe-tmp-"));
    try {
      const tools = await probeMcpServer(
        { transport: "stdio", command: process.execPath, args: ["-e", service], env: {} },
        { ...input, cwd, tmpDir: probeTmpRoot, policy: buildReadonlyPolicy({ homeDir: tmpdir(), stateDir: join(tmpdir(), "state"), env: {} }) },
        AbortSignal.timeout(5000),
      );
      expect(tools).toEqual([{ name: "lookup", annotations: { readOnlyHint: true } }]);
      expect(readdirSync(probeTmpRoot)).toEqual([]);
    } finally {
      for (const name of readdirSync(probeTmpRoot)) {
        for (const sub of ["ro-100", "ro-500"]) {
          try {
            chmodSync(join(probeTmpRoot, name, sub), 0o700);
          } catch {
          }
        }
      }
      rmSync(probeTmpRoot, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);
