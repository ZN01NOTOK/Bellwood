import type { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { Duplex } from "node:stream";
import {
  LINUX_OBSERVER_BINARY_BYTES,
  LINUX_OBSERVER_ENV_BYTES,
  LINUX_OBSERVER_ENV_ENTRIES,
  LINUX_OBSERVER_HANDSHAKE_MS,
  OBSERVER_FRAME_BYTES,
} from "../../../shared/limits.ts";
import { signalTarget } from "../../driver/process.ts";
import { Receipts } from "./receipts.ts";

interface Request {
  launchId: string;
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  mode: "session" | "inherit" | "bwrap";
  ignoreStdin?: boolean;
  cleanupGroup?: boolean;
}

function encodeEnvironment(env: NodeJS.ProcessEnv): Buffer {
  let data = "";
  let bytes = 0;
  let entries = 0;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!key || /[=\0]/.test(key) || value.includes("\0")) throw new Error("Invalid target environment");
    bytes += Buffer.byteLength(key) + Buffer.byteLength(value) + 2;
    if (++entries > LINUX_OBSERVER_ENV_ENTRIES || bytes > LINUX_OBSERVER_ENV_BYTES) throw new Error("Target environment too large");
    data += `${key}=${value}\0`;
  }
  return Buffer.from(data);
}

function launch(start: typeof spawn, build: string, request: Request, ticket: string) {
  if (process.platform !== "linux" || process.arch !== "x64") throw new Error("Unsupported Linux observer platform");
  const match = /^([a-zA-Z0-9]{8}) ([0-9a-f]{64})$/.exec(build);
  if (!match) throw new Error("Invalid observer build identity");
  const file = resolve(import.meta.dirname, "../../../../apps/linux/build", match[1]!, "observe");
  if (realpathSync(file) !== file) throw new Error("Unexpected observer path");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o6022) || stat.size > LINUX_OBSERVER_BINARY_BYTES ||
        createHash("sha256").update(readFileSync(fd)).digest("hex") !== match[2]) {
      throw new Error("Untrusted observer build");
    }
    // Inherit the measured inode rather than reopening a replaceable path.
    const policy = request.cleanupGroup ? "cleanup" : "wait";
    return start("/proc/self/fd/5", [ticket, request.mode, policy, request.cwd, request.command, ...request.args], {
      cwd: "/",
      detached: request.mode !== "inherit",
      env: {},
      stdio: [request.ignoreStdin ? "ignore" : "pipe", "pipe", "pipe", "pipe", "pipe", fd],
    });
  } finally {
    closeSync(fd);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

export function observeLinux(start: typeof spawn, build: string, request: Request) {
  const { launchId, mode } = request;
  if (!isAbsolute(request.cwd) || !request.command || (mode === "inherit" && request.cleanupGroup)) {
    throw new Error("Invalid target");
  }
  const receipts = new Receipts(launchId);
  let environment = encodeEnvironment(request.env);
  const observer = launch(start, build, request, receipts.ticket);
  const control = observer.stdio[3] as Duplex;
  const reports = observer.stdio[4] as Duplex;
  const ready = deferred<boolean>();
  const started = deferred<number | null>();
  const main = deferred<NonNullable<Receipts["result"]>>();
  const tree = deferred<{ launchId: string; kind: ReturnType<Receipts["finish"]>; reason?: string }>();
  const closed = deferred<void>();
  let code: number | null | undefined;
  let stopQueued = false;
  let controlClosed = false;
  let cleanEof = false;
  let settled = false;
  let deadline = setTimeout(() => fail("handshake timed out"), LINUX_OBSERVER_HANDSHAKE_MS);

  function fail(reason: string) {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    control.destroy();
    reports.destroy();
    ready.resolve(false);
    started.resolve(null);
    main.resolve({ kind: "unknown" });
    tree.resolve({ launchId, kind: "unknown", reason });
  }

  function finish() {
    if (settled || code === undefined || !controlClosed || !cleanEof) return;
    const kind = receipts.finish(cleanEof, code);
    if (kind === "unknown") return fail("incomplete observation");
    settled = true;
    clearTimeout(deadline);
    tree.resolve({ launchId, kind });
  }

  function expectClose() {
    clearTimeout(deadline);
    deadline = setTimeout(() => fail("observer close timed out"), LINUX_OBSERVER_HANDSHAKE_MS);
  }

  observer.once("error", () => fail("observer unavailable"));
  observer.once("exit", (exit) => {
    code = exit;
    if (exit !== 0) return fail("observer failed");
    if (!settled) expectClose();
    finish();
  });
  observer.once("close", () => closed.resolve());
  observer.stdin?.on("error", () => {});
  control.on("data", () => fail("unexpected control data"));
  control.on("error", (error: NodeJS.ErrnoException) => {
    // A stop can race peer exit on write (EPIPE) or be left unread at close (ECONNRESET).
    const peerClosed = (error.syscall === "write" && (error.code === "EPIPE" || error.code === "ECONNRESET")) ||
      (error.syscall === "read" && error.code === "ECONNRESET");
    if (!stopQueued || !peerClosed || control.errored !== error) fail("control error");
  });
  control.once("close", () => {
    if (settled) return;
    if (!control.readableEnded && !control.errored) return fail("control disconnected");
    controlClosed = true;
    expectClose();
    finish();
  });
  reports.on("error", () => fail("receipt error"));
  reports.on("data", (chunk: Buffer) => {
    if (settled) return;
    receipts.push(chunk);
    if (receipts.phase === "invalid") return fail("invalid receipt");
    if (receipts.phase === "ready") ready.resolve(true);
    if (receipts.pid || receipts.result) {
      if (code === undefined && !controlClosed) clearTimeout(deadline);
      started.resolve(receipts.pid);
      if (receipts.result) main.resolve(receipts.result);
    }
    if (receipts.phase === "empty" || receipts.phase === "cancelled") expectClose();
  });
  reports.once("end", () => {
    if (receipts.finish(true, 0) === "unknown") fail("unexpected EOF");
  });
  reports.once("close", () => {
    if (settled) return;
    cleanEof = reports.readableEnded && !reports.errored;
    if (!cleanEof) return fail("receipt disconnected");
    finish();
  });

  function decide(action: "go" | "cancel"): boolean {
    if (settled || code !== undefined || !control.writable || !receipts.decide(action)) return false;
    const header = `1 ${receipts.ticket} ${action === "go" ? "go " + environment.length : "cancel"}\n`;
    const written = (error?: Error | null) => { if (error) fail("admission write failed"); };
    control.write(header, written);
    if (action === "go" && environment.length) control.write(environment, written);
    environment = Buffer.alloc(0);
    return true;
  }

  // A queued request is not an acknowledgement of delivery or exit.
  function signal(sig: "SIGINT" | "SIGTERM" | "SIGKILL"): boolean {
    if (sig !== "SIGINT" && sig !== "SIGTERM" && sig !== "SIGKILL") return false;
    if (settled || code !== undefined || !control.writable || receipts.result ||
        (receipts.phase !== "go" && receipts.phase !== "started") ||
        control.writableLength > LINUX_OBSERVER_ENV_BYTES + OBSERVER_FRAME_BYTES) return false;
    let inner = 0;
    if (mode === "bwrap" && sig !== "SIGKILL") {
      if (!receipts.pid) return false;
      const pid = signalTarget(receipts.pid);
      if (!pid || pid === receipts.pid) return false;
      inner = pid;
    }
    const packet = Buffer.alloc(5);
    packet.write(sig === "SIGINT" ? "i" : sig === "SIGTERM" ? "t" : "k");
    packet.writeUInt32BE(inner, 1);
    stopQueued = true;
    control.write(packet);
    return true;
  }

  return {
    launchId,
    observerPid: observer.pid,
    stdin: observer.stdin,
    stdout: observer.stdout!,
    stderr: observer.stderr!,
    ready: ready.promise,
    go: () => decide("go"),
    cancel: () => decide("cancel"),
    started: started.promise,
    main: main.promise,
    tree: tree.promise,
    closed: closed.promise,
    signal,
  };
}
