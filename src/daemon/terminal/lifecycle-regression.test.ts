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
  const pm = live.ledger.createPm({ name: "Test", persona: "Testing" });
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
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(platform, "scanTaggedProcesses").mockResolvedValueOnce(null).mockResolvedValue([]);
  const f = await fixture();
  try {
    const { terminal } = await f.terminals.open(f.pm.pm.id);
    const reap = vi.spyOn(platform, "reapTaggedProcesses").mockImplementation(async (_tag, opts) => {
      opts?.onUnreadableEnvironment?.(17, terminal.cwd);
      return { reapedPids: [19], survivingPids: [] };
    });
    await expect(f.terminals.end(terminal.id)).rejects.toThrow(/environment/i);
    expect(reap).toHaveBeenCalledOnce();
    expect(f.terminals.get(terminal.id)?.cleanupPending).toBe(true);
    await vi.advanceTimersByTimeAsync(TERMINAL_REAP_RETRY_MS);
    expect(reap).toHaveBeenCalledTimes(2);
    await expect(f.terminals.open(f.pm.pm.id)).rejects.toMatchObject({ statusCode: 409 });
    reap.mockResolvedValue({ reapedPids: [], survivingPids: [] });
    await vi.advanceTimersByTimeAsync(TERMINAL_REAP_RETRY_MS);
    expect(reap).toHaveBeenCalledTimes(3);
    expect(f.terminals.get(terminal.id)).toBeNull();
    vi.useRealTimers();
    expect((await f.terminals.open(f.pm.pm.id)).terminal.status).toBe("running");
  } finally { await f.close(); }
});

it.each(["folder", "home"])("blocks only the unresolved %s owner across restarts and retries without a readable tag", async (kind) => {
  const f = await fixture();
  await f.terminals.shutdown();
  const owner = kind === "folder" ? f.pm : f.ledger.createPm({ name: "Home", persona: "" });
  const other = f.ledger.createPm({ name: "Other", persona: "" });
  const folderId = f.db.get<{ id: number }>("SELECT id FROM project_folders")!.id;
  const nonce = randomUUID();
  const file = join(f.root, "owners.json");
  const children = createProcessLedger({ file: join(f.root, "separate.json") });
  const boot = () => startProjectTerminals(f.db, f.ledger, children, nonce, f.log, f.root, { locateBinary: () => process.execPath }, file);
  const scan = vi.spyOn(platform, "scanTaggedProcesses").mockResolvedValue([]);
  const reap = vi.spyOn(platform, "reapTaggedProcesses").mockResolvedValue({ reapedPids: [], survivingPids: [123] });
  let service = await boot();
  try {
    const { terminal } = await service.open(owner.pm.id);
    await expect(service.end(terminal.id)).rejects.toThrow(/left processes/);
    await expect(service.shutdown()).rejects.toThrow(/left processes/);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    scan.mockResolvedValueOnce(null);
    service = await boot();
    expect(service.recovering(owner.pm.id)).toBe(true);
    expect(service.recovering(other.pm.id)).toBe(false);
    await expect(service.open(owner.pm.id)).rejects.toMatchObject({ statusCode: 409 });
    await service.shutdown();
    service = await boot();
    await expect(service.open(owner.pm.id)).rejects.toMatchObject({ statusCode: 409 });
    if (kind === "folder") {
      await expect(service.open(owner.pm.id, { design: true, folderId, clientId: "draft" })).rejects.toMatchObject({ statusCode: 409 });
    }
    expect((await service.open(other.pm.id)).terminal.status).toBe("running");
    reap.mockResolvedValue({ reapedPids: [], survivingPids: [] });
    await vi.advanceTimersByTimeAsync(TERMINAL_REAP_RETRY_MS);
    vi.useRealTimers();
    expect(service.recovering(owner.pm.id)).toBe(false);
    expect((await service.open(owner.pm.id)).terminal.status).toBe("running");
  } finally {
    vi.useRealTimers();
    reap.mockResolvedValue({ reapedPids: [], survivingPids: [] });
    await service.shutdown();
    await children.shutdown();
    await f.close();
  }
});

it("uses exclusive_tag reaping for ~ terminals (no select or home-dir unreadable check) and recovers term<id>:home:<nonce> orphans on startup", async () => {
  const root = mkdtempSync(join(tmpdir(), "terminal-home-reap-"));
  const userHome = join(root, "home");
  mkdirSync(userHome);
  const children = createProcessLedger({ file: join(root, "children.json") });
  const nonce = "homenonce1";
  const db = openDatabase(join(root, "ledger.sqlite"));
  migrate(db);
  const ledger = createLedger(db, { dataHome: join(root, "data"), pmHomeRoot: join(root, "data", "pm-home"), personasDir: join(root, "data", "personas"), userHome });
  const scan = vi.spyOn(platform, "scanTaggedProcesses").mockResolvedValue([
    { pid: 7001, ppid: 1, pgid: 7001, tag: `term55:home:${nonce}`, command: "sleep 60", cwd: "/tmp" },
    { pid: 7002, ppid: 1, pgid: 7002, tag: `term56:${nonce}`, command: "legacy", cwd: "/tmp" },
  ]);
  const reap = vi.spyOn(platform, "reapTaggedProcesses").mockResolvedValue({ reapedPids: [7001], survivingPids: [] });
  const terminals = await startProjectTerminals(db, ledger, children, nonce, () => {}, userHome);
  try {
    expect(scan).toHaveBeenCalledTimes(1);
    expect(reap).toHaveBeenCalledTimes(1);
    expect(reap).toHaveBeenCalledWith(`term55:home:${nonce}`, { individualPids: true });

    const pm = ledger.createPm({ name: "HomeOnly", persona: "" });
    const { terminal } = await terminals.open(pm.pm.id);
    expect(terminal.folderId).toBeNull();
    reap.mockClear();
    await terminals.end(terminal.id);
    expect(reap).toHaveBeenCalledTimes(1);
    const [tag, opts] = reap.mock.calls[0]!;
    expect(tag).toMatch(new RegExp(`^term[1-9]\\d*:home:${nonce}$`));
    expect(opts).toEqual({ individualPids: true });
  } finally {
    await terminals.shutdown();
    await children.shutdown();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("ends the running folder terminal when all folders are detached and falls back to ~ on next open", async () => {
  vi.spyOn(platform, "reapTaggedProcesses").mockResolvedValue({ reapedPids: [], survivingPids: [] });
  const root = mkdtempSync(join(tmpdir(), "terminal-detach-all-"));
  const userHome = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(userHome);
  mkdirSync(repo);
  const children = createProcessLedger({ file: join(root, "children.json") });
  const db = openDatabase(join(root, "ledger.sqlite"));
  migrate(db);
  const ledger = createLedger(db, { dataHome: join(root, "data"), pmHomeRoot: join(root, "data", "pm-home"), personasDir: join(root, "data", "personas"), userHome });
  let onChangeListener: Parameters<typeof ledger.onChange>[0] | undefined;
  const wrappedLedger: typeof ledger = {
    ...ledger,
    onChange(fn) {
      onChangeListener = fn;
      return ledger.onChange(fn);
    },
  };
  const terminals = await startProjectTerminals(db, wrappedLedger, children, "detachall1", () => {}, userHome);
  try {
    const pm = ledger.createPm({ name: "DetachAll", persona: "" });
    const created = ledger.hubCall(pm.sessionId, "project.create", { folder: repo });
    const projectId = (created.data as { project: { id: number } }).project.id;
    const first = await terminals.open(pm.pm.id);
    expect(first.terminal.folderId).not.toBeNull();
    const closed = new Promise<void>((resolve) => {
      expect(terminals.attach(first.terminal.id, {
        bufferedAmount: 0, readyState: 1, send() {}, close() { resolve(); },
        onMessage: () => () => {}, onClose: () => () => {},
      })).toBe(true);
    });

    db.run("UPDATE project_folders SET is_main = 0, removed_at = ? WHERE project_id = ?", Date.now(), projectId);
    onChangeListener?.({ seq: 999, type: "folders.updated", data: { projectId, folders: [] } });
    await closed;
    expect(terminals.get(first.terminal.id)?.closeReason).toBe("folder_detached");
    await expect.poll(() => terminals.activeTagIds().size, { timeout: 10_000 }).toBe(0);

    const next = await terminals.open(pm.pm.id);
    expect(next.reused).toBe(false);
    expect(next.terminal.folderId).toBeNull();
    expect(next.terminal.folderName).toBe("~");
    expect(next.terminal.cwd).toBe(userHome);
  } finally {
    await terminals.shutdown();
    await children.shutdown();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
