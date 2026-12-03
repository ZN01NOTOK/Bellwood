import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EMPTY_TOKEN_USAGE,
  ENV_HUB_SESSION_GRANT,
  ENV_HUB_SOCK,
  ENV_HUB_TOKEN,
  ENV_SESSION_OWNER_TAG,
  MEMORY_ENV_MAX_VARS,
  PM_ARCHIVE_RETENTION_MS,
  type AgentSessionRow,
  type LaunchContext,
} from "../../shared/index.ts";
import { pmEnvFilePath, roleEnvFilePath } from "../../shared/paths.ts";
import { dataDirDenyList } from "../driver/data-dir-deny.ts";
import { makeHarness } from "../driver/test-helpers.ts";
import { bwrapArgs, seatbeltProfile } from "../driver/write-scope.ts";
import { createLaunchPreparer } from "../launch.ts";
import { createLedger } from "../ledger/ledger.ts";
import { isPathInsideOrEqual } from "../platform/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { workerContext } from "../test-helpers.ts";
import {
  checkMemoryEnvEntries,
  createMemoryEnvStore,
  formatMemoryEnvFile,
  parseMemoryEnvFile,
} from "./env-store.ts";

describe("per-owner private .env store, zero-bleed launch injection, redaction, and sandbox denial", () => {
  let root: string;
  let dataDir: string;
  let stateDir: string;
  let pmEnvDir: string;
  let roleEnvDir: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-mem-env-")));
    dataDir = join(root, "data");
    stateDir = join(dataDir, "state");
    pmEnvDir = join(stateDir, "pm-env");
    roleEnvDir = join(stateDir, "role-env");
    mkdirSync(stateDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("persists 0600 files under pm-env and role-env, round-trips quoted values, removes empty files, and rejects symlinks/reserved keys", () => {
    const store = createMemoryEnvStore({ pmEnvDir, roleEnvDir });
    const pmOwner = { kind: "pm" as const, pmId: 3 };
    const roleOwner = { kind: "role" as const, roleId: 7 };

    expect(store.readEntries(pmOwner)).toEqual([]);
    expect(store.readMap(pmOwner)).toEqual({});
    expect(store.listKeys(pmOwner)).toEqual([]);

    store.writeEntries(roleOwner, [
      { key: "GH_TOKEN", value: "ghp_role7_super_secret_token" },
      { key: "GIT_AUTHOR_NAME", value: "Review Bot #1" },
      { key: "MULTI_LINE", value: "line1\nline2 \"quoted\" \\slash" },
    ]);

    const roleFile = roleEnvFilePath(roleEnvDir, 7);
    expect(existsSync(roleFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(roleFile).mode & 0o777).toBe(0o600);
      expect(statSync(roleEnvDir).mode & 0o777).toBe(0o700);
    }

    expect(store.listKeys(roleOwner)).toEqual(["GH_TOKEN", "GIT_AUTHOR_NAME", "MULTI_LINE"]);
    expect(store.readMap(roleOwner)).toEqual({
      GH_TOKEN: "ghp_role7_super_secret_token",
      GIT_AUTHOR_NAME: "Review Bot #1",
      MULTI_LINE: "line1\nline2 \"quoted\" \\slash",
    });

    // Empty write removes the file so empty and absent are equivalent.
    store.writeEntries(roleOwner, []);
    expect(existsSync(roleFile)).toBe(false);
    expect(store.readMap(roleOwner)).toEqual({});

    // Parse supports hand-edited comments and export prefixes.
    expect(parseMemoryEnvFile("# comment\nexport FOO=bar\nBAR='hello # world'\n")).toEqual([
      { key: "FOO", value: "bar" },
      { key: "BAR", value: "hello # world" },
    ]);
    expect(parseMemoryEnvFile(formatMemoryEnvFile([{ key: "A", value: "x y" }]))).toEqual([{ key: "A", value: "x y" }]);

    // Validation rejects bad keys, duplicates, reserved Bellwood control vars, and count overflow.
    expect(checkMemoryEnvEntries([{ key: "1BAD", value: "x" }])).not.toBeNull();
    expect(checkMemoryEnvEntries([{ key: ENV_HUB_TOKEN, value: "x" }])).not.toBeNull();
    expect(checkMemoryEnvEntries([{ key: ENV_HUB_SESSION_GRANT, value: "x" }])).not.toBeNull();
    expect(checkMemoryEnvEntries([{ key: ENV_HUB_SESSION_GRANT.toLowerCase(), value: "x" }])).not.toBeNull();
    expect(checkMemoryEnvEntries([{ key: ENV_HUB_SOCK.toLowerCase(), value: "x" }])).not.toBeNull();
    expect(checkMemoryEnvEntries([{ key: ENV_SESSION_OWNER_TAG, value: "x" }])).not.toBeNull();
    expect(checkMemoryEnvEntries([{ key: "FOO", value: "1" }, { key: "foo", value: "2" }])).not.toBeNull();
    expect(
      checkMemoryEnvEntries(Array.from({ length: MEMORY_ENV_MAX_VARS + 1 }, (_, i) => ({ key: `K_${i}`, value: "v" }))),
    ).not.toBeNull();

    // Symlink target is rejected on both read and write.
    mkdirSync(pmEnvDir, { recursive: true, mode: 0o700 });
    const outside = join(root, "outside.env");
    writeFileSync(outside, "STOLEN=secret_outside_value\n");
    symlinkSync(outside, pmEnvFilePath(pmEnvDir, 3));
    expect(() => store.writeEntries(pmOwner, [{ key: "OK", value: "1" }])).toThrow();
    expect(store.readEntries(pmOwner)).toEqual([]);
  });

  it("redacts configured secret values longest-first and invalidates promptly when files change", () => {
    const store = createMemoryEnvStore({ pmEnvDir, roleEnvDir });
    store.writeEntries({ kind: "pm", pmId: 1 }, [
      { key: "SHORT_FLAG", value: "true" },
      { key: "BASE_TOK", value: "secret_token" },
    ]);
    store.writeEntries({ kind: "role", roleId: 2 }, [
      { key: "FULL_TOK", value: "secret_token_extended_999" },
    ]);

    const line = "debug=true failed auth with secret_token_extended_999 and secret_token";
    expect(store.redact(line)).toBe("debug=true failed auth with [REDACTED] and [REDACTED]");

    // Updating or deleting immediately invalidates cached secrets.
    store.deleteOwner({ kind: "role", roleId: 2 });
    expect(store.redact("leaked secret_token_extended_999")).toBe("leaked [REDACTED]_extended_999");

    // External hand-edit on disk is also picked up.
    writeFileSync(roleEnvFilePath(roleEnvDir, 9), "HAND_TOKEN=external_disk_secret_42\n", { mode: 0o600 });
    expect(store.redact("stderr: external_disk_secret_42")).toBe("stderr: [REDACTED]");
  });

  it("redacts configured private env values in BaseSessionDriver error events and logs", async () => {
    const store = createMemoryEnvStore({ pmEnvDir, roleEnvDir });
    const secret = "ghp_driver_leak_secret_987654";
    store.writeEntries({ kind: "role", roleId: 5 }, [{ key: "GH_TOKEN", value: secret }]);
    const logs: string[] = [];
    const harness = makeHarness({
      driver: {
        redact: store.redact,
        log: (line) => logs.push(line),
        prepareLaunch: async () => {
          throw new Error(`launch exploded with ${secret}`);
        },
      },
    });
    try {
      const s = harness.addSession({ id: 50, role: "worker", workerId: 50 });
      await expect(harness.driver.send(s.id, { messageIds: [1], source: "user", text: "go" })).rejects.toThrow(
        /\[REDACTED\]/,
      );
      await expect(harness.driver.send(s.id, { messageIds: [2], source: "user", text: "go" })).rejects.not.toThrow(
        secret,
      );
      expect(logs.every((l) => !l.includes(secret))).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it("injects per-owner .env with strict zero bleed across PM, role Worker, other role, role-less Worker, and side chat, and denies state/*-env/ in OS sandbox", async () => {
    const store = createMemoryEnvStore({ pmEnvDir, roleEnvDir });
    store.writeEntries({ kind: "pm", pmId: 1 }, [
      { key: "PM_ONLY_SECRET", value: "pm1_secret_value" },
      { key: "SHARED_NAME", value: "from_pm1" },
    ]);
    store.writeEntries({ kind: "role", roleId: 10 }, [
      { key: "GH_TOKEN", value: "ghp_role10_token_abc" },
      { key: "SHARED_NAME", value: "from_role10" },
    ]);
    store.writeEntries({ kind: "role", roleId: 11 }, [
      { key: "OTHER_ROLE_SECRET", value: "role11_secret_xyz" },
    ]);

    const launchDir = join(stateDir, "launch");
    const pmMemoryDir = join(stateDir, "pm-memory");
    const worktreesDir = join(dataDir, "worktrees");
    const repo = join(root, "repo");
    const homeDir = join(root, "home");
    for (const d of [launchDir, pmMemoryDir, worktreesDir, repo, homeDir, join(dataDir, "run")]) {
      mkdirSync(d, { recursive: true });
    }
    const hubSock = join(dataDir, "run", "hub.sock");

    const makeRow = (id: number, role: AgentSessionRow["role"], workerId: number | null): AgentSessionRow => ({
      id,
      vendor: "claude",
      vendorSessionId: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
      role,
      conversationId: 100 + id,
      pmId: role === "pm" ? 1 : null,
      workerId,
      cwd: repo,
      addDirs: [],
      model: null,
      effort: null,
      personaRevision: null,
      status: "idle",
      hasCompletedTurn: false,
      pid: null,
      lastEventAt: null,
      usage: { ...EMPTY_TOKEN_USAGE },
      rateLimit: null,
      generation: 1,
      createdAt: 1,
      updatedAt: 1,
    });

    const contexts = new Map<number, LaunchContext>();
    const baseWorker = workerContext({ readonly: false, workspace: "main", branch: null, worktreePath: null });
    contexts.set(1, {
      sessionId: 1,
      role: "pm",
      conversationId: 101,
      pm: { id: 1, name: "PM1", persona: "- [rule] ok", personaRevision: 1 },
      project: { id: 1, name: "demo", description: null, mainFolder: repo, otherFolders: [] },
      worker: null,
      vendor: "claude",
    });
    contexts.set(2, {
      ...baseWorker,
      sessionId: 2,
      worker: { ...baseWorker.worker!, id: 20, roleId: 10, roleRevision: 1, roleName: "reviewer" },
    });
    contexts.set(3, {
      ...baseWorker,
      sessionId: 3,
      worker: { ...baseWorker.worker!, id: 21 },
    });
    contexts.set(4, {
      ...workerContext({ readonly: true, workspace: "main", branch: null, worktreePath: null }),
      sessionId: 4,
      worker: { ...baseWorker.worker!, id: 22, readonly: true, kind: "side_chat" },
    });

    const prepare = createLaunchPreparer({
      launchDir,
      dataDir,
      stateDir,
      pmMemoryDir,
      memoryEnv: store,
      homeDir,
      worktreesDir,
      osSandboxed: true,
      workerPlatform: "darwin",
      getLaunchContext: (id) => contexts.get(id)!,
      tokens: { issue: (id) => `tok-${id}` },
      hubSock,
      hubBinDir: join(dataDir, "run", "bin"),
      sessionTmp: {
        allocate: (sid) => {
          const d = join(root, "tmp", String(sid));
          mkdirSync(d, { recursive: true });
          return d;
        },
      },
      prepareOsSandbox: async () => {},
    });

    const pmFiles = await prepare(makeRow(1, "pm", null));
    const roleWorkerFiles = await prepare(makeRow(2, "worker", 20));
    const plainWorkerFiles = await prepare(makeRow(3, "worker", 21));
    const sideChatFiles = await prepare(makeRow(4, "worker", 22));

    // PM receives only PM1's .env.
    expect(pmFiles.env.PM_ONLY_SECRET).toBe("pm1_secret_value");
    expect(pmFiles.env.SHARED_NAME).toBe("from_pm1");
    expect(pmFiles.env.GH_TOKEN).toBeUndefined();
    expect(pmFiles.env.OTHER_ROLE_SECRET).toBeUndefined();

    // Role 10 Worker receives only Role 10's .env (no PM bleed, no Role 11 bleed).
    expect(roleWorkerFiles.env.GH_TOKEN).toBe("ghp_role10_token_abc");
    expect(roleWorkerFiles.env.SHARED_NAME).toBe("from_role10");
    expect(roleWorkerFiles.env.PM_ONLY_SECRET).toBeUndefined();
    expect(roleWorkerFiles.env.OTHER_ROLE_SECRET).toBeUndefined();

    // Role-less Worker and Side Chat receive ZERO private .env keys.
    for (const key of ["PM_ONLY_SECRET", "GH_TOKEN", "SHARED_NAME", "OTHER_ROLE_SECRET"]) {
      expect(plainWorkerFiles.env[key], `plain:${key}`).toBeUndefined();
      expect(sideChatFiles.env[key], `side_chat:${key}`).toBeUndefined();
    }

    // OS sandbox denies state/pm-env/ and state/role-env/ reads for both normal and read-only Workers.
    const pmEnvFile = pmEnvFilePath(pmEnvDir, 1);
    const roleEnvFile = roleEnvFilePath(roleEnvDir, 10);
    const rwScope = plainWorkerFiles.writeScope!;
    expect(dataDirDenyList(rwScope.readScope).some((p) => isPathInsideOrEqual(p, pmEnvFile))).toBe(true);
    expect(dataDirDenyList(rwScope.readScope).some((p) => isPathInsideOrEqual(p, roleEnvFile))).toBe(true);
    const sb = seatbeltProfile(rwScope);
    expect(sb).toContain(`(deny file-read* (subpath ${JSON.stringify(dataDir)}))`);
    expect(sb).not.toContain(pmEnvDir);
    expect(sb).not.toContain(roleEnvDir);
    const bw = bwrapArgs({ command: "cli", args: [] }, rwScope, { uid: 1000 });
    expect(bw).toContain(dataDir);
    expect(bw).not.toContain(pmEnvDir);
    expect(bw).not.toContain(roleEnvDir);
    expect(sideChatFiles.readonly!.dataDirDenied!.some((p) => isPathInsideOrEqual(p, pmEnvFile))).toBe(true);
    expect(sideChatFiles.readonly!.dataDirDenied!.some((p) => isPathInsideOrEqual(p, roleEnvFile))).toBe(true);
  });

  it("exposes key names only via worker role detail and cleans up env files when an archived PM is purged", () => {
    const db = openTestDb();
    let now = 1_000_000;
    const repo = join(root, "repo-ledger");
    mkdirSync(repo, { recursive: true });
    const ledger = createLedger(db, {
      now: () => now,
      pmHomeRoot: join(dataDir, "pm-home"),
      personasDir: join(stateDir, "personas"),
      pmMemoryDir: join(stateDir, "pm-memory"),
      roleMemoryDir: join(stateDir, "role-memory"),
      pmEnvDir,
      roleEnvDir,
      dataHome: dataDir,
      userHome: root,
    });
    try {
      const { pm, project } = ledger.createPm({ name: "PM", persona: "- [rule] ok", folder: repo });
      const role = ledger.setWorkerRole({ kind: "user" }, project!.id, "审查", { summary: "审", text: "- [rule] ok" }).role;

      ledger.setMemoryEnv({ kind: "pm", pmId: pm.id }, [{ key: "PM_KEY", value: "pm_secret_12345" }]);
      ledger.setMemoryEnv({ kind: "role", roleId: role.id }, [
        { key: "GH_TOKEN", value: "ghp_role_secret_98765" },
        { key: "GIT_AUTHOR_EMAIL", value: "bot@example.com" },
      ]);

      const detail = ledger.getWorkerRole(project!.id, "审查");
      expect(detail.envKeys).toEqual(["GH_TOKEN", "GIT_AUTHOR_EMAIL"]);
      expect(JSON.stringify(detail)).not.toContain("ghp_role_secret_98765");

      expect(existsSync(pmEnvFilePath(pmEnvDir, pm.id))).toBe(true);
      expect(existsSync(roleEnvFilePath(roleEnvDir, role.id))).toBe(true);

      ledger.archivePm(pm.id);
      now += PM_ARCHIVE_RETENTION_MS + 1;
      ledger.purgeExpiredArchivedPms(now);
      expect(existsSync(pmEnvFilePath(pmEnvDir, pm.id))).toBe(false);
      expect(existsSync(roleEnvFilePath(roleEnvDir, role.id))).toBe(false);
    } finally {
      ledger.close();
      db.close();
    }
  });
});
