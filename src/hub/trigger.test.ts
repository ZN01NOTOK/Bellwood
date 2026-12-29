import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startAgentApi, type RunningAgentApi } from "../daemon/agent-api/server.ts";
import { createSessionTokens } from "../daemon/agent-api/tokens.ts";
import { createLedger, type SqliteLedger } from "../daemon/ledger/index.ts";
import { buildRouterSystemPrompt } from "../daemon/router/prompt.ts";
import { openTestDb } from "../daemon/store/test-helpers.ts";
import { AGENT_SEAT_KINDS } from "../shared/agent-seat.ts";
import { ENV_HUB_SOCK, ENV_HUB_TOKEN, HUB_EXIT, hubPath } from "../shared/hub.ts";
import { renderHubManual } from "../shared/hub-manual.ts";
import { MAX_TASK_BYTES, TRIGGER_NAME_MAX_CHARS } from "../shared/limits.ts";
import { resolveHubPaths } from "../shared/paths.ts";
import { runHub } from "./cli.ts";
import { parseCommand } from "./parse.ts";
import { HUB_USAGE } from "./usage.ts";

async function invoke(argv: string[], stdin = "", env: Record<string, string | undefined> = {}) {
  let stdout = "";
  let stderr = "";
  const code = await runHub({
    argv, env, cwd: "/work/demo",
    stdin: () => Readable.from(stdin === "" ? [] : [stdin]),
    stdout: { write: (chunk: string) => void (stdout += chunk) },
    stderr: { write: (chunk: string) => void (stderr += chunk) },
  });
  return { code, stdout, stderr };
}

const parse = (...argv: string[]) => parseCommand(["trigger", ...argv], {}, "/tmp");

describe("hub trigger arguments", () => {
  it("passes the source command through untouched, with the body from stdin", () => {
    expect(parse("add", "--name", "日报", "--on", "hub clock --daily 09:00", "--stdin")).toEqual({
      command: "trigger.add", body: { name: "日报", on: "hub clock --daily 09:00" }, textSource: { kind: "stdin" }, textField: "body",
    });
    expect(parse("add", "--name", "等检查", "--on", "wait --for 'a b' | grep ok", "--once", "--max-per-hour", "5", "--expires", "1h30m", "--graph", "12", "--stdin")).toMatchObject({
      body: { name: "等检查", on: "wait --for 'a b' | grep ok", once: true, maxPerHour: 5, expiresMs: 5_400_000, graphId: 12 },
    });
    expect(parse("add", "--name", "x", "--on", "y", "--worker", "7", "--stdin")).toMatchObject({ body: { workerId: 7 } });
  });

  it("edits any one field, and the body only with --stdin", () => {
    expect(parse("edit", "7", "--name", "晨报")).toEqual({ command: "trigger.edit", body: { triggerId: 7, name: "晨报" }, textSource: null });
    expect(parse("edit", "7", "--on", "listen", "--max-per-hour", "3", "--expires", "2h")).toMatchObject({ body: { triggerId: 7, on: "listen", maxPerHour: 3, expiresMs: 7_200_000 } });
    expect(parse("edit", "7", "--stdin")).toEqual({ command: "trigger.edit", body: { triggerId: 7 }, textSource: { kind: "stdin" }, textField: "body" });
  });

  it.each(["show", "pause", "resume", "remove"] as const)("parses %s with an id", (action) => {
    expect(parse(action, "3")).toEqual({ command: `trigger.${action}`, body: { triggerId: 3 }, textSource: null });
  });

  it("says what is missing or wrong", async () => {
    const cases: Array<[string[], RegExp]> = [
      [[], /add、list/u],
      [["add", "--on", "x", "--stdin"], /--name/u],
      [["add", "--name", "x", "--stdin"], /--on.*hub clock/u],
      [["add", "--name", "x", "--on", "y"], /--stdin/u],
      [["add", "--name", "x", "--on", "y", "--text", "z"], /--text/u],
      [["add", "--name", "x", "--on", "y", "--max-per-hour", "0", "--stdin"], /--max-per-hour/u],
      [["add", "--name", "x", "--on", "y", "--expires", "soon", "--stdin"], /--expires/u],
      [["add", "--name", "x", "--on", "y", "--graph", "1", "--worker", "2", "--stdin"], /--graph.*--worker/u],
      [["add", "--name", "x", "--on", "y", "--stdin", "extra"], /位置参数/u],
      [["edit", "7"], /至少/u],
      [["edit", "7", "--once"], /--once/u],
      [["edit", "7", "--nam", "x"], /--name/u],
      [["edit", "abc", "--name", "x"], /触发器编号/u],
      [["pause"], /编号/u],
      [["resume", "0"], /触发器编号/u],
      [["remove", "3", "4"], /位置参数/u],
      [["list", "--stdin"], /--stdin/u],
    ];
    for (const [argv, pattern] of cases) {
      const res = await invoke(["trigger", ...argv], "任务");
      expect(res.code, argv.join(" ")).toBe(HUB_EXIT.usage);
      expect(res.stderr, argv.join(" ")).toMatch(pattern);
    }
  });
});

describe("retired commands and the built-in clock", () => {
  it.each([
    [["schedule", "add", "--name", "日报", "--daily", "09:00", "--stdin"], "hub schedule 已并入 hub trigger"],
    [["schedule", "list"], "hub schedule 已并入 hub trigger"],
    [["help", "schedule"], "hub schedule 已并入 hub trigger"],
    [["watch", "add", "--until", "x", "--every", "15s", "--stdin"], "hub watch 已并入 hub trigger"],
    [["watch", "--help"], "hub watch 已并入 hub trigger"],
    [["clock", "--daily", "09:00"], "hub clock 是 hub trigger 的内置时钟"],
    [["clock"], "hub clock 是 hub trigger 的内置时钟"],
  ])("hub %j explains what to run instead, in three lines", async (argv, opening) => {
    const res = await invoke(argv, "任务");
    expect(res.code).toBe(HUB_EXIT.usage);
    expect(res.stdout).toBe("");
    const lines = res.stderr.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain(opening);
    expect(lines[1]).toContain("hub trigger add");
    expect(lines[2]).toContain("hub help trigger");
  });
});

describe("hub trigger documentation", () => {
  it("is in the PM manual and the full help, read-only for a side chat, and absent elsewhere", () => {
    expect(renderHubManual("pm", "claude")).toContain("hub trigger add");
    expect(renderHubManual("pm", "claude")).not.toMatch(/hub (?:schedule|watch)/u);
    expect(renderHubManual("side_chat", "claude")).toContain("hub trigger list");
    expect(renderHubManual("side_chat", "claude")).not.toContain("hub trigger add");
    for (const seat of AGENT_SEAT_KINDS) expect(renderHubManual(seat, "claude")).not.toContain("hub trigger edit");
    expect(buildRouterSystemPrompt()).not.toContain("hub trigger");
    expect(HUB_USAGE).not.toMatch(/hub (?:schedule|watch)/u);
  });

  it("explains every clock form and the limits in hub help trigger", async () => {
    const { code, stdout } = await invoke(["help", "trigger"]);
    expect(code).toBe(HUB_EXIT.ok);
    for (const text of ["--daily 09:00", "15m 到 168h", "1s 到 24h", "默认 12，可设 1 到 60", "最长 720h", "hub trigger edit <编号>"]) expect(stdout).toContain(text);
    const scoped = await invoke(["trigger", "edit", "--help"]);
    expect(scoped.stdout).toContain("触发器名称 40 字");
    expect(scoped.stdout).not.toContain("trigger remove <编号> ");
  });
});

describe("hub trigger against a running daemon", () => {
  let root: string;
  let db: ReturnType<typeof openTestDb>;
  let ledger: SqliteLedger;
  let running: RunningAgentApi;
  let env: Record<string, string | undefined>;
  let sessionId: number;

  beforeEach(async () => {
    root = realpathSync.native(mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "bw-tr-")));
    mkdirSync(join(root, "pm-home"), { recursive: true });
    db = openTestDb();
    ledger = createLedger(db, { pmHomeRoot: join(root, "pm-home"), dataHome: join(root, "data"), userHome: root });
    sessionId = ledger.createPm({ name: "小林", persona: "" }).sessionId;
    const tokens = createSessionTokens();
    const hubSock = process.platform === "win32" ? resolveHubPaths({}, root).hubSock : join(root, "run", "hub.sock");
    running = await startAgentApi({ ledger, tokens, runDir: join(root, "run"), hubSock });
    env = { [ENV_HUB_TOKEN]: tokens.issue(sessionId), [ENV_HUB_SOCK]: running.socketPath };
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await running.close();
    ledger.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("previews, replaces and pauses event rules through the CLI without creating a command", async () => {
    const call = async (args: string[], text = "") => {
      const result = await invoke(["trigger", ...args], text, env);
      expect(result.code, result.stderr).toBe(HUB_EXIT.ok);
      return result.stdout;
    };
    const counts = () => ["messages", "actions", "triggers", "trigger_event_runs"].map(t => db.get(`SELECT count(*) FROM ${t}`));
    const condition = ["--event", "report", "--status", "done", "--serial", "3", "--wake"];
    const before = counts();
    expect(await call(["test", ...condition, "--check", "inspect-private"])).toContain("没有运行脚本或发送提醒");
    expect(counts()).toEqual(before);
    expect(db.all("SELECT 1 FROM hub_calls WHERE args LIKE '%inspect-private%'")).toEqual([]);
    expect(await call(["add", "--name", "Check", ...condition, "--stdin"], "First")).toContain("内部事件 report");
    expect(ledger.triggers.load()).toEqual([]);
    const saved = counts();
    expect(await call(["test", "1"])).toContain("符合 0 次，无法判断 0 次");
    expect(counts()).toEqual(saved);
    await call(["pause", "1"]);
    await call(["edit", "1", "--stdin"], "Second");
    expect(ledger.snapshot().triggers?.[0]).toMatchObject({ enabled: false, body: "Second",
      event: { kind: "report", status: "done", serial: 3, wake: true } });
    await call(["edit", "1", "--event", "worker-brief"]);
    const rule = ledger.snapshot().triggers?.[0];
    expect(rule?.enabled).toBe(false);
    expect(rule?.event).toEqual({ kind: "worker-brief" });
    const shown = await call(["show", "1"]);
    expect(shown).toContain("Second");
    expect(shown).toContain("--event");
    expect((await invoke(["trigger", "edit", "1", "--on", "listen"], "", env)).stderr).toContain("不能在命令和内部事件之间转换");
    await call(["resume", "1"]);
    expect(await call(["list"])).toContain("内部事件 worker-brief");
    expect(ledger.triggers.load()).toEqual([]);
    await call(["remove", "1"]);
    expect(ledger.snapshot().triggers).toEqual([]);
  });

  it("sends only one probe when the target disables events, including combined confirmations", async () => {
    const paths: string[] = [];
    running.app.server.on("request", req => paths.push(req.url!));
    const add = ["trigger", "add", "--name", "Check", "--stdin"];
    const report = ["--event", "report"];
    expect((await invoke([...add, ...report], "Read", env)).code).toBe(HUB_EXIT.ok);
    expect(paths.splice(0)).toEqual([hubPath("status"), hubPath("trigger.add")]);
    for (const text of [" ", "x".repeat(MAX_TASK_BYTES + 1)]) {
      expect((await invoke([...add, ...report], text, env)).code).toBe(HUB_EXIT.usage);
      expect(paths.splice(0)).toEqual([hubPath("status")]);
    }
    const confirm = ["worker", "start", "--title", "Check", "--stdin", "--group-id", "7", "--request-id", "keep", "--confirm-start", "1." + "a".repeat(43)];
    const starts = [confirm, [...confirm, "--queue", "lab"], [...confirm, "--review-branch", "main", "--expect-commit", "a".repeat(40)]];
    for (const args of starts) {
      expect((await invoke(args, "Read", env)).code).toBe(HUB_EXIT.rejected);
      expect(paths.splice(0)).toEqual([hubPath("status"), hubPath("worker.start")]);
    }
    vi.stubEnv("AGENT_HUB_DISABLE_TRIGGER_EVENTS", "1");
    for (const argv of [[...add, ...report], ["trigger", "edit", "1", ...report], ["trigger", "test", "1"], ["trigger", "test", ...report], ...starts]) {
      expect(await invoke(argv, "Read", env)).toMatchObject({ code: HUB_EXIT.rejected, stderr: expect.stringContaining("不支持内部事件") });
      expect(paths.splice(0)).toEqual([hubPath("status")]);
    }
    expect((await invoke([...add, "--on", "hub clock --daily 09:00"], "Read", env)).code).toBe(HUB_EXIT.ok);
    expect(paths).toEqual([hubPath("trigger.add")]);
    expect(ledger.triggers.load()).toHaveLength(1);
    expect(db.all("SELECT 1 FROM workers")).toEqual([]);
  });

  it("creates, edits, pauses, resumes and removes one trigger", async () => {
    const body = "汇报昨天的进展\n用 $HOME 别展开";
    const added = await invoke(["trigger", "add", "--name", "日报", "--on", "hub clock --daily 09:00", "--stdin"], body, env);
    expect(added).toMatchObject({ code: HUB_EXIT.ok, stdout: expect.stringContaining("已建触发器 #1") });
    expect((await invoke(["trigger", "edit", "1", "--now"], "", env)).stdout).toContain("立即送达");
    expect(ledger.triggers.load()[0]?.immediate).toBe(true);
    expect((await invoke(["trigger", "edit", "1", "--batch"], "", env)).stdout).toContain("排队送达");
    expect(ledger.triggers.load()[0]?.immediate).toBe(false);
    expect((await invoke(["trigger", "edit", "1", "--on", "hub clock --every 2h"], "", env)).code).toBe(HUB_EXIT.ok);
    expect((await invoke(["trigger", "pause", "1"], "", env)).code).toBe(HUB_EXIT.ok);
    expect(ledger.snapshot().triggers).toEqual([expect.objectContaining({ id: 1, body, command: "hub clock --every 2h", enabled: false })]);
    expect((await invoke(["trigger", "resume", "1"], "", env)).code).toBe(HUB_EXIT.ok);
    expect((await invoke(["trigger", "show", "1"], "", env)).stdout).toContain(body);
    expect((await invoke(["trigger", "remove", "1"], "", env)).code).toBe(HUB_EXIT.ok);
    expect((await invoke(["trigger", "list"], "", env)).stdout).toContain("你还没有触发器");
  });

  it("reports refused values in Chinese and writes nothing", async () => {
    const add = (name: string, on: string, body = "做事") => invoke(["trigger", "add", "--name", name, "--on", on, "--stdin"], body, env);
    for (const [result, pattern] of [
      [await add("【日报】", "hub clock --daily 09:00"), /【/u],
      [await add("a\nb", "hub clock --daily 09:00"), /控制字符|换行/u],
      [await add("长".repeat(TRIGGER_NAME_MAX_CHARS + 1), "hub clock --daily 09:00"), /触发器名称有/u],
      [await add("x", "hub clock --every 5m"), /15m/u],
      [await add("x", "hub clock --daily 9:00"), /HH:MM/u],
      [await add("x", "y", "  \n"), /空的/u],
    ] as const) {
      expect(result.code).not.toBe(HUB_EXIT.ok);
      expect(result.stderr).toMatch(pattern);
    }
    expect(ledger.snapshot().triggers).toEqual([]);
  });
});

it("supports either delivery mode independently of the trigger source", () => {
  expect(parse("edit", "7", "--batch").body).toEqual({ triggerId: 7, immediate: false });
  expect(parse("edit", "7", "--now").body).toEqual({ triggerId: 7, immediate: true });
  expect(() => parse("edit", "7", "--now", "--batch")).toThrow();
});
