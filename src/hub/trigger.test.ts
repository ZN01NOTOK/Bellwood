import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startAgentApi, type RunningAgentApi } from "../daemon/agent-api/server.ts";
import { createSessionTokens } from "../daemon/agent-api/tokens.ts";
import { createLedger, type SqliteLedger } from "../daemon/ledger/index.ts";
import { buildRouterSystemPrompt } from "../daemon/router/prompt.ts";
import { openTestDb } from "../daemon/store/test-helpers.ts";
import { AGENT_SEAT_KINDS } from "../shared/agent-seat.ts";
import { ENV_HUB_SOCK, ENV_HUB_TOKEN, HUB_EXIT } from "../shared/hub.ts";
import { renderHubManual } from "../shared/hub-manual.ts";
import { TRIGGER_NAME_MAX_CHARS } from "../shared/limits.ts";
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
    ledger = createLedger(db, { pmHomeRoot: join(root, "pm-home"), dataHome: join(root, "data"), readonlyKernelSandboxed: () => true });
    sessionId = ledger.createPm({ name: "小林", persona: "" }).sessionId;
    const tokens = createSessionTokens();
    const hubSock = process.platform === "win32" ? resolveHubPaths({}, root).hubSock : join(root, "run", "hub.sock");
    running = await startAgentApi({ ledger, tokens, runDir: join(root, "run"), hubSock });
    env = { [ENV_HUB_TOKEN]: tokens.issue(sessionId), [ENV_HUB_SOCK]: running.socketPath };
  });

  afterEach(async () => {
    await running.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("creates, edits, pauses, resumes and removes one trigger", async () => {
    const body = "汇报昨天的进展\n用 $HOME 别展开";
    const added = await invoke(["trigger", "add", "--name", "日报", "--on", "hub clock --daily 09:00", "--stdin"], body, env);
    expect(added).toMatchObject({ code: HUB_EXIT.ok, stdout: expect.stringContaining("已建触发器 #1") });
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
