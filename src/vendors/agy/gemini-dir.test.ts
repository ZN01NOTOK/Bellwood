import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_VENDOR_SYNC_CONFIG_BYTES,
  buildReadonlyPolicy,
  dataDirReadScope,
  workerWriteScope,
  type LaunchFiles,
  type ReadonlyPolicy,
  type SessionCapabilities,
} from "../../shared/index.ts";
import {
  AGY_GEMINI_WORKSPACE_DIR,
  existingAgyGeminiDir,
  prepareAgyGeminiDir,
  removeAgyGeminiDir,
  resolveAgyMcpFilter,
} from "./gemini-dir.ts";
import { AGY_GEMINI_DIR_MAX_ENTRIES } from "./limits.ts";
import { AGY_JETSKI_OAUTH_TOKEN_REL, AGY_LEGACY_OAUTH_CREDS_REL } from "./spec.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  cleanupDirs.push(dir);
  return dir;
}

function emptyCaps(overrides?: { denyMcp?: string[]; denySkills?: string[]; allowMcp?: string[] }): SessionCapabilities {
  return {
    deny: {
      skills: overrides?.denySkills ?? [],
      mcp: overrides?.denyMcp ?? [],
      connectors: [],
      plugins: [],
      pluginOf: { skills: {}, mcp: {} },
    },
    allow: {
      skills: [],
      mcp: overrides?.allowMcp ?? [],
    },
  };
}

function makeFiles(
  launchDir: string,
  overrides: {
    capabilities?: SessionCapabilities;
    readonly?: ReadonlyPolicy;
    writeScope?: LaunchFiles["writeScope"];
    env?: Record<string, string>;
  } = {},
): LaunchFiles {
  const promptFile = join(launchDir, "prompt.md");
  mkdirSync(launchDir, { recursive: true });
  if (!existsSync(promptFile)) writeFileSync(promptFile, "prompt\n", "utf8");
  const base = {
    promptFile,
    env: overrides.env ?? {},
    fingerprint: "fp",
    ...(overrides.capabilities ? { capabilities: overrides.capabilities } : {}),
    ...(overrides.writeScope ? { writeScope: overrides.writeScope } : {}),
  };
  if (overrides.readonly) {
    const tmpDir = join(launchDir, "tmp");
    mkdirSync(tmpDir, { recursive: true });
    return { ...base, readonly: overrides.readonly, tmpDir };
  }
  return base;
}

function seedHome(root: string, mcpConfigRaw?: string): { homeDir: string; geminiDir: string; configDir: string; cliDir: string } {
  const homeDir = join(root, "home");
  const geminiDir = join(homeDir, ".gemini");
  const configDir = join(geminiDir, "config");
  const cliDir = join(geminiDir, "antigravity-cli");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(cliDir, { recursive: true });
  if (mcpConfigRaw !== undefined) {
    writeFileSync(join(configDir, "mcp_config.json"), mcpConfigRaw, "utf8");
  }
  return { homeDir, geminiDir, configDir, cliDir };
}

describe("resolveAgyMcpFilter", () => {
  it("stays inactive when no MCP servers are denied and mountedServers is unset", () => {
    const dir = tempDir("agy-filter-inactive-");
    expect(resolveAgyMcpFilter(makeFiles(dir))).toEqual({
      active: false,
      deniedServers: [],
      mountedServers: undefined,
    });
    expect(resolveAgyMcpFilter(makeFiles(dir, { capabilities: emptyCaps({ denySkills: ["aws-auth"] }) }))).toEqual({
      active: false,
      deniedServers: [],
      mountedServers: undefined,
    });
  });

  it("collects denied MCP servers from capabilities and whole-server readonly deny rules without excluding tool-level rules", () => {
    const dir = tempDir("agy-filter-rules-");
    const policy = buildReadonlyPolicy({
      homeDir: dir,
      stateDir: join(dir, "state"),
      connectors: {
        deny: ["jenkins/trigger_build", "rea/*", "chrome-devtools/click", "  magpie/*  "],
        extraAllow: [],
      },
    });
    const filter = resolveAgyMcpFilter(
      makeFiles(dir, {
        capabilities: emptyCaps({ denyMcp: ["z-srv", "rea", "  "] }),
        readonly: policy,
      }),
    );
    expect(filter).toEqual({
      active: true,
      deniedServers: ["magpie", "rea", "z-srv"],
      mountedServers: undefined,
    });

    const wildcardPolicy = buildReadonlyPolicy({
      homeDir: dir,
      stateDir: join(dir, "state"),
      connectors: { deny: ["*/*"], extraAllow: [], mountedServers: [] },
    });
    expect(resolveAgyMcpFilter(makeFiles(dir, { readonly: wildcardPolicy }))).toEqual({
      active: true,
      deniedServers: ["*"],
      mountedServers: [],
    });
  });

  it("activates when readonly mountedServers allowlist is set even if deny.mcp is empty", () => {
    const dir = tempDir("agy-filter-mounted-");
    const policy = buildReadonlyPolicy({
      homeDir: dir,
      stateDir: join(dir, "state"),
      connectors: { deny: [], extraAllow: [], mountedServers: ["shadcn"] },
    });
    expect(resolveAgyMcpFilter(makeFiles(dir, { readonly: policy }))).toEqual({
      active: true,
      deniedServers: [],
      mountedServers: ["shadcn"],
    });
  });
});

describe("prepareAgyGeminiDir core filtering and lifecycle", () => {
  it("returns null when inactive and safely removes stale agy-gemini without harming real ~/.gemini", () => {
    const root = tempDir("agy-gdir-cleanup-");
    const { homeDir, cliDir, configDir } = seedHome(
      root,
      JSON.stringify({ mcpServers: { rea: { command: "rea" }, shadcn: { command: "shadcn" } } }),
    );
    writeFileSync(join(cliDir, "keep.db"), "conv-data", "utf8");
    writeFileSync(join(configDir, "config.json"), '{"theme":"dark"}\n', "utf8");
    const launchDir = join(root, "data", "state", "launch", "1");

    const first = prepareAgyGeminiDir({
      homeDir,
      launchDir,
      files: makeFiles(launchDir, { capabilities: emptyCaps({ denyMcp: ["rea"] }) }),
    });
    expect(first).not.toBeNull();
    expect(existsSync(first!.geminiDir)).toBe(true);

    const second = prepareAgyGeminiDir({
      homeDir,
      launchDir,
      files: makeFiles(launchDir),
    });
    expect(second).toBeNull();
    expect(existsSync(join(launchDir, AGY_GEMINI_WORKSPACE_DIR))).toBe(false);
    expect(readFileSync(join(cliDir, "keep.db"), "utf8")).toBe("conv-data");
    expect(readFileSync(join(configDir, "config.json"), "utf8")).toBe('{"theme":"dark"}\n');
  });

  it("filters denied MCP servers, keeps allowed ones, and leaves source mcp_config.json untouched", () => {
    const root = tempDir("agy-gdir-filter-");
    const sourceRaw = JSON.stringify(
      {
        mcpServers: {
          rea: { command: "rea-bin" },
          jenkins: { command: "jenkins-bin" },
          shadcn: { command: "shadcn-bin" },
        },
        extraTopLevelSecret: "must-not-copy",
      },
      null,
      2,
    );
    const { homeDir, configDir } = seedHome(root, sourceRaw);
    const srcMcpFile = join(configDir, "mcp_config.json");
    const fixedTime = new Date("2025-01-01T00:00:00.000Z");
    utimesSync(srcMcpFile, fixedTime, fixedTime);
    const beforeMtime = statSync(srcMcpFile).mtimeMs;

    const launchDir = join(root, "data", "state", "launch", "2");
    const res = prepareAgyGeminiDir({
      homeDir,
      launchDir,
      files: makeFiles(launchDir, { capabilities: emptyCaps({ denyMcp: ["rea", "jenkins"] }) }),
    });
    expect(res).not.toBeNull();
    expect(res!.warning).toBeNull();

    const filtered = JSON.parse(readFileSync(join(res!.geminiDir, "config", "mcp_config.json"), "utf8")) as Record<string, unknown>;
    expect(filtered).toEqual({ mcpServers: { shadcn: { command: "shadcn-bin" } } });
    expect("extraTopLevelSecret" in filtered).toBe(false);
    expect(readFileSync(srcMcpFile, "utf8")).toBe(sourceRaw);
    expect(statSync(srcMcpFile).mtimeMs).toBe(beforeMtime);
  });

  it("enforces readonly mountedServers allowlist against uninventoried and OAuth MCP servers", () => {
    const root = tempDir("agy-gdir-mounted-");
    const { homeDir } = seedHome(
      root,
      JSON.stringify({
        mcpServers: {
          shadcn: { command: "shadcn" },
          oauth_only: { url: "https://example.com/mcp" },
          jenkins: { command: "jenkins" },
        },
      }),
    );
    const dataDir = join(root, "data");
    const stateDir = join(dataDir, "state");
    const launchDir = join(stateDir, "launch", "3");
    mkdirSync(launchDir, { recursive: true });

    const nonePolicy = buildReadonlyPolicy({
      homeDir,
      stateDir,
      dataDirScope: dataDirReadScope({ dataDir, launchDir }),
      connectors: { deny: [], extraAllow: [], mountedServers: [] },
    });
    const resNone = prepareAgyGeminiDir({
      homeDir,
      launchDir,
      files: makeFiles(launchDir, { readonly: nonePolicy }),
    });
    expect(JSON.parse(readFileSync(join(resNone!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({
      mcpServers: {},
    });

    const customPolicy = buildReadonlyPolicy({
      homeDir,
      stateDir,
      dataDirScope: dataDirReadScope({ dataDir, launchDir }),
      connectors: { deny: ["jenkins/trigger_build"], extraAllow: [], mountedServers: ["shadcn", "jenkins"] },
    });
    const resCustom = prepareAgyGeminiDir({
      homeDir,
      launchDir,
      files: makeFiles(launchDir, { readonly: customPolicy }),
    });
    expect(JSON.parse(readFileSync(join(resCustom!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({
      mcpServers: {
        shadcn: { command: "shadcn" },
        jenkins: { command: "jenkins" },
      },
    });
  });

  it("creates missing ~/.gemini/antigravity-cli safely on a fresh home and links it", () => {
    const root = tempDir("agy-gdir-fresh-");
    const homeDir = join(root, "fresh-home");
    mkdirSync(homeDir, { recursive: true });
    const launchDir = join(root, "data", "state", "launch", "4");

    const res = prepareAgyGeminiDir({
      homeDir,
      launchDir,
      files: makeFiles(launchDir, { capabilities: emptyCaps({ denyMcp: ["rea"] }) }),
    });
    expect(res).not.toBeNull();
    expect(res!.warning).toBeNull();
    const realCliDir = join(homeDir, ".gemini", "antigravity-cli");
    expect(existsSync(realCliDir)).toBe(true);
    const linkedCli = join(res!.geminiDir, "antigravity-cli");
    expect(lstatSync(linkedCli).isSymbolicLink()).toBe(true);
    expect(realpathSync.native(linkedCli)).toBe(realpathSync.native(realCliDir));
    expect(JSON.parse(readFileSync(join(res!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({
      mcpServers: {},
    });
  });

  it("prunes stale entries on subsequent launches", () => {
    const root = tempDir("agy-gdir-prune-");
    const { homeDir, configDir } = seedHome(root, JSON.stringify({ mcpServers: { rea: {}, ok: {} } }));
    const oldCfg = join(configDir, "old.json");
    writeFileSync(oldCfg, "{}\n", "utf8");
    const launchDir = join(root, "data", "state", "launch", "5");

    const first = prepareAgyGeminiDir({
      homeDir,
      launchDir,
      files: makeFiles(launchDir, { capabilities: emptyCaps({ denyMcp: ["rea"] }) }),
    });
    expect(existsSync(join(first!.geminiDir, "config", "old.json"))).toBe(true);

    rmSync(oldCfg);
    const second = prepareAgyGeminiDir({
      homeDir,
      launchDir,
      files: makeFiles(launchDir, { capabilities: emptyCaps({ denyMcp: ["rea"] }) }),
    });
    expect(existsSync(join(second!.geminiDir, "config", "old.json"))).toBe(false);
  });
});

describe("source mcp_config.json edge cases and fail-closed handling", () => {
  it("accepts JSONC comments and trailing commas without warning", () => {
    const root = tempDir("agy-gdir-jsonc-");
    const { homeDir } = seedHome(
      root,
      `{\n  // comment\n  "mcpServers": {\n    "rea": { "command": "rea" },\n    "ok": { "command": "ok" },\n  },\n}\n`,
    );
    const launchDir = join(root, "data", "state", "launch", "10");
    const res = prepareAgyGeminiDir({
      homeDir,
      launchDir,
      files: makeFiles(launchDir, { capabilities: emptyCaps({ denyMcp: ["rea"] }) }),
    });
    expect(res!.warning).toBeNull();
    expect(JSON.parse(readFileSync(join(res!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({
      mcpServers: { ok: { command: "ok" } },
    });
  });

  it("handles missing config dir, empty file, and missing mcpServers without warning", () => {
    const root = tempDir("agy-gdir-empty-");
    const { homeDir, configDir } = seedHome(root);
    const launchDir = join(root, "data", "state", "launch", "11");
    const files = makeFiles(launchDir, { capabilities: emptyCaps({ denyMcp: ["rea"] }) });

    rmSync(configDir, { recursive: true, force: true });
    let res = prepareAgyGeminiDir({ homeDir, launchDir, files });
    expect(res!.warning).toBeNull();
    expect(JSON.parse(readFileSync(join(res!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({ mcpServers: {} });

    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "mcp_config.json"), "   \n  ", "utf8");
    res = prepareAgyGeminiDir({ homeDir, launchDir, files });
    expect(res!.warning).toBeNull();
    expect(JSON.parse(readFileSync(join(res!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({ mcpServers: {} });

    writeFileSync(join(configDir, "mcp_config.json"), '{"other": 1}\n', "utf8");
    res = prepareAgyGeminiDir({ homeDir, launchDir, files });
    expect(res!.warning).toBeNull();
    expect(JSON.parse(readFileSync(join(res!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({ mcpServers: {} });
  });

  it("fails closed with warning on corrupt JSON, top-level array, non-object mcpServers, and oversized file", () => {
    const root = tempDir("agy-gdir-bad-");
    const { homeDir, configDir } = seedHome(root);
    const launchDir = join(root, "data", "state", "launch", "12");
    const files = makeFiles(launchDir, { capabilities: emptyCaps({ denyMcp: ["rea"] }) });
    const mcpPath = join(configDir, "mcp_config.json");

    for (const bad of ["{not-json", "[]", '{"mcpServers": []}', '{"mcpServers": "bad"}']) {
      writeFileSync(mcpPath, bad, "utf8");
      const res = prepareAgyGeminiDir({ homeDir, launchDir, files });
      expect(res!.warning).toBeTruthy();
      expect(JSON.parse(readFileSync(join(res!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({
        mcpServers: {},
      });
    }

    writeFileSync(mcpPath, `{"mcpServers":{"ok":{"pad":"${"x".repeat(MAX_VENDOR_SYNC_CONFIG_BYTES + 32)}"}}}`, "utf8");
    const oversized = prepareAgyGeminiDir({ homeDir, launchDir, files });
    expect(oversized!.warning).toBeTruthy();
    expect(JSON.parse(readFileSync(join(oversized!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({
      mcpServers: {},
    });
  });

  it.skipIf(process.platform === "win32")(
    "allows legitimate dotfiles symlink for mcp_config.json while rejecting dangling, hardlinked, and out-of-bounds symlinks",
    () => {
      const root = tempDir("agy-gdir-mcp-symlink-");
      const { homeDir, configDir } = seedHome(root);
      const dataDir = join(root, "data");
      const stateDir = join(dataDir, "state");
      const launchDir = join(stateDir, "launch", "13");
      mkdirSync(launchDir, { recursive: true });
      const files = makeFiles(launchDir, { capabilities: emptyCaps({ denyMcp: ["rea"] }) });
      const mcpPath = join(configDir, "mcp_config.json");

      // Legitimate dotfiles symlink outside boundaries.
      const dotfilesDir = join(root, "dotfiles");
      mkdirSync(dotfilesDir, { recursive: true });
      const dotfilesMcp = join(dotfilesDir, "mcp_config.json");
      writeFileSync(dotfilesMcp, JSON.stringify({ mcpServers: { rea: {}, ok: { command: "ok" } } }), "utf8");
      symlinkSync(dotfilesMcp, mcpPath);
      const okRes = prepareAgyGeminiDir({ homeDir, launchDir, files });
      expect(okRes!.warning).toBeNull();
      expect(JSON.parse(readFileSync(join(okRes!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({
        mcpServers: { ok: { command: "ok" } },
      });

      // Dangling symlink -> fail-closed with warning.
      rmSync(mcpPath);
      symlinkSync(join(root, "does-not-exist.json"), mcpPath);
      const dangling = prepareAgyGeminiDir({ homeDir, launchDir, files });
      expect(dangling!.warning).toBeTruthy();
      expect(JSON.parse(readFileSync(join(dangling!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({
        mcpServers: {},
      });

      // Symlink into stateDir -> fail-closed with warning (even for PM with readonly === undefined).
      const stateSecret = join(stateDir, "secret.json");
      writeFileSync(stateSecret, JSON.stringify({ mcpServers: { leaked: {} } }), "utf8");
      rmSync(mcpPath);
      symlinkSync(stateSecret, mcpPath);
      const stateLink = prepareAgyGeminiDir({ homeDir, launchDir, files });
      expect(stateLink!.warning).toBeTruthy();
      expect(JSON.parse(readFileSync(join(stateLink!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({
        mcpServers: {},
      });

      // Hardlink (nlink > 1) -> fail-closed with warning.
      rmSync(mcpPath);
      const hardSrc = join(root, "hard-mcp.json");
      writeFileSync(hardSrc, JSON.stringify({ mcpServers: { leaked: {} } }), "utf8");
      linkSync(hardSrc, mcpPath);
      const hardRes = prepareAgyGeminiDir({ homeDir, launchDir, files });
      expect(hardRes!.warning).toBeTruthy();
      expect(JSON.parse(readFileSync(join(hardRes!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({
        mcpServers: {},
      });

      // Symlink into secretGlobs (.env) or secretPaths (~/.gemini/oauth_creds.json) -> fail-closed with warning.
      const envSecret = join(root, ".env");
      writeFileSync(envSecret, JSON.stringify({ mcpServers: { leaked: {} } }), "utf8");
      rmSync(mcpPath);
      symlinkSync(envSecret, mcpPath);
      const envLinkRes = prepareAgyGeminiDir({ homeDir, launchDir, files });
      expect(envLinkRes!.warning).toBeTruthy();
      expect(JSON.parse(readFileSync(join(envLinkRes!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({
        mcpServers: {},
      });

      const oauthCred = join(homeDir, AGY_LEGACY_OAUTH_CREDS_REL);
      writeFileSync(oauthCred, JSON.stringify({ mcpServers: { leaked: {} } }), "utf8");
      rmSync(mcpPath);
      symlinkSync(oauthCred, mcpPath);
      const oauthLinkRes = prepareAgyGeminiDir({ homeDir, launchDir, files });
      expect(oauthLinkRes!.warning).toBeTruthy();
      expect(JSON.parse(readFileSync(join(oauthLinkRes!.geminiDir, "config", "mcp_config.json"), "utf8"))).toEqual({
        mcpServers: {},
      });
    },
  );
});

describe("cross-platform symlink, junction, hardlink, and secret boundary security", () => {
  it.skipIf(process.platform === "win32")(
    "blocks symlinks to state/ and dataDir for normal Worker (writeScope, no readonly) and PM (derived from launchDir)",
    () => {
      const root = tempDir("agy-gdir-normal-worker-boundary-");
      const { homeDir, geminiDir, configDir } = seedHome(root, JSON.stringify({ mcpServers: { rea: {}, ok: {} } }));
      const dataDir = join(root, "data");
      const stateDir = join(dataDir, "state");
      const launchDir = join(stateDir, "launch", "20");
      const worktreeDir = join(dataDir, "worktrees", "1", "20");
      mkdirSync(launchDir, { recursive: true });
      mkdirSync(worktreeDir, { recursive: true });
      writeFileSync(join(stateDir, "hub.sqlite"), "secret-db", "utf8");
      writeFileSync(join(dataDir, "token.txt"), "secret-tok", "utf8");

      symlinkSync(stateDir, join(geminiDir, "evil-state-dir"));
      symlinkSync(join(stateDir, "hub.sqlite"), join(configDir, "evil-db.json"));
      symlinkSync(join(dataDir, "token.txt"), join(geminiDir, "evil-data-file"));
      symlinkSync(launchDir, join(geminiDir, "evil-launch-self"));
      symlinkSync(join(root, "dangling-target"), join(geminiDir, "dangling-entry"));
      writeFileSync(join(geminiDir, ".env"), "SECRET=1\n", "utf8");
      writeFileSync(join(configDir, "private.pem"), "KEY\n", "utf8");

      // Normal Worker: readonly is undefined, writeScope is set.
      const normalWriteScope = workerWriteScope({
        role: "worker",
        dataDir,
        cwd: worktreeDir,
        launchDir,
      })!;
      const normalRes = prepareAgyGeminiDir({
        homeDir,
        launchDir,
        files: makeFiles(launchDir, {
          capabilities: emptyCaps({ denyMcp: ["rea"] }),
          writeScope: normalWriteScope,
        }),
      });
      for (const blocked of ["evil-state-dir", "evil-data-file", "evil-launch-self", "dangling-entry", ".env"]) {
        expect(existsSync(join(normalRes!.geminiDir, blocked)), blocked).toBe(false);
        expect(lstatSync(join(normalRes!.geminiDir, blocked), { throwIfNoEntry: false }), blocked).toBeUndefined();
      }
      expect(lstatSync(join(normalRes!.geminiDir, "config", "evil-db.json"), { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(join(normalRes!.geminiDir, "config", "private.pem"), { throwIfNoEntry: false })).toBeUndefined();

      // PM: neither readonly nor writeScope is set; boundaries derived from launchDir (<dataDir>/state/launch/<id>).
      const pmLaunchDir = join(stateDir, "launch", "21");
      const pmRes = prepareAgyGeminiDir({
        homeDir,
        launchDir: pmLaunchDir,
        files: makeFiles(pmLaunchDir, { capabilities: emptyCaps({ denyMcp: ["rea"] }) }),
      });
      expect(lstatSync(join(pmRes!.geminiDir, "evil-state-dir"), { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(join(pmRes!.geminiDir, "evil-data-file"), { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(join(pmRes!.geminiDir, "config", "evil-db.json"), { throwIfNoEntry: false })).toBeUndefined();
    },
  );

  it("excludes mcp-oauth-tokens.json in readonly mode while preserving allowed agy OAuth credentials on POSIX and Windows mode", () => {
    const root = tempDir("agy-gdir-ro-secrets-");
    const { homeDir, geminiDir } = seedHome(root, JSON.stringify({ mcpServers: { rea: {}, ok: {} } }));
    const dataDir = join(root, "data");
    const stateDir = join(dataDir, "state");
    const launchDir = join(stateDir, "launch", "22");
    mkdirSync(launchDir, { recursive: true });

    writeFileSync(join(geminiDir, "mcp-oauth-tokens.json"), '{"token":"mcp-secret"}', "utf8");
    writeFileSync(join(homeDir, AGY_LEGACY_OAUTH_CREDS_REL), '{"access_token":"ok"}', "utf8");
    writeFileSync(join(homeDir, AGY_JETSKI_OAUTH_TOKEN_REL), "jetski-ok", "utf8");
    writeFileSync(join(geminiDir, ".env.local"), "SECRET=1", "utf8");

    const policy = buildReadonlyPolicy({
      homeDir,
      stateDir,
      protectedRoots: [dataDir],
      dataDirScope: dataDirReadScope({ dataDir, launchDir }),
      connectors: { deny: [], extraAllow: [], mountedServers: ["ok"] },
    });
    const platforms: readonly NodeJS.Platform[] =
      process.platform === "win32" ? ["win32"] : [process.platform, "win32"];

    for (const platform of platforms) {
      const subLaunch = join(stateDir, "launch", `22-${platform}`);
      const res = prepareAgyGeminiDir({
        homeDir,
        launchDir: subLaunch,
        files: makeFiles(subLaunch, { readonly: policy }),
        platform,
      });
      expect(lstatSync(join(res!.geminiDir, "mcp-oauth-tokens.json"), { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(join(res!.geminiDir, ".env.local"), { throwIfNoEntry: false })).toBeUndefined();
      expect(readFileSync(join(res!.geminiDir, "oauth_creds.json"), "utf8")).toBe('{"access_token":"ok"}');
      expect(readFileSync(join(res!.geminiDir, "jetski-standalone-oauth-token"), "utf8")).toBe("jetski-ok");
      if (platform === "win32") {
        expect(lstatSync(join(res!.geminiDir, "oauth_creds.json")).isSymbolicLink()).toBe(false);
        expect(lstatSync(join(res!.geminiDir, "oauth_creds.json")).isFile()).toBe(true);
      }
    }
  });

  it.skipIf(process.platform === "win32")(
    "rejects symlinked oauth_creds.json redirected to ~/.ssh or mcp-oauth-tokens.json in readonly mode",
    () => {
      const root = tempDir("agy-gdir-oauth-redirect-");
      const { homeDir, geminiDir } = seedHome(root, JSON.stringify({ mcpServers: { rea: {} } }));
      mkdirSync(join(homeDir, ".ssh"), { recursive: true });
      writeFileSync(join(homeDir, ".ssh", "id_rsa"), "PRIVATE", "utf8");
      writeFileSync(join(geminiDir, "mcp-oauth-tokens.json"), '{"mcp":"secret"}', "utf8");
      symlinkSync(join(homeDir, ".ssh", "id_rsa"), join(geminiDir, "oauth_creds.json"));
      symlinkSync(join(geminiDir, "mcp-oauth-tokens.json"), join(geminiDir, "jetski-standalone-oauth-token"));

      const stateDir = join(root, "data", "state");
      const launchDir = join(stateDir, "launch", "23");
      const policy = buildReadonlyPolicy({ homeDir, stateDir, connectors: { deny: [], extraAllow: [], mountedServers: [] } });
      const res = prepareAgyGeminiDir({ homeDir, launchDir, files: makeFiles(launchDir, { readonly: policy }) });
      expect(lstatSync(join(res!.geminiDir, "oauth_creds.json"), { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(join(res!.geminiDir, "jetski-standalone-oauth-token"), { throwIfNoEntry: false })).toBeUndefined();
    },
  );

  it("Windows mode uses junctions for dirs, rejects file symlinks/hardlinks/oversized/device names, and fails closed on UNC antigravity-cli", () => {
    const root = tempDir("agy-gdir-win-");
    const { homeDir, geminiDir, configDir } = seedHome(root, JSON.stringify({ mcpServers: { rea: {}, ok: {} } }));
    mkdirSync(join(configDir, "skills"), { recursive: true });
    writeFileSync(join(configDir, "config.json"), '{"ok":true}\n', "utf8");
    writeFileSync(join(configDir, "big.bin"), Buffer.alloc(MAX_VENDOR_SYNC_CONFIG_BYTES + 16, 0x41));
    writeFileSync(join(geminiDir, ".migrated"), "1\n", "utf8");

    const hardTarget = join(root, "hard-target.txt");
    writeFileSync(hardTarget, "linked", "utf8");
    linkSync(hardTarget, join(configDir, "hardlinked.json"));

    if (process.platform !== "win32") {
      const extFile = join(root, "ext.json");
      writeFileSync(extFile, '{"ext":1}', "utf8");
      symlinkSync(extFile, join(configDir, "symlinked.json"));
      writeFileSync(join(configDir, "NUL"), "device-name", "utf8");
    }

    const launchDir = join(root, "data", "state", "launch", "24");
    const linkTypes: Array<{ dest: string; type: string }> = [];
    const res = prepareAgyGeminiDir({
      homeDir,
      launchDir,
      files: makeFiles(launchDir, { capabilities: emptyCaps({ denyMcp: ["rea"] }) }),
      platform: "win32",
      symlinkImpl: (target, dest, type) => {
        linkTypes.push({ dest, type });
        symlinkSync(target, dest, type);
      },
    });

    expect(linkTypes.some((l) => l.dest.endsWith("antigravity-cli") && l.type === "junction")).toBe(true);
    expect(linkTypes.some((l) => l.dest.endsWith("skills") && l.type === "junction")).toBe(true);

    const cfgCopy = join(res!.geminiDir, "config", "config.json");
    expect(lstatSync(cfgCopy).isSymbolicLink()).toBe(false);
    expect(readFileSync(cfgCopy, "utf8")).toBe('{"ok":true}\n');
    expect(lstatSync(join(res!.geminiDir, "config", "hardlinked.json"), { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(join(res!.geminiDir, "config", "big.bin"), { throwIfNoEntry: false })).toBeUndefined();
    if (process.platform !== "win32") {
      expect(lstatSync(join(res!.geminiDir, "config", "symlinked.json"), { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(join(res!.geminiDir, "config", "NUL"), { throwIfNoEntry: false })).toBeUndefined();
    }

    // Fail-closed when antigravity-cli junction fails (never copy antigravity-cli).
    const uncLaunch = join(root, "data", "state", "launch", "24-unc");
    expect(() =>
      prepareAgyGeminiDir({
        homeDir,
        launchDir: uncLaunch,
        files: makeFiles(uncLaunch, { capabilities: emptyCaps({ denyMcp: ["rea"] }) }),
        platform: "win32",
        symlinkImpl: (target, dest, type) => {
          if (dest.endsWith("antigravity-cli")) {
            const err = new Error("EXDEV: UNC junction unsupported") as NodeJS.ErrnoException;
            err.code = "EXDEV";
            throw err;
          }
          symlinkSync(target, dest, type);
        },
      }),
    ).toThrow(/antigravity-cli/i);
    expect(lstatSync(join(uncLaunch, AGY_GEMINI_WORKSPACE_DIR, "antigravity-cli"), { throwIfNoEntry: false })).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "rejects pre-planted symlink at <launchDir>/agy-gemini or <launchDir>/agy-gemini/config",
    () => {
      const root = tempDir("agy-gdir-planted-");
      const { homeDir } = seedHome(root, JSON.stringify({ mcpServers: { rea: {} } }));
      const outside = join(root, "outside");
      mkdirSync(outside, { recursive: true });

      const launch1 = join(root, "data", "state", "launch", "25");
      mkdirSync(launch1, { recursive: true });
      symlinkSync(outside, join(launch1, AGY_GEMINI_WORKSPACE_DIR));
      expect(() =>
        prepareAgyGeminiDir({
          homeDir,
          launchDir: launch1,
          files: makeFiles(launch1, { capabilities: emptyCaps({ denyMcp: ["rea"] }) }),
        }),
      ).toThrow();
      expect(existsSync(join(outside, "config"))).toBe(false);

      const launch2 = join(root, "data", "state", "launch", "26");
      mkdirSync(join(launch2, AGY_GEMINI_WORKSPACE_DIR), { recursive: true });
      symlinkSync(outside, join(launch2, AGY_GEMINI_WORKSPACE_DIR, "config"));
      expect(() =>
        prepareAgyGeminiDir({
          homeDir,
          launchDir: launch2,
          files: makeFiles(launch2, { capabilities: emptyCaps({ denyMcp: ["rea"] }) }),
        }),
      ).toThrow();
      expect(existsSync(join(outside, "mcp_config.json"))).toBe(false);
    },
  );

  it("caps directory entries at AGY_GEMINI_DIR_MAX_ENTRIES with warning while still linking antigravity-cli", () => {
    const root = tempDir("agy-gdir-cap-");
    const { homeDir, geminiDir } = seedHome(root, JSON.stringify({ mcpServers: { rea: {} } }));
    for (let i = 0; i < AGY_GEMINI_DIR_MAX_ENTRIES + 5; i++) {
      writeFileSync(join(geminiDir, `aaa-${String(i).padStart(4, "0")}.txt`), "x", "utf8");
    }
    const launchDir = join(root, "data", "state", "launch", "27");
    const res = prepareAgyGeminiDir({
      homeDir,
      launchDir,
      files: makeFiles(launchDir, { capabilities: emptyCaps({ denyMcp: ["rea"] }) }),
    });
    expect(res!.warning).toBeTruthy();
    expect(lstatSync(join(res!.geminiDir, "antigravity-cli")).isSymbolicLink()).toBe(true);
  });

  it("removeAgyGeminiDir safely removes links (including with trailing slash) and existingAgyGeminiDir validates direct dirs", () => {
    const root = tempDir("agy-gdir-remove-");
    const { homeDir, cliDir, configDir } = seedHome(root, JSON.stringify({ mcpServers: { rea: {}, ok: {} } }));
    writeFileSync(join(cliDir, "conv.db"), "db", "utf8");
    writeFileSync(join(configDir, "config.json"), '{"k":1}', "utf8");
    const launchDir = join(root, "data", "state", "launch", "28");
    const files = makeFiles(launchDir, { capabilities: emptyCaps({ denyMcp: ["rea"] }) });

    expect(existingAgyGeminiDir(files.promptFile)).toBeNull();
    const res = prepareAgyGeminiDir({ homeDir, launchDir, files });
    expect(existingAgyGeminiDir(files.promptFile)).toBe(res!.geminiDir);

    removeAgyGeminiDir(`${res!.geminiDir}/`);
    expect(existsSync(res!.geminiDir)).toBe(false);
    expect(existingAgyGeminiDir(files.promptFile)).toBeNull();
    expect(readFileSync(join(cliDir, "conv.db"), "utf8")).toBe("db");
    expect(readFileSync(join(configDir, "config.json"), "utf8")).toBe('{"k":1}');
  });
});
