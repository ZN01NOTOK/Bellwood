// hub 命令行的测试：起一个真的 agent 接口（假账本），经 Unix socket 调。
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_VENDORS,
  ALL_EFFORTS,
  ASK_BODY_MAX_CHARS,
  ENV_HUB_SESSION_GRANT,
  ENV_HUB_SOCK,
  ENV_HUB_TOKEN,
  HUB_COMMAND,
  HUB_EXIT,
  HUB_FILE_ARGS_MAX,
  LedgerRequestError,
  MAX_GATE_OPTIONS,
  MAX_NAME_CHARS,
  ROUTER_REPORT_SUMMARY_MAX_CHARS,
  TASK_GRAPH_CREATE_JSON_HINT,
  TASK_GRAPH_PATCH_JSON_HINT,
  type SessionTokens,
} from "../shared/index.ts";
import { LOCAL_ERRORS } from "../shared/errors.ts";
import { HUB_USAGE, parseHubEndpoint, runHub, runHubSafely, type HubIo } from "./cli.ts";
import { FakeHubLedger } from "../daemon/agent-api/fake-ledger.ts";
import { startAgentApi, type RunningAgentApi } from "../daemon/agent-api/server.ts";
import { installHubShim } from "../daemon/agent-api/shim.ts";
import { createSessionTokens } from "../daemon/agent-api/tokens.ts";
import { resolveHubPaths } from "../shared/paths.ts";

/** 命令名（names.ts）：改名只改那一处，这里的断言跟着变。 */
const cmd = HUB_COMMAND;

const HUB_MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const HUB_CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));

/** 一个读了就让测试失败的标准输入：用来证明没写 --stdin 时 hub 不碰它。 */
class TrapStdin extends Readable {
  touched = false;
  override _read(): void {
    this.touched = true;
    // 永远不给数据也不结束：真被读了就会卡住
  }
}

interface Captured {
  code: number;
  stdout: string;
  stderr: string;
}

describe("hub cli", () => {
  let dir: string;
  let home: string;
  let cwd: string;
  let running: RunningAgentApi;
  let ledger: FakeHubLedger;
  let tokens: SessionTokens;
  let token: string;
  let env: Record<string, string | undefined>;

  beforeEach(async () => {
    dir = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "ah-"));
    home = join(dir, "home");
    cwd = join(dir, "work");
    mkdirSync(home);
    mkdirSync(cwd);
    ledger = new FakeHubLedger();
    tokens = createSessionTokens();
    const sock = process.platform === "win32" ? resolveHubPaths({}, dir).hubSock : join(dir, "run", "hub.sock");
    running = await startAgentApi({ ledger, tokens, runDir: join(dir, "run"), hubSock: sock });
    token = tokens.issue(42);
    env = { [ENV_HUB_TOKEN]: token, [ENV_HUB_SOCK]: running.socketPath, HOME: home };
  });

  afterEach(async () => {
    await running.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function hub(
    argv: string[],
    opts: { stdin?: Readable; env?: Record<string, string | undefined>; timeoutMs?: number; stdinIdleMs?: number } = {},
  ) {
    let stdout = "";
    let stderr = "";
    const stdin = opts.stdin ?? new TrapStdin();
    const io: HubIo = {
      argv,
      env: opts.env ?? env,
      cwd,
      stdin: () => stdin,
      stdout: { write: (s: string) => void (stdout += s) },
      stderr: { write: (s: string) => void (stderr += s) },
      timeoutMs: opts.timeoutMs,
      stdinIdleMs: opts.stdinIdleMs,
    };
    const code = await runHub(io);
    if (opts.stdin === undefined) expect((stdin as TrapStdin).touched, "stdin must not be read without --stdin").toBe(false);
    return { code, stdout, stderr } satisfies Captured;
  }

  /** 异步跑一个子进程，标准输入马上关掉。 */
  const run = (file: string, args: string[], childEnv: Record<string, string | undefined>) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(file, args, { env: childEnv, cwd, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (s: string) => (stdout += s));
      child.stderr.setEncoding("utf8").on("data", (s: string) => (stderr += s));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });

  const stdinOf = (text: string) => Readable.from([Buffer.from(text, "utf8")]);

  it("loads the registry for offline help but keeps ordinary search independent of other commands", async () => {
    const trace = join(dir, "trace.mjs");
    writeFileSync(trace, `
      import { registerHooks } from "node:module";
      registerHooks({ load(url, context, next) {
        if (["/hub/registry.ts", "/hub/parse.ts", "/shared/memory-audit.ts", "/shared/worker-protection.ts", "/shared/vendors.ts"].some(path => url.endsWith(path))) {
          console.error(url);
        }
        return next(url, context);
      } });
    `);
    const args = ["--import", pathToFileURL(trace).href, HUB_MAIN, "search"];
    const help = await run(process.execPath, [...args, "term", "-h"], {});
    expect(help.status).toBe(0);
    expect(help.stderr).toContain("/hub/registry.ts");
    const search = await run(process.execPath, [...args, "--", "--help"], env);
    expect(search.stderr).toBe("");
    expect(search.status).toBe(0);
    expect(ledger.calls).toEqual([{ sessionId: 42, command: "search", args: { keywords: ["--help"] } }]);
  });

  it("never repeats a search when the service loses the response after handling it", async () => {
    let requests = 0;
    running.app.server.prependListener("request", (_req, res) => {
      requests++;
      res.end = () => res.destroy();
    });
    const result = await run(process.execPath, [HUB_MAIN, "search", "term"], env);
    expect(result.status).toBe(HUB_EXIT.unreachable);
    expect(result.stderr).toContain("可能已经执行");
    expect(requests).toBe(1);
    expect(ledger.calls).toEqual([{ sessionId: 42, command: "search", args: { keywords: ["term"] } }]);
  });

  it("sends checklist titles as positional text and rejects invalid positions locally", async () => {
    ledger.defaultRole = "worker";
    const set = await hub(["checklist", "set", "读 配置", "--status"]);
    expect(set.code).toBe(HUB_EXIT.ok);
    expect(ledger.calls).toEqual([{ sessionId: 42, command: "checklist", args: { kind: "set", titles: ["读 配置", "--status"] } }]);
    const done = await hub(["checklist", "done", "0"]);
    expect(done.code).toBe(HUB_EXIT.usage);
    expect(done.stderr).toContain(`${cmd} checklist done`);
    expect(done.stderr).not.toContain(`${cmd} project create`);
    expect(ledger.calls).toHaveLength(1);
  });

  describe("success", () => {
    it("project create prints text, exits 0 and sends the right body", async () => {
      const r = await hub(["project", "create", "--folder", "/x"]);
      expect(r.code).toBe(HUB_EXIT.ok);
      expect(r.stdout).toBe("已执行 project.create（会话 42）\n");
      expect(r.stderr).toBe("");
      expect(ledger.calls).toEqual([{ sessionId: 42, command: "project.create", args: { folder: "/x" } }]);
    });

    it("project create passes --name and --description", async () => {
      expect((await hub(["project", "create", "--folder", "/x", "--name", "foo", "--description", "说明"])).code).toBe(0);
      expect(ledger.calls[0]?.args).toEqual({ folder: "/x", name: "foo", description: "说明" });
    });

    it.each([
      [["status"], "status", {}],
      [["memory", "show"], "memory.show", {}],
      [["project", "attach", "/a/b"], "project.attach", { folder: "/a/b" }],
      [["project", "detach", "/a/b"], "project.detach", { folder: "/a/b" }],
            [["memory", "set", "--text", "新设定", "--reason", "用户说的"], "memory.set", { text: "新设定", reason: "用户说的" }],
    ] as const)("hub %j → %s", async (argv, command, args) => {
      const r = await hub([...argv]);
      expect(r.code).toBe(0);
      expect(ledger.calls).toEqual([{ sessionId: 42, command, args }]);
    });

    it("prints raw memory on stdout and audit findings on stderr for memory show", async () => {
      const orig = ledger.hubCall.bind(ledger);
      ledger.hubCall = ((sessionId, command, args, context) => {
        if (command === "memory.show") {
          return {
            text: "- [rule] ok\n\nloose line",
            data: {
              text: "- [rule] ok\n\nloose line",
              findings: [{ kind: "loose_text", line: 3, bytes: 10 }],
            },
          } as never;
        }
        return orig(sessionId, command, args, context);
      }) as typeof ledger.hubCall;

      const withFindings = await hub(["memory", "show"]);
      expect(withFindings.code).toBe(HUB_EXIT.ok);
      expect(withFindings.stdout).toBe("- [rule] ok\n\nloose line\n");
      expect(withFindings.stderr).toContain("记忆体检发现 1 项待整理");
      expect(withFindings.stderr).toContain("第 3 行");
    });

    it("prints help with exit 0 and does not call the daemon", async () => {
      const r = await hub(["--help"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("project create");
      expect(r.stdout).not.toContain("assign");
      expect(ledger.calls).toHaveLength(0);
    });

    it("shows the router report summary limit in hub help --all", async () => {
      const r = await hub(["help", "--all"]);
      expect(r.code).toBe(HUB_EXIT.ok);
      const report = r.stdout.split(/\n(?=  hub )/u).find((section) => section.startsWith(`  ${cmd} router report `));
      expect(report).toContain(`router.reportSummary ${ROUTER_REPORT_SUMMARY_MAX_CHARS} chars`);
    });
  });

  describe("hub worker", () => {
    it("worker start reads the task from --stdin and sends title, flags and task", async () => {
      const task = "把 X 修好\n验收：pnpm test 全绿，$HOME 和 `反引号` 原样\n";
      const r = await hub(["worker", "start", "--title", "修 X", "--model", "claude-haiku-5-5", "--readonly", "--no-worktree", "--stdin"], {
        stdin: stdinOf(task),
      });
      expect(r.code).toBe(HUB_EXIT.ok);
      expect(ledger.calls).toEqual([
        {
          sessionId: 42,
          command: "worker.start",
          args: { title: "修 X", model: "claude-haiku-5-5", readonly: true, noWorktree: true, task: task.slice(0, -1) },
        },
      ]);
    });

    it("worker start --group accepts a bounded single line only for standalone tasks", async () => {
      const args = ["worker", "start", "--title", "x", "--stdin", "--group"];
      const group = "🌲".repeat(MAX_NAME_CHARS);
      for (const extra of [[" "], ["a\nb"], [group + "x"], ["x", "--node", "s1"]]) {
        const result = await hub([...args, ...extra], { stdin: stdinOf("t") });
        expect(result.code).toBe(HUB_EXIT.usage);
        expect(result.stderr).toMatch(/事项|--group/);
      }
      const ok = await hub([...args, ` ${group} `], { stdin: stdinOf("t") });
      expect(ok.code, ok.stderr).toBe(HUB_EXIT.ok);
      expect(ledger.calls.map((c) => c.args)).toEqual([{ title: "x", task: "t", group }]);
    });

    it("worker start --caps sends the mode; custom carries deduplicated --allow keys", async () => {
      expect((await hub(["worker", "start", "--title", "x", "--caps", "none", "--stdin"], { stdin: stdinOf("t") })).code).toBe(0);
      const custom = ["worker", "start", "--title", "x", "--caps", "custom", "--allow", "skill:b", "--allow", "mcp:a", "--allow", "mcp:a", "--stdin"];
      expect((await hub(custom, { stdin: stdinOf("t") })).code).toBe(0);
      expect(ledger.calls.map((c) => c.args)).toEqual([
        { title: "x", caps: "none", task: "t" },
        { title: "x", caps: "custom", allow: ["mcp:a", "skill:b"], task: "t" },
      ]);
    });

    it("worker start rejects --allow without --caps custom and custom without --allow", async () => {
      for (const extra of [["--caps", "custom"], ["--allow", "mcp:a"], ["--caps", "none", "--allow", "mcp:a"], ["--caps", "full"], ["--caps", "custom", "--allow", "bad"]]) {
        const r = await hub(["worker", "start", "--title", "x", ...extra, "--stdin"], { stdin: stdinOf("t") });
        expect(r.code).toBe(HUB_EXIT.usage);
        expect(r.stderr).toMatch(/--caps|--allow|skill:/);
      }
      expect(ledger.calls).toEqual([]);
    });

    it("worker start --design sends the grant and refuses Workers that cannot use it before any request", async () => {
      expect((await hub(["worker", "start", "--title", "x", "--design", "--stdin"], { stdin: stdinOf("t") })).code).toBe(0);
      expect(ledger.calls.splice(0).map((c) => c.args)).toEqual([{ title: "x", design: true, task: "t" }]);
      for (const extra of [["--readonly"], ["--node", "draw"], ["--no-outer-sandbox"], ["--review-branch", "main", "--expect-commit", "a".repeat(40)]]) {
        const r = await hub(["worker", "start", "--title", "x", "--design", ...extra, "--stdin"], { stdin: stdinOf("t") });
        expect(r.code, extra[0]).toBe(HUB_EXIT.usage);
      }
      expect(ledger.calls).toEqual([]);
    });

    it("worker start --effort sends the level; any level from the vendor list is accepted", async () => {
      for (const level of ALL_EFFORTS) {
        expect((await hub(["worker", "start", "--title", "修 X", "--effort", level, "--stdin"], { stdin: stdinOf("任务") })).code).toBe(0);
      }
      expect(ledger.calls.map((c) => c.args)).toEqual(
        ALL_EFFORTS.map((effort) => ({ title: "修 X", effort, task: "任务" })),
      );
    });

    it("worker start --clear-effort sends null and cannot be used with --effort", async () => {
      const start = ["worker", "start", "--title", "Inspect", "--stdin"];
      expect((await hub([...start, "--clear-effort"], { stdin: stdinOf("task") })).code).toBe(0);
      expect(ledger.calls.map((c) => c.args)).toEqual([{ title: "Inspect", task: "task", effort: null }]);
      const conflict = await hub([...start, "--clear-effort", "--effort", "high"], { stdin: stdinOf("task") });
      expect(conflict.code).toBe(HUB_EXIT.usage);
      expect(conflict.stderr).toMatch(/--effort.*--clear-effort/);
      expect(ledger.calls).toHaveLength(1);
    });

    it("worker start --effort accepts vendor display labels and normalizes them to canonical keys", async () => {
      expect((await hub(["worker", "start", "--title", "修 X", "--vendor", "agy", "--effort", "XHigh", "--stdin"], { stdin: stdinOf("任务") })).code).toBe(0);
      expect((await hub(["worker", "start", "--title", "修 Y", "--vendor", "codex", "--effort", "Extra High", "--stdin"], { stdin: stdinOf("任务") })).code).toBe(0);
      expect(ledger.calls.map((c) => c.args)).toEqual([
        { title: "修 X", vendor: "agy", effort: "xhigh", task: "任务" },
        { title: "修 Y", vendor: "codex", effort: "xhigh", task: "任务" },
      ]);
    });

    it("worker start --effort with a level not in the list is a usage error", async () => {
      for (const level of ["turbo", "LOW", ""]) {
        const r = await hub(["worker", "start", "--title", "修 X", "--effort", level, "--stdin"], { stdin: stdinOf("任务") });
        expect(r.code).toBe(HUB_EXIT.usage);
        expect(r.stderr).toContain(`--effort 只能是 ${ALL_EFFORTS.join("、")}`);
      }
      expect(ledger.calls).toHaveLength(0);
    });

    it("worker start --vendor sends the vendor; unknown vendor is a usage error", async () => {
      for (const vendor of AGENT_VENDORS) {
        expect((await hub(["worker", "start", "--title", "修 X", "--vendor", vendor, "--stdin"], { stdin: stdinOf("任务") })).code).toBe(0);
      }
      expect(ledger.calls.map((c) => c.args)).toEqual(AGENT_VENDORS.map((vendor) => ({ title: "修 X", vendor, task: "任务" })));
      ledger.calls.length = 0;
      for (const bad of ["gemini", "CLAUDE", ""]) {
        const r = await hub(["worker", "start", "--title", "修 X", "--vendor", bad, "--stdin"], { stdin: stdinOf("任务") });
        expect(r.code).toBe(HUB_EXIT.usage);
        expect(r.stderr).toContain(`--vendor 只能是 ${AGENT_VENDORS.join("、")}`);
      }
      expect(ledger.calls).toHaveLength(0);
    });

    it("worker start --vendor agy: full id with the effort inside, or a bare model plus --effort, both go through unchanged", async () => {
      expect((await hub(["worker", "start", "--title", "修 X", "--vendor", "agy", "--model", "gemini-4-argon-high", "--stdin"], { stdin: stdinOf("任务") })).code).toBe(0);
      expect(
        (await hub(["worker", "start", "--title", "修 X", "--vendor", "agy", "--model", "gemini-4-argon", "--effort", "high", "--stdin"], { stdin: stdinOf("任务") })).code,
      ).toBe(0);
      expect(ledger.calls.map((c) => c.args)).toEqual([
        { title: "修 X", vendor: "agy", model: "gemini-4-argon-high", task: "任务" },
        { title: "修 X", vendor: "agy", model: "gemini-4-argon", effort: "high", task: "任务" },
      ]);
    });

    it("worker start without the optional flags sends only title and task", async () => {
      expect((await hub(["worker", "start", "--title", "修 X", "--stdin"], { stdin: stdinOf("任务") })).code).toBe(0);
      expect(ledger.calls[0]?.args).toEqual({ title: "修 X", task: "任务" });
    });

    it("worker send <编号> --stdin sends a numeric workerId and the text", async () => {
      expect((await hub(["worker", "send", "3", "--stdin"], { stdin: stdinOf("再改一下\n") })).code).toBe(0);
      expect(ledger.calls).toEqual([{ sessionId: 42, command: "status", args: {} }, { sessionId: 42, command: "worker.send", args: { requestId: expect.any(String), workerId: 3, text: "再改一下" } }]);
    });

    it("passes a Worker vendor filter and rejects unknown vendors", async () => {
      expect((await hub(["worker", "list", "--vendor", "claude"])).code).toBe(HUB_EXIT.ok);
      expect(ledger.calls).toEqual([{ sessionId: 42, command: "worker.list", args: { vendor: "claude" } }]);
      expect((await hub(["worker", "list", "--vendor", "not-a-vendor"])).code).toBe(HUB_EXIT.usage);
      expect(ledger.calls).toHaveLength(1);
    });

    it("worker start / send --max-time and worker max-time parse human durations and reject invalid ones", async () => {
      expect(
        (await hub(["worker", "start", "--title", "修 X", "--max-time", "15m", "--stdin"], { stdin: stdinOf("任务") })).code,
      ).toBe(0);
      expect(
        (await hub(["worker", "send", "3", "--max-time", "1h30m", "--stdin"], { stdin: stdinOf("继续") })).code,
      ).toBe(0);
      expect((await hub(["worker", "max-time", "3", "45m"])).code).toBe(0);
      expect(ledger.calls.map((c) => ({ command: c.command, args: c.args }))).toEqual([
        { command: "worker.start", args: { title: "修 X", maxTimeMs: 15 * 60_000, task: "任务" } },
        { command: "status", args: {} },
        { command: "worker.send", args: { requestId: expect.any(String), workerId: 3, maxTimeMs: 90 * 60_000, text: "继续" } },
        { command: "worker.max-time", args: { workerId: 3, maxTimeMs: 45 * 60_000 } },
      ]);

      ledger.calls.length = 0;
      for (const bad of ["abc", "5s", "25h", ""]) {
        const r1 = await hub(["worker", "start", "--title", "修 X", "--max-time", bad, "--stdin"], { stdin: stdinOf("任务") });
        expect(r1.code).toBe(HUB_EXIT.usage);
        const r2 = await hub(["worker", "send", "3", "--max-time", bad, "--stdin"], { stdin: stdinOf("继续") });
        expect(r2.code).toBe(HUB_EXIT.usage);
        const r3 = await hub(["worker", "max-time", "3", bad]);
        expect(r3.code).toBe(HUB_EXIT.usage);
      }
      expect(ledger.calls).toHaveLength(0);
    });

    it("ask --stdin sends the text", async () => {
      expect((await hub(["ask", "--stdin"], { stdin: stdinOf("用 A 还是 B？\n") })).code).toBe(0);
      expect(ledger.calls).toEqual([{ sessionId: 42, command: "ask", args: { text: "用 A 还是 B？" } }]);
    });

    it("rejects an overlong ask background through the real agent API", async () => {
      const actual = ASK_BODY_MAX_CHARS + 1;
      const result = await hub(["ask", "--stdin"], { stdin: stdinOf(`继续吗？\n\n${"背".repeat(actual)}`) });
      expect(result.code).toBe(HUB_EXIT.rejected);
      expect(result.stderr).toContain(`提问背景有 ${actual} 字，上限 ${ASK_BODY_MAX_CHARS} 字；长材料存成文件，用 --file 挂在卡上`);
      expect(ledger.calls).toHaveLength(0);
    });

    it("ask --option collects multiple options and validates count and content", async () => {
      const r = await hub(["ask", "--option", " 审一个 PR / 分支 ", "--option", "审本地代码路径", "--stdin"], {
        stdin: stdinOf("你想审什么？\n"),
      });
      expect(r.code).toBe(0);
      expect(ledger.calls).toEqual([
        {
          sessionId: 42,
          command: "ask",
          args: { text: "你想审什么？", options: ["审一个 PR / 分支", "审本地代码路径"] },
        },
      ]);

      ledger.calls.length = 0;
      const oneOpt = await hub(["ask", "--option", "只有一个", "--stdin"], { stdin: stdinOf("问") });
      expect(oneOpt.code).toBe(HUB_EXIT.usage);
      expect(oneOpt.stderr).toContain("选项至少要给 2 个");

      const elevenOpts = await hub(
        ["ask", ...Array.from({ length: 11 }, (_, i) => ["--option", `选项${i}`]).flat(), "--stdin"],
        { stdin: stdinOf("问") },
      );
      expect(elevenOpts.code).toBe(HUB_EXIT.usage);
      expect(elevenOpts.stderr).toContain("选项有 11 个，上限 10 个");
      const stepAsk = await hub(
        ["ask", "--node", "impl", ...Array.from({ length: 11 }, (_, i) => ["--option", `选项${i}`]).flat(), "--stdin"],
        { stdin: stdinOf("问") },
      );
      expect(stepAsk.code).toBe(HUB_EXIT.usage);
      expect(stepAsk.stderr).toContain(`步骤拍板卡选项有 11 个，上限 ${MAX_GATE_OPTIONS} 个`);

      for (const bad of ["   ", "带\n换行", "x".repeat(201)]) {
        const res = await hub(["ask", "--option", "好选项", "--option", bad, "--stdin"], { stdin: stdinOf("问") });
        expect(res.code).toBe(HUB_EXIT.usage);
      }
      expect(ledger.calls).toHaveLength(0);
    });

    it.each([[["ask"]], [["ask", "--text", "x"]], [["ask", "3", "--stdin"]], [["ask", "--title", "x", "--stdin"]]])(
      "usage error: hub %j",
      async (argv) => {
        const r = await hub([...argv], { stdin: stdinOf("问") });
        expect(r.code).toBe(HUB_EXIT.usage);
        expect(ledger.calls).toHaveLength(0);
      },
    );

    it("an empty question from --stdin is a usage error", async () => {
      expect((await hub(["ask", "--stdin"], { stdin: stdinOf("\n") })).code).toBe(2);
      expect(ledger.calls).toHaveLength(0);
    });

    it.each([
      [["ack", "7", "12"], "ack", { messageIds: [7, 12] }],
      [["status", "--after", "7"], "status", { after: 7 }],
      [["worker", "end", "3"], "worker.end", { workerId: 3, requestId: expect.any(String) }],
      [["worker", "list"], "worker.list", {}],
      [["worker", "show", "3"], "worker.show", { workerId: 3 }],
      [["worker", "log", "3"], "worker.log", { workerId: 3 }],
      [["worker", "log", "3", "--last", "5"], "worker.log", { workerId: 3, last: 5 }],
      [["worker", "log", "--last", "200", "3"], "worker.log", { workerId: 3, last: 200 }],
      [["worker", "log", "3", "--stats"], "worker.log", { workerId: 3, stats: true }],
      [["worker", "show", "3", "--task"], "worker.show", { workerId: 3, task: true }],
      [["worker", "show", "3", "--report"], "worker.show", { workerId: 3, report: "latest" }],
      [["worker", "show", "3", "--report", "2"], "worker.show", { workerId: 3, report: 2 }],
      [["search", "登录", "Bug"], "search", { keywords: ["登录", "Bug"] }],
      [["--scope", "user", "search", "term"], "search", { keywords: ["term"], scope: "user" }],
      [["search", "x", "--limit", "100"], "search", { keywords: ["x"], limit: 100 }],
      [["search", "x", "--scope", "user", "--limit", "5"], "search", { keywords: ["x"], scope: "user", limit: 5 }],
      [["search", "--at", "42"], "search", { at: 42 }],
      [["search", "--at", "42", "--around", "0"], "search", { at: 42, around: 0 }],
      [["search", "--at", "42", "--around", "10"], "search", { at: 42, around: 10 }],
      [["search", "--at", "42-60"], "search", { at: 42, end: 60 }],
      [["search", "--at", "a42"], "search", { at: 42, answer: true }],
      [["search", "--scope", "user", "--after", "42"], "search", { scope: "user", after: 42 }],
      [["search", "--scope", "chat", "--limit", "1"], "search", { scope: "chat", limit: 1 }],
      [["search", "--cursor", "opaque"], "search", { cursor: "opaque" }],
    ] as const)("hub %j → %s", async (argv, command, args) => {
      expect((await hub([...argv])).code).toBe(0);
      expect(ledger.calls.slice(-1)).toEqual([{ sessionId: 42, command, args }]);
    });

    it.each([
      [["worker"]],
      [["worker", "fire", "3"]],
      [["worker", "start", "--stdin"]],
      [["worker", "start", "--title", "修 X"]],
      [["worker", "start", "--title", "修 X", "--text", "任务"]],
      [["worker", "start", "--title", "修 X", "--stdin", "extra"]],
      [["worker", "send", "3"]],
      [["worker", "send", "--stdin"]],
      [["worker", "send", "abc", "--stdin"]],
      [["worker", "send", "0", "--stdin"]],
      [["worker", "send", "3", "--title", "x", "--stdin"]],
      [["worker", "end"]],
      [["worker", "end", "1.5"]],
      [["worker", "end", "-1"]],
      [["worker", "end", "3", "4"]],
      [["worker", "list", "--readonly"]],
      [["worker", "show"]],
      [["worker", "show", "abc"]],
      [["worker", "show", "3", "4"]],
      [["worker", "show", "3", "--last", "5"]],
      [["worker", "show", "3", "--task", "--report"]],
      [["worker", "show", "3", "--task", "2"]],
      [["worker", "show", "3", "--report", "0"]],
      [["worker", "show", "3", "--report", "x"]],
      [["worker", "show", "3", "--report", "2", "3"]],
      [["worker", "search", "x"]],
      [["search"]],
      [["search", "--scope", "all"]],
      [["search", "--scope", "workers"]],
      [["search", "--after", "3"]],
      [["search", "x", "--after", "3"]],
      [["search", "--at", "a1-3"]],
      [["search", "--at", "3-2"]],
      [["search", "--at", "1-3", "--around", "2"]],
      [["search", "--cursor", "x", "--limit", "5"]],
      [["search", "x", "--cursor", "y"]],
      [["search", "x", "--limit", "0"]],
      [["search", "x", "--limit", "101"]],
      [["search", "x", "--limit", "abc"]],
      [["search", "x", "--scope", "bad"]],
      [["search", "x", "--around", "2"]],
      [["search", "--at", "0"]],
      [["search", "--at", "abc"]],
      [["search", "--at", "5", "extra"]],
      [["search", "--at", "5", "--scope", "chat"]],
      [["search", "--at", "5", "--limit", "5"]],
      [["search", "--at", "5", "--around", "-1"]],
      [["search", "--at", "5", "--around", "21"]],
      [["search", "x", "--stats"]],
      [["worker", "log"]],
      [["worker", "log", "3", "--last", "0"]],
      [["worker", "log", "3", "--last", "201"]],
      [["worker", "log", "3", "--last", "abc"]],
      [["worker", "log", "3", "--last", "-1"]],
      [["worker", "log", "3", "--last", "1.5"]],
      [["worker", "log", "3", "--last"]],
      [["worker", "log", "3", "--stats", "--last", "5"]],
      [["worker", "log", "3", "--stdin"]],
    ])("usage error: hub %j", async (argv) => {
      const r = await hub([...argv], { stdin: stdinOf("任务") });
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(r.stderr).not.toBe("");
      expect(ledger.calls).toHaveLength(0);
    });

    it("an empty task from --stdin is a usage error", async () => {
      expect((await hub(["worker", "start", "--title", "修 X", "--stdin"], { stdin: stdinOf("\n") })).code).toBe(2);
      expect((await hub(["worker", "send", "3", "--stdin"], { stdin: stdinOf("  ") })).code).toBe(2);
      expect(ledger.calls.map(c => c.command)).toEqual(["status"]);
    });

    it("the usage text lists the worker commands", async () => {
      const r = await hub(["help", "--all"]);
      const vendorUnion = AGENT_VENDORS.join("|");
      const effortUnion = ALL_EFFORTS.join("|");
      for (const usage of [`${cmd} models [--vendor ${vendorUnion}] [--refresh]`, `${cmd} worker start --title`, `--vendor ${vendorUnion}`, `--effort ${effortUnion}`, "--max-time <duration>", "--readonly", "--caps inherit|none|custom [--allow <key>...]", "--no-worktree", `${cmd} worker send <id> [--request-id <request-id>] [--max-time <duration>] [--resume <stop-id>] --stdin`, `${cmd} worker max-time <id> <duration>`, `${cmd} worker end <id>`, `${cmd} worker list`, `${cmd} worker show <id>`, `${cmd} worker log <id> [--last N | --stats]`, `${cmd} ask [--option <option>...] [--recommended <option>] [--replace <id>] [--file [label=]path...] --stdin`]) {
        expect(r.stdout).toContain(usage);
      }
      expect(r.stdout).not.toContain(`${cmd} router ask`);
      expect(r.stdout).not.toContain(`${cmd} graph ask`);
    });

    it("worker start --node [--graph] passes task-graph binding flags and worker end rejects removed --incomplete", async () => {
      expect(
        (await hub(["worker", "start", "--title", "实现 CLI", "--node", "impl-cli", "--graph", "7", "--stdin"], {
          stdin: stdinOf("做 CLI"),
        })).code,
      ).toBe(0);
      expect((await hub(["worker", "end", "3"])).code).toBe(0);
      expect(ledger.calls).toEqual([
        { sessionId: 42, command: "worker.start", args: { title: "实现 CLI", node: "impl-cli", graphId: 7, task: "做 CLI" } },
        { sessionId: 42, command: "status", args: {} },
        { sessionId: 42, command: "worker.end", args: { workerId: 3, requestId: expect.any(String) } },
      ]);
      ledger.calls.length = 0;
      expect((await hub(["worker", "end", "3", "--incomplete"])).code).toBe(HUB_EXIT.usage);
      const badGraph = await hub(["worker", "start", "--title", "修 X", "--node", "n1", "--graph", "abc", "--stdin"], {
        stdin: stdinOf("x"),
      });
      expect(badGraph.code).toBe(HUB_EXIT.usage);
      expect(ledger.calls).toHaveLength(0);
    });

    it("worker start --node 换人：--title、--stdin 都可以不给；给了 --stdin 读到空的也不报错、不带 task", async () => {
      expect((await hub(["worker", "start", "--node", "s1", "--vendor", "codex"])).code).toBe(HUB_EXIT.ok);
      expect((await hub(["worker", "start", "--node", "s1", "--stdin"], { stdin: stdinOf("") })).code).toBe(HUB_EXIT.ok);
      expect((await hub(["worker", "start", "--node", "s1", "--stdin"], { stdin: stdinOf("先跑 X\n") })).code).toBe(HUB_EXIT.ok);
      expect(ledger.calls).toEqual([
        { sessionId: 42, command: "worker.start", args: { vendor: "codex", node: "s1" } },
        { sessionId: 42, command: "worker.start", args: { node: "s1" } },
        { sessionId: 42, command: "worker.start", args: { node: "s1", task: "先跑 X" } },
      ]);
      // 不带 --node 的照旧要 --title、--stdin、非空正文
      ledger.calls.length = 0;
      expect((await hub(["worker", "start", "--stdin"], { stdin: stdinOf("x") })).code).toBe(HUB_EXIT.usage);
      expect((await hub(["worker", "start", "--title", "修 X", "--stdin"], { stdin: stdinOf("") })).code).toBe(HUB_EXIT.usage);
      expect(ledger.calls).toHaveLength(0);
    });
  });

  describe("hub router & hub graph", () => {
    it("ask close <编号> 关掉一张自己的提问卡；缺编号、编号不是正整数、多余参数都是用法错误", async () => {
      ledger.calls.length = 0;
      expect((await hub(["ask", "close", "52"])).code).toBe(0);
      expect(ledger.calls).toEqual([{ sessionId: 42, command: "ask.close", args: { itemId: 52 } }]);
      ledger.calls.length = 0;
      expect((await hub(["ask", "close", "--message", "81"])).code).toBe(0);
      expect(ledger.calls).toEqual([{ sessionId: 42, command: "ask.close", args: { messageId: 81 } }]);
      ledger.calls.length = 0;
      for (const argv of [["ask", "close"], ["ask", "close", "x"], ["ask", "close", "0"], ["ask", "close", "1", "2"], ["ask", "close", "1", "--stdin"], ["ask", "close", "52", "--message", "81"]]) {
        expect((await hub(argv, { stdin: stdinOf("") })).code).toBe(HUB_EXIT.usage);
      }
      expect(ledger.calls).toHaveLength(0);
    });

    it("unified ask (--node / --recommended / --replace) and legacy CLI aliases (router ask / graph ask) forward cleanly to ask", async () => {
      expect(
        (
          await hub(
            [
              "ask",
              "--node",
              "confirm-mcp",
              "--graph",
              "9",
              "--option",
              "全量同步",
              "--option",
              "仅无冲突",
              "--recommended",
              "全量同步",
              "--stdin",
            ],
            { stdin: stdinOf("调研发现 2 项端口不同\n") },
          )
        ).code,
      ).toBe(0);

      expect(
        (
          await hub(
            [
              "router",
              "ask",
              "--question",
              "用独立表还是复用？",
              "--option",
              "独立表（推荐）",
              "--option",
              "复用旧表",
              "--replace",
              "5",
              "--stdin",
            ],
            { stdin: stdinOf("独立表幂等迁移更干净\n") },
          )
        ).code,
      ).toBe(0);

      expect(
        (
          await hub([
            "router",
            "report",
            "--summary",
            "PR #398 已合入",
            "--pr",
            "https://github.com/o/r/pull/398",
            "--worker",
            "395",
            "--file",
            "docs/router-design.md",
            "--link",
            "面板=http://localhost:5173",
          ])
        ).code,
      ).toBe(0);

      expect(ledger.calls).toEqual([
        {
          sessionId: 42,
          command: "ask",
          args: {
            node: "confirm-mcp",
            graphId: 9,
            options: ["全量同步", "仅无冲突"],
            recommended: "全量同步",
            text: "调研发现 2 项端口不同",
          },
        },
        {
          sessionId: 42,
          command: "ask",
          args: {
            options: ["独立表（推荐）", "复用旧表"],
            replaceItemId: 5,
            text: "用独立表还是复用？\n\n独立表幂等迁移更干净",
          },
        },
        {
          sessionId: 42,
          command: "router.report",
          args: {
            summary: "PR #398 已合入",
            links: [
              { label: "PR #398", target: "https://github.com/o/r/pull/398" },
              { label: "Worker #395", target: "worker:395" },
              { label: "面板", target: "http://localhost:5173" },
            ],
            files: [{ label: null, path: join(cwd, "docs", "router-design.md") }],
          },
        },
      ]);
    });

    it("ask --recommended supports exact option text or 1..N index", async () => {
      expect(
        (
          await hub([
            "ask",
            "--option",
            "方案 A",
            "--option",
            "方案 B",
            "--recommended",
            "2",
            "--stdin",
          ], { stdin: stdinOf("选哪个？\n") })
        ).code,
      ).toBe(0);
      expect(ledger.calls[0]?.args).toEqual({
        text: "选哪个？",
        options: ["方案 A", "方案 B"],
        recommended: "方案 B",
      });
    });

    it("graph create / patch 的 usage 直接附一行中立 JSON 字段示例", async () => {
      const r = { stdout: (await hub(["help", "graph", "create"])).stdout + (await hub(["help", "graph", "patch"])).stdout };
      expect(r.stdout).toContain(`JSON：${TASK_GRAPH_CREATE_JSON_HINT}`);
      expect(r.stdout).toContain(`JSON：${TASK_GRAPH_PATCH_JSON_HINT}`);
      for (const field of ["title", "goal", "steps", "brief"]) {
        expect(TASK_GRAPH_CREATE_JSON_HINT).toContain(`"${field}"`);
      }
      for (const field of ["goal", "addSteps", "updateSteps", "removeSteps", "skipSteps"]) {
        expect(TASK_GRAPH_PATCH_JSON_HINT).toContain(`"${field}"`);
      }
    });

    it("graph create / show / list / ask / patch / done / decide / skip / cancel / finish parse cleanly", async () => {
      const spec = JSON.stringify({ nodes: [{ key: "n1", title: "第一步" }] });
      expect((await hub(["graph", "create", "--title", "主线流图", "--stdin"], { stdin: stdinOf(`${spec}\n`) })).code).toBe(0);
      expect((await hub(["graph", "show"])).code).toBe(0);
      expect((await hub(["graph", "show", "9"])).code).toBe(0);
      expect((await hub(["graph", "list", "--all"])).code).toBe(0);
      expect((await hub(["graph", "list", "--status", "completed"])).code).toBe(0);
      expect(
        (
          await hub(
            ["graph", "ask", "confirm-mcp", "--graph", "9", "--option", "全量同步", "--option", "仅无冲突", "--stdin"],
            { stdin: stdinOf("调研发现 2 项端口不同\n") },
          )
        ).code,
      ).toBe(0);
      expect((await hub(["graph", "patch", "9", "--stdin"], { stdin: stdinOf('{"skipNodes":["n1"]}\n') })).code).toBe(0);
      expect(
        (
          await hub([
            "graph",
            "done",
            "n1",
            "--graph",
            "9",
            "--pr",
            "https://github.com/o/r/pull/1",
            "--commit",
            "abc1234",
            "--branch",
            "hub/1-n1",
            "--summary",
            "已完成",
          ])
        ).code,
      ).toBe(0);
      expect((await hub(["graph", "decide", "confirm-mcp", "--choice", "全量同步", "--note", "先备份", "--graph", "9"])).code).toBe(0);
      expect((await hub(["graph", "skip", "n1", "--reason", "不需要了", "--graph", "9"])).code).toBe(0);
      expect((await hub(["graph", "cancel", "9", "--reason", "改方案"])).code).toBe(0);
      expect((await hub(["graph", "finish", "--stdin"], { stdin: stdinOf("已合并发布\n") })).code).toBe(0);
      expect((await hub(["graph", "finish", "9", "--unmerged-ok", "--stdin"], { stdin: stdinOf("实验分支保留不合并\n") })).code).toBe(0);

      expect(ledger.calls.map((c) => ({ command: c.command, args: c.args }))).toEqual([
        { command: "graph.create", args: { title: "主线流图", specJson: spec } },
        { command: "graph.show", args: {} },
        { command: "graph.show", args: { graphId: 9 } },
        { command: "graph.list", args: { all: true } },
        { command: "graph.list", args: { status: "completed" } },
        {
          command: "ask",
          args: {
            node: "confirm-mcp",
            graphId: 9,
            options: ["全量同步", "仅无冲突"],
            text: "调研发现 2 项端口不同",
          },
        },
        { command: "graph.patch", args: { graphId: 9, specJson: '{"skipNodes":["n1"]}' } },
        {
          command: "graph.done",
          args: {
            nodeKey: "n1",
            graphId: 9,
            prUrl: "https://github.com/o/r/pull/1",
            commit: "abc1234",
            branch: "hub/1-n1",
            summary: "已完成",
          },
        },
        { command: "graph.decide", args: { nodeKey: "confirm-mcp", graphId: 9, choice: "全量同步", note: "先备份" } },
        { command: "graph.skip", args: { nodeKey: "n1", graphId: 9, reason: "不需要了" } },
        { command: "graph.cancel", args: { graphId: 9, reason: "改方案" } },
        { command: "graph.finish", args: { summary: "已合并发布" } },
        { command: "graph.finish", args: { graphId: 9, unmergedOk: true, summary: "实验分支保留不合并" } },
      ]);
    });

    it("graph done supports --stdin handoff note alongside optional --summary / --pr", async () => {
      ledger.calls.length = 0;
      expect(
        (await hub(["graph", "done", "impl", "--graph", "5", "--pr", "https://github.com/o/r/pull/9", "--summary", "放行", "--stdin"], {
          stdin: stdinOf("补给下一步审查的话\n"),
        })).code,
      ).toBe(0);
      expect(ledger.calls).toEqual([
        {
          sessionId: 42,
          command: "graph.done",
          args: {
            nodeKey: "impl",
            graphId: 5,
            prUrl: "https://github.com/o/r/pull/9",
            summary: "放行",
            note: "补给下一步审查的话",
          },
        },
      ]);
    });

    it.each([
      [["router"]],
      [["router", "ask", "--option", "A", "--option", "B"]],
      [["router", "ask", "--question", "问", "--option", "只有一个"]],
      [["router", "ask", "--question", "问", "--option", "1", "--option", "2", "--option", "3", "--option", "4", "--option", "5"]],
      [["router", "report"]],
      [["router", "report", "--summary", "好", "--link", "没有等号"]],
      [["router", "note"]],
      [["router", "note", "--clear", "--text", "冲突"]],
      [["graph"]],
      [["graph", "create", "--title", "缺stdin"]],
      [["graph", "ask", "confirm-mcp"]],
      [["graph", "ask", "confirm-mcp", "--question", "问", "--recommended", "1"]],
      [["graph", "patch"]],
      [["graph", "finish"]],
      [["graph", "finish", "1", "2", "--stdin"]],
      [["graph", "decide", "confirm-mcp"]],
      [["graph", "list", "--status", "bogus"]],
    ])("usage error: hub %j", async (argv) => {
      const r = await hub([...argv], { stdin: stdinOf("x") });
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(ledger.calls).toHaveLength(0);
    });
  });

  describe("hub models", () => {
    it.each([
      [["models"], {}],
      [["models", "--vendor", "claude"], { vendor: "claude" }],
      [["models", "--refresh"], { refresh: true }],
      [["models", "--vendor", "agy", "--refresh"], { vendor: "agy", refresh: true }],
    ] as const)("hub %j → models %j", async (argv, args) => {
      const r = await hub([...argv]);
      expect(r.code).toBe(HUB_EXIT.ok);
      expect(ledger.calls).toEqual([{ sessionId: 42, command: "models", args }]);
    });

    it.each([
      [["models", "--vendor", "gemini"]],
      [["models", "--vendor", ""]],
      [["models", "extra"]],
      [["models", "--stdin"]],
      [["models", "--readonly"]],
    ])("usage error: hub %j", async (argv) => {
      const r = await hub([...argv]);
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(r.stderr).toContain(`${cmd} models [--vendor ${AGENT_VENDORS.join("|")}] [--refresh]`);
      expect(ledger.calls).toHaveLength(0);
    });
  });

  describe("hub caps", () => {
    it.each([
      [["caps"], {}],
      [["caps", "--all"], { all: true }],
      [["caps", "--kind", "mcp"], { kind: "mcp" }],
      [["caps", "--vendor", "claude"], { vendor: "claude" }],
      [["caps", "--kind", "skill", "--vendor", "codex", "--all"], { kind: "skill", vendor: "codex", all: true }],
    ] as const)("hub %j → caps %j", async (argv, args) => {
      const r = await hub([...argv]);
      expect(r.code).toBe(HUB_EXIT.ok);
      expect(ledger.calls).toEqual([{ sessionId: 42, command: "caps", args }]);
    });

    it.each([
      [["caps", "--kind", "bogus"]],
      [["caps", "--vendor", "bogus"]],
      [["caps", "extra"]],
      [["caps", "--stdin"]],
    ])("usage error: hub %j", async (argv) => {
      const r = await hub([...argv]);
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(ledger.calls).toHaveLength(0);
    });
  });

  describe("hub project setup（29）", () => {
    it("--stdin 读准备命令（多行、带 $ 原样）", async () => {
      const command = 'pnpm install --frozen-lockfile --ignore-scripts\ncp "$AGENT_HUB_ROOT_PATH/.env" .\n';
      expect((await hub(["project", "setup", "--stdin"], { stdin: stdinOf(command) })).code).toBe(0);
      expect(ledger.calls).toEqual([{ sessionId: 42, command: "project.setup", args: { command: command.slice(0, -1) } }]);
    });

    it("--clear 发 command: null，不读标准输入", async () => {
      expect((await hub(["project", "setup", "--clear"])).code).toBe(0);
      expect(ledger.calls).toEqual([{ sessionId: 42, command: "project.setup", args: { command: null } }]);
    });

    it.each([[["project", "setup"]], [["project", "setup", "--stdin", "--clear"]], [["project", "setup", "--text", "x"]], [["project", "setup", "--clear", "x"]]])(
      "usage error: hub %j",
      async (argv) => {
        const r = await hub([...argv], { stdin: stdinOf("x") });
        expect(r.code).toBe(HUB_EXIT.usage);
        expect(ledger.calls).toHaveLength(0);
      },
    );

    it("标准输入读到空的是用法错（清除要用 --clear）", async () => {
      expect((await hub(["project", "setup", "--stdin"], { stdin: stdinOf("\n") })).code).toBe(2);
      expect(ledger.calls).toHaveLength(0);
    });

    it("用法里有这条命令", async () => {
      const r = await hub(["help", "--all"]);
      expect(r.stdout).toContain(`${cmd} project setup --stdin | --clear`);
    });
  });

  describe("hub worker start 用法", () => {
    it("explains how to pin an independent review and recheck its scope", async () => {
      const r = await hub(["help", "--all"]);
      expect(r.stdout).toContain("--review-branch <branch> --expect-commit <full-commit>");
      expect(r.stdout).toContain("--review-remote <remote> [--review-pr <URL>]");
    });
  });

  describe("long text via --stdin", () => {
    it("delivers a 3 KB memory text with $, backticks and quotes unchanged", async () => {
      const line = "价格 $HUB_TOKEN `rm -rf /` \"双引号\" 'single' \\ $(whoami) ${x}\n";
      let text = "";
      while (Buffer.byteLength(text) < 3 * 1024) text += line;
      const r = await hub(["memory", "set", "--stdin"], { stdin: stdinOf(`${text}\n`) });
      expect(r.code).toBe(0);
      // 去掉末尾一个换行，其余原样
      expect(ledger.calls[0]?.args).toEqual({ text });
    });

    it("strips exactly one trailing newline", async () => {
      await hub(["memory", "set", "--stdin"], { stdin: stdinOf("a\n\n") });
      expect(ledger.calls[0]?.args).toEqual({ text: "a\n" });
    });

    it("strips one trailing CRLF as well", async () => {
      await hub(["memory", "set", "--stdin"], { stdin: stdinOf("a\r\n") });
      await hub(["memory", "set", "--stdin"], { stdin: stdinOf("b\r\n\r\n") });
      expect(ledger.calls.map((c) => c.args)).toEqual([{ text: "a" }, { text: "b\r\n" }]);
    });

    it("invalid UTF-8 on stdin exits 2 without calling the daemon", async () => {
      const stdin = Readable.from([Buffer.from([0x61, 0xff, 0xfe, 0x62])]);
      const r = await hub(["memory", "set", "--stdin"], { stdin });
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(r.stderr).toContain("UTF-8");
      expect(ledger.calls).toHaveLength(0);
    });

    it("stdin that never sends anything exits 2 with a heredoc hint", async () => {
      const r = await hub(["memory", "set", "--stdin"], { stdin: new TrapStdin(), stdinIdleMs: 100 });
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(r.stderr).toContain("标准输入一直没有结束，记得把正文从标准输入喂给 --stdin：bash、zsh 用 heredoc");
      expect(ledger.calls).toHaveLength(0);
    });

    it("slow but steady stdin is not cut off by the idle limit", async () => {
      async function* slow() {
        for (const part of ["一", "二", "三", "四"]) {
          await new Promise((resolve) => setTimeout(resolve, 60));
          yield Buffer.from(part, "utf8");
        }
      }
      const r = await hub(["memory", "set", "--stdin"], { stdin: Readable.from(slow()), stdinIdleMs: 150 });
      expect(r.code).toBe(0);
      expect(ledger.calls[0]?.args).toEqual({ text: "一二三四" });
    });

    it("a real process whose stdin stays open and silent exits 2 instead of hanging", async () => {
      const script = `import { runHub } from ${JSON.stringify(HUB_CLI)};
process.exitCode = await runHub({ argv: process.argv.slice(1), env: process.env, cwd: process.cwd(), stdin: () => process.stdin,
  stdout: process.stdout, stderr: process.stderr, stdinIdleMs: 200 });`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, "memory", "set", "--stdin"], {
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (s: string) => (stderr += s));
      const code = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("hub hung on a silent stdin"));
        }, 10_000);
        child.on("exit", (c) => {
          clearTimeout(timer);
          resolve(c);
        });
      });
      child.stdin.destroy();
      expect(code).toBe(HUB_EXIT.usage);
      expect(stderr).toContain("PowerShell 用单引号 here-string");
      expect(ledger.calls).toHaveLength(0);
    });

    it("memory set --stdin together with --reason", async () => {
      await hub(["memory", "set", "--stdin", "--reason", "r"], { stdin: stdinOf("全文") });
      expect(ledger.calls[0]?.args).toEqual({ text: "全文", reason: "r" });
    });
  });

  describe("does not read stdin without --stdin", () => {
    it("memory set with neither --stdin nor --text exits 2 at once (in-process)", async () => {
      const r = await hub(["memory", "set", "--reason", "r"]);
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(r.stderr).toMatch(/--stdin|--text/);
      expect(ledger.calls).toHaveLength(0);
    });

    it("a real hub process with stdin held open exits 2 without hanging", async () => {
      const child = spawn(process.execPath, [HUB_MAIN, "memory", "set", "--reason", "r"], {
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (s: string) => (stderr += s));
      // 标准输入一直开着，不写也不关
      const code = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("hub hung waiting on stdin"));
        }, 10_000);
        child.on("exit", (c) => {
          clearTimeout(timer);
          resolve(c);
        });
      });
      child.stdin.destroy();
      expect(code).toBe(HUB_EXIT.usage);
      expect(stderr).toMatch(/--stdin|--text/);
    });
  });

  describe("usage errors (exit 2)", () => {
    it.each([
      [[]],
      [["frobnicate"]],
      [["project"]],
      [["project", "archive", "foo"]],
      [["pm"]],
      [["persona"]],
      [["status", "extra"]],
      [["project", "create", "--name", "foo"]],
      [["project", "create", "--folder", "/x", "--bogus", "1"]],
      [["project", "attach"]],
      [["project", "detach", "/a", "/b"]],
      // 11-03 拿掉的命令
      [["pm", "list"]],
      [["project", "assign", "foo", "--to", "阿周", "--text", "交接"]],
      [["persona", "edit"]],
      [["persona", "edit", "--reason", "只有理由"]],
      [["memory", "set", "--mode", "hands_on", "--stdin"]],
      [["project", "create", "--name", "--folder", "/x"]],
    ])("hub %j", async (argv) => {
      const r = await hub([...argv]);
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(r.stderr).not.toBe("");
      expect(ledger.calls).toHaveLength(0);
    });

    it.each([
      [["persona", "show"], `${cmd} memory show`],
      [["persona", "edit", "--stdin"], `${cmd} memory set`],
    ] as const)("the renamed hub %j points to its new name", async (argv, renamed) => {
      const r = await hub([...argv]);
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(r.stderr).toContain(`改名了，用 ${renamed}`);
      expect(ledger.calls).toHaveLength(0);
    });

    it("--stdin and --text together", async () => {
      const r = await hub(["memory", "set", "--stdin", "--text", "x"], { stdin: stdinOf("y") });
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(ledger.calls).toHaveLength(0);
    });

    it("an empty memory text from --stdin or --text", async () => {
      expect((await hub(["memory", "set", "--stdin"], { stdin: stdinOf("\n") })).code).toBe(2);
      expect((await hub(["memory", "set", "--stdin"], { stdin: stdinOf("") })).code).toBe(2);
      expect((await hub(["memory", "set", "--text", ""])).code).toBe(2);
      expect(ledger.calls).toHaveLength(0);
    });

    it("HUB_TOKEN not set", async () => {
      const r = await hub(["status"], { env: { ...env, [ENV_HUB_TOKEN]: undefined } });
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(r.stderr).toContain(ENV_HUB_TOKEN);
    });

    it.each([["a\nb"], ["中文令牌"], ["a b"], ["a\u0001b"]])("HUB_TOKEN with illegal characters %j exits 2 without a stack", async (bad) => {
      const r = await hub(["status"], { env: { ...env, [ENV_HUB_TOKEN]: bad } });
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(r.stderr).toContain(ENV_HUB_TOKEN);
      expect(r.stderr).not.toMatch(/\n\s+at /);
      expect(r.stderr).not.toContain(bad);
      expect(ledger.calls).toHaveLength(0);
    });

    it("a real hub process with an illegal HUB_TOKEN exits 2 with one line and no stack", async () => {
      const r = await run(process.execPath, [HUB_MAIN, "status"], { ...env, [ENV_HUB_TOKEN]: "bad\ntoken" });
      expect(r.status).toBe(HUB_EXIT.usage);
      expect(r.stderr).not.toMatch(/\n\s+at /);
      expect(r.stderr).not.toContain("bad\ntoken");
    });

    it("falls back to HUB_SESSION_GRANT only when HUB_TOKEN is missing or empty, and keeps strict HUB_TOKEN priority", async () => {
      const missingToken = await hub(["status"], {
        env: { ...env, [ENV_HUB_TOKEN]: undefined, [ENV_HUB_SESSION_GRANT]: token },
      });
      expect(missingToken.code).toBe(HUB_EXIT.ok);

      const emptyToken = await hub(["status"], {
        env: { ...env, [ENV_HUB_TOKEN]: "", [ENV_HUB_SESSION_GRANT]: token },
      });
      expect(emptyToken.code).toBe(HUB_EXIT.ok);

      const otherSessionToken = tokens.issue(999);
      const tokenWins = await hub(["status"], {
        env: { ...env, [ENV_HUB_TOKEN]: token, [ENV_HUB_SESSION_GRANT]: otherSessionToken },
      });
      expect(tokenWins.code).toBe(HUB_EXIT.ok);
      expect(ledger.calls.at(-1)?.sessionId).toBe(42);

      const callsBeforeBad = ledger.calls.length;
      const illegalPrimaryNoFallback = await hub(["status"], {
        env: { ...env, [ENV_HUB_TOKEN]: "bad\ntoken", [ENV_HUB_SESSION_GRANT]: token },
      });
      expect(illegalPrimaryNoFallback.code).toBe(HUB_EXIT.usage);
      expect(illegalPrimaryNoFallback.stderr).toContain(ENV_HUB_TOKEN);
      expect(illegalPrimaryNoFallback.stderr).not.toContain("bad\ntoken");
      expect(ledger.calls).toHaveLength(callsBeforeBad);

      const illegalGrant = await hub(["status"], {
        env: { ...env, [ENV_HUB_TOKEN]: undefined, [ENV_HUB_SESSION_GRANT]: "bad grant\nvalue" },
      });
      expect(illegalGrant.code).toBe(HUB_EXIT.usage);
      expect(illegalGrant.stderr).toContain(ENV_HUB_SESSION_GRANT);
      expect(illegalGrant.stderr).not.toContain("bad grant");
      expect(illegalGrant.stderr).not.toMatch(/\n\s+at /);
      expect(ledger.calls).toHaveLength(callsBeforeBad);
    });

    it("不认识的参数、缺值、布尔参数带值：中文，不带 node 的英文原文", async () => {
      const cases: [string[], string][] = [
        [["status", "--foo"], "不认识的参数 --foo"],
        [["status", "-x"], "不认识的参数 -x"],
        [["project", "create", "--name"], "--name 后面要跟一个值"],
        [["project", "create", "--name", "--folder", "/x"], "--name 后面要跟一个值"],
        [["memory", "set", "--stdin=1"], "--stdin 不带值"],
      ];
      for (const [argv, expected] of cases) {
        const r = await hub(argv);
        expect(r.code, argv.join(" ")).toBe(HUB_EXIT.usage);
        expect(r.stderr, argv.join(" ")).toContain(`${cmd}：${expected}`);
        expect(r.stderr, argv.join(" ")).not.toMatch(/Unknown|option|argument|ambiguous|positional/i);
      }
      expect(ledger.calls).toHaveLength(0);
    });

    it("an unexpected exception becomes one Chinese line and exit 4 (not 2), no stack, no exception text", async () => {
      let stderr = "";
      const code = await runHubSafely({
        argv: ["memory", "set", "--stdin"],
        env,
        cwd,
        stdin: () => {
          throw new Error("stdin exploded");
        },
        stdout: { write: () => true },
        stderr: { write: (s: string) => void (stderr += s) },
      });
      expect(code).toBe(HUB_EXIT.internal);
      expect(HUB_EXIT.internal).toBe(4);
      expect(stderr).toBe(`${cmd}：出了意外的错，这条命令没有跑完。重试一次；还不行，把现象告诉用户\n`);
      expect(stderr).not.toContain("stdin exploded");
      expect(ledger.calls).toHaveLength(0);
    });

    it("HUB_SOCK not set", async () => {
      const r = await hub(["status"], { env: { ...env, [ENV_HUB_SOCK]: "" } });
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(r.stderr).toContain(ENV_HUB_SOCK);
    });

    it("已知命令参数错只打印对应命令（或命令组）用法 + help 提示，不打印无关命令；未知顶层命令打印精简索引，环境变量缺失只打印一行错误", async () => {
      const workerStartErr = await hub(["worker", "start", "--stdin"], { stdin: stdinOf("任务") });
      expect(workerStartErr.code).toBe(HUB_EXIT.usage);
      expect(workerStartErr.stderr).toContain(`${cmd}：${cmd} worker start 要 --title <标题>`);
      expect(workerStartErr.stderr).toContain(`${cmd} worker start --title`);
      expect(workerStartErr.stderr).toContain(`Full usage in ${cmd} help --all`);
      expect(workerStartErr.stderr).not.toContain(`${cmd} trigger add`);
      expect(workerStartErr.stderr).not.toContain(`${cmd} worker log`);

      const workerGroupErr = await hub(["worker", "fire", "3"]);
      expect(workerGroupErr.code).toBe(HUB_EXIT.usage);
      expect(workerGroupErr.stderr).toContain(`${cmd} worker start --title`);
      expect(workerGroupErr.stderr).toContain(`${cmd} worker log <id>`);
      expect(workerGroupErr.stderr).toContain(`Full usage in ${cmd} help --all`);
      expect(workerGroupErr.stderr).not.toContain(`${cmd} trigger add`);
      expect(workerGroupErr.stderr).not.toContain(`${cmd} project create`);

      const askErr = await hub(["ask"]);
      expect(askErr.code).toBe(HUB_EXIT.usage);
      expect(askErr.stderr).toContain(
        `${cmd} ask [--option <option>...] [--recommended <option>] [--replace <id>] [--file [label=]path...] --stdin`,
      );
      expect(askErr.stderr).toContain(`Full usage in ${cmd} help --all`);
      expect(askErr.stderr).not.toContain(`${cmd} worker start`);

      const helpOut = await hub(["help"]);
      expect(helpOut.code).toBe(HUB_EXIT.ok);
      expect(Buffer.byteLength(helpOut.stdout, "utf8")).toBeLessThan(4_096);
      const helpAll = await hub(["help", "--all"]);
      expect(helpAll.code).toBe(HUB_EXIT.ok);
      expect(helpAll.stdout).toBe(HUB_USAGE);

      const unknownTop = await hub(["frobnicate"]);
      expect(unknownTop.code).toBe(HUB_EXIT.usage);
      expect(unknownTop.stderr).toContain(`${cmd} help --all`);
      expect(Buffer.byteLength(unknownTop.stderr, "utf8")).toBeLessThan(4_096);

      const emptyArgv = await hub([]);
      expect(emptyArgv.code).toBe(HUB_EXIT.usage);
      expect(emptyArgv.stderr).toContain(`${cmd} help --all`);

      const missingToken = await hub(["worker", "list"], { env: { ...env, [ENV_HUB_TOKEN]: "" } });
      expect(missingToken.code).toBe(HUB_EXIT.usage);
      expect(missingToken.stderr).toContain(ENV_HUB_TOKEN);
      expect(Buffer.byteLength(missingToken.stderr, "utf8")).toBeLessThan(1_024);
    });
  });

  describe("rejected by the daemon (exit 1)", () => {
    it("prints the ledger's message", async () => {
      ledger.failWith = new LedgerRequestError("conflict", "一个项目经理只管一个项目，请新建一个项目经理");
      const r = await hub(["project", "create", "--folder", "/a"]);
      expect(r.code).toBe(HUB_EXIT.rejected);
      expect(r.stderr).toBe("一个项目经理只管一个项目，请新建一个项目经理\n");
      expect(r.stdout).toBe("");
    });

    it("a revoked token is a rejection, not a usage error", async () => {
      tokens.revoke(42);
      const r = await hub(["status"]);
      expect(r.code).toBe(HUB_EXIT.rejected);
      expect(r.stderr).not.toBe("");
    });

    it("an over-long field is rejected by the daemon", async () => {
      const r = await hub(["project", "create", "--folder", "/x", "--name", "n".repeat(100)]);
      expect(r.code).toBe(HUB_EXIT.rejected);
      expect(ledger.calls).toHaveLength(0);
    });

    it("stdin larger than the body limit is refused without reading it all", async () => {
      const huge = "x".repeat(2 * 1024 * 1024);
      const r = await hub(["memory", "set", "--stdin"], { stdin: stdinOf(huge) });
      expect([HUB_EXIT.usage, HUB_EXIT.rejected]).toContain(r.code);
      expect(r.stderr).not.toBe("");
      expect(ledger.calls).toHaveLength(0);
    });
  });

  describe("unreachable daemon (exit 3)", () => {
    const UNREACHABLE = /连不上守护进程/;
    const MAYBE_EXECUTED = new RegExp(`请求可能已经执行，请先用 \`${cmd} status\` 确认`);

    it("HUB_SOCK points at a missing file", async () => {
      const r = await hub(["status"], { env: { ...env, [ENV_HUB_SOCK]: join(dir, "nope.sock") } });
      expect(r.code).toBe(HUB_EXIT.unreachable);
      expect(r.stderr).toMatch(UNREACHABLE);
    });

    it("HUB_SOCK points at a regular file", async () => {
      const file = join(dir, "plain");
      writeFileSync(file, "");
      const r = await hub(["status"], { env: { ...env, [ENV_HUB_SOCK]: file } });
      expect(r.code).toBe(HUB_EXIT.unreachable);
      expect(r.stderr).toMatch(UNREACHABLE);
    });

    it("the daemon has stopped (socket closed)", async () => {
      await running.close();
      const r = await hub(["status"]);
      expect(r.code).toBe(HUB_EXIT.unreachable);
      expect(r.stderr).toMatch(UNREACHABLE);
      // afterEach 会再关一次，换一个能关的
      const sock2 = process.platform === "win32" ? resolveHubPaths({}, join(dir, "h2")).hubSock : join(dir, "run2", "hub.sock");
      running = await startAgentApi({ ledger, tokens, runDir: join(dir, "run2"), hubSock: sock2 });
    });

    it("守护进程没开：只打 network 那句话和 hint，不打 ENOENT、ECONNREFUSED 这类系统码", async () => {
      for (const sock of [join(dir, "nope.sock"), join(dir, "plain")]) {
        writeFileSync(join(dir, "plain"), "");
        const r = await hub(["status"], { env: { ...env, [ENV_HUB_SOCK]: sock } });
        expect(r.code).toBe(HUB_EXIT.unreachable);
        expect(r.stderr).toBe(`${LOCAL_ERRORS.network.text}。${LOCAL_ERRORS.network.hint}\n`);
        expect(r.stderr).not.toMatch(/ENOENT|ECONNREFUSED|ENOTSOCK|ECONN|EACCES/);
      }
    });

    it("unreachable is not reported as maybe-executed", async () => {
      const r = await hub(["status"], { env: { ...env, [ENV_HUB_SOCK]: join(dir, "nope.sock") } });
      expect(r.stderr).not.toMatch(MAYBE_EXECUTED);
    });

    it("the daemon accepts but never answers (timeout): sent, maybe executed", async () => {
      const sock = join(dir, "silent.sock");
      const held: Socket[] = [];
      const silent: Server = createServer((socket) => void held.push(socket));
      await new Promise<void>((resolve) => silent.listen(sock, resolve));
      try {
        const r = await hub(["status"], { env: { ...env, [ENV_HUB_SOCK]: sock }, timeoutMs: 200 });
        expect(r.code).toBe(HUB_EXIT.unreachable);
        expect(r.stderr).toMatch(MAYBE_EXECUTED);
        expect(r.stderr).toContain(`${cmd} status`);
        expect(r.stderr).not.toMatch(UNREACHABLE);
      } finally {
        for (const socket of held) socket.destroy();
        await new Promise<void>((resolve) => silent.close(() => resolve()));
      }
    });

    it("the daemon reads the request then drops the connection: sent, maybe executed", async () => {
      const sock = join(dir, "drop.sock");
      const dropper: Server = createServer((socket) => socket.once("data", () => socket.destroy()));
      await new Promise<void>((resolve) => dropper.listen(sock, resolve));
      try {
        const r = await hub(["status"], { env: { ...env, [ENV_HUB_SOCK]: sock } });
        expect(r.code).toBe(HUB_EXIT.unreachable);
        expect(r.stderr).toMatch(MAYBE_EXECUTED);
      } finally {
        await new Promise<void>((resolve) => dropper.close(() => resolve()));
      }
    });
  });

  describe("path arguments", () => {
    it("expands a leading ~ to HOME", async () => {
      await hub(["project", "create", "--folder", "~/code/foo"]);
      expect(ledger.calls[0]?.args).toEqual({ folder: join(home, "code", "foo") });
    });

    it("expands a bare ~ and ~ in attach/detach", async () => {
      await hub(["project", "attach", "~"]);
      await hub(["project", "detach", "~/x"]);
      expect(ledger.calls.map((c) => c.args)).toEqual([{ folder: home }, { folder: join(home, "x") }]);
    });

    it("resolves relative paths against the current directory", async () => {
      await hub(["project", "create", "--folder", "sub/dir"]);
      await hub(["project", "attach", "."]);
      expect(ledger.calls.map((c) => c.args)).toEqual([{ folder: join(cwd, "sub", "dir") }, { folder: cwd }]);
    });

    it("does not treat ~user or a ~ in the middle as HOME", async () => {
      await hub(["project", "attach", "/a/~/b"]);
      expect(ledger.calls[0]?.args).toEqual({ folder: "/a/~/b" });
    });

    it("~ without HOME is a usage error", async () => {
      const r = await hub(["project", "attach", "~/x"], { env: { ...env, HOME: undefined } });
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(ledger.calls).toHaveLength(0);
    });
  });

  describe.skipIf(process.platform === "win32")("run/bin/hub shim", () => {
    it("writes an executable 0700 wrapper that runs hub with the given node", async () => {
      const binDir = join(dir, "run", "bin");
      const shim = installHubShim({ binDir });
      expect(shim).toBe(join(binDir, cmd));
      expect(statSync(shim).mode & 0o777).toBe(0o700);
      expect(statSync(binDir).mode & 0o777).toBe(0o700);
      const content = readFileSync(shim, "utf8");
      expect(content.startsWith("#!/bin/sh\n")).toBe(true);
      expect(content).toContain(process.execPath);

      // 服务在本进程里，不能用 spawnSync（会卡住事件循环）
      const r = await run(shim, ["project", "create", "--folder", "~/p"], { PATH: "/usr/bin:/bin", ...env });
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("已执行 project.create（会话 42）\n");
      expect(ledger.calls[0]?.args).toEqual({ folder: join(home, "p") });
    });

    it("exit codes pass through the shim", () => {
      const shim = installHubShim({ binDir: join(dir, "run", "bin") });
      const r = spawnSync(shim, ["status"], { env: { PATH: "/usr/bin:/bin", [ENV_HUB_SOCK]: running.socketPath }, encoding: "utf8" });
      expect(r.status).toBe(HUB_EXIT.usage);
    });

    it("quotes paths with spaces and single quotes", () => {
      const odd = join(dir, "it's here");
      mkdirSync(odd);
      const fakeNode = join(odd, "my node");
      writeFileSync(fakeNode, '#!/bin/sh\necho "args:$#:$1:$2:$3"\n', { mode: 0o755 });
      const shim = installHubShim({ binDir: join(dir, "bin2"), nodePath: fakeNode, mainScript: join(odd, "main $x.ts") });
      const r = spawnSync(shim, ["a b", "$HOME"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
      expect(r.stdout).toBe(`args:3:${join(odd, "main $x.ts")}:a b:$HOME\n`);
    });

    it("rewrites an existing shim (e.g. node moved) and keeps it 0700", () => {
      const binDir = join(dir, "run", "bin");
      installHubShim({ binDir, nodePath: "/old/node" });
      const shim = installHubShim({ binDir });
      expect(readFileSync(shim, "utf8")).not.toContain("/old/node");
      expect(statSync(shim).mode & 0o777).toBe(0o700);
    });
  });

  describe("hub self-reload", () => {
    it("项目经理登记成功立即返回；--build 原样带上；Worker 调被拒（退出码 rejected）；多余参数是用法错", async () => {
      const calls: Array<{ sessionId: number; build: boolean }> = [];
      const runDir2 = join(dir, "run-sr");
      const srSock = process.platform === "win32" ? resolveHubPaths({}, join(dir, "hsr")).hubSock : join(runDir2, "hub.sock");
      const api2 = await startAgentApi({
        ledger,
        tokens,
        runDir: runDir2,
        hubSock: srSock,
        selfReload: (input) => {
          calls.push(input);
          return { text: "已登记空闲排空热重启", data: null };
        },
      });
      try {
        ledger.sessionRoles.set(951, "pm");
        ledger.sessionRoles.set(952, "worker");
        const pmEnv = { [ENV_HUB_TOKEN]: tokens.issue(951), [ENV_HUB_SOCK]: api2.socketPath, HOME: home };
        const workerEnv = { [ENV_HUB_TOKEN]: tokens.issue(952), [ENV_HUB_SOCK]: api2.socketPath, HOME: home };

        const r1 = await hub(["self-reload"], { env: pmEnv });
        expect(r1.code).toBe(HUB_EXIT.ok);
        expect(r1.stdout).toBe("已登记空闲排空热重启\n");
        const r2 = await hub(["self-reload", "--build"], { env: pmEnv });
        expect(r2.code).toBe(HUB_EXIT.ok);
        expect(calls).toEqual([
          { sessionId: 951, build: false },
          { sessionId: 951, build: true },
        ]);

        const denied = await hub(["self-reload"], { env: workerEnv });
        expect(denied.code).toBe(HUB_EXIT.rejected);
        expect(denied.stderr).toContain("只有项目经理");
        expect(calls).toHaveLength(2);

        const usage = await hub(["self-reload", "now"], { env: pmEnv });
        expect(usage.code).toBe(HUB_EXIT.usage);
        expect(usage.stderr).toContain("self-reload [--build | --cancel | --status]");
        expect(HUB_USAGE).toContain("self-reload [--build | --cancel | --status]");

        const r3 = await hub(["self-reload", "--cancel"], { env: pmEnv });
        expect(r3.code).toBe(HUB_EXIT.ok);
        const r4 = await hub(["self-reload", "--status"], { env: pmEnv });
        expect(r4.code).toBe(HUB_EXIT.ok);
        expect(calls).toEqual([
          { sessionId: 951, build: false },
          { sessionId: 951, build: true },
          { sessionId: 951, build: false, cancel: true },
          { sessionId: 951, build: false, status: true },
        ]);
        expect((await hub(["self-reload", "--build", "--cancel"], { env: pmEnv })).code).toBe(HUB_EXIT.usage);
        expect((await hub(["self-reload", "--cancel", "--status"], { env: pmEnv })).code).toBe(HUB_EXIT.usage);
      } finally {
        await api2.close();
      }
    });
  });

  describe("hub dispatch (Router Track B dedicated CLI)", () => {
    it("routes all 7 dispatch subcommands to /v1/router.dispatch without touching stdin on --verbatim", async () => {
      const dispatches: Array<{ sessionId: number; commandId: number; payload: unknown }> = [];
      const { createRouterSandboxGuard } = await import("../daemon/router/sandbox.ts");
      const sandboxGuard = createRouterSandboxGuard();
      const runDir2 = join(dir, "run-r");
      const rSock = process.platform === "win32" ? resolveHubPaths({}, join(dir, "hr")).hubSock : join(runDir2, "hub.sock");
      const routerApi = await startAgentApi({
        ledger,
        tokens,
        runDir: runDir2,
        hubSock: rSock,
        sandboxGuard,
        onRouterDispatch: async (sessionId, commandId, payload) => {
          dispatches.push({ sessionId, commandId, payload });
          return { text: `已投递 ${payload.op}`, data: { op: payload.op } };
        },
      });
      try {
        const assistantSessionId = 901;
        ledger.sessionRoles.set(assistantSessionId, "assistant");
        sandboxGuard.bind(assistantSessionId, 77);
        const routerToken = tokens.issue(assistantSessionId);
        const routerEnv = { [ENV_HUB_TOKEN]: routerToken, [ENV_HUB_SOCK]: routerApi.socketPath, HOME: home };

        // 1. pm --verbatim (TrapStdin verifies stdin is NOT touched!)
        const r1 = await hub(["dispatch", "pm", "--device", "self", "--pm", "2", "--verbatim"], { env: routerEnv });
        expect(r1.code).toBe(HUB_EXIT.ok);
        expect(r1.stdout).toBe("已投递 pm\n");

        // 2. pm --stdin (multi-target split)
        const r2 = await hub(["dispatch", "pm", "--device", "dev-2", "--pm", "3", "--stdin"], {
          env: routerEnv,
          stdin: stdinOf("拆分后的第二项任务\n"),
        });
        expect(r2.code).toBe(HUB_EXIT.ok);

        // 3. worker-start --readonly --verbatim
        const r3 = await hub(
          [
            "dispatch",
            "worker-start",
            "--device",
            "self",
            "--project",
            "5",
            "--title",
            "排查泄漏",
            "--vendor",
            "claude",
            "--effort",
            "low",
            "--readonly",
            "--verbatim",
          ],
          { env: routerEnv },
        );
        expect(r3.code).toBe(HUB_EXIT.ok);
        const r3b = await hub(
          [
            "dispatch",
            "worker-start",
            "--device",
            "self",
            "--project",
            "5",
            "--title",
            "排查 Neon",
            "--vendor",
            "agy",
            "--effort",
            "XHigh",
            "--verbatim",
          ],
          { env: routerEnv },
        );
        expect(r3b.code).toBe(HUB_EXIT.ok);

        // 4. worker-stop
        const r4 = await hub(["dispatch", "worker-stop", "--device", "self", "--worker", "9"], { env: routerEnv });
        expect(r4.code).toBe(HUB_EXIT.ok);

        // 5. worker-send --verbatim
        const r5 = await hub(["dispatch", "worker-send", "--device", "dev-2", "--worker", "11", "--verbatim"], { env: routerEnv });
        expect(r5.code).toBe(HUB_EXIT.ok);

        // 6. worker-end
        const r6 = await hub(["dispatch", "worker-end", "--device", "self", "--worker", "9"], { env: routerEnv });
        expect(r6.code).toBe(HUB_EXIT.ok);

        // 7. worker-list
        const r7 = await hub(["dispatch", "worker-list", "--device", "self", "--project", "5"], { env: routerEnv });
        expect(r7.code).toBe(HUB_EXIT.ok);

        // 7b. project-show（只读，展开项目档案）
        const r7b = await hub(["dispatch", "project-show", "--device", "dev-2", "--project", "6"], { env: routerEnv });
        expect(r7b.code).toBe(HUB_EXIT.ok);

        // 8. project-create (remote preserves ~/..., self expands local path)
        const r8 = await hub(
          [
            "dispatch",
            "project-create",
            "--device",
            "dev-2",
            "--folder",
            "~/demo-app",
            "--name",
            "Demo",
            "--pm-name",
            "小张",
            "--vendor",
            "claude",
          ],
          { env: routerEnv },
        );
        expect(r8.code).toBe(HUB_EXIT.ok);

        expect(dispatches).toEqual([
          { sessionId: 901, commandId: 77, payload: { op: "pm", device: "self", pmId: 2, verbatim: true } },
          { sessionId: 901, commandId: 77, payload: { op: "pm", device: "dev-2", pmId: 3, text: "拆分后的第二项任务" } },
          {
            sessionId: 901,
            commandId: 77,
            payload: {
              op: "worker-start",
              device: "self",
              projectId: 5,
              title: "排查泄漏",
              vendor: "claude",
              effort: "low",
              readonly: true,
              verbatim: true,
            },
          },
          {
            sessionId: 901,
            commandId: 77,
            payload: {
              op: "worker-start",
              device: "self",
              projectId: 5,
              title: "排查 Neon",
              vendor: "agy",
              effort: "xhigh",
              verbatim: true,
            },
          },
          { sessionId: 901, commandId: 77, payload: { op: "worker-stop", device: "self", workerId: 9 } },
          { sessionId: 901, commandId: 77, payload: { op: "worker-send", device: "dev-2", workerId: 11, verbatim: true } },
          { sessionId: 901, commandId: 77, payload: { op: "worker-end", device: "self", workerId: 9 } },
          { sessionId: 901, commandId: 77, payload: { op: "worker-list", device: "self", projectId: 5 } },
          { sessionId: 901, commandId: 77, payload: { op: "project-show", device: "dev-2", projectId: 6 } },
          {
            sessionId: 901,
            commandId: 77,
            payload: {
              op: "project-create",
              device: "dev-2",
              folder: "~/demo-app",
              name: "Demo",
              pmName: "小张",
              vendor: "claude",
            },
          },
        ]);
      } finally {
        await routerApi.close();
      }
    });

    it("rejects --verbatim combined with --stdin or missing both on text-bearing dispatch subcommands", async () => {
      const both = await hub(["dispatch", "pm", "--device", "self", "--pm", "2", "--verbatim", "--stdin"], {
        stdin: stdinOf("x"),
      });
      expect(both.code).toBe(HUB_EXIT.usage);
      expect(both.stderr).toContain("--verbatim 和 --stdin 只能用一个");

      const neither = await hub(["dispatch", "pm", "--device", "self", "--pm", "2"]);
      expect(neither.code).toBe(HUB_EXIT.usage);
      expect(neither.stderr).toContain("--verbatim 或 --stdin");

      const badEffort = await hub(["dispatch", "worker-start", "--device", "self", "--project", "5", "--title", "x", "--effort", "LOW", "--verbatim"]);
      expect(badEffort.code).toBe(HUB_EXIT.usage);
      expect(badEffort.stderr).toContain(`--effort 只能是 ${ALL_EFFORTS.join("、")}`);
    });

    it("hub dispatch project-show：解析 --device 和 --project，缺一个报用法错误", async () => {
      const noProject = await hub(["dispatch", "project-show", "--device", "self"]);
      expect(noProject.code).toBe(HUB_EXIT.usage);
      expect(noProject.stderr).toContain("--project <projectId>");
      const noDevice = await hub(["dispatch", "project-show", "--project", "7"]);
      expect(noDevice.code).toBe(HUB_EXIT.usage);
      expect(noDevice.stderr).toContain("--device <self|deviceId>");
      const extra = await hub(["dispatch", "project-show", "--device", "self", "--project", "7", "--verbatim"]);
      expect(extra.code).toBe(HUB_EXIT.usage);
      expect(noProject.stderr).toContain("dispatch project-show --device <self|deviceId> --project <projectId>");
    });

    it("hub router note 不再是命令", async () => {
      const r = await hub(["router", "note", "--text", "备忘"]);
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(HUB_USAGE).not.toContain("router note");
    });
  });

  describe("loopback TCP bridge & HUB_SOCK exfiltration guard", () => {
    it("accepts tcp://127.0.0.1:<port> loopback bridge and strictly rejects non-loopback hosts, 0.0.0.0, URLs, and remote UNC pipes", async () => {
      expect(parseHubEndpoint("tcp://127.0.0.1:4317")).toEqual({ kind: "tcp", host: "127.0.0.1", port: 4317 });
      expect(parseHubEndpoint("\\\\.\\pipe\\fusa-abc-hub")).toEqual({
        kind: "socket",
        socketPath: "\\\\.\\pipe\\fusa-abc-hub",
      });

      for (const malicious of [
        "tcp://0.0.0.0:4317",
        "tcp://localhost:4317",
        "tcp://[::1]:4317",
        "tcp://192.168.1.10:4317",
        "tcp://evil.example.com:80",
        "tcp://127.0.0.1:0",
        "tcp://127.0.0.1:04317",
        "tcp://127.0.0.1:70000",
        "tcp://127.0.0.1:4317/extra",
        "http://127.0.0.1:4317",
        "https://evil.example.com/pwn",
        "\\\\evil-smb-server\\pipe\\fusa-hub",
        "//evil-smb-server/pipe/fusa-hub",
        "\\\\?\\UNC\\evil\\share\\hub.sock",
        "\\\\.\\pipe\\",
        "\\\\.\\pipe\\nested\\bad",
      ]) {
        expect(parseHubEndpoint(malicious), malicious).toBeNull();
        const rejected = await hub(["status"], { env: { ...env, [ENV_HUB_SOCK]: malicious } });
        expect(rejected.code, malicious).toBe(HUB_EXIT.usage);
        expect(rejected.stderr, malicious).toContain("不是合法的本机守护进程地址");
      }
      expect(ledger.calls).toHaveLength(0);

      // 验证合法的 tcp://127.0.0.1:<port> 回环桥接端到端畅通
      const { startHubPipeLoopbackBridge } = await import("../daemon/platform/win32/mxc-runner.ts");
      const bridge = await startHubPipeLoopbackBridge(running.socketPath);
      try {
        const okRes = await hub(["status"], { env: { ...env, [ENV_HUB_SOCK]: bridge.endpoint } });
        expect(okRes.code).toBe(HUB_EXIT.ok);
        expect(okRes.stdout).toContain("status");
      } finally {
        await bridge.close();
      }
    });
  });

  describe("--file（交付物，docs/deliverables-design.md）", () => {
    it.each([
      { argv: ["ask", "--stdin"], file: "同页名单仍显示0/1待提交=./a=b.png", path: () => join(cwd, "a=b.png") },
      { argv: ["router", "report", "--summary", "做完了"], file: "同页名单仍显示0/1待提交=/tmp/a=b.png", path: () => resolve(cwd, "/tmp/a=b.png") },
    ])("preserves slash labels and equals signs in paths for $argv", async ({ argv, file, path }) => {
      const r = await hub([...argv, "--file", file], { stdin: stdinOf("看看\n") });
      expect(r.code).toBe(HUB_EXIT.ok);
      expect(ledger.calls[0]?.args).toMatchObject({ files: [{ label: "同页名单仍显示0/1待提交", path: path() }] });
    });

    it("hub ask 和 hub router report 的 --file 可以写多个，按 `标签=路径` 解析成 files", async () => {
      expect(
        (await hub(["ask", "--file", "方案=/tmp/plan.md", "--file", "/tmp/shot.png", "--stdin"], { stdin: stdinOf("方案好了，请验收\n") })).code,
      ).toBe(0);
      expect(
        (await hub(["router", "report", "--summary", "做完了", "--file", "验收结论=/tmp/verdict.md", "--file", "录屏=/tmp/rec.mp4"])).code,
      ).toBe(0);
      expect(ledger.calls.map((c) => c.args)).toEqual([
        {
          text: "方案好了，请验收",
          files: [
            { label: "方案", path: "/tmp/plan.md" },
            { label: null, path: "/tmp/shot.png" },
          ],
        },
        {
          summary: "做完了",
          files: [
            { label: "验收结论", path: "/tmp/verdict.md" },
            { label: "录屏", path: "/tmp/rec.mp4" },
          ],
        },
      ]);
    });

    it("--file 的相对路径按 hub 的当前目录变成绝对路径", async () => {
      expect((await hub(["ask", "--node", "impl", "--file", "方案=docs/x-design.md", "--file", "~/shot.png", "--stdin"], { stdin: stdinOf("看看\n") })).code).toBe(0);
      expect(ledger.calls[0]?.args).toEqual({
        node: "impl",
        text: "看看",
        files: [
          { label: "方案", path: join(cwd, "docs", "x-design.md") },
          { label: null, path: join(home, "shot.png") },
        ],
      });
    });

    it("--file 超过 HUB_FILE_ARGS_MAX 个时报用法错误", async () => {
      const many = Array.from({ length: HUB_FILE_ARGS_MAX + 1 }, (_, i) => ["--file", `/tmp/${i}.png`]).flat();
      const r = await hub(["router", "report", "--summary", "好", ...many]);
      expect(r.code).toBe(HUB_EXIT.usage);
      expect(r.stderr).toContain(`--file有 ${HUB_FILE_ARGS_MAX + 1} 个，上限 ${HUB_FILE_ARGS_MAX} 个`);
      const empty = await hub(["router", "report", "--summary", "好", "--file", "方案="]);
      expect(empty.code).toBe(HUB_EXIT.usage);
      expect(ledger.calls).toHaveLength(0);
    });
  });
});
