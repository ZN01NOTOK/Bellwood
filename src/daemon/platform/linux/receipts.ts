import { LINUX_OBSERVER_FRAME_BYTES, LINUX_OBSERVER_ID_BYTES } from "../../../shared/limits.ts";

type Result =
  | { kind: "exit"; status: number; code: number | null; signal: number | null }
  | { kind: "failed"; errno: number }
  | { kind: "cancelled" }
  | { kind: "unknown" };

function decode(status: number): Result | null {
  if (status > 0xffff) return null;
  const signal = status & 127;
  if (signal > 0 && signal <= 64 && status <= 255) return { kind: "exit", status, code: null, signal };
  if ((status & 255) === 0) return { kind: "exit", status, code: status >> 8, signal: null };
  return null;
}

export class Receipts {
  readonly ticket: string;
  pid: number | null = null;
  result: Result | null = null;
  phase: "initial" | "ready" | "go" | "cancel" | "started" | "done" | "cancelled" | "empty" | "invalid" = "initial";
  private line = "";

  constructor(launchId: string) {
    if (!launchId || Buffer.byteLength(launchId) > LINUX_OBSERVER_ID_BYTES || Buffer.from(launchId).toString() !== launchId) {
      throw new Error("Invalid launch id");
    }
    this.ticket = Buffer.from(launchId).toString("base64url");
  }

  decide(decision: "go" | "cancel"): boolean {
    if (this.phase !== "ready" || this.line) return false;
    this.phase = decision;
    return true;
  }

  push(data: Buffer): void {
    for (const byte of data) {
      if (byte === 10 && this.accept()) {
        this.line = "";
      } else if (byte >= 32 && byte <= 126 && this.line.length < LINUX_OBSERVER_FRAME_BYTES - 1) {
        this.line += String.fromCharCode(byte);
      } else {
        this.phase = "invalid";
        return;
      }
    }
  }

  finish(eof: boolean, observerCode: number | null): "empty" | "cancelled" | "unknown" {
    if (!eof || observerCode !== 0 || this.line) return "unknown";
    return this.phase === "empty" || this.phase === "cancelled" ? this.phase : "unknown";
  }

  private accept(): boolean {
    const prefix = `1 ${this.ticket} `;
    if (!this.line.startsWith(prefix)) return false;
    const body = this.line.slice(prefix.length);
    const field = /^(started|failed|main) (0|[1-9]\d{0,9})$/.exec(body);
    const value = Number(field?.[2]);
    if (this.phase === "initial" && body === "ready") this.phase = "ready";
    else if (this.phase === "go" && field?.[1] === "started" && value > 1 && value <= 0x7fffffff) {
      this.pid = value;
      this.phase = "started";
    } else if (this.phase === "started" && field?.[1] === "main") {
      this.result = decode(value);
      if (!this.result) return false;
      this.phase = "done";
    } else if (this.phase === "go" && field?.[1] === "failed" && value > 0 && value <= 4095) {
      this.result = { kind: "failed", errno: value };
      this.phase = "done";
    } else if (this.phase === "done" && body === "empty") this.phase = "empty";
    else if (this.phase === "cancel" && body === "cancelled") {
      this.result = { kind: "cancelled" };
      this.phase = "cancelled";
    } else return false;
    return true;
  }
}
