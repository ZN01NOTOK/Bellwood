import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { watchWindowsJob } from "./protected-job.ts";

// A real pipe peer exercises the receiver on any host. Only the Windows suite attests Job behavior.
function peer(transcript: string, exit = 0, reject?: "register" | "recheck" | "go") {
  const calls: string[] = [];
  const step = (name: string) => {
    calls.push(name);
    return name !== reject;
  };
  const ticket = { launchId: randomUUID(), register: () => step("register"), go: () => step("go") };
  const session = watchWindowsJob(ticket, (id) => {
    const code = [
      'const fs = require("node:fs");',
      'const send = s => fs.writeSync(3, s.replaceAll("@", "1 " + process.argv[1] + " "));',
      'const read = size => { const b = Buffer.alloc(size); let n = 0; while(n < size) { const m = fs.readSync(3, b, n, size - n); if(!m) process.exit(3); n += m; } return b.toString(); };',
      'send("@rea"); send("dy\\n");',
      'const prefix = "1 " + process.argv[1] + " ";',
      'const decision = read(prefix.length + 5);',
      'if (decision === prefix + "cance" && read(2) === "l\\n") { send("@cancelled\\n"); process.exit(0); }',
      'if (decision !== prefix + "go 0\\n") process.exit(4);',
      'console.log(prefix + "empty");',
      transcript,
      'process.exit(' + exit + ');',
    ].join("\n");
    return spawn(process.execPath, ["-e", code, id], { stdio: ["pipe", "pipe", "pipe", "pipe"], windowsHide: true });
  });
  session.stdout.resume();
  session.stderr.resume();
  return { ...session, calls, commit: () => session.go(() => step("recheck")) };
}

const result = 'send("@started 42\\n@main 259\\n");';

it("reports the launch error without manufacturing an empty Job", async () => {
  const s = peer('send("@failed 193\\n");', 127);
  expect(await s.ready).toBe(true);
  expect(s.commit()).toBe(true);
  expect(await s.main).toEqual({ kind: "failed", errno: 193 });
  expect((await s.tree).kind).toBe("unknown");
  await s.closed;
});

it("keeps a nonzero main result separate until empty, private EOF and a successful observer exit", async () => {
  const s = peer(result + 'require("node:fs").readSync(0,Buffer.alloc(1)); send("@empty\\n");');
  expect(s.commit()).toBe(false);
  expect(await s.ready).toBe(true);
  expect(s.calls).toEqual([]);
  expect(s.commit()).toBe(true);
  expect(s.commit()).toBe(false);
  expect(s.calls).toEqual(["register", "recheck", "go"]);
  expect(await s.started).toBe(42);
  expect(await s.main).toEqual({ kind: "exit", code: 259 });
  expect(s.signal("SIGKILL")).toBe(false);
  s.stdin.end("x");
  expect(await s.tree).toEqual({ launchId: s.launchId, kind: "empty" });
  await s.closed;
});

it.each(["register", "recheck", "go"] as const)("never sends GO after %s refused", async (step) => {
  const s = peer(result, 0, step);
  expect(await s.ready).toBe(true);
  expect(s.commit()).toBe(false);
  expect(s.calls.at(-1)).toBe(step);
  expect(await s.started).toBeNull();
  expect(await s.tree).toEqual({ launchId: s.launchId, kind: "cancelled" });
  await s.closed;
});

it("sends stop commands on the original pipe and waits for the runner", async () => {
  const s = peer('send("@started 42\\n"); if (read(10) !== "i\\0\\0\\0\\0k\\0\\0\\0\\0") process.exit(5); send("@main 1\\n@empty\\n");');
  expect(await s.ready).toBe(true);
  expect(s.commit()).toBe(true);
  expect(await s.started).toBe(42);
  expect(s.signal("SIGINT")).toBe(true);
  expect(s.signal("SIGKILL")).toBe(true);
  expect(s.signal("SIGKILL")).toBe(false);
  expect((await s.tree).kind).toBe("empty");
  await s.closed;
});

it.each([
  ["no empty", result, 0],
  ["wrong id", result + 'send("1 other empty\\n");', 0],
  ["wrong version", result + 'send("2 @empty\\n");', 0],
  ["out of order", 'send("@empty\\n");', 0],
  ["duplicate", result + 'send("@empty\\n@empty\\n");', 0],
  ["partial", result + 'send("@empty\\nx");', 0],
  ["oversized", 'send("x".repeat(257));', 0],
  ["invalid code", 'send("@started 42\\n@main 4294967296\\n@empty\\n");', 0],
  ["abnormal exit", result + 'send("@empty\\n");', 7],
] as const)("returns unknown on %s", async (_, frames, code) => {
  const s = peer(frames, code);
  expect(await s.ready).toBe(true);
  expect(s.commit()).toBe(true);
  expect((await s.tree).kind).toBe("unknown");
  await s.closed;
});
