import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSessionRow } from "../../daemon/driver/fake-stop-vendors-fixture.ts";
import { MemorySessionStore } from "../../daemon/driver/test-helpers.ts";
import { createCapabilityInventory } from "../../daemon/pm-capabilities/inventory.ts";
import { createCodexDriver } from "./driver.ts";
import { describe, expect, it, vi } from "vitest";
import { createIsolatedHome } from "../../../test/mock-llm/isolation.ts";
import {
  applyCapabilitiesPatch, defaultCapabilityPolicy, mcpPluginOwners, pluginCapabilityKey, resolveSessionCapabilities, workerCapabilityPolicy,
  type CapabilityInventory, type WorkerCapabilities,
} from "../../shared/pm-capabilities.ts";
import { buildReadonlyConnectorPolicy, buildReadonlyPolicy, type ReadonlyMcpCatalog } from "../../shared/readonly-policy.ts";
import {
  applyConfigRead, buildCodexArgs, buildThreadResumeRequest,
  buildThreadStartRequest, buildTurnStartRequest, decideMcpElicitation, readCodexLaunchConfig, type CodexLaunchConfig,
} from "./protocol.ts";

const model = "gpt-6.2-astra";
const pluginId = "fixture@local";

function pluginInventory(names: readonly string[], plugin: string | null = pluginId): CapabilityInventory {
  return {
    scannedAt: 1, groups: [], truncated: false, items: names.map((name) => ({
      key: "mcp:" + name, kind: "mcp" as const, name, description: null,
      groupId: plugin ? "mcp:plugin:codex:" + plugin : "mcp:global", vendors: ["codex" as const],
      ...(plugin ? { plugins: { codex: plugin } } : {}),
    })),
  };
}

function worker(home: string, name: string, inventory = pluginInventory([name]), mode: WorkerCapabilities = { mode: "none" }, catalog?: ReadonlyMcpCatalog) {
  const projectPolicy = applyCapabilitiesPatch(defaultCapabilityPolicy("pm"), {
    set: { [pluginCapabilityKey("codex", pluginId)]: true },
  });
  const caps = resolveSessionCapabilities(workerCapabilityPolicy(projectPolicy, mode, inventory, "codex"), inventory, "codex") ?? undefined;
  const connectors = buildReadonlyConnectorPolicy({ workerMode: mode.mode, capabilities: caps, ...(catalog && { catalog }) });
  const pluginOf = mcpPluginOwners(inventory, "codex");
  if (Object.keys(pluginOf).length > 0) connectors.pluginOf = pluginOf;
  const policy = buildReadonlyPolicy({ homeDir: home, stateDir: join(home, "state"), env: {}, connectors });
  const launch = readCodexLaunchConfig({
    env: {}, promptFile: join(home, "prompt.md"), fingerprint: "fixture", capabilities: caps, readonly: policy, tmpDir: home,
  });
  return { caps, policy, launch, session: { cwd: home, model, vendorSessionId: "fixture-thread" } };
}

function configRead(launch: CodexLaunchConfig, mcpServers: Record<string, unknown>): CodexLaunchConfig {
  const resolved = applyConfigRead(launch, { config: { model, mcp_servers: mcpServers } });
  if (!resolved) throw new Error("Expected a readable config/read reply");
  return resolved;
}

const threadParams = (launch: CodexLaunchConfig, session: ReturnType<typeof worker>["session"]) =>
  [buildThreadStartRequest, buildThreadResumeRequest].map((request) => JSON.parse(request(2, session, launch)).params as { config: Record<string, unknown> });

function expectPluginScoped(launch: CodexLaunchConfig, config: Record<string, unknown>, server: string) {
  const prefix = `mcp_servers.${server}.`;
  const original = Object.entries(launch.config).filter(([key]) => key.startsWith(prefix));
  expect(original.length).toBeGreaterThan(0);
  for (const [key, value] of original) {
    expect(config).not.toHaveProperty([key]);
    expect(config[`plugins.${pluginId}.mcp_servers.${server}.${key.slice(prefix.length)}`]).toEqual(value);
  }
}

describe("read-only Codex Worker with no external capabilities", () => {
  for (const name of ["codex_app", "cua_repl"]) {
    it.each([{ method: "start", request: buildThreadStartRequest }, { method: "resume", request: buildThreadResumeRequest }])(
      "$method keeps the plugin-only disable out of the top-level MCP table (" + name + ")", ({ request }) => {
        const { caps, launch, session } = worker(join(tmpdir(), "fixture"), name);
        expect(buildCodexArgs(caps)).toContain(`plugins={"${pluginId}"={mcp_servers={"${name}"={enabled=false}}}}`);
        const { params } = JSON.parse(request(2, session, configRead(launch, {})));
        expect(params.config).not.toHaveProperty([`mcp_servers.${name}.enabled`]);
        expect(Object.keys(params.config).filter((key) => key.includes(name))).toEqual([]);
      });
  }

  it("keeps a same-name configured server disabled and keeps the read-only permission profile on start and resume", () => {
    const name = "cua_repl";
    const { policy, launch, session } = worker(join(tmpdir(), "fixture"), name);
    for (const params of threadParams(configRead(launch, { [name]: { command: "fixture" } }), session)) {
      expect(params.config[`mcp_servers.${name}.enabled`]).toBe(false);
      expect(params.config.default_permissions).toBe("hub_readonly");
      expect(params.config["permissions.hub_readonly.extends"]).toBe(":read-only");
      expect(params.config).not.toHaveProperty(["permissions.hub_readonly.filesystem"]);
      expect(params).not.toHaveProperty("sandbox");
    }
    expect(decideMcpElicitation({ serverName: name, _meta: {
      codex_approval_kind: "mcp_tool_call", tool_name: "change_fixture", tool_annotations: { destructiveHint: true },
    } }, { readonly: true, policy })).toEqual({ action: "decline" });
    const turn = JSON.parse(buildTurnStartRequest(3, { threadId: "fixture", combinedText: "fixture",
      session: { ...session, addDirs: [], effort: "high" }, readonly: true }));
    expect(turn.params).toMatchObject({ model, effort: "high" });
    expect(turn.params).not.toHaveProperty("sandboxPolicy");
  });

  it("preserves an explicit whole-server denial without a matching plugin disable", () => {
    const name = "fixture";
    const { launch, session } = worker(join(tmpdir(), "fixture"), name, pluginInventory([name], null));
    expect(launch.pluginMcp).toBeNull();
    const { params } = JSON.parse(buildThreadStartRequest(2, session, launch));
    expect(params.config[`mcp_servers.${name}.enabled`]).toBe(false);
  });

  it("refuses a config/read reply without a readable server table", () => {
    const { launch } = worker(join(tmpdir(), "fixture"), "codex_app");
    for (const reply of [null, {}, { config: [] }, { config: { mcp_servers: [] } }, { config: { mcp_servers: "x" } }]) {
      expect(applyConfigRead(launch, reply as Record<string, unknown> | null)).toBeNull();
    }
    expect(applyConfigRead(launch, { config: { mcp_servers: null } })?.configuredMcp).toEqual(new Set());
  });

  it("leaves the thread config unchanged until config/read resolves the plugin-only names", () => {
    const name = "codex_app";
    const { launch, session } = worker(join(tmpdir(), "fixture"), name);
    expect(launch.pluginMcp?.disabled).toEqual(new Set([name]));
    const { params } = JSON.parse(buildThreadStartRequest(2, session, launch));
    expect(params.config).toEqual(launch.config);
  });
});

describe("tool filters for allowed plugin servers on a read-only Codex Worker", () => {
  const catalog: ReadonlyMcpCatalog = {
    plug: { probed: true, tools: { read_a: { readOnlyHint: true }, write_b: { destructiveHint: true }, mut_c: { readOnlyHint: false } } },
    plug_closed: { probed: true, tools: { write_d: { destructiveHint: true } } },
  };
  const names = ["plug", "plug_closed"];

  it.each<WorkerCapabilities>([{ mode: "inherit" }, { mode: "custom", allow: ["mcp:plug", "mcp:plug_closed"] }])(
    "routes every tool-level key through the plugin table in $mode mode", (mode) => {
      const { caps, launch, session } = worker(join(tmpdir(), "fixture"), "plug", pluginInventory(names), mode, catalog);
      expect(caps?.deny.mcp ?? []).toEqual([]);
      expect(launch.config["mcp_servers.plug.enabled_tools"]).toEqual(["read_a"]);
      for (const params of threadParams(configRead(launch, {}), session)) {
        expectPluginScoped(launch, params.config, "plug");
        expectPluginScoped(launch, params.config, "plug_closed");
        expect(params.config[`plugins.${pluginId}.mcp_servers.plug.enabled_tools`]).toEqual(["read_a"]);
        expect(params.config[`plugins.${pluginId}.mcp_servers.plug_closed.enabled`]).toBe(false);
        expect(Object.keys(params.config).filter((key) => key.startsWith("mcp_servers."))).toEqual([]);
      }
    });

  it("keeps tool-level keys top-level for a name that also has a configured server", () => {
    const { launch, session } = worker(join(tmpdir(), "fixture"), "plug", pluginInventory(names), { mode: "inherit" }, catalog);
    const [params] = threadParams(configRead(launch, { plug: { command: "fixture" } }), session);
    expect(params!.config["mcp_servers.plug.enabled_tools"]).toEqual(["read_a"]);
    expect(params!.config).not.toHaveProperty([`plugins.${pluginId}.mcp_servers.plug.enabled_tools`]);
    expectPluginScoped(launch, params!.config, "plug_closed");
  });

  it("drops tool-level keys for a plugin server the process arguments already disable", () => {
    const { caps, launch, session } = worker(join(tmpdir(), "fixture"), "plug", pluginInventory(names), { mode: "custom", allow: ["mcp:plug"] }, catalog);
    expect(caps?.deny.pluginOf.mcp).toEqual({ plug_closed: pluginId });
    const [params] = threadParams(configRead(launch, {}), session);
    expect(Object.keys(params!.config).filter((key) => key.includes("plug_closed"))).toEqual([]);
    expectPluginScoped(launch, params!.config, "plug");
  });
});

const executable = process.env.BELLWOOD_TEST_CODEX_BIN;

const MCP_FIXTURE_SERVER = `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const tools = [["read_a", { readOnlyHint: true }], ["write_b", { destructiveHint: true }], ["mut_c", { readOnlyHint: false }]]
  .map(([name, annotations]) => ({ name, annotations, inputSchema: { type: "object", properties: {} } }));
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools } });
  else if (m.method === "tools/call") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "called " + m.params.name }] } });
  else send({ jsonrpc: "2.0", id: m.id, result: {} });
});
`;

type PluginServers = Record<string, Record<string, unknown>>;

function codexFixture(pluginServers: PluginServers, configToml = "") {
  const fixture = createIsolatedHome();
  const codexHome = join(fixture.homeDir, ".codex");
  const env = { ...fixture.env, CODEX_HOME: codexHome, OPENAI_API_KEY: "fixture" };
  mkdirSync(codexHome);
  // Codex reads AGENTS.md through its own sandbox helper, which cannot nest inside a Worker's macOS sandbox.
  writeFileSync(join(codexHome, "config.toml"), `model="${model}"\nmodel_reasoning_effort="high"\nopenai_base_url="http://127.0.0.1:1/v1"\nproject_doc_max_bytes=0\n${configToml}`);
  const marketplace = join(fixture.workDir, "market");
  const plugin = join(marketplace, "plugins", "fixture");
  mkdirSync(join(marketplace, ".agents", "plugins"), { recursive: true });
  mkdirSync(join(plugin, ".codex-plugin"), { recursive: true });
  writeFileSync(join(marketplace, ".agents", "plugins", "marketplace.json"), JSON.stringify({
    name: "local", plugins: [{ name: "fixture", source: { source: "local", path: "./plugins/fixture" } }],
  }));
  writeFileSync(join(plugin, ".codex-plugin", "plugin.json"), JSON.stringify({
    name: "fixture", version: "1.0.0", description: "Synthetic fixture", mcpServers: "./.mcp.json",
  }));
  writeFileSync(join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: pluginServers }));
  const cli = (args: string[]) => {
    const result = spawnSync(executable!, args, { env, cwd: fixture.workDir, encoding: "utf8", timeout: 10_000 });
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    return result.stdout;
  };
  cli(["plugin", "marketplace", "add", marketplace]);
  cli(["plugin", "add", pluginId]);
  const inventory = () => createCapabilityInventory({ ctx: { userHome: fixture.homeDir, env } }).get({ projectDir: fixture.workDir });
  return { fixture, env, cli, inventory };
}

async function startWorker(env: Record<string, string>, cwd: string, w: ReturnType<typeof worker>) {
  const store = new MemorySessionStore();
  store.add({ ...makeSessionRow(1, "codex", cwd), role: "worker", workerId: 1, model, effort: "high" });
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(env, key)) vi.stubEnv(key, undefined);
  }
  const driver = createCodexDriver({
    executablePath: executable, store, env, startTimeoutMs: 10_000,
    prepareLaunch: async () => ({ env: {}, fingerprint: "fixture", promptFile: join(cwd, "prompt.md"),
      readonly: w.policy, tmpDir: cwd, capabilities: w.caps }),
  });
  try {
    await driver.start(1);
    expect(store.get(1)?.vendorSessionId).toBeTruthy();
  } finally {
    await driver.shutdown();
    vi.unstubAllEnvs();
  }
}

it.runIf(executable).each(["codex_app", "cua_repl"])("opens a real app-server thread with plugin server %s disabled", async (name) => {
  const { fixture, env, cli, inventory } = codexFixture({ [name]: { command: "unused-fixture" } });
  try {
    const w = worker(fixture.workDir, name, await inventory());
    expect(w.caps?.deny.pluginOf.mcp[name]).toBe(pluginId);
    const listArgs = ["mcp", "list", "--json"];
    expect(JSON.parse(cli(listArgs))).toContainEqual(expect.objectContaining({ name, enabled: true }));
    expect(JSON.parse(cli([...listArgs, ...buildCodexArgs(w.caps).slice(3)]))).toContainEqual(expect.objectContaining({ name, enabled: false }));
    await startWorker(env, fixture.workDir, w);
  } finally {
    await fixture.cleanup();
  }
}, 45_000);

it.runIf(executable)("opens a real app-server thread with a disabled HTTP plugin server", async () => {
  const { fixture, env, inventory } = codexFixture({ codex_app: { url: "http://127.0.0.1:1/mcp" } });
  try {
    await startWorker(env, fixture.workDir, worker(fixture.workDir, "codex_app", await inventory()));
  } finally {
    await fixture.cleanup();
  }
}, 45_000);

function appServer(env: Record<string, string>, cwd: string, args: string[]) {
  const child = spawn(executable!, args, { env, cwd, stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map<number, (message: Record<string, unknown>) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as Record<string, unknown>;
    if (typeof message.id === "number" && message.method === undefined) pending.get(message.id)?.(message);
  });
  let id = 0;
  const send = (line: (id: number) => string) => new Promise<Record<string, unknown>>((resolve) => {
    const next = ++id;
    pending.set(next, resolve);
    child.stdin.write(line(next) + "\n");
  });
  const request = (method: string, params: Record<string, unknown>) => send((next) => JSON.stringify({ jsonrpc: "2.0", id: next, method, params }));
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return { send, request, close: () => (child.kill("SIGKILL"), exited) };
}

async function openRealThread(server: ReturnType<typeof appServer>, w: ReturnType<typeof worker>) {
  await server.request("initialize", { clientInfo: { name: "fixture", version: "0" }, capabilities: { experimentalApi: true } });
  const read = await server.request("config/read", { cwd: w.session.cwd });
  const launch = applyConfigRead(w.launch, read.result as Record<string, unknown>);
  expect(launch).not.toBeNull();
  const started = await server.send((next) => buildThreadStartRequest(next, w.session, launch!));
  expect(started.error).toBeUndefined();
  const threadId = (started.result as { thread: { id: string } }).thread.id;
  const status = await server.request("mcpServerStatus/list", { threadId });
  const servers = (status.result as { data: Array<{ name: string; tools: Record<string, unknown> }> }).data;
  const tools = (name: string) => Object.keys(servers.find((s) => s.name === name)?.tools ?? {}).sort();
  const call = (name: string, tool: string) => server.request("mcpServer/tool/call", { threadId, server: name, tool, arguments: {} });
  return { tools, call };
}

async function withRealThread(env: Record<string, string>, w: ReturnType<typeof worker>, check: (thread: Awaited<ReturnType<typeof openRealThread>>) => Promise<void>) {
  const server = appServer(env, w.session.cwd, buildCodexArgs(w.caps));
  try {
    await check(await openRealThread(server, w));
  } finally {
    await server.close();
  }
}

it.runIf(executable)("hides the read-only Worker's denied tools of an allowed plugin server on a real app-server", async () => {
  const fixtureServer = (dir: string) => {
    const file = join(dir, "mcp-fixture.cjs");
    writeFileSync(file, MCP_FIXTURE_SERVER);
    return { command: process.execPath, args: [file] };
  };
  const scripts = createIsolatedHome();
  const { fixture, env, inventory } = codexFixture({ plug: fixtureServer(scripts.workDir) });
  const catalog: ReadonlyMcpCatalog = {
    plug: { probed: true, tools: { read_a: { readOnlyHint: true }, write_b: { destructiveHint: true }, mut_c: { readOnlyHint: false } } },
  };
  try {
    for (const mode of [{ mode: "inherit" }, { mode: "custom", allow: ["mcp:plug"] }] as WorkerCapabilities[]) {
      await withRealThread(env, worker(fixture.workDir, "plug", await inventory(), mode, catalog), async (thread) => {
        expect(thread.tools("plug")).toEqual(["read_a"]);
        expect((await thread.call("plug", "write_b")).error).toBeDefined();
      });
    }
  } finally {
    await fixture.cleanup();
    await scripts.cleanup();
  }
}, 60_000);

it.runIf(executable)("keeps a same-name standalone server disabled on a real app-server", async () => {
  const scripts = createIsolatedHome();
  const file = join(scripts.workDir, "mcp-fixture.cjs");
  writeFileSync(file, MCP_FIXTURE_SERVER);
  const standalone = `[mcp_servers.cua_repl]\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(file)}]\n`;
  const { fixture, env, inventory } = codexFixture({ cua_repl: { command: process.execPath, args: [file] } }, standalone);
  try {
    await withRealThread(env, worker(fixture.workDir, "cua_repl", await inventory()), async (thread) => {
      expect(thread.tools("cua_repl")).toEqual([]);
      expect((await thread.call("cua_repl", "read_a")).error).toBeDefined();
    });
  } finally {
    await fixture.cleanup();
    await scripts.cleanup();
  }
}, 60_000);
