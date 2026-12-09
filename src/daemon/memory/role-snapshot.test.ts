import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EMPTY_TOKEN_USAGE,
  WORKER_ROLES_MAX_PER_PROJECT,
  WORKER_ROLE_CATALOG_MAX_BYTES,
  WORKER_ROLE_NAME_MAX_CHARS,
  WORKER_ROLE_SUMMARY_MAX_CHARS,
  scopeAllowsWrite,
  utf8Bytes,
  type AgentSessionRow,
  type LaunchContext,
} from "../../shared/index.ts";
import { agentSeatOf } from "../../shared/agent-seat.ts";
import { pmMemoryDirPath, roleMemoryDirPath } from "../../shared/paths.ts";
import { withMemoryAddDirs } from "../driver/pm-memory-dirs.ts";
import { bwrapArgs, readonlyBwrapArgs, readonlySeatbeltProfile, seatbeltProfile } from "../driver/write-scope.ts";
import { createLaunchPreparer } from "../launch.ts";
import { taskDedupeKey } from "../ledger/workers/text.ts";
import { createLedger } from "../ledger/ledger.ts";
import { isPathInsideOrEqual } from "../platform/index.ts";
import { buildFingerprintPrompt, buildSystemPrompt, workerRoleMemoryDirNote } from "../prompt.ts";
import { createSideChatMemoryStore, type SideChatMemoryStore } from "../side-chat-memory.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { piReadonlySandboxInput } from "../../vendors/pi/readonly.ts";
import { ROLE_SNAPSHOT_REVISION_FILE } from "./store.ts";

describe("role memory snapshots, version pinning, PM catalog bounds, and withMemoryAddDirs", () => {
  let root: string;
  let dataDir: string;
  let stateDir: string;
  let launchDir: string;
  let pmMemoryDir: string;
  let roleMemoryDir: string;
  let worktreesDir: string;
  let repo: string;
  let homeDir: string;
  let scmemTmpRoot: string;
  let hubSock: string;
  let sideChatMemory: SideChatMemoryStore;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-role-snap-")));
    dataDir = join(root, "data");
    stateDir = join(dataDir, "state");
    launchDir = join(stateDir, "launch");
    pmMemoryDir = join(stateDir, "pm-memory");
    roleMemoryDir = join(stateDir, "role-memory");
    worktreesDir = join(dataDir, "worktrees");
    repo = join(root, "repo");
    homeDir = join(root, "home");
    scmemTmpRoot = join(root, "scmem-root");
    hubSock = join(dataDir, "run", "hub.sock");
    for (const d of [launchDir, pmMemoryDir, roleMemoryDir, worktreesDir, repo, homeDir, scmemTmpRoot, join(dataDir, "run")]) {
      mkdirSync(d, { recursive: true });
    }
    sideChatMemory = createSideChatMemoryStore({ ledgerFile: join(stateDir, "side-chat-memory.json"), tmpRoot: scmemTmpRoot });
  });

  afterEach(async () => {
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

  function sessionRow(id: number, workerId: number | null, role: AgentSessionRow["role"] = "worker", pmId: number | null = null): AgentSessionRow {
    return {
      id,
      vendor: "claude",
      vendorSessionId: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
      role,
      conversationId: 100 + id,
      pmId,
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

  it("pins role snapshot outside state/, reuses it across restart after role edits, and rebuilds the pinned revision from worker_role_changes if temp dir disappears", async () => {
    const db = openTestDb();
    let now = 1_000_000;
    const ledger = createLedger(db, {
      now: () => now,
      pmHomeRoot: join(dataDir, "pm-home"),
      personasDir: join(stateDir, "personas"),
      pmMemoryDir,
      roleMemoryDir,
      dataHome: dataDir,
      userHome: root,
    });
    try {
      const { pm, project, conversation } = ledger.createPm({ name: "小林", persona: "- [rule] PM记忆", folder: repo });
      const role = ledger.setWorkerRole(
        { kind: "user" },
        project!.id,
        "审查",
        { summary: "只读审查分支", text: "- [rule] V1_PINNED_RULE\n- [index] checklist.md — 检查表" },
      ).role;
      ledger.putMemoryFile({ kind: "role", roleId: role.id }, "checklist.md", "CHECKLIST_V1");
      // Secret file dropped in role dir must never enter snapshot.
      writeFileSync(join(roleMemoryDirPath(roleMemoryDir, role.id), ".env"), "LEAK=nope");

      const makeWorkerSession = (wid: number, sid: number, rev: number, readonly: boolean) => {
        const wConv = db.get<{ id: number }>(
          "INSERT INTO conversations (kind, pm_id, title, created_at) VALUES ('worker', ?, ?, ?) RETURNING id",
          pm.id,
          `W${wid}`,
          now,
        )!.id;
        db.run(
          `INSERT INTO workers (id, project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, readonly, workspace, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 't', ?, 'main', 'open', ?, ?)`,
          wid,
          project!.id,
          pm.id,
          conversation.id,
          wConv,
          `Worker ${wid}`,
          readonly ? 1 : 0,
          now,
          now,
        );
        db.run("INSERT INTO worker_role_assignments (worker_id, role_id, role_revision) VALUES (?, ?, ?)", wid, role.id, rev);
        db.run(
          `INSERT INTO agent_sessions (id, role, conversation_id, worker_id, vendor, vendor_session_id, cwd, add_dirs, status, created_at, updated_at)
           VALUES (?, 'worker', ?, ?, 'claude', ?, ?, '[]', 'idle', ?, ?)`,
          sid,
          wConv,
          wid,
          `00000000-0000-4000-8000-${String(sid).padStart(12, "0")}`,
          repo,
          now,
          now,
        );
      };

      makeWorkerSession(10, 101, 1, false);
      makeWorkerSession(11, 102, 1, true);

      const prepare = createLaunchPreparer({
        launchDir,
        dataDir,
        stateDir,
        pmMemoryDir,
        roleMemoryDir,
        homeDir,
        worktreesDir,
        osSandboxed: true,
        workerPlatform: "linux",
        getLaunchContext: (sid) => ledger.getLaunchContext(sid),
        tokens: { issue: (sid) => `tok-${sid}` },
        hubSock,
        hubBinDir: join(dataDir, "run", "bin"),
        sessionTmp: makeSessionTmp(),
        sideChatMemory,
        prepareOsSandbox: async () => {},
      });

      const rwTurn1 = await prepare(sessionRow(101, 10));
      const roTurn1 = await prepare(sessionRow(102, 11));
      const rwSnapDir = sideChatMemory.get(101)!;
      const roSnapDir = sideChatMemory.get(102)!;

      expect(isPathInsideOrEqual(stateDir, rwSnapDir)).toBe(false);
      expect(readFileSync(join(rwSnapDir, ROLE_SNAPSHOT_REVISION_FILE), "utf8")).toBe("1");
      expect(readFileSync(join(rwSnapDir, "MEMORY.md"), "utf8")).toContain("V1_PINNED_RULE");
      expect(readFileSync(join(rwSnapDir, "checklist.md"), "utf8")).toBe("CHECKLIST_V1");
      expect(existsSync(join(rwSnapDir, ".env"))).toBe(false);

      const prompt1 = readFileSync(rwTurn1.promptFile, "utf8");
      expect(prompt1).toContain("你的角色：审查（r1）");
      expect(prompt1).toContain("记忆目录（只读副本）：路径见开工消息末尾");
      expect(prompt1).not.toContain(rwSnapDir);
      expect(prompt1).toContain("# 你的记忆");
      expect(prompt1).toContain("V1_PINNED_RULE");

      // Normal writable role Worker sandbox denies writes to snapshot dir and blocks sibling snapshots, while allowing reads on its own snapshot.
      expect(scopeAllowsWrite(rwTurn1.writeScope!, join(rwSnapDir, "MEMORY.md"))).toBe(false);
      expect(scopeAllowsWrite(rwTurn1.writeScope!, sideChatMemory.root)).toBe(false);
      const rwSeatbelt = seatbeltProfile(rwTurn1.writeScope!);
      expect(rwSeatbelt).toContain(`(deny file-write* (subpath ${JSON.stringify(sideChatMemory.root)}))`);
      expect(rwSeatbelt).toContain(`(deny file-read* (subpath ${JSON.stringify(sideChatMemory.root)}))`);
      expect(rwSeatbelt).toContain(`(allow file-read-metadata (literal ${JSON.stringify(sideChatMemory.root)}))`);
      expect(rwSeatbelt).toContain(`(allow file-read* (subpath ${JSON.stringify(rwSnapDir)}))`);
      expect(rwSeatbelt).not.toContain(JSON.stringify(roSnapDir));
      const rwBwrap = bwrapArgs({ command: "cli", args: [] }, rwTurn1.writeScope!, { uid: 1000 });
      expect(rwBwrap).toContain("--tmpfs");
      expect(rwBwrap).toContain(sideChatMemory.root);
      expect(rwBwrap).toContain("--ro-bind");
      expect(rwBwrap).toContain(rwSnapDir);
      expect(rwBwrap).not.toContain(roSnapDir);

      // A read-only role Worker reads what the PM reads, so no snapshot is hidden, and none is writable.
      const roInput = piReadonlySandboxInput({ homeDir, tmpDir: roTurn1.tmpDir!, policy: roTurn1.readonly! });
      const roSeatbelt = readonlySeatbeltProfile(roInput);
      expect(roSeatbelt).toContain("(deny file-write*)");
      expect(roSeatbelt).not.toContain("(deny file-read*");
      expect(roSeatbelt).not.toContain(JSON.stringify(sideChatMemory.root));
      const roBwrap = readonlyBwrapArgs({ command: "cli", args: [] }, roInput, { uid: 1000 });
      expect(roBwrap).not.toContain(sideChatMemory.root);

      // Now edit the role to v2 and mutate checklist.md on disk!
      now += 1000;
      ledger.setWorkerRole(
        { kind: "user" },
        project!.id,
        "审查",
        { text: "- [rule] V2_UPDATED_RULE\n- [index] checklist.md — 检查表" },
      );
      ledger.putMemoryFile({ kind: "role", roleId: role.id }, "checklist.md", "CHECKLIST_V2");

      // Simulate daemon restart (fresh store instance reading persisted ledger).
      const restartedStore = createSideChatMemoryStore({ ledgerFile: join(stateDir, "side-chat-memory.json"), tmpRoot: scmemTmpRoot });
      const prepareAfterRestart = createLaunchPreparer({
        launchDir,
        dataDir,
        stateDir,
        pmMemoryDir,
        roleMemoryDir,
        homeDir,
        worktreesDir,
        osSandboxed: true,
        workerPlatform: "linux",
        getLaunchContext: (sid) => ledger.getLaunchContext(sid),
        tokens: { issue: (sid) => `tok-${sid}` },
        hubSock,
        hubBinDir: join(dataDir, "run", "bin"),
        sessionTmp: makeSessionTmp(),
        sideChatMemory: restartedStore,
        prepareOsSandbox: async () => {},
      });

      const rwTurn2 = await prepareAfterRestart(sessionRow(101, 10));
      expect(rwTurn2.fingerprint).toBe(rwTurn1.fingerprint);
      expect(readFileSync(join(rwSnapDir, "MEMORY.md"), "utf8")).toContain("V1_PINNED_RULE");
      expect(readFileSync(join(rwSnapDir, "checklist.md"), "utf8")).toBe("CHECKLIST_V1");
      expect(readFileSync(rwTurn2.promptFile, "utf8")).toContain("V1_PINNED_RULE");
      expect(readFileSync(rwTurn2.promptFile, "utf8")).not.toContain("V2_UPDATED_RULE");

      // Simulate OS reboot wiping /tmp (snapshot dir missing): rebuilds v1 MEMORY.md from worker_role_changes.text_after!
      if (process.platform !== "win32") chmodSync(sideChatMemory.root, 0o700);
      rmSync(rwSnapDir, { recursive: true, force: true });
      const rebuiltStore = createSideChatMemoryStore({ ledgerFile: join(stateDir, "side-chat-memory.json"), tmpRoot: scmemTmpRoot });
      const prepareAfterWipe = createLaunchPreparer({
        launchDir,
        dataDir,
        stateDir,
        pmMemoryDir,
        roleMemoryDir,
        homeDir,
        worktreesDir,
        osSandboxed: true,
        workerPlatform: "linux",
        getLaunchContext: (sid) => ledger.getLaunchContext(sid),
        tokens: { issue: (sid) => `tok-${sid}` },
        hubSock,
        hubBinDir: join(dataDir, "run", "bin"),
        sessionTmp: makeSessionTmp(),
        sideChatMemory: rebuiltStore,
        prepareOsSandbox: async () => {},
      });
      const rwRebuilt = await prepareAfterWipe(sessionRow(101, 10));
      const rebuiltDir = rebuiltStore.get(101)!;
      expect(readFileSync(join(rebuiltDir, ROLE_SNAPSHOT_REVISION_FILE), "utf8")).toBe("1");
      expect(readFileSync(join(rebuiltDir, "MEMORY.md"), "utf8")).toContain("V1_PINNED_RULE");
      expect(readFileSync(join(rebuiltDir, "MEMORY.md"), "utf8")).not.toContain("V2_UPDATED_RULE");
      expect(readFileSync(rwRebuilt.promptFile, "utf8")).toContain("V1_PINNED_RULE");

      // A new Worker dispatched at revision 2 receives V2_UPDATED_RULE.
      makeWorkerSession(12, 103, 2, false);
      const newWorker = await prepareAfterWipe(sessionRow(103, 12));
      expect(readFileSync(newWorker.promptFile, "utf8")).toContain("V2_UPDATED_RULE");
    } finally {
      ledger.close();
      db.close();
    }
  });

  it("caps twelve max-length CJK roles in the PM prompt catalog to <= 1 KB and never injects role memory body", () => {
    const roles = Array.from({ length: WORKER_ROLES_MAX_PER_PROJECT }, (_, i) => ({
      name: `角色${String(i + 1).padStart(2, "0")}${"审".repeat(WORKER_ROLE_NAME_MAX_CHARS - 4)}`,
      summary: `简介${"说".repeat(WORKER_ROLE_SUMMARY_MAX_CHARS - 2)}`,
    }));
    const baseCtx: LaunchContext = {
      sessionId: 1,
      role: "pm",
      conversationId: 1,
      pm: { id: 1, name: "小林", vendor: "claude", persona: "- [rule] PM规则" },
      project: { id: 1, name: "demo", description: null, mainFolder: repo, otherFolders: [] },
      worker: null,
    };
    const withoutRoles = buildSystemPrompt(agentSeatOf(baseCtx, pmMemoryDirPath(pmMemoryDir, 1)), "claude", { cwd: repo });
    const withRoles = buildSystemPrompt(agentSeatOf({ ...baseCtx, roles }, pmMemoryDirPath(pmMemoryDir, 1)), "claude", { cwd: repo });

    const deltaBytes = utf8Bytes(withRoles) - utf8Bytes(withoutRoles);
    expect(deltaBytes).toBeGreaterThan(0);
    expect(deltaBytes).toBeLessThanOrEqual(WORKER_ROLE_CATALOG_MAX_BYTES);
    for (const r of roles) expect(withRoles).toContain(r.name);

    // Fingerprint ignores role catalog summary changes so editing a role does not restart a live PM.
    const fp1 = buildFingerprintPrompt(agentSeatOf({ ...baseCtx, roles }, pmMemoryDirPath(pmMemoryDir, 1)), "claude", { cwd: repo });
    const fp2 = buildFingerprintPrompt(
      agentSeatOf({ ...baseCtx, roles: roles.map((r) => ({ ...r, summary: "改过简介" })) }, pmMemoryDirPath(pmMemoryDir, 1)),
      "claude",
      { cwd: repo },
    );
    expect(fp1).toBe(fp2);
  });

  it("mounts active role memory directories for PM sessions in withMemoryAddDirs and never for Workers or assistants", () => {
    const pmRow = sessionRow(1, null, "pm", 5);
    const workerRow = sessionRow(2, 10, "worker", null);
    const assistantRow = sessionRow(3, null, "assistant", null);

    const mounted = withMemoryAddDirs(pmRow, pmMemoryDir, { roleMemoryDir, roleIds: [9, 3, 9] });
    const pmDir = realpathSync.native(pmMemoryDirPath(pmMemoryDir, 5));
    const role3Dir = realpathSync.native(roleMemoryDirPath(roleMemoryDir, 3));
    const role9Dir = realpathSync.native(roleMemoryDirPath(roleMemoryDir, 9));
    expect(mounted.addDirs).toEqual([pmDir, role3Dir, role9Dir]);

    // Idempotent second call keeps identical order.
    expect(withMemoryAddDirs(mounted, pmMemoryDir, { roleMemoryDir, roleIds: [3, 9] }).addDirs).toEqual([
      pmDir,
      role3Dir,
      role9Dir,
    ]);

    expect(withMemoryAddDirs(workerRow, pmMemoryDir, { roleMemoryDir, roleIds: [3, 9] }).addDirs).toEqual([]);
    expect(withMemoryAddDirs(assistantRow, pmMemoryDir, { roleMemoryDir, roleIds: [3, 9] }).addDirs).toEqual([]);
  });

  it("projects referenced PM shared/ files into role snapshots, keeps frozen copies immutable on resume, and keeps state/ statically denied", async () => {
    const db = openTestDb();
    let now = 2_000_000;
    const ledger = createLedger(db, {
      now: () => now,
      pmHomeRoot: join(dataDir, "pm-home"),
      personasDir: join(stateDir, "personas"),
      pmMemoryDir,
      roleMemoryDir,
      dataHome: dataDir,
      userHome: root,
    });
    try {
      const { pm, project, conversation } = ledger.createPm({ name: "阿青", persona: "- [rule] PM规则", folder: repo });
      ledger.putMemoryFile({ kind: "pm", pmId: pm.id }, "shared/ui-style.md", "STYLE_V1");
      ledger.putMemoryFile({ kind: "pm", pmId: pm.id }, "shared/unreferenced.md", "DO_NOT_PROJECT");

      const role = ledger.setWorkerRole({ kind: "user" }, project!.id, "前端", {
        summary: "处理界面改动",
        text: "- [index] 仅在改前端样式时读 shared:ui-style.md（后端不读）",
      }).role;

      const makeWorkerSession = (wid: number, sid: number, rev: number) => {
        const wConv = db.get<{ id: number }>(
          "INSERT INTO conversations (kind, pm_id, title, created_at) VALUES ('worker', ?, ?, ?) RETURNING id",
          pm.id,
          `W${wid}`,
          now,
        )!.id;
        db.run(
          `INSERT INTO workers (id, project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, readonly, workspace, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 't', 0, 'main', 'open', ?, ?)`,
          wid,
          project!.id,
          pm.id,
          conversation.id,
          wConv,
          `Worker ${wid}`,
          now,
          now,
        );
        db.run("INSERT INTO worker_role_assignments (worker_id, role_id, role_revision) VALUES (?, ?, ?)", wid, role.id, rev);
        db.run(
          `INSERT INTO agent_sessions (id, role, conversation_id, worker_id, vendor, vendor_session_id, cwd, add_dirs, status, created_at, updated_at)
           VALUES (?, 'worker', ?, ?, 'claude', ?, ?, '[]', 'idle', ?, ?)`,
          sid,
          wConv,
          wid,
          `00000000-0000-4000-8000-${String(sid).padStart(12, "0")}`,
          repo,
          now,
          now,
        );
      };

      const makePrepare = (memStore: SideChatMemoryStore) =>
        createLaunchPreparer({
          launchDir,
          dataDir,
          stateDir,
          pmMemoryDir,
          roleMemoryDir,
          homeDir,
          worktreesDir,
          osSandboxed: true,
          workerPlatform: "linux",
          getLaunchContext: (sid) => ledger.getLaunchContext(sid),
          tokens: { issue: (sid) => `tok-${sid}` },
          hubSock,
          hubBinDir: join(dataDir, "run", "bin"),
          sessionTmp: makeSessionTmp(),
          sideChatMemory: memStore,
          prepareOsSandbox: async () => {},
        });

      makeWorkerSession(20, 201, 1);
      const prepare = makePrepare(sideChatMemory);
      const turn1 = await prepare(sessionRow(201, 20));
      const snap1 = sideChatMemory.get(201)!;

      expect(readFileSync(join(snap1, "shared", "ui-style.md"), "utf8")).toBe("STYLE_V1");
      expect(existsSync(join(snap1, "shared", "unreferenced.md"))).toBe(false);

      // Sandbox still denies dataDir (including state/pm-memory) and only allows the single snapshot directory.
      const sb = seatbeltProfile(turn1.writeScope!);
      expect(sb).toContain(`(deny file-read* (subpath ${JSON.stringify(dataDir)}))`);
      expect(sb).toContain(`(allow file-read* (subpath ${JSON.stringify(snap1)}))`);
      expect(sb).not.toContain(JSON.stringify(pmMemoryDir));
      const bw = bwrapArgs({ command: "cli", args: [] }, turn1.writeScope!, { uid: 1000 });
      expect(bw).toContain(snap1);
      expect(bw).not.toContain(pmMemoryDir);

      // PM edits shared/ui-style.md to V2; resuming Worker 20 keeps V1 frozen and preserves launch fingerprint.
      ledger.putMemoryFile({ kind: "pm", pmId: pm.id }, "shared/ui-style.md", "STYLE_V2");
      const restartedStore = createSideChatMemoryStore({ ledgerFile: join(stateDir, "side-chat-memory.json"), tmpRoot: scmemTmpRoot });
      const prepareAfterEdit = makePrepare(restartedStore);
      const turn2 = await prepareAfterEdit(sessionRow(201, 20));
      expect(turn2.fingerprint).toBe(turn1.fingerprint);
      expect(readFileSync(join(snap1, "shared", "ui-style.md"), "utf8")).toBe("STYLE_V1");

      // A newly dispatched Worker gets V2.
      makeWorkerSession(21, 202, 1);
      await prepareAfterEdit(sessionRow(202, 21));
      const snap2 = restartedStore.get(202)!;
      expect(readFileSync(join(snap2, "shared", "ui-style.md"), "utf8")).toBe("STYLE_V2");
      expect(existsSync(join(snap2, "shared", "unreferenced.md"))).toBe(false);

      // If /tmp snapshot vanishes (OS reboot), rebuilding from pinned revision re-projects shared/ui-style.md cleanly.
      if (process.platform !== "win32") chmodSync(restartedStore.root, 0o700);
      rmSync(snap1, { recursive: true, force: true });
      const wipedStore = createSideChatMemoryStore({ ledgerFile: join(stateDir, "side-chat-memory.json"), tmpRoot: scmemTmpRoot });
      await makePrepare(wipedStore)(sessionRow(201, 20));
      const rebuilt1 = wipedStore.get(201)!;
      expect(readFileSync(join(rebuilt1, "shared", "ui-style.md"), "utf8")).toBe("STYLE_V2");
      expect(existsSync(join(rebuilt1, "shared", "unreferenced.md"))).toBe(false);
    } finally {
      ledger.close();
      db.close();
    }
  });

  it("same-project same-role worktree Workers share byte-identical System Prompts while receiving distinct snapshotDirs in User Msg 1 deliverySuffix tail only", async () => {
    const db = openTestDb();
    const now = 3_000_000;
    const ledger = createLedger(db, {
      now: () => now,
      pmHomeRoot: join(dataDir, "pm-home"),
      personasDir: join(stateDir, "personas"),
      pmMemoryDir,
      roleMemoryDir,
      roleMemoryDirOf: (sid) => sideChatMemory.get(sid),
      dataHome: dataDir,
      worktreesDir,
      userHome: root,
    });
    try {
      const { pm, project, conversation } = ledger.createPm({ name: "小林", persona: "- [rule] PM", folder: repo });
      const role = ledger.setWorkerRole(
        { kind: "user" },
        project!.id,
        "builder",
        { summary: "代码实现", text: "- [rule] 先写回归测试\n- [index] guide.md — 指南" },
      ).role;
      ledger.putMemoryFile({ kind: "role", roleId: role.id }, "guide.md", "GUIDE_V1");

      const wtA = join(worktreesDir, String(project!.id), "30");
      const wtB = join(worktreesDir, String(project!.id), "31");
      const wtPlain = join(worktreesDir, String(project!.id), "32");
      for (const wt of [wtA, wtB, wtPlain]) mkdirSync(wt, { recursive: true });

      const seedWorker = (wid: number, sid: number, wt: string, withRole: boolean) => {
        const wConv = db.get<{ id: number }>(
          "INSERT INTO conversations (kind, pm_id, title, created_at) VALUES ('worker', ?, ?, ?) RETURNING id",
          pm.id,
          `W${wid}`,
          now,
        )!.id;
        db.run(
          `INSERT INTO workers (id, project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, readonly, workspace, worktree_path, branch, base_commit, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 't', 0, 'worktree', ?, ?, 'deadbeef', 'open', ?, ?)`,
          wid,
          project!.id,
          pm.id,
          conversation.id,
          wConv,
          `Worker ${wid}`,
          wt,
          `hub/${wid}-w`,
          now,
          now,
        );
        if (withRole) {
          db.run("INSERT INTO worker_role_assignments (worker_id, role_id, role_revision) VALUES (?, ?, ?)", wid, role.id, 1);
        }
        db.run(
          `INSERT INTO agent_sessions (id, role, conversation_id, worker_id, vendor, vendor_session_id, cwd, add_dirs, status, created_at, updated_at)
           VALUES (?, 'worker', ?, ?, 'claude', ?, ?, '[]', 'idle', ?, ?)`,
          sid,
          wConv,
          wid,
          `00000000-0000-4000-8000-${String(sid).padStart(12, "0")}`,
          wt,
          now,
          now,
        );
        const turn1Id = db.get<{ id: number }>(
          `INSERT INTO messages (conversation_id, session_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
           VALUES (?, ?, ?, 'pm', 'text', ?, ?, 'queued', ?, ?) RETURNING id`,
          wConv,
          sid,
          wid,
          `first message for ${wid}`,
          taskDedupeKey(wid),
          now,
          now,
        )!.id;
        const turn2Id = db.get<{ id: number }>(
          `INSERT INTO messages (conversation_id, session_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
           VALUES (?, ?, ?, 'pm', 'text', ?, ?, 'queued', ?, ?) RETURNING id`,
          wConv,
          sid,
          wid,
          `follow-up for ${wid}`,
          `pm:worker:${wid}:followup`,
          now,
          now,
        )!.id;
        return { turn1Id, turn2Id };
      };

      const wA = seedWorker(30, 301, wtA, true);
      const wB = seedWorker(31, 302, wtB, true);
      const wPlain = seedWorker(32, 303, wtPlain, false);

      const prepare = createLaunchPreparer({
        launchDir,
        dataDir,
        stateDir,
        pmMemoryDir,
        roleMemoryDir,
        homeDir,
        worktreesDir,
        osSandboxed: true,
        workerPlatform: "linux",
        getLaunchContext: (sid) => ledger.getLaunchContext(sid),
        tokens: { issue: (sid) => `tok-${sid}` },
        hubSock,
        hubBinDir: join(dataDir, "run", "bin"),
        sessionTmp: makeSessionTmp(),
        sideChatMemory,
        prepareOsSandbox: async () => {},
      });

      const launchA = await prepare({ ...sessionRow(301, 30), cwd: wtA });
      const launchB = await prepare({ ...sessionRow(302, 31), cwd: wtB });
      await prepare({ ...sessionRow(303, 32), cwd: wtPlain });

      const snapA = sideChatMemory.get(301)!;
      const snapB = sideChatMemory.get(302)!;
      expect(snapA).not.toBe(snapB);
      expect(sideChatMemory.get(303)).toBeNull();

      const promptA = readFileSync(launchA.promptFile, "utf8");
      const promptB = readFileSync(launchB.promptFile, "utf8");
      expect(Buffer.from(promptA, "utf8").equals(Buffer.from(promptB, "utf8"))).toBe(true);
      expect(promptA).not.toContain(snapA);
      expect(promptA).not.toContain(wtA);
      expect(promptA).toContain("记忆目录（只读副本）：路径见开工消息末尾");
      expect(promptA).toContain("仅限在当前工作目录（路径见开工消息）与会话临时目录内写入");

      expect(ledger.deliverySuffix!(301, [wA.turn1Id]).text).toBe(workerRoleMemoryDirNote(snapA));
      expect(ledger.deliverySuffix!(302, [wB.turn1Id]).text).toBe(workerRoleMemoryDirNote(snapB));
      expect(ledger.deliverySuffix!(301, [wA.turn2Id]).text).toBe("");
      expect(ledger.deliverySuffix!(303, [wPlain.turn1Id]).text).toBe("");
    } finally {
      ledger.close();
      db.close();
    }
  });
});
