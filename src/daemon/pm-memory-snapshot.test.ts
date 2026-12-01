import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PM_MEMORY_MAX_DEPTH } from "../shared/limits.ts";
import { pmMemoryDirPath } from "../shared/paths.ts";
import { snapshotPmMemoryDir } from "./pm-memory.ts";

let root: string;
let memoryRoot: string;
let target: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-memory-snapshot-")));
  memoryRoot = join(root, "pm-memory");
  target = join(root, "launch", "12", "pm-memory");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("snapshotPmMemoryDir", () => {
  it("copies the index and topic files, including subdirectories, into the launch directory", () => {
    const dir = pmMemoryDirPath(memoryRoot, 3);
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), "- [index] notes/release.md：发版前读\n");
    writeFileSync(join(dir, "notes", "release.md"), "# 发版清单\n");

    snapshotPmMemoryDir(memoryRoot, 3, target);

    expect(readFileSync(join(target, "MEMORY.md"), "utf8")).toBe("- [index] notes/release.md：发版前读\n");
    expect(readFileSync(join(target, "notes", "release.md"), "utf8")).toBe("# 发版清单\n");
  });

  it("replaces an older snapshot so a deleted memory file does not linger", () => {
    const dir = pmMemoryDirPath(memoryRoot, 3);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "old.md"), "old");
    snapshotPmMemoryDir(memoryRoot, 3, target);
    rmSync(join(dir, "old.md"));
    writeFileSync(join(dir, "new.md"), "new");

    snapshotPmMemoryDir(memoryRoot, 3, target);

    expect(readdirSync(target)).toEqual(["new.md"]);
  });

  it("skips symlinks and directories deeper than the depth cap", () => {
    const dir = pmMemoryDirPath(memoryRoot, 3);
    const deep = join(dir, ...Array.from({ length: PM_MEMORY_MAX_DEPTH }, (_, i) => `d${i}`));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "too-deep.md"), "x");
    writeFileSync(join(root, "secret.txt"), "secret");
    symlinkSync(join(root, "secret.txt"), join(dir, "link.md"));

    snapshotPmMemoryDir(memoryRoot, 3, target);

    expect(existsSync(join(target, "link.md"))).toBe(false);
    expect(existsSync(join(target, ...Array.from({ length: PM_MEMORY_MAX_DEPTH }, (_, i) => `d${i}`), "too-deep.md"))).toBe(false);
  });

  it("leaves an empty directory when the PM has no memory directory yet", () => {
    snapshotPmMemoryDir(memoryRoot, 9, target);
    expect(readdirSync(target)).toEqual([]);
  });
});
