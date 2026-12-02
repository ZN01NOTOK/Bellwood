import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import type { AgentVendor } from "../../shared/index.ts";
import { isAlive } from "../driver/process.ts";
import { createProcessLedger, installProcessLedger, readLedgerFile } from "../process-ledger.ts";
import { createObservedQuotaStore } from "../quota/observed-quota.ts";
import { openTestDb } from "../store/test-helpers.ts";
import {
  createCredentialRevisionReader,
  createVendorCredentialsCoordinator,
  parseLinuxSearchItemsOutput,
  parseMacosKeychainAttributes,
  type CommandResult,
  type ExecCommandFn,
} from "./credential-revision.ts";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "bellwood-cred-rev-"));
  tempDirs.push(dir);
  return dir;
}

function writeAndBumpMtime(filePath: string, content: string, mtimeSec: number): void {
  writeFileSync(filePath, content, "utf8");
  utimesSync(filePath, mtimeSec, mtimeSec);
}

function makeFakeRuntime(opts: {
  home: string;
  platform: string;
  env?: Record<string, string | undefined>;
  secretFp?: Partial<Record<AgentVendor, string>>;
  installed?: readonly AgentVendor[];
}) {
  const fps = new Map<AgentVendor, string>(Object.entries(opts.secretFp ?? {}) as Array<[AgentVendor, string]>);
  const installedSet = new Set<AgentVendor>(opts.installed ?? ["agy", "claude", "codex", "cursor", "deepseek", "kimi", "opencode", "pi"]);
  return {
    platform: opts.platform,
    userHome: opts.home,
    secrets: {
      keys: () => [],
      has: () => false,
      getEnv: () => ({}),
      set: () => {},
      remove: () => {},
      fingerprint: (vendor: AgentVendor) => fps.get(vendor) ?? "empty",
    },
    resolveVendorEnv: () => ({ ...(opts.env ?? {}) }),
    installed: (vendor: AgentVendor) => installedSet.has(vendor),
    setSecretFp: (vendor: AgentVendor, fp: string) => fps.set(vendor, fp),
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("parseMacosKeychainAttributes and parseLinuxSearchItemsOutput", () => {
  it("extracts only non-secret keychain attributes (acct/cdat/mdat/svce) and parses timestamps", () => {
    const stdout = [
      'keychain: "/Users/u/Library/Keychains/login.keychain-db"',
      "attributes:",
      '    "acct"<blob>="alice@example.com"',
      '    "cdat"<timedate>=0x32303236303130313030303030305A00  "20260101000000Z\\000"',
      '    "mdat"<timedate>=0x32303236303530313132333435365A00  "20260501123456Z\\000"',
      '    "svce"<blob>="Claude Code-credentials"',
    ].join("\n");
    const parsed = parseMacosKeychainAttributes(stdout);
    expect(parsed.acct).toBe('"alice@example.com"');
    expect(parsed.cdat).toContain("20260101000000Z");
    expect(parsed.mdat).toContain("20260501123456Z");
    expect(parsed.mdatMs).toBe(Date.UTC(2026, 4, 1, 12, 34, 56));
  });

  it("parses unlocked and locked item object paths from gdbus SearchItems output", () => {
    const out = "([objectpath '/org/freedesktop/secrets/collection/login/42', '/org/freedesktop/secrets/collection/login/7'], @ao [])";
    expect(parseLinuxSearchItemsOutput(out)).toEqual({
      unlocked: [
        "/org/freedesktop/secrets/collection/login/42",
        "/org/freedesktop/secrets/collection/login/7",
      ],
      lockedCount: 0,
    });
  });
});

describe("createCredentialRevisionReader: Windows fusa-run cred-rev", () => {
  it("queries exact Windows Credential Manager metadata for agy without secrets and updates on lastWritten change", async () => {
    const home = makeTempHome();
    const runtime = makeFakeRuntime({ home, platform: "win32" });
    let lastWritten = "133800000000000001";
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const execCommand: ExecCommandFn = vi.fn(async (file, args): Promise<CommandResult> => {
      calls.push({ file, args });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          entries: [{ target: "gemini:antigravity", userName: "u1", lastWritten }],
        }),
      };
    });

    const reader = createCredentialRevisionReader({
      runtime,
      cacheTtlMs: 0,
      findWinHelper: () => "C:\\bin\\fusa-run.exe",
      execCommand,
    });

    const rev1 = await reader.read("agy");
    expect(calls).toEqual([
      { file: "C:\\bin\\fusa-run.exe", args: ["cred-rev", "--exact", "gemini:antigravity"] },
    ]);

    const rev1Again = await reader.read("agy");
    expect(rev1Again).toBe(rev1);

    lastWritten = "133800000000000002";
    const rev2 = await reader.read("agy");
    expect(rev2).not.toBe(rev1);
  });

  it("uses suffix mode for codex keyring only when auth.json is absent, and skips helper in default file mode", async () => {
    const home = makeTempHome();
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
    const runtime = makeFakeRuntime({ home, platform: "win32" });
    const execCommand = vi.fn<ExecCommandFn>(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        entries: [{ target: "cli|abc.Codex Auth", userName: "cli|abc", lastWritten: "133900000000000001" }],
      }),
    }));

    const reader = createCredentialRevisionReader({
      runtime,
      cacheTtlMs: 0,
      findWinHelper: () => "C:\\bin\\fusa-run.exe",
      execCommand,
    });

    const revKeyring = await reader.read("codex");
    expect(revKeyring).not.toBeNull();
    expect(execCommand).toHaveBeenCalledWith(
      "C:\\bin\\fusa-run.exe",
      ["cred-rev", "--suffix", ".Codex Auth"],
      expect.objectContaining({ windowsHide: true }),
    );

    execCommand.mockClear();
    writeFileSync(join(home, ".codex", "auth.json"), '{"tokens":{}}');
    const revFile = await reader.read("codex");
    expect(revFile).not.toBe(revKeyring);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("fails open when fusa-run helper is missing or returns an error", async () => {
    const home = makeTempHome();
    const runtime = makeFakeRuntime({ home, platform: "win32" });
    const missingHelper = createCredentialRevisionReader({
      runtime,
      cacheTtlMs: 0,
      findWinHelper: () => null,
    });
    expect(await missingHelper.read("agy")).not.toBeNull();

    const failingHelper = createCredentialRevisionReader({
      runtime,
      cacheTtlMs: 0,
      findWinHelper: () => "C:\\bin\\fusa-run.exe",
      execCommand: async () => ({ exitCode: 1, stdout: "" }),
    });
    expect(await failingHelper.read("agy")).not.toBeNull();
  });
});

describe("createCredentialRevisionReader: macOS two-level keychain gate", () => {
  it("runs zero security calls when login.keychain-db is unchanged, never passes -w/-g, and enforces 1s unsettled guard", async () => {
    const home = makeTempHome();
    const kcDir = join(home, "Library", "Keychains");
    mkdirSync(kcDir, { recursive: true });
    const kcPath = join(kcDir, "login.keychain-db");
    writeAndBumpMtime(kcPath, "v1", 1_700_000_000);

    let clockMs = Date.UTC(2026, 4, 1, 12, 0, 0, 200);
    let mdatStr = "20260501120000Z";
    const calls: Array<readonly string[]> = [];
    const execCommand = vi.fn<ExecCommandFn>(async (_file, args) => {
      calls.push(args);
      expect(args).not.toContain("-w");
      expect(args).not.toContain("-g");
      return {
        exitCode: 0,
        stdout: `    "acct"<blob>="user-a"\n    "mdat"<timedate>=0x00  "${mdatStr}\\000"\n`,
      };
    });

    const runtime = makeFakeRuntime({ home, platform: "darwin" });
    const reader = createCredentialRevisionReader({
      runtime,
      now: () => clockMs,
      cacheTtlMs: 2_000,
      execCommand,
    });

    // First read sees mdat within 1s of now -> unsettled -> must recheck on next read.
    const rev1 = await reader.read("agy");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(["find-generic-password", "-s", "gemini", "-a", "antigravity"]);

    // Still within 1s -> unsettled, so rechecks even though login.keychain-db stat is unchanged.
    const revUnsettled = await reader.read("agy");
    expect(revUnsettled).toBe(rev1);
    expect(calls).toHaveLength(2);

    // Advance past 1s settle window -> settles on this check, then subsequent forced reads make 0 security calls.
    clockMs += 1_500;
    await reader.read("agy");
    expect(calls).toHaveLength(3);

    await reader.read("agy", { force: true });
    await reader.read("agy", { force: true });
    expect(calls).toHaveLength(3);

    // Touch login.keychain-db and update mdat -> triggers level-2 check and changes revision.
    mdatStr = "20260501120500Z";
    clockMs = Date.UTC(2026, 4, 1, 12, 5, 10);
    writeAndBumpMtime(kcPath, "v2-updated", 1_700_000_100);
    const rev2 = await reader.read("agy", { force: true });
    expect(calls).toHaveLength(4);
    expect(rev2).not.toBe(rev1);
  });

  it("fails open on locked keychain (exit 36) without losing prior anchor and hashes CLAUDE_CONFIG_DIR into service name", async () => {
    const home = makeTempHome();
    const kcDir = join(home, "Library", "Keychains");
    mkdirSync(kcDir, { recursive: true });
    const kcPath = join(kcDir, "login.keychain-db");
    writeAndBumpMtime(kcPath, "v1", 1_700_000_000);

    const customDir = join(home, "custom-claude");
    mkdirSync(customDir, { recursive: true });
    const expectedSuffix = createHash("sha256").update(customDir).digest("hex").slice(0, 8);
    let locked = false;
    const calls: Array<readonly string[]> = [];
    const execCommand = vi.fn<ExecCommandFn>(async (_file, args) => {
      calls.push(args);
      if (locked) return { exitCode: 36, stdout: "" };
      return { exitCode: 0, stdout: '    "acct"<blob>="acct1"\n    "mdat"<timedate>=0x00  "20260101000000Z\\000"\n' };
    });

    const runtime = makeFakeRuntime({
      home,
      platform: "darwin",
      env: { CLAUDE_CONFIG_DIR: customDir },
    });
    const reader = createCredentialRevisionReader({
      runtime,
      now: () => Date.UTC(2026, 5, 1),
      cacheTtlMs: 0,
      execCommand,
    });

    const rev1 = await reader.read("claude");
    expect(calls[0]).toEqual(["find-generic-password", "-s", `Claude Code-credentials-${expectedSuffix}`]);

    locked = true;
    writeAndBumpMtime(kcPath, "v2-locked", 1_700_000_050);
    const revLocked = await reader.read("claude");
    expect(revLocked).toBe(rev1);
  });
});

describe("createCredentialRevisionReader: Linux file-first and D-Bus Modified", () => {
  it("skips gdbus when file credential exists, fails open when collection Locked=true, and reads only Modified when unlocked", async () => {
    const home = makeTempHome();
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    const tokenFile = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    writeFileSync(tokenFile, "opaque");

    const execCommand = vi.fn<ExecCommandFn>(async () => ({ exitCode: 0, stdout: "" }));
    const runtime = makeFakeRuntime({
      home,
      platform: "linux",
      env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
    });
    const reader = createCredentialRevisionReader({ runtime, cacheTtlMs: 0, execCommand });

    await reader.read("agy");
    expect(execCommand).not.toHaveBeenCalled();

    // Remove file credential -> falls back to D-Bus; Locked=true fails open without calling SearchItems or GetSecret.
    rmSync(tokenFile);
    let locked = true;
    let modified = "uint64 1700000001";
    const dbusCalls: Array<readonly string[]> = [];
    const dbusExec = vi.fn<ExecCommandFn>(async (_file, args) => {
      dbusCalls.push(args);
      expect(args.join(" ")).not.toContain("GetSecret");
      if (args.includes("Locked")) return { exitCode: 0, stdout: locked ? "(<true>,)\n" : "(<false>,)\n" };
      if (args.includes("org.freedesktop.Secret.Service.SearchItems")) {
        return { exitCode: 0, stdout: "([objectpath '/org/freedesktop/secrets/collection/login/9'], @ao [])\n" };
      }
      if (args.includes("Modified")) return { exitCode: 0, stdout: `(<${modified}>,)\n` };
      return { exitCode: 1, stdout: "" };
    });

    const dbusReader = createCredentialRevisionReader({ runtime, cacheTtlMs: 0, execCommand: dbusExec });
    await dbusReader.read("agy");
    expect(dbusCalls).toHaveLength(1);
    expect(dbusCalls[0]).toContain("Locked");

    locked = false;
    const revA = await dbusReader.read("agy");
    modified = "uint64 1700000099";
    const revB = await dbusReader.read("agy");
    expect(revB).not.toBe(revA);

    // Without DBUS_SESSION_BUS_ADDRESS (SSH/container), zero gdbus calls happen.
    const headlessRuntime = makeFakeRuntime({ home, platform: "linux", env: {} });
    const headlessExec = vi.fn<ExecCommandFn>(async () => ({ exitCode: 0, stdout: "" }));
    const headlessReader = createCredentialRevisionReader({ runtime: headlessRuntime, cacheTtlMs: 0, execCommand: headlessExec });
    expect(await headlessReader.read("agy")).not.toBeNull();
    expect(headlessExec).not.toHaveBeenCalled();
  });
});

describe("createCredentialRevisionReader: vendor-specific anchor precision", () => {
  it("claude: ignores non-oauthAccount edits to .claude.json and detects oauthAccount changes", async () => {
    const home = makeTempHome();
    const claudeJson = join(home, ".claude.json");
    writeAndBumpMtime(
      claudeJson,
      JSON.stringify({ numStartups: 1, oauthAccount: { accountUuid: "acc-1", emailAddress: "a@example.com" } }),
      1_700_000_000,
    );
    const runtime = makeFakeRuntime({ home, platform: "linux" });
    const reader = createCredentialRevisionReader({ runtime, cacheTtlMs: 0 });

    const rev1 = await reader.read("claude");
    writeAndBumpMtime(
      claudeJson,
      JSON.stringify({ numStartups: 2, tipsHistory: { foo: 99 }, oauthAccount: { accountUuid: "acc-1", emailAddress: "a@example.com" } }),
      1_700_000_010,
    );
    expect(await reader.read("claude")).toBe(rev1);

    writeAndBumpMtime(
      claudeJson,
      JSON.stringify({ numStartups: 2, oauthAccount: { accountUuid: "acc-2", emailAddress: "b@example.com" } }),
      1_700_000_020,
    );
    expect(await reader.read("claude")).not.toBe(rev1);
  });

  it("opencode: ignores chat table writes in opencode.db and detects account/credential table metadata changes without reading secret columns", async () => {
    const home = makeTempHome();
    const dbDir = join(home, ".local", "share", "opencode");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, "opencode.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE messages (id INTEGER PRIMARY KEY, body TEXT);
      CREATE TABLE account (id TEXT PRIMARY KEY, email TEXT, access_token TEXT, updated_at INTEGER);
      INSERT INTO messages (body) VALUES ('hello');
      INSERT INTO account (id, email, access_token, updated_at) VALUES ('a1', 'a@x.com', 'SECRET_DO_NOT_READ', 100);
    `);
    db.close();
    utimesSync(dbPath, 1_700_000_000, 1_700_000_000);

    const runtime = makeFakeRuntime({ home, platform: "linux" });
    const reader = createCredentialRevisionReader({ runtime, cacheTtlMs: 0 });
    const rev1 = await reader.read("opencode");

    // Writing to messages table changes DB mtime/size, but account metadata is unchanged.
    const db2 = new DatabaseSync(dbPath);
    db2.exec("INSERT INTO messages (body) VALUES ('turn 2 normal chat');");
    db2.close();
    utimesSync(dbPath, 1_700_000_010, 1_700_000_010);
    expect(await reader.read("opencode")).toBe(rev1);

    // Updating account row changes revision.
    const db3 = new DatabaseSync(dbPath);
    db3.exec("UPDATE account SET email = 'b@x.com', updated_at = 200 WHERE id = 'a1';");
    db3.close();
    utimesSync(dbPath, 1_700_000_020, 1_700_000_020);
    expect(await reader.read("opencode")).not.toBe(rev1);
  });

  it("kimi: detects in-place overwrites inside .kimi-code/credentials/*.json while ignoring credentials/mcp", async () => {
    const home = makeTempHome();
    const credsDir = join(home, ".kimi-code", "credentials");
    const mcpDir = join(credsDir, "mcp");
    mkdirSync(mcpDir, { recursive: true });
    const credFile = join(credsDir, "default.json");
    const mcpFile = join(mcpDir, "server.json");
    writeAndBumpMtime(credFile, '{"k":1}', 1_700_000_000);
    writeAndBumpMtime(mcpFile, '{"m":1}', 1_700_000_000);

    const runtime = makeFakeRuntime({ home, platform: "linux" });
    const reader = createCredentialRevisionReader({ runtime, cacheTtlMs: 0 });
    const rev1 = await reader.read("kimi");

    writeAndBumpMtime(mcpFile, '{"m":2,"extra":"ignored"}', 1_700_000_010);
    expect(await reader.read("kimi")).toBe(rev1);

    writeAndBumpMtime(credFile, '{"k":2,"updated":true}', 1_700_000_020);
    expect(await reader.read("kimi")).not.toBe(rev1);
  });

  it("pi, cursor, deepseek, and managed secrets fingerprint all trigger revision changes", async () => {
    const home = makeTempHome();
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    mkdirSync(join(home, ".cursor"), { recursive: true });
    mkdirSync(join(home, ".dsh"), { recursive: true });
    const piAuth = join(home, ".pi", "agent", "auth.json");
    const cursorDpapi = join(home, ".cursor", "auth.dpapi");
    const dsCred = join(home, ".dsh", ".credentials.yaml");
    writeAndBumpMtime(piAuth, '{"a":1}', 1_700_000_000);
    writeAndBumpMtime(cursorDpapi, "blob1", 1_700_000_000);
    writeAndBumpMtime(dsCred, "key: 1\n", 1_700_000_000);

    const runtime = makeFakeRuntime({ home, platform: "win32" });
    const reader = createCredentialRevisionReader({ runtime, cacheTtlMs: 0, findWinHelper: () => null });

    const pi1 = await reader.read("pi");
    writeAndBumpMtime(piAuth, '{"a":2,"x":true}', 1_700_000_010);
    expect(await reader.read("pi")).not.toBe(pi1);

    const cur1 = await reader.read("cursor");
    writeAndBumpMtime(cursorDpapi, "blob2-longer", 1_700_000_010);
    expect(await reader.read("cursor")).not.toBe(cur1);

    const ds1 = await reader.read("deepseek");
    writeAndBumpMtime(dsCred, "key: 222\n", 1_700_000_010);
    expect(await reader.read("deepseek")).not.toBe(ds1);

    const ds2 = await reader.read("deepseek");
    runtime.setSecretFp("deepseek", "managed-v2");
    expect(await reader.read("deepseek")).not.toBe(ds2);
  });

  it("coalesces concurrent reads, caches within TTL, and coordinates vendor credential changes without re-entrant loops", async () => {
    const home = makeTempHome();
    const runtime = makeFakeRuntime({ home, platform: "win32", installed: ["agy"] });
    let lastWritten = "100";
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const execCommand = vi.fn<ExecCommandFn>(async () => {
      await gate;
      return { exitCode: 0, stdout: JSON.stringify({ entries: [{ target: "gemini:antigravity", userName: "u", lastWritten }] }) };
    });
    let clock = 1_000;
    const revisions = createCredentialRevisionReader({
      runtime,
      now: () => clock,
      cacheTtlMs: 1_500,
      findWinHelper: () => "C:\\bin\\fusa-run.exe",
      execCommand,
    });

    const p1 = revisions.read("agy");
    const p2 = revisions.read("agy");
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
    expect(execCommand).toHaveBeenCalledTimes(1);

    // Within TTL -> cached.
    expect(await revisions.read("agy")).toBe(r1);
    expect(execCommand).toHaveBeenCalledTimes(1);

    // Coordinator tests + re-entrancy guard when refreshQuota invokes syncExternalChanges.
    const invalidateDriverAuth = vi.fn();
    const clearVendorRateLimits = vi.fn();
    const clearObservedQuota = vi.fn();
    const refreshModels = vi.fn();
    let coordinator!: ReturnType<typeof createVendorCredentialsCoordinator>;
    const refreshQuota = vi.fn((vendor: AgentVendor) => {
      void coordinator.syncExternalChanges(vendor);
    });
    coordinator = createVendorCredentialsCoordinator({
      revisions,
      installed: runtime.installed,
      invalidateDriverAuth,
      clearVendorRateLimits,
      clearObservedQuota,
      refreshQuota,
      refreshModels,
    });

    // External sync detects revision advance after baseline was already seeded by r1.
    lastWritten = "200";
    clock += 5_000;
    const changed = await coordinator.syncExternalChanges();
    expect(changed).toEqual(["agy"]);
    expect(invalidateDriverAuth).toHaveBeenCalledExactlyOnceWith("agy");
    expect(clearVendorRateLimits).toHaveBeenCalledExactlyOnceWith("agy");
    expect(clearObservedQuota).toHaveBeenCalledExactlyOnceWith("agy");
    expect(refreshModels).toHaveBeenCalledExactlyOnceWith("agy");

    // Second sync with no further change returns empty array.
    expect(await coordinator.syncExternalChanges()).toEqual([]);

    // Direct notification with refreshQuota does not re-enter even if refreshQuota triggers syncExternalChanges.
    invalidateDriverAuth.mockClear();
    lastWritten = "300";
    coordinator.onVendorCredentialsChanged("agy", { refreshQuota: true, refreshModels: false });
    expect(invalidateDriverAuth).toHaveBeenCalledExactlyOnceWith("agy");
    expect(refreshQuota).toHaveBeenCalledExactlyOnceWith("agy");
  });
});

describe("createCredentialRevisionReader: child tracking and close() draining", () => {
  it("tracks real probe child processes in ProcessLedger while running and kills/drains all of them on close()", async () => {
    const home = makeTempHome();
    const ledgerFile = join(home, "child-processes.json");
    const ledger = createProcessLedger({ file: ledgerFile, startTimeOf: async (pid) => `T-${pid}` });
    const uninstall = installProcessLedger(ledger);
    const pidFile1 = join(home, "probe-1.pid");
    const pidFile2 = join(home, "probe-2.pid");
    const hangScript = writeExecutableNodeScript(
      join(home, "hang-cred-rev"),
      `
const fs = require("node:fs");
process.on("SIGTERM", () => {});
process.on("SIGINT", () => {});
const target = fs.existsSync(${JSON.stringify(pidFile1)}) ? ${JSON.stringify(pidFile2)} : ${JSON.stringify(pidFile1)};
fs.writeFileSync(target, String(process.pid));
setInterval(() => {}, 1000);
`,
    );

    const runtime = makeFakeRuntime({ home, platform: "win32", installed: ["agy"] });
    const reader = createCredentialRevisionReader({
      runtime,
      cacheTtlMs: 0,
      commandTimeoutMs: 15_000,
      findWinHelper: () => hangScript,
    });

    try {
      // Launch both an initial read and a forced checkChanged so a superseded probe is also active.
      const pending1 = reader.read("agy");
      await expect.poll(() => existsSync(pidFile1), { timeout: 10_000 }).toBe(true);
      const pending2 = reader.checkChanged("agy");
      await expect.poll(() => existsSync(pidFile2), { timeout: 10_000 }).toBe(true);

      const pid1 = Number(readFileSync(pidFile1, "utf8").trim());
      const pid2 = Number(readFileSync(pidFile2, "utf8").trim());
      expect(pid1).toBeGreaterThan(1);
      expect(pid2).toBeGreaterThan(1);
      expect(pid2).not.toBe(pid1);

      await ledger.settled();
      expect(ledger.size).toBe(2);
      const tracked = readLedgerFile(ledgerFile);
      expect(tracked).toHaveLength(2);
      if (process.platform !== "win32") {
        expect(tracked.map((e) => e.pid).sort((a, b) => a - b)).toEqual([pid1, pid2].sort((a, b) => a - b));
      }
      expect(tracked.every((e) => e.purpose === "probe:cred-rev:win32")).toBe(true);

      await reader.close();
      await Promise.all([pending1, pending2]);

      expect(isAlive(pid1)).toBe(false);
      expect(isAlive(pid2)).toBe(false);
      for (const entry of tracked) expect(isAlive(entry.pid)).toBe(false);
      expect(ledger.size).toBe(0);
      expect(readLedgerFile(ledgerFile)).toEqual([]);

      // Subsequent reads after close() return null without spawning new probes.
      expect(await reader.read("agy")).toBeNull();
      expect(await reader.checkChanged("agy")).toBe(false);
    } finally {
      await ledger.shutdown().catch(() => {});
      uninstall();
    }
  }, 30_000);

  it("propagates AbortSignal and purpose to darwin and linux probes and aborts sequential gdbus calls on close()", async () => {
    const home = makeTempHome();
    const kcDir = join(home, "Library", "Keychains");
    mkdirSync(kcDir, { recursive: true });
    writeAndBumpMtime(join(kcDir, "login.keychain-db"), "v1", 1_700_000_000);

    // macOS: receives AbortSignal and purpose, and aborting mid-probe skips caching.
    let releaseMac!: () => void;
    let macSignal: AbortSignal | undefined;
    let macPurpose: string | undefined;
    const macExec = vi.fn<ExecCommandFn>(async (_file, _args, opts) => {
      macSignal = opts.signal;
      macPurpose = opts.purpose;
      await new Promise<void>((r) => {
        releaseMac = r;
        opts.signal?.addEventListener("abort", () => r(), { once: true });
      });
      return { exitCode: null, stdout: "" };
    });
    const macReader = createCredentialRevisionReader({
      runtime: makeFakeRuntime({ home, platform: "darwin", installed: ["agy"] }),
      cacheTtlMs: 0,
      execCommand: macExec,
    });
    const macRead = macReader.read("agy");
    await expect.poll(() => macExec.mock.calls.length, { timeout: 5_000 }).toBe(1);
    expect(macPurpose).toBe("probe:cred-rev:darwin");
    expect(macSignal?.aborted).toBe(false);
    await macReader.close();
    releaseMac?.();
    expect(macSignal?.aborted).toBe(true);
    expect(await macRead).toBeNull();

    // Linux: aborting during the first gdbus call prevents SearchItems and Modified calls from ever running.
    const linuxCalls: Array<readonly string[]> = [];
    let linuxPurpose: string | undefined;
    const linuxExec = vi.fn<ExecCommandFn>(async (_file, args, opts) => {
      linuxCalls.push(args);
      linuxPurpose = opts.purpose;
      if (args.includes("Locked")) {
        await new Promise<void>((r) => {
          opts.signal?.addEventListener("abort", () => r(), { once: true });
        });
        return { exitCode: 0, stdout: "(<false>,)\n" };
      }
      return { exitCode: 0, stdout: "" };
    });
    const linuxReader = createCredentialRevisionReader({
      runtime: makeFakeRuntime({
        home,
        platform: "linux",
        installed: ["agy"],
        env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
      }),
      cacheTtlMs: 0,
      execCommand: linuxExec,
    });
    const linuxRead = linuxReader.read("agy");
    await expect.poll(() => linuxCalls.length, { timeout: 5_000 }).toBe(1);
    expect(linuxPurpose).toBe("probe:cred-rev:linux");
    await linuxReader.close();
    expect(await linuxRead).toBeNull();
    expect(linuxCalls).toHaveLength(1);
  });

  it("stops touching SQLite/ledger/observedQuota callbacks once coordinator.close() runs or caller signal aborts", async () => {
    const home = makeTempHome();
    const db = openTestDb();
    const observedQuota = createObservedQuotaStore({ db });
    const runtime = makeFakeRuntime({ home, platform: "win32", installed: ["agy"] });

    let lastWritten = "100";
    const pendingResolvers: Array<() => void> = [];
    let callCount = 0;
    const execCommand = vi.fn<ExecCommandFn>(async (_file, _args, opts) => {
      callCount += 1;
      if (callCount >= 2) {
        await new Promise<void>((resolve) => {
          pendingResolvers.push(resolve);
          opts.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ entries: [{ target: "gemini:antigravity", userName: "u", lastWritten }] }),
      };
    });

    const revisions = createCredentialRevisionReader({
      runtime,
      cacheTtlMs: 0,
      findWinHelper: () => "C:\\bin\\fusa-run.exe",
      execCommand,
    });
    const invalidateDriverAuth = vi.fn();
    const clearVendorRateLimits = vi.fn(() => {
      db.get("SELECT 1 AS ok");
    });
    const clearObservedQuota = vi.fn((v: AgentVendor) => observedQuota.clearVendor(v));
    const refreshQuota = vi.fn();
    const refreshModels = vi.fn();

    const coordinator = createVendorCredentialsCoordinator({
      revisions,
      installed: runtime.installed,
      invalidateDriverAuth,
      clearVendorRateLimits,
      clearObservedQuota,
      refreshQuota,
      refreshModels,
    });

    try {
      // Seed baseline revision so a subsequent change would otherwise fire callbacks.
      expect(await revisions.read("agy")).not.toBeNull();

      // Case 1: Caller AbortSignal aborts an in-flight syncExternalChanges before close().
      lastWritten = "200";
      const callerAbort = new AbortController();
      const abortedSync = coordinator.syncExternalChanges("agy", { signal: callerAbort.signal });
      await expect.poll(() => callCount, { timeout: 5_000 }).toBe(2);
      callerAbort.abort();
      expect(await abortedSync).toEqual([]);
      expect(invalidateDriverAuth).not.toHaveBeenCalled();
      expect(clearVendorRateLimits).not.toHaveBeenCalled();
      expect(clearObservedQuota).not.toHaveBeenCalled();

      // Case 2: coordinator.close() aborts in-flight syncExternalChanges and drains BEFORE db.close(); zero SQLite touches after.
      lastWritten = "300";
      const inflightSync = coordinator.syncExternalChanges("agy");
      await expect.poll(() => callCount, { timeout: 5_000 }).toBe(3);

      await coordinator.close();
      db.close();
      for (const resolve of pendingResolvers.splice(0)) resolve();
      expect(await inflightSync).toEqual([]);

      // Direct synchronous notifications after close() also never touch SQLite.
      coordinator.onVendorCredentialsChanged("agy", { refreshQuota: true, refreshModels: true });
      expect(invalidateDriverAuth).not.toHaveBeenCalled();
      expect(clearVendorRateLimits).not.toHaveBeenCalled();
      expect(clearObservedQuota).not.toHaveBeenCalled();
      expect(refreshQuota).not.toHaveBeenCalled();
      expect(refreshModels).not.toHaveBeenCalled();
    } finally {
      try {
        db.close();
      } catch {
      }
    }
  });
});
