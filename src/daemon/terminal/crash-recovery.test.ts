import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { sandboxAllowsPs } from "../../../test/sandbox-probes.ts";
import { ENV_SESSION_OWNER_TAG } from "../../shared/limits.ts";
import { isAlive } from "../driver/process.ts";
import { createLedger } from "../ledger/index.ts";
import * as platform from "../platform/index.ts";
import { reapTaggedProcesses, scanTaggedProcesses } from "../platform/process-tag.ts";
import { createProcessLedger } from "../process-ledger.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { startProjectTerminals } from "./service.ts";

interface Child { pid: number; tag: string; cwd: string }

it.skipIf(process.platform === "win32")("recovers the PTY's detached child after its owner crashes and preserves the sibling directory's child", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pty-crash-")));
  const project = join(root, "project");
  mkdirSync(project);
  mkdirSync(join(root, "sibling"));
  const db = openTestDb();
  const ledger = createLedger(db, { dataHome: join(root, "state"), pmHomeRoot: join(root, "pms"), personasDir: root });
  const pm = ledger.createPm({ name: "Test", persona: "Testing" });
  ledger.hubCall(pm.sessionId, "project.create", { folder: project });
  const folder = db.get<{ id: number }>("SELECT id FROM project_folders WHERE is_main = 1")!;
  const nonce = randomUUID();
  const owner = fork(new URL("../../../test/fixtures/terminal-owner.ts", import.meta.url), ["owner", root, nonce, String(folder.id)], { execArgv: [] });
  const exited = once(owner, "exit");
  const read = (role: string): Child => JSON.parse(readFileSync(join(root, role + ".json"), "utf8"));
  const children = createProcessLedger({ file: join(root, "children.json") });
  const roles = ["pty", "inside", "outside"];
  try {
    await Promise.race([once(owner, "message"), exited.then(() => { throw new Error("Fixture exited before tracking the PTY"); })]);
    await expect.poll(() => roles.map(read).every((p) => isAlive(p.pid)), { timeout: 5000 }).toBe(true);
    const rows = roles.map(read);
    owner.kill("SIGKILL");
    await exited;
    expect(isAlive(rows[1]!.pid)).toBe(true);
    if (!sandboxAllowsPs()) {
      const table: platform.ListTaggedProcessesOptions = {
        platform: "darwin",
        runPs: async () => rows.filter((p) => isAlive(p.pid)).map((p) =>
          `${p.pid} 1 ${p.pid} ${process.getuid!()} fixture ${ENV_SESSION_OWNER_TAG}=${p.tag}`).join("\n"),
        cwdOf: async () => new Map(rows.map((p) => [p.pid, p.cwd])),
      };
      vi.spyOn(platform, "scanTaggedProcesses").mockImplementation((tag) => scanTaggedProcesses(tag, table));
      vi.spyOn(platform, "reapTaggedProcesses").mockImplementation((tag, opts) => reapTaggedProcesses(tag, { ...opts, ...table }));
    }
    await children.reapStale();
    const log = vi.fn();
    const service = await startProjectTerminals(db, ledger, children, nonce, log);
    try {
      for (const [message] of log.mock.calls) {
        expect(message).toMatch(/^Terminal (cleanup|recovery) could not verify all process environments$/);
      }
      expect(rows.map((p) => isAlive(p.pid))).toEqual([false, false, true]);
    } finally { await service.shutdown(); }
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    await exited;
    for (const role of roles) {
      try { process.kill(read(role).pid, "SIGKILL"); } catch {}
    }
    vi.restoreAllMocks();
    await children.shutdown();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

it.skipIf(process.platform === "win32")("recovers a home-scoped terminal's detached children anywhere via exclusive_tag after owner crash", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pty-home-crash-")));
  const home = join(root, "project");
  mkdirSync(home);
  mkdirSync(join(root, "sibling"));
  const db = openTestDb();
  const ledger = createLedger(db, { dataHome: join(root, "state"), pmHomeRoot: join(root, "pms"), personasDir: root, userHome: home });
  ledger.createPm({ name: "HomeTest", persona: "Testing" });
  const nonce = randomUUID();
  const owner = fork(new URL("../../../test/fixtures/terminal-owner.ts", import.meta.url), ["owner", root, nonce, "home"], { execArgv: [] });
  const exited = once(owner, "exit");
  const read = (role: string): Child => JSON.parse(readFileSync(join(root, role + ".json"), "utf8"));
  const children = createProcessLedger({ file: join(root, "children.json") });
  const roles = ["pty", "inside", "outside"];
  try {
    await Promise.race([once(owner, "message"), exited.then(() => { throw new Error("Fixture exited before tracking the PTY"); })]);
    await expect.poll(() => roles.map(read).every((p) => isAlive(p.pid)), { timeout: 5000 }).toBe(true);
    const rows = roles.map(read);
    expect(rows[0]!.tag).toMatch(new RegExp(`^term[1-9]\\d*:home:${nonce}$`));
    owner.kill("SIGKILL");
    await exited;
    expect(isAlive(rows[1]!.pid)).toBe(true);
    expect(isAlive(rows[2]!.pid)).toBe(true);
    if (!sandboxAllowsPs()) {
      const table: platform.ListTaggedProcessesOptions = {
        platform: "darwin",
        runPs: async () => rows.filter((p) => isAlive(p.pid)).map((p) =>
          `${p.pid} 1 ${p.pid} ${process.getuid!()} fixture ${ENV_SESSION_OWNER_TAG}=${p.tag}`).join("\n"),
        cwdOf: async () => new Map(rows.map((p) => [p.pid, p.cwd])),
      };
      vi.spyOn(platform, "scanTaggedProcesses").mockImplementation((tag) => scanTaggedProcesses(tag, table));
      vi.spyOn(platform, "reapTaggedProcesses").mockImplementation((tag, opts) => reapTaggedProcesses(tag, { ...opts, ...table }));
    }
    await children.reapStale();
    const log = vi.fn();
    const service = await startProjectTerminals(db, ledger, children, nonce, log, home);
    try {
      expect(rows.map((p) => isAlive(p.pid))).toEqual([false, false, false]);
    } finally { await service.shutdown(); }
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    await exited;
    for (const role of roles) {
      try { process.kill(read(role).pid, "SIGKILL"); } catch {}
    }
    vi.restoreAllMocks();
    await children.shutdown();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
