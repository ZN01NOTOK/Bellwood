import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LedgerRequestError,
  MAX_PERSONA_BYTES,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_MAX_FILES,
  MEMORY_PM_TREE_MAX_BYTES,
  MEMORY_ROLE_TREE_MAX_BYTES,
  MEMORY_TREE_MAX_DEPTH,
  MEMORY_TREE_MAX_ITEMS,
  PM_ARCHIVE_RETENTION_MS,
  PM_MEMORY_INDEX_FILE,
  PM_MEMORY_MAX_DIR_SCAN,
  PM_MEMORY_SNAPSHOT_MAX_ENTRIES,
  utf8Bytes,
  type MemoryOwner,
} from "../../shared/index.ts";
import { pmMemoryDirPath, pmMemoryIndexPath, resolveHubPaths, roleMemoryDirPath, roleMemoryIndexPath } from "../../shared/paths.ts";
import { createPersonaNoter } from "../launch.ts";
import { createLedger, type SqliteLedger } from "../ledger/index.ts";
import type { Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createUiServer } from "../ui-server/server.ts";
import {
  ROLE_SNAPSHOT_REVISION_FILE,
  createMemoryStore,
  materializeMemorySnapshot,
  memoryOwnerDirPath,
  readPinnedMemorySnapshot,
  type MemoryStore,
  type MemoryStoreRoots,
} from "./store.ts";

function collectSnapshotStats(dir: string): { entries: number; bytes: number } {
  let entries = 0;
  let bytes = 0;
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      entries++;
      const full = join(current, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else bytes += st.size;
    }
  };
  if (existsSync(dir)) walk(dir);
  return { entries, bytes };
}

describe("MemoryStore paths, owner keys, subdirectories, and bounds", () => {
  let root: string;
  let roots: MemoryStoreRoots;
  let store: MemoryStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ah-memory-store-"));
    roots = {
      pmMemoryDir: join(root, "state", "pm-memory"),
      roleMemoryDir: join(root, "state", "role-memory"),
    };
    store = createMemoryStore(roots);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("keys pm owners under state/pm-memory/<pmId> and role owners under state/role-memory/<roleId> with no projectId", () => {
    const paths = resolveHubPaths({}, "/Users/u");
    expect(paths.pmMemoryDir).toBe("/Users/u/.agent-hub/state/pm-memory");
    expect(pmMemoryDirPath(paths.pmMemoryDir, 7)).toBe("/Users/u/.agent-hub/state/pm-memory/7");
    expect(pmMemoryIndexPath(paths.pmMemoryDir, 7)).toBe(`/Users/u/.agent-hub/state/pm-memory/7/${PM_MEMORY_INDEX_FILE}`);
    expect(roleMemoryDirPath("/Users/u/.agent-hub/state/role-memory", 12)).toBe("/Users/u/.agent-hub/state/role-memory/12");
    expect(roleMemoryIndexPath("/Users/u/.agent-hub/state/role-memory", 12)).toBe(`/Users/u/.agent-hub/state/role-memory/12/${PM_MEMORY_INDEX_FILE}`);

    const pmOwner: MemoryOwner = { kind: "pm", pmId: 7 };
    const roleOwner: MemoryOwner = { kind: "role", roleId: 12 };
    expect(memoryOwnerDirPath(roots, pmOwner)).toBe(join(root, "state", "pm-memory", "7"));
    expect(memoryOwnerDirPath(roots, roleOwner)).toBe(join(root, "state", "role-memory", "12"));

    store.writeFile(pmOwner, "notes/a/b.md", "PM_NOTE");
    store.writeFile(roleOwner, "checklist.md", "ROLE_CHECKLIST");
    expect(store.readFile(pmOwner, "notes/a/b.md").content).toBe("PM_NOTE");
    expect(store.readFile(roleOwner, "checklist.md").content).toBe("ROLE_CHECKLIST");
    expect(store.tree(roleOwner)).toEqual([
      expect.objectContaining({ path: "checklist.md", bytes: utf8Bytes("ROLE_CHECKLIST"), isDir: false }),
    ]);

    const portablePaths = ["notes/中文名.md", "notes/space name.md", "notes/no-extension", "notes/plain.txt"];
    for (const rel of portablePaths) {
      store.writeFile(pmOwner, rel, `# ${rel}`);
      expect(store.readFile(pmOwner, rel).content).toBe(`# ${rel}`);
    }
    const pmTreePaths = store.tree(pmOwner).filter((i) => !i.isDir).map((i) => i.path);
    for (const rel of portablePaths) expect(pmTreePaths).toContain(rel);
  });

  it("lists, reads, writes, and deletes nested subdirectories up to MEMORY_TREE_MAX_DEPTH and prunes empty parents", () => {
    const owner: MemoryOwner = { kind: "pm", pmId: 1 };
    expect(store.tree(owner)).toEqual([]);
    expect(store.countFiles(owner)).toBe(0);

    const dir = store.ensureDir(owner);
    writeFileSync(join(dir, "MEMORY.md"), "- [index] notes/a/b.md\n");
    writeFileSync(join(dir, ".hidden.md"), "ignore");
    writeFileSync(join(dir, ".env"), "SECRET=1");

    const written = store.writeFile(owner, "notes/a/b.md", "# Nested\n");
    expect(written.file.path).toBe("notes/a/b.md");
    expect(written.file.bytes).toBe(utf8Bytes("# Nested\n"));
    expect(written.totalBytes).toBe(written.file.bytes);

    expect(store.tree(owner).map((i) => ({ path: i.path, isDir: i.isDir }))).toEqual([
      { path: "notes", isDir: true },
      { path: "notes/a", isDir: true },
      { path: "notes/a/b.md", isDir: false },
    ]);
    expect(store.countFiles(owner)).toBe(1);
    expect(store.readFile(owner, "notes/a/b.md").content).toBe("# Nested\n");

    const deepDir = join(dir, "d1", "d2", "d3");
    mkdirSync(deepDir, { recursive: true });
    writeFileSync(join(deepDir, "too-deep.md"), "skip");
    mkdirSync(join(dir, "empty-folder"), { recursive: true });
    expect(store.tree(owner).some((i) => i.path.includes("too-deep.md"))).toBe(false);
    expect(store.tree(owner).some((i) => i.path === "d1" || i.path === "d1/d2" || i.path === "empty-folder")).toBe(false);
    expect(() => store.writeFile(owner, "d1/d2/d3/too-deep.md", "x")).toThrow(LedgerRequestError);

    store.deleteFile(owner, "notes/a/b.md");
    expect(existsSync(join(dir, "notes"))).toBe(false);
    expect(store.countFiles(owner)).toBe(0);
    expect(() => store.readFile(owner, "notes/a/b.md")).toThrow(LedgerRequestError);
  });

  it("blocks path traversal, secret files, symlink files, and symlink directories", () => {
    const owner: MemoryOwner = { kind: "pm", pmId: 1 };
    const outside = join(root, "outside-secret.md");
    writeFileSync(outside, "TOP_SECRET");

    for (const attack of [
      "../outside-secret.md",
      "notes/../secret.md",
      "MEMORY.md",
      "memory.md",
      ".env",
      "notes/id_rsa",
      "notes/bad?.md",
      "notes/a*b.md",
      "notes/trail.",
      "notes./a.md",
      "notes/trail ",
      "CON.md",
    ]) {
      expect(() => store.writeFile(owner, attack, "x"), attack).toThrow(LedgerRequestError);
      expect(() => store.readFile(owner, attack), attack).toThrow(LedgerRequestError);
      expect(() => store.deleteFile(owner, attack), attack).toThrow(LedgerRequestError);
    }

    const dir = store.ensureDir(owner);
    if (process.platform !== "win32") {
      writeFileSync(join(dir, "bad?.md"), "invalid on windows");
      writeFileSync(join(dir, "trail."), "trailing dot");
    }
    symlinkSync(outside, join(dir, "escape.md"));
    expect(store.tree(owner)).toEqual([]);
    expect(store.countFiles(owner)).toBe(0);
    expect(() => store.readFile(owner, "escape.md")).toThrow(LedgerRequestError);
    expect(() => store.writeFile(owner, "escape.md", "OVERWRITTEN")).toThrow(LedgerRequestError);
    expect(() => store.deleteFile(owner, "escape.md")).toThrow(LedgerRequestError);
    expect(readFileSync(outside, "utf8")).toBe("TOP_SECRET");

    const outsideDir = join(root, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(dir, "linked-sub"));
    expect(store.tree(owner)).toEqual([]);
    expect(() => store.writeFile(owner, "linked-sub/x.md", "bad")).toThrow(LedgerRequestError);

    const linkedOwner: MemoryOwner = { kind: "pm", pmId: 2 };
    symlinkSync(outsideDir, memoryOwnerDirPath(roots, linkedOwner));
    expect(() => store.tree(linkedOwner)).toThrow(LedgerRequestError);
    expect(() => store.writeFile(linkedOwner, "note.md", "x")).toThrow(LedgerRequestError);
  });

  it("caps scanned tree items at MEMORY_TREE_MAX_ITEMS and enforces per-file, count, and owner tree byte caps", () => {
    const floodOwner: MemoryOwner = { kind: "pm", pmId: 3 };
    const floodDir = store.ensureDir(floodOwner);
    for (let i = 0; i < PM_MEMORY_MAX_DIR_SCAN + 20; i++) writeFileSync(join(floodDir, `n-${i}.md`), "x");
    const listed = store.tree(floodOwner);
    expect(listed.length).toBe(MEMORY_TREE_MAX_ITEMS);

    const pmOwner: MemoryOwner = { kind: "pm", pmId: 1 };
    const maxSingle = "a".repeat(MEMORY_FILE_MAX_BYTES);
    expect(() => store.writeFile(pmOwner, "exact.md", maxSingle)).not.toThrow();
    expect(() => store.writeFile(pmOwner, "over.md", `${maxSingle}x`)).toThrow(LedgerRequestError);

    for (let i = 1; i < 16; i++) store.writeFile(pmOwner, `chunk-${i}.md`, maxSingle);
    const pmTotal = store.tree(pmOwner).reduce((sum, f) => sum + f.bytes, 0);
    expect(pmTotal).toBe(MEMORY_PM_TREE_MAX_BYTES);
    expect(() => store.writeFile(pmOwner, "extra.md", "x")).toThrow(LedgerRequestError);
    expect(() => store.writeFile(pmOwner, "chunk-15.md", "small")).not.toThrow();

    const roleOwner: MemoryOwner = { kind: "role", roleId: 5 };
    for (let i = 0; i < 4; i++) store.writeFile(roleOwner, `r-${i}.md`, maxSingle);
    expect(store.tree(roleOwner).reduce((sum, f) => sum + f.bytes, 0)).toBe(MEMORY_ROLE_TREE_MAX_BYTES);
    expect(() => store.writeFile(roleOwner, "r-over.md", "x")).toThrow(LedgerRequestError);

    const countOwner: MemoryOwner = { kind: "pm", pmId: 4 };
    for (let i = 1; i <= MEMORY_MAX_FILES; i++) store.writeFile(countOwner, `t-${i}.md`, `v${i}`);
    expect(() => store.writeFile(countOwner, "t-51.md", "overflow")).toThrow(LedgerRequestError);
    expect(store.writeFile(countOwner, "t-50.md", "updated").file.content).toBe("updated");
  });

  it("enforces createOnly conflicts and reports accurate folder/file collision messages instead of symlink errors", () => {
    const owner: MemoryOwner = { kind: "pm", pmId: 6 };
    store.writeFile(owner, "notes/topic.md", "ORIGINAL", { createOnly: true });
    expect(() => store.writeFile(owner, "notes/topic.md", "OVERWRITE", { createOnly: true })).toThrow(LedgerRequestError);
    try {
      store.writeFile(owner, "notes/topic.md", "OVERWRITE", { createOnly: true });
    } catch (err) {
      expect(err).toBeInstanceOf(LedgerRequestError);
      expect((err as LedgerRequestError).code).toBe("conflict");
      expect((err as LedgerRequestError).message).toMatch(/already exists/i);
    }
    expect(store.readFile(owner, "notes/topic.md").content).toBe("ORIGINAL");

    try {
      store.writeFile(owner, "notes", "not a folder");
      expect.unreachable("should reject file at existing folder path");
    } catch (err) {
      expect(err).toBeInstanceOf(LedgerRequestError);
      expect((err as LedgerRequestError).code).toBe("conflict");
      expect((err as LedgerRequestError).message).toMatch(/folder/i);
      expect((err as LedgerRequestError).message).not.toMatch(/symlink/i);
    }

    store.writeFile(owner, "plain", "just a file");
    try {
      store.writeFile(owner, "plain/child.md", "nested under file");
      expect.unreachable("should reject nested path under existing file");
    } catch (err) {
      expect(err).toBeInstanceOf(LedgerRequestError);
      expect((err as LedgerRequestError).code).toBe("conflict");
      expect((err as LedgerRequestError).message).toMatch(/file already exists/i);
      expect((err as LedgerRequestError).message).not.toMatch(/symlink/i);
    }

    for (const action of [() => store.readFile(owner, "notes"), () => store.deleteFile(owner, "notes")]) {
      try {
        action();
        expect.unreachable("should reject folder as file");
      } catch (err) {
        expect(err).toBeInstanceOf(LedgerRequestError);
        expect((err as LedgerRequestError).message).toMatch(/folder/i);
        expect((err as LedgerRequestError).message).not.toMatch(/symlink/i);
      }
    }
  });

  it("reserves top-level shared/ on role writes while allowing PM shared/ writes and reading/deleting legacy role shared/ files", () => {
    const pmOwner: MemoryOwner = { kind: "pm", pmId: 4 };
    const roleOwner: MemoryOwner = { kind: "role", roleId: 9 };
    expect(store.writeFile(pmOwner, "shared/style.md", "PM_SHARED").file.path).toBe("shared/style.md");

    for (const bad of ["shared/a.md", "Shared/a.md", "SHARED/sub/b.md"]) {
      expect(() => store.writeFile(roleOwner, bad, "NOPE")).toThrow(LedgerRequestError);
    }

    const legacyDir = join(memoryOwnerDirPath(roots, roleOwner), "shared");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "legacy.md"), "OLD_CONTENT");
    expect(store.readFile(roleOwner, "shared/legacy.md").content).toBe("OLD_CONTENT");
    store.deleteFile(roleOwner, "shared/legacy.md");
    expect(existsSync(join(legacyDir, "legacy.md"))).toBe(false);
  });

  it("hashes regular files safely and rejects symlinks, hardlinks, and oversized files", () => {
    const pmOwner: MemoryOwner = { kind: "pm", pmId: 6 };
    store.writeFile(pmOwner, "shared/a.md", "hello");
    const hashed = store.hashFile(pmOwner, "shared/a.md");
    expect(hashed).toEqual({
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      bytes: 5,
    });

    const dir = memoryOwnerDirPath(roots, pmOwner);
    const outside = join(root, "outside-hash.md");
    writeFileSync(outside, "SECRET");
    symlinkSync(outside, join(dir, "sym.md"));
    linkSync(outside, join(dir, "hard.md"));
    writeFileSync(join(dir, "huge.md"), "x".repeat(MEMORY_FILE_MAX_BYTES + 1));

    expect(store.hashFile(pmOwner, "sym.md")).toBeNull();
    expect(store.hashFile(pmOwner, "hard.md")).toBeNull();
    expect(store.hashFile(pmOwner, "huge.md")).toBeNull();
    expect(store.hashFile(pmOwner, "../outside-hash.md")).toBeNull();
    expect(store.hashFile(pmOwner, "missing.md")).toBeNull();
  });
});

describe("materializeMemorySnapshot", () => {
  let root: string;
  let roots: MemoryStoreRoots;
  let target: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ah-mem-snap-"));
    roots = {
      pmMemoryDir: join(root, "state", "pm-memory"),
      roleMemoryDir: join(root, "state", "role-memory"),
    };
    target = join(root, "launch", "12", "memory");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("copies MEMORY.md and nested subdirectories up to depth cap, replaces stale files, and skips symlinks, hard links, and secrets", () => {
    const owner: MemoryOwner = { kind: "pm", pmId: 3 };
    const dir = memoryOwnerDirPath(roots, owner);
    mkdirSync(join(dir, "notes", "a"), { recursive: true });
    const deep = join(dir, ...Array.from({ length: MEMORY_TREE_MAX_DEPTH }, (_, i) => `d${i}`));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), "- [index] notes/a/b.md\n");
    writeFileSync(join(dir, "notes", "a", "b.md"), "NESTED_BODY");
    writeFileSync(join(deep, "too-deep.md"), "skip");
    writeFileSync(join(dir, ".env"), "TOKEN=1");
    writeFileSync(join(dir, ".pm-mem-1-abc.tmp"), "tmp");

    const outside = join(root, "outside.md");
    writeFileSync(outside, "OUTSIDE");
    symlinkSync(outside, join(dir, "sym.md"));
    linkSync(outside, join(dir, "hard.md"));

    materializeMemorySnapshot(roots, owner, target);
    expect(readFileSync(join(target, "MEMORY.md"), "utf8")).toBe("- [index] notes/a/b.md\n");
    expect(readFileSync(join(target, "notes", "a", "b.md"), "utf8")).toBe("NESTED_BODY");
    expect(existsSync(join(target, ...Array.from({ length: MEMORY_TREE_MAX_DEPTH }, (_, i) => `d${i}`), "too-deep.md"))).toBe(false);
    expect(existsSync(join(target, ".env"))).toBe(false);
    expect(existsSync(join(target, ".pm-mem-1-abc.tmp"))).toBe(false);
    expect(existsSync(join(target, "sym.md"))).toBe(false);
    expect(existsSync(join(target, "hard.md"))).toBe(false);

    rmSync(join(dir, "notes", "a", "b.md"));
    materializeMemorySnapshot(roots, owner, target);
    expect(existsSync(join(target, "notes", "a", "b.md"))).toBe(false);
  });

  it("enforces owner byte caps (1 MB for PM, 256 KB for role) and snapshot entry cap", () => {
    const roleOwner: MemoryOwner = { kind: "role", roleId: 8 };
    const roleDir = memoryOwnerDirPath(roots, roleOwner);
    mkdirSync(roleDir, { recursive: true });
    const chunk = "a".repeat(60 * 1024);
    for (let i = 0; i < 8; i++) writeFileSync(join(roleDir, `f${i}.md`), chunk);

    materializeMemorySnapshot(roots, roleOwner, target);
    const roleStats = collectSnapshotStats(target);
    expect(roleStats.bytes).toBeLessThanOrEqual(MEMORY_ROLE_TREE_MAX_BYTES);
    expect(roleStats.bytes).toBeGreaterThan(MEMORY_ROLE_TREE_MAX_BYTES - 60 * 1024);

    const pmOwner: MemoryOwner = { kind: "pm", pmId: 9 };
    const pmDir = memoryOwnerDirPath(roots, pmOwner);
    mkdirSync(join(pmDir, "sub"), { recursive: true });
    for (let i = 0; i < PM_MEMORY_SNAPSHOT_MAX_ENTRIES + 20; i++) {
      writeFileSync(join(pmDir, "sub", `e-${i}.md`), "x");
    }
    materializeMemorySnapshot(roots, pmOwner, target);
    expect(collectSnapshotStats(target).entries).toBeLessThanOrEqual(PM_MEMORY_SNAPSHOT_MAX_ENTRIES);
  });

  it("refreshes an existing snapshot directory even when its parent directory is locked (0o100)", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const owner: MemoryOwner = { kind: "pm", pmId: 13 };
    const dir = memoryOwnerDirPath(roots, owner);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), "- [rule] refreshed\n");
    const lockedParent = join(root, "locked-parent");
    const lockedTarget = join(lockedParent, "slot");
    mkdirSync(lockedTarget, { recursive: true });
    writeFileSync(join(lockedTarget, "stale.md"), "old");
    chmodSync(lockedParent, 0o100);
    try {
      expect(() => materializeMemorySnapshot(roots, owner, lockedTarget)).not.toThrow();
      expect(existsSync(join(lockedTarget, "stale.md"))).toBe(false);
      expect(readFileSync(join(lockedTarget, "MEMORY.md"), "utf8")).toBe("- [rule] refreshed\n");
    } finally {
      chmodSync(lockedParent, 0o700);
    }
  });

  it("projects only explicitly referenced PM shared/ files into role snapshots and omits empty shared/ when none are cited", () => {
    const pmOwner: MemoryOwner = { kind: "pm", pmId: 21 };
    const roleOwner: MemoryOwner = { kind: "role", roleId: 31 };
    const pmDir = memoryOwnerDirPath(roots, pmOwner);
    mkdirSync(join(pmDir, "shared", "guides"), { recursive: true });
    writeFileSync(join(pmDir, "shared", "a.md"), "SHARED_A");
    writeFileSync(join(pmDir, "shared", "b.md"), "SHARED_B_UNUSED");
    writeFileSync(join(pmDir, "shared", "guides", "c.md"), "SHARED_C");
    writeFileSync(join(pmDir, "shared", "ui guide.md"), "SPACED_GUIDE");
    writeFileSync(join(pmDir, "shared", "cafe\u0301.md"), "NFD_CAFE");
    writeFileSync(join(pmDir, "private.md"), "PM_PRIVATE");

    // Zero-local-file role: role directory does not even exist on disk yet.
    const resident = [
      "- [index] Read shared:a.md only when checking A.",
      "- [index] Read `shared:guides/c.md` only when checking C.",
      "- [index] Read [spaced](shared:ui%20guide.md) only when checking spaces.",
      "- [index] Read shared:caf\u00e9.md only when checking accents.",
      "- [rule] Never mention private.md.",
    ].join("\n");
    materializeMemorySnapshot(roots, roleOwner, target, {
      pinnedIndex: { text: resident, revision: 3 },
      sharedFromPmId: 21,
    });

    expect(readFileSync(join(target, ROLE_SNAPSHOT_REVISION_FILE), "utf8")).toBe("3");
    expect(readFileSync(join(target, "shared", "a.md"), "utf8")).toBe("SHARED_A");
    expect(readFileSync(join(target, "shared", "guides", "c.md"), "utf8")).toBe("SHARED_C");
    expect(readFileSync(join(target, "shared", "ui guide.md"), "utf8")).toBe("SPACED_GUIDE");
    expect(readFileSync(join(target, "shared", "caf\u00e9.md"), "utf8")).toBe("NFD_CAFE");
    expect(existsSync(join(target, "shared", "b.md"))).toBe(false);
    expect(existsSync(join(target, "private.md"))).toBe(false);

    // Role citing bare spaced path and angle-bracketed markdown link works too.
    materializeMemorySnapshot(roots, roleOwner, target, {
      pinnedIndex: {
        text: "- [index] Read shared:ui guide.md only when styling.\n- [index] Read [c](<shared:guides/c.md>) only when testing.",
        revision: 4,
      },
      sharedFromPmId: 21,
    });
    expect(readFileSync(join(target, "shared", "ui guide.md"), "utf8")).toBe("SPACED_GUIDE");
    expect(readFileSync(join(target, "shared", "guides", "c.md"), "utf8")).toBe("SHARED_C");

    // Role with no shared: references does not create an empty shared/ directory and skips legacy role shared/.
    const roleDir = memoryOwnerDirPath(roots, roleOwner);
    mkdirSync(join(roleDir, "shared"), { recursive: true });
    writeFileSync(join(roleDir, "shared", "legacy.md"), "ROLE_LEGACY");
    writeFileSync(join(roleDir, "shared", "a.md"), "ROLE_SHADOW_A");
    writeFileSync(join(roleDir, "local.md"), "ROLE_LOCAL");

    materializeMemorySnapshot(roots, roleOwner, target, {
      pinnedIndex: { text: "- [rule] No shared refs at all.", revision: 5 },
      sharedFromPmId: 21,
    });
    expect(existsSync(join(target, "shared"))).toBe(false);
    expect(readFileSync(join(target, "local.md"), "utf8")).toBe("ROLE_LOCAL");

    // Role citing shared:a.md gets PM's shared/a.md, never overwritten by legacy role-memory/<id>/shared/.
    materializeMemorySnapshot(roots, roleOwner, target, {
      pinnedIndex: { text: "- [index] Read shared:a.md only when checking A.", revision: 6 },
      sharedFromPmId: 21,
    });
    expect(readFileSync(join(target, "shared", "a.md"), "utf8")).toBe("SHARED_A");
    expect(existsSync(join(target, "shared", "legacy.md"))).toBe(false);
    expect(readFileSync(join(target, "local.md"), "utf8")).toBe("ROLE_LOCAL");
  });

  it("blocks symlink, hardlink, path traversal, secret, and over-limit escapes during shared/ projection", () => {
    const pmOwner: MemoryOwner = { kind: "pm", pmId: 22 };
    const roleOwner: MemoryOwner = { kind: "role", roleId: 32 };
    const pmDir = memoryOwnerDirPath(roots, pmOwner);
    mkdirSync(join(pmDir, "shared", "ok"), { recursive: true });
    const outside = join(root, "outside-secret.md");
    writeFileSync(outside, "OUTSIDE_SECRET");
    const outsideDir = join(root, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "leak.md"), "LEAK_DIR");

    writeFileSync(join(pmDir, "shared", "valid.md"), "OK");
    writeFileSync(join(pmDir, "shared", ".env"), "ENV_SECRET=1");
    writeFileSync(join(pmDir, "shared", "oversize.md"), "z".repeat(MEMORY_FILE_MAX_BYTES + 1));
    symlinkSync(outside, join(pmDir, "shared", "sym.md"));
    linkSync(outside, join(pmDir, "shared", "hard.md"));
    symlinkSync(outsideDir, join(pmDir, "shared", "symdir"));

    const resident = [
      "- [index] Read shared:valid.md only when checking valid.",
      "- [index] Read shared:sym.md only when checking sym.",
      "- [index] Read shared:hard.md only when checking hard.",
      "- [index] Read shared:symdir/leak.md only when checking symdir.",
      "- [index] Read shared:../outside-secret.md only when checking parent.",
      "- [index] Read shared:%2e%2e/outside-secret.md only when checking pct.",
      "- [index] Read shared:.env only when checking env.",
      "- [index] Read shared:a/b/c.md only when checking depth.",
      "- [index] Read shared:oversize.md only when checking huge.",
      "- [index] Read shared:ok/ only when checking dir mention.",
    ].join("\n");

    materializeMemorySnapshot(roots, roleOwner, target, {
      pinnedIndex: { text: resident, revision: 1 },
      sharedFromPmId: 22,
    });
    expect(readFileSync(join(target, "shared", "valid.md"), "utf8")).toBe("OK");
    for (const bad of ["sym.md", "hard.md", "symdir", ".env", "oversize.md"]) {
      expect(existsSync(join(target, "shared", bad))).toBe(false);
    }

    // Replacing PM shared/ itself with a symlink fails closed without throwing.
    rmSync(join(pmDir, "shared"), { recursive: true, force: true });
    symlinkSync(outsideDir, join(pmDir, "shared"));
    expect(() =>
      materializeMemorySnapshot(roots, roleOwner, target, {
        pinnedIndex: { text: "- [index] Read shared:leak.md only when checking.", revision: 2 },
        sharedFromPmId: 22,
      }),
    ).not.toThrow();
    expect(existsSync(join(target, "shared"))).toBe(false);
  });

  it("enforces MEMORY_ROLE_TREE_MAX_BYTES across projected shared files and role local files combined", () => {
    const pmOwner: MemoryOwner = { kind: "pm", pmId: 23 };
    const roleOwner: MemoryOwner = { kind: "role", roleId: 33 };
    const pmDir = memoryOwnerDirPath(roots, pmOwner);
    const roleDir = memoryOwnerDirPath(roots, roleOwner);
    mkdirSync(join(pmDir, "shared"), { recursive: true });
    mkdirSync(roleDir, { recursive: true });
    const chunk = "s".repeat(60 * 1024);
    const lines: string[] = [];
    for (let i = 0; i < 6; i++) {
      writeFileSync(join(pmDir, "shared", `s${i}.md`), chunk);
      lines.push(`- [index] Read shared:s${i}.md only when checking s${i}.`);
    }
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(roleDir, `r${i}.md`), chunk);
    }
    materializeMemorySnapshot(roots, roleOwner, target, {
      pinnedIndex: { text: lines.join("\n"), revision: 1 },
      sharedFromPmId: 23,
    });
    const stats = collectSnapshotStats(target);
    // Exclude the tiny .revision sentinel from tree byte check.
    const revBytes = statSync(join(target, ROLE_SNAPSHOT_REVISION_FILE)).size;
    expect(stats.bytes - revBytes).toBeLessThanOrEqual(MEMORY_ROLE_TREE_MAX_BYTES);
    expect(stats.entries).toBeLessThanOrEqual(PM_MEMORY_SNAPSHOT_MAX_ENTRIES + 1);
  });

  it("projects shared/ files when target or roots sit under a symlinked ancestor, while replacing a symlink target itself", () => {
    const pmOwner: MemoryOwner = { kind: "pm", pmId: 24 };
    const roleOwner: MemoryOwner = { kind: "role", roleId: 34 };
    const realParent = join(root, "real-parent");
    const aliasParent = join(root, "alias-parent");
    mkdirSync(realParent, { recursive: true });
    symlinkSync(realParent, aliasParent, process.platform === "win32" ? "junction" : "dir");

    const aliasRoots: MemoryStoreRoots = {
      pmMemoryDir: join(aliasParent, "state", "pm-memory"),
      roleMemoryDir: join(aliasParent, "state", "role-memory"),
    };
    const pmDir = memoryOwnerDirPath(aliasRoots, pmOwner);
    const roleDir = memoryOwnerDirPath(aliasRoots, roleOwner);
    mkdirSync(join(pmDir, "shared", "guides"), { recursive: true });
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(pmDir, "shared", "a.md"), "SHARED_ALIAS_A");
    writeFileSync(join(pmDir, "shared", "guides", "c.md"), "SHARED_ALIAS_C");
    writeFileSync(join(roleDir, "local.md"), "ROLE_ALIAS_LOCAL");

    const resident = [
      "- [index] Read shared:a.md only when checking A.",
      "- [index] Read shared:guides/c.md only when checking C.",
    ].join("\n");
    const aliasTarget = join(aliasParent, "launch", "99", "memory");

    materializeMemorySnapshot(aliasRoots, roleOwner, aliasTarget, {
      pinnedIndex: { text: resident, revision: 1 },
      sharedFromPmId: 24,
    });
    expect(readFileSync(join(aliasTarget, "shared", "a.md"), "utf8")).toBe("SHARED_ALIAS_A");
    expect(readFileSync(join(aliasTarget, "shared", "guides", "c.md"), "utf8")).toBe("SHARED_ALIAS_C");
    expect(readFileSync(join(aliasTarget, "local.md"), "utf8")).toBe("ROLE_ALIAS_LOCAL");
    expect(readPinnedMemorySnapshot(aliasTarget, 1)).toEqual({ resident });

    // Refreshing an existing snapshot under a symlinked ancestor clears stale entries and re-projects shared/.
    writeFileSync(join(aliasTarget, "shared", "stale.md"), "OLD");
    materializeMemorySnapshot(aliasRoots, roleOwner, aliasTarget, {
      pinnedIndex: { text: resident, revision: 2 },
      sharedFromPmId: 24,
    });
    expect(existsSync(join(aliasTarget, "shared", "stale.md"))).toBe(false);
    expect(readFileSync(join(aliasTarget, "shared", "a.md"), "utf8")).toBe("SHARED_ALIAS_A");
    expect(readFileSync(join(aliasTarget, "shared", "guides", "c.md"), "utf8")).toBe("SHARED_ALIAS_C");
    expect(readPinnedMemorySnapshot(aliasTarget, 2)).toEqual({ resident });

    // A symlink at target itself is replaced with a real directory instead of writing into or wiping the linked outside dir.
    const outsideDir = join(root, "outside-target");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "keep.txt"), "KEEP");
    const linkedTarget = join(aliasParent, "launch", "linked-slot");
    symlinkSync(outsideDir, linkedTarget, process.platform === "win32" ? "junction" : "dir");
    materializeMemorySnapshot(aliasRoots, roleOwner, linkedTarget, {
      pinnedIndex: { text: resident, revision: 3 },
      sharedFromPmId: 24,
    });
    expect(lstatSync(linkedTarget).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(linkedTarget, "shared", "a.md"), "utf8")).toBe("SHARED_ALIAS_A");
    expect(readFileSync(join(outsideDir, "keep.txt"), "utf8")).toBe("KEEP");
    expect(existsSync(join(outsideDir, "shared"))).toBe(false);
  });
});

describe("ledger integration: reconcile, write verdict gate, web findings, and archive cleanup", () => {
  let db: Db;
  let root: string;
  let dataHome: string;
  let pmMemoryDir: string;
  let personasDir: string;
  let now: number;
  let ledger: SqliteLedger;

  beforeEach(() => {
    db = openTestDb();
    root = mkdtempSync(join(tmpdir(), "ah-mem-ledger-"));
    dataHome = realpathSync.native((mkdirSync(join(root, ".agent-hub"), { recursive: true }), join(root, ".agent-hub")));
    pmMemoryDir = join(dataHome, "state", "pm-memory");
    personasDir = join(dataHome, "state", "personas");
    now = new Date(2026, 11, 2, 10, 0, 0).getTime();
    ledger = createLedger(db, {
      now: () => now,
      pmHomeRoot: join(dataHome, "pm-home"),
      personasDir,
      pmMemoryDir,
      dataHome,
      osSandboxed: () => true,
      readonlyKernelSandboxed: () => true,
    });
  });

  afterEach(() => {
    ledger.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("gates hub memory set on agentMemoryWriteVerdict while allowing web saves and hand-edit reconciles with findings", () => {
    const { pm, sessionId } = ledger.createPm({ name: "阿青", persona: "- [rule] 初始规则" });
    const indexFile = pmMemoryIndexPath(pmMemoryDir, pm.id);
    expect(readFileSync(indexFile, "utf8")).toBe("- [rule] 初始规则");

    const looseText = "- [rule] 初始规则\n\n这是一段没有条目标记的散文，写进常驻记忆会被拦截。";
    expect(() => ledger.hubCall(sessionId, "memory.set", { text: looseText, reason: "尝试写散文" })).toThrow(LedgerRequestError);
    expect(ledger.getPersona(pm.id).text).toBe("- [rule] 初始规则");
    expect(ledger.getPersona(pm.id).changes).toHaveLength(0);

    ledger.hubCall(sessionId, "memory.set", { text: "- [rule] 回复用列表\n- [index] notes/a/b.md：嵌套笔记", reason: "整理索引" });
    expect(readFileSync(indexFile, "utf8")).toBe("- [rule] 回复用列表\n- [index] notes/a/b.md：嵌套笔记");

    writeFileSync(indexFile, looseText);
    const shown = ledger.hubCall(sessionId, "memory.show", {});
    expect(shown.text).toBe(looseText);
    expect(shown.data.findings).toEqual([
      expect.objectContaining({ kind: "loose_text", line: 3 }),
    ]);
    const afterDiskEdit = ledger.getPersona(pm.id);
    expect(afterDiskEdit.text).toBe(looseText);
    expect(afterDiskEdit.changes[0]).toMatchObject({ actor: "file", textAfter: looseText });
    expect(afterDiskEdit.findings).toEqual([expect.objectContaining({ kind: "loose_text", line: 3 })]);

    const webSaved = ledger.editPersona(pm.id, { text: "- [feedback] 用户手写旧格式" }, { kind: "user" });
    expect(webSaved.change).toMatchObject({ actor: "user", textAfter: "- [feedback] 用户手写旧格式" });
    expect(webSaved.persona.findings).toEqual([{ kind: "entry_untagged", line: 1 }]);

    const reverted = ledger.revertPersonaChange(webSaved.persona.revertableChangeId!);
    expect(reverted.persona.text).toBe(looseText);
    expect(readFileSync(indexFile, "utf8")).toBe(looseText);
  });

  it("preserves a hand-edited MEMORY.md when a subsequent hub memory set is rejected and rolls back", () => {
    const { pm, sessionId } = ledger.createPm({ name: "回滚保护", persona: "- [rule] 初始规则" });
    const indexFile = pmMemoryIndexPath(pmMemoryDir, pm.id);
    const handEdit = "- [rule] 用户手改后的规则";
    writeFileSync(indexFile, handEdit);

    expect(() =>
      ledger.hubCall(sessionId, "memory.set", { text: "- [rule] 初始规则\n\n不合格散文", reason: "失败写回" }),
    ).toThrow(LedgerRequestError);

    expect(readFileSync(indexFile, "utf8")).toBe(handEdit);
    const after = ledger.getPersona(pm.id);
    expect(after.text).toBe(handEdit);
    expect(after.changes[0]).toMatchObject({ actor: "file", textAfter: handEdit });
    expect(readFileSync(indexFile, "utf8")).toBe(handEdit);
  });

  it("restores missing MEMORY.md on startup from pms.persona and quarantines oversized hand edits", () => {
    const created = ledger.createPm({ name: "老林", persona: "- [rule] 老库里的记忆" });
    const indexFile = pmMemoryIndexPath(pmMemoryDir, created.pm.id);
    rmSync(pmMemoryDir, { recursive: true, force: true });
    expect(existsSync(indexFile)).toBe(false);

    const reopened = createLedger(db, {
      now: () => now,
      pmHomeRoot: join(dataHome, "pm-home"),
      personasDir,
      pmMemoryDir,
      dataHome,
    });
    try {
      expect(reopened.getPersona(created.pm.id).text).toBe("- [rule] 老库里的记忆");
      expect(readFileSync(indexFile, "utf8")).toBe("- [rule] 老库里的记忆");
    } finally {
      reopened.close();
    }

    const big = "规则\n".repeat(Math.ceil((MAX_PERSONA_BYTES + 1) / utf8Bytes("规则\n")));
    writeFileSync(indexFile, big);
    expect(ledger.getLaunchContext(created.sessionId).pm.persona).toBe("- [rule] 老库里的记忆");
    const kept = `MEMORY-overflow-${now}.md`;
    expect(readFileSync(join(pmMemoryDirPath(pmMemoryDir, created.pm.id), kept), "utf8")).toBe(big);
    expect(ledger.listMemoryTree!({ kind: "pm", pmId: created.pm.id }).map((f) => f.path)).toEqual([kept]);
  });

  it("loads the full memory in LaunchContext and createPersonaNoter without truncation", () => {
    const longPersona = Array.from({ length: 120 }, (_, i) => `- [rule] 规则 ${i + 1}: 保持清晰`).join("\n");
    expect(utf8Bytes(longPersona)).toBeLessThanOrEqual(MAX_PERSONA_BYTES);
    const { pm, sessionId } = ledger.createPm({ name: "长记忆", persona: "- [rule] 短" });
    ledger.editPersona(pm.id, { text: longPersona }, { kind: "user" });

    expect(ledger.getLaunchContext(sessionId).pm.persona).toBe(longPersona);
    const note = createPersonaNoter((sid, since) => ledger.personaUpdate(sid, since))(sessionId, 0);
    expect(note?.note).toContain("规则 120: 保持清晰");
  });

  it("protects archived PM files and deletes state/pm-memory/<pmId> on purge", () => {
    const { pm } = ledger.createPm({ name: "将归档", persona: "- [rule] 设定" });
    ledger.putMemoryFile!({ kind: "pm", pmId: pm.id }, "notes/roadmap.md", "# 路线图");
    expect(existsSync(join(pmMemoryDirPath(pmMemoryDir, pm.id), "notes", "roadmap.md"))).toBe(true);

    ledger.archivePm(pm.id);
    expect(ledger.listMemoryTree!({ kind: "pm", pmId: pm.id }).filter((i) => !i.isDir)).toHaveLength(1);
    expect(() => ledger.putMemoryFile!({ kind: "pm", pmId: pm.id }, "notes/roadmap.md", "改")).toThrow(LedgerRequestError);
    expect(() => ledger.deleteMemoryFile!({ kind: "pm", pmId: pm.id }, "notes/roadmap.md")).toThrow(LedgerRequestError);

    now += PM_ARCHIVE_RETENTION_MS + 1;
    expect(ledger.purgeExpiredArchivedPms(now)).toEqual([pm.id]);
    expect(existsSync(pmMemoryDirPath(pmMemoryDir, pm.id))).toBe(false);
  });

  it("reconciles disk MEMORY.md before side-chat LaunchContext so prompt and snapshot stay aligned", () => {
    const repo = join(root, "repo-side-chat");
    mkdirSync(repo, { recursive: true });
    const { pm, sessionId } = ledger.createPm({ name: "侧聊对齐", persona: "- [rule] old rule" });
    ledger.hubCall(sessionId, "project.create", { folder: repo });
    writeFileSync(pmMemoryIndexPath(pmMemoryDir, pm.id), "- [rule] new disk rule\n- [index] topic.md：details\n");
    const sc = ledger.startSideChat({ pmId: pm.id, clientId: "sc-reconcile" });
    const scSession = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE worker_id = ?", sc.workerId)!;

    const ctx = ledger.getLaunchContext(scSession.id);
    expect(ctx.pm.persona).toBe("- [rule] new disk rule\n- [index] topic.md：details\n");
    expect(ledger.hubCall(scSession.id, "memory.show", {}).text).toBe("- [rule] new disk rule\n- [index] topic.md：details\n");
  });

  it("returns findings from PUT /api/pms/:id/persona even when user saves non-compliant text", async () => {
    const { pm } = ledger.createPm({ name: "接口测试", persona: "" });
    const token = "test-ui-token-123456";
    const app = createUiServer({
      ledger,
      staticDir: root,
      uploadsDir: join(dataHome, "uploads"),
      sentFilesDir: join(dataHome, "sent-files"),
      token,
      port: 4317,
    });
    await app.ready();
    try {
      const host = "127.0.0.1:4317";
      const origin = `http://${host}`;
      const login = await app.inject({ method: "GET", url: `/auth?token=${token}`, headers: { host } });
      const cookie = String(login.headers["set-cookie"]).split(";")[0]!;

      const putPersona = await app.inject({
        method: "PUT",
        url: `/api/pms/${pm.id}/persona`,
        headers: { host, origin, cookie },
        payload: { text: "- [rule] ok\n\nLoose paragraph" },
      });
      expect(putPersona.statusCode).toBe(200);
      expect(putPersona.json().persona.findings).toEqual([
        { kind: "loose_text", line: 3, bytes: utf8Bytes("Loose paragraph") },
      ]);

      // GET /api/memory/:ownerKey/files returns sharedRoleRefCounts for PM and sharedFiles for roles.
      const repo = join(root, "repo-http");
      mkdirSync(repo, { recursive: true });
      const { pm: pm2, project } = ledger.createPm({ name: "共享接口", persona: "- [rule] ok", folder: repo });
      ledger.putMemoryFile({ kind: "pm", pmId: pm2.id }, "shared/ui.md", "UI_SPEC");
      const r1 = ledger.setWorkerRole({ kind: "user" }, project!.id, "fe", {
        summary: "前端",
        text: "- [index] 仅在改前端时读 shared:ui.md（后端不读）",
      }).role;
      ledger.setWorkerRole({ kind: "user" }, project!.id, "qa", {
        summary: "测试",
        text: "- [index] 仅在验收时读 shared:ui.md（开发不读）",
      });

      const pmTreeRes = await app.inject({
        method: "GET",
        url: `/api/memory/pm:${pm2.id}/files`,
        headers: { host, cookie },
      });
      expect(pmTreeRes.statusCode).toBe(200);
      expect(pmTreeRes.json()).toMatchObject({
        sharedRoleRefCounts: { "shared/ui.md": 2 },
      });

      const roleTreeRes = await app.inject({
        method: "GET",
        url: `/api/memory/role:${r1.id}/files`,
        headers: { host, cookie },
      });
      expect(roleTreeRes.statusCode).toBe(200);
      expect(roleTreeRes.json()).toMatchObject({
        items: [],
        totalBytes: 0,
        sharedFiles: [{ path: "ui.md", bytes: 7 }],
      });
    } finally {
      await app.close();
    }
  });
});
