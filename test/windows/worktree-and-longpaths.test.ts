import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse as parsePath } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addWorktree, inspectWorktreeLink, moveWorktree, pruneWorktrees, runGitBackground } from "../../src/daemon/git/index.ts";
import { createWorktreeCleanup } from "../../src/daemon/worktree-cleanup.ts";
import {
  allowWin32WorkerWorktreeAcl,
  createDirectoryLinkOrManagedCopySync,
  ensureWin32ProtectedRootAcl,
  removeTreeWithRetry,
  resolveSpawn,
  selectWorktreeRootForProject,
} from "../../src/daemon/platform/index.ts";
import { findExecutable } from "../../src/shared/paths.ts";
import { writeDiagLog } from "./diag-helper.ts";
import { bounded, standaloneHolder } from "./job-lock.ts";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()!;
    try {
      await fn();
    } catch (err) {
      writeDiagLog("worktree-cleanup", String(err));
    }
  }
});

function resolveSecondVolumeRoot(): string | null {
  const fromEnv = process.env.FUSA_CI_SECOND_VOLUME?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const cDrive = parsePath(tmpdir()).root.toUpperCase();
  for (const letter of ["D:\\", "E:\\", "V:\\"]) {
    if (letter !== cDrive && existsSync(letter)) {
      try {
        if (statSync(letter, { bigint: true }).dev !== statSync(tmpdir(), { bigint: true }).dev) {
          return letter;
        }
      } catch {
        // Skip inaccessible drive
      }
    }
  }
  return null;
}

function initTempGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["-C", repoDir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Bellwood CI"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "ci@fusa.local"], { stdio: "ignore" });
  writeFileSync(join(repoDir, "README.md"), "# Test Repo\n");
  execFileSync("git", ["-C", repoDir, "add", "README.md"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
}

describe.runIf(process.platform === "win32")("Windows 真机集成：跨盘同卷 .fusa-wt、pnpm 硬链接与超 260 长路径", () => {
  it("discovers linked checkouts from a subfolder without reading global Git config", async () => {
    const base = mkdtempSync(join(tmpdir(), "fusa-git-"));
    cleanupCallbacks.push(() => removeTreeWithRetry(base));
    const repo = join(base, "repo");
    const client = join(repo, "packages", "client");
    const worker = join(base, "worker");
    initTempGitRepo(repo);
    mkdirSync(client, { recursive: true });
    await addWorktree({ repoFolder: repo, worktreePath: worker, branch: "hub/1" });
    const config = join(base, ".gitconfig");
    writeFileSync(config, "[fixture]\n  origin = inherited\n");
    vi.stubEnv("HOME", base);
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    cleanupCallbacks.push(() => { vi.unstubAllEnvs(); });
    const args = ["config", "--get", "fixture.origin"];
    expect((await runGitBackground(client, args)).stdout.trim()).toBe("inherited");
    expect(await runGitBackground(client, args, { isolated: true })).toEqual({ code: 1, stdout: "", stderr: "" });
    expect(await inspectWorktreeLink(worker, repo)).toBe("linked");
    expect(await inspectWorktreeLink(worker, client)).toBe("linked");
    initTempGitRepo(client);
    expect(await inspectWorktreeLink(worker, client)).toBe("unknown");
  });

  it("protects a locked orphan, its replacement and a junction target on a second volume", { timeout: 30_000 }, async () => {
    const volume = resolveSecondVolumeRoot();
    expect(volume).not.toBeNull();
    const worktreesDir = mkdtempSync(join(tmpdir(), "fusa-default-"));
    cleanupCallbacks.push(() => removeTreeWithRetry(worktreesDir));
    const base = mkdtempSync(join(volume!, "fusa-orphan-"));
    cleanupCallbacks.push(() => removeTreeWithRetry(base));
    expect(statSync(base, { bigint: true }).dev).not.toBe(statSync(worktreesDir, { bigint: true }).dev);
    const repoFolder = join(base, "repo");
    initTempGitRepo(repoFolder);
    const extra = join(base, "worktrees");
    const worktreePath = join(extra, "1", "524");
    mkdirSync(worktreePath, { recursive: true });
    const file = join(worktreePath, "held.dll");
    writeFileSync(file, "locked-bytes");
    expect(createDirectoryLinkOrManagedCopySync(repoFolder, join(worktreePath, "linked"))).toBe("junction");
    const log = (line: string) => writeDiagLog("worktree-cleanup", line);
    const cleanup = createWorktreeCleanup({
      worktreesDir, extraWorktreeRoots: () => [extra], log,
      ledger: {
        branchOwners: { listBranchProjects: () => [], listManagedBranchWorkers: () => [] },
        isWorkerCleanable: () => true,
        listEndedWorktreeWorkers: () => [{
          workerId: 524, projectId: 1, worktreePath, repoFolder, endedAt: 0,
          baseCommit: null, review: false, branch: "hub/524",
        }],
      },
    });
    cleanupCallbacks.push(() => cleanup.stop());
    const key = async () => {
      const held = await cleanup.inspectHeldWorktrees();
      expect(held).toMatchObject([{ workerId: 524, reason: "orphaned_worktree" }]);
      return held[0]!.targetKey;
    };
    expect(await cleanup.runOnce()).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("locked-bytes");

    const { locked, closed } = standaloneHolder(worktreePath, "hold", log, cleanupCallbacks);
    const lock = await locked;
    await expect(cleanup.discardWorktree(524, { targetKey: await key() })).rejects.toMatchObject({
      syscall: "rename", code: expect.stringMatching(/^(EBUSY|EPERM|EACCES)$/),
    });
    lock.busy();
    writeFileSync(join(worktreePath, "release"), "1");
    expect(await bounded("release worktree lock", closed)).toBe(0);
    lock.released();

    const targetKey = await key();
    const saved = join(base, "saved");
    renameSync(worktreePath, saved);
    mkdirSync(worktreePath);
    writeFileSync(file, "new draft");
    await expect(cleanup.discardWorktree(524, { targetKey })).rejects.toMatchObject({ code: "conflict" });
    expect(readFileSync(file, "utf8")).toBe("new draft");
    const replacement = join(base, "replacement");
    renameSync(worktreePath, replacement);
    renameSync(saved, worktreePath);
    const fresh = await key();
    await cleanup.discardWorktree(524, { targetKey: fresh });
    expect(existsSync(worktreePath)).toBe(false);
    expect(readdirSync(join(extra, ".trash"))).toEqual([]);
    expect(readFileSync(join(repoFolder, "README.md"), "utf8")).toBe("# Test Repo\n");

    expect(createDirectoryLinkOrManagedCopySync(replacement, worktreePath)).toBe("junction");
    expect(await cleanup.runOnce()).toEqual([]);
    await expect(cleanup.discardWorktree(524, { targetKey: fresh })).rejects.toMatchObject({ code: "invalid" });
    expect(readFileSync(file, "utf8")).toBe("new draft");
  });

  it("项目在 D 盘、数据目录在 C 盘时默认选 D:\\.fusa-wt\\<指纹>；无权限时回退 C 盘；pnpm 硬链接 nlink > 1；长路径 > 280 可建可删", { timeout: 60_000 }, async () => {
    const secondVol = resolveSecondVolumeRoot();
    expect(secondVol, "Windows CI 应具备与系统盘不同的第二个 NTFS 卷（如 D:\\）").not.toBeNull();
    const volRoot = secondVol!;

    const cDataDir = realpathSync.native(mkdtempSync(join(tmpdir(), "fusa-c-data-")));
    cleanupCallbacks.push(() => removeTreeWithRetry(cDataDir));
    const stateDir = join(cDataDir, "state");
    const defaultWtDir = join(cDataDir, "worktrees");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(defaultWtDir, { recursive: true });

    const dBaseDir = mkdtempSync(join(volRoot, "fusa-d-proj-"));
    cleanupCallbacks.push(() => removeTreeWithRetry(dBaseDir));
    const repoDir = join(dBaseDir, "repo");
    initTempGitRepo(repoDir);

    // 1. 跨卷自动选同卷 D:\.fusa-wt\<指纹>
    const selected = await selectWorktreeRootForProject({
      projectFolder: repoDir,
      dataDir: cDataDir,
      defaultWorktreesDir: defaultWtDir,
      stateDir,
    });
    cleanupCallbacks.push(() => removeTreeWithRetry(selected.root));
    expect(selected.crossVolume).toBe(true);
    expect(selected.fellBackToDataDir).toBe(false);
    expect(parsePath(selected.root).root.toUpperCase()).toBe(parsePath(volRoot).root.toUpperCase());
    expect(selected.root.toLowerCase()).toContain(".fusa-wt");

    // 2. 先建空目录设 ACL 再 git worktree add
    const wtPath = join(selected.root, "1", "524");
    const addRes = await addWorktree({
      repoFolder: repoDir,
      worktreePath: wtPath,
      branch: "hub/524-win-wt",
      prepareDir: async (dir) => {
        mkdirSync(dir, { recursive: true });
        await ensureWin32ProtectedRootAcl(stateDir, cDataDir);
        await allowWin32WorkerWorktreeAcl(stateDir, "524", dir);
      },
    });
    expect(addRes.created).toBe(true);
    expect(readFileSync(join(wtPath, "README.md"), "utf8")).toContain("Test Repo");

    // 3. 在同卷 worktree 内执行真实 pnpm install（使用本地包与同卷 store-dir，零外网抖动）验证硬链接 nlink > 1
    const localPkgDir = join(dBaseDir, "local-pkg");
    const storeDir = join(dBaseDir, ".pnpm-store");
    mkdirSync(localPkgDir, { recursive: true });
    writeFileSync(
      join(localPkgDir, "package.json"),
      JSON.stringify({ name: "fusa-local-dep", version: "1.0.0", main: "index.js" }, null, 2),
    );
    writeFileSync(join(localPkgDir, "index.js"), "module.exports = { ok: true };\n");
    const envPath = process.env.PATH ?? process.env.Path ?? "";
    const npmBin = findExecutable("npm", envPath, [], { platform: "win32" }) ?? "npm.cmd";
    const npmSpawn = resolveSpawn({ program: npmBin, args: ["pack", "--quiet"], cwd: localPkgDir }, "win32");
    const packOut = spawnSync(npmSpawn.file, npmSpawn.args, {
      ...npmSpawn.options,
      encoding: "utf8",
    });
    expect(packOut.status, packOut.stderr).toBe(0);
    const tgzName = packOut.stdout.trim().split(/\r?\n/).at(-1)!.trim();
    const tgzPath = join(localPkgDir, tgzName);

    writeFileSync(
      join(wtPath, "package.json"),
      JSON.stringify(
        {
          name: "wt-consumer",
          version: "1.0.0",
          dependencies: { "fusa-local-dep": `file:${tgzPath.replace(/\\/g, "/")}` },
        },
        null,
        2,
      ),
    );
    const pnpmBin = findExecutable("pnpm", envPath, [], { platform: "win32" }) ?? "pnpm.cmd";
    const pnpmSpawn = resolveSpawn(
      {
        program: pnpmBin,
        args: ["install", `--store-dir=${storeDir}`, "--no-frozen-lockfile", "--package-import-method=hardlink"],
        cwd: wtPath,
      },
      "win32",
    );
    const installOut = spawnSync(pnpmSpawn.file, pnpmSpawn.args, {
      ...pnpmSpawn.options,
      encoding: "utf8",
    });
    expect(installOut.status, installOut.stderr).toBe(0);
    const installedFile = join(wtPath, "node_modules", "fusa-local-dep", "index.js");
    expect(existsSync(installedFile)).toBe(true);
    expect(statSync(installedFile).nlink).toBeGreaterThan(1);

    // 4. 超过 260 字符的超长嵌套路径创建、git status 与删除
    const seg = "deep_nested_segment_0123456789abcdef";
    const deepDir = join(wtPath, seg, seg, seg, seg, seg, seg, seg, seg);
    const deepFile = join(deepDir, "ultra_long_filename_exceeding_max_path_260.txt");
    expect(deepFile.length).toBeGreaterThan(280);
    mkdirSync(deepDir, { recursive: true });
    writeFileSync(deepFile, "long-path-ok\n");
    expect(readFileSync(deepFile, "utf8")).toBe("long-path-ok\n");

    // 自动清理的删法：整个 worktree（含超长路径与硬链接的 node_modules）一次挪进同卷 .trash，再删、再 prune
    const trashStage = join(wtPath, "..", ".trash", "stage");
    mkdirSync(trashStage, { recursive: true });
    await moveWorktree(repoDir, wtPath, trashStage);
    expect(existsSync(wtPath)).toBe(false);
    await removeTreeWithRetry(trashStage);
    await pruneWorktrees(repoDir);
    expect(existsSync(trashStage)).toBe(false);
    expect(execFileSync("git", ["-C", repoDir, "worktree", "list", "--porcelain"], { encoding: "utf8" })).not.toContain("hub/524");

    // 5. 当同卷受保护根无法设 ACL 时自动回退到 C 盘默认 worktrees 目录
    const fallbackLogs: string[] = [];
    const fallback = await selectWorktreeRootForProject({
      projectFolder: repoDir,
      dataDir: cDataDir,
      defaultWorktreesDir: defaultWtDir,
      stateDir,
      log: (l) => fallbackLogs.push(l),
      protectRoot: () => {
        throw new Error("simulated ACL denied on volume root");
      },
    });
    expect(fallback.fellBackToDataDir).toBe(true);
    expect(fallback.root).toBe(defaultWtDir);
    expect(fallbackLogs.some((l) => l.includes("已自动回退到数据目录"))).toBe(true);

    const cWtPath = join(fallback.root, "1", "525");
    const cAdd = await addWorktree({ repoFolder: repoDir, worktreePath: cWtPath, branch: "hub/525-fallback-c" });
    expect(cAdd.created).toBe(true);
    const cTrashStage = join(cWtPath, "..", ".trash", "stage");
    mkdirSync(cTrashStage, { recursive: true });
    await moveWorktree(repoDir, cWtPath, cTrashStage);
    await removeTreeWithRetry(cTrashStage);
    expect(existsSync(cWtPath)).toBe(false);
  });
});
