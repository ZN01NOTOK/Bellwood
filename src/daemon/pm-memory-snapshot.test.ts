import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, opendirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PM_MEMORY_MAX_DEPTH, PM_MEMORY_MAX_TOTAL_BYTES, PM_MEMORY_SNAPSHOT_MAX_ENTRIES } from "../shared/limits.ts";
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

function readDirOrder(dirPath: string): string[] {
  const dir = opendirSync(dirPath);
  const names: string[] = [];
  try {
    for (;;) {
      const entry = dir.readSync();
      if (entry === null) break;
      names.push(entry.name);
    }
  } finally {
    dir.closeSync();
  }
  return names;
}

function createFileOrderedAfter(dirPath: string, anchorName: string, content: string): string {
  for (let i = 0; i < 256; i++) {
    const candidate = `topic-${i}.md`;
    const candidatePath = join(dirPath, candidate);
    writeFileSync(candidatePath, "");
    const order = readDirOrder(dirPath);
    if (order.indexOf(anchorName) >= 0 && order.indexOf(candidate) > order.indexOf(anchorName)) {
      writeFileSync(candidatePath, content);
      return candidate;
    }
    rmSync(candidatePath);
  }
  throw new Error(`Could not find a filename ordered after ${anchorName} in ${dirPath}`);
}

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

  it("caps total copied bytes at PM_MEMORY_MAX_TOTAL_BYTES", () => {
    const dir = pmMemoryDirPath(memoryRoot, 3);
    mkdirSync(dir, { recursive: true });
    const chunk = "a".repeat(60 * 1024);
    for (let i = 0; i < 20; i++) writeFileSync(join(dir, `f${String(i).padStart(2, "0")}.md`), chunk);

    snapshotPmMemoryDir(memoryRoot, 3, target);

    const copied = readdirSync(target);
    const totalBytes = copied.reduce((sum, name) => sum + statSync(join(target, name)).size, 0);
    expect(copied.length).toBeLessThan(20);
    expect(totalBytes).toBeLessThanOrEqual(PM_MEMORY_MAX_TOTAL_BYTES);
    expect(totalBytes).toBeGreaterThan(PM_MEMORY_MAX_TOTAL_BYTES - 60 * 1024);
  });

  it("skips hard links so files outside the PM memory boundary cannot leak into the snapshot", () => {
    const dir = pmMemoryDirPath(memoryRoot, 3);
    const otherDir = pmMemoryDirPath(memoryRoot, 4);
    mkdirSync(join(dir, "nested"), { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(root, "ui-token"), "SECRET_UI_TOKEN");
    writeFileSync(join(otherDir, "private.md"), "OTHER_PM_PRIVATE");
    writeFileSync(join(dir, "MEMORY.md"), "- [rule] keep\n");
    linkSync(join(root, "ui-token"), join(dir, "token-leak.md"));
    linkSync(join(otherDir, "private.md"), join(dir, "nested", "pm4-leak.md"));

    snapshotPmMemoryDir(memoryRoot, 3, target);

    expect(existsSync(join(target, "MEMORY.md"))).toBe(true);
    expect(existsSync(join(target, "token-leak.md"))).toBe(false);
    expect(existsSync(join(target, "nested", "pm4-leak.md"))).toBe(false);
  });

  it("skips secret files matching readonly secret globs at any depth", () => {
    const dir = pmMemoryDirPath(memoryRoot, 3);
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), "- [index] notes/ok.md — safe\n");
    writeFileSync(join(dir, "notes", "ok.md"), "SAFE_NOTE");
    for (const rel of [".env", ".env.local", ".ENV", "id_rsa", "id_rsa.pub", "id_ed25519", "cert.pem", "private.key", join("notes", ".env"), join("notes", "id_rsa")]) {
      writeFileSync(join(dir, rel), "SECRET_VALUE");
    }

    snapshotPmMemoryDir(memoryRoot, 3, target);

    expect(readFileSync(join(target, "MEMORY.md"), "utf8")).toContain("safe");
    expect(readFileSync(join(target, "notes", "ok.md"), "utf8")).toBe("SAFE_NOTE");
    for (const rel of [".env", ".env.local", ".ENV", "id_rsa", "id_rsa.pub", "id_ed25519", "cert.pem", "private.key", join("notes", ".env"), join("notes", "id_rsa")]) {
      expect(existsSync(join(target, rel)), rel).toBe(false);
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("skips unreadable subdirectories without throwing EACCES", () => {
    const dir = pmMemoryDirPath(memoryRoot, 3);
    const locked = join(dir, "locked-subdir");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), "- [rule] keep\n");
    chmodSync(locked, 0o000);
    try {
      expect(() => snapshotPmMemoryDir(memoryRoot, 3, target)).not.toThrow();
      expect(readFileSync(join(target, "MEMORY.md"), "utf8")).toBe("- [rule] keep\n");
      expect(existsSync(join(target, "locked-subdir"))).toBe(false);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it("enforces a global entry cap on zero-byte file fan-out while still copying MEMORY.md", () => {
    const dir = pmMemoryDirPath(memoryRoot, 3);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), "- [rule] keep index\n");
    for (let i = 0; i < 20; i++) {
      for (let j = 0; j < 20; j++) {
        const sub = join(dir, `a${i}`, `b${j}`);
        mkdirSync(sub, { recursive: true });
        for (let k = 0; k < 5; k++) writeFileSync(join(sub, `f${k}.md`), "");
      }
    }

    snapshotPmMemoryDir(memoryRoot, 3, target);

    let entries = 0;
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        entries++;
        if (e.isDirectory()) walk(join(d, e.name));
      }
    };
    walk(target);
    expect(readFileSync(join(target, "MEMORY.md"), "utf8")).toBe("- [rule] keep index\n");
    expect(entries).toBeLessThanOrEqual(PM_MEMORY_SNAPSHOT_MAX_ENTRIES);
  });

  it("handles lowercase memory.md and mixed-case Memory.md without EEXIST on case-insensitive filesystems", () => {
    for (const [pmId, fileName, content] of [
      [11, "memory.md", "- [rule] lowercase index\n"],
      [12, "Memory.md", "- [rule] mixed case index\n"],
    ] as const) {
      const dir = pmMemoryDirPath(memoryRoot, pmId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, fileName), content);
      writeFileSync(join(dir, "topic.md"), "TOPIC_OK");

      expect(() => snapshotPmMemoryDir(memoryRoot, pmId, target), fileName).not.toThrow();
      const copied = existsSync(join(target, "MEMORY.md"))
        ? readFileSync(join(target, "MEMORY.md"), "utf8")
        : readFileSync(join(target, fileName), "utf8");
      expect(copied, fileName).toBe(content);
      expect(readFileSync(join(target, "topic.md"), "utf8"), fileName).toBe("TOPIC_OK");
    }
  });

  it("does not double-count lowercase memory.md against the total byte cap", () => {
    const dir = pmMemoryDirPath(memoryRoot, 14);
    mkdirSync(dir, { recursive: true });
    const indexBytes = Math.floor(PM_MEMORY_MAX_TOTAL_BYTES * 0.45);
    const topicBytes = Math.floor(PM_MEMORY_MAX_TOTAL_BYTES * 0.3);
    writeFileSync(join(dir, "memory.md"), "m".repeat(indexBytes));
    // Place the topic file after memory.md in opendir order so double-counting exhausts the remaining budget before reaching it.
    const topicName = createFileOrderedAfter(dir, "memory.md", "t".repeat(topicBytes));
    expect(readDirOrder(dir)).toEqual(["memory.md", topicName]);

    snapshotPmMemoryDir(memoryRoot, 14, target);

    expect(existsSync(join(target, topicName))).toBe(true);
    expect(statSync(join(target, topicName)).size).toBe(topicBytes);
    const copiedIndex = existsSync(join(target, "MEMORY.md")) ? join(target, "MEMORY.md") : join(target, "memory.md");
    expect(statSync(copiedIndex).size).toBe(indexBytes);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("replaces snapshot contents in place even when target's parent directory is locked (0o100)", () => {
    const dir = pmMemoryDirPath(memoryRoot, 13);
    const lockedParent = join(root, "locked-parent");
    const lockedTarget = join(lockedParent, "a".repeat(32));
    mkdirSync(dir, { recursive: true });
    mkdirSync(lockedTarget, { recursive: true });
    writeFileSync(join(lockedTarget, "stale.md"), "OLD");
    writeFileSync(join(dir, "MEMORY.md"), "- [rule] fresh\n");
    chmodSync(lockedParent, 0o100);
    try {
      expect(() => snapshotPmMemoryDir(memoryRoot, 13, lockedTarget)).not.toThrow();
      expect(readdirSync(lockedTarget)).toEqual(["MEMORY.md"]);
      expect(readFileSync(join(lockedTarget, "MEMORY.md"), "utf8")).toBe("- [rule] fresh\n");
    } finally {
      chmodSync(lockedParent, 0o700);
    }
  });
});
