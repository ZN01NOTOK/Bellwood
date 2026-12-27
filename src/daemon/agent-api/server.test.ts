import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_VENDORS,
  HUB_COMMANDS,
  HUB_MAX_BODY_BYTES,
  HUB_REQUEST_TIMEOUT_MS,
  HUB_TIMEOUT_CHECK_MS,
  LedgerRequestError,
  MAX_DESCRIPTION_CHARS,
  MAX_GRAPH_SPEC_BYTES,
  MAX_NAME_CHARS,
  MAX_PATH_BYTES,
  MAX_PERSONA_BYTES,
  MAX_REASON_CHARS,
  MAX_TASK_BYTES,
  MAX_SETUP_COMMAND_BYTES,
  MAX_WORKER_TITLE_CHARS,
  hubPath,
  type HubArgsMap,
  type HubCommand,
  type HubResponse,
  type SessionTokens,
  type WorkspaceProbe,
} from "../../shared/index.ts";
import { API_ERRORS } from "../../shared/errors.ts";
import { SELF_RELOAD_AGENT_PATH, SELF_RELOAD_UNSUPPORTED_MESSAGE } from "../../shared/hub.ts";
import { MAX_UNIX_SOCKET_PATH_BYTES } from "../../shared/paths.ts";
import { createModelCatalogs } from "../driver/model-catalog.ts";
import { FakeHubLedger } from "./fake-ledger.ts";
import { createAgentApi, startAgentApi, type RunningAgentApi } from "./server.ts";
import { createSessionTokens } from "./tokens.ts";

/** 测试的 socket 放在 /tmp 下，路径短，远低于 macOS 的 103 字节上限。 */
function shortTempDir(): string {
  return mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "ah-"));
}

const VALID_ARGS: { [C in HubCommand]: HubArgsMap[C] } = {
  status: {},
  history: { scope: "chat" }, "worker.revoke-history": { workerId: 1 },
  checklist: { kind: "set", titles: ["Read settings", "Compare settings"] },
  search: { keywords: ["登录", "bug"], scope: "all", limit: 5 },
  "project.create": { folder: "/x", name: "foo", description: "一个项目" },
  "project.attach": { folder: "/y" },
  "project.detach": { folder: "/y" },
  "project.setup": { command: "pnpm install --frozen-lockfile --ignore-scripts" },
  "memory.show": {},
  "memory.set": { text: "新的性格设定", reason: "用户要求" },
  "role.list": {},
  "role.show": { name: "审查" },
  "role.set": { name: "审查", summary: "独立审查", text: "- [rule] 先读规范。\n", reason: "初始化角色" },
  "role.remove": { name: "审查", reason: "不再需要" },
  models: { vendor: "claude", refresh: true },
  caps: { kind: "mcp", vendor: "claude" },
  "group.set": { groupId: 1, add: [2] },
  "group.show": { groupId: 1 },
  "worker.start": { title: "修 X", task: "把 X 修好，测试要过", model: "claude-haiku-5-5", readonly: true, noWorktree: true, maxTimeMs: 1_800_000 },
  "worker.send": { workerId: 3, text: "再改一下", maxTimeMs: 900_000 },
  "worker.max-time": { workerId: 3, maxTimeMs: 2_700_000 },
  "worker.end": { workerId: 3 },
  "worker.list": {},
  "worker.show": { workerId: 3 },
  "worker.log": { workerId: 3, last: 10 },
  ask: { text: "用 A 还是 B？" },
  "ask.close": { itemId: 52 },
  "ask.list": {},
  "ask.show": { itemId: 52 },
  "trigger.add": { name: "每日汇报", on: "hub clock --daily 09:00", body: "汇报昨天的进展" },
  "trigger.list": {},
  "trigger.show": { triggerId: 3 },
  "trigger.test": { event: { kind: "report" } },
  "trigger.edit": { triggerId: 3, name: "升级汇报", expiresMs: 60_000 },
  "trigger.pause": { triggerId: 3 },
  "trigger.resume": { triggerId: 3 },
  "trigger.remove": { triggerId: 3 },
  "router.report": { summary: "里程碑已完成", links: [{ label: "PR #1", target: "https://github.com/o/r/pull/1" }] },
  "graph.create": { title: "任务流图", specJson: '{"nodes":[{"key":"n1","title":"第一步"}]}' },
  "graph.show": { graphId: 1 },
  "graph.list": { all: true },
  "graph.patch": { graphId: 1, specJson: '{"skipNodes":["n1"]}' },
  "graph.done": { nodeKey: "n1", graphId: 1, prUrl: "https://github.com/o/r/pull/1", commit: "abc1234", branch: "hub/1-n1", summary: "通过" },
  "graph.decide": { nodeKey: "gate-1", graphId: 1, choice: "A", note: "同意" },
  "graph.skip": { nodeKey: "n1", graphId: 1, reason: "不再需要" },
  "graph.cancel": { graphId: 1, reason: "取消任务图" },
  "graph.finish": { graphId: 1, unmergedOk: true, summary: "里程碑已合并交付" },
  "terminal.run": { command: "echo hi", waitMs: 0 },
  "terminal.read": { lines: 20, waitMs: 0 },
  "terminal.send": { text: "yes", waitMs: 0 },
  "terminal.end": {},
};

describe("agent api over inject", () => {
  let ledger: FakeHubLedger;
  let tokens: SessionTokens;
  let app: FastifyInstance;
  let tokenA: string;
  let tokenB: string;

  beforeEach(async () => {
    ledger = new FakeHubLedger();
    tokens = createSessionTokens();
    tokenA = tokens.issue(11);
    tokenB = tokens.issue(22);
    app = createAgentApi({ ledger, tokens });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  const call = (command: string, body: unknown, token: string | null = tokenA, extraHeaders: Record<string, string> = {}) =>
    app.inject({
      method: "POST",
      url: `/v1/${command}`,
      headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...extraHeaders },
      payload: body as object,
    });

  describe("tokens", () => {
    it("rejects a request without Authorization with 401 and never calls the ledger", async () => {
      const res = await call("status", {}, null);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ ok: false, code: "unauthorized", message: expect.any(String) });
      expect(ledger.calls).toHaveLength(0);
    });

    it("rejects a wrong token with 401", async () => {
      const res = await call("status", {}, "not-a-real-token");
      expect(res.statusCode).toBe(401);
      expect(res.json().code).toBe("unauthorized");
      expect(ledger.calls).toHaveLength(0);
    });

    it("rejects a revoked token with 401", async () => {
      tokens.revoke(11);
      const res = await call("status", {}, tokenA);
      expect(res.statusCode).toBe(401);
      expect(res.json().code).toBe("unauthorized");
      expect(ledger.calls).toHaveLength(0);
    });

    it("rejects other auth schemes and an empty bearer", async () => {
      for (const authorization of [`Basic ${tokenA}`, "Bearer", "Bearer ", `Bearer ${tokenA} extra`, tokenA]) {
        const res = await app.inject({ method: "POST", url: hubPath("status"), headers: { authorization }, payload: {} });
        expect(res.statusCode, authorization).toBe(401);
      }
      expect(ledger.calls).toHaveLength(0);
    });

    it("checks the token before the route and the body (unknown command, oversized body)", async () => {
      expect((await call("nope", {}, null)).statusCode).toBe(401);
      const huge = { text: "x".repeat(HUB_MAX_BODY_BYTES + 10) };
      expect((await call("memory.set", huge, "bad")).statusCode).toBe(401);
      expect(ledger.calls).toHaveLength(0);
    });
  });

  describe("identity", () => {
    it("passes the session resolved from the token to the ledger", async () => {
      const resA = await call("status", {}, tokenA);
      const resB = await call("status", {}, tokenB);
      expect(resA.statusCode).toBe(200);
      expect(resB.statusCode).toBe(200);
      expect(ledger.calls.map((c) => c.sessionId)).toEqual([11, 22]);
    });

    it("does not accept a self-declared identity in the body", async () => {
      const res = await call("status", { sessionId: 22 }, tokenA);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("invalid");
      expect(ledger.calls).toHaveLength(0);
    });
  });

  describe("commands", () => {
    it.each(HUB_COMMANDS)("routes %s to ledger.hubCall with the body as args", async (command) => {
      if (command === "history") ledger.sessionRoles.set(11, "worker");
      const res = await call(command, VALID_ARGS[command]);
      expect(res.statusCode).toBe(200);
      const body = res.json() as HubResponse;
      expect(body).toEqual({ ok: true, text: expect.stringContaining(command), data: expect.anything() });
      expect(ledger.calls).toEqual([{ sessionId: 11, command, args: VALID_ARGS[command] }]);
    });

    it("validates trigger events before ledger dispatch and rejects mixed sources", async () => {
      const add = { name: "internal", event: { kind: "report" }, body: "check" };
      expect((await call("trigger.add", add)).statusCode).toBe(200);
      expect((await call("trigger.edit", { triggerId: 1, event: add.event })).statusCode).toBe(200);
      expect((await call("trigger.add", { ...add, on: "echo ok" })).statusCode).toBe(400);
      expect((await call("trigger.add", { ...add, once: true })).statusCode).toBe(400);
      expect((await call("trigger.edit", { triggerId: 1, event: { kind: "report", roleId: 3 } })).statusCode).toBe(400);
      expect((await call("trigger.test", { event: add.event, triggerId: 1 })).statusCode).toBe(400);
      expect((await call("trigger.test", { event: { kind: "worker-brief", check: "echo ok" } })).statusCode).toBe(400);
      expect(ledger.calls).toHaveLength(2);
    });

    it("accepts optional fields being absent", async () => {
      expect((await call("project.create", { folder: "/x" })).statusCode).toBe(200);
      expect((await call("memory.set", { text: "只改正文" })).statusCode).toBe(200);
      expect(ledger.calls).toHaveLength(2);
    });

    it("preserves an explicit null effort on worker.start", async () => {
      const args = { ...VALID_ARGS["worker.start"], effort: null };
      expect((await call("worker.start", args)).statusCode).toBe(200);
      expect(ledger.calls).toEqual([{ sessionId: 11, command: "worker.start", args }]);
    });

    it("accepts a field exactly at its byte limit", async () => {
      const text = "a".repeat(MAX_PERSONA_BYTES);
      expect((await call("memory.set", { text })).statusCode).toBe(200);
    });
  });

  describe("error mapping", () => {
    it.each([
      ["invalid", 400],
      ["not_found", 404],
      ["forbidden", 403],
      ["conflict", 409],
    ] as const)("maps LedgerRequestError(%s) to %i", async (code, status) => {
      ledger.failWith = new LedgerRequestError(code, `账本说：${code}`);
      const res = await call("project.attach", VALID_ARGS["project.attach"]);
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual({ ok: false, code, message: `账本说：${code}` });
    });

    it("reports agent-api health: each 500 counts, one success clears", async () => {
      ledger.failWith = new Error("database is locked");
      for (let i = 0; i < 3; i++) expect((await call("status", {})).statusCode).toBe(500);
      ledger.failWith = null;
      expect((await call("status", {})).statusCode).toBe(200);
      expect(ledger.healthReports).toEqual([
        ["agent-api", "database is locked"],
        ["agent-api", "database is locked"],
        ["agent-api", "database is locked"],
        ["agent-api", null],
      ]);
    });

    it("400/401/403/404/409 neither count as failures nor clear the count", async () => {
      await call("status", {}, null); // 401
      await call("status", { x: 1 }); // 400
      for (const code of ["invalid", "forbidden", "not_found", "conflict"] as const) {
        ledger.failWith = new LedgerRequestError(code, code);
        await call("status", {});
      }
      await app.inject({ method: "POST", url: "/v1/%", payload: {} });
      expect(ledger.healthReports).toEqual([]);
    });

    it("a throwing reportHealth does not change the answer", async () => {
      ledger.healthFailWith = new Error("health store broken");
      ledger.failWith = new Error("database is locked");
      const failed = await call("status", {});
      expect(failed.statusCode).toBe(500);
      expect(failed.json()).toEqual({ ok: false, code: "internal", message: API_ERRORS.internal.text });
      ledger.failWith = null;
      const ok = await call("status", {});
      expect(ok.statusCode).toBe(200);
      expect(ok.json().ok).toBe(true);
      expect(ledger.healthReports).toHaveLength(2);
    });

    it("500s and a throwing reportHealth go to the log option (the daemon's log)", async () => {
      const lines: string[] = [];
      const logged = createAgentApi({ ledger, tokens, log: (line) => lines.push(line) });
      ledger.healthFailWith = new Error("health store broken");
      ledger.failWith = new Error("database is locked");
      const res = await logged.inject({
        method: "POST",
        url: "/v1/status",
        headers: { authorization: `Bearer ${tokenA}` },
        payload: {},
      });
      expect(res.statusCode).toBe(500);
      expect(lines).toEqual([expect.stringMatching(/status.*database is locked/), expect.stringContaining("health store broken")]);
      await logged.close();
    });

    it("maps any other ledger error to 500 internal: the answer is the table's sentence, never the exception text", async () => {
      ledger.failWith = new Error("SQLITE_BUSY: database is locked at /secret/path");
      const res = await call("status", {});
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ ok: false, code: "internal", message: API_ERRORS.internal.text });
      expect(res.body).not.toMatch(/SQLITE|locked|secret/);
      // 原文只进 reportHealth（和日志）
      expect(ledger.healthReports).toEqual([["agent-api", "SQLITE_BUSY: database is locked at /secret/path"]]);
    });

    it("git_failed（账本说 git 没跑成）：409，原因原样给项目经理，不记接口故障", async () => {
      ledger.failWith = new LedgerRequestError("git_failed", "git 没跑成：fatal: not a git repository");
      const res = await call("worker.start", VALID_ARGS["worker.start"]);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ ok: false, code: "git_failed", message: "git 没跑成：fatal: not a git repository" });
      expect(ledger.healthReports).toEqual([]);
    });
  });

  describe("hub worker start：调 hubCall 之前先异步探主文件夹的 git", () => {
    const ok = { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } as const;
    const withProbe = async (probe: (folder: string) => Promise<WorkspaceProbe>) => {
      await app.close();
      app = createAgentApi({ ledger, tokens, probeWorkspace: probe });
      await app.ready();
    };

    it("探的是账本给的主文件夹，结果作为 context 交给 hubCall", async () => {
      ledger.startFolder = "/code/foo";
      const probed: string[] = [];
      await withProbe(async (folder) => {
        probed.push(folder);
        return ok;
      });
      expect((await call("worker.start", { title: "修 X", task: "任务" })).statusCode).toBe(200);
      expect(probed).toEqual(["/code/foo"]);
      expect(ledger.contexts).toEqual([{ workspace: ok }]);
    });

    it("探失败也交给账本（由账本拒绝、记 hub_calls）", async () => {
      ledger.startFolder = "/code/foo";
      await withProbe(async () => ({ kind: "failed", error: "找不到 git 程序" }));
      await call("worker.start", { title: "修 X", task: "任务" });
      expect(ledger.contexts).toEqual([{ workspace: { kind: "failed", error: "找不到 git 程序" } }]);
    });

    it("带 noWorktree、没有项目（账本给 null）、别的命令：不探", async () => {
      ledger.startFolder = "/code/foo";
      let probes = 0;
      await withProbe(async () => {
        probes += 1;
        return ok;
      });
      await call("worker.start", { title: "修 X", task: "任务", noWorktree: true });
      await call("worker.list", {});
      ledger.startFolder = null;
      await call("worker.start", { title: "修 X", task: "任务" });
      expect(probes).toBe(0);
      expect(ledger.contexts).toEqual([{}, {}, {}]);
    });

    it("带 --vendor：调账本前先让守护进程问一次这家（账本从同一个 ModelCatalogs 读状态）；不带不问", async () => {
      const asked: string[] = [];
      await app.close();
      app = createAgentApi({
        ledger,
        tokens,
        refreshVendor: async (vendor) => {
          asked.push(vendor);
          return "signed_out";
        },
      });
      await app.ready();
      await call("worker.start", { title: "修 X", task: "任务", noWorktree: true, vendor: "codex" });
      await call("worker.start", { title: "修 X", task: "任务", noWorktree: true });
      expect(asked).toEqual(["codex"]);
      expect(ledger.contexts).toEqual([{}, {}]);
    });

    it("带 --vendor、这家重问一直不回：预算内就交给账本（状态还是上次的“没登录”），不是请求超时；很快回 available 的照常派", async () => {
      const codexQuery = [() => Promise.resolve({ models: [], account: { account: null, requiresOpenaiAuth: true } }), () => new Promise<never>(() => {})];
      const hangingCatalogs = createModelCatalogs({
        sources: {
          codex: {
            parse: () => null,
            query: () => codexQuery.shift()?.() ?? Promise.resolve({ models: [], account: { account: { type: "chatgpt" } } }),
            availabilityOf: (raw) => ((raw as { account: { account: unknown } }).account.account === null ? "signed_out" : "available"),
          },
        },
        ensureUsableBudgetMs: 50,
        log: () => {},
      });
      await hangingCatalogs.list();
      await app.close();
      app = createAgentApi({ ledger, tokens, refreshVendor: (vendor) => hangingCatalogs.ensureUsable(vendor), requestTimeoutMs: 2_000, timeoutCheckMs: 50 });
      await app.ready();
      const started = Date.now();
      const res = await call("worker.start", { title: "修 X", task: "任务", noWorktree: true, vendor: "codex" });
      expect(res.statusCode).toBe(200);
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(ledger.contexts).toEqual([{}]);
      expect(hangingCatalogs.availability("codex")).toBe("signed_out");
      hangingCatalogs.close();

      const fast = createModelCatalogs({
        sources: {
          codex: {
            parse: () => null,
            query: async () => ({ models: [], account: { account: { type: "chatgpt" } } }),
            availabilityOf: () => "available",
          },
        },
        log: () => {},
      });
      await fast.list();
      await app.close();
      app = createAgentApi({ ledger, tokens, refreshVendor: (vendor) => fast.ensureUsable(vendor) });
      await app.ready();
      await call("worker.start", { title: "修 Y", task: "任务", noWorktree: true, vendor: "codex" });
      expect(ledger.contexts[1]).toEqual({});
      expect(fast.availability("codex")).toBe("available");
    });

    it("探的时候令牌作废了：401，不调账本", async () => {
      ledger.startFolder = "/code/foo";
      await withProbe(async () => {
        tokens.revoke(11);
        return ok;
      });
      const res = await call("worker.start", { title: "修 X", task: "任务" });
      expect(res.statusCode).toBe(401);
      expect(ledger.calls).toHaveLength(0);
    });
  });

  describe("hub worker show：调 hubCall 之前先异步查分支上的 PR", () => {
    const pr = { number: 97, state: "OPEN", url: "https://github.com/o/r/pull/97" };
    const withPr = async (probePr: (cwd: string, branch: string) => Promise<typeof pr | null>) => {
      await app.close();
      app = createAgentApi({ ledger, tokens, probePr });
      await app.ready();
    };

    it("查的是账本给的 worktree 和分支，结果作为 context.pr 交给 hubCall", async () => {
      ledger.prTarget = { cwd: "/wt/1/5", branch: "hub/5-x" };
      const probed: string[][] = [];
      await withPr(async (cwd, branch) => {
        probed.push([cwd, branch]);
        return pr;
      });
      expect((await call("worker.show", { workerId: 5 })).statusCode).toBe(200);
      expect(probed).toEqual([["/wt/1/5", "hub/5-x"]]);
      expect(ledger.contexts).toEqual([{ pr, transcript: null }]);
    });

    it("查不到、账本说不用查（别人的 Worker、没在 worktree 里）、别的命令：context 是空的，不查", async () => {
      let probes = 0;
      await withPr(async () => {
        probes += 1;
        return null;
      });
      ledger.prTarget = { cwd: "/wt/1/5", branch: "hub/5-x" };
      await call("worker.show", { workerId: 5 });
      ledger.prTarget = null;
      await call("worker.show", { workerId: 6 });
      await call("worker.log", { workerId: 5 });
      expect(probes).toBe(1);
      expect(ledger.contexts).toEqual([{ transcript: null }, { transcript: null }, {}]);
    });

    it("hub graph finish：按 graphPrTargets 并行查各分支 PR 并作为 context.graphPrs 传给账本；unavailable 与报错静默忽略不硬拦", async () => {
      ledger.graphTargets = [
        { cwd: "/repo", branch: "hub/1-open" },
        { cwd: "/repo", branch: "hub/2-none" },
        { cwd: "/repo", branch: "hub/3-unavail" },
      ];
      await app.close();
      app = createAgentApi({
        ledger,
        tokens,
        probePr: async (_cwd, branch) => {
          if (branch === "hub/1-open") return pr;
          if (branch === "hub/2-none") return null;
          return { unavailable: "没装 gh" };
        },
      });
      await app.ready();

      const res = await call("graph.finish", { graphId: 2, summary: "验收完成" });
      expect(res.statusCode).toBe(200);
      expect(ledger.contexts).toEqual([{ graphPrs: { "hub/1-open": pr } }]);
    });

    it("hub graph finish：手工补记的 PR 网址用 probePrByUrl 按网址查，结果以网址为键；分支仍走 probePr", async () => {
      const url = "https://github.com/o/r/pull/301";
      ledger.graphTargets = [
        { cwd: "/repo", branch: "hub/1-open" },
        { cwd: "/repo", prUrl: url },
      ];
      const byUrl: string[] = [];
      const byBranch: string[] = [];
      await app.close();
      app = createAgentApi({
        ledger,
        tokens,
        probePr: async (_cwd, branch) => {
          byBranch.push(branch);
          return null;
        },
        probePrByUrl: async (_cwd, u) => {
          byUrl.push(u);
          return { number: 301, state: "OPEN", url: u };
        },
      });
      await app.ready();

      const res = await call("graph.finish", { graphId: 2, summary: "验收完成" });
      expect(res.statusCode).toBe(200);
      expect(byBranch).toEqual(["hub/1-open"]);
      expect(byUrl).toEqual([url]);
      expect(ledger.contexts).toEqual([{ graphPrs: { [url]: { number: 301, state: "OPEN", url } } }]);
    });
  });

  describe("hub worker show：调 hubCall 之前找厂商那边的原始记录", () => {
    it("账本给的索引交给 findTranscript，结果作为 context.transcript；找不到是 null", async () => {
      const asked: unknown[] = [];
      await app.close();
      app = createAgentApi({
        ledger,
        tokens,
        findTranscript: (ref) => {
          asked.push(ref);
          return ref.vendorSessionId === "v-1" ? "/vendor/v-1.jsonl" : null;
        },
      });
      await app.ready();
      ledger.transcriptTarget = { vendor: "claude", vendorSessionId: "v-1", cwd: "/wt/1/5" };
      await call("worker.show", { workerId: 5 });
      ledger.transcriptTarget = { vendor: "claude", vendorSessionId: "v-2", cwd: "/wt/1/5" };
      await call("worker.show", { workerId: 5 });
      ledger.transcriptTarget = null;
      await call("worker.show", { workerId: 6 });
      expect(asked).toEqual([
        { vendor: "claude", vendorSessionId: "v-1", cwd: "/wt/1/5" },
        { vendor: "claude", vendorSessionId: "v-2", cwd: "/wt/1/5" },
      ]);
      expect(ledger.contexts).toEqual([{ transcript: "/vendor/v-1.jsonl" }, { transcript: null }, { transcript: null }]);
    });

    it("worker.start 带 caps: custom 时预取 capabilityInventory 传给账本（无需 noOuterSandbox 或 node）", async () => {
      const snapshot = { scannedAt: 1, truncated: false, groups: [], items: [] };
      const getInventory = vi.fn(async () => snapshot);
      ledger.startFolder = "/proj";
      await app.close();
      app = createAgentApi({
        ledger,
        tokens,
        capabilityInventory: { get: getInventory },
      });
      await app.ready();
      const res = await call("worker.start", {
        title: "自定义能力",
        task: "查一下",
        noWorktree: true,
        caps: "custom",
        allow: ["mcp:plugin:sales:salesforce"],
      });
      expect(res.statusCode).toBe(200);
      expect(getInventory).toHaveBeenCalledWith({ projectDir: "/proj" });
      expect(ledger.contexts.at(-1)?.capabilityInventory).toBe(snapshot);
    });
  });

  describe("hub ask / router report 的 --file：调 hubCall 之前先在事务外存副本", () => {
    it("带 --file 时先 shareHubFiles，结果作为 context.sharedFiles 交给 hubCall；不带的不存", async () => {
      const files = [{ label: "方案", path: "/work/foo/plan.md" }, { label: null, path: "/work/foo/shot.png" }];
      expect((await call("ask", { text: "看看", files })).statusCode).toBe(200);
      expect((await call("router.report", { summary: "做完了", files: [files[0]] })).statusCode).toBe(200);
      expect((await call("ask", { text: "不带文件" })).statusCode).toBe(200);
      expect(ledger.sharedFileCalls.map((c) => c.paths)).toEqual([["/work/foo/plan.md", "/work/foo/shot.png"], ["/work/foo/plan.md"]]);
      expect(ledger.contexts[0]?.sharedFiles?.map((f) => f.href)).toEqual(["/work/foo/plan.md", "/work/foo/shot.png"]);
      expect(ledger.contexts[1]?.sharedFiles?.map((f) => f.href)).toEqual(["/work/foo/plan.md"]);
      expect(ledger.contexts[2]).toEqual({});
    });

    it("Worker 调 ask 被拒：不先存副本", async () => {
      ledger.defaultRole = "worker";
      expect((await call("ask", { text: "看看", files: [{ label: null, path: "/work/foo/plan.md" }] })).statusCode).toBe(403);
      expect(ledger.sharedFileCalls).toEqual([]);
    });

    it("认过人之后、存副本之前令牌作废了（会话结束）：401，不存副本、不调账本", async () => {
      await app.close();
      app = createAgentApi({ ledger, tokens });
      // 排在认人的钩子和请求体校验后面、路由处理前面：模拟收请求体期间会话结束
      app.addHook("preHandler", async () => {
        tokens.revoke(11);
      });
      await app.ready();
      const res = await call("ask", { text: "看看", files: [{ label: null, path: "/work/foo/plan.md" }] });
      expect(res.statusCode).toBe(401);
      expect(res.json().code).toBe("unauthorized");
      expect(ledger.sharedFileCalls).toEqual([]);
      expect(ledger.calls).toHaveLength(0);
    });

    it("close() 时附件还在准备：取消准备，等处理函数退出才返回；这个请求回 503，之后不再调账本、不记健康状态", async () => {
      let entered!: () => void;
      const started = new Promise<void>((resolve) => (entered = resolve));
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let signal: AbortSignal | undefined;
      // 卡住不理 signal 的准备（模拟卡在 open 上的读取）
      Object.assign(ledger, {
        shareHubFiles: async (_sessionId: number, _args: unknown, s?: AbortSignal) => {
          signal = s;
          entered();
          await held;
          return [];
        },
      });
      const res = call("ask", { text: "看看", files: [{ label: null, path: "/work/foo/plan.md" }] });
      await started;
      const closed = await Promise.race([
        app.close().then(() => "closed" as const),
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 2_000).unref()),
      ]);
      const roleChecks = vi.spyOn(ledger, "sessionRole");
      release();
      const reply = await res;
      await new Promise((resolve) => setImmediate(resolve));
      expect(closed).toBe("closed");
      expect(signal?.aborted).toBe(true);
      expect(reply.statusCode).toBe(503);
      expect(reply.json()).toMatchObject({ ok: false, code: "shutting_down" });
      expect(ledger.calls).toEqual([]);
      expect(ledger.healthReports).toEqual([]);
      expect(roleChecks).not.toHaveBeenCalled();
    });

    it("close() 等在途的总助调度做完才返回；关闭后它才出错的回 503，不记健康状态", async () => {
      const { createRouterSandboxGuard } = await import("../router/sandbox.ts");
      const sandboxGuard = createRouterSandboxGuard();
      let entered!: () => void;
      const started = new Promise<void>((resolve) => (entered = resolve));
      let fail!: (error: Error) => void;
      const failing = new Promise<never>((_resolve, reject) => (fail = reject));
      await app.close();
      app = createAgentApi({
        ledger,
        tokens,
        sandboxGuard,
        onRouterDispatch: () => {
          entered();
          return failing;
        },
      });
      await app.ready();
      const token = tokens.issue(103);
      ledger.sessionRoles.set(103, "assistant");
      sandboxGuard.bind(103, 55);
      const res = app.inject({
        method: "POST",
        url: "/v1/router.dispatch",
        headers: { authorization: `Bearer ${token}` },
        payload: { op: "pm", device: "self", pmId: 1, verbatim: true },
      });
      await started;
      let closed = false;
      const closing = app.close().then(() => (closed = true));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(closed).toBe(false);
      fail(new Error("database is not open"));
      await closing;
      const reply = await res;
      expect(reply.statusCode).toBe(503);
      expect(reply.json()).toMatchObject({ ok: false, code: "shutting_down" });
      expect(ledger.healthReports).toEqual([]);
    });
  });

  describe("close() 与在途的异步准备（探 git、查 PR、刷新厂商）", () => {
    const cases: { name: string; command: HubCommand; args: object; arrange: (hold: () => Promise<void>) => Partial<Parameters<typeof createAgentApi>[0]> }[] = [
      {
        name: "worker.show：PR 查完后不再查原始记录",
        command: "worker.show",
        args: { workerId: 5 },
        arrange: (hold) => ({ probePr: async () => {
            await hold();
            return null;
          } }),
      },
      {
        name: "worker.start：刷新厂商完成后不再查项目文件夹",
        command: "worker.start",
        args: { title: "修 X", task: "修好", vendor: "claude" },
        arrange: (hold) => ({ refreshVendor: hold }),
      },
      {
        name: "graph.create：探完工作区后不再查自动派发的厂商",
        command: "graph.create",
        args: { title: "图", specJson: '{"nodes":[{"key":"n1","title":"第一步"}]}' },
        arrange: (hold) => ({ probeWorkspace: async () => {
            await hold();
            return {} as WorkspaceProbe;
          },
          refreshVendor: async () => {} }),
      },
    ];

    it.each(cases)("$name；close() 等到准备落定才返回", async ({ command, args, arrange }) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let entered!: () => void;
      const started = new Promise<void>((resolve) => (entered = resolve));
      ledger.prTarget = { cwd: "/wt/1/5", branch: "hub/5" };
      ledger.startFolder = "/proj";
      const touched = vi.fn();
      ledger.workerTranscriptTarget = (...a) => (touched(...a), null);
      const startFolder = ledger.workerStartFolder.bind(ledger);
      let afterRelease = false;
      ledger.workerStartFolder = (sessionId) => {
        if (afterRelease) touched("workerStartFolder");
        return startFolder(sessionId);
      };
      Object.assign(ledger, { graphAutoDispatchVendors: (...a: unknown[]) => (touched(...a), []) });
      await app.close();
      app = createAgentApi({
        ledger,
        tokens,
        ...arrange(async () => {
          entered();
          await held;
          afterRelease = true;
        }),
      });
      await app.ready();
      const res = call(command, args);
      await started;
      let closed = false;
      const closing = app.close().then(() => (closed = true));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(closed).toBe(false);
      release();
      await closing;
      const reply = await res;
      expect(reply.statusCode).toBe(503);
      expect(touched).not.toHaveBeenCalled();
      expect(ledger.calls).toEqual([]);
    });
  });

  describe("hub models：调 hubCall 之前先异步取模型目录", () => {
    it("把 refresh 和可选的 vendor 传给 models.list，拿到的目录作为 context.modelCatalogs 交给 hubCall", async () => {
      const listCalls: unknown[] = [];
      const fakeCatalogs = createModelCatalogs({ sources: {}, log: () => {} });
      const snapshot = await fakeCatalogs.list();
      await app.close();
      app = createAgentApi({
        ledger,
        tokens,
        models: {
          list: async (opts) => {
            listCalls.push(opts);
            return opts?.vendor ? snapshot.filter((c) => c.vendor === opts.vendor) : snapshot;
          },
        },
      });
      await app.ready();
      expect((await call("models", {})).statusCode).toBe(200);
      expect((await call("models", { vendor: "claude", refresh: true })).statusCode).toBe(200);
      expect(listCalls).toEqual([{ refresh: false }, { refresh: true, vendor: "claude" }]);
      expect(ledger.contexts[0]?.modelCatalogs).toHaveLength(AGENT_VENDORS.length);
      expect(ledger.contexts[1]?.modelCatalogs?.map((c) => c.vendor)).toEqual(["claude"]);
    });

    it("Worker 调用 models（带 refresh: true）被 403 forbidden 拒绝，且不触发 models.list 探测", async () => {
      const listCalls: unknown[] = [];
      await app.close();
      app = createAgentApi({
        ledger,
        tokens,
        models: {
          list: async (opts) => {
            listCalls.push(opts);
            return [];
          },
        },
      });
      await app.ready();
      ledger.sessionRoles.set(22, "worker");
      const res = await call("models", { refresh: true }, tokenB);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ ok: false, code: "forbidden", message: expect.any(String) });
      expect(listCalls).toHaveLength(0);
    });
  });

  it.each(HUB_COMMANDS.filter((command) => command === "search" || command.startsWith("trigger.") || command.startsWith("router.") || command.startsWith("graph.")))(
    "Worker 调用 %s 返回 403 forbidden",
    async (command) => {
      ledger.sessionRoles.set(22, "worker");
      const res = await call(command, VALID_ARGS[command], tokenB);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ ok: false, code: "forbidden", message: expect.any(String) });
    },
  );

  describe("request body", () => {
    const expectInvalid = async (res: Awaited<ReturnType<typeof call>>) => {
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ ok: false, code: "invalid", message: expect.any(String) });
      expect(ledger.calls).toHaveLength(0);
    };

    it("unknown command → invalid（含 11-03 拿掉的 pm.list、project.assign）", async () => {
      await expectInvalid(await call("project.archive", {}));
      await expectInvalid(await call("worker.create", {}));
      await expectInvalid(await call("pm.list", {}));
      await expectInvalid(await call("project.assign", { project: "foo", to: "阿周", handoff: "交接" }));
      await expectInvalid(await call("worker.search", { keywords: ["x"] }));
    });

    it("search accepts --at payload and rejects mixed keyword/--at payloads", async () => {
      const okAt = await call("search", { at: 42, around: 2 });
      expect(okAt.statusCode).toBe(200);
      expect(ledger.calls.at(-1)).toMatchObject({ command: "search", args: { at: 42, around: 2 } });
      ledger.calls.length = 0;
      await expectInvalid(await call("search", { keywords: ["x"], at: 42 }));
      await expectInvalid(await call("search", { keywords: ["x"], around: 2 }));
      await expectInvalid(await call("search", { at: 42, scope: "chat" }));
      await expectInvalid(await call("search", {}));
    });

    it("wrong method → invalid", async () => {
      await expectInvalid(await app.inject({ method: "GET", url: hubPath("status"), headers: { authorization: `Bearer ${tokenA}` } }));
    });

    it("参数错的话是中文，写出字段名，不带英文原文", async () => {
      const message = async (command: string, body: unknown) => {
        const res = await call(command, body);
        expect(res.statusCode).toBe(400);
        const answer = res.json() as { code: string; message: string };
        expect(answer.code).toBe("invalid");
        expect(answer.message).not.toMatch(/[A-Za-z]{4,} [A-Za-z]{2,}/); // 没有英文句子（字段名、值除外）
        return answer.message;
      };
      expect(await message("worker.start", { task: "x" })).toBe("参数不对：缺 title 或 node");
      expect(await message("project.create", { name: "foo", folder: "/x", extra: 1 })).toBe("参数不对：多了 extra");
      expect(await message("project.create", { name: 123, folder: "/x" })).toBe("参数不对：name 必须是文字");
      expect(await message("worker.send", { workerId: "3", text: "x" })).toBe("参数不对：workerId 必须是整数");
      expect(await message("project.create", { name: "", folder: "/x" })).toBe("参数不对：name 不能是空的");
      expect(await message("worker.send", { workerId: 0, text: "x" })).toBe("参数不对：workerId 不能小于 1");
      expect(await message("memory.set", { text: "x", mode: "boss" })).toBe("参数不对：多了 mode");
      expect(await message("memory.set", {})).toBe("参数不对：缺 text");
      expect(await message("status", [])).toBe("参数不对：请求体必须是对象（JSON）");
      expect(await message("project.create", { name: "n".repeat(MAX_NAME_CHARS + 1), folder: "/x" })).toBe(
        `项目名有 ${MAX_NAME_CHARS + 1} 字，上限 ${MAX_NAME_CHARS} 字`,
      );
    });

    it("JSON 坏了、内容类型不对、网址解不开：也是中文，不带英文原文", async () => {
      const bad = async (res: Awaited<ReturnType<typeof call>>) => {
        expect(res.statusCode).toBe(400);
        const message = (res.json() as { message: string }).message;
        expect(message).toMatch(/^参数不对：/);
        expect(message.replace(/JSON|application\/json/g, "")).not.toMatch(/[A-Za-z]{4,}/);
      };
      await bad(await call("status", "{not json", tokenA, { "content-type": "application/json" }));
      await bad(await call("status", "hello", tokenA, { "content-type": "text/plain" }));
      await bad(await app.inject({ method: "POST", url: "/v1/%", payload: {} }));
    });

    it("missing required parameters → invalid", async () => {
      await expectInvalid(await call("project.create", { name: "foo" }));
      await expectInvalid(await call("project.attach", {}));
      await expectInvalid(await call("project.detach", {}));
      await expectInvalid(await call("memory.set", {}));
      await expectInvalid(await call("memory.set", { reason: "只有理由" }));
    });

    it("extra parameters → invalid (not silently dropped)", async () => {
      await expectInvalid(await call("project.create", { name: "foo", folder: "/x", extra: 1 }));
      await expectInvalid(await call("project.attach", { project: "foo", folder: "/x" }));
      await expectInvalid(await call("status", { verbose: true }));
    });

    it("wrong types are not coerced → invalid", async () => {
      await expectInvalid(await call("project.create", { name: 123, folder: "/x" }));
      await expectInvalid(await call("memory.set", { mode: "boss" }));
      await expectInvalid(await call("status", []));
      await expectInvalid(await call("status", "null", tokenA, { "content-type": "application/json" }));
    });

    it("empty required strings → invalid", async () => {
      await expectInvalid(await call("project.create", { name: "", folder: "/x" }));
      await expectInvalid(await call("project.create", { folder: "" }));
    });

    it("fields over their limits → invalid", async () => {
      await expectInvalid(await call("project.create", { name: "n".repeat(MAX_NAME_CHARS + 1), folder: "/x" }));
      await expectInvalid(
        await call("project.create", { name: "foo", folder: "/x", description: "d".repeat(MAX_DESCRIPTION_CHARS + 1) }),
      );
      await expectInvalid(await call("project.attach", { folder: `/${"p".repeat(MAX_PATH_BYTES)}` }));
      await expectInvalid(await call("memory.set", { reason: "r".repeat(MAX_REASON_CHARS + 1) }));
    });

    it("byte limits count UTF-8 bytes, not characters", async () => {
      // 字符数没超、字节数超了
      const text = "性".repeat(Math.floor(MAX_PERSONA_BYTES / 3) + 1);
      expect(text.length).toBeLessThan(MAX_PERSONA_BYTES);
      await expectInvalid(await call("memory.set", { text }));
      const folder = `/${"路".repeat(Math.floor(MAX_PATH_BYTES / 3) + 1)}`;
      await expectInvalid(await call("project.create", { folder }));
    });

    it("a whole body over HUB_MAX_BODY_BYTES → 400 invalid, not 413", async () => {
      // 字段本身都合法，只在后面补空白把整个请求体撑过上限：挡住它的只能是 bodyLimit，不是字段的长度上限。
      const payload = `${JSON.stringify({ text: "x" })}${" ".repeat(HUB_MAX_BODY_BYTES)}`;
      const res = await call("memory.set", payload, tokenA, { "content-type": "application/json" });
      await expectInvalid(res);
      expect(res.json().message).toContain(`请求体上限 ${HUB_MAX_BODY_BYTES / 1024} KB`);
      // 同样的请求体不补空白就能过
      expect((await call("memory.set", { text: "x" })).statusCode).toBe(200);
    });

    it("path fields must be absolute and free of NUL", async () => {
      for (const folder of ["../../etc", "etc/passwd", "./x", "~/x", "/x\u0000y", "\u0000"]) {
        await expectInvalid(await call("project.create", { folder }));
        await expectInvalid(await call("project.attach", { folder }));
        await expectInvalid(await call("project.detach", { folder }));
      }
    });

    it("project names must be free of NUL and control characters", async () => {
      for (const bad of ["a\u0000b", "a\nb", "a\rb", "a\tb", "\u001b[31m红", "a\u007fb", "a\u0085b", "../../etc\u0000"]) {
        await expectInvalid(await call("project.create", { name: bad, folder: "/x" }));
      }
    });

    it("hub worker：缺参数、类型不对、编号不是正整数、标题带控制字符、正文超字节 → invalid", async () => {
      await expectInvalid(await call("worker.start", { title: "修 X" }));
      await expectInvalid(await call("worker.start", { task: "任务" }));
      await expectInvalid(await call("worker.start", { title: "修 X", task: "" }));
      await expectInvalid(await call("worker.start", { title: "a\nb", task: "任务" }));
      await expectInvalid(await call("worker.start", { title: "修 X", task: "任务", readonly: "yes" }));
      await expectInvalid(await call("worker.start", { title: "修 X", task: "任务", model: "" }));
      await expectInvalid(await call("worker.start", { title: "修 X", task: "任".repeat(Math.floor(MAX_TASK_BYTES / 3) + 1) }));
      await expectInvalid(await call("worker.start", { title: "修 X", task: "任务", worktree: false }));
      for (const workerId of ["3", 0, -1, 1.5, null]) {
        await expectInvalid(await call("worker.send", { workerId, text: "再改" }));
        await expectInvalid(await call("worker.end", { workerId }));
      }
      await expectInvalid(await call("worker.send", { workerId: 3, text: "" }));
      await expectInvalid(await call("worker.end", {}));
      await expectInvalid(await call("worker.list", { all: true }));
    });

    it("hub ask：正文缺、空、超字节、多余字段 → invalid；可选 options 数组转发给账本", async () => {
      await expectInvalid(await call("ask", {}));
      await expectInvalid(await call("ask", { text: "" }));
      await expectInvalid(await call("ask", { text: "问".repeat(Math.floor(MAX_TASK_BYTES / 3) + 1) }));
      await expectInvalid(await call("ask", { text: "问", workerId: 3 }));
      await expectInvalid(await call("ask", { text: "问", options: "not-array" }));
      await expectInvalid(await call("ask", { text: "问", options: [123] }));
      expect((await call("ask", { text: "选哪个？", options: ["方案 A", "方案 B"] })).statusCode).toBe(200);
      expect(ledger.calls.at(-1)).toEqual({
        sessionId: 11,
        command: "ask",
        args: { text: "选哪个？", options: ["方案 A", "方案 B"] },
      });
    });

    it("30 hub project setup：command 可以是多行字符串或 null（清除）；缺、类型不对、超字节 → invalid", async () => {
      await expectInvalid(await call("project.setup", {}));
      await expectInvalid(await call("project.setup", { command: 3 }));
      await expectInvalid(await call("project.setup", { command: "x", clear: true }));
      await expectInvalid(await call("project.setup", { command: "中".repeat(Math.floor(MAX_SETUP_COMMAND_BYTES / 3) + 1) }));
      expect((await call("project.setup", { command: "a\n\tb" })).statusCode).toBe(200);
      expect((await call("project.setup", { command: null })).statusCode).toBe(200);
      expect((await call("project.setup", { command: "a".repeat(MAX_SETUP_COMMAND_BYTES) })).statusCode).toBe(200);
      expect(ledger.calls).toHaveLength(3);
    });

    it("rejects an over-limit Worker title and accepts a multiline task", async () => {
      await expectInvalid(await call("worker.start", { title: "长".repeat(MAX_WORKER_TITLE_CHARS + 1), task: "x" }));
      const title = "长".repeat(MAX_WORKER_TITLE_CHARS);
      expect((await call("worker.start", { title, task: "第一行\n\t第二行" })).statusCode).toBe(200);
      expect(ledger.calls.at(-1)).toEqual({ sessionId: 11, command: "worker.start", args: { title, task: "第一行\n\t第二行" } });
    });

    it("multi-line free text (persona text) may still contain newlines and tabs", async () => {
      expect((await call("memory.set", { text: "第一行\n\t第二行\r\n" })).statusCode).toBe(200);
    });

    it("hub router & hub graph：缺少必填字段或超出 specJson 字节上限 → invalid", async () => {
      await expectInvalid(await call("ask", { options: ["方案 A", "方案 B"] }));
      await expectInvalid(await call("router.report", {}));
      await expectInvalid(await call("graph.create", { title: "无正文" }));
      await expectInvalid(await call("graph.create", { specJson: "图".repeat(Math.floor(MAX_GRAPH_SPEC_BYTES / 3) + 1) }));
      await expectInvalid(await call("graph.patch", { specJson: "补".repeat(Math.floor(MAX_GRAPH_SPEC_BYTES / 3) + 1) }));
      await expectInvalid(await call("graph.decide", { nodeKey: "n1" }));
      await expectInvalid(await call("worker.end", { workerId: 3, incomplete: true }));
      expect(
        (await call("ask", { text: "确认方案？", node: "gate-1", graphId: 1, options: ["A", "B"], recommended: "A" }))
          .statusCode,
      ).toBe(200);
      expect((await call("worker.start", { title: "绑定节点", task: "x", node: "impl-a", graphId: 2 })).statusCode).toBe(200);
      expect((await call("worker.end", { workerId: 3 })).statusCode).toBe(200);
    });

    it("a malformed URL without a token → 400 invalid in HubResponse shape", async () => {
      for (const url of ["/v1/%", "/v1/%zz", "/%"]) {
        const res = await app.inject({ method: "POST", url, payload: {} });
        expect(res.statusCode, url).toBe(400);
        expect(res.json(), url).toEqual({ ok: false, code: "invalid", message: expect.any(String) });
      }
      expect(ledger.calls).toHaveLength(0);
    });

    it("malformed JSON and non-JSON content types → invalid", async () => {
      await expectInvalid(await call("status", "{not json", tokenA, { "content-type": "application/json" }));
      await expectInvalid(await call("status", "hello", tokenA, { "content-type": "text/plain" }));
      await expectInvalid(await call("status", '{"__proto__":{"x":1}}', tokenA, { "content-type": "application/json" }));
    });
  });
});

describe.skipIf(process.platform === "win32")("startAgentApi on a unix socket", () => {
  let dir: string;
  let running: RunningAgentApi | null;
  let ledger: FakeHubLedger;
  let tokens: SessionTokens;

  beforeEach(() => {
    dir = shortTempDir();
    running = null;
    ledger = new FakeHubLedger();
    tokens = createSessionTokens();
  });

  afterEach(async () => {
    await running?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const paths = () => ({ runDir: join(dir, "run"), hubSock: join(dir, "run", "hub.sock") });

  const post = (socketPath: string, command: HubCommand, body: unknown, token: string) =>
    new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = request(
        {
          socketPath,
          method: "POST",
          path: hubPath(command),
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
        },
        (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (data += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }));
        },
      );
      req.on("error", reject);
      req.end(payload);
    });

  it("creates run/ as 0700 and hub.sock as 0600, and returns the real path", async () => {
    running = await startAgentApi({ ledger, tokens, ...paths() });
    expect(statSync(paths().runDir).mode & 0o777).toBe(0o700);
    expect(lstatSync(running.socketPath).isSocket()).toBe(true);
    expect(statSync(running.socketPath).mode & 0o777).toBe(0o600);
    expect(running.socketPath).toBe(realpathSync(paths().hubSock));
    // macOS 上 /tmp 是 /private/tmp 的链接：返回的必须是解析过的
    if (process.platform === "darwin") expect(running.socketPath.startsWith("/private/")).toBe(true);
    const res = await post(running.socketPath, "status", {}, tokens.issue(5));
    expect(res).toEqual({ status: 200, body: { ok: true, text: expect.any(String), data: expect.anything() } });
    expect(ledger.calls).toEqual([{ sessionId: 5, command: "status", args: {} }]);
  });

  it("tightens an existing run/ that is too open", async () => {
    mkdirSync(paths().runDir, { mode: 0o755 });
    chmodSync(paths().runDir, 0o755);
    running = await startAgentApi({ ledger, tokens, ...paths() });
    expect(statSync(paths().runDir).mode & 0o777).toBe(0o700);
  });

  it("replaces a stale hub.sock left behind by a dead process", async () => {
    mkdirSync(paths().runDir, { mode: 0o700 });
    // 另一个进程 listen 之后不 close 直接退出：socket 文件留在盘上，没人监听
    const child = spawnSync(
      process.execPath,
      ["-e", `require("node:net").createServer().listen(${JSON.stringify(paths().hubSock)}, () => process.exit(0))`],
      { encoding: "utf8" },
    );
    expect(child.status).toBe(0);
    expect(lstatSync(paths().hubSock).isSocket()).toBe(true);

    running = await startAgentApi({ ledger, tokens, ...paths() });
    const res = await post(running.socketPath, "status", {}, tokens.issue(1));
    expect(res.status).toBe(200);
  });

  it("refuses to delete something at the socket path that is not a socket", async () => {
    mkdirSync(paths().runDir, { mode: 0o700 });
    writeFileSync(paths().hubSock, "not a socket");
    await expect(startAgentApi({ ledger, tokens, ...paths() })).rejects.toThrow(/不是 socket|not a socket/);
    expect(existsSync(paths().hubSock)).toBe(true);
  });

  it("rejects a socket path over the macOS limit before listening, with a clear message", async () => {
    const deep = join(dir, "d".repeat(MAX_UNIX_SOCKET_PATH_BYTES));
    await expect(startAgentApi({ ledger, tokens, runDir: deep, hubSock: join(deep, "hub.sock") })).rejects.toThrow(
      /AGENT_HUB_HOME/,
    );
  });

  it("refuses to start when a live process is already listening on hub.sock, and leaves it alone", async () => {
    const first = await startAgentApi({ ledger, tokens, ...paths() });
    running = first;
    await expect(startAgentApi({ ledger, tokens, ...paths() })).rejects.toThrow(/已有守护进程在跑/);
    // 第一个实例的 socket 还在、还能用
    expect(lstatSync(first.socketPath).isSocket()).toBe(true);
    expect((await post(first.socketPath, "status", {}, tokens.issue(3))).status).toBe(200);
  });

  it("refuses to start when another kind of server is listening on hub.sock", async () => {
    mkdirSync(paths().runDir, { mode: 0o700 });
    const other = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => other.listen(paths().hubSock, resolve));
    try {
      await expect(startAgentApi({ ledger, tokens, ...paths() })).rejects.toThrow(/已有守护进程在跑/);
      expect(lstatSync(paths().hubSock).isSocket()).toBe(true);
    } finally {
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  });

  it("a token revoked while the request body is still arriving → 401, ledger never called", async () => {
    const app = createAgentApi({ ledger, tokens });
    const token = tokens.issue(7);
    let authed!: () => void;
    const passedAuth = new Promise<void>((resolve) => (authed = resolve));
    // 排在认人的钩子后面：走到这里说明令牌已经认过了
    app.addHook("onRequest", async () => authed());
    mkdirSync(paths().runDir, { mode: 0o700 });
    await app.listen({ path: paths().hubSock });
    running = { app, socketPath: paths().hubSock, close: () => app.close() };

    const payload = JSON.stringify({ folder: "/x" });
    const res = new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const req = request(
        {
          socketPath: paths().hubSock,
          method: "POST",
          path: hubPath("project.attach"),
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
        },
        (r) => {
          let data = "";
          r.setEncoding("utf8");
          r.on("data", (chunk: string) => (data += chunk));
          r.on("end", () => resolve({ status: r.statusCode ?? 0, body: JSON.parse(data) }));
        },
      );
      req.on("error", reject);
      req.flushHeaders();
      req.write(payload.slice(0, 5));
      void passedAuth.then(() => {
        tokens.revoke(7);
        req.end(payload.slice(5));
      });
    });
    expect(await res).toEqual({ status: 401, body: { ok: false, code: "unauthorized", message: expect.any(String) } });
    expect(ledger.calls).toHaveLength(0);
  });

  it("defaults the request timeout and its check interval to limits.ts", () => {
    const app = createAgentApi({ ledger, tokens });
    expect(app.server.requestTimeout).toBe(HUB_REQUEST_TIMEOUT_MS);
    expect(app.server.headersTimeout).toBe(HUB_REQUEST_TIMEOUT_MS);
    expect((app.server as unknown as { connectionsCheckingInterval: number }).connectionsCheckingInterval).toBe(HUB_TIMEOUT_CHECK_MS);
    void app.close();
  });

  it("half-sent request: the server really drops the connection at requestTimeoutMs (headersTimeout must not exceed requestTimeout)", async () => {
    // Node 的 ConnectionsList::Expired：headersTimeout > requestTimeout 时两个对调，请求头收完后的上限就成了 headersTimeout（默认 60 秒）。
    // Fastify 只设 requestTimeout，所以 headersTimeout 要自己压到一样；检查间隔默认 30 秒，也要调小。
    // 这里用 2 秒和 100 毫秒，几秒内跑完；默认值（15 秒、1 秒）上一条测。
    running = await startAgentApi({ ledger, tokens, ...paths(), requestTimeoutMs: 2_000, timeoutCheckMs: 100 });
    const token = tokens.issue(9);
    const socket = createConnection(running.socketPath);
    socket.on("error", () => {});
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    const t0 = Date.now();
    // 请求头发完、请求体只发一半
    socket.write(`POST ${hubPath("status")} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${token}\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{`);
    // 不读的话收不到 end，也就等不到 close
    socket.resume();
    const closed = new Promise<"closed">((resolve) => socket.once("close", () => resolve("closed")));
    const guard = new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 8_000).unref());
    const result = await Promise.race([closed, guard]);
    socket.destroy();
    expect(result).toBe("closed");
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(1_900);
    expect(elapsed).toBeLessThan(4_000);
    expect(ledger.calls).toHaveLength(0);
  });

  it("close() returns promptly while a half-sent request is hanging", async () => {
    running = await startAgentApi({ ledger, tokens, ...paths() });
    const token = tokens.issue(8);
    const sockets: Socket[] = [];
    // 一个请求头写完、请求体只写了一半；一个连请求头都没写完
    for (const raw of [
      `POST ${hubPath("status")} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${token}\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{`,
      `POST ${hubPath("status")} HTTP/1.1\r\nhost: x\r\n`,
    ]) {
      const socket = createConnection(running.socketPath);
      socket.on("error", () => {});
      await new Promise<void>((resolve) => socket.on("connect", resolve));
      socket.write(raw);
      sockets.push(socket);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    const started = Date.now();
    const closed = running.close().then(() => "closed" as const);
    const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 3_000).unref());
    const result = await Promise.race([closed, timeout]);
    for (const socket of sockets) socket.destroy();
    expect(result).toBe("closed");
    expect(Date.now() - started).toBeLessThan(3_000);
    running = null;
    expect(ledger.calls).toHaveLength(0);
  });

  it("removes the socket on close", async () => {
    running = await startAgentApi({ ledger, tokens, ...paths() });
    const socketPath = running.socketPath;
    await running.close();
    running = null;
    expect(existsSync(socketPath)).toBe(false);
  });

  it("enforces bidirectional RouterSandboxGuard between regular HUB_COMMANDS and /v1/router.dispatch", async () => {
    const { createRouterSandboxGuard } = await import("../router/sandbox.ts");
    const sandboxGuard = createRouterSandboxGuard();
    const received: Array<{ sessionId: number; commandId: number; payload: unknown }> = [];
    const app = createAgentApi({
      ledger,
      tokens,
      sandboxGuard,
      onRouterDispatch: async (sessionId, commandId, payload) => {
        received.push({ sessionId, commandId, payload });
        return { text: "已分派", data: { ok: 1 } };
      },
    });
    await app.ready();
    try {
      const pmToken = tokens.issue(101);
      const workerToken = tokens.issue(102);
      const assistantToken = tokens.issue(103);
      ledger.sessionRoles.set(101, "pm");
      ledger.sessionRoles.set(102, "worker");
      ledger.sessionRoles.set(103, "assistant");
      sandboxGuard.bind(103, 55);

      // 1. assistant calling regular commands is strictly forbidden (never hits ledger.hubCall)
      for (const cmd of ["status", "worker.start", "memory.set"] as const) {
        const res = await app.inject({
          method: "POST",
          url: hubPath(cmd),
          headers: { authorization: `Bearer ${assistantToken}` },
          payload: VALID_ARGS[cmd] as object,
        });
        expect(res.statusCode).toBe(403);
        expect(res.json().code).toBe("forbidden");
      }
      expect(ledger.calls).toHaveLength(0);

      // 2. pm & worker calling /v1/router.dispatch are strictly forbidden
      for (const badToken of [pmToken, workerToken]) {
        const res = await app.inject({
          method: "POST",
          url: "/v1/router.dispatch",
          headers: { authorization: `Bearer ${badToken}` },
          payload: { op: "pm", device: "self", pmId: 1, verbatim: true },
        });
        expect(res.statusCode).toBe(403);
        expect(res.json().code).toBe("forbidden");
      }

      // 3. bound assistant calling /v1/router.dispatch succeeds
      const okRes = await app.inject({
        method: "POST",
        url: "/v1/router.dispatch",
        headers: { authorization: `Bearer ${assistantToken}` },
        payload: { op: "pm", device: "self", pmId: 1, verbatim: true },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json()).toEqual({ ok: true, text: "已分派", data: { ok: 1 } });
      expect(received).toEqual([
        { sessionId: 103, commandId: 55, payload: { op: "pm", device: "self", pmId: 1, verbatim: true } },
      ]);

      // 4. after unbind, assistant calling /v1/router.dispatch is forbidden
      sandboxGuard.unbind(103);
      const expiredRes = await app.inject({
        method: "POST",
        url: "/v1/router.dispatch",
        headers: { authorization: `Bearer ${assistantToken}` },
        payload: { op: "pm", device: "self", pmId: 1, verbatim: true },
      });
      expect(expiredRes.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  describe("项目档案的双向沙箱（docs/router-project-catalog-design.md）", () => {
    const appWithGuard = async () => {
      const { createRouterSandboxGuard } = await import("../router/sandbox.ts");
      const sandboxGuard = createRouterSandboxGuard();
      const received: unknown[] = [];
      const app = createAgentApi({
        ledger,
        tokens,
        sandboxGuard,
        onRouterDispatch: async (_sessionId, _commandId, payload) => {
          received.push(payload);
          return { text: "档案", data: null };
        },
      });
      await app.ready();
      return { app, sandboxGuard, received };
    };
    const show = { op: "project-show", device: "self", projectId: 7 };

    it("写档会话（purpose catalog）没有令牌，调任何 hub 命令和 /v1/router.dispatch 都被拒", async () => {
      const { app, received } = await appWithGuard();
      try {
        // 写档会话的环境里没有 HUB_TOKEN：不带令牌、乱带令牌都 401
        for (const authorization of [undefined, "Bearer not-a-token"]) {
          const headers = authorization === undefined ? {} : { authorization };
          for (const url of [hubPath("status"), hubPath("worker.start"), "/v1/router.dispatch"]) {
            const res = await app.inject({ method: "POST", url, headers, payload: url === "/v1/router.dispatch" ? show : {} });
            expect(res.statusCode, url).toBe(401);
          }
        }
        // 就算拿到了一个总助会话的令牌，没绑定指令也调不了 hub dispatch，普通命令照样拒
        const token = tokens.issue(301);
        ledger.sessionRoles.set(301, "assistant");
        const dispatchRes = await app.inject({ method: "POST", url: "/v1/router.dispatch", headers: { authorization: `Bearer ${token}` }, payload: show });
        expect(dispatchRes.statusCode).toBe(403);
        const statusRes = await app.inject({ method: "POST", url: hubPath("status"), headers: { authorization: `Bearer ${token}` }, payload: {} });
        expect(statusRes.statusCode).toBe(403);
        expect(received).toEqual([]);
        expect(ledger.calls).toHaveLength(0);
      } finally {
        await app.close();
      }
    });

    it("项目经理和 Worker 调 hub dispatch project-show 被拒", async () => {
      const { app, sandboxGuard, received } = await appWithGuard();
      try {
        ledger.sessionRoles.set(311, "pm");
        ledger.sessionRoles.set(312, "worker");
        ledger.sessionRoles.set(313, "assistant");
        const assistantToken = tokens.issue(313);
        sandboxGuard.bind(313, 77);
        for (const token of [tokens.issue(311), tokens.issue(312)]) {
          const res = await app.inject({ method: "POST", url: "/v1/router.dispatch", headers: { authorization: `Bearer ${token}` }, payload: show });
          expect(res.statusCode).toBe(403);
          expect(res.json().code).toBe("forbidden");
        }
        const ok = await app.inject({ method: "POST", url: "/v1/router.dispatch", headers: { authorization: `Bearer ${assistantToken}` }, payload: show });
        expect(ok.statusCode).toBe(200);
        expect(received).toEqual([show]);
      } finally {
        await app.close();
      }
    });

    it("hub router note 已删：调用返回未知命令", async () => {
      const { app } = await appWithGuard();
      try {
        ledger.sessionRoles.set(321, "pm");
        const res = await app.inject({ method: "POST", url: "/v1/router.note", headers: { authorization: `Bearer ${tokens.issue(321)}` }, payload: { text: "备忘" } });
        expect(res.json()).toMatchObject({ ok: false, code: "invalid", message: expect.stringContaining("未知命令") });
        expect(ledger.calls).toHaveLength(0);
      } finally {
        await app.close();
      }
    });
  });

  it("hub self-reload：只放行项目经理，Worker（含只读）与总助一律 403；没有外壳监管时 409；--build 原样交给守护进程", async () => {
    const calls: Array<{ sessionId: number; build: boolean }> = [];
    const app = createAgentApi({
      ledger,
      tokens,
      selfReload: (input) => {
        calls.push(input);
        return { text: "已登记空闲排空热重启", data: { state: "draining" } };
      },
    });
    await app.ready();
    try {
      const pmToken = tokens.issue(201);
      const workerToken = tokens.issue(202);
      const assistantToken = tokens.issue(203);
      ledger.sessionRoles.set(201, "pm");
      ledger.sessionRoles.set(202, "worker");
      ledger.sessionRoles.set(203, "assistant");
      for (const bad of [workerToken, assistantToken]) {
        const res = await app.inject({ method: "POST", url: SELF_RELOAD_AGENT_PATH, headers: { authorization: `Bearer ${bad}` }, payload: {} });
        expect(res.statusCode).toBe(403);
        expect(res.json().code).toBe("forbidden");
      }
      expect(calls).toEqual([]);
      const ok = await app.inject({ method: "POST", url: SELF_RELOAD_AGENT_PATH, headers: { authorization: `Bearer ${pmToken}` }, payload: { build: true } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ ok: true, text: "已登记空闲排空热重启", data: { state: "draining" } });
      expect(calls).toEqual([{ sessionId: 201, build: true }]);
      const extra = await app.inject({ method: "POST", url: SELF_RELOAD_AGENT_PATH, headers: { authorization: `Bearer ${pmToken}` }, payload: { force: true } });
      expect(extra.statusCode).toBe(400);
    } finally {
      await app.close();
    }

    // hub status：项目经理的那份带上热重启状态（写明从几点起只等正在回用户的轮次），Worker 的不带
    const reloadStatus = { state: "draining" as const, build: false, requestedAt: 1, deadlineAt: 2, overdue: false, busy: [], unresumable: [], lastFailure: null };
    const withStatus = createAgentApi({ ledger, tokens, selfReload: () => ({ text: "", data: null }), selfReloadStatus: () => reloadStatus });
    await withStatus.ready();
    try {
      const pmToken = tokens.issue(205);
      const workerToken = tokens.issue(206);
      ledger.sessionRoles.set(205, "pm");
      ledger.sessionRoles.set(206, "worker");
      ledger.contexts.length = 0;
      for (const token of [pmToken, workerToken]) {
        const res = await withStatus.inject({ method: "POST", url: hubPath("status"), headers: { authorization: `Bearer ${token}` }, payload: {} });
        expect(res.statusCode).toBe(200);
      }
      expect(ledger.contexts).toEqual([{ selfReload: reloadStatus }, {}]);
    } finally {
      await withStatus.close();
    }

    const unsupported = createAgentApi({ ledger, tokens });
    await unsupported.ready();
    try {
      const pmToken = tokens.issue(204);
      ledger.sessionRoles.set(204, "pm");
      const res = await unsupported.inject({ method: "POST", url: SELF_RELOAD_AGENT_PATH, headers: { authorization: `Bearer ${pmToken}` }, payload: {} });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ ok: false, code: "conflict", message: SELF_RELOAD_UNSUPPORTED_MESSAGE });
    } finally {
      await unsupported.close();
    }
  });
});
