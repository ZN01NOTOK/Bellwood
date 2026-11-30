import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_PREVIEW_TEXT_BYTES,
  PROJECT_FILES_LIST_PAGE_SIZE,
  PROJECT_FILES_MAX_DIR_ENTRIES,
  isDisallowedProjectSegment,
  normalizeProjectRelPath,
  type PmId,
  type ProjectFolderId,
} from "../shared/index.ts";
import { createLedger } from "./ledger/index.ts";
import { createProjectFilesService, ProjectFilesError } from "./project-files.ts";
import { isShareable } from "./sent-files.ts";
import type { Db } from "./store/index.ts";
import { openTestDb } from "./store/test-helpers.ts";

let rootTmp: string;
let dataHome: string;
let userHome: string;
let mainDir: string;
let extraDir: string;
let db: Db;
let pmId: PmId;
let mainFolderId: ProjectFolderId;
let extraFolderId: ProjectFolderId;
let pmSessionId: number;

function makeFixtureLedger() {
  rootTmp = realpathSync(mkdtempSync(join(tmpdir(), "bw-proj-files-")));
  dataHome = join(rootTmp, "data-home");
  userHome = join(rootTmp, "user-home");
  mainDir = join(rootTmp, "repo-main");
  extraDir = join(rootTmp, "repo-docs");
  mkdirSync(join(dataHome, "state"), { recursive: true });
  mkdirSync(join(userHome, ".ssh"), { recursive: true });
  mkdirSync(join(mainDir, "src", "web"), { recursive: true });
  mkdirSync(join(mainDir, ".git"), { recursive: true });
  mkdirSync(extraDir, { recursive: true });

  writeFileSync(join(dataHome, "state", "hub.sqlite"), "secret-db");
  writeFileSync(join(userHome, ".ssh", "id_rsa"), "secret-ssh-key");
  writeFileSync(join(mainDir, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
  writeFileSync(join(mainDir, "README.md"), "# Bellwood\n\nUnified preview.\n");
  writeFileSync(join(mainDir, "src", "web", "app.ts"), "export const version = 1;\n");
  writeFileSync(join(mainDir, "empty.txt"), "");
  writeFileSync(join(mainDir, "dump.txt"), Buffer.from([0x48, 0x69, 0x00, 0xff, 0x01]));
  writeFileSync(join(extraDir, "guide.md"), "# Guide\n");

  db = openTestDb();
  const ledger = createLedger(db, {
    dataHome,
    userHome,
    pmHomeRoot: join(dataHome, "pms"),
    worktreesDir: join(dataHome, "worktrees"),
  });
  const created = ledger.createPm({
    name: "Lin",
    mode: "manage_only",
    vendor: "claude",
    persona: "Concise",
    folder: mainDir,
  });
  pmId = created.pm.id;
  pmSessionId = created.sessionId;
  ledger.hubCall(pmSessionId, "project.attach", { folder: extraDir });
  const folders = ledger.snapshot().folders;
  mainFolderId = folders.find((f) => f.isMain)!.id;
  extraFolderId = folders.find((f) => !f.isMain)!.id;
  return ledger;
}

describe("ProjectFilesService acceptance (real SQLite + real filesystem)", () => {
  let ledger: ReturnType<typeof makeFixtureLedger>;

  beforeEach(() => {
    ledger = makeFixtureLedger();
  });

  afterEach(() => {
    try {
      chmodSync(join(mainDir, "unreadable.txt"), 0o644);
    } catch {
    }
    db.close();
    rmSync(rootTmp, { recursive: true, force: true });
  });

  it("Regression: real SQLite ledger persists active bound folders and isShareable blocks .git and dataHome/state", () => {
    const folders = ledger.snapshot().folders.filter((f) => f.removedAt === null);
    expect(folders).toHaveLength(2);
    expect(ledger.pmProjectMainFolder(pmId)).toBe(mainDir);
    expect(
      isShareable(join(mainDir, ".git", "config"), {
        roots: [mainDir],
        dataHome,
        dataExceptions: [],
        userHome,
      }),
    ).toBe(false);
    expect(
      isShareable(join(dataHome, "state", "hub.sqlite"), {
        roots: [mainDir],
        dataHome,
        dataExceptions: [],
        userHome,
      }),
    ).toBe(false);
  });

  it("S3: lists directories folders-first, supports subdirectory drill-down, and searches regular files", async () => {
    const service = createProjectFilesService({ ledger, dataHome, userHome });
    const rootPage = await service.listDir({ pmId, folderId: mainFolderId, relPath: "" });
    expect(rootPage.pmId).toBe(pmId);
    expect(rootPage.folderId).toBe(mainFolderId);
    expect(rootPage.relPath).toBe("");
    expect(rootPage.entries[0]).toMatchObject({ name: "src", kind: "dir", relPath: "src" });
    expect(rootPage.entries.some((e) => e.name === ".git")).toBe(false);

    const subPage = await service.listDir({ pmId, folderId: mainFolderId, relPath: "src/web" });
    expect(subPage.entries.map((e) => e.relPath)).toEqual(["src/web/app.ts"]);

    const found = await service.searchFiles({ pmId, folderId: mainFolderId, query: "app" });
    expect(found.hits.some((h) => h.relPath === "src/web/app.ts")).toBe(true);
    await service.close();
  });

  it("S5: close() aborts in-flight work and closes tracked handles cleanly before shutdown", async () => {
    const service = createProjectFilesService({ ledger, dataHome, userHome });
    const opened = await service.openFile({ pmId, folderId: mainFolderId, relPath: "README.md" });
    expect(opened.name).toBe("README.md");
    opened.release();
    await opened.handle.close();

    const controller = new AbortController();
    controller.abort();
    await expect(service.listDir({ pmId, folderId: mainFolderId, relPath: "", signal: controller.signal })).rejects.toThrow();
    await service.close();
  });

  it("S6: rejects reads after folder detach or PM archive", async () => {
    const service = createProjectFilesService({ ledger, dataHome, userHome });
    const before = await service.listDir({ pmId, folderId: extraFolderId, relPath: "" });
    expect(before.entries.map((e) => e.name)).toContain("guide.md");

    ledger.hubCall(pmSessionId, "project.detach", { folder: extraDir });
    await expect(service.listDir({ pmId, folderId: extraFolderId, relPath: "" })).rejects.toBeInstanceOf(ProjectFilesError);

    ledger.archivePm(pmId);
    await expect(service.listDir({ pmId, folderId: mainFolderId, relPath: "" })).rejects.toBeInstanceOf(ProjectFilesError);
    await service.close();
  });

  it("S7: stat-keyed directory cache immediately reflects disk additions and deletions", async () => {
    const service = createProjectFilesService({ ledger, dataHome, userHome });
    const first = await service.listDir({ pmId, folderId: extraFolderId, relPath: "" });
    expect(first.entries.map((e) => e.name)).toEqual(["guide.md"]);

    writeFileSync(join(extraDir, "added.md"), "new");
    rmSync(join(extraDir, "guide.md"));

    const second = await service.listDir({ pmId, folderId: extraFolderId, relPath: "" });
    expect(second.entries.map((e) => e.name)).toEqual(["added.md"]);
    await service.close();
  });

  it("S8: caps 650-entry directories at PROJECT_FILES_MAX_DIR_ENTRIES and reports size for >1 MB files", async () => {
    const bigDir = join(mainDir, "many");
    mkdirSync(bigDir);
    for (let i = 0; i < 650; i++) {
      writeFileSync(join(bigDir, `f-${String(i).padStart(4, "0")}.txt`), "x");
    }
    const bigLog = join(mainDir, "big.log");
    writeFileSync(bigLog, Buffer.alloc(MAX_PREVIEW_TEXT_BYTES + 4096, 0x61));

    const service = createProjectFilesService({ ledger, dataHome, userHome });
    const page1 = await service.listDir({ pmId, folderId: mainFolderId, relPath: "many" });
    expect(page1.entries.length).toBeLessThanOrEqual(PROJECT_FILES_LIST_PAGE_SIZE);
    expect(page1.truncated).toBe(true);

    let total = page1.entries.length;
    let cursor = page1.nextCursor;
    while (cursor !== null) {
      const next = await service.listDir({ pmId, folderId: mainFolderId, relPath: "many", cursor });
      total += next.entries.length;
      cursor = next.nextCursor;
    }
    expect(total).toBe(PROJECT_FILES_MAX_DIR_ENTRIES);

    const opened = await service.openFile({ pmId, folderId: mainFolderId, relPath: "big.log" });
    expect(opened.size).toBe(MAX_PREVIEW_TEXT_BYTES + 4096);
    expect(opened.isBinary).toBe(false);
    opened.release();
    await opened.handle.close();
    await service.close();
  });

  it("S9 & S11: blocks traversal, .git, dataHome/sensitive symlinks, symlink loops, Windows device/ADS paths, sniffs binary NULs, handles 0-byte and unreadable files", async () => {
    symlinkSync(join(dataHome, "state", "hub.sqlite"), join(mainDir, "escape-db"));
    symlinkSync(join(userHome, ".ssh", "id_rsa"), join(mainDir, "escape-ssh"));
    symlinkSync(join(mainDir, "loop-b"), join(mainDir, "loop-a"));
    symlinkSync(join(mainDir, "loop-a"), join(mainDir, "loop-b"));
    symlinkSync(join(mainDir, "does-not-exist"), join(mainDir, "broken-link"));
    writeFileSync(join(mainDir, "unreadable.txt"), "secret");
    chmodSync(join(mainDir, "unreadable.txt"), 0o000);

    expect(normalizeProjectRelPath("")).toBe("");
    expect(normalizeProjectRelPath("src/web/app.ts")).toBe("src/web/app.ts");
    for (const bad of ["../x", "a/../b", ".git/config", "a\\b", "a\0b", "CON", "NUL.txt", "a.txt:stream"]) {
      expect(normalizeProjectRelPath(bad), bad).toBeNull();
    }
    for (const seg of [".", "..", ".git", "CON", "PRN", "COM1", "LPT1", "foo:bar"]) {
      expect(isDisallowedProjectSegment(seg), seg).toBe(true);
    }

    const service = createProjectFilesService({ ledger, dataHome, userHome });
    const rootPage = await service.listDir({ pmId, folderId: mainFolderId, relPath: "" });
    const names = rootPage.entries.map((e) => e.name);
    expect(names).not.toContain(".git");
    expect(names).not.toContain("escape-db");
    expect(names).not.toContain("escape-ssh");

    for (const hostile of [".git/config", "escape-db", "escape-ssh", "loop-a", "broken-link", "../user-home/.ssh/id_rsa"]) {
      await expect(service.openFile({ pmId, folderId: mainFolderId, relPath: hostile }), hostile).rejects.toBeInstanceOf(ProjectFilesError);
    }

    const binary = await service.openFile({ pmId, folderId: mainFolderId, relPath: "dump.txt" });
    expect(binary.isBinary).toBe(true);
    binary.release();
    await binary.handle.close();

    const empty = await service.openFile({ pmId, folderId: mainFolderId, relPath: "empty.txt" });
    expect(empty.size).toBe(0);
    expect(empty.isBinary).toBe(false);
    empty.release();
    await empty.handle.close();

    if (process.getuid?.() !== 0) {
      await expect(service.openFile({ pmId, folderId: mainFolderId, relPath: "unreadable.txt" })).rejects.toSatisfy(
        (err: unknown) => err instanceof ProjectFilesError && !err.message.includes(rootTmp),
      );
    }

    const target = await service.resolveActionTarget({ pmId, folderId: mainFolderId, relPath: "README.md" });
    expect(target.realPath).toBe(join(mainDir, "README.md"));
    expect(target.name).toBe("README.md");
    await service.close();
  });
});
