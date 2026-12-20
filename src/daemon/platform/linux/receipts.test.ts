import { describe, expect, it } from "vitest";
import { Receipts } from "./receipts.ts";

const ready = "1 YQ ready\n";
const start = "1 YQ started 123\n";
const main = "1 YQ main 9472\n";
const empty = "1 YQ empty\n";
const complete = start + main + empty;

function exchange(decision: "go" | "cancel" = "go") {
  const r = new Receipts("a");
  r.push(Buffer.from(ready));
  expect(r.decide(decision)).toBe(true);
  expect(r.decide("go")).toBe(false);
  return r;
}

describe("single launch receipts", () => {
  it("keeps raw target status separate from observer exit", () => {
    const r = exchange();
    for (const byte of Buffer.from(complete)) r.push(Buffer.of(byte));
    expect(r.pid).toBe(123);
    expect(r.result).toEqual({ kind: "exit", status: 9472, code: 37, signal: null });
    expect(r.finish(true, 0)).toBe("empty");
  });

  it("supports coalesced replies, signals, failed exec and positive cancellation", () => {
    const r = exchange();
    r.push(Buffer.from(start + "1 YQ main 9\n" + empty));
    expect(r.result).toEqual({ kind: "exit", status: 9, signal: 9, code: null });
    expect(r.finish(true, 0)).toBe("empty");
    const failed = exchange();
    failed.push(Buffer.from("1 YQ failed 2\n" + empty));
    expect(failed.result).toEqual({ kind: "failed", errno: 2 });
    expect(failed.finish(true, 0)).toBe("empty");
    const cancelled = exchange("cancel");
    cancelled.push(Buffer.from("1 YQ cancelled\n"));
    expect(cancelled.finish(true, 0)).toBe("cancelled");
  });

  it("cannot skip admission, reuse a denial or settle after an abnormal close", () => {
    const r = new Receipts("a");
    expect(r.decide("go")).toBe(false);
    r.push(Buffer.from(ready + complete));
    expect(r.finish(true, 0)).toBe("unknown");
    const cancelled = exchange("cancel");
    cancelled.push(Buffer.from(complete));
    expect(cancelled.finish(true, 0)).toBe("unknown");
    for (const [eof, code] of [[false, 0], [true, null], [true, 97]] as const) {
      const closed = exchange();
      closed.push(Buffer.from(complete));
      expect(closed.finish(eof, code)).toBe("unknown");
    }
  });

  it.each([
    ["wrong id", complete.replace("YQ", "Yg")],
    ["wrong version", complete.replace("1 ", "2 ")],
    ["duplicate", start + complete],
    ["substituted failure", start + "1 YQ failed 2\n" + empty],
    ["zero errno", "1 YQ failed 0\n" + empty],
    ["main alone", start + main],
    ["no main", start + empty],
    ["early empty", empty + complete],
    ["truncated", complete.slice(0, -1)],
    ["tail", complete + "x"],
    ["extra frame", complete + empty],
    ["oversize", "x".repeat(4096) + "\n" + complete],
    ["stopped", start + "1 YQ main 4991\n" + empty],
    ["invalid raw", start + "1 YQ main 65536\n" + empty],
    ["bad pid", "1 YQ started 1\n" + main + empty],
    ["bad byte", complete.replace("s", "\u00f3")],
    ["extra column", complete.replace("123", "123 x")],
  ])("rejects %s", (_, wire) => {
    const r = exchange();
    r.push(Buffer.from(wire, "latin1"));
    expect(r.finish(true, 0)).toBe("unknown");
  });
});
