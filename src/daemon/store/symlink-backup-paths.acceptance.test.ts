import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareBackupPublication, sameBackupPath, writeMigrationAnchor } from "./backup-rotation.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agent-hub-symlink-backup-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("symlink-safe backup path identity and macOS symlinked TMPDIR migration recovery (S1)", () => {
  it.skipIf(process.platform === "win32")("matches canonical and symlinked backup paths via sameBackupPath while rejecting distinct files", () => {
    const realDir = join(root, "real-state");
    const linkDir = join(root, "link-state");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir);

    const realBak = join(realpathSync.native(realDir), "hub.sqlite.bak-1-20261128T080100Z");
    const linkBak = join(linkDir, "hub.sqlite.bak-1-20261128T080100Z");
    const otherBak = join(realDir, "hub.sqlite.bak-1-20261128T080200Z");
    writeFileSync(realBak, "v1");
    writeFileSync(otherBak, "v1-other");

    expect(sameBackupPath(realBak, linkBak)).toBe(true);
    expect(sameBackupPath(linkBak, realBak)).toBe(true);
    expect(sameBackupPath(realBak, otherBak)).toBe(false);
    expect(sameBackupPath(join(linkDir, "nonexistent.bak"), join(realDir, "nonexistent.bak"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("recognizes replaceAnchored in prepareBackupPublication when dbFile is symlinked and replaceAnchored is canonical", () => {
    const realDir = join(root, "real-pub");
    const linkDir = join(root, "link-pub");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir);

    const realDb = join(realpathSync.native(realDir), "hub.sqlite");
    const linkDb = join(linkDir, "hub.sqlite");
    const realBak = join(realpathSync.native(realDir), "hub.sqlite.bak-1-20261128T080100Z");
    writeFileSync(realDb, "");
    writeFileSync(realBak, "v1");
    writeMigrationAnchor(realDb, { fromVersion: 1, lastVersion: 1, backupFile: realBak });

    const target = prepareBackupPublication(linkDb, 1, realBak);
    expect(target).toBeDefined();
    expect(sameBackupPath(target!, realBak)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "passes src/daemon/store/migrate.test.ts rollback preservation when TMPDIR points through a symlink",
    { timeout: 30_000 },
    () => {
      const realTmp = join(root, "real-tmp");
      const linkTmp = join(root, "symlink-tmp");
      mkdirSync(realTmp, { recursive: true });
      symlinkSync(realTmp, linkTmp);

      const repoRoot = resolve(import.meta.dirname, "../../..");
      const vitestBin = join(repoRoot, "node_modules", "vitest", "vitest.mjs");
      const run = spawnSync(
        process.execPath,
        [
          vitestBin,
          "run",
          "--project=node",
          "src/daemon/store/migrate.test.ts",
          "-t",
          "preserves the pre-upgrade rollback backup across three consecutive restarts",
        ],
        {
          cwd: repoRoot,
          env: { ...process.env, TMPDIR: linkTmp, TEMP: linkTmp, TMP: linkTmp },
          encoding: "utf8",
        },
      );
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    },
  );
});
