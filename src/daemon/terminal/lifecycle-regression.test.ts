import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createLedger } from "../ledger/index.ts";
import { createProcessLedger } from "../process-ledger.ts";
import { ENV_SESSION_OWNER_TAG, TERMINAL_EXIT_RETAIN_MS, TERMINAL_REAP_RETRY_MS } from "../../shared/limits.ts";
import { reapTaggedProcesses as platformReap } from "../platform/process-tag.ts";
import * as platform from "../platform/index.ts";
import { migrate, openDatabase } from "../store/index.ts";
import { startProjectTerminals } from "./service.ts";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "terminal-lifecycle-"));
  const extra = join(root, "extra");
  mkdirSync(extra);
  const children = createProcessLedger({ file: join(root, "children.json") });
  const nonce = randomUUID();
  const log = vi.fn();
  const boot = async () => {
    const db = openDatabase(join(root, "ledger.sqlite"));
    migrate(db);
    const ledger = createLedger(db, { dataHome: join(root, "state"), pmHomeRoot: root, personasDir: root });
    const terminals = await startProjectTerminals(db, ledger, children, nonce, log);
    return { db, ledger, terminals };
  };
  let live = await boot();
  const pm = live.ledger.createPm({ name: "Test", mode: "manage_only", persona: "Testing" });
  live.ledger.hubCall(pm.sessionId, "project.create", { folder: root });
  return { ...live, root, extra, pm, log, async restart() {
    await live.terminals.shutdown();
    live.db.close();
    live = await boot();
    return live.terminals;
  }, async close() {
    try { await live.terminals.shutdown(); } finally {
      await children.shutdown();
      live.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  } };
}

it("keeps both original and reattach request IDs retired after End", async () => {
  vi.spyOn(platform, "reapTaggedProcesses").mockResolvedValue({ reapedPids: [], survivingPids: [] });
  const f = await fixture();
  try {
    const pm = f.pm.pm.id;
    const { terminal } = await f.terminals.open(pm, { clientId: "first" });
    expect((await f.terminals.open(pm, { clientId: "view" })).terminal.id).toBe(terminal.id);
    await f.terminals.end(terminal.id);
    for (const clientId of ["first", "view"]) {
      await expect(f.terminals.open(pm, { clientId })).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(f.terminals.list(pm)).toHaveLength(0);
    expect((await f.terminals.open(pm, { clientId: "fresh" })).terminal.id).not.toBe(terminal.id);
  } finally { await f.close(); }
});

it("rejects both ended request IDs after restart until their original deadline", async () => {
  vi.spyOn(platform, "reapTaggedProcesses").mockResolvedValue({ reapedPids: [], survivingPids: [] });
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = await fixture();
  let service = f.terminals;
  try {
    const pm = f.pm.pm.id;
    const { terminal } = await service.open(pm, { clientId: "first" });
    await service.open(pm, { clientId: "view" });
    await service.end(terminal.id);
    const deadline = Date.now() + TERMINAL_EXIT_RETAIN_MS;
    vi.setSystemTime(deadline - 1);
    service = await f.restart();
    for (const clientId of ["first", "view"]) {
      await expect(service.open(pm, { clientId })).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(service.list(pm)).toEqual([]);
    vi.setSystemTime(deadline);
    expect((await service.open(pm, { clientId: "first" })).terminal.id).not.toBe(terminal.id);
  } finally { await f.close(); }
});

it("returns conflict for the PM's detached folder and not found for an unknown folder", async () => {
  const f = await fixture();
  try {
    f.ledger.hubCall(f.pm.sessionId, "project.attach", { folder: f.extra });
    const { id } = f.db.get<{ id: number }>("SELECT id FROM project_folders WHERE is_main = 0")!;
    f.ledger.hubCall(f.pm.sessionId, "project.detach", { folder: f.extra });
    await expect(f.terminals.open(f.pm.pm.id, { folderId: id })).rejects.toMatchObject({ statusCode: 409 });
    await expect(f.terminals.open(f.pm.pm.id, { folderId: id + 1000 })).rejects.toMatchObject({ statusCode: 404 });
  } finally { await f.close(); }
});

it("reports a failed process scan on End and verifies cleanup on retry", async () => {
  const reap = vi.spyOn(platform, "reapTaggedProcesses");
  reap.mockImplementation((tag) => platformReap(tag, { platform: "darwin", runPs: async () => null }));
  const f = await fixture();
  try {
    const { terminal } = await f.terminals.open(f.pm.pm.id);
    await expect(f.terminals.end(terminal.id)).rejects.toThrow(/process table/i);
    reap.mockResolvedValue({ reapedPids: [], survivingPids: [] });
    await expect(f.terminals.end(terminal.id)).resolves.toBe(true);
    expect(reap).toHaveBeenCalledTimes(2);
  } finally { await f.close(); }
});

it("passes only the terminal's project directory to the production exit selector", async () => {
  const reap = vi.spyOn(platform, "reapTaggedProcesses").mockResolvedValue({ reapedPids: [], survivingPids: [] });
  const f = await fixture();
  try {
    const { terminal } = await f.terminals.open(f.pm.pm.id);
    await f.terminals.end(terminal.id);
    const select = reap.mock.calls.at(-1)?.[1]?.select;
    const proc = { tag: "", pid: 2, ppid: 1, pgid: 2, command: "fixture" };
    expect(select?.({ ...proc, cwd: join(terminal.cwd, "child") })).toBe(true);
    expect(select?.({ ...proc, cwd: terminal.cwd + "-outside" })).toBe(false);
    expect(select?.({ ...proc, cwd: null })).toBe(false);
  } finally { await f.close(); }
});

it("retries an unreadable startup scan and cancels recovery when the service stops", async () => {
  vi.useFakeTimers();
  const scan = vi.spyOn(platform, "scanTaggedProcesses").mockResolvedValue(null);
  const f = await fixture();
  try {
    expect(f.log).toHaveBeenCalledWith(expect.stringMatching(/recovery.*process table/i));
    await vi.advanceTimersByTimeAsync(TERMINAL_REAP_RETRY_MS);
    expect(scan).toHaveBeenCalledTimes(2);
    scan.mockResolvedValue([]);
    await vi.advanceTimersByTimeAsync(TERMINAL_REAP_RETRY_MS * 2);
    expect(scan).toHaveBeenCalledTimes(3);
  } finally { await f.close(); }
  await vi.advanceTimersByTimeAsync(TERMINAL_REAP_RETRY_MS);
  expect(scan).toHaveBeenCalledTimes(3);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps readable Linux matches when another environment cannot be read", async () => {
  const procRoot = mkdtempSync(join(tmpdir(), "terminal-proc-"));
  try {
    const tag = "term3:2:fixture";
    for (const pid of [901, 902]) {
      const dir = join(procRoot, String(pid));
      mkdirSync(dir);
      writeFileSync(join(dir, "environ"), ENV_SESSION_OWNER_TAG + "=" + tag);
    }
    chmodSync(join(procRoot, "901", "environ"), 0);
    const unreadable = vi.fn();
    const matches = await platform.scanTaggedProcesses(tag, { platform: "linux", procRoot, ownPid: 900, onUnreadableEnvironment: unreadable });
    expect(matches?.map((p) => p.pid)).toEqual([902]);
    expect(unreadable).toHaveBeenCalledWith(901, null);
  } finally { rmSync(procRoot, { recursive: true, force: true }); }
});

it("reports incomplete cleanup if a process in the project has an unreadable environment", async () => {
  const f = await fixture();
  try {
    const { terminal } = await f.terminals.open(f.pm.pm.id);
    vi.spyOn(platform, "reapTaggedProcesses").mockImplementation(async (_tag, opts) => {
      opts?.onUnreadableEnvironment?.(17, terminal.cwd);
      return { reapedPids: [19], survivingPids: [] };
    });
    await expect(f.terminals.end(terminal.id)).rejects.toThrow(/environment/i);
  } finally { await f.close(); }
});
