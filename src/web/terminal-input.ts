import { TERMINAL_WS_INPUT_MAX_BYTES } from "../shared/limits.ts";
import { byteLength } from "./format.ts";

export class TerminalInputBuffer {
  private pending = "";
  private bytes = 0;
  private closed = false;
  private write?: (data: string) => void;
  private readonly overflow: () => void;

  constructor(overflow: () => void) {
    this.overflow = overflow;
  }

  send(data: string): void {
    if (this.closed || !data) return;
    if (this.write) return this.write(data);
    this.bytes += byteLength(data);
    if (this.bytes <= TERMINAL_WS_INPUT_MAX_BYTES) this.pending += data;
    else {
      this.close();
      this.overflow();
    }
  }

  connect(write: (data: string) => void): void {
    if (this.closed) return;
    this.write = write;
    if (this.pending) write(this.pending);
    this.pending = "";
    this.bytes = 0;
  }

  disconnect(): void {
    this.write = undefined;
  }

  close(): void {
    this.closed = true;
    this.pending = "";
    this.write = undefined;
  }
}
