import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_VENDORS,
  EMPTY_TOKEN_USAGE,
  MEMORY_FILE_MAX_BYTES,
  RELAUNCH_NOTE,
  type AgentSessionRow,
  type LaunchContext,
} from "../shared/index.ts";
import { buildSessionSettings } from "../vendors/claude/settings.ts";
import { codexReadonlyConfig } from "../vendors/codex/protocol.ts";
import { piReadonlySandboxInput } from "../vendors/pi/readonly.ts";
import { agyReadonlySandboxInput } from "../vendors/agy/readonly.ts";
import {
  bwrapArgs,
  readonlyBwrapArgs,
  readonlySeatbeltProfile,
  registerWin32MxcReadonlyProvider,
  seatbeltProfile,
} from "./driver/write-scope.ts";
import { makeHarness, type Harness } from "./driver/test-helpers.ts";
import { createSessionEndHandler } from "./handlers.ts";
import { createLaunchPreparer } from "./launch.ts";
import { isPathInsideOrEqual } from "./platform/index.ts";
import { ensureRouterHomeDir, prepareRouterSandboxLaunch } from "./router/sandbox.ts";
import { createSideChatMemoryStore, type SideChatMemoryStore } from "./side-chat-memory.ts";
import { workerContext } from "./test-helpers.ts";

let root: string;
let dataDir: string;
let stateDir: string;
let launchDir: string;
let pmMemoryDir: string;
let worktreesDir: string;
let repo: string;
let homeDir: string;
let hubSock: string;
let scmemTmpRoot: string;
let sideChatMemory: SideChatMemoryStore;
let activeHarness: Harness | undefined;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-side-chat-iso-")));
  dataDir = join(root, "data");
  stateDir = join(dataDir, "state");
  launchDir = join(stateDir, "launch");
  pmMemoryDir = join(stateDir, "pm-memory");
  worktreesDir = join(dataDir, "worktrees");
  repo = join(root, "repo");
  homeDir = join(root, "home");
  scmemTmpRoot = join(root, "scmem-root");
  hubSock = join(dataDir, "run", "hub.sock");
  for (const d of [launchDir, join(pmMemoryDir, "1", "notes"), join(pmMemoryDir, "2"), worktreesDir, repo, homeDir, scmemTmpRoot, join(dataDir, "run"), join(dataDir, "uploads"), join(dataDir, "tools")]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(pmMemoryDir, "1", "MEMORY.md"), "- [index] notes/release.md — 发版说明\n");
  writeFileSync(join(pmMemoryDir, "1", "notes", "release.md"), "PM1_RELEASE_NOTES");
  writeFileSync(join(pmMemoryDir, "1", ".env"), "SECRET=1");
  writeFileSync(join(pmMemoryDir, "2", "MEMORY.md"), "- [rule] PM2_SECRET_RULE\n");
  writeFileSync(join(pmMemoryDir, "2", "private.md"), "PM2_PRIVATE_NOTES");
  sideChatMemory = createSideChatMemoryStore({ ledgerFile: join(stateDir, "side-chat-memory.json"), tmpRoot: scmemTmpRoot });
});

afterEach(async () => {
  await activeHarness?.cleanup();
  activeHarness = undefined;
  registerWin32MxcReadonlyProvider(null);
  await sideChatMemory.sweepOrphans(new Set());
  sideChatMemory.cleanupEmptyRoot();
  if (process.platform !== "win32" && existsSync(sideChatMemory.root)) {
    try {
      chmodSync(sideChatMemory.root, 0o700);
    } catch {
    }
  }
  rmSync(root, { recursive: true, force: true });
});

function sideChatCtx(vendor: LaunchContext["vendor"], pmId = 1): LaunchContext {
  const base = workerContext({ readonly: true, workspace: "main", branch: null, worktreePath: null });
  return {
    ...base,
    vendor,
    pm: { id: pmId, name: `PM${pmId}`, persona: pmId === 1 ? "- [index] notes/release.md — 发版说明" : "- [rule] PM2_SECRET_RULE" },
    project: { id: pmId, name: `demo-${pmId}`, description: null, mainFolder: repo, otherFolders: [] },
    worker: { ...base.worker!, id: 50 + pmId, kind: "side_chat" },
  };
}

function sessionRow(id: number, vendor: AgentSessionRow["vendor"], workerId = 51): AgentSessionRow {
  return {
    id,
    vendor,
    vendorSessionId: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
    role: "worker",
    conversationId: 100 + id,
    pmId: null,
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
  };
}

function makeSessionTmp() {
  return {
    allocate: (sid: number) => {
      const d = join(root, "session-tmp", String(sid));
      mkdirSync(d, { recursive: true });
      return d;
    },
  };
}

function extractCopyDirFromPrompt(prompt: string): string {
  const m = /记忆目录（只读副本）：(.+?)。/.exec(prompt);
  if (!m) throw new Error(`side-chat memory dir line missing from prompt:\n${prompt}`);
  return m[1]!;
}

function blocksPathInClaudePerms(deny: readonly string[], target: string): boolean {
  return deny.some((rule) => {
    const m = /^Read\(\/(.+?)(?:\/\*\*)?\)$/.exec(rule);
    return m ? isPathInsideOrEqual(m[1]!, target) : false;
  });
}

describe("R2-1 & R2-2: side-chat memory copy outside state/ keeps PM-equal reads and a stable fingerprint", () => {
  it("lists only materialized names for a side chat or role, and none for a plain Worker", async () => {
    const pm = join(pmMemoryDir, "1");
    mkdirSync(join(pm, "shared"));
    writeFileSync(join(pm, "shared", "allowed.md"), "SHARED_BODY");
    writeFileSync(join(pm, "shared", "other.md"), "OTHER_BODY");
    writeFileSync(join(pm, "shared", "oversize.md"), Buffer.alloc(MEMORY_FILE_MAX_BYTES + 1));
    const role = join(stateDir, "role-memory", "3");
    mkdirSync(role, { recursive: true });
    writeFileSync(join(role, "local.png"), "LOCAL_BODY");
    const base = sideChatCtx("claude");
    const resident = "- [index] 仅在校色时读 shared:allowed.md 和 shared:oversize.md";
    const prepare = createLaunchPreparer({
      launchDir, dataDir, stateDir, pmMemoryDir, homeDir, worktreesDir, hubSock, sideChatMemory,
      osSandboxed: true, workerPlatform: "linux", sessionTmp: makeSessionTmp(),
      hubBinDir: join(dataDir, "run", "bin"), tokens: { issue: () => "tok" },
      prepareOsSandbox: async () => {},
      getLaunchContext: (id) => {
        if (id === 1) return base;
        const worker = workerContext({ readonly: true, workspace: "main", branch: null, worktreePath: null });
        if (id === 2) return { ...worker, pm: base.pm };
        return { ...worker, pm: base.pm, worker: { ...worker.worker!, roleId: 3, roleRevision: 1 },
          workerRole: { roleId: 3, revision: 1, name: "artist", resident } };
      },
    });
    const prompt = async (id: number) => readFileSync((await prepare(sessionRow(id, "claude"))).promptFile, "utf8");
    const side = await prompt(1);
    expect(side).toContain('"notes/release.md"');
    expect(side).toContain('"shared/other.md"');
    expect(side).not.toMatch(/private.md|OTHER_BODY|PM1_RELEASE_NOTES/);
    const pinned = await prompt(3);
    expect(pinned).toContain(resident);
    expect(pinned).not.toContain('"shared/oversize.md"');
    expect(pinned).toContain('"local.png"\n"shared/allowed.md"');
    expect(pinned).not.toMatch(/other.md|release.md|SHARED_BODY|LOCAL_BODY/);
    writeFileSync(join(pm, "later.md"), "");
    writeFileSync(join(role, "later.png"), "");
    expect(await prompt(1)).toBe(side);
    expect(await prompt(3)).toBe(pinned);
    expect(await prompt(2)).not.toMatch(/启动时可见|other.md|release.md|local.png|allowed.md|later.md/);
  });

  it("R2-1: Claude side chat reads state/ like the PM across darwin, linux, and win32 (post-launch siblings, DB backups, router-home, its own copy) while its copy stays write-denied", async () => {
    registerWin32MxcReadonlyProvider({ available: () => true, wrapReadonly: (b) => b });
    const postLaunchTargets = [
      join(launchDir, "11", "prompt.md"),
      join(launchDir, "11", "pm-memory", "secret.md"),
      join(stateDir, "hub.sqlite.bak-64-20261202T100000Z"),
      join(stateDir, "router-home", "notes.txt"),
    ];

    for (const platform of ["darwin", "linux", "win32"] as const) {
      const sid = platform === "darwin" ? 10 : platform === "linux" ? 11 : 12;
      const prepare = createLaunchPreparer({
        launchDir,
        dataDir,
        stateDir,
        pmMemoryDir,
        homeDir,
        worktreesDir,
        osSandboxed: true,
        workerPlatform: platform,
        getLaunchContext: () => sideChatCtx("claude", 1),
        tokens: { issue: () => `tok-${sid}` },
        hubSock,
        hubBinDir: join(dataDir, "run", "bin"),
        sessionTmp: makeSessionTmp(),
        sideChatMemory,
        prepareOsSandbox: async () => {},
      });

      const files = await prepare(sessionRow(sid, "claude"));
      const prompt = readFileSync(files.promptFile, "utf8");
      const copyDir = extractCopyDirFromPrompt(prompt);

      expect(isPathInsideOrEqual(stateDir, copyDir), `${platform}: copyDir must live outside state/`).toBe(false);
      expect(readFileSync(join(copyDir, "notes", "release.md"), "utf8"), platform).toBe("PM1_RELEASE_NOTES");
      expect(existsSync(join(copyDir, ".env")), platform).toBe(false);

      const settings = JSON.parse(readFileSync(files.settingsFile!, "utf8"));
      const winSettings = buildSessionSettings({
        role: "worker",
        readonly: { policy: files.readonly!, denyWrite: [repo] },
        hubSock,
        stateDir,
        osSandboxed: true,
        platform: "win32",
      });

      for (const target of [...postLaunchTargets, copyDir]) {
        expect(blocksPathInClaudePerms(settings.permissions.deny, target), `${platform}: perms must not deny ${target}`).toBe(false);
        expect(blocksPathInClaudePerms(winSettings.permissions.deny ?? [], target), `${platform}: win32 perms must not deny ${target}`).toBe(false);
      }
      if (platform !== "win32") {
        expect(settings.sandbox.filesystem, platform).not.toHaveProperty("denyRead");
        expect(
          settings.sandbox.filesystem.denyWrite.some((p: string) => isPathInsideOrEqual(p, copyDir)),
          `${platform}: sandbox denyWrite must cover copyDir`,
        ).toBe(true);
      }
    }
  });

  it("R2-2 (all 8 vendors): creating sibling state/launch/999, backups, and another side chat between turns keeps fingerprint and readonly policy unchanged", async () => {
    registerWin32MxcReadonlyProvider({ available: () => true, wrapReadonly: (b) => b });
    let sid = 20;
    for (const vendor of AGENT_VENDORS) {
      sid++;
      const otherSid = sid + 100;
      const prepare = createLaunchPreparer({
        launchDir,
        dataDir,
        stateDir,
        pmMemoryDir,
        homeDir,
        worktreesDir,
        osSandboxed: true,
        workerPlatform: "darwin",
        getLaunchContext: (id) => sideChatCtx(vendor, id === otherSid ? 2 : 1),
        tokens: { issue: (id) => `tok-${id}` },
        hubSock,
        hubBinDir: join(dataDir, "run", "bin"),
        sessionTmp: makeSessionTmp(),
        sideChatMemory,
        prepareOsSandbox: async () => {},
      });

      const turn1 = await prepare(sessionRow(sid, vendor, 51));
      mkdirSync(join(launchDir, "999"), { recursive: true });
      writeFileSync(join(stateDir, "hub.sqlite.bak-64-20261202T100000Z"), "bak");
      mkdirSync(join(stateDir, "router-home"), { recursive: true });
      await prepare(sessionRow(otherSid, vendor, 52));
      const turn2 = await prepare(sessionRow(sid, vendor, 51));

      expect(turn2.readonly, vendor).toEqual(turn1.readonly);
      expect(turn2.fingerprint, `${vendor}: fingerprint drifted after sibling session activity`).toBe(turn1.fingerprint);
    }
  });

  it("R2-2 (end-to-end ClaudeDriver + fake-claude): creating state/launch/999 between two turns does not kill, relaunch, or inject RELAUNCH_NOTE", async () => {
    registerWin32MxcReadonlyProvider({ available: () => true, wrapReadonly: (b) => b });
    const prepare = createLaunchPreparer({
      launchDir,
      dataDir,
      stateDir,
      pmMemoryDir,
      homeDir,
      worktreesDir,
      osSandboxed: true,
      workerPlatform: process.platform,
      getLaunchContext: () => sideChatCtx("claude", 1),
      tokens: { issue: (id) => `tok-${id}` },
      hubSock,
      hubBinDir: join(dataDir, "run", "bin"),
      sessionTmp: makeSessionTmp(),
      sideChatMemory,
      prepareOsSandbox: async () => {},
    });

    activeHarness = makeHarness({
      driver: {
        prepareLaunch: prepare,
        readonlySpawn: (base) => ({ ...base, osSandboxed: true }),
      },
    });
    const s = activeHarness.addSession({
      id: 77,
      role: "worker",
      vendor: "claude",
      cwd: repo,
      pmId: null,
      workerId: 51,
    });

    await activeHarness.driver.send(s.id, { messageIds: [1], source: "user", text: "turn 1" });
    await activeHarness.waitFor("turn.ended", undefined, 1);

    mkdirSync(join(launchDir, "999"), { recursive: true });
    writeFileSync(join(launchDir, "999", "prompt.md"), "other session");

    await activeHarness.driver.send(s.id, { messageIds: [2], source: "user", text: "turn 2" });
    await activeHarness.waitFor("turn.ended", undefined, 2);

    const pids = [...new Set(activeHarness.log().flatMap((e) => (e.kind === "argv" ? [e.pid] : [])))];
    expect(pids).toHaveLength(1);
    expect(activeHarness.stdinTexts().some((t) => t.includes(RELAUNCH_NOTE))).toBe(false);
  });

  it("gives side chats and read-only Workers PM-equal reads of the memory root while writable Workers stay isolated from it", async () => {
    registerWin32MxcReadonlyProvider({ available: () => true, wrapReadonly: (b) => b });
    const prepare = createLaunchPreparer({
      launchDir,
      dataDir,
      stateDir,
      pmMemoryDir,
      homeDir,
      worktreesDir,
      osSandboxed: true,
      workerPlatform: "linux",
      getLaunchContext: (id) => {
        if (id === 30) return workerContext({ readonly: true, workspace: "main", branch: null, worktreePath: null });
        if (id === 33) return workerContext({ readonly: false, workspace: "main", branch: null, worktreePath: null });
        return sideChatCtx(id === 31 ? "codex" : "pi", id === 31 ? 1 : 2);
      },
      tokens: { issue: (id) => `tok-${id}` },
      hubSock,
      hubBinDir: join(dataDir, "run", "bin"),
      sessionTmp: makeSessionTmp(),
      sideChatMemory,
      prepareOsSandbox: async () => {},
    });

    const sc1 = await prepare(sessionRow(31, "codex", 51));
    const sc2 = await prepare(sessionRow(32, "pi", 52));
    const normalRo = await prepare(sessionRow(30, "claude", 53));
    const normalRw = await prepare(sessionRow(33, "claude", 54));

    const dir1 = sideChatMemory.get(31)!;
    const dir2 = sideChatMemory.get(32)!;
    expect(dir1).not.toBe(dir2);
    if (process.getuid?.() !== 0) {
      expect(() => readdirSync(sideChatMemory.root)).toThrow();
    }

    for (const platform of ["darwin", "linux"] as const) {
      expect(codexReadonlyConfig(sc1.readonly!, { platform }), platform).not.toHaveProperty("permissions.hub_readonly.filesystem");
    }

    const piInput = piReadonlySandboxInput({ homeDir, tmpDir: sc2.tmpDir!, policy: sc2.readonly! });
    const agyInput = agyReadonlySandboxInput({ homeDir, tmpDir: sc2.tmpDir!, policy: sc2.readonly! });
    for (const roInput of [piInput, agyInput]) {
      expect(readonlySeatbeltProfile(roInput)).not.toContain("(deny file-read*");
      const bwrap = readonlyBwrapArgs({ command: "cli", args: [] }, roInput, { uid: 1000 });
      for (const hidden of [sideChatMemory.root, dir1, dir2, stateDir]) expect(bwrap, hidden).not.toContain(hidden);
    }

    const normalClaudeSettings = JSON.parse(readFileSync(normalRo.settingsFile!, "utf8"));
    expect(blocksPathInClaudePerms(normalClaudeSettings.permissions.deny, dir1)).toBe(false);
    expect(normalClaudeSettings.sandbox.filesystem).not.toHaveProperty("denyRead");
    expect(
      normalClaudeSettings.sandbox.filesystem.denyWrite.some((p: string) => isPathInsideOrEqual(p, sideChatMemory.root)),
    ).toBe(true);

    expect(normalRw.writeScope?.deniedRoots).toContain(sideChatMemory.root);
    const rwSeatbelt = seatbeltProfile(normalRw.writeScope!);
    expect(rwSeatbelt).toContain(`(deny file-write* (subpath ${JSON.stringify(sideChatMemory.root)}))`);
    expect(rwSeatbelt).toContain(`(deny file-read* (subpath ${JSON.stringify(sideChatMemory.root)}))`);
    const rwBwrap = bwrapArgs({ command: "cli", args: [] }, normalRw.writeScope!, { uid: 1000 });
    expect(rwBwrap).toContain("--tmpfs");
    expect(rwBwrap).toContain(sideChatMemory.root);
    expect(rwBwrap).not.toContain(dir1);
  });

  it("preserves frozen snapshot path and fingerprint across daemon restart and automatically cleans it on session.end", async () => {
    const prepareBeforeRestart = createLaunchPreparer({
      launchDir,
      dataDir,
      stateDir,
      pmMemoryDir,
      homeDir,
      worktreesDir,
      osSandboxed: true,
      workerPlatform: "darwin",
      getLaunchContext: () => sideChatCtx("claude", 1),
      tokens: { issue: () => "tok-88" },
      hubSock,
      hubBinDir: join(dataDir, "run", "bin"),
      sessionTmp: makeSessionTmp(),
      sideChatMemory,
      prepareOsSandbox: async () => {},
    });

    const before = await prepareBeforeRestart(sessionRow(88, "claude", 51));
    const copyPath = sideChatMemory.get(88)!;
    const promptBefore = readFileSync(before.promptFile, "utf8");
    writeFileSync(join(pmMemoryDir, "1", "notes", "release.md"), "MUTATED_AFTER_OPEN");

    const restartedStore = createSideChatMemoryStore({ ledgerFile: join(stateDir, "side-chat-memory.json"), tmpRoot: scmemTmpRoot });
    const prepareAfterRestart = createLaunchPreparer({
      launchDir,
      dataDir,
      stateDir,
      pmMemoryDir,
      homeDir,
      worktreesDir,
      osSandboxed: true,
      workerPlatform: "darwin",
      getLaunchContext: () => sideChatCtx("claude", 1),
      tokens: { issue: () => "tok-88" },
      hubSock,
      hubBinDir: join(dataDir, "run", "bin"),
      sessionTmp: makeSessionTmp(),
      sideChatMemory: restartedStore,
      prepareOsSandbox: async () => {},
    });

    const after = await prepareAfterRestart(sessionRow(88, "claude", 51));
    expect(restartedStore.get(88)).toBe(copyPath);
    expect(after.fingerprint).toBe(before.fingerprint);
    expect(readFileSync(after.promptFile, "utf8")).toBe(promptBefore);
    expect(readFileSync(join(copyPath, "notes", "release.md"), "utf8")).toBe("PM1_RELEASE_NOTES");

    const endHandler = createSessionEndHandler({
      driver: { end: async () => {} } as never,
      tokens: { revoke: () => {} } as never,
      ledger: { refreshSessionState: () => {} },
      sideChatMemory: restartedStore,
    });
    await endHandler({
      id: 1,
      type: "session.end",
      dedupeKey: "session.end:88:1",
      params: { sessionId: 88, generation: 1 },
      status: "running",
      attempts: 1,
      nextAttemptAt: 0,
      lastError: null,
      createdAt: 1,
      updatedAt: 1,
    });
    expect(existsSync(copyPath)).toBe(false);
    expect(restartedStore.get(88)).toBeNull();
  });

  it("ensures sideChatMemory.root exists before any side chat runs so writable workers mask it in bwrap and writeScope.deniedRoots while read-only Workers keep it write-protected only", async () => {
    expect(existsSync(sideChatMemory.root)).toBe(false);
    const prepare = createLaunchPreparer({
      launchDir,
      dataDir,
      stateDir,
      pmMemoryDir,
      homeDir,
      worktreesDir,
      osSandboxed: true,
      workerPlatform: "linux",
      getLaunchContext: (id) =>
        workerContext({ readonly: id === 91, workspace: "main", branch: null, worktreePath: null }),
      tokens: { issue: (id) => `tok-${id}` },
      hubSock,
      hubBinDir: join(dataDir, "run", "bin"),
      sessionTmp: makeSessionTmp(),
      sideChatMemory,
      prepareOsSandbox: async () => {},
    });

    const rw = await prepare(sessionRow(90, "claude", 60));
    const ro = await prepare(sessionRow(91, "pi", 61));

    expect(existsSync(sideChatMemory.root)).toBe(true);
    const rwBwrap = bwrapArgs({ command: "cli", args: [] }, rw.writeScope!, { uid: 1000 });
    expect(rwBwrap).toContain(sideChatMemory.root);
    const roInput = piReadonlySandboxInput({ homeDir, tmpDir: ro.tmpDir!, policy: ro.readonly! });
    const roBwrap = readonlyBwrapArgs({ command: "cli", args: [] }, roInput, { uid: 1000 });
    expect(roBwrap).not.toContain(sideChatMemory.root);
    expect(ro.readonly!.protectedRoots).toContain(sideChatMemory.root);

    const routerHome = ensureRouterHomeDir(stateDir);
    const routerSession: AgentSessionRow = {
      ...sessionRow(92, "pi", 0),
      role: "assistant",
      cwd: routerHome,
      conversationId: null,
      workerId: null,
    };
    const routerFiles = prepareRouterSandboxLaunch(routerSession, {
      launchDir,
      stateDir,
      tokens: { issue: () => "tok-92" },
      hubSock,
      hubBinDir: join(dataDir, "run", "bin"),
      tmpDir: makeSessionTmp().allocate(92),
    });
    expect(routerFiles.writeScope).toBeUndefined();
    expect(routerFiles.readonly).toBeUndefined();
  });

  it("project-less side chat recreates side-chat-home, keeps writableDirs empty for all non-Claude vendors, and preserves R2-1/R2-2 across all 8 vendors", async () => {
    registerWin32MxcReadonlyProvider({ available: () => true, wrapReadonly: (b) => b });
    const sideChatHome = join(dataDir, "side-chat-home");
    expect(existsSync(sideChatHome)).toBe(false);
    const projectlessCtx = (vendor: LaunchContext["vendor"]): LaunchContext => ({
      ...sideChatCtx(vendor, 1),
      project: null,
      worker: { ...sideChatCtx(vendor, 1).worker!, projectId: null },
    });

    let sid = 200;
    for (const vendor of AGENT_VENDORS) {
      sid++;
      rmSync(sideChatHome, { recursive: true, force: true });
      const prepare = createLaunchPreparer({
        launchDir,
        dataDir,
        stateDir,
        sideChatHomeDir: sideChatHome,
        pmMemoryDir,
        homeDir,
        worktreesDir,
        osSandboxed: true,
        workerPlatform: "darwin",
        getLaunchContext: () => projectlessCtx(vendor),
        tokens: { issue: (id) => `tok-${id}` },
        hubSock,
        hubBinDir: join(dataDir, "run", "bin"),
        sessionTmp: makeSessionTmp(),
        sideChatMemory,
        prepareOsSandbox: async () => {},
      });
      const session = { ...sessionRow(sid, vendor, 51), cwd: sideChatHome };
      const turn1 = await prepare(session);
      expect(existsSync(sideChatHome), `${vendor}: prepareLaunch must ensure side-chat-home exists`).toBe(true);
      if (vendor === "claude") {
        expect(turn1.writeScope).toBeUndefined();
      } else {
        expect(turn1.writeScope?.writableDirs, `${vendor}: readonly writeScope must have empty writableDirs`).toEqual([]);
      }
      expect(turn1.readonly!.protectedRoots, vendor).toContain(dataDir);

      writeFileSync(join(stateDir, `hub.sqlite.bak-67-${sid}`), "bak");
      mkdirSync(join(launchDir, `${sid + 500}`), { recursive: true });
      const turn2 = await prepare(session);
      expect(turn2.readonly, vendor).toEqual(turn1.readonly);
      expect(turn2.fingerprint, `${vendor}: fingerprint drifted for project-less side chat`).toBe(turn1.fingerprint);
    }
  });
});
