import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_VENDORS,
  EMPTY_TOKEN_USAGE,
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
  isolatedReadDirDenyList,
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

function blocksPathInClaudeSandbox(denyRead: readonly string[], target: string): boolean {
  return denyRead.some((entry) => !entry.includes("*") && isPathInsideOrEqual(entry, target));
}

describe("R2-1 & R2-2: side-chat memory copy outside state/ keeps static state deny and stable fingerprint", () => {
  it("R2-1: Claude side chat statically denies all of state/ across darwin, linux, and win32, blocking post-launch siblings, DB backups, and router-home while keeping its own copy readable and write-denied", async () => {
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

      const denied = files.readonly!.dataDirDenied ?? [];
      expect(denied, `${platform}: state/ must be a single static deny entry`).toContain(stateDir);
      expect(denied.filter((p) => isPathInsideOrEqual(p, copyDir)), platform).toEqual([]);

      const settings = JSON.parse(readFileSync(files.settingsFile!, "utf8"));
      const winSettings = buildSessionSettings({
        role: "worker",
        readonly: { policy: files.readonly!, denyWrite: [repo] },
        hubSock,
        stateDir,
        osSandboxed: true,
        platform: "win32",
      });

      for (const target of postLaunchTargets) {
        expect(blocksPathInClaudePerms(settings.permissions.deny, target), `${platform}: perms deny ${target}`).toBe(true);
        expect(blocksPathInClaudePerms(winSettings.permissions.deny ?? [], target), `${platform}: win32 perms deny ${target}`).toBe(true);
        if (platform !== "win32") {
          expect(blocksPathInClaudeSandbox(settings.sandbox.filesystem.denyRead, target), `${platform}: sandbox denyRead ${target}`).toBe(true);
        }
      }
      expect(blocksPathInClaudePerms(settings.permissions.deny, copyDir), platform).toBe(false);
      if (platform !== "win32") {
        expect(blocksPathInClaudeSandbox(settings.sandbox.filesystem.denyRead, copyDir), platform).toBe(false);
        expect(
          settings.sandbox.filesystem.denyWrite.some((p: string) => isPathInsideOrEqual(p, copyDir)),
          `${platform}: sandbox denyWrite must cover copyDir`,
        ).toBe(true);
      }
    }
  });

  it("R2-2 (all 8 vendors): creating sibling state/launch/999, backups, and another side chat between turns keeps fingerprint and dataDirDenied unchanged", async () => {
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

      expect(turn2.readonly!.dataDirDenied, vendor).toEqual(turn1.readonly!.dataDirDenied);
      expect(turn2.readonly!.dataDirDenied, vendor).toContain(stateDir);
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

  it("isolates concurrent side chats from each other and denies normal read-only Workers access to the side-chat memory root across Seatbelt, bwrap, Codex, Claude, and MXC", async () => {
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

    const codexDarwinFs = codexReadonlyConfig(sc1.readonly!, { platform: "darwin" })["permissions.hub_readonly.filesystem"] as Record<string, string>;
    expect(codexDarwinFs[sideChatMemory.root]).toBe("none");
    expect(codexDarwinFs[dir1]).toBe("read");
    expect(codexDarwinFs[dir2]).toBeUndefined();

    const codexLinuxFs = codexReadonlyConfig(sc1.readonly!, { platform: "linux" })["permissions.hub_readonly.filesystem"] as Record<string, string>;
    expect(codexLinuxFs[dataDir]).toBeUndefined();
    expect(codexLinuxFs[stateDir]).toBe("none");
    expect(codexLinuxFs[sideChatMemory.root]).toBeUndefined();
    expect(codexLinuxFs[dir1]).toBeUndefined();
    const codexLinuxNormalRoFs = codexReadonlyConfig(normalRo.readonly!, { platform: "linux" })["permissions.hub_readonly.filesystem"] as Record<string, string>;
    expect(codexLinuxNormalRoFs[sideChatMemory.root]).toBe("none");

    const piInput = piReadonlySandboxInput({ homeDir, tmpDir: sc2.tmpDir!, policy: sc2.readonly! });
    const agyInput = agyReadonlySandboxInput({ homeDir, tmpDir: sc2.tmpDir!, policy: sc2.readonly! });
    for (const roInput of [piInput, agyInput]) {
      const seatbelt = readonlySeatbeltProfile(roInput);
      expect(seatbelt).toContain(`(deny file-read* (subpath ${JSON.stringify(sideChatMemory.root)}))`);
      expect(seatbelt).toContain(`(allow file-read-metadata (literal ${JSON.stringify(sideChatMemory.root)}))`);
      expect(seatbelt).toContain(`(allow file-read* (subpath ${JSON.stringify(dir2)}))`);
      expect(seatbelt).not.toContain(JSON.stringify(dir1));

      const bwrap = readonlyBwrapArgs({ command: "cli", args: [] }, roInput, { uid: 1000 });
      expect(bwrap).toContain("--tmpfs");
      expect(bwrap).toContain(sideChatMemory.root);
      expect(bwrap).toContain(dir2);
      expect(bwrap).not.toContain(dir1);
    }

    const normalClaudeSettings = JSON.parse(readFileSync(normalRo.settingsFile!, "utf8"));
    expect(blocksPathInClaudePerms(normalClaudeSettings.permissions.deny, dir1)).toBe(true);
    expect(blocksPathInClaudeSandbox(normalClaudeSettings.sandbox.filesystem.denyRead, dir1)).toBe(true);
    expect(
      normalClaudeSettings.sandbox.filesystem.denyWrite.some((p: string) => isPathInsideOrEqual(p, sideChatMemory.root)),
    ).toBe(true);
    expect(isolatedReadDirDenyList(normalRo.readonly!.isolatedReadDir!)).toEqual([sideChatMemory.root]);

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

  it("ensures sideChatMemory.root exists before any side chat runs so normal workers and router mask it in bwrap and writeScope.deniedRoots", async () => {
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
    expect(roBwrap).toContain(sideChatMemory.root);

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
      dataDir,
      stateDir,
      homeDir,
      osSandboxed: true,
      tokens: { issue: () => "tok-92" },
      hubSock,
      hubBinDir: join(dataDir, "run", "bin"),
      tmpDir: makeSessionTmp().allocate(92),
      sideChatMemoryRoot: sideChatMemory.root,
    });
    expect(routerFiles.writeScope?.deniedRoots).toContain(sideChatMemory.root);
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
      expect(turn1.readonly!.dataDirDenied, vendor).toContain(stateDir);
      expect(turn1.readonly!.dataDirDenied, vendor).not.toContain(sideChatHome);
      expect(turn1.readonly!.dataDirScope!.readable, vendor).toContain(sideChatHome);

      writeFileSync(join(stateDir, `hub.sqlite.bak-67-${sid}`), "bak");
      mkdirSync(join(launchDir, `${sid + 500}`), { recursive: true });
      const turn2 = await prepare(session);
      expect(turn2.readonly!.dataDirDenied, vendor).toEqual(turn1.readonly!.dataDirDenied);
      expect(turn2.fingerprint, `${vendor}: fingerprint drifted for project-less side chat`).toBe(turn1.fingerprint);
    }
  });
});
