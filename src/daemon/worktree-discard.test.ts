import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorktreeCleanup } from "./worktree-cleanup.ts";

const move = vi.hoisted(() => vi.fn<(source: string, target: string) => void>());
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync: (source: string, target: string) => move(source, target) };
});
vi.mock("./platform/index.ts", async (original) => {
  const platform = await original<typeof import("./platform/index.ts")>();
  return { ...platform, renameWithWindowsRetry: (source: string, target: string) =>
    platform.renameWithWindowsRetry(source, target, { platform: "win32", renameImpl: async (a, b) => move(a, b) }) };
});

let root: string;
let path: string;
const { renameSync: rename } = await vi.importActual<typeof import("node:fs")>("node:fs");

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "discard-")));
  path = join(root, "1");
  mkdirSync(path);
  writeFileSync(join(path, "draft"), "original");
  utimesSync(path, 2, 2);
  move.mockReset().mockImplementation(rename);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function cleaner() {
  return createWorktreeCleanup({
    worktreesDir: root, log: () => {},
    ledger: {
      branchOwners: { listBranchProjects: () => [], listManagedBranchWorkers: () => [] },
      isWorkerCleanable: () => true,
      listEndedWorktreeWorkers: () => [{
        workerId: 1, projectId: 1, worktreePath: path, repoFolder: join(root, "missing"),
        endedAt: 0, baseCommit: null, review: false, branch: "hub/1",
      }],
    },
  });
}

it.each(["busy", "replacement", "late addition", "interrupted"])("preserves drafts through discard and restart after %s", async fault => {
  const cleanup = cleaner();
  const { targetKey } = (await cleanup.inspectHeldWorktrees())[0]!;
  let preserved = path;
  move.mockImplementationOnce((source, target) => {
    if (fault !== "late addition") {
      rename(source, path + "-saved");
      mkdirSync(source);
    }
    writeFileSync(join(source, "late"), "replacement");
    utimesSync(source, 2, fault === "late addition" ? 1 : 2);
    if (fault === "busy") throw Object.assign(new Error("busy"), { code: "EBUSY" });
    rename(source, target);
    preserved = target;
    if (fault === "interrupted") throw new Error("interrupted after rename");
  });
  await expect(cleanup.discardWorktree(1, { targetKey })).rejects.toThrow();
  expect(move).toHaveBeenCalledTimes(1);
  await cleanup.stop();
  await cleaner().runOnce();
  expect(readFileSync(join(preserved, "late"), "utf8")).toBe("replacement");
  expect(readFileSync(join(fault === "late addition" ? preserved : path + "-saved", "draft"), "utf8")).toBe("original");
});

it("authorizes deep edits in the same confirmed folder and resumes verified trash on restart", async () => {
  mkdirSync(join(path, "notes"));
  const cleanup = cleaner();
  const { targetKey } = (await cleanup.inspectHeldWorktrees())[0]!;
  writeFileSync(join(path, "notes", "draft"), "included");
  move.mockImplementationOnce(rename).mockImplementationOnce((source, target) => {
    rename(source, target);
    throw new Error("interrupted after publication");
  });
  await expect(cleanup.discardWorktree(1, { targetKey })).rejects.toThrow();
  expect(existsSync(path)).toBe(false);
  expect(move).toHaveBeenCalledTimes(2);
  const published = move.mock.calls[1]![1];
  expect(readFileSync(join(published, "1", "notes", "draft"), "utf8")).toBe("included");
  await cleanup.stop();
  await cleaner().runOnce();
  expect(existsSync(published)).toBe(false);
});
