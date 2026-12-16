import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeFailure } from "../../shared/errors.ts";
import {
  AGENT_VENDORS,
  DriverError,
  EMPTY_TOKEN_USAGE,
  WIN32_MXC_UNAVAILABLE_PREFIX,
  buildReadonlyPolicy,
  bundledModelCatalog,
  dataDirReadScope,
  workerWriteScope,
  type AgentSessionRow,
  type AgentVendor,
  type Driver,
  type LaunchFiles,
  type SessionId,
  type SessionStore,
} from "../../shared/index.ts";
import { createAgyDriver } from "../../vendors/agy/driver.ts";
import { createClaudeDriver } from "../../vendors/claude/driver.ts";
import { createCodexDriver } from "../../vendors/codex/driver.ts";
import { createCursorDriver } from "../../vendors/cursor/driver.ts";
import { createDeepSeekDriver } from "../../vendors/deepseek/driver.ts";
import { createKimiDriver } from "../../vendors/kimi/driver.ts";
import { createOpenCodeDriver } from "../../vendors/opencode/driver.ts";
import { createPiDriver } from "../../vendors/pi/driver.ts";
import { createSessionTokens } from "../agent-api/tokens.ts";
import { turnFailed } from "../feishu/stream-cards.ts";
import type { FeishuContext } from "../feishu/context.ts";
import { createLaunchPreparer } from "../launch.ts";
import { createResolveFolder } from "../ledger/files.ts";
import { createLedger } from "../ledger/ledger.ts";
import { createRouterDispatcher } from "../router/dispatcher.ts";
import { createRouterSandboxGuard, prepareRouterSandboxLaunch } from "../router/sandbox.ts";
import { createRouterTurnPurposes, createRouterTurnRunner } from "../router/single-turn.ts";
import { createLocalTargetPort, createRouterTargetRegistry } from "../router/target-port.ts";
import { createSideChatMemoryStore } from "../side-chat-memory.ts";
import { createSessionStore, migrate, openDatabase, type Db } from "../store/index.ts";
import { workerContext } from "../test-helpers.ts";
import { triggerSandboxLaunch } from "../triggers/sandbox.ts";
import {
  checkReadonlyWorkerSandbox,
  kernelReadonlySandboxAvailable,
  readonlySandboxUnavailableMessage,
  vendorNeedsOuterReadonlySandbox,
} from "./kernel-readonly.ts";
import { MemorySessionStore } from "./test-helpers.ts";
import {
  BWRAP,
  FUSA_RUN_EXE,
  SANDBOX_EXEC,
  WORKER_NEEDS_OS_SANDBOX_MESSAGE,
  registerWin32MxcReadonlyProvider,
  resetOsSandboxCacheForTest,
  spawnInWriteScope,
  wrapInReadonlyOsSandbox,
  type ReadonlySandboxInput,
  type ScopedSpawn,
  type SpawnCommand,
} from "./write-scope.ts";

const BASE_CMD: SpawnCommand = { command: "/bin/agent", args: ["--flag", "1"] };
const RO_INPUT: ReadonlySandboxInput = {
  tmpDir: "/tmp/bellwood-ro-session",
  stateDir: "C:\\Users\\u\\.agent-hub\\state",
  protectedRoots: ["C:\\Users\\u\\.agent-hub"],
  writableDirs: [],
  writableFileRegexes: [],
  secretPaths: ["C:\\Users\\u\\.ssh"],
  secretGlobs: ["**/.env"],
};

const tempDirs: string[] = [];
const openDbs: Db[] = [];

afterEach(() => {
  resetOsSandboxCacheForTest();
  while (openDbs.length > 0) openDbs.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function createWin32LedgerFixture(opts: { osSandboxed?: () => boolean; readonlyKernelSandboxed?: () => boolean; gitRepo?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "fusa-win32-ro-ledger-"));
  tempDirs.push(root);
  const projectDir = join(root, "repo");
  const dataHome = join(root, "hub-data");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataHome, { recursive: true });
  if (opts.gitRepo) mkdirSync(join(projectDir, ".git"), { recursive: true });
  const db = openDatabase(":memory:");
  migrate(db);
  openDbs.push(db);
  const ledger = createLedger(db, {
    pmHomeRoot: join(dataHome, "pm-home"),
    dataHome,
    worktreesDir: join(dataHome, "worktrees"),
    userHome: root,
    resolveFolder: createResolveFolder({ dataHome, userHome: root }),
    workerPlatform: "win32",
    osSandboxed: opts.osSandboxed ?? (() => true),
    readonlyKernelSandboxed: opts.readonlyKernelSandboxed ?? (() => false),
  });
  const created = ledger.createPm({ name: "WinPM", vendor: "pi", persona: "" });
  const pmSessionId = created.sessionId;
  ledger.hubCall(pmSessionId, "project.create", { folder: projectDir, name: "Repo" });
  return { db, ledger, pmSessionId, projectDir, root };
}

describe("Windows strict read-only sandbox boundary (new and changed behavior)", () => {
  it("S6: wrapInReadonlyOsSandbox fails closed by default without MXC, and uses fusa-run.exe --worker readonly when allowWin32FusaFallback is true", () => {
    const strict = wrapInReadonlyOsSandbox(BASE_CMD, RO_INPUT, "win32", {
      available: true,
      disableWin32Mxc: true,
      stateDir: RO_INPUT.stateDir,
    });
    expect(strict).toEqual({ ...BASE_CMD, osSandboxed: false });
    expect("readonlyFallbackWarning" in strict).toBe(false);
    expect(strict.readonlyMode).toBeUndefined();

    const fallback = wrapInReadonlyOsSandbox(
      BASE_CMD,
      {
        ...RO_INPUT,
        dataDirScope: dataDirReadScope({
          dataDir: "C:\\Users\\u\\.agent-hub",
          launchDir: "C:\\Users\\u\\.agent-hub\\state\\launch\\42",
        }),
      },
      "win32",
      {
        available: true,
        disableWin32Mxc: true,
        allowWin32FusaFallback: true,
        stateDir: RO_INPUT.stateDir,
        winHelperPath: FUSA_RUN_EXE,
      },
    );
    expect(fallback.osSandboxed).toBe(true);
    expect(fallback.readonlyMode).toBe("fusa_fallback");
    expect(fallback.command).toBe(FUSA_RUN_EXE);
    expect(fallback.args).toEqual([
      "--sandbox",
      "worker",
      "--state-dir",
      RO_INPUT.stateDir,
      "--worker",
      "readonly",
      "--reader",
      "42",
      "--",
      BASE_CMD.command,
      ...BASE_CMD.args,
    ]);

    const noHelper = wrapInReadonlyOsSandbox(BASE_CMD, RO_INPUT, "win32", {
      available: false,
      disableWin32Mxc: true,
      allowWin32FusaFallback: true,
      stateDir: RO_INPUT.stateDir,
    });
    expect(noHelper).toEqual({ ...BASE_CMD, osSandboxed: false });
  });

  it("S10: throwing MXC availability probe fails closed with osSandboxed: false", () => {
    registerWin32MxcReadonlyProvider({
      available: () => {
        throw new Error("mxc native probe crashed");
      },
      wrapReadonly: () => {
        throw new Error("must not be called");
      },
    });
    const result = wrapInReadonlyOsSandbox(BASE_CMD, RO_INPUT, "win32", { available: true });
    expect(result).toEqual({ ...BASE_CMD, osSandboxed: false });
  });

  it("S11: vendorNeedsOuterReadonlySandbox covers all 8 registered vendors across macOS, Linux, and Windows", () => {
    const expected: Record<AgentVendor, { darwin: boolean; linux: boolean; win32: boolean }> = {
      codex: { darwin: false, linux: false, win32: true },
      claude: { darwin: false, linux: false, win32: true },
      agy: { darwin: true, linux: true, win32: true },
      cursor: { darwin: true, linux: true, win32: true },
      deepseek: { darwin: true, linux: true, win32: true },
      kimi: { darwin: true, linux: true, win32: true },
      opencode: { darwin: true, linux: true, win32: true },
      pi: { darwin: true, linux: true, win32: true },
    };
    expect(Object.keys(expected).sort()).toEqual([...AGENT_VENDORS].sort());
    for (const vendor of AGENT_VENDORS) {
      expect(vendorNeedsOuterReadonlySandbox(vendor, "darwin"), `${vendor} darwin`).toBe(expected[vendor].darwin);
      expect(vendorNeedsOuterReadonlySandbox(vendor, "linux"), `${vendor} linux`).toBe(expected[vendor].linux);
      expect(vendorNeedsOuterReadonlySandbox(vendor, "win32"), `${vendor} win32`).toBe(expected[vendor].win32);
    }
  });

  it("S6 & S11: checkReadonlyWorkerSandbox returns win32_fusa_fallback on win32 without MXC when fusa-run.exe is available, fails closed when unavailable, and keeps codex/claude native on macOS/Linux", () => {
    for (const platform of ["darwin", "linux"] as const) {
      for (const nativeVendor of ["codex", "claude"] as const) {
        expect(
          checkReadonlyWorkerSandbox({
            vendor: nativeVendor,
            platform,
            osSandboxed: true,
            readonlyKernelSandboxed: false,
          }),
        ).toEqual({ ok: true, enforcement: "vendor_native" });
      }
    }

    for (const vendor of AGENT_VENDORS) {
      const fallback = checkReadonlyWorkerSandbox({
        vendor,
        platform: "win32",
        osSandboxed: true,
        readonlyKernelSandboxed: false,
      });
      expect(fallback, `${vendor} falls back to fusa-run.exe when MXC is unavailable`).toEqual({
        ok: true,
        enforcement: "win32_fusa_fallback",
      });

      const noFusa = checkReadonlyWorkerSandbox({
        vendor,
        platform: "win32",
        osSandboxed: false,
        readonlyKernelSandboxed: false,
      });
      expect(noFusa, `${vendor} fails closed when both MXC and fusa-run.exe are unavailable`).toEqual({
        ok: false,
        code: "sandbox_unavailable",
        message: WORKER_NEEDS_OS_SANDBOX_MESSAGE,
      });

      const withMxc = checkReadonlyWorkerSandbox({
        vendor,
        platform: "win32",
        osSandboxed: true,
        readonlyKernelSandboxed: true,
      });
      expect(withMxc).toEqual({ ok: true, enforcement: "outer_os_sandbox" });
    }

    const noSandbox = checkReadonlyWorkerSandbox({
      vendor: "pi",
      platform: "linux",
      osSandboxed: false,
      readonlyKernelSandboxed: false,
    });
    expect(noSandbox).toEqual({
      ok: false,
      code: "sandbox_unavailable",
      message: WORKER_NEEDS_OS_SANDBOX_MESSAGE,
    });
  });

  it("S6 & S13: readonlySandboxUnavailableMessage gives precise Windows MXC guidance when strict and general OS sandbox guidance for fusaFallback or non-Windows", () => {
    const winMsg = readonlySandboxUnavailableMessage("win32");
    expect(winMsg).toContain(WIN32_MXC_UNAVAILABLE_PREFIX);
    expect(winMsg).not.toMatch(/codex/iu);
    expect(readonlySandboxUnavailableMessage("win32", { fusaFallback: true })).toBe(WORKER_NEEDS_OS_SANDBOX_MESSAGE);
    expect(readonlySandboxUnavailableMessage("linux")).toBe(WORKER_NEEDS_OS_SANDBOX_MESSAGE);
    expect(readonlySandboxUnavailableMessage("darwin")).toBe(WORKER_NEEDS_OS_SANDBOX_MESSAGE);
  });

  it("S5 & S6: ledger worker.start uses disposable detached worktree on Git repos and main on --no-worktree/non-Git under win32 fusa_fallback, and refuses when fusa-run.exe is missing", () => {
    let fusaReady = true;
    const { db, ledger, pmSessionId } = createWin32LedgerFixture({
      osSandboxed: () => fusaReady,
      readonlyKernelSandboxed: () => false,
      gitRepo: true,
    });

    for (const vendor of ["pi", "claude", "codex"] as const) {
      const started = ledger.hubCall(
        pmSessionId,
        "worker.start",
        {
          title: `${vendor} readonly detached`,
          task: "Inspect the repository",
          vendor,
          readonly: true,
        },
        { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
      );
      const workerId = (started as { data: { worker: { id: number } } }).data.worker.id;
      const row = db.get<{ workspace: string; branch: string | null; readonly: number; review_json: string | null }>(
        "SELECT workspace, branch, readonly, review_json FROM workers WHERE id = ?",
        workerId,
      );
      expect(row, vendor).toEqual({ workspace: "worktree", branch: null, readonly: 1, review_json: null });
      const task = ledger.getWorktreeTask(workerId);
      expect(task?.checkout, vendor).toEqual({ kind: "detached" });

      const shown = ledger.hubCall(pmSessionId, "worker.show", { workerId });
      expect(shown.text, `${vendor} worker.show`).not.toContain("null");
      expect(shown.text, `${vendor} worker.show`).toContain("只读临时 worktree");
      const listed = ledger.hubCall(pmSessionId, "worker.list", {});
      expect(listed.text, `${vendor} worker.list`).not.toContain("null");
      const convView = ledger.snapshot().conversations.find((c) => c.workerId === workerId);
      expect(convView?.workerWorkspace, `${vendor} snapshot workerWorkspace`).toBe("worktree");

      const ended = ledger.hubCall(pmSessionId, "worker.end", { workerId });
      expect(ended.text, `${vendor} worker.end`).not.toContain("null");
      expect(ended.text, `${vendor} worker.end`).toContain("只读临时目录");
      expect(ended.text, `${vendor} worker.end`).toContain("会自动删掉");
    }

    const noWt = ledger.hubCall(pmSessionId, "worker.start", {
      title: "readonly no worktree",
      task: "Inspect in main",
      vendor: "codex",
      readonly: true,
      noWorktree: true,
    });
    const noWtId = (noWt as { data: { worker: { id: number } } }).data.worker.id;
    expect(db.get("SELECT workspace, branch, readonly FROM workers WHERE id = ?", noWtId)).toEqual({
      workspace: "main",
      branch: null,
      readonly: 1,
    });

    fusaReady = false;
    for (const vendor of ["pi", "claude", "codex"] as const) {
      expect(() =>
        ledger.hubCall(pmSessionId, "worker.start", {
          title: `${vendor} readonly blocked`,
          task: "Inspect the repository",
          vendor,
          readonly: true,
          noWorktree: true,
        }),
      ).toThrow(/OS 沙箱起不来/u);
    }
  });

  it("S5: Task Graph readonly step under win32 fusa_fallback never inherits an upstream writable worktree and uses a fresh detached worktree; refuses when fusa-run.exe is missing", () => {
    let fusaReady = true;
    const { db, ledger, pmSessionId } = createWin32LedgerFixture({
      osSandboxed: () => fusaReady,
      readonlyKernelSandboxed: () => false,
      gitRepo: true,
    });
    const created = ledger.hubCall(
      pmSessionId,
      "graph.create",
      {
        title: "Win32 fallback detached audit graph",
        specJson: JSON.stringify({
          goal: "Build a feature then run a read-only audit without inheriting the writable worktree",
          steps: [
            { key: "build", title: "Build change", brief: "Implement feature", vendor: "codex", readonly: false },
            { key: "audit", title: "Audit change", brief: "Inspect diff read-only", vendor: "pi", readonly: true },
          ],
        }),
      },
      { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
    );
    const graph = (created as { data: { graph: { id: number; nodes: Array<{ key: string; activeWorkerId: number | null }> } } }).data.graph;
    const buildWorkerId = graph.nodes.find((n) => n.key === "build")!.activeWorkerId!;
    ledger.onWorktreeCreated(buildWorkerId, "base123");
    const buildRow = db.get<{ branch: string | null; worktree_path: string | null }>(
      "SELECT branch, worktree_path FROM workers WHERE id = ?",
      buildWorkerId,
    )!;
    ledger.hubCall(pmSessionId, "worker.end", { workerId: buildWorkerId });
    const afterDone = ledger.hubCall(
      pmSessionId,
      "graph.done",
      {
        graphId: graph.id,
        nodeKey: "build",
        summary: "build finished",
      },
      { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
    ).data.graph;
    const auditWorkerId = afterDone.nodes.find((n) => n.key === "audit")!.activeWorkerId!;
    const auditRow = db.get<{ workspace: string; branch: string | null; worktree_path: string | null; readonly: number; review_json: string | null }>(
      "SELECT workspace, branch, worktree_path, readonly, review_json FROM workers WHERE id = ?",
      auditWorkerId,
    )!;
    expect(auditRow.workspace).toBe("worktree");
    expect(auditRow.branch).toBeNull();
    expect(auditRow.readonly).toBe(1);
    expect(auditRow.review_json).toBeNull();
    expect(auditRow.worktree_path).not.toBe(buildRow.worktree_path);
    expect(ledger.getWorktreeTask(auditWorkerId)?.checkout).toEqual({
      kind: "detached",
      ...(buildRow.branch ? { base: buildRow.branch } : {}),
    });

    fusaReady = false;
    for (const vendor of ["pi", "codex"] as const) {
      expect(() =>
        ledger.hubCall(pmSessionId, "graph.create", {
          title: `Readonly audit graph (${vendor})`,
          specJson: JSON.stringify({
            goal: "Run a read-only audit step without any OS sandbox",
            steps: [
              {
                key: "audit",
                title: "Audit repo",
                brief: "Inspect repository files without editing",
                vendor,
                readonly: true,
              },
            ],
          }),
        }),
      ).toThrow(/OS 沙箱起不来/u);
    }
  });

  it("S5: queued readonly step created while fusa-run.exe is available fails closed if OS sandbox disappears before auto-dispatch, and starts once it returns", () => {
    let fusaReady = true;
    const { ledger, pmSessionId } = createWin32LedgerFixture({
      osSandboxed: () => fusaReady,
      readonlyKernelSandboxed: () => false,
    });

    const created = ledger.hubCall(pmSessionId, "graph.create", {
      title: "Dynamic OS sandbox switch graph",
      specJson: JSON.stringify({
        goal: "Queue a readonly step behind an active step and toggle fusa-run.exe before dispatch",
        steps: [
          {
            key: "prep",
            title: "Prep inputs",
            brief: "Prepare context with Codex readonly worker",
            vendor: "codex",
            readonly: true,
          },
          {
            key: "audit",
            title: "Audit repo",
            brief: "Inspect repository with Pi readonly worker",
            vendor: "pi",
            readonly: true,
          },
        ],
      }),
    });
    expect("data" in created && created.data).toBeTruthy();
    const graph = (created as { data: { graph: { id: number; nodes: Array<{ key: string; status: string; activeWorkerId: number | null; workerIds: number[]; waitingFor: string | null }> } } }).data.graph;
    const prepNode = graph.nodes.find((n) => n.key === "prep")!;
    const auditBefore = graph.nodes.find((n) => n.key === "audit")!;
    expect(prepNode.status).toBe("running");
    expect(prepNode.activeWorkerId).not.toBeNull();
    expect(auditBefore.status).toBe("pending");
    expect(auditBefore.workerIds).toEqual([]);

    fusaReady = false;
    ledger.hubCall(pmSessionId, "worker.end", { workerId: prepNode.activeWorkerId! });
    const doneRes = ledger.hubCall(pmSessionId, "graph.done", {
      nodeKey: "prep",
      graphId: graph.id,
      summary: "prep finished",
    });
    expect("text" in doneRes && doneRes.text).toMatch(/OS 沙箱起不来/u);
    const afterDone = (doneRes as { data: { graph: { nodes: Array<{ key: string; status: string; activeWorkerId: number | null; workerIds: number[]; waitingFor: string | null }> } } }).data.graph;
    const auditAfter = afterDone.nodes.find((n) => n.key === "audit")!;
    expect(auditAfter.status).toBe("waiting");
    expect(auditAfter.waitingFor).toBe("pm");
    expect(auditAfter.activeWorkerId).toBeNull();
    expect(auditAfter.workerIds).toEqual([]);

    expect(() =>
      ledger.hubCall(pmSessionId, "worker.start", {
        node: "audit",
        graphId: graph.id,
      }),
    ).toThrow(/OS 沙箱起不来/u);

    fusaReady = true;
    const started = ledger.hubCall(pmSessionId, "worker.start", {
      node: "audit",
      graphId: graph.id,
    });
    expect("data" in started && started.data).toBeTruthy();
  });

  it("S5: graph.done starts the queued readonly step when MXC recovers while its dependency runs", () => {
    let mxcReady = true;
    const readonlyKernelSandboxed = vi.fn(() => mxcReady);
    const { db, ledger, pmSessionId } = createWin32LedgerFixture({ readonlyKernelSandboxed });
    const { graph } = ledger.hubCall(pmSessionId, "graph.create", {
      title: "MXC recovery graph",
      specJson: JSON.stringify({
        goal: "Run a readonly audit after preparing its inputs",
        steps: [
          { key: "prep", title: "Prep inputs", brief: "Prepare the audit inputs", vendor: "codex", readonly: true },
          { key: "audit", title: "Audit repo", brief: "Inspect the repository", vendor: "pi", readonly: true },
        ],
      }),
    }).data;
    const prep = graph.nodes.find((node) => node.key === "prep")!;
    expect(prep.status).toBe("running");
    expect(prep.activeWorkerId).not.toBeNull();

    mxcReady = false;
    const duringOutage = ledger.hubCall(pmSessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(duringOutage.nodes.find((node) => node.key === "prep")?.status).toBe("running");
    expect(duringOutage.nodes.find((node) => node.key === "audit")).toMatchObject({
      status: "pending",
      activeWorkerId: null,
      workerIds: [],
    });

    mxcReady = true;
    ledger.hubCall(pmSessionId, "worker.end", { workerId: prep.activeWorkerId! });
    readonlyKernelSandboxed.mockClear();
    const afterDone = ledger.hubCall(pmSessionId, "graph.done", {
      graphId: graph.id,
      nodeKey: "prep",
      summary: "Prep finished",
    }).data.graph;
    expect(afterDone.nodes.find((node) => node.key === "prep")?.status).toBe("done");
    const audit = afterDone.nodes.find((node) => node.key === "audit")!;
    expect(audit.status).toBe("running");
    expect(audit.activeWorkerId).toEqual(expect.any(Number));
    expect(audit.activeWorkerId).not.toBe(prep.activeWorkerId);
    expect(audit.workerIds).toEqual([audit.activeWorkerId]);
    expect(db.get("SELECT title, readonly, status FROM workers WHERE id = ?", audit.activeWorkerId)).toEqual({
      title: "Audit repo",
      readonly: 1,
      status: "open",
    });
    expect(readonlyKernelSandboxed).toHaveReturnedWith(true);
  });
});

describe("Windows strict read-only sandbox boundary (unchanged-rule regressions)", () => {
  it("S6 regression: Win32 wrapInReadonlyOsSandbox uses MXC when provider is available", () => {
    registerWin32MxcReadonlyProvider({
      available: () => true,
      wrapReadonly: (base, input) => ({
        command: "node.exe",
        args: ["mxc-runner.ts", "--tmp", input.tmpDir, "--", base.command, ...base.args],
      }),
    });
    const wrapped = wrapInReadonlyOsSandbox(BASE_CMD, RO_INPUT, "win32", { available: true });
    expect(wrapped).toEqual({
      command: "node.exe",
      args: ["mxc-runner.ts", "--tmp", RO_INPUT.tmpDir, "--", BASE_CMD.command, ...BASE_CMD.args],
      osSandboxed: true,
      readonlyMode: "mxc",
    });
  });

  it("S12 regression: macOS wraps in sandbox-exec, Linux wraps in bwrap or fails closed, and kernelReadonlySandboxAvailable is false on win32 without MXC", () => {
    const mac = wrapInReadonlyOsSandbox(BASE_CMD, RO_INPUT, "darwin", { available: true });
    expect(mac.osSandboxed).toBe(true);
    expect(mac.command).toBe(SANDBOX_EXEC);

    const linuxUnavailable = wrapInReadonlyOsSandbox(BASE_CMD, RO_INPUT, "linux", { available: false });
    expect(linuxUnavailable).toEqual({ ...BASE_CMD, osSandboxed: false });

    const linuxAvailable = wrapInReadonlyOsSandbox(BASE_CMD, RO_INPUT, "linux", {
      available: true,
      uid: 1000,
      exists: () => false,
    });
    expect(linuxAvailable.osSandboxed).toBe(true);
    expect(linuxAvailable.command).toBe(BWRAP);

    expect(kernelReadonlySandboxAvailable("win32", { available: true, disableWin32Mxc: true })).toBe(false);
  });

  it("S7 regression: triggerSandboxLaunch refuses Windows launches when MXC is unavailable", async () => {
    const root = mkdtempSync(join(tmpdir(), "fusa-trigger-win32-"));
    tempDirs.push(root);
    const launch = await triggerSandboxLaunch(
      {
        dataDir: join(root, "data"),
        stateDir: join(root, "data", "state"),
        tagNonce: "nonce",
        platform: "win32",
        homeDir: root,
        wrap: { disableWin32Mxc: true },
      },
      { command: "echo ok", cwd: root },
      join(root, "tmp"),
    );
    expect(launch).toBeNull();
  });
});

async function withIsolatedHome<T>(homeDir: string, fn: () => Promise<T>): Promise<T> {
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  try {
    return await fn();
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  }
}

interface RealDriverFixtureInput {
  homeDir: string;
  executablePath: string;
  platform: NodeJS.Platform;
  store: SessionStore;
  prepareLaunch: (session: AgentSessionRow) => Promise<LaunchFiles>;
  readonlySpawn: (base: SpawnCommand, input: ReadonlySandboxInput) => ScopedSpawn;
  env: Record<string, string>;
}

const REAL_DRIVER_FACTORIES: Record<AgentVendor, (input: RealDriverFixtureInput) => Driver> = {
  claude: (i) =>
    createClaudeDriver({
      executablePath: i.executablePath,
      store: i.store,
      prepareLaunch: i.prepareLaunch,
      readonlySpawn: i.readonlySpawn,
      platform: i.platform,
      env: i.env,
      log: () => {},
    }),
  codex: (i) =>
    createCodexDriver({
      executablePath: i.executablePath,
      homeDir: i.homeDir,
      store: i.store,
      prepareLaunch: i.prepareLaunch,
      readonlySpawn: i.readonlySpawn,
      platform: i.platform,
      env: i.env,
      log: () => {},
    }),
  pi: (i) =>
    createPiDriver({
      executablePath: i.executablePath,
      homeDir: i.homeDir,
      store: i.store,
      prepareLaunch: i.prepareLaunch,
      readonlySpawn: i.readonlySpawn,
      platform: i.platform,
      env: i.env,
      log: () => {},
    }),
  agy: (i) =>
    createAgyDriver({
      executablePath: i.executablePath,
      homeDir: i.homeDir,
      store: i.store,
      prepareLaunch: i.prepareLaunch,
      readonlySpawn: i.readonlySpawn,
      platform: i.platform,
      env: i.env,
      log: () => {},
    }),
  cursor: (i) =>
    createCursorDriver({
      executablePath: i.executablePath,
      store: i.store,
      prepareLaunch: i.prepareLaunch,
      readonlySpawn: i.readonlySpawn,
      platform: i.platform,
      env: i.env,
      log: () => {},
    }),
  deepseek: (i) =>
    createDeepSeekDriver({
      executablePath: i.executablePath,
      store: i.store,
      prepareLaunch: i.prepareLaunch,
      readonlySpawn: i.readonlySpawn,
      platform: i.platform,
      env: i.env,
      log: () => {},
    }),
  kimi: (i) =>
    createKimiDriver({
      executablePath: i.executablePath,
      store: i.store,
      prepareLaunch: i.prepareLaunch,
      readonlySpawn: i.readonlySpawn,
      platform: i.platform,
      env: i.env,
      log: () => {},
    }),
  opencode: (i) =>
    createOpenCodeDriver({
      executablePath: i.executablePath,
      store: i.store,
      prepareLaunch: i.prepareLaunch,
      readonlySpawn: i.readonlySpawn,
      platform: i.platform,
      env: i.env,
      log: () => {},
    }),
};

describe("Cross-layer end-to-end contract: real drivers and Router -> describeFailure -> user-visible text (all 8 vendors)", () => {
  it("preserves real readonly sandbox rejection through describeFailure across all 8 real vendor drivers without degrading to 没能启动 or 出错了", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "fusa-8vendor-e2e-")));
    tempDirs.push(root);
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    const launchDir = join(root, "launch");
    const projectDir = join(root, "repo");
    const dshHome = join(homeDir, ".deepseek");
    const kimiHome = join(homeDir, ".kimi-code");
    for (const d of [homeDir, stateDir, launchDir, projectDir, join(dshHome, "profiles", "acp"), kimiHome]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(dshHome, "profiles", "acp", "package.json"), "{}");
    const promptFile = join(launchDir, "prompt.md");
    writeFileSync(promptFile, "只读审查提示词");
    const policy = buildReadonlyPolicy({ homeDir, stateDir });

    await withIsolatedHome(homeDir, async () => {
      let sid = 700;
      for (const vendor of AGENT_VENDORS) {
        sid++;
        const tmpSessionDir = join(root, `tmp-${vendor}`);
        mkdirSync(tmpSessionDir, { recursive: true });
        const store = new MemorySessionStore();
        const row: AgentSessionRow = {
          id: sid as SessionId,
          role: "worker",
          conversationId: sid,
          pmId: null,
          workerId: sid,
          vendor,
          vendorSessionId: "",
          cwd: projectDir,
          addDirs: [],
          model: null,
          effort: null,
          status: "idle",
          pid: null,
          generation: 1,
          hasCompletedTurn: false,
          lastEventAt: null,
          rateLimit: null,
          usage: EMPTY_TOKEN_USAGE,
          createdAt: 1,
          updatedAt: 1,
        };
        store.add(row);

        const driver = REAL_DRIVER_FACTORIES[vendor]({
          homeDir,
          executablePath: join(root, `nonexistent-${vendor}`),
          platform: "win32",
          store,
          prepareLaunch: async () => ({
            promptFile,
            env: {},
            fingerprint: `fp-${vendor}`,
            readonly: policy,
            tmpDir: tmpSessionDir,
          }),
          readonlySpawn: (cmd, input) =>
            wrapInReadonlyOsSandbox(cmd, input, "win32", {
              available: false,
              disableWin32Mxc: true,
              allowWin32FusaFallback: true,
            }),
          env: { HOME: homeDir, USERPROFILE: homeDir, DEEPSEEK_HOME: dshHome, KIMI_CODE_HOME: kimiHome },
        });
        try {
          const thrown = await driver
            .send(row.id, { messageIds: [1], source: "user", text: "只读检查" })
            .then(() => null, (err: unknown) => err);
          expect(thrown, vendor).toBeInstanceOf(DriverError);
          const driverErr = thrown as DriverError;
          expect(driverErr.code, vendor).toBe("sandbox_unavailable");
          expect(driverErr.retryable, vendor).toBe(false);
          expect(driverErr.vendor, vendor).toBe(vendor);
          for (const unknown of [undefined, "raw"] as const) {
            const described = describeFailure(driverErr.message, { vendor, ...(unknown ? { unknown } : {}) });
            expect(described, `${vendor} (${unknown ?? "default"})`).toEqual({
              kind: "sandbox",
              text: WORKER_NEEDS_OS_SANDBOX_MESSAGE,
              raw: driverErr.message,
            });
            expect(described.text, vendor).not.toContain("没能启动");
            expect(described.text, vendor).not.toContain("@设备名/项目名");
          }
        } finally {
          await driver.shutdown();
        }

        if (vendorNeedsOuterReadonlySandbox(vendor, "linux")) {
          const linuxDriver = REAL_DRIVER_FACTORIES[vendor]({
            homeDir,
            executablePath: join(root, `nonexistent-${vendor}`),
            platform: "linux",
            store,
            prepareLaunch: async () => ({
              promptFile,
              env: {},
              fingerprint: `fp-linux-${vendor}`,
              readonly: policy,
              tmpDir: tmpSessionDir,
            }),
            readonlySpawn: (cmd, input) => wrapInReadonlyOsSandbox(cmd, input, "linux", { available: false }),
            env: { HOME: homeDir, USERPROFILE: homeDir, DEEPSEEK_HOME: dshHome, KIMI_CODE_HOME: kimiHome },
          });
          try {
            const thrown = await linuxDriver
              .send(row.id, { messageIds: [2], source: "user", text: "只读检查" })
              .then(() => null, (err: unknown) => err);
            expect(thrown, `${vendor} linux`).toBeInstanceOf(DriverError);
            const driverErr = thrown as DriverError;
            expect(driverErr.code, `${vendor} linux`).toBe("sandbox_unavailable");
            expect(driverErr.retryable, `${vendor} linux`).toBe(false);
            expect(describeFailure(driverErr.message, { vendor }), `${vendor} linux`).toEqual({
              kind: "sandbox",
              text: WORKER_NEEDS_OS_SANDBOX_MESSAGE,
              raw: driverErr.message,
            });
          } finally {
            await linuxDriver.shutdown();
          }
        }
      }
    });
  });

  it("launches Router Track B and catalog unsandboxed on Windows without MXC across all vendors while keeping Track A working", async () => {
    const { db, ledger, root } = createWin32LedgerFixture({
      osSandboxed: () => true,
      readonlyKernelSandboxed: () => false,
    });
    const homeDir = join(root, "home");
    const stateDir = join(root, "hub-data", "state");
    const launchDir = join(stateDir, "launch");
    const tmpDir = join(root, "router-tmp");
    for (const d of [homeDir, stateDir, launchDir, tmpDir]) mkdirSync(d, { recursive: true });

    const tokens = createSessionTokens();
    const purposes = createRouterTurnPurposes();
    const store = createSessionStore(db);
    const sandboxGuard = createRouterSandboxGuard();
    const targetRegistry = createRouterTargetRegistry({
      localPort: createLocalTargetPort({ deviceId: "self-dev", deviceName: "WinPC", ledger }),
      uploadsDir: root,
    });

    const dshHome = join(homeDir, ".deepseek");
    const kimiHome = join(homeDir, ".kimi-code");
    for (const d of [join(dshHome, "profiles", "acp"), kimiHome]) mkdirSync(d, { recursive: true });
    writeFileSync(join(dshHome, "profiles", "acp", "package.json"), "{}");

    await withIsolatedHome(homeDir, async () => {
      for (const vendor of AGENT_VENDORS) {
        ledger.updateRouterSettings({ vendor, model: null, effort: null });
        let readonlySpawnCalled = false;
        const preparedLaunches: Array<{ purpose: string; readonly: unknown; writeScope: unknown; autoMemory: string | undefined }> = [];
        const driver = REAL_DRIVER_FACTORIES[vendor]({
          homeDir,
          executablePath: join(root, `nonexistent-${vendor}`),
          platform: "win32",
          store,
          prepareLaunch: async (session) => {
            const purpose = purposes.of(session.id);
            const files = prepareRouterSandboxLaunch(session, {
              launchDir,
              stateDir,
              platform: "win32",
              tokens,
              hubSock: join(root, "hub.sock"),
              hubBinDir: join(root, "bin"),
              basePath: "",
              purpose,
              tmpDir,
            });
            preparedLaunches.push({
              purpose,
              readonly: files.readonly,
              writeScope: files.writeScope,
              autoMemory: files.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY,
            });
            return files;
          },
          readonlySpawn: (cmd, input) => {
            readonlySpawnCalled = true;
            return wrapInReadonlyOsSandbox(cmd, input, "win32", { disableWin32Mxc: true });
          },
          env: { HOME: homeDir, USERPROFILE: homeDir, DEEPSEEK_HOME: dshHome, KIMI_CODE_HOME: kimiHome },
        });
        const runTurn = createRouterTurnRunner({
          ledger,
          driver,
          tokens,
          purposes,
          stateDir,
          launchDir,
          cleanupGraceMs: 50,
        });
        const dispatcher = createRouterDispatcher({
          ledger,
          runTurn,
          sandboxGuard,
          targetRegistry,
          models: {
            list: async () => [{ ...bundledModelCatalog(vendor), availability: "available" }],
          },
          resolveAttachment: () => null,
        });
        try {
          const trackB = await dispatcher.submitCommand({ clientId: `mxc-b-${vendor}`, text: "帮我看下项目进度" });
          expect(trackB.plan?.errorRaw ?? "", vendor).not.toContain("win32_mxc_unavailable");
          expect(trackB.error ?? "", vendor).not.toContain("MXC");

          const catalog = await runTurn({
            purpose: "catalog",
            vendor,
            model: bundledModelCatalog(vendor).models[0]?.id ?? "default",
            effort: "low",
            text: "catalog",
            timeoutMs: 1_000,
          });
          if (!catalog.ok) {
            expect(catalog.errorRaw ?? "", vendor).not.toContain("win32_mxc_unavailable");
            expect(catalog.error, vendor).not.toContain("MXC");
          }

          expect(readonlySpawnCalled, vendor).toBe(false);
          expect(preparedLaunches, vendor).toEqual([
            { purpose: "dispatch", readonly: undefined, writeScope: undefined, autoMemory: "1" },
            { purpose: "catalog", readonly: undefined, writeScope: undefined, autoMemory: "1" },
          ]);

          const trackA = await dispatcher.submitCommand({ clientId: `mxc-a-${vendor}`, text: "@本机/Repo 继续干活" });
          expect(trackA.status, vendor).toBe("dispatched");
        } finally {
          await dispatcher.close();
          await driver.shutdown();
        }
      }
    });
  });

  it("preserves side chat OS sandbox rejection through createLaunchPreparer -> real driver -> describeFailure and Feishu turnFailed without leaking Router guidance", async () => {
    const { db, ledger, pmSessionId, projectDir, root } = createWin32LedgerFixture({
      osSandboxed: () => false,
      readonlyKernelSandboxed: () => false,
    });
    const dataDir = join(root, "hub-data");
    const stateDir = join(dataDir, "state");
    const launchDir = join(stateDir, "launch");
    const homeDir = join(root, "home");
    const tmpDir = join(root, "sc-tmp");
    for (const d of [stateDir, launchDir, homeDir, tmpDir]) mkdirSync(d, { recursive: true });
    const snap = ledger.snapshot();
    const pm = snap.pms[0]!;
    const project = snap.projects[0]!;
    const sideChatMemory = createSideChatMemoryStore({ ledgerFile: join(stateDir, "side-chat-memory.json"), tmpRoot: join(root, "sc-mem") });

    const baseCtx = workerContext({ readonly: true, workspace: "main", branch: null, worktreePath: null });
    const prepare = createLaunchPreparer({
      launchDir,
      dataDir,
      stateDir,
      homeDir,
      worktreesDir: join(dataDir, "worktrees"),
      osSandboxed: false,
      workerPlatform: "win32",
      getLaunchContext: (sessionId) => ({
        ...baseCtx,
        sessionId,
        vendor: "agy",
        pm: { id: pm.id, name: pm.name, vendor: pm.vendor, persona: "" },
        project: { id: project.id, name: project.name, mainFolder: projectDir, otherFolders: [], description: null },
        worker: { ...baseCtx.worker!, id: 901, kind: "side_chat", readonly: true, workspace: "main", worktreePath: null, branch: null },
      }),
      tokens: createSessionTokens(),
      hubSock: join(root, "hub.sock"),
      hubBinDir: join(root, "bin"),
      sessionTmp: { allocate: () => tmpDir },
      sideChatMemory,
      prepareOsSandbox: async () => {},
    });

    const store = new MemorySessionStore();
    const row: AgentSessionRow = {
      id: 901 as SessionId,
      role: "worker",
      conversationId: 901,
      pmId: null,
      workerId: 901,
      vendor: "agy",
      vendorSessionId: "",
      cwd: projectDir,
      addDirs: [],
      model: null,
      effort: null,
      status: "idle",
      pid: null,
      generation: 1,
      hasCompletedTurn: false,
      lastEventAt: null,
      rateLimit: null,
      usage: EMPTY_TOKEN_USAGE,
      createdAt: 1,
      updatedAt: 1,
    };
    store.add(row);
    const driver = createAgyDriver({
      executablePath: join(root, "nonexistent-agy"),
      homeDir,
      platform: "win32",
      store,
      prepareLaunch: prepare,
      readonlySpawn: (cmd) => ({ ...cmd, osSandboxed: false }),
      log: () => {},
    });
    try {
      const thrown = await driver
        .send(row.id, { messageIds: [1], source: "user", text: "侧聊问题" })
        .then(() => null, (err: unknown) => err);
      expect(thrown).toBeInstanceOf(DriverError);
      const driverErr = thrown as DriverError;
      expect(driverErr.code).toBe("sandbox_unavailable");
      expect(driverErr.retryable).toBe(false);
      expect(driverErr.vendor).toBe("agy");
      const raw = driverErr.message;
      expect(raw).not.toContain("prepareLaunch failed");
      const described = describeFailure(raw, { vendor: "agy" });
      expect(described).toEqual({ kind: "sandbox", text: WORKER_NEEDS_OS_SANDBOX_MESSAGE, raw });
      expect(described.text).not.toContain("@设备名/项目名");

      const feishuEv = turnFailed(
        { db, activeTurns: new Set() } as unknown as FeishuContext,
        {
          id: 1,
          conversationId: 1,
          sessionId: pmSessionId,
          workerId: null,
          sender: "user",
          kind: "text",
          text: "侧聊问题",
          collapsed: false,
          status: "failed",
          failureReason: raw,
          dedupeKey: "m-1",
          createdAt: 1,
          updatedAt: 2,
          meta: null,
        },
      );
      expect(feishuEv.kind).toBe("turn_failed");
      if (feishuEv.kind === "turn_failed") {
        expect(feishuEv.failure.note).toContain(WORKER_NEEDS_OS_SANDBOX_MESSAGE);
        expect(feishuEv.failure.note).not.toContain("没能启动");
      }
    } finally {
      await driver.shutdown();
      await sideChatMemory.sweepOrphans(new Set());
      sideChatMemory.cleanupEmptyRoot();
    }
  });

  it("preserves normal Worker spawnInWriteScope OS sandbox rejection through describeFailure across all 8 vendors", () => {
    const scope = workerWriteScope({
      role: "worker",
      dataDir: "/data/hub",
      cwd: "/data/hub/worktrees/1/2",
      launchDir: "/data/hub/state/launch/2",
    });
    for (const vendor of AGENT_VENDORS) {
      let caught: unknown;
      try {
        spawnInWriteScope(vendor, BASE_CMD, scope, undefined, "session 1", "linux", { available: false });
      } catch (err) {
        caught = err;
      }
      expect(caught, vendor).toBeInstanceOf(DriverError);
      const driverErr = caught as DriverError;
      expect(driverErr.code, vendor).toBe("sandbox_unavailable");
      expect(driverErr.retryable, vendor).toBe(false);
      expect(driverErr.vendor, vendor).toBe(vendor);
      const described = describeFailure(driverErr.message, { vendor });
      expect(described, vendor).toEqual({ kind: "sandbox", text: WORKER_NEEDS_OS_SANDBOX_MESSAGE, raw: driverErr.message });
      expect(described.text, vendor).not.toContain("没能启动");
    }
  });
});
