import type { ChildProcess } from "node:child_process";
import type { Duplex } from "node:stream";
import { OBSERVER_FRAME_BYTES, OBSERVER_LAUNCH_ID_BYTES, WIN_HELPER_PROBE_TIMEOUT_MS } from "../../../shared/limits.ts";

export interface JobTicket {
  launchId: string;
  register(): boolean;
  go(): boolean;
}

type Result = { kind: "exit"; code: number } | { kind: "failed"; errno: number } | { kind: "cancelled" | "unknown" };
type Tree = { launchId: string; kind: "unknown" | "empty" | "cancelled"; reason?: string };
type Phase = "initial" | "ready" | "go" | "cancel" | "started" | "main" | "empty" | "cancelled";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

export function watchWindowsJob(ticket: JobTicket, launch: (id: string) => ChildProcess) {
  const { launchId } = ticket;
  const bytes = Buffer.from(launchId);
  if (!bytes.length || bytes.length > OBSERVER_LAUNCH_ID_BYTES || bytes.toString() !== launchId) throw new Error("Invalid launch id");
  const id = bytes.toString("base64url");
  const prefix = `1 ${id} `;
  const observer = launch(id);
  const control = observer.stdio[3] as Duplex | null;
  const ready = deferred<boolean>();
  const started = deferred<number | null>();
  const main = deferred<Result>();
  const tree = deferred<Tree>();
  const closed = deferred<void>();
  let phase: Phase = "initial";
  let line = "";
  let settled = false;
  let exited: number | null | undefined;
  let clean = false;
  let stopping = false;
  let deadline: NodeJS.Timeout | undefined;

  function fail(reason: string) {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    control?.destroy();
    ready.resolve(false);
    started.resolve(null);
    main.resolve({ kind: "unknown" });
    tree.resolve({ launchId, kind: "unknown", reason });
  }

  function bound() {
    clearTimeout(deadline);
    deadline = setTimeout(() => fail("Job observer timed out"), WIN_HELPER_PROBE_TIMEOUT_MS);
  }

  function finish() {
    if (settled || !clean || exited === undefined) return;
    if (exited !== 0) return fail("Job observer failed");
    if (line || (phase !== "empty" && phase !== "cancelled")) return fail("incomplete receipts");
    settled = true;
    clearTimeout(deadline);
    tree.resolve({ launchId, kind: phase });
  }

  function accept(message: string): boolean {
    if (!message.startsWith(prefix)) return false;
    const body = message.slice(prefix.length);
    const field = /^(started|failed|main) (0|[1-9]\d{0,9})$/.exec(body);
    const n = Number(field?.[2]);
    if (phase === "initial" && body === "ready") {
      phase = "ready";
      ready.resolve(true);
    } else if (phase === "cancel" && body === "cancelled") {
      phase = "cancelled";
      started.resolve(null);
      main.resolve({ kind: "cancelled" });
    } else if (phase === "go" && field?.[1] === "started" && n > 1 && n <= 0xffffffff) {
      phase = "started";
      if (!stopping && exited === undefined) clearTimeout(deadline);
      started.resolve(n);
    } else if (phase === "go" && field?.[1] === "failed" && n > 0 && n <= 0xffffffff) {
      main.resolve({ kind: "failed", errno: n });
      fail("CreateProcess failed");
    } else if (phase === "started" && field?.[1] === "main" && n <= 0xffffffff) {
      phase = "main";
      main.resolve({ kind: "exit", code: n });
      bound();
    } else if (phase === "main" && body === "empty") {
      phase = "empty";
    } else return false;
    return true;
  }

  bound();
  observer.once("error", () => fail("Job observer unavailable"));
  observer.once("exit", (code) => {
    if (settled) return;
    exited = code;
    bound();
    finish();
  });
  observer.once("close", () => closed.resolve());
  observer.stdin?.on("error", () => {});
  control?.on("error", () => fail("control error"));
  control?.on("data", (chunk: Buffer) => {
    if (settled) return;
    for (const byte of chunk) {
      if (settled) return;
      if (byte === 10 && accept(line)) line = "";
      else if (byte >= 32 && byte <= 126 && line.length < OBSERVER_FRAME_BYTES - 1) line += String.fromCharCode(byte);
      else return fail("invalid Job receipt");
    }
  });
  control?.once("end", () => {
    if (line || (phase !== "empty" && phase !== "cancelled")) fail("unexpected EOF");
  });
  control?.once("close", () => {
    if (settled) return;
    if (!control.readableEnded || control.errored) return fail("control disconnected");
    clean = true;
    finish();
  });
  if (!control) fail("missing private pipe");

  function decide(recheck?: () => boolean): boolean {
    if (settled || exited !== undefined || phase !== "ready" || line || !control?.writable) return false;
    phase = "cancel";
    try {
      if (recheck && ticket.register() === true && recheck() === true && ticket.go() === true) phase = "go";
      control.write(prefix + (phase === "go" ? "go 0\n" : "cancel\n"));
      return !recheck || phase === "go";
    } catch (err) {
      fail("launch decision failed");
      throw err;
    }
  }

  function signal(sig: "SIGINT" | "SIGKILL"): boolean {
    if (settled || exited !== undefined || stopping || (phase !== "go" && phase !== "started") || !control?.writable ||
        control.writableLength > OBSERVER_FRAME_BYTES || (sig !== "SIGINT" && sig !== "SIGKILL")) return false;
    if (sig === "SIGKILL") {
      stopping = true;
      bound();
    }
    const packet = Buffer.alloc(5);
    packet.write(stopping ? "k" : "i");
    control.write(packet);
    return true;
  }

  return {
    launchId,
    observerPid: observer.pid,
    stdin: observer.stdin!,
    stdout: observer.stdout!,
    stderr: observer.stderr!,
    ready: ready.promise,
    go: (recheck: () => boolean) => decide(recheck),
    cancel: () => decide(),
    started: started.promise,
    main: main.promise,
    tree: tree.promise,
    closed: closed.promise,
    signal,
  };
}
