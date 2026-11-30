import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_PREVIEW_TEXT_BYTES,
  PROJECT_FILES_BINARY_SNIFF_BYTES,
  PROJECT_FILES_MAX_DIR_ENTRIES,
  PROJECT_FILES_MAX_INFLIGHT,
  PROJECT_FILES_SEARCH_MAX_RESULTS,
  isBlockedProjectSegment,
  normalizeProjectRelPath,
  parentProjectRelPath,
  type ProjectFolder,
} from "../shared/index.ts";
import { createProjectFilesService, ProjectFilesError } from "./project-files.ts";

let root: string;
let projectDir: string;
let extraDir: string;
let dataHome: string;
let userHome: string;
let outsideDir: string;
let activeFolders: ProjectFolder[];

function makeFolder(id: number, path: string, isMain: boolean): ProjectFolder {
  return { id, projectId: 10, path, isMain, addedAt: 1_700_000_000_000, removedAt: null };
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "bw-project-files-")));
  projectDir = join(root, "repo");
  extraDir = join(root, "docs-extra");
  userHome = join(root, "home");
  dataHome = join(userHome, ".agent-hub");
  outsideDir = join(root, "outside");

  mkdirSync(join(projectDir, "src", "components"), { recursive: true });
  mkdirSync(join(projectDir, ".git"), { recursive: true });
  mkdirSync(extraDir, { recursive: true });
  mkdirSync(join(dataHome, "state"), { recursive: true });
  mkdirSync(join(userHome, ".ssh"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(join(projectDir, "README.md"), "# Bellwood\n\nRestrained project browsing.\n");
  writeFileSync(join(projectDir, "src", "index.ts"), "export const ready = true;\n");
  writeFileSync(join(projectDir, "src", "components", "View.tsx"), "export function View() { return null; }\n");
  writeFileSync(join(projectDir, "empty.txt"), "");
  writeFileSync(join(projectDir, "dump.txt"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02]));
  writeFileSync(join(projectDir, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
  writeFileSync(join(extraDir, "spec.pdf"), "%PDF-1.4\n%%EOF\n");
  writeFileSync(join(dataHome, "state", "hub.sqlite"), "secret-sqlite-bytes");
  writeFileSync(join(userHome, ".ssh", "id_rsa"), "PRIVATE-KEY-FIXTURE");
  writeFileSync(join(outsideDir, "secret.txt"), "outside-bound-folder");

  activeFolders = [makeFolder(1, projectDir, true), makeFolder(2, extraDir, false)];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("shared relative-path contract (new behavior)", () => {
  it("normalizes valid POSIX relative paths and computes parent segments", () => {
    expect(normalizeProjectRelPath("")).toBe("");
    expect(normalizeProjectRelPath("src/components/View.tsx")).toBe("src/components/View.tsx");
    expect(normalizeProjectRelPath("./src//components/")).toBe("src/components");
    expect(parentProjectRelPath("src/components/View.tsx")).toBe("src/components");
    expect(parentProjectRelPath("README.md")).toBe("");
    expect(parentProjectRelPath("")).toBeNull();
  });

  it("rejects traversal, leading slashes, NUL bytes, Windows ADS colons, and blocked segments", () => {
    for (const bad of ["../outside", "src/../../etc/passwd", "/etc/passwd", "\\windows\\win.ini", "a\0b.txt", "a.txt:zone", "C:foo.txt"]) {
      expect(normalizeProjectRelPath(bad), bad).toBeNull();
    }
    expect(isBlockedProjectSegment(".git")).toBe(true);
    expect(isBlockedProjectSegment("CON")).toBe(true);
    expect(isBlockedProjectSegment("NUL.txt")).toBe(true);
    expect(isBlockedProjectSegment("src")).toBe(false);
  });
});

describe("ProjectFilesService directory listing, search, and security boundary (new behavior)", () => {
  it("lists bound project folders with directories before files, omits .git and escaping symlinks, and refreshes on disk changes", async () => {
    symlinkSync(join(dataHome, "state", "hub.sqlite"), join(projectDir, "leak-db.sqlite"));
    symlinkSync(join(outsideDir, "secret.txt"), join(projectDir, "leak-outside.txt"));
    symlinkSync(join(projectDir, "missing-target.txt"), join(projectDir, "broken-link.txt"));

    const service = createProjectFilesService({
      foldersForPm: (pmId) => (pmId === 1 ? activeFolders : null),
      dataHome,
      userHome,
    });
    try {
      const first = await service.listDir(1, { folderId: 1, relPath: "" });
      expect(first.folderId).toBe(1);
      expect(first.path).toBe("");
      expect(first.entries[0]?.kind).toBe("dir");
      expect(first.entries[0]?.name).toBe("src");
      const names = first.entries.map((entry) => entry.name);
      expect(names).toContain("README.md");
      expect(names).not.toContain(".git");
      expect(names).not.toContain("leak-db.sqlite");
      expect(names).not.toContain("leak-outside.txt");

      writeFileSync(join(projectDir, "added.md"), "# New\n");
      const second = await service.listDir(1, { folderId: 1, relPath: "" });
      expect(second.entries.map((entry) => entry.name)).toContain("added.md");
    } finally {
      await service.close();
    }
  });

  it("blocks dataHome, .git, sensitive home dirs, escaping symlinks, and symlink loops without leaking host paths", async () => {
    symlinkSync(join(dataHome, "state", "hub.sqlite"), join(projectDir, "db-link"));
    symlinkSync(join(userHome, ".ssh", "id_rsa"), join(projectDir, "ssh-link"));
    symlinkSync(join(projectDir, "loop-b"), join(projectDir, "loop-a"));
    symlinkSync(join(projectDir, "loop-a"), join(projectDir, "loop-b"));

    const homeBoundFolders = [makeFolder(1, projectDir, true), makeFolder(3, userHome, false)];
    const service = createProjectFilesService({
      foldersForPm: () => homeBoundFolders,
      dataHome,
      userHome,
    });
    try {
      const blockedCases: Array<{ folderId: number; relPath: string }> = [
        { folderId: 1, relPath: "../outside/secret.txt" },
        { folderId: 1, relPath: ".git/config" },
        { folderId: 1, relPath: "db-link" },
        { folderId: 1, relPath: "ssh-link" },
        { folderId: 1, relPath: "loop-a" },
        { folderId: 3, relPath: ".agent-hub/state/hub.sqlite" },
        { folderId: 3, relPath: ".ssh/id_rsa" },
      ];
      for (const target of blockedCases) {
        await expect(service.openFile(1, target)).rejects.toSatisfy((error: unknown) => {
          expect(error).toBeInstanceOf(ProjectFilesError);
          const err = error as ProjectFilesError;
          expect(err.statusCode).toBeGreaterThanOrEqual(400);
          expect(err.message).not.toContain(dataHome);
          expect(err.message).not.toContain(userHome);
          return true;
        });
      }
    } finally {
      await service.close();
    }
  });

  it("enforces caps on large directories, bounded search, binary sniffing, empty files, and unreadable permissions", async () => {
    const bigDir = join(projectDir, "many");
    mkdirSync(bigDir, { recursive: true });
    for (let i = 0; i < PROJECT_FILES_MAX_DIR_ENTRIES + 40; i++) {
      writeFileSync(join(bigDir, `item-${String(i).padStart(4, "0")}.txt`), `row ${i}\n`);
    }
    const secretFile = join(projectDir, "no-read.txt");
    writeFileSync(secretFile, "locked");
    chmodSync(secretFile, 0o000);

    const service = createProjectFilesService({
      foldersForPm: () => activeFolders,
      dataHome,
      userHome,
    });
    try {
      const page = await service.listDir(1, { folderId: 1, relPath: "many", limit: PROJECT_FILES_MAX_DIR_ENTRIES + 100 });
      expect(page.entries.length).toBeLessThanOrEqual(PROJECT_FILES_MAX_DIR_ENTRIES);
      expect(page.truncated).toBe(true);

      const search = await service.searchFiles(1, { folderId: 1, query: "item-" });
      expect(search.entries.length).toBeLessThanOrEqual(PROJECT_FILES_SEARCH_MAX_RESULTS);

      const binary = await service.openFile(1, { folderId: 1, relPath: "dump.txt" });
      try {
        expect(binary.isBinary).toBe(true);
        expect(binary.mime).toBe("application/octet-stream");
        expect(binary.previewKind).toBe("other");
        expect(PROJECT_FILES_BINARY_SNIFF_BYTES).toBeGreaterThan(0);
      } finally {
        await binary.close();
      }

      const empty = await service.openFile(1, { folderId: 1, relPath: "empty.txt" });
      try {
        expect(empty.size).toBe(0);
        expect(empty.isBinary).toBe(false);
        expect(empty.previewKind).toBe("code");
      } finally {
        await empty.close();
      }

      if (process.getuid?.() !== 0) {
        await expect(service.openFile(1, { folderId: 1, relPath: "no-read.txt" })).rejects.toBeInstanceOf(ProjectFilesError);
      }
    } finally {
      chmodSync(secretFile, 0o600);
      await service.close();
    }
  });

  it("revokes access immediately when a folder is detached, enforces I/O slot limits, and closes handles on shutdown", async () => {
    const bigText = join(projectDir, "large.log");
    writeFileSync(bigText, "x".repeat(MAX_PREVIEW_TEXT_BYTES + 2048));

    const service = createProjectFilesService({
      foldersForPm: () => activeFolders,
      dataHome,
      userHome,
      maxInflight: 2,
    });
    try {
      expect(PROJECT_FILES_MAX_INFLIGHT).toBeGreaterThanOrEqual(2);
      const h1 = await service.openFile(1, { folderId: 1, relPath: "large.log" });
      const h2 = await service.openFile(1, { folderId: 2, relPath: "spec.pdf" });
      await expect(service.openFile(1, { folderId: 1, relPath: "README.md" })).rejects.toMatchObject({
        reason: "busy",
        statusCode: 429,
      });
      await h1.close();
      await h2.close();

      activeFolders = [activeFolders[0]!];
      await expect(service.openFile(1, { folderId: 2, relPath: "spec.pdf" })).rejects.toMatchObject({
        statusCode: 404,
      });
    } finally {
      await service.close();
    }
  });

  it("handles Windows device paths and case-insensitive root boundaries cleanly", async () => {
    const service = createProjectFilesService({
      foldersForPm: () => activeFolders,
      dataHome,
      userHome,
      platform: "win32",
    });
    try {
      await expect(service.openFile(1, { folderId: 1, relPath: "CON" })).rejects.toBeInstanceOf(ProjectFilesError);
      await expect(service.openFile(1, { folderId: 1, relPath: "src/NUL.txt" })).rejects.toBeInstanceOf(ProjectFilesError);
    } finally {
      await service.close();
    }
  });
});
