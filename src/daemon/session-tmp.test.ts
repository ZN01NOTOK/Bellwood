import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_TMP_DIR_PREFIX, SESSION_TMP_ORPHAN_RETENTION_MS } from "../shared/limits.ts";
import { createDaemonSessionScope, createSessionTmpStore, shortOsTmpRoot } from "./session-tmp.ts";

let root: string;
let ledgerFile: string;
let tmpRoot: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "session-tmp-test-")));
  ledgerFile = join(root, "state", "session-tmp.json");
  tmpRoot = join(root, "tmp");
  mkdirSync(tmpRoot, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("SessionTmpStore", () => {
  it("returns a realpath-resolved short temp root fitting macOS Unix socket path limits", () => {
    const posixLong = shortOsTmpRoot({
      platform: "darwin",
      osTmpDir: "/var/folders/xx/very_long_macos_per_user_temp_directory_name/T",
    });
    if (existsSync("/tmp")) {
      expect(Buffer.byteLength(posixLong)).toBeLessThanOrEqual(40);
    }
    const winRoot = shortOsTmpRoot({ platform: "win32", osTmpDir: tmpRoot });
    expect(winRoot).toBe(realpathSync.native(tmpRoot));
  });

  it("creates a 0700 SESSION_TMP_DIR_PREFIX directory on allocate and persists it in state/session-tmp.json", () => {
    const store = createSessionTmpStore({ ledgerFile, tmpRoot, now: () => 1_000 });
    const allocated = store.allocate(42);
    expect(existsSync(allocated)).toBe(true);
    expect(basename(allocated).startsWith(SESSION_TMP_DIR_PREFIX)).toBe(true);
    expect(basename(allocated).startsWith(store.ownerPrefix)).toBe(true);
    expect(store.isSessionTmpPath(join(allocated, "vitest", "cache"))).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(allocated).mode & 0o777).toBe(0o700);
    }
    expect(store.get(42)).toBe(allocated);
    const persisted = JSON.parse(readFileSync(ledgerFile, "utf8")) as { entries: Array<{ sessionId: number; path: string }> };
    expect(persisted.entries).toEqual([{ sessionId: 42, path: allocated, createdAt: 1_000 }]);
  });

  it("reuses an existing tracked directory when allocate is called twice for the same session", () => {
    const store = createSessionTmpStore({ ledgerFile, tmpRoot, now: () => 2_000 });
    const first = store.allocate(7);
    writeFileSync(join(first, "marker.txt"), "ok");
    const second = store.allocate(7);
    expect(second).toBe(first);
    expect(existsSync(join(second, "marker.txt"))).toBe(true);
    expect(store.listTracked()).toHaveLength(1);
  });

  it("removes the tracked directory and ledger entry on remove and succeeds when already absent", async () => {
    const store = createSessionTmpStore({ ledgerFile, tmpRoot, now: () => 3_000 });
    const dir = store.allocate(9);
    writeFileSync(join(dir, "temp.bin"), "payload");
    expect(await store.remove(9)).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(store.get(9)).toBeNull();
    expect(store.listTracked()).toEqual([]);

    // Removing a tracked entry whose directory was already deleted still cleans the ledger.
    const dir2 = store.allocate(10);
    rmSync(dir2, { recursive: true, force: true });
    expect(await store.remove(10)).toBe(true);
    expect(store.get(10)).toBeNull();
    expect(await store.remove(999)).toBe(false);
  });

  it("sweeps tracked directories for non-active sessions and stale orphaned prefix directories while keeping active sessions untouched", async () => {
    const nowMs = 10_000_000;
    const store = createSessionTmpStore({ ledgerFile, tmpRoot, now: () => nowMs });
    const activeDir = store.allocate(1);
    const deadDir = store.allocate(2);

    // Unmanaged stale orphan (older than SESSION_TMP_ORPHAN_RETENTION_MS) and fresh unmanaged dir.
    const staleOrphan = join(tmpRoot, `${store.ownerPrefix}stale-orphan`);
    const freshOrphan = join(tmpRoot, `${store.ownerPrefix}fresh-orphan`);
    const unrelatedDir = join(tmpRoot, "other-tool-dir");
    for (const d of [staleOrphan, freshOrphan, unrelatedDir]) mkdirSync(d, { recursive: true });
    const oldTime = new Date(nowMs - SESSION_TMP_ORPHAN_RETENTION_MS - 10_000);
    const freshTime = new Date(nowMs - 5_000);
    utimesSync(staleOrphan, oldTime, oldTime);
    utimesSync(freshOrphan, freshTime, freshTime);
    utimesSync(unrelatedDir, oldTime, oldTime);

    const res = await store.sweepOrphans(new Set([1]));
    expect(res.failedPaths).toEqual([]);
    expect(res.removedPaths).toContain(deadDir);
    expect(res.removedPaths).toContain(staleOrphan);
    expect(existsSync(activeDir)).toBe(true);
    expect(existsSync(deadDir)).toBe(false);
    expect(existsSync(staleOrphan)).toBe(false);
    expect(existsSync(freshOrphan)).toBe(true);
    expect(existsSync(unrelatedDir)).toBe(true);
    expect(store.listTracked().map((e) => e.sessionId)).toEqual([1]);
  });

  it("never deletes another data directory's live temp dir or a user's bw-* directory in a shared temp root", async () => {
    const nowMs = Date.now();
    const twoHoursAgo = new Date(nowMs - 2 * 60 * 60 * 1000);
    const a = createSessionTmpStore({ ledgerFile: join(root, "stateA", "session-tmp.json"), tmpRoot });
    const b = createSessionTmpStore({ ledgerFile: join(root, "stateB", "session-tmp.json"), tmpRoot });
    expect(a.ownerPrefix).not.toBe(b.ownerPrefix);
    const liveOfA = a.allocate(7);
    mkdirSync(join(liveOfA, "vitest-cache"));
    utimesSync(liveOfA, twoHoursAgo, twoHoursAgo);
    const userDir = join(tmpRoot, "bw-user-notes");
    mkdirSync(userDir);
    utimesSync(userDir, twoHoursAgo, twoHoursAgo);
    const strayOfB = join(tmpRoot, `${b.ownerPrefix}crashed`);
    mkdirSync(strayOfB);
    utimesSync(strayOfB, twoHoursAgo, twoHoursAgo);

    const res = await b.sweepOrphans(new Set());
    expect(res.removedPaths).toEqual([strayOfB]);
    expect(existsSync(liveOfA)).toBe(true);
    expect(existsSync(userDir)).toBe(true);
    expect(b.isSessionTmpPath(liveOfA)).toBe(false);
  });

  it("keeps the same process tag nonce across daemon restarts on one data directory and a different one per data directory", () => {
    const first = createDaemonSessionScope({ ledgerFile: join(root, "state", "session-tmp.json"), env: {} });
    const restarted = createDaemonSessionScope({ ledgerFile: join(root, "state", "session-tmp.json"), env: {} });
    const other = createDaemonSessionScope({ ledgerFile: join(root, "other-state", "session-tmp.json"), env: {} });
    expect(restarted.tagNonce).toBe(first.tagNonce);
    expect(restarted.ownerTag(5)).toBe(first.ownerTag(5));
    expect(other.tagNonce).not.toBe(first.tagNonce);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "removes tracked dirs containing 0o100 and nested 0o500/0o000 subdirs without altering external symlink targets",
    async () => {
      const store = createSessionTmpStore({ ledgerFile, tmpRoot, now: () => 4_000 });
      const dir = store.allocate(77);
      const externalDir = join(root, "external-ro");
      mkdirSync(externalDir, { recursive: true });
      writeFileSync(join(externalDir, "keep.txt"), "safe");

      const scmemDir = join(dir, "bw-scmem-deadbeef01");
      const nestedOuter = join(dir, "nested-000");
      const nestedInner = join(nestedOuter, "inner-500");
      mkdirSync(join(scmemDir, "leaf"), { recursive: true });
      writeFileSync(join(scmemDir, "leaf", "MEMORY.md"), "snapshot");
      mkdirSync(nestedInner, { recursive: true });
      writeFileSync(join(nestedInner, "artifact.txt"), "go-mod");
      symlinkSync(externalDir, join(dir, "ext-link"));
      symlinkSync(externalDir, join(nestedInner, "deep-ext-link"));

      chmodSync(externalDir, 0o500);
      chmodSync(scmemDir, 0o100);
      chmodSync(nestedInner, 0o500);
      chmodSync(nestedOuter, 0o000);

      try {
        expect(await store.remove(77)).toBe(true);
        expect(existsSync(dir)).toBe(false);
        expect(store.get(77)).toBeNull();
        expect(store.listTracked()).toEqual([]);
        expect(existsSync(join(externalDir, "keep.txt"))).toBe(true);
        expect(lstatSync(externalDir).mode & 0o777).toBe(0o500);
      } finally {
        for (const p of [nestedOuter, nestedInner, scmemDir, externalDir]) {
          try {
            chmodSync(p, 0o700);
          } catch {
          }
        }
      }
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "sweeps both tracked and untracked orphan dirs with 0o100 and nested 0o500/0o000 subdirs without touching external symlinks",
    async () => {
      const nowMs = 20_000_000;
      const store = createSessionTmpStore({ ledgerFile, tmpRoot, now: () => nowMs });
      const trackedOrphan = store.allocate(88);
      const untrackedOrphan = join(tmpRoot, `${store.ownerPrefix}untracked-ro`);
      mkdirSync(untrackedOrphan, { recursive: true });

      const externalDir = join(root, "external-sweep-ro");
      mkdirSync(externalDir, { recursive: true });
      writeFileSync(join(externalDir, "keep.txt"), "safe");

      const trackedScmem = join(trackedOrphan, "bw-scmem-1122334455");
      const trackedNested = join(trackedOrphan, "mod-500", "deep-000");
      mkdirSync(trackedScmem, { recursive: true });
      writeFileSync(join(trackedScmem, "token.txt"), "x");
      mkdirSync(trackedNested, { recursive: true });
      writeFileSync(join(trackedNested, "pkg.go"), "package p");
      symlinkSync(externalDir, join(trackedOrphan, "ext-link"));

      const untrackedScmem = join(untrackedOrphan, "bw-scmem-6677889900");
      const untrackedNested = join(untrackedOrphan, "ro-500");
      mkdirSync(untrackedScmem, { recursive: true });
      writeFileSync(join(untrackedScmem, "token.txt"), "y");
      mkdirSync(untrackedNested, { recursive: true });
      writeFileSync(join(untrackedNested, "data.bin"), "z");
      symlinkSync(externalDir, join(untrackedOrphan, "ext-link"));

      const oldTime = new Date(nowMs - SESSION_TMP_ORPHAN_RETENTION_MS - 10_000);
      utimesSync(untrackedOrphan, oldTime, oldTime);

      chmodSync(externalDir, 0o500);
      chmodSync(trackedScmem, 0o100);
      chmodSync(trackedNested, 0o000);
      chmodSync(join(trackedOrphan, "mod-500"), 0o500);
      chmodSync(untrackedScmem, 0o100);
      chmodSync(untrackedNested, 0o500);

      try {
        const res = await store.sweepOrphans(new Set());
        expect(res.failedPaths).toEqual([]);
        expect(res.removedPaths).toContain(trackedOrphan);
        expect(res.removedPaths).toContain(untrackedOrphan);
        expect(existsSync(trackedOrphan)).toBe(false);
        expect(existsSync(untrackedOrphan)).toBe(false);
        expect(store.listTracked()).toEqual([]);
        expect(existsSync(join(externalDir, "keep.txt"))).toBe(true);
        expect(lstatSync(externalDir).mode & 0o777).toBe(0o500);
      } finally {
        for (const p of [
          join(trackedOrphan, "mod-500"),
          trackedNested,
          trackedScmem,
          untrackedNested,
          untrackedScmem,
          externalDir,
        ]) {
          try {
            chmodSync(p, 0o700);
          } catch {
          }
        }
      }
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses to chmod or remove a ledger entry that points outside tmpRoot or was replaced with a symlink to an external 0o500 directory",
    async () => {
      const store = createSessionTmpStore({ ledgerFile, tmpRoot, now: () => 5_000 });
      const dir = store.allocate(91);
      const externalDir = join(root, "external-target");
      mkdirSync(externalDir, { recursive: true });
      writeFileSync(join(externalDir, "keep.txt"), "intact");
      chmodSync(externalDir, 0o500);

      rmSync(dir, { recursive: true, force: true });
      symlinkSync(externalDir, dir);

      const outsideLedger = join(root, "state-outside", "session-tmp.json");
      mkdirSync(join(root, "state-outside"), { recursive: true });
      writeFileSync(
        outsideLedger,
        JSON.stringify({ version: 1, entries: [{ sessionId: 92, path: externalDir, createdAt: 5_000 }] }),
      );
      const tamperedStore = createSessionTmpStore({ ledgerFile: outsideLedger, tmpRoot, now: () => 5_000 });

      try {
        expect(await store.remove(91)).toBe(false);
        expect(existsSync(join(externalDir, "keep.txt"))).toBe(true);
        expect(lstatSync(externalDir).mode & 0o777).toBe(0o500);

        const res = await store.sweepOrphans(new Set());
        expect(res.failedPaths).toContain(dir);
        expect(existsSync(join(externalDir, "keep.txt"))).toBe(true);
        expect(lstatSync(externalDir).mode & 0o777).toBe(0o500);

        expect(await tamperedStore.remove(92)).toBe(false);
        const tamperedRes = await tamperedStore.sweepOrphans(new Set());
        expect(tamperedRes.failedPaths).toContain(externalDir);
        expect(existsSync(join(externalDir, "keep.txt"))).toBe(true);
        expect(lstatSync(externalDir).mode & 0o777).toBe(0o500);
      } finally {
        try {
          chmodSync(externalDir, 0o700);
        } catch {
        }
      }
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "rejects trailing-slash and dot-segment symlinked ledger paths across allocate, remove, and sweepOrphans while still cleaning real 0o000 dirs",
    async () => {
      const seedStore = createSessionTmpStore({ ledgerFile, tmpRoot, now: () => 6_000 });
      const external500 = join(root, "external-trailing-500");
      const external000 = join(root, "external-trailing-000");
      mkdirSync(external500, { recursive: true });
      writeFileSync(join(external500, "keep.txt"), "safe-500");
      mkdirSync(external000, { recursive: true });
      writeFileSync(join(external000, "keep.txt"), "safe-000");

      const sym500 = join(tmpRoot, `${seedStore.ownerPrefix}sym500`);
      const sym000 = join(tmpRoot, `${seedStore.ownerPrefix}sym000`);
      symlinkSync(external500, sym500);
      symlinkSync(external000, sym000);

      const real000 = join(tmpRoot, `${seedStore.ownerPrefix}real000`);
      mkdirSync(real000, { recursive: true });
      writeFileSync(join(real000, "inside.txt"), "bye");

      chmodSync(external500, 0o500);
      chmodSync(external000, 0o000);
      chmodSync(real000, 0o000);

      const variants = [
        `${sym500}/`,
        `${sym500}///`,
        `${sym500}/.`,
        `${tmpRoot}/./${seedStore.ownerPrefix}sym500`,
        `${tmpRoot}//${seedStore.ownerPrefix}sym500`,
        `${sym000}/`,
        `${sym000}///`,
        `${sym000}/.`,
      ];
      mkdirSync(join(root, "state"), { recursive: true });
      writeFileSync(
        ledgerFile,
        JSON.stringify({
          version: 1,
          entries: [
            ...variants.map((path, idx) => ({ sessionId: 100 + idx, path, createdAt: 6_000 })),
            { sessionId: 200, path: real000, createdAt: 6_000 },
            { sessionId: 201, path: `${sym500}/`, createdAt: 6_000 },
          ],
        }),
      );

      const store = createSessionTmpStore({ ledgerFile, tmpRoot, now: () => 6_000 });
      try {
        const allocated = store.allocate(201);
        expect(allocated).not.toBe(`${sym500}/`);
        expect(lstatSync(allocated).isDirectory()).toBe(true);
        expect(lstatSync(allocated).isSymbolicLink()).toBe(false);

        for (let i = 0; i < variants.length; i++) {
          expect(await store.remove(100 + i)).toBe(false);
        }

        const res = await store.sweepOrphans(new Set([201]));
        for (const variant of variants) {
          expect(res.failedPaths).toContain(variant);
        }
        expect(res.removedPaths).toContain(real000);
        expect(existsSync(real000)).toBe(false);
        expect(store.listTracked().map((e) => e.sessionId).sort((a, b) => a - b)).toEqual([
          ...variants.map((_, idx) => 100 + idx),
          201,
        ]);

        expect(lstatSync(external500).mode & 0o777).toBe(0o500);
        expect(lstatSync(external000).mode & 0o777).toBe(0o000);
        expect(readFileSync(join(external500, "keep.txt"), "utf8")).toBe("safe-500");
        chmodSync(external000, 0o700);
        expect(readFileSync(join(external000, "keep.txt"), "utf8")).toBe("safe-000");
        chmodSync(external000, 0o000);
      } finally {
        for (const p of [external500, external000, real000]) {
          try {
            chmodSync(p, 0o700);
          } catch {
          }
        }
      }
    },
  );
});
