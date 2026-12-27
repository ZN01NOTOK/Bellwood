import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { sandboxAllowsPs } from "../../../test/sandbox-probes.ts";
import { createLedger } from "../ledger/index.ts";
import * as platform from "../platform/index.ts";
import { createProcessLedger } from "../process-ledger.ts";
import { createDefaultPtyDriver } from "../platform/pty.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { startProjectTerminals } from "./service.ts";

it("opens the attached ledger folder in a native PTY and ends it when its PM is archived", async () => {
  const root = mkdtempSync(join(tmpdir(), "terminal-service-"));
  const db = openTestDb();
  const ledger = createLedger(db, { dataHome: join(root, "state"), pmHomeRoot: join(root, "pms"), personasDir: join(root, "personas") });
  const processLedger = createProcessLedger({ file: join(root, "children.json") });
  // The PTY is real. Other same-UID processes on a shared runner can deny environment reads.
  const reap = vi.spyOn(platform, "reapTaggedProcesses").mockResolvedValue({ reapedPids: [], survivingPids: [] });
  const terminals = await startProjectTerminals(db, ledger, processLedger, randomUUID(), () => {});
  try {
    const pm = ledger.createPm({ name: "Test", persona: "Testing" });
    ledger.hubCall(pm.sessionId, "project.create", { folder: root });
    const { terminal } = await terminals.open(pm.pm.id);
    expect(terminal.folderName).toBe(root.split(/[\\/]/).at(-1));
    const closed = new Promise<void>((resolve) => {
      expect(terminals.attach(terminal.id, {
        bufferedAmount: 0, readyState: 1, send() {}, close() { resolve(); },
        onMessage: () => () => {}, onClose: () => () => {},
      })).toBe(true);
    });
    ledger.archivePm(pm.pm.id);
    await closed;
    expect(terminals.get(terminal.id)?.closeReason).toBe("pm_archived");
    await expect.poll(() => terminals.activeTagIds().size).toBe(0);
    expect(reap).toHaveBeenCalledOnce();
    await expect(terminals.open(pm.pm.id)).rejects.toMatchObject({ statusCode: 409 });
  } finally {
    reap.mockRestore();
    await terminals.shutdown();
    await processLedger.shutdown();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("opens a ~ terminal in userHome for a folderless PM, preserves it across hot project bind, and enforces T9 and archive checks", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "terminal-home-service-")));
  const userHome = join(root, "user-home");
  const repo = join(root, "repo");
  mkdirSync(userHome, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const db = openTestDb();
  const ledger = createLedger(db, { dataHome: join(root, "data"), pmHomeRoot: join(root, "data", "pm-home"), personasDir: join(root, "data", "personas"), userHome });
  const processLedger = createProcessLedger({ file: join(root, "children.json") });
  if (!sandboxAllowsPs()) {
    vi.spyOn(platform, "reapTaggedProcesses").mockResolvedValue({ reapedPids: [], survivingPids: [] });
  }
  const terminals = await startProjectTerminals(db, ledger, processLedger, randomUUID(), () => {}, userHome);
  try {
    await expect(terminals.open(9999)).rejects.toMatchObject({ statusCode: 404 });

    const pm = ledger.createPm({ name: "Colab", persona: "No local repo yet" });
    const first = await terminals.open(pm.pm.id, { clientId: "home-1" });
    expect(first.reused).toBe(false);
    expect(first.terminal.folderId).toBeNull();
    expect(first.terminal.folderName).toBe("~");
    expect(first.terminal.cwd).toBe(userHome);
    expect(first.terminal.cwd).not.toContain("pm-home");

    ledger.hubCall(pm.sessionId, "project.create", { folder: repo });
    const mainFolder = db.get<{ id: number }>("SELECT id FROM project_folders WHERE is_main = 1")!;
    expect(terminals.get(first.terminal.id)?.status).toBe("running");

    const reused = await terminals.open(pm.pm.id, { clientId: "home-reattach" });
    expect(reused.reused).toBe(true);
    expect(reused.terminal.id).toBe(first.terminal.id);
    expect(reused.terminal.folderId).toBeNull();

    await expect(terminals.open(pm.pm.id, { folderId: mainFolder.id })).rejects.toMatchObject({ statusCode: 409 });

    await terminals.end(first.terminal.id);
    await expect(terminals.open(pm.pm.id, { folderId: null })).rejects.toMatchObject({ statusCode: 409 });
    // Isolate roots-scoped cleanup from concurrent non-dumpable host processes while keeping ~ terminal reaping real.
    const boundReap = sandboxAllowsPs()
      ? vi.spyOn(platform, "reapTaggedProcesses").mockResolvedValue({ reapedPids: [], survivingPids: [] })
      : undefined;
    try {
      const bound = await terminals.open(pm.pm.id, { clientId: "bound-1" });
      expect(bound.terminal.folderId).toBe(mainFolder.id);
      expect(bound.terminal.cwd).toBe(repo);
      await terminals.end(bound.terminal.id);
    } finally {
      boundReap?.mockRestore();
    }

    const pm2 = ledger.createPm({ name: "ArchivedHome", persona: "" });
    const t2 = await terminals.open(pm2.pm.id);
    const closed = new Promise<void>((resolve) => {
      expect(terminals.attach(t2.terminal.id, {
        bufferedAmount: 0, readyState: 1, send() {}, close() { resolve(); },
        onMessage: () => () => {}, onClose: () => () => {},
      })).toBe(true);
    });
    ledger.archivePm(pm2.pm.id);
    await closed;
    expect(terminals.get(t2.terminal.id)?.closeReason).toBe("pm_archived");
    await expect.poll(() => terminals.activeTagIds().size, { timeout: 10_000 }).toBe(0);
    rmSync(userHome, { recursive: true, force: true });
    await expect(terminals.open(pm2.pm.id)).rejects.toMatchObject({ statusCode: 409 });
  } finally {
    try {
      await terminals.shutdown();
    } finally {
      vi.restoreAllMocks();
      await processLedger.shutdown();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

it("starts a child with interactive stdin and stdout on the native console", async () => {
  const proc = createDefaultPtyDriver().spawn({
    program: process.execPath,
    args: ["-e", "console.log('tty=' + process.stdin.isTTY + ',' + process.stdout.isTTY); process.stdin.once('data', () => process.exit(0))"],
    cols: 90, rows: 32, cwd: tmpdir(), env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  });
  let output = "";
  let ended = false;
  const exited = new Promise<void>((resolve) => proc.onExit(() => { ended = true; resolve(); }));
  proc.onData((data) => { output += data; });
  try {
    await expect.poll(() => output, { timeout: 10_000 }).toContain("tty=true,true");
    proc.write("done\r");
    await exited;
  } finally {
    if (!ended) proc.kill();
  }
});
