import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { ENV_HUB_SOCK, ENV_HUB_TOKEN, HUB_EXIT, hubPath } from "../shared/hub.ts";
import { MAX_TASK_BYTES, TRIGGER_COMMAND_MAX_CHARS } from "../shared/limits.ts";
import { UsageError } from "./args.ts";
import { runHub } from "./cli.ts";
import { parseCommand } from "./parse.ts";
import { renderHelpIndex, renderScopedHelp, HUB_CLI_REGISTRY } from "./registry.ts";

const add = ["add", "--name", "Check", "--stdin"];
const report = ["--event", "report"];

const pm = (workCapabilities?: unknown, role = "pm") => JSON.stringify({ ok: true, data: { role, workCapabilities } });
const supported = { version: 1, triggerEvents: true };
const probe = [hubPath("status"), {}];

async function fakeDaemon() {
  const requests: unknown[] = [];
  let status = pm();
  let httpStatus = 200;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      requests.push([req.url, JSON.parse(body)]);
      if (req.url === hubPath("status")) res.writeHead(httpStatus).end(status);
      else res.end(JSON.stringify({ ok: true, text: "ok" }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const env = { [ENV_HUB_TOKEN]: "test", [ENV_HUB_SOCK]: "tcp://127.0.0.1:" + (server.address() as AddressInfo).port };
  const call = async (argv: string[], response: string, http = 200, text = "Read") => {
    status = response;
    httpStatus = http;
    let error = "";
    const code = await runHub({ env, argv, cwd: process.cwd(), stdin: () => Readable.from([text]),
      stdout: { write: () => {} }, stderr: { write: s => { error += s; } } });
    return { code, error, sent: requests.splice(0) };
  };
  return { call, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

it("checks confirmations, queueing and protections in one probe without probing ordinary starts", async ({ onTestFinished }) => {
  const daemon = await fakeDaemon();
  onTestFinished(daemon.close);
  const start = ["worker", "start", "--title", "Check", "--stdin", "--group-id", "7", "--request-id", "keep"];
  const confirmStart = "1." + "a".repeat(43);
  const confirmed = [...start, "--confirm-start", confirmStart];
  const path = hubPath("worker.start");
  const body = { title: "Check", groupId: 7, requestId: "keep", task: "Read" };
  expect((await daemon.call(start, pm())).sent).toEqual([[path, body]]);
  for (const [flags, extra] of [
    [[], {}],
    [["--queue", "lab"], { workerQueue: true }],
    [["--review-branch", "main", "--expect-commit", "a".repeat(40)], { review: true }],
  ] as const) {
    const args = [...confirmed, ...flags];
    expect(await daemon.call(args, pm({ ...supported, ...extra }))).toMatchObject({
      code: HUB_EXIT.ok, sent: [probe, [path, { ...body, confirmStart }]],
    });
    for (const triggerEvents of [undefined, false, "true"]) {
      expect(await daemon.call(args, pm({ version: 1, ...extra, triggerEvents }))).toMatchObject({ code: HUB_EXIT.rejected, sent: [probe] });
    }
    if (flags.length) expect(await daemon.call(args, pm(supported))).toMatchObject({ code: HUB_EXIT.rejected, sent: [probe] });
  }
});

it("probes the target PM before event writes and previews, with no command fallback", async ({ onTestFinished }) => {
  const daemon = await fakeDaemon();
  onTestFinished(daemon.close);
  const call = (...args: string[]) => daemon.call(["trigger", ...args], pm());
  for (const on of ["listen", "hub clock --daily 09:00"]) {
    expect(await call(...add, "--on", on)).toMatchObject({ code: HUB_EXIT.ok, sent: [[hubPath("trigger.add"), { name: "Check", on, body: "Read" }]] });
  }
  expect((await call("edit", "7", "--stdin")).sent).toEqual([[hubPath("trigger.edit"), { triggerId: 7, body: "Read" }]]);
  expect((await call(...add, "--on", "listen", ...report)).sent).toEqual([]);
  for (const [argv, path, payload] of [
    [[...add, ...report], "trigger.add", { name: "Check", event: { kind: "report" }, body: "Read" }],
    [["edit", "3", ...report], "trigger.edit", { triggerId: 3, event: { kind: "report" } }],
    [["test", "3", "--group-id", "9"], "trigger.test", { triggerId: 3, groupId: 9 }],
    [["test", ...report, "--check", "inspect"], "trigger.test", { event: { kind: "report", check: "inspect" } }],
  ] as const) {
    const args = ["trigger", ...argv];
    expect(await daemon.call(args, pm(supported))).toEqual({ code: HUB_EXIT.ok, error: "", sent: [probe, [hubPath(path), payload]] });
    for (const status of [pm(), pm({ version: 1 }), pm({ version: 2, triggerEvents: true }), pm({ version: 1, triggerEvents: "true" }),
      pm({ version: 1, triggerEvents: false }), pm(supported, "worker"), "{"]) {
      expect(await daemon.call(args, status)).toEqual({ code: HUB_EXIT.rejected, error: expect.stringContaining("升级"), sent: [probe] });
    }
  }
  expect(await daemon.call(["trigger", ...add, ...report], pm(supported), 500)).toMatchObject({ code: HUB_EXIT.rejected, sent: [probe] });
  for (const text of [" ", "x".repeat(MAX_TASK_BYTES + 1)]) {
    expect(await daemon.call(["trigger", ...add, ...report], pm(supported), 200, text)).toMatchObject({ code: HUB_EXIT.usage, sent: [probe] });
  }
});

it("explains replacement, dry runs and the network boundary in trigger help", () => {
  expect(renderHelpIndex()).toContain("trigger test");
  const help = renderScopedHelp(HUB_CLI_REGISTRY.filter(entry => entry.group === "trigger"));
  for (const phrase of ["--event report", "--serial", "--nth", "--check", "只读沙箱能联网", "项目主人信任", "替换整组条件", "不运行脚本"]) {
    expect(help).toContain(phrase);
  }
});

const parse = (...args: string[]) => parseCommand(["trigger", ...args], {}, "/tmp");

it("keeps the full event separate from command and lifetime fields", () => {
  expect(parse(...add, ...report, "--role", "research", "--status", "done", "--serial", "3", "--group-id", "7",
    "--expires", "2h", "--max-per-hour", "4")).toEqual({
    command: "trigger.add", textSource: { kind: "stdin" }, textField: "body",
    body: { name: "Check", event: { kind: "report", role: "research", status: "done", serial: 3, groupId: 7 }, expiresMs: 7200000, maxPerHour: 4 },
  });
  expect(parse("edit", "3", ...report, "--nth", "4", "--check", "inspect --latest").body)
    .toEqual({ triggerId: 3, event: { kind: "report", nth: 4, check: "inspect --latest" } });
  for (const kind of ["worker-brief", "review-result", "turn-failed", "before-worker-start"]) {
    expect(parse(...add, "--event", kind).body).toEqual({ name: "Check", event: { kind } });
  }
  expect(parse("test", "--event", "turn-failed", "--wake").body).toEqual({ event: { kind: "turn-failed", wake: true } });
});

it("rejects invalid conditions through the shared event validator", () => {
  for (const flags of [
    ["--event", "listen"], [...report, "--check", "x".repeat(TRIGGER_COMMAND_MAX_CHARS + 1)],
    [...report, "--status", "bogus"], [...report, "--nth", "1"], [...report, "--serial", "3", "--nth", "2"],
    ["--event", "worker-brief", "--check", "inspect"], ["--event", "before-worker-start", "--check", "inspect"],
  ]) expect(() => parse(...add, ...flags), flags.join(" ")).toThrow(UsageError);
});

it("rejects ambiguous or invalid sources locally", () => {
  for (const flags of [
    [...report, ...report], [...report, "--on", "listen"], [...report, "--once"], [...report, "--graph", "1"], [...report, "--worker", "1"],
    [...report, "--expires", "721h"], [...report, "--max-per-hour", "61"], [...report, "--serial", "2.0"],
    [...report, "--group-id", "0"], ["--on", "listen", "--wake"],
  ]) expect(() => parse(...add, ...flags), flags.join(" ")).toThrow(UsageError);
  for (const args of [["edit", "1", "--role", "research"], ["edit", "1", ...report, "--name", " "], ["edit", "1", ...report, "--on", "x"], ["test"], ["test", "1", ...report],
    ["test", "1", "--wake"], ["test", "--on", "listen"], ["test", ...report, "--stdin"], ["test", "1", "2"]]) {
    expect(() => parse(...args), args.join(" ")).toThrow(UsageError);
  }
});
