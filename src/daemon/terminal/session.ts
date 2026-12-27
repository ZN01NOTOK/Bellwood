import { KILL_WAIT_MS, TERMINAL_EXIT_RETAIN_MS } from "../../shared/limits.ts";
import { EventEmitter } from "node:events";
import {
  parseTerminalClientFrame, serializeTerminalServerFrame, trimUtf8ReplayHead,
  TERMINAL_IDLE_TTL_MS, TERMINAL_KILL_GRACE_MS, TERMINAL_SCROLLBACK_MAX_BYTES, TERMINAL_WS_BACKPRESSURE_MAX_BYTES, TERMINAL_WS_INPUT_MAX_BYTES,
  type PmId, type TerminalCloseReason, type TerminalServerFrame, type TerminalSessionSummary,
} from "../../shared/index.ts";
import type { PtyProcess, PtyExitEvent } from "../platform/pty.ts";
import type { TerminalActivityWaitOptions, TerminalManagerOptions, TerminalReapScope, TerminalSocket } from "./manager.ts";

class ReplayBuffer {
  private readonly bytes: Buffer;
  private offset = 0;
  private length = 0;

  constructor(capacity: number) {
    this.bytes = Buffer.alloc(capacity);
  }

  write(chunk: string): void {
    const data = Buffer.from(chunk);
    const tail = data.subarray(-this.bytes.length);
    const first = tail.copy(this.bytes, this.offset);
    tail.copy(this.bytes, 0, first);
    this.offset = (this.offset + tail.length) % this.bytes.length;
    this.length = Math.min(this.bytes.length, this.length + tail.length);
  }

  read(): string {
    if (this.length < this.bytes.length) return this.bytes.toString("utf8", 0, this.length);
    return trimUtf8ReplayHead(Buffer.concat([this.bytes.subarray(this.offset), this.bytes.subarray(0, this.offset)]), true);
  }
}

export class TerminalSession {
  summary: TerminalSessionSummary;
  readonly tagId: number;
  private readonly proc: PtyProcess;
  private readonly options: TerminalManagerOptions;
  private readonly tag: string;
  private readonly retained: (session: TerminalSession) => void;
  private readonly onStatusChange?: (pmId: PmId) => void;
  private readonly activityListeners = new Set<() => void>();
  private readonly exitListeners = new Set<() => void>();
  private settled = false;
  private cleanupError?: Error;
  private retry?: Promise<void>;
  private readonly replay: ReplayBuffer;
  private socket: TerminalSocket | null = null;
  private idle?: NodeJS.Timeout;
  private escalation?: NodeJS.Timeout;
  private paused = false;
  private reason: TerminalCloseReason | undefined;
  private detach?: () => void;

  constructor(summary: TerminalSessionSummary, proc: PtyProcess, options: TerminalManagerOptions, tagId: number, tag: string, retained: (s: TerminalSession) => void, onStatusChange?: (pmId: PmId) => void) {
    this.summary = summary;
    this.proc = proc;
    this.options = options;
    this.tagId = tagId;
    this.tag = tag;
    this.retained = retained;
    this.onStatusChange = onStatusChange;
    this.replay = new ReplayBuffer(options.scrollbackMaxBytes ?? TERMINAL_SCROLLBACK_MAX_BYTES);
    const tracked = Object.assign(new EventEmitter(), { pid: proc.pid, exitCode: null as number | null, signalCode: null });
    options.processLedger?.track(tracked, `terminal ${tag}`, { leaderOnly: true });
    const stopOutput = proc.onData((data) => {
      this.replay.write(data);
      this.send({ type: "output", data });
      for (const fn of this.activityListeners) fn();
      const socket = this.socket;
      if (!this.paused && socket && socket.bufferedAmount > (options.backpressureMaxBytes ?? TERMINAL_WS_BACKPRESSURE_MAX_BYTES)) {
        this.paused = true;
        proc.pause();
      }
    });
    const stopExit = proc.onExit((event) => {
      stopOutput();
      stopExit();
      tracked.exitCode = event.exitCode ?? 0;
      tracked.emit("exit");
      this.finish(event);
    });
    this.armIdle();
  }

  private armIdle(): void {
    clearTimeout(this.idle);
    if (this.summary.status !== "running" || this.reason) return;
    this.idle = setTimeout(() => void this.end("idle_timeout").catch((err) => this.options.log?.(String(err))), this.options.idleTtlMs ?? TERMINAL_IDLE_TTL_MS).unref();
  }

  private resume(): void {
    if (!this.paused || (this.socket?.bufferedAmount ?? 0) > (this.options.backpressureMaxBytes ?? TERMINAL_WS_BACKPRESSURE_MAX_BYTES)) return;
    this.paused = false;
    if (this.summary.status === "running") this.proc.resume();
  }

  private send(frame: TerminalServerFrame): void {
    if (this.socket?.readyState === 1) this.socket.send(serializeTerminalServerFrame(frame), () => this.resume());
  }

  attach(socket: TerminalSocket): void {
    this.socket?.close(1000, "Terminal opened in another view");
    this.detach?.();
    this.socket = socket;
    clearTimeout(this.idle);
    const offMessage = socket.onMessage((raw) => {
      if (socket !== this.socket) return;
      const frame = parseTerminalClientFrame(raw);
      if (!frame) return this.send({ type: "error", code: "invalid", message: "Invalid terminal input" });
      if (frame.type === "ping") return this.send({ type: "pong" });
      if (this.summary.status !== "running" || this.reason) return;
      if (frame.type === "input") this.proc.write(frame.data);
      else {
        this.proc.resize(frame.cols, frame.rows);
        this.summary = { ...this.summary, cols: frame.cols, rows: frame.rows };
      }
    });
    const detach = () => {
      offMessage();
      offClose();
      if (this.socket !== socket) return;
      this.socket = null;
      this.detach = undefined;
      this.resume();
      this.armIdle();
    };
    const offClose = socket.onClose(detach);
    this.detach = detach;
    this.send({ type: "ready", terminal: this.summary, replay: this.read() });
    if (this.summary.status === "exited") socket.close(1000);
  }

  read(): string {
    const { exitedAt } = this.summary;
    if (exitedAt !== null && (this.options.now ?? Date.now)() - exitedAt >= (this.options.exitRetainMs ?? TERMINAL_EXIT_RETAIN_MS)) return "";
    return this.replay.read();
  }

  touchIdle(): void {
    if (!this.socket) this.armIdle();
  }

  write(data: string): boolean {
    if (this.summary.status !== "running" || this.reason) return false;
    if (Buffer.byteLength(data, "utf8") > TERMINAL_WS_INPUT_MAX_BYTES) return false;
    this.proc.write(data);
    this.summary = { ...this.summary, updatedAt: (this.options.now ?? Date.now)() };
    if (!this.socket) this.armIdle();
    return true;
  }

  waitForActivity(waitMs: number, options?: TerminalActivityWaitOptions): Promise<void> {
    const signal = options?.signal;
    if (waitMs <= 0 || this.summary.status !== "running" || this.reason || this.settled || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      let settleTimer: NodeJS.Timeout | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(maxTimer);
        clearTimeout(settleTimer);
        offData?.();
        this.exitListeners.delete(finish);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const maxTimer = setTimeout(finish, waitMs);
      maxTimer.unref?.();
      let offData: (() => void) | undefined;
      if (options?.wakeOnData) {
        const settleMs = Math.max(0, options.settleMs ?? 0);
        const onData = () => {
          if (settleMs === 0) return finish();
          if (!settleTimer) {
            settleTimer = setTimeout(finish, settleMs);
            settleTimer.unref?.();
          }
        };
        this.activityListeners.add(onData);
        offData = () => { this.activityListeners.delete(onData); };
      }
      this.exitListeners.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  get stopping(): boolean {
    return this.reason !== undefined;
  }

  private reapScope(): TerminalReapScope {
    return this.summary.folderId === null ? { kind: "exclusive_tag" } : { kind: "roots", roots: [this.summary.cwd] };
  }

  retryCleanup(): Promise<void> {
    return this.retry ??= Promise.resolve().then(() => this.options.reapTagged?.(this.tag, this.reapScope())).then(() => {
      this.cleanupError = undefined;
      this.retire();
    }).finally(() => { this.retry = undefined; });
  }

  end(reason: TerminalCloseReason): Promise<void> {
    if (this.cleanupError) return this.retryCleanup();
    if (this.reason || this.summary.status === "exited") return this.waitForExit();
    this.reason = reason;
    this.summary = { ...this.summary, cleanupPending: true };
    clearTimeout(this.idle);
    if (this.paused) {
      this.paused = false;
      this.proc.resume();
    }
    this.escalation = setTimeout(() => {
      try { this.proc.kill("SIGKILL"); } catch (err) { this.options.log?.(String(err)); }
    }, this.options.killGraceMs ?? TERMINAL_KILL_GRACE_MS).unref();
    this.proc.kill("SIGHUP");
    return this.waitForExit();
  }

  private async waitForExit(): Promise<void> {
    if (!this.settled) {
      const exited = await new Promise<boolean>((resolve) => {
        const onExit = () => {
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          this.exitListeners.delete(onExit);
          resolve(false);
        }, (this.options.killGraceMs ?? TERMINAL_KILL_GRACE_MS) + KILL_WAIT_MS * 2);
        timer.unref?.();
        this.exitListeners.add(onExit);
      });
      if (!exited) throw new Error("Terminal process did not exit");
    }
    if (this.cleanupError) throw this.cleanupError;
  }

  private settle(): void {
    this.settled = true;
    for (const fn of this.exitListeners) fn();
    this.exitListeners.clear();
  }

  private retire(): void {
    this.summary = { ...this.summary, cleanupPending: false, cleanupFailed: false };
    this.retained(this);
  }

  private finish(event: PtyExitEvent): void {
    clearTimeout(this.idle);
    clearTimeout(this.escalation);
    this.activityListeners.clear();
    const reason = this.reason ?? "process_exited";
    const now = (this.options.now ?? Date.now)();
    this.summary = { ...this.summary, ...event, status: "exited", cleanupPending: true, closeReason: reason, updatedAt: now, exitedAt: now };
    this.onStatusChange?.(this.summary.pmId);
    this.send({ type: "exited", terminalId: this.summary.id, ...event, reason, cleanupPending: true });
    this.socket?.close(1000);
    this.detach?.();
    Promise.resolve(this.options.reapTagged?.(this.tag, this.reapScope())).then(() => {
      this.retire();
      this.settle();
    }, (err: unknown) => {
      this.options.log?.(String(err));
      // Keep the project slot until a retry verifies cleanup, independent of scrollback expiry.
      this.cleanupError = err instanceof Error ? err : new Error(String(err));
      this.summary = { ...this.summary, cleanupFailed: true };
      this.settle();
    });
  }
}
