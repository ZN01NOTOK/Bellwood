import { TERMINAL_WS_INPUT_MAX_BYTES } from "../shared/limits.ts";
import { byteLength } from "./format.ts";

export const TERMINAL_TAKEN_OVER = "Terminal opened in another view";
export const TERMINAL_MISSING = "Unknown terminal";

type PendingInput = { kind: "keys" | "paste"; data: string };

export class TerminalInputBuffer {
  private pending: PendingInput[] = [];
  private bytes = 0;
  private closed = false;
  private design = false;
  private write?: (data: string) => void;
  private readonly fail: (message: string) => void;

  constructor(fail: (message: string) => void) {
    this.fail = fail;
  }

  private enqueue(kind: PendingInput["kind"], data: string): void {
    if (this.closed || !data) return;
    // Reserve both bracketed paste delimiters before accepting the clipboard text.
    this.bytes += byteLength(data) + (kind === "paste" ? 12 : 0);
    if (this.bytes > TERMINAL_WS_INPUT_MAX_BYTES) {
      this.close();
      this.fail("Input exceeded the connection buffer. Reconnect and enter the command again.");
      return;
    }
    const last = this.pending.at(-1);
    if (last?.kind === "keys" && kind === "keys") last.data += data;
    else this.pending.push({ kind, data });
  }

  acceptsKey(event: KeyboardEvent): boolean {
    // Socket readiness does not release the key that opened a prefilled prompt.
    if (!this.design || !event.repeat || event.key !== "Enter") return true;
    event.preventDefault();
    return false;
  }

  send(data: string): void {
    if (this.closed || !data) return;
    if (this.write) this.write(data);
    else this.enqueue("keys", data);
  }

  queuePaste(data: string): boolean {
    if (this.write) return false;
    this.enqueue("paste", data);
    return true;
  }

  connect(write: (data: string) => void, paste: (data: string) => void, bracketedPaste: boolean, design = false): void {
    if (this.closed) return;
    // Never replay an early Enter into a prefilled prompt, including after reconnection.
    this.design = design;
    if (design) this.pending = [];
    if (!bracketedPaste && this.pending.some((input) => input.kind === "paste" && /[\r\n]/.test(input.data))) {
      this.close();
      this.fail("Shell cannot safely paste these lines. Retry and enter the command manually.");
      return;
    }
    this.write = write;
    for (const item of this.pending) {
      if (item.kind === "paste") paste(item.data);
      else write(item.data);
    }
    this.pending = [];
    this.bytes = 0;
  }

  disconnect(): void {
    this.write = undefined;
  }

  close(): void {
    this.closed = true;
    this.pending = [];
    this.write = undefined;
  }
}
