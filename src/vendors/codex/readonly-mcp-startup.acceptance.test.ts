import { spawnSync } from "node:child_process";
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
  defaultCapabilityPolicy, resolveSessionCapabilities, workerCapabilityPolicy, type CapabilityInventory,
} from "../../shared/pm-capabilities.ts";
import { buildReadonlyConnectorPolicy, buildReadonlyPolicy } from "../../shared/readonly-policy.ts";
import {
  buildCodexArgs, buildThreadResumeRequest,
  buildThreadStartRequest, buildTurnStartRequest, decideMcpElicitation, readCodexLaunchConfig,
} from "./protocol.ts";

const model = "gpt-6.2-astra";
const pluginId = "fixture@local";

function worker(home: string, name: string, inventory: CapabilityInventory = {
    scannedAt: 1, groups: [], truncated: false, items: [
      { key: "mcp:" + name, kind: "mcp", name, description: null, groupId: "mcp:plugin:codex:" + pluginId,
        vendors: ["codex"], plugins: { codex: pluginId } },
    ],
  }) {
  const caps = resolveSessionCapabilities(workerCapabilityPolicy(defaultCapabilityPolicy("pm"), { mode: "none" }), inventory, "codex");
  if (!caps) throw new Error("Expected a restricted Worker");
  const policy = buildReadonlyPolicy({
    homeDir: home, stateDir: join(home, "state"), env: {},
    connectors: buildReadonlyConnectorPolicy({ workerMode: "none", capabilities: caps }),
  });
  const launch = readCodexLaunchConfig({
    env: {}, promptFile: join(home, "prompt.md"), fingerprint: "fixture", capabilities: caps, readonly: policy, tmpDir: home,
  });
  return { caps, policy, launch, session: { cwd: home, model, vendorSessionId: "fixture-thread" } };
}

describe("read-only Codex Worker with no external capabilities", () => {
  for (const name of ["codex_app", "cua_repl"]) {
    it.each([{ method: "start", request: buildThreadStartRequest }, { method: "resume", request: buildThreadResumeRequest }])(
      "$method keeps the plugin-only disable out of the top-level MCP table (" + name + ")", ({ request }) => {
        const { caps, launch, session } = worker(join(tmpdir(), "fixture"), name);
        expect(buildCodexArgs(caps)).toContain(`plugins={"${pluginId}"={mcp_servers={"${name}"={enabled=false}}}}`);
        launch.mcpSources = { disabledByPlugin: new Set(Object.keys(caps.deny.pluginOf.mcp)), configuredServers: new Set() };
        const { params } = JSON.parse(request(2, session, launch));
        expect(params.config).not.toHaveProperty([`mcp_servers.${name}.enabled`]);
      });
  }

  it("keeps a same-name configured server disabled and keeps the filesystem profile on start and resume", () => {
    const name = "cua_repl";
    const { policy, launch, session } = worker(join(tmpdir(), "fixture"), name);
    launch.mcpSources = { disabledByPlugin: new Set([name]), configuredServers: new Set([name]) };
    for (const request of [buildThreadStartRequest, buildThreadResumeRequest]) {
      const { params } = JSON.parse(request(2, session, launch));
      expect(params.config[`mcp_servers.${name}.enabled`]).toBe(false);
      expect(params.config.default_permissions).toBe("hub_readonly");
      expect(params.config["permissions.hub_readonly.filesystem"][join(session.cwd, ".ssh")]).toBe("none");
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
    const { launch, session } = worker(join(tmpdir(), "fixture"), name);
    launch.mcpSources = { disabledByPlugin: new Set(), configuredServers: new Set() };
    const { params } = JSON.parse(buildThreadStartRequest(2, session, launch));
    expect(params.config[`mcp_servers.${name}.enabled`]).toBe(false);
  });
});

const executable = process.env.BELLWOOD_TEST_CODEX_BIN;

it.runIf(executable).each(["codex_app", "cua_repl"])("opens a real app-server thread with plugin server %s disabled", async (name) => {
  const fixture = createIsolatedHome();
  try {
    const codexHome = join(fixture.homeDir, ".codex");
    const env = { ...fixture.env, CODEX_HOME: codexHome, OPENAI_API_KEY: "fixture" };
    mkdirSync(codexHome);
    writeFileSync(join(codexHome, "config.toml"), `model="${model}"\nmodel_reasoning_effort="high"\nopenai_base_url="http://127.0.0.1:1/v1"\n`);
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
    writeFileSync(join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: { [name]: { command: "unused-fixture" } } }));
    const options = { env, cwd: fixture.workDir };
    const cli = (args: string[]) => {
      const result = spawnSync(executable!, args, { ...options, encoding: "utf8", timeout: 10_000 });
      expect(result.status, result.error?.message ?? result.stderr).toBe(0);
      return result.stdout;
    };
    cli(["plugin", "marketplace", "add", marketplace]);
    cli(["plugin", "add", pluginId]);
    const inventory = await createCapabilityInventory({ ctx: { userHome: fixture.homeDir, env } }).get({ projectDir: fixture.workDir });
    const { caps, policy, session } = worker(fixture.workDir, name, inventory);
    expect(caps.deny.pluginOf.mcp[name]).toBe(pluginId);
    const args = buildCodexArgs(caps);
    const listArgs = ["mcp", "list", "--json"];
    expect(JSON.parse(cli(listArgs))).toContainEqual(expect.objectContaining({ name, enabled: true }));
    expect(JSON.parse(cli([...listArgs, ...args.slice(3)]))).toContainEqual(expect.objectContaining({ name, enabled: false }));

    const store = new MemorySessionStore();
    store.add({ ...makeSessionRow(1, "codex", session.cwd), role: "worker", workerId: 1, model, effort: "high" });
    for (const key of Object.keys(process.env)) {
      if (!Object.hasOwn(env, key)) vi.stubEnv(key, undefined);
    }
    const driver = createCodexDriver({
      executablePath: executable, store, env, startTimeoutMs: 10_000,
      prepareLaunch: async () => ({ env: {}, fingerprint: "fixture", promptFile: join(fixture.workDir, "prompt.md"),
        readonly: policy, tmpDir: fixture.workDir, capabilities: caps }),
    });
    try {
      await driver.start(1);
      expect(store.get(1)?.vendorSessionId).toBeTruthy();
    } finally {
      await driver.shutdown();
    }
  } finally {
    vi.unstubAllEnvs();
    fixture.cleanup();
  }
}, 45_000);
