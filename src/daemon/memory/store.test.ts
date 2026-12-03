import {
  chmodSync,
  existsSync,
  linkSync,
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
  createMemoryStore,
  materializeMemorySnapshot,
  memoryOwnerDirPath,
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
    } finally {
      await app.close();
    }
  });
});
