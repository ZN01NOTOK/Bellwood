import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PM_CAPABILITY_INVENTORY_MAX_ITEMS,
  PM_CAPABILITY_INVENTORY_RETRY_MS,
  PM_CAPABILITY_INVENTORY_TTL_MS,
} from "../../shared/limits.ts";
import { claudeSyncAdapter } from "../../vendors/claude/sync.ts";
import type { VendorCapabilityScan, VendorSyncAdapter } from "../../vendors/daemon-types.ts";
import { createCapabilityInventory } from "./inventory.ts";

let root: string;
let userHome: string;
let now: number;

function writeSkill(baseDir: string, name: string, description = `Skill ${name}`): string {
  const dir = join(baseDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nBody\n`, "utf8");
  return dir;
}

function snapshotTreeHashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (cur: string, prefix: string) => {
    for (const ent of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        out[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
    }
  };
  walk(dir, "");
  return out;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pmcap-inv-"));
  userHome = join(root, "home");
  mkdirSync(userHome, { recursive: true });
  now = 100_000;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("createCapabilityInventory", () => {
  it("合并各厂商同名技能和 MCP 为一项，vendors 列出能看到它的几家", async () => {
    writeSkill(join(userHome, ".agents", "skills"), "aws-auth", "Auth skill");
    writeFileSync(
      join(userHome, ".claude.json"),
      JSON.stringify({ mcpServers: { codegraph: { command: "codegraph", args: ["mcp"] } } }),
    );
    mkdirSync(join(userHome, ".codex"), { recursive: true });
    writeFileSync(
      join(userHome, ".codex", "config.toml"),
      '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["mcp"]\n',
    );

    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const res = await inv.get({ projectDir: null });

    const skillItems = res.items.filter((i) => i.key === "skill:aws-auth");
    expect(skillItems).toHaveLength(1);
    expect(skillItems[0]!.vendors).toContain("codex");
    expect(skillItems[0]!.vendors).toContain("pi");

    const mcpItems = res.items.filter((i) => i.key === "mcp:codegraph");
    expect(mcpItems).toHaveLength(1);
    expect(mcpItems[0]!.vendors).toEqual(["claude", "codex"]);
  });

  it("codex 插件技能按 SKILL.md frontmatter 的 name 起名，插件技能和插件 MCP 记下这家来自哪个插件", async () => {
    mkdirSync(join(userHome, ".codex"), { recursive: true });
    writeFileSync(
      join(userHome, ".codex", "config.toml"),
      [
        '[plugins."spreadsheets@openai-primary-runtime"]',
        "enabled = true",
        '[plugins."unified-computer-use@openai-bundled"]',
        "enabled = true",
        "[mcp_servers.codegraph]",
        'command = "codegraph"',
        "",
      ].join("\n"),
    );
    const sheetsRoot = join(userHome, ".codex", "plugins", "cache", "openai-primary-runtime", "spreadsheets", "26.1111.10930");
    mkdirSync(join(sheetsRoot, "skills", "spreadsheets"), { recursive: true });
    writeFileSync(
      join(sheetsRoot, "skills", "spreadsheets", "SKILL.md"),
      "---\nname: Spreadsheets\ndescription: Edit sheets\n---\nBody\n",
    );
    const cuaRoot = join(userHome, ".codex", "plugins", "cache", "openai-bundled", "unified-computer-use", "26.1106.51428");
    mkdirSync(cuaRoot, { recursive: true });
    writeFileSync(join(cuaRoot, ".mcp.json"), JSON.stringify({ mcpServers: { cua_repl: { command: "node_repl" } } }));

    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const res = await inv.get({ projectDir: null });

    expect(res.items.some((i) => i.key === "skill:spreadsheets:spreadsheets")).toBe(false);
    const sheet = res.items.find((i) => i.key === "skill:spreadsheets:Spreadsheets");
    expect(sheet?.plugins).toEqual({ codex: "spreadsheets@openai-primary-runtime" });
    const cua = res.items.find((i) => i.key === "mcp:cua_repl");
    expect(cua?.plugins).toEqual({ codex: "unified-computer-use@openai-bundled" });
    expect(res.items.find((i) => i.key === "mcp:codegraph")?.plugins).toBeUndefined();
  });

  it("云端连接器按厂商分开算，键带厂商编号", async () => {
    writeFileSync(
      join(userHome, ".claude.json"),
      JSON.stringify({ claudeAiMcpEverConnected: ["claude.ai Gmail"] }),
    );
    const cacheDir = join(userHome, ".codex", "cache", "codex_apps_tools");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, "tools.json"),
      JSON.stringify({
        tools: [{ connector_id: "connector_gmail", connector_name: "Gmail", tool_name: "search" }],
      }),
    );

    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const res = await inv.get({ projectDir: null });

    const claudeConn = res.items.find((i) => i.key === "connector:claude:claude.ai Gmail");
    const codexConn = res.items.find((i) => i.key === "connector:codex:connector_gmail");
    expect(claudeConn).toBeDefined();
    expect(claudeConn?.vendors).toEqual(["claude"]);
    expect(codexConn).toBeDefined();
    expect(codexConn?.vendors).toEqual(["codex"]);
  });

  it("codex_apps_tools 缓存文件超过 2 MB（含完整工具 Schema）时仍能扫出云端连接器", async () => {
    const cacheDir = join(userHome, ".codex", "cache", "codex_apps_tools");
    mkdirSync(cacheDir, { recursive: true });
    const bigSchemaPadding = "x".repeat(2_300_000);
    writeFileSync(
      join(cacheDir, "big-tools.json"),
      JSON.stringify({
        tools: [
          {
            connector_id: "connector_openai_chatgpt_pets",
            connector_name: "Pets",
            tool_name: "feed",
            namespace_description: bigSchemaPadding,
          },
        ],
      }),
    );

    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const res = await inv.get({ projectDir: null });
    expect(res.items.find((i) => i.key === "connector:codex:connector_openai_chatgpt_pets")).toMatchObject({
      kind: "connector",
      name: "Pets",
      vendors: ["codex"],
    });
  });

  it("给了 projectDir 时含项目技能，分组 source 为 project", async () => {
    const projectDir = join(root, "my-repo");
    writeSkill(join(projectDir, ".agents", "skills"), "repo-lint", "Repo lint skill");

    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const withoutProj = await inv.get({ projectDir: null });
    expect(withoutProj.items.find((i) => i.key === "skill:repo-lint")).toBeUndefined();

    const withProj = await inv.get({ projectDir });
    const item = withProj.items.find((i) => i.key === "skill:repo-lint");
    expect(item).toBeDefined();
    const group = withProj.groups.find((g) => g.id === item!.groupId);
    expect(group?.source).toEqual({ kind: "project", projectLabel: "my-repo" });
  });

  it("插件里的技能和 MCP 归到插件分组", async () => {
    const pluginDir = join(userHome, ".claude", "plugins", "synced", "acc-1", "sales-dir");
    mkdirSync(join(pluginDir, ".claude-plugin"), { recursive: true });
    writeFileSync(join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "sales" }));
    writeSkill(join(pluginDir, "skills"), "call-prep", "Call prep");
    writeFileSync(
      join(pluginDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { salesforce: { type: "http", url: "https://example.com/mcp" } } }),
    );

    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const res = await inv.get({ projectDir: null });

    const pSkill = res.items.find((i) => i.key === "skill:sales:call-prep");
    const pMcp = res.items.find((i) => i.key === "mcp:plugin:sales:salesforce");
    expect(pSkill).toBeDefined();
    expect(pMcp).toBeDefined();

    const skillGroup = res.groups.find((g) => g.id === pSkill!.groupId);
    const mcpGroup = res.groups.find((g) => g.id === pMcp!.groupId);
    expect(skillGroup?.source).toEqual({ kind: "plugin", vendor: "claude", plugin: "sales@synced" });
    expect(mcpGroup?.source).toEqual({ kind: "plugin", vendor: "claude", plugin: "sales@synced" });
  });

  it("缓存有效期内返回同一个对象", async () => {
    writeSkill(join(userHome, ".agents", "skills"), "alpha");
    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const first = await inv.get({ projectDir: null });
    now += PM_CAPABILITY_INVENTORY_TTL_MS - 1;
    const second = await inv.get({ projectDir: null });
    expect(second).toBe(first);

    now += 2;
    const third = await inv.get({ projectDir: null });
    expect(third).not.toBe(first);
    expect(third.scannedAt).toBe(now);
  });

  it("技能目录或配置文件的 mtime 变了，下一次 get 重新扫描", async () => {
    const skillsRoot = join(userHome, ".agents", "skills");
    writeSkill(skillsRoot, "alpha");
    const claudeCfg = join(userHome, ".claude.json");
    writeFileSync(claudeCfg, JSON.stringify({ mcpServers: {} }));

    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const first = await inv.get({ projectDir: null });
    expect(first.items.map((i) => i.key)).toEqual(["skill:alpha"]);

    now += 100;
    writeFileSync(claudeCfg, JSON.stringify({ mcpServers: { added_mcp: { command: "echo", args: [] } } }));
    const st = statSync(claudeCfg);
    const bumpSec = Math.floor(st.mtimeMs / 1000) + 5;
    utimesSync(claudeCfg, bumpSec, bumpSec);

    const second = await inv.get({ projectDir: null });
    expect(second).not.toBe(first);
    expect(second.items.some((i) => i.key === "mcp:added_mcp")).toBe(true);
  });

  it("一家扫描失败时其余几家照常返回，失败结果只缓存 PM_CAPABILITY_INVENTORY_RETRY_MS", async () => {
    writeSkill(join(userHome, ".agents", "skills"), "steady-skill");
    let shouldFail = true;
    let calls = 0;
    const flakyClaude: VendorSyncAdapter = {
      ...claudeSyncAdapter,
      async scanCapabilities(): Promise<VendorCapabilityScan> {
        calls++;
        if (shouldFail) throw new Error("probe timed out");
        return {
          skills: [],
          mcp: [],
          connectors: [{ id: "claude.ai Gmail", name: "Gmail" }],
          plugins: [],
        };
      },
    };

    const inv = createCapabilityInventory({
      ctx: { userHome, env: {} },
      now: () => now,
      adapters: { claude: flakyClaude },
    });

    const r1 = await inv.get({ projectDir: null });
    expect(calls).toBe(1);
    expect(r1.items.some((i) => i.key === "skill:steady-skill")).toBe(true);
    expect(r1.items.some((i) => i.key === "connector:claude:claude.ai Gmail")).toBe(false);

    shouldFail = false;
    now += PM_CAPABILITY_INVENTORY_RETRY_MS - 1;
    const r2 = await inv.get({ projectDir: null });
    expect(r2).toBe(r1);
    expect(calls).toBe(1);

    now += 2;
    const r3 = await inv.get({ projectDir: null });
    expect(calls).toBe(2);
    expect(r3.items.some((i) => i.key === "connector:claude:claude.ai Gmail")).toBe(true);
  });

  it("detects SKILL.md creation and removal inside an existing skill folder", async () => {
    const skillsRoot = join(userHome, ".agents", "skills");
    const skillDir = join(skillsRoot, "calendar");
    mkdirSync(skillDir, { recursive: true });
    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const scope = { projectDir: null };
    expect((await inv.get(scope)).items).toEqual([]);

    writeSkill(skillsRoot, "calendar");
    expect((await inv.get(scope)).items.map((item) => item.key)).toEqual(["skill:calendar"]);
    rmSync(join(skillDir, "SKILL.md"));
    expect((await inv.get(scope)).items).toEqual([]);
  });

  it("detects the preferred OpenCode config appearing beside the original path", async () => {
    const configDir = join(userHome, ".config", "opencode");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "opencode.json"), "{}");
    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const scope = { projectDir: null };
    expect((await inv.get(scope)).items).toEqual([]);
    writeFileSync(join(configDir, "opencode.jsonc"), '{"mcp":{"calendar":{"type":"local","command":["echo"]}}}');
    expect((await inv.get(scope)).items.map((item) => item.key)).toEqual(["mcp:calendar"]);
  });

  it("retries an inventory scan when MCP config changes during the scan", async () => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => { release = resolve; });
    const claude: VendorSyncAdapter = {
      ...claudeSyncAdapter,
      async scanCapabilities() {
        await promise;
        return { skills: [], mcp: [], connectors: [], plugins: [] };
      },
    };
    const cfg = join(userHome, ".claude.json");
    writeFileSync(cfg, '{"mcpServers":{}}');
    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now, adapters: { claude } });
    const scope = { projectDir: null };
    const scan = inv.get(scope);
    writeFileSync(cfg, '{"mcpServers":{"calendar":{"command":"echo"}}}');
    release();
    const result = await scan;
    expect(result.items.map((item) => item.key)).toEqual(["mcp:calendar"]);
    expect(await inv.get(scope)).toBe(result);
  });

  it("超过 PM_CAPABILITY_INVENTORY_MAX_ITEMS 时截断并标 truncated", async () => {
    const hugeClaude: VendorSyncAdapter = {
      ...claudeSyncAdapter,
      async scanCapabilities(): Promise<VendorCapabilityScan> {
        return {
          skills: Array.from({ length: PM_CAPABILITY_INVENTORY_MAX_ITEMS + 25 }, (_, idx) => ({
            name: `bulk-skill-${String(idx).padStart(4, "0")}`,
            dir: `/fake/skills/${idx}`,
            description: null,
            source: { kind: "vendor_bundled" as const, vendor: "claude" as const },
          })),
          mcp: [],
          connectors: [],
          plugins: [],
        };
      },
    };

    const inv = createCapabilityInventory({
      ctx: { userHome, env: {} },
      now: () => now,
      adapters: { claude: hugeClaude },
    });
    const res = await inv.get({ projectDir: null });
    expect(res.truncated).toBe(true);
    expect(res.items).toHaveLength(PM_CAPABILITY_INVENTORY_MAX_ITEMS);
  });

  it("invalidate 后重新扫描", async () => {
    writeSkill(join(userHome, ".agents", "skills"), "alpha");
    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const first = await inv.get({ projectDir: null });

    now += 10;
    inv.invalidate();
    const second = await inv.get({ projectDir: null });
    expect(second).not.toBe(first);
    expect(second.scannedAt).toBe(now);
  });

  it("Claude synced 插件读取 manifest.json：纳入 available 同步插件并统一用 <label>@synced，跳过 disabled/uninstalled、只扫当前 ~g<gen> 目录并过滤空 .mcp.json 占位符", async () => {
    const accDir = join(userHome, ".claude", "plugins", "synced", "acc-1");
    mkdirSync(accDir, { recursive: true });
    writeFileSync(
      join(accDir, "manifest.json"),
      JSON.stringify({
        plugins: [
          {
            pluginId: "plugin_01LLukZHzDcsFS6iiLPxC5sW",
            name: "sales",
            generation: 9,
            installationPreference: "available",
            marketplaceName: "anthropic-plugin-directory",
            marketplaceKind: "official",
          },
          {
            pluginId: "plugin_01DisabledMarketplaceId",
            name: "marketing",
            generation: 3,
            installationPreference: "disabled",
            marketplaceName: "anthropic-plugin-directory",
            marketplaceKind: "official",
          },
          {
            pluginId: "plugin_01UninstalledMarketplaceId",
            name: "legacy",
            generation: 1,
            installationPreference: "uninstalled",
            marketplaceName: "anthropic-plugin-directory",
            marketplaceKind: "official",
          },
        ],
      }),
    );
    // Stale un-suffixed legacy residue dir that must be ignored when generation 9 exists.
    const legacySales = join(accDir, "sales");
    mkdirSync(join(legacySales, ".claude-plugin"), { recursive: true });
    writeFileSync(join(legacySales, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "sales" }));
    writeSkill(join(legacySales, "skills"), "stale-old-skill", "Should not be scanned");

    const currentSales = join(accDir, "sales~g9");
    mkdirSync(join(currentSales, ".claude-plugin"), { recursive: true });
    writeFileSync(join(currentSales, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "sales" }));
    writeSkill(join(currentSales, "skills"), "call-prep", "Call prep");
    writeFileSync(
      join(currentSales, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          salesforce: { type: "http", url: "https://example.com/mcp" },
          empty_placeholder: { type: "http", url: "" },
          blank_placeholder: {},
        },
      }),
    );

    const disabledDir = join(accDir, "marketing~g3");
    mkdirSync(join(disabledDir, ".claude-plugin"), { recursive: true });
    writeFileSync(join(disabledDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "marketing" }));
    writeSkill(join(disabledDir, "skills"), "campaign", "Campaign");

    const uninstalledDir = join(accDir, "legacy~g1");
    mkdirSync(join(uninstalledDir, ".claude-plugin"), { recursive: true });
    writeFileSync(join(uninstalledDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "legacy" }));
    writeSkill(join(uninstalledDir, "skills"), "removed-skill", "Removed");

    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const res = await inv.get({ projectDir: null });

    expect(res.items.find((i) => i.key === "skill:sales:call-prep")).toMatchObject({
      plugins: { claude: "sales@synced" },
    });
    expect(res.items.find((i) => i.key === "mcp:plugin:sales:salesforce")).toMatchObject({
      plugins: { claude: "sales@synced" },
    });
    expect(res.items.some((i) => i.key === "skill:sales:stale-old-skill")).toBe(false);
    expect(res.items.some((i) => i.key === "mcp:plugin:sales:empty_placeholder")).toBe(false);
    expect(res.items.some((i) => i.key === "mcp:plugin:sales:blank_placeholder")).toBe(false);
    expect(res.items.some((i) => i.key === "skill:marketing:campaign")).toBe(false);
    expect(res.items.some((i) => i.key === "skill:legacy:removed-skill")).toBe(false);

    // Updating manifest.json (re-enabling marketing) must invalidate cache via watch stamps.
    now += 100;
    writeFileSync(
      join(accDir, "manifest.json"),
      JSON.stringify({
        plugins: [
          { pluginId: "plugin_01LLukZHzDcsFS6iiLPxC5sW", name: "sales", generation: 9, installationPreference: "available" },
          { pluginId: "plugin_01DisabledMarketplaceId", name: "marketing", generation: 3, installationPreference: "installed" },
        ],
      }),
    );
    const st = statSync(join(accDir, "manifest.json"));
    const bumpSec = Math.floor(st.mtimeMs / 1000) + 5;
    utimesSync(join(accDir, "manifest.json"), bumpSec, bumpSec);

    const updated = await inv.get({ projectDir: null });
    expect(updated).not.toBe(res);
    expect(updated.items.find((i) => i.key === "skill:marketing:campaign")).toMatchObject({
      plugins: { claude: "marketing@synced" },
    });
  });

  it("Claude synced 插件无 manifest.json 时回退 .meta.json（保留 available、跳过 disabled/uninstalled）；补扫 ~/.claude/skills/synced 为 anthropic-skills:<dir>", async () => {
    const accDir = join(userHome, ".claude", "plugins", "synced", "acc-2");
    mkdirSync(join(accDir, "alpha~g4", ".claude-plugin"), { recursive: true });
    writeFileSync(join(accDir, "alpha~g4", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "alpha" }));
    writeSkill(join(accDir, "alpha~g4", "skills"), "real", "Real");
    writeFileSync(join(accDir, "alpha~g4.meta.json"), JSON.stringify({ installation_preference: "installed" }));

    mkdirSync(join(accDir, "beta~g2", ".claude-plugin"), { recursive: true });
    writeFileSync(join(accDir, "beta~g2", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "beta" }));
    writeSkill(join(accDir, "beta~g2", "skills"), "available-skill", "Available");
    writeFileSync(join(accDir, "beta~g2.meta.json"), JSON.stringify({ installation_preference: "available" }));

    mkdirSync(join(accDir, "gamma~g1", ".claude-plugin"), { recursive: true });
    writeFileSync(join(accDir, "gamma~g1", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "gamma" }));
    writeSkill(join(accDir, "gamma~g1", "skills"), "disabled-skill", "Disabled");
    writeFileSync(join(accDir, "gamma~g1.meta.json"), JSON.stringify({ installation_preference: "disabled" }));

    writeSkill(join(userHome, ".claude", "skills", "synced", "acc-2"), "pdf", "PDF helper");

    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const res = await inv.get({ projectDir: null });

    expect(res.items.find((i) => i.key === "skill:alpha:real")).toMatchObject({ plugins: { claude: "alpha@synced" } });
    expect(res.items.find((i) => i.key === "skill:beta:available-skill")).toMatchObject({ plugins: { claude: "beta@synced" } });
    expect(res.items.some((i) => i.key === "skill:gamma:disabled-skill")).toBe(false);
    const syncedSkill = res.items.find((i) => i.key === "skill:anthropic-skills:pdf");
    expect(syncedSkill).toBeDefined();
    expect(syncedSkill?.vendors).toEqual(["claude"]);
    expect(syncedSkill?.plugins).toBeUndefined();
    const group = res.groups.find((g) => g.id === syncedSkill!.groupId);
    expect(group?.source).toEqual({ kind: "vendor_bundled", vendor: "claude" });
  });

  it("codex 插件缓存 .codex/plugins/cache/*/* 出现新版本目录时刷新库存缓存", async () => {
    mkdirSync(join(userHome, ".codex"), { recursive: true });
    writeFileSync(
      join(userHome, ".codex", "config.toml"),
      '[plugins."sheets@openai-primary-runtime"]\nenabled = true\n',
    );
    const pluginBase = join(userHome, ".codex", "plugins", "cache", "openai-primary-runtime", "sheets");
    const v1 = join(pluginBase, "1.0.0");
    writeSkill(join(v1, "skills"), "v1-skill", "V1");

    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const first = await inv.get({ projectDir: null });
    expect(first.items.some((i) => i.key === "skill:sheets:v1-skill")).toBe(true);

    now += 100;
    const v2 = join(pluginBase, "2.0.0");
    writeSkill(join(v2, "skills"), "v2-skill", "V2");
    const second = await inv.get({ projectDir: null });
    expect(second).not.toBe(first);
    expect(second.items.some((i) => i.key === "skill:sheets:v2-skill")).toBe(true);
  });

  it("扫描不写任何用户配置文件", async () => {
    writeSkill(join(userHome, ".agents", "skills"), "alpha");
    writeFileSync(
      join(userHome, ".claude.json"),
      JSON.stringify({ mcpServers: { codegraph: { command: "codegraph", args: [] } } }),
    );
    mkdirSync(join(userHome, ".codex"), { recursive: true });
    writeFileSync(join(userHome, ".codex", "config.toml"), '[mcp_servers.codegraph]\ncommand = "codegraph"\n');

    const before = snapshotTreeHashes(userHome);
    const inv = createCapabilityInventory({ ctx: { userHome, env: {} }, now: () => now });
    const snapshot = await inv.get({ projectDir: null });
    const after = snapshotTreeHashes(userHome);
    expect(after).toEqual(before);
    expect(snapshot.vendorIsolation?.cursor).toEqual({ skill: "shared", mcp: "shared", connector: "shared" });
    expect(snapshot.vendorIsolation?.kimi).toEqual({ skill: "shared", mcp: "shared", connector: "shared" });
    expect(snapshot.vendorIsolation?.agy).toEqual({ skill: "shared", mcp: "session", connector: "shared" });
    expect(snapshot.vendorIsolation?.claude).toEqual({ skill: "session", mcp: "session", connector: "session" });
  });
});
