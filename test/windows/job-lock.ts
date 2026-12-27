import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, vi } from "vitest";
import { queryWin32WhoLocks } from "../../src/daemon/platform/index.ts";
import type { watchWindowsJob } from "../../src/daemon/platform/win32/protected-job.ts";
import { TEST_CHILD_EXIT_WAIT_MS, WIN_HELPER_PROBE_TIMEOUT_MS } from "../../src/shared/limits.ts";
import { writeDiagLog } from "./diag-helper.ts";

export type Session = ReturnType<typeof watchWindowsJob>;
type Note = (event: string) => void;

export function holder() {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const exe = join(root, "apps", "windows", "target", "release", "examples", "job-lock.exe");
  if (!existsSync(exe)) {
    throw new Error("Run cargo build --release --manifest-path apps/windows/Cargo.toml -p fusa-win-helper --example job-lock --locked");
  }
  return exe;
}

export const writer = `
  const fs = require("node:fs");
  function publish(name, value) {
    fs.writeFileSync(name + ".tmp", String(value));
    fs.renameSync(name + ".tmp", name);
  }
  publish("ran", process.pid);
  const leaf = require("node:child_process").spawn(process.argv[1], process.argv.slice(2), {
    detached: true, stdio: ["ignore", "ignore", "pipe"], windowsHide: true
  });
  let stderr = "";
  leaf.stderr?.on("data", chunk => { stderr = (stderr + chunk).slice(0, 512); });
  function fail(reason, code) {
    publish("failure", reason + " " + stderr);
    process.exit(code);
  }
  leaf.once("error", err => fail("spawn " + err, 99));
  leaf.once("exit", (code, signal) => fail("exit " + code + " signal " + signal, code || 99));
  if (leaf.pid) publish("leaf", leaf.pid);
  process.stdin.once("data", () => process.exit(23));
`;

export async function traced(run: (note: Note) => Promise<void>) {
  let trace = "";
  try {
    await run(event => { trace = (trace + " | " + event).slice(0, 4096); });
  } catch (error) {
    throw new Error(`${String(error).slice(0, 1024)}\nJob trace${trace}`, { cause: error });
  } finally {
    writeDiagLog("protected-job", trace);
  }
}

export async function bounded<T>(stage: string, promise: Promise<T>) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${stage} timed out`)), WIN_HELPER_PROBE_TIMEOUT_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function pid(cwd: string, name: string) {
  const value = Number(readFileSync(join(cwd, name), "utf8"));
  expect(value, name).toBeGreaterThan(1);
  return value;
}

function busy(file: string, leaf: number) {
  expect(() => readFileSync(file), `expected EBUSY from holder ${leaf}`).toThrow(expect.objectContaining({ code: "EBUSY" }));
  expect(process.kill(leaf, 0)).toBe(true);
}

function exited(pid: number) {
  expect(() => process.kill(pid, 0), `PID ${pid} still alive`).toThrow(expect.objectContaining({ code: "ESRCH" }));
}

export async function cleanupHolder(cwd: string) {
  writeFileSync(join(cwd, "release"), "1");
  if (existsSync(join(cwd, "leaf"))) {
    const leaf = pid(cwd, "leaf");
    await vi.waitFor(() => exited(leaf), { timeout: TEST_CHILD_EXIT_WAIT_MS });
  }
}

async function waitLocked(cwd: string, note: Note, failure: () => string | undefined, directPid?: number) {
  const file = join(cwd, "held.dll");
  const ready = join(cwd, "ready");
  const failed = join(cwd, "failure");
  let ran: number | undefined;
  let spawned = directPid;
  await vi.waitUntil(() => {
    if (!ran && existsSync(join(cwd, "ran"))) {
      ran = pid(cwd, "ran");
      note(`ran=${ran}`);
    }
    if (!spawned && existsSync(join(cwd, "leaf"))) {
      spawned = pid(cwd, "leaf");
      note(`leaf=${spawned}`);
    }
    if (existsSync(failed)) throw new Error("holder " + readFileSync(failed, "utf8"));
    const reason = failure();
    if (reason) throw new Error("before lock readiness " + reason);
    return existsSync(ready) && spawned !== undefined && (directPid !== undefined || ran !== undefined);
  }, { timeout: WIN_HELPER_PROBE_TIMEOUT_MS });
  const leaf = pid(cwd, "ready");
  note(`holder ready=${leaf}`);
  expect(leaf).toBe(spawned);
  busy(file, leaf);
  const owners = queryWin32WhoLocks(file).map(h => h.pid);
  note(`EBUSY owners=${owners.slice(0, 8)}`);
  expect(owners).toContain(leaf);
  return {
    leaf, ran,
    busy: () => busy(file, leaf),
    released() {
      expect(readFileSync(file, "utf8")).toBe("locked-bytes");
      exited(leaf);
      if (ran) exited(ran);
      note(`readable and exited ${leaf}`);
    },
  };
}

export function standaloneHolder(cwd: string, mode: "hold" | "exit-7", note: Note, cleanup: Array<() => Promise<void> | void>) {
  const child = spawn(holder(), [mode], {
    cwd, detached: true, stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
  });
  note(`standalone ${mode} pid=${child.pid}`);
  let failure: string | undefined;
  child.once("error", err => { failure = String(err); });
  child.stderr.on("data", chunk => note(String(chunk).slice(0, 512)));
  const closed = new Promise<number | null>(resolve => child.once("close", (code, signal) => {
    failure ??= `exit ${code} signal ${signal}`;
    note(failure);
    resolve(code);
  }));
  cleanup.push(async () => {
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill();
    await bounded("standalone close", closed);
  });
  return { cwd, closed, locked: waitLocked(cwd, note, () => failure, child.pid) };
}

export async function startLocked(s: Session, cwd: string, note: Note) {
  note(`launch=${s.launchId} runner=${s.observerPid}`);
  let ended: string | undefined;
  function end(event: string) {
    ended ??= event;
    note(event);
  }
  s.stdout.once("end", () => end("stdout EOF")).once("error", err => end(String(err))).resume();
  s.stderr.once("error", err => end(String(err))).on("data", chunk => note(String(chunk).slice(0, 512)));
  void s.main.then(result => end("main " + JSON.stringify(result)));
  void s.tree.then(result => end("tree " + JSON.stringify(result)));
  void s.closed.then(() => end("closed"));
  const ready = await s.ready;
  note(`ready=${ready}`);
  expect(ready).toBe(true);
  expect(existsSync(join(cwd, "ran"))).toBe(false);
  note("GO");
  expect(s.go(() => true)).toBe(true);
  const target = await s.started;
  note(`started=${target} awaiting lock`);
  expect(target).not.toBeNull();
  const lock = await waitLocked(cwd, note, () => ended);
  expect(lock.ran).toBe(target);
  expect(lock.leaf).not.toBe(target);
  expect(s.observerPid).not.toBe(target);
  expect(s.observerPid).not.toBe(lock.leaf);
  expect(process.kill(target!, 0)).toBe(true);
  return { s, ...lock, target: target! };
}
