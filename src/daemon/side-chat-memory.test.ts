import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_TMP_ORPHAN_RETENTION_MS } from "../shared/limits.ts";
import { DriverError } from "../shared/index.ts";
import { createSideChatMemoryStore, type SideChatMemoryStore } from "./side-chat-memory.ts";

let work: string;
let stateDir: string;
let tmpRoot: string;
let ledgerFile: string;
let stores: SideChatMemoryStore[];

beforeEach(() => {
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-scmem-test-")));
  stateDir = join(work, "state");
  tmpRoot = join(work, "tmp");
  ledgerFile = join(stateDir, "side-chat-memory.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(tmpRoot, { recursive: true });
  stores = [];
});

afterEach(async () => {
  for (const store of stores) {
    await store.sweepOrphans(new Set());
    store.cleanupEmptyRoot();
    if (process.platform !== "win32" && existsSync(store.root)) {
      try {
        chmodSync(store.root, 0o700);
      } catch {
      }
    }
  }
  rmSync(work, { recursive: true, force: true });
});

function makeStore(now?: () => number): SideChatMemoryStore {
  const store = createSideChatMemoryStore({ ledgerFile, tmpRoot, ...(now ? { now } : {}) });
  stores.push(store);
  return store;
}

describe("SideChatMemoryStore", () => {
  it("allocates 128-bit random per-session dirs inside a non-listable root while keeping own dir readable", () => {
    const store = makeStore();
    const a = store.allocate(10);
    const b = store.allocate(11);
    expect(a.created).toBe(true);
    expect(b.created).toBe(true);
    expect(a.path).not.toBe(b.path);
    expect(basename(a.path)).toMatch(/^[0-9a-f]{32}$/);
    expect(basename(b.path)).toMatch(/^[0-9a-f]{32}$/);

    writeFileSync(join(a.path, "MEMORY.md"), "PM1");
    writeFileSync(join(b.path, "MEMORY.md"), "PM2");
    expect(readFileSync(join(a.path, "MEMORY.md"), "utf8")).toBe("PM1");
    expect(readdirSync(a.path)).toEqual(["MEMORY.md"]);

    if (process.getuid?.() !== 0) {
      expect(() => readdirSync(store.root)).toThrow();
    }
  });

  it("returns the same path across turns and daemon restarts, and recreates if the directory disappeared on disk", () => {
    const s1 = makeStore();
    const first = s1.allocate(42);
    expect(first.created).toBe(true);
    writeFileSync(join(first.path, "MEMORY.md"), "FROZEN");

    const again = s1.allocate(42);
    expect(again).toEqual({ path: first.path, created: false });

    const restarted = makeStore();
    const afterRestart = restarted.allocate(42);
    expect(afterRestart).toEqual({ path: first.path, created: false });
    expect(readFileSync(join(afterRestart.path, "MEMORY.md"), "utf8")).toBe("FROZEN");

    if (process.platform !== "win32") chmodSync(s1.root, 0o300);
    rmSync(first.path, { recursive: true, force: true });
    if (process.platform !== "win32") chmodSync(s1.root, 0o100);

    const recovered = restarted.allocate(42);
    expect(recovered.created).toBe(true);
    expect(recovered.path).not.toBe(first.path);
  });

  it("removes a session snapshot on exit while keeping root mounted for active workers, and removes empty root on cleanupEmptyRoot", async () => {
    const store = makeStore();
    const a = store.allocate(1);
    const b = store.allocate(2);
    writeFileSync(join(a.path, "MEMORY.md"), "A");
    writeFileSync(join(b.path, "MEMORY.md"), "B");

    expect(await store.remove(1)).toBe(true);
    expect(existsSync(a.path)).toBe(false);
    expect(store.get(1)).toBeNull();
    expect(existsSync(b.path)).toBe(true);
    expect(store.cleanupEmptyRoot()).toBe(false);

    expect(await store.remove(2)).toBe(true);
    expect(existsSync(b.path)).toBe(false);
    expect(existsSync(store.root)).toBe(true);
    expect(store.cleanupEmptyRoot()).toBe(true);
    expect(existsSync(store.root)).toBe(false);
  });

  it("ensureRoot creates a non-listable root before any side chat starts and fails closed when locking fails", () => {
    const store = makeStore();
    expect(existsSync(store.root)).toBe(false);
    expect(store.ensureRoot()).toBe(store.root);
    expect(existsSync(store.root)).toBe(true);
    if (process.getuid?.() !== 0) {
      expect(() => readdirSync(store.root)).toThrow();
    }

    const broken = createSideChatMemoryStore({
      ledgerFile: join(stateDir, "broken-scmem.json"),
      tmpRoot: join(work, "tmp-broken"),
      lockListing: () => {
        throw new Error("chmod denied");
      },
    });
    stores.push(broken);
    expect(() => broken.ensureRoot()).toThrow(DriverError);
    expect(() => broken.allocate(1)).toThrow(DriverError);
  });

  it("sweeps ended tracked sessions and stale untracked snapshots while keeping active sessions intact", async () => {
    let nowMs = 1_000_000_000;
    const store = makeStore(() => nowMs);
    const active = store.allocate(10);
    const ended = store.allocate(11);
    writeFileSync(join(active.path, "MEMORY.md"), "ACTIVE");
    writeFileSync(join(ended.path, "MEMORY.md"), "ENDED");

    const staleUntracked = join(store.root, "f".repeat(32));
    if (process.platform !== "win32") chmodSync(store.root, 0o300);
    mkdirSync(staleUntracked, { mode: 0o700 });
    writeFileSync(join(staleUntracked, "MEMORY.md"), "STALE");
    const oldSec = (nowMs - SESSION_TMP_ORPHAN_RETENTION_MS - 60_000) / 1000;
    utimesSync(staleUntracked, oldSec, oldSec);
    if (process.platform !== "win32") chmodSync(store.root, 0o100);

    const res = await store.sweepOrphans(new Set([10]));
    expect(res.failedPaths).toEqual([]);
    expect(res.removedPaths).toContain(ended.path);
    expect(res.removedPaths).toContain(staleUntracked);
    expect(existsSync(active.path)).toBe(true);
    expect(existsSync(ended.path)).toBe(false);
    expect(existsSync(staleUntracked)).toBe(false);
    if (process.getuid?.() !== 0) {
      expect(() => readdirSync(store.root)).toThrow();
    }
  });

  it("rejects a symlinked side-chat memory root and never follows it during sweepOrphans", async () => {
    const store = makeStore();
    const decoy = join(work, "decoy");
    mkdirSync(decoy, { recursive: true });
    symlinkSync(decoy, store.root);
    expect(() => store.allocate(1)).toThrow(/symlink/i);
    await store.sweepOrphans(new Set());
    expect(() => readdirSync(decoy)).not.toThrow();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("relocks root against listing on the existing-entry fast path after an unclean restart", () => {
    const store = makeStore();
    const first = store.allocate(55);
    chmodSync(store.root, 0o700);
    const restarted = makeStore();
    expect(restarted.allocate(55)).toEqual({ path: first.path, created: false });
    expect(() => readdirSync(store.root)).toThrow();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "removes and sweeps snapshots containing 0o100/0o500/0o000 subdirs or read-only snapshot dirs while keeping root locked and external symlinks untouched",
    async () => {
      const store = makeStore();
      const removed = store.allocate(61);
      const swept = store.allocate(62);
      const externalDir = join(work, "external-ro");
      mkdirSync(externalDir, { recursive: true });
      writeFileSync(join(externalDir, "keep.txt"), "safe");

      const removedSub = join(removed.path, "ro-100");
      mkdirSync(removedSub, { recursive: true });
      writeFileSync(join(removedSub, "a.txt"), "a");
      symlinkSync(externalDir, join(removed.path, "ext-link"));

      const sweptNested = join(swept.path, "outer-000", "inner-500");
      mkdirSync(sweptNested, { recursive: true });
      writeFileSync(join(sweptNested, "b.txt"), "b");
      symlinkSync(externalDir, join(swept.path, "ext-link"));

      chmodSync(externalDir, 0o500);
      chmodSync(removedSub, 0o100);
      chmodSync(removed.path, 0o500);
      chmodSync(sweptNested, 0o500);
      chmodSync(join(swept.path, "outer-000"), 0o000);
      chmodSync(swept.path, 0o100);

      try {
        expect(await store.remove(61)).toBe(true);
        expect(existsSync(removed.path)).toBe(false);

        const res = await store.sweepOrphans(new Set());
        expect(res.failedPaths).toEqual([]);
        expect(res.removedPaths).toContain(swept.path);
        expect(existsSync(swept.path)).toBe(false);
        expect(() => readdirSync(store.root)).toThrow();
        expect(existsSync(join(externalDir, "keep.txt"))).toBe(true);
        expect(lstatSync(externalDir).mode & 0o777).toBe(0o500);
      } finally {
        for (const p of [removed.path, removedSub, swept.path, join(swept.path, "outer-000"), sweptNested, externalDir]) {
          try {
            chmodSync(p, 0o700);
          } catch {
          }
        }
      }
    },
  );
});
