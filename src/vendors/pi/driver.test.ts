// Pi RPC 常驻驱动层测试：覆盖握手、流式思考/工具/文本、U+2028 行切分、多轮复用、中途 steer 插话、
// clear_queue + abort 打断、跨重启恢复、只读 Worker 参数与沙箱输入、get_session_stats 换代阈值、/compact 与异常退出。
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DriverError,
  EMPTY_TOKEN_USAGE,
  HANDOVER_TOKEN_THRESHOLD,
  buildReadonlyPolicy,
  workerWriteScope,
  type AgentSessionPatch,
  type AgentSessionRow,
  type DriverEvent,
  type LaunchFiles,
  type SessionId,
  type SessionStore,
} from "../../shared/index.ts";
import type { ReadonlySandboxInput } from "../../daemon/driver/write-scope.ts";
import { createPiDriver, type PiDriver, type PiDriverOptions } from "./driver.ts";
import {
  writeFakePiBinary,
  type FakePiFiles,
  type FakePiLogEntry,
  type FakePiScript,
} from "./fixtures/fake-pi.ts";
import { READONLY_PI_NEEDS_SANDBOX_MESSAGE } from "./readonly.ts";
import { piSessionDirName } from "./transcript.ts";

class MemorySessionStore implements SessionStore {
  readonly rows = new Map<SessionId, AgentSessionRow>();
  readonly patches: Array<{ id: SessionId; patch: AgentSessionPatch }> = [];

  add(row: AgentSessionRow): void {
    this.rows.set(row.id, row);
  }
  get(id: SessionId): AgentSessionRow | null {
    return this.rows.get(id) ?? null;
  }
  update(id: SessionId, patch: AgentSessionPatch): AgentSessionRow {
    const row = this.rows.get(id);
    if (!row) throw new Error(`no session ${id}`);
    this.patches.push({ id, patch });
    const next = { ...row, ...patch, updatedAt: Date.now() };
    this.rows.set(id, next);
    return next;
  }
  listWithProcess(): AgentSessionRow[] {
    return [...this.rows.values()].filter((r) => r.pid !== null);
  }
}

interface PiTestHarness {
  dir: string;
  stateDir: string;
  fake: FakePiFiles;
  store: MemorySessionStore;
  driver: PiDriver;
  events: Array<{ sessionId: SessionId; event: DriverEvent }>;
  waitFor<T extends DriverEvent["type"]>(
    type: T,
    pred?: (e: Extract<DriverEvent, { type: T }>) => boolean,
    count?: number,
  ): Promise<Extract<DriverEvent, { type: T }>>;
  of<T extends DriverEvent["type"]>(type: T): Array<Extract<DriverEvent, { type: T }>>;
  log(): FakePiLogEntry[];
  rpcIn(): Array<Record<string, unknown>>;
  addSession(patch?: Partial<AgentSessionRow>): AgentSessionRow;
  setReadonly(sessionId: SessionId, readonly: boolean): void;
  cleanup(): Promise<void>;
}

const harnesses: PiTestHarness[] = [];
let nextSessionId = 1;

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

function makePiHarness(
  options: {
    script?: FakePiScript;
    driver?: Partial<PiDriverOptions>;
    capabilityFingerprint?: () => Promise<string>;
  } = {},
): PiTestHarness {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-pi-driver-")));
  const stateDir = join(dir, "state");
  const agentDir = join(dir, ".pi", "agent");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  const fake = writeFakePiBinary(dir, options.script ?? {});
  const store = new MemorySessionStore();
  const readonlyMap = new Map<SessionId, boolean>();

  const driver = createPiDriver({
    executablePath: fake.binPath,
    homeDir: dir,
    store,
    prepareLaunch: async (session) => {
      const launchDir = join(stateDir, "launch", String(session.id));
      const sessionTmpDir = join(stateDir, "tmp", String(session.id));
      mkdirSync(launchDir, { recursive: true });
      mkdirSync(sessionTmpDir, { recursive: true });
      const promptFile = join(launchDir, "prompt.md");
      writeFileSync(promptFile, `你是 ${session.role}。`);
      const readonly = readonlyMap.get(session.id) ?? false;
      const files: LaunchFiles = {
        promptFile,
        tmpDir: sessionTmpDir,
        env: {
          HUB_TOKEN: `tok-${session.id}`,
          HUB_SOCK: join(dir, "run", "hub.sock"),
          PI_CODING_AGENT_DIR: agentDir,
          TMPDIR: sessionTmpDir,
        },
        fingerprint: `fp-${session.role}-${readonly ? "ro" : "rw"}`,
      };
      if (options.capabilityFingerprint) {
        files.capabilityCheck = {
          fingerprint: await options.capabilityFingerprint(),
          currentFingerprint: options.capabilityFingerprint,
        };
      }
      const writeScope = workerWriteScope({ role: session.role, dataDir: dir, cwd: session.cwd });
      if (writeScope !== null) files.writeScope = writeScope;
      return readonly ? { ...files, readonly: buildReadonlyPolicy({ homeDir: dir, stateDir }), tmpDir: sessionTmpDir } : files;
    },
    env: {
      FAKE_PI_LOG: fake.logPath,
      FAKE_PI_SCRIPT: fake.scriptPath,
      PI_CODING_AGENT_DIR: agentDir,
    },
    writeScopeSpawn: (base) => ({ ...base, osSandboxed: true }),
    readonlySpawn: (base) => ({ ...base, osSandboxed: true }),
    ...options.driver,
  });

  const events: PiTestHarness["events"] = [];
  const waiters: Array<() => void> = [];
  driver.onEvent((sessionId, event) => {
    events.push({ sessionId, event });
    for (const w of waiters.splice(0)) w();
  });

  const of = <T extends DriverEvent["type"]>(type: T) =>
    events.map((e) => e.event).filter((e): e is Extract<DriverEvent, { type: T }> => e.type === type);

  const waitFor: PiTestHarness["waitFor"] = (type, pred = () => true, count = 1) =>
    new Promise((resolve) => {
      const check = () => {
        const hits = of(type).filter(pred);
        if (hits.length >= count) resolve(hits[count - 1]!);
        else waiters.push(check);
      };
      check();
    });

  const addSession = (patch: Partial<AgentSessionRow> = {}): AgentSessionRow => {
    const id = nextSessionId++;
    const cwd = join(dir, "workspace", String(id));
    mkdirSync(join(cwd, ".agents", "skills"), { recursive: true });
    const row: AgentSessionRow = {
      id,
      role: "pm",
      conversationId: id,
      pmId: 1,
      workerId: null,
      vendor: "pi",
      vendorSessionId: `pi-sess-${id}`,
      cwd,
      addDirs: [],
      generation: 1,
      model: "deepseek/deepseek-v4-pro",
      effort: "high",
      pid: null,
      status: "idle",
      hasCompletedTurn: false,
      lastEventAt: null,
      rateLimit: null,
      usage: { ...EMPTY_TOKEN_USAGE },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...patch,
    };
    store.add(row);
    return row;
  };

  const harness: PiTestHarness = {
    dir,
    stateDir,
    fake,
    store,
    driver,
    events,
    waitFor,
    of,
    log: () => fake.readLogs(),
    rpcIn: () =>
      fake
        .readLogs()
        .filter((e) => e.kind === "rpc_in" && e.msg)
        .map((e) => e.msg!),
    addSession,
    setReadonly: (sessionId, ro) => readonlyMap.set(sessionId, ro),
    async cleanup() {
      await driver.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  harnesses.push(harness);
  return harness;
}

describe("PiDriver：常驻 RPC 驱动协议与生命周期", () => {
  it("keeps reused call IDs distinct across RPC prompts", async () => {
    const tool = { id: "reused", name: "read", arguments: { path: "README.md" } };
    const h = makePiHarness({ script: { turns: [{ tools: [tool] }, { tools: [tool] }] } });
    const s = h.addSession();
    await h.driver.send(s.id, { messageIds: [1], source: "user", text: "First" });
    await h.waitFor("turn.ended");
    await h.driver.send(s.id, { messageIds: [2], source: "user", text: "Second" });
    await h.waitFor("turn.ended", undefined, 2);

    const ids = h.of("agent.tool").map((tool) => tool.toolUseId);
    expect(new Set(ids).size).toBe(2);
    expect(h.of("agent.tool_running").map((tool) => tool.toolUseId)).toEqual(ids);
    expect(h.of("agent.tool_result").map((result) => result.toolUseIds)).toEqual(ids.map((id) => [id]));
  });

  it("simple：单轮握手、显式 --skill（无 --approve）、流式思考/工具/含 U+2028 文本与扩展弹窗自动取消", async () => {
    const h = makePiHarness({
      script: {
        turns: [
          {
            blockingUiMethod: "confirm",
            autoRetry: { attempt: 1, maxAttempts: 3, delayMs: 250, errorMessage: "429 Too Many Requests" },
            thinkingDeltas: ["先检查目录，", "再读取文件。"],
            tools: [{ id: "call-read-1", name: "read", arguments: { path: "README.md" }, output: "hello" }],
            textDeltas: ["第一行\u2028段落内分隔符不断行", "，完成。"],
            usage: { input: 120, output: 30, cacheRead: 40, cacheWrite: 10 },
            contextTokens: 200,
          },
        ],
      },
    });
    const row = h.addSession();

    const sendRes = await h.driver.send(row.id, {
      messageIds: [101],
      source: "user",
      text: "查一下项目\u2028不要在 U+2028 断行",
    });
    expect(sendRes).toEqual({ kind: "written" });

    const ended = await h.waitFor("turn.ended");
    expect(ended.ok).toBe(true);
    expect(ended.interrupted).toBe(false);
    expect(ended.messageIds).toEqual([101]);

    // 校验启动参数：有 --mode rpc、--session-id、--append-system-prompt、--no-approve、--skill、--model、--thinking，绝无 --approve
    const argvLog = h.log().find((e) => e.kind === "argv")!;
    expect(argvLog.argv).toContain("--mode");
    expect(argvLog.argv).toContain("rpc");
    expect(argvLog.argv).toContain("--session-id");
    expect(argvLog.argv).toContain(row.vendorSessionId);
    expect(argvLog.argv).toContain("--append-system-prompt");
    expect(argvLog.argv).toContain("--skill");
    expect(argvLog.argv).toContain(join(row.cwd, ".agents", "skills"));
    expect(argvLog.argv).toContain("--model");
    expect(argvLog.argv).toContain("deepseek/deepseek-v4-pro");
    expect(argvLog.argv).toContain("--thinking");
    expect(argvLog.argv).toContain("high");
    expect(argvLog.argv).not.toContain("--approve");
    expect(argvLog.argv).toContain("--no-approve");

    // 校验事件完整且不重复
    expect(h.of("session.started")).toHaveLength(1);
    expect(h.of("api_retry")[0]?.info.errorStatus).toBe(429);
    expect(h.of("agent.thinking")).toHaveLength(1);
    expect(h.of("agent.tool")).toHaveLength(1);
    expect(h.of("agent.tool")[0]?.name).toBe("read");
    expect(h.of("agent.tool_result")[0]?.toolUseIds).toEqual([h.of("agent.tool")[0]!.toolUseId]);
    // 返回原文：tool_execution_end.result 的 content（spec 的 outputField）
    expect(h.of("agent.tool_result")[0]?.outputs).toEqual({ [h.of("agent.tool")[0]!.toolUseId]: "hello" });
    expect(h.of("agent.text_delta").map((e) => ({ delta: e.delta, reset: e.reset }))).toEqual([
      { delta: "第一行\u2028段落内分隔符不断行", reset: true },
      { delta: "，完成。", reset: undefined },
    ]);
    expect(h.of("agent.text")).toHaveLength(1);
    expect(h.of("agent.text")[0]?.text).toBe("第一行\u2028段落内分隔符不断行，完成。");

    // 阻塞弹窗已被回 cancelled: true
    expect(h.rpcIn().some((m) => m.type === "extension_ui_response" && m.cancelled === true)).toBe(true);

    // 运行中会话直接通过 RPC get_commands 查命令
    const commands = await h.driver.queryCommands(row.id);
    expect(commands?.map((c) => c.name)).toContain("skill:demo-skill");
    expect(commands?.map((c) => c.name)).toContain("compact");

    const updated = h.store.get(row.id)!;
    expect(updated.hasCompletedTurn).toBe(true);
    expect(updated.usage).toEqual({
      input: 120,
      cacheRead: 40,
      cacheWrite: 10,
      output: 30,
      context: 200,
    });
  });

  it("multi_turn：连续多轮复用同一个常驻 RPC 进程并累加用量", async () => {
    const h = makePiHarness({
      script: {
        turns: [
          { textDeltas: ["第一轮回复"], usage: { input: 100, output: 20 }, contextTokens: 120 },
          { textDeltas: ["第二轮回复"], usage: { input: 150, output: 25 }, contextTokens: 295 },
        ],
      },
    });
    const row = h.addSession();

    await h.driver.send(row.id, { messageIds: [1], source: "user", text: "第一问" });
    await h.waitFor("turn.ended", () => true, 1);

    await h.driver.send(row.id, { messageIds: [2], source: "user", text: "第二问" });
    await h.waitFor("turn.ended", () => true, 2);

    const pids = new Set(h.log().filter((e) => e.kind === "argv").map((e) => e.pid));
    expect(pids.size).toBe(1);
    expect(h.of("agent.text").map((e) => e.text)).toEqual(["第一轮回复", "第二轮回复"]);
    expect(h.store.get(row.id)!.usage).toEqual({
      input: 250,
      cacheRead: 0,
      cacheWrite: 0,
      output: 45,
      context: 295,
    });
  });

  it("retains Pi context when a turn reports empty usage and zero session stats", async () => {
    const h = makePiHarness({ script: { turns: [
      { textDeltas: ["First reply"], usage: { input: 100, output: 20 }, contextTokens: 120 },
      { textDeltas: [""], usage: { input: 0, output: 0 }, contextTokens: 0 },
      { textDeltas: ["After compaction"], usage: { input: 30, output: 5 }, contextTokens: 40 },
    ] } });
    const row = h.addSession();
    for (const [index, expected] of [120, 120, 40].entries()) {
      await h.driver.send(row.id, { messageIds: [index + 1], source: "user", text: "Continue" });
      await h.waitFor("turn.ended", () => true, index + 1);
      expect(h.store.get(row.id)?.usage.context).toBe(expected);
    }
  });

  it("queues a message after capabilities change and sends it on the resumed session", async () => {
    let fingerprint = "before";
    const h = makePiHarness({ capabilityFingerprint: async () => fingerprint });
    const hold = join(h.dir, "hold");
    h.fake.updateScript({
      turns: [{ holdFile: hold, tools: [{ id: "bash", name: "bash", arguments: { command: "echo" } }] }],
    });
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [1], source: "user", text: "Start" });
    await h.waitFor("agent.tool");

    fingerprint = "after";
    await expect(h.driver.send(row.id, { messageIds: [2], source: "user", text: "Use the new capability" }))
      .resolves.toEqual({ kind: "queued" });
    expect(h.of("message.delivered").map((event) => event.messageIds)).toEqual([[1]]);

    writeFileSync(hold, "");
    expect(await h.waitFor("turn.ended")).toMatchObject({ messageIds: [1], ok: true });
    expect(await h.waitFor("turn.ended", undefined, 2)).toMatchObject({ messageIds: [2], ok: true });
    const procs = h.log().filter((entry) => entry.kind === "argv");
    expect(procs).toHaveLength(2);
    expect(procs[1]?.argv).toContain("--session");
    expect(h.rpcIn().some((rpc) => rpc.type === "prompt" && rpc.streamingBehavior === "steer")).toBe(false);
  });

  it("steer 中途插话：忙时走 streamingBehavior: steer 同一轮消费；若轮末未取走则自动排入下一轮", async () => {
    const hold1 = join(tmpdir(), `pi-hold-1-${Date.now()}-${Math.random()}`);
    const hold2 = join(tmpdir(), `pi-hold-2-${Date.now()}-${Math.random()}`);
    try {
      const h = makePiHarness({
        script: {
          turns: [
            {
              tools: [{ id: "call-bash-1", name: "bash", arguments: { command: "sleep 1" } }],
              holdFile: hold1,
              textDeltas: ["合并处理完第一条与插话"],
              usage: { input: 200, output: 40 },
              contextTokens: 240,
            },
            {
              tools: [{ id: "call-bash-2", name: "bash", arguments: { command: "ls" } }],
              holdFile: hold2,
              dropSteers: true,
              textDeltas: ["第二轮正文"],
              usage: { input: 100, output: 10 },
              contextTokens: 350,
            },
            {
              textDeltas: ["第三轮补跑未取走的插话"],
              usage: { input: 80, output: 15 },
              contextTokens: 445,
            },
          ],
        },
      });
      const row = h.addSession();

      // 第 1 轮：工具挂起期间发 steer，验证 midTurn: true 且在同一轮结算
      await h.driver.send(row.id, { messageIds: [10], source: "user", text: "先跑任务" });
      await h.waitFor("agent.tool", (e) => e.toolUseId.endsWith(":call-bash-1"));

      const steerRes = await h.driver.send(row.id, {
        messageIds: [11],
        source: "user",
        text: "顺便改一下标题",
      });
      expect(steerRes).toEqual({ kind: "written", midTurn: true });

      const steerRpc = h.rpcIn().find((m) => m.type === "prompt" && m.streamingBehavior === "steer");
      expect(steerRpc?.message).toBe("顺便改一下标题");

      writeFileSync(hold1, "go");
      const turn1 = await h.waitFor("turn.ended", () => true, 1);
      expect(turn1.ok).toBe(true);
      expect(turn1.messageIds).toEqual([10, 11]);

      // 第 2 轮：dropSteers 模拟轮末刚好结束未消费 steer → 发出 message.requeued 并忘掉已写标记，供账本重发成第 3 轮
      await h.driver.send(row.id, { messageIds: [20], source: "user", text: "第二轮任务" });
      await h.waitFor("agent.tool", (e) => e.toolUseId.endsWith(":call-bash-2"));
      const lateSteer = await h.driver.send(row.id, {
        messageIds: [21],
        source: "user",
        text: "差点赶上的插话",
      });
      expect(lateSteer).toEqual({ kind: "written", midTurn: true });

      writeFileSync(hold2, "go");
      const turn2 = await h.waitFor("turn.ended", () => true, 2);
      expect(turn2.messageIds).toEqual([20]);
      const requeued = await h.waitFor("message.requeued");
      expect(requeued.messageIds).toEqual([21]);

      // 账本收到 message.requeued 后以同 messageId 重发：不会因幂等表误吞，正常跑出第 3 轮
      const resendRes = await h.driver.send(row.id, {
        messageIds: [21],
        source: "user",
        text: "差点赶上的插话",
      });
      expect(resendRes).toEqual({ kind: "written" });
      const turn3 = await h.waitFor("turn.ended", () => true, 3);
      expect(turn3.ok).toBe(true);
      expect(turn3.messageIds).toEqual([21]);
    } finally {
      rmSync(hold1, { force: true });
      rmSync(hold2, { force: true });
    }
  });

  it("主动停止未结束的消息时保留一次文本，跳过已结束但未执行的工具调用", async () => {
    const h = makePiHarness({
      script: {
        turns: [{
          tools: [{ id: "unused", name: "read", arguments: { path: "a.txt" }, textBefore: "partial before stop" }],
          waitForAbort: "beforeMessageEnd",
        }],
      },
    });
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [30], source: "user", text: "hi" });
    await h.waitFor("agent.tool_preview", (e) => e.name === "read");
    await h.driver.interrupt(row.id);
    expect(await h.waitFor("turn.ended")).toMatchObject({ ok: false, interrupted: true });
    expect(h.of("agent.text").map((e) => e.text)).toEqual(["partial before stop"]);
    expect(h.of("agent.tool")).toEqual([]);
  });

  it("turn_interrupt：先发 clear_queue 再发 abort，报 interrupted: true；进程卡死时超时升级 SIGINT", async () => {
    const h = makePiHarness({
      script: {
        turns: [
          {
            tools: [{ id: "call-long", name: "bash", arguments: { command: "long-job" } }],
            waitForAbort: true,
          },
          {
            tools: [{ id: "call-stuck", name: "bash", arguments: { command: "stuck-job" } }],
            waitForAbort: true,
            ignoreAbort: true,
          },
        ],
      },
      driver: { interruptGraceMs: 120 },
    });
    const row = h.addSession();

    // 1. 正常优雅打断：clear_queue 必须在 abort 之前发出
    await h.driver.send(row.id, { messageIds: [30], source: "user", text: "跑个长命令" });
    await h.waitFor("agent.tool", (e) => e.toolUseId.endsWith(":call-long"));

    await h.driver.interrupt(row.id);
    const interruptedTurn = await h.waitFor("turn.ended", () => true, 1);
    expect(interruptedTurn.ok).toBe(false);
    expect(interruptedTurn.interrupted).toBe(true);

    const methods = h.rpcIn().map((m) => m.type);
    const clearIdx = methods.indexOf("clear_queue");
    const abortIdx = methods.indexOf("abort");
    expect(clearIdx).toBeGreaterThanOrEqual(0);
    expect(abortIdx).toBeGreaterThan(clearIdx);

    // 2. 忽略 abort 时升级到 SIGINT 杀进程组
    await h.driver.send(row.id, { messageIds: [31], source: "user", text: "跑个卡死命令" });
    await h.waitFor("agent.tool", (e) => e.toolUseId.endsWith(":call-stuck"));
    await h.driver.interrupt(row.id);
    const exited = await h.waitFor("session.exited");
    expect(exited.reason).toBe("interrupt");
    expect(h.log().some((e) => e.kind === "signal" && e.signal === "SIGINT")).toBe(true);
  });

  it("resume：重启驱动后对已完成过轮次的会话传 --session 恢复，session.started 标 resumed: true", async () => {
    const h = makePiHarness({
      script: {
        initialTokens: { input: 1000, output: 200 },
        initialContextTokens: 1200,
        turns: [{ textDeltas: ["恢复后继续"], usage: { input: 50, output: 10 }, contextTokens: 1260 }],
      },
    });
    const row = h.addSession({
      vendorSessionId: "prev-session-42",
      hasCompletedTurn: true,
      usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 200, context: 1200 },
    });

    // 预先落盘旧会话 JSONL
    const sessionDir = join(h.dir, ".pi", "agent", "sessions", piSessionDirName(row.cwd));
    mkdirSync(sessionDir, { recursive: true });
    const existingFile = join(sessionDir, "2026-11-10T12-00-00-000Z_prev-session-42.jsonl");
    writeFileSync(existingFile, '{"type":"session","version":3,"id":"prev-session-42"}\n');

    await h.driver.send(row.id, { messageIds: [50], source: "user", text: "接着做" });
    await h.waitFor("turn.ended");

    const started = h.of("session.started")[0]!;
    expect(started.resumed).toBe(true);

    const argv = h.log().find((e) => e.kind === "argv")!.argv!;
    expect(argv).toContain("--session");
    expect(argv).toContain(existingFile);
  });

  it("只读 Worker：加 --exclude-tools edit,write --no-mcp，组装只读沙箱且无沙箱时拒绝启动", async () => {
    let capturedInput: ReadonlySandboxInput | null = null;
    const h = makePiHarness({
      driver: {
        readonlySpawn: (base, input) => {
          capturedInput = input;
          return { ...base, osSandboxed: true };
        },
      },
    });
    const row = h.addSession({ role: "worker", workerId: 7 });
    h.setReadonly(row.id, true);

    await h.driver.send(row.id, { messageIds: [60], source: "user", text: "只读检查" });
    await h.waitFor("turn.ended");

    const argvEntry = h.log().find((e) => e.kind === "argv")!;
    expect(argvEntry.argv).toContain("--exclude-tools");
    expect(argvEntry.argv).toContain("edit,write");
    expect(argvEntry.argv).toContain("--no-mcp");
    expect(argvEntry.argv).toContain("--no-approve");
    expect(argvEntry.argv).not.toContain("--approve");
    expect(capturedInput).not.toBeNull();
    // Reads match the PM, so no credential is hidden; pi still runs from staged copies in its private tmpDir.
    expect(capturedInput!.secretPaths).toBeUndefined();
    expect(capturedInput!.secretGlobs).toBeUndefined();
    const privateTmp = argvEntry.envSnapshot?.TMPDIR;
    expect(privateTmp).toContain(join("tmp", String(row.id)));
    expect(argvEntry.envSnapshot?.PI_CODING_AGENT_DIR?.startsWith(`${privateTmp}`)).toBe(true);
    expect(argvEntry.envSnapshot?.PI_CODING_AGENT_SESSION_DIR).toBeUndefined();
    expect(realpathSync(join(argvEntry.envSnapshot!.PI_CODING_AGENT_DIR!, "sessions"))).toBe(
      join(h.dir, ".pi", "agent", "sessions"),
    );

    // 结束会话后 driver 内存不残留会话（私有 TMPDIR 生命周期归 SessionTmpStore 管理）
    await h.driver.end(row.id);

    // 平台不支持 OS 沙箱时直接拒绝启动只读 Worker
    const hNoSandbox = makePiHarness({
      driver: {
        readonlySpawn: (base) => ({ ...base, osSandboxed: false }),
      },
    });
    const row2 = hNoSandbox.addSession({ role: "worker", workerId: 8 });
    hNoSandbox.setReadonly(row2.id, true);
    await expect(
      hNoSandbox.driver.send(row2.id, { messageIds: [61], source: "user", text: "只读" }),
    ).rejects.toThrow(READONLY_PI_NEEDS_SANDBOX_MESSAGE);
  });

  it("get_session_stats 换代阈值与手动 /compact：准确写入 usage.context 并走 RPC compact 命令", async () => {
    const overThreshold = HANDOVER_TOKEN_THRESHOLD + 15_000;
    const h = makePiHarness({
      script: {
        turns: [
          {
            textDeltas: ["长对话回复"],
            usage: { input: 190_000, cacheRead: 25_000, output: 1_200 },
            contextTokens: overThreshold,
          },
        ],
      },
    });
    const row = h.addSession();

    await h.driver.send(row.id, { messageIds: [70], source: "user", text: "总结全仓" });
    await h.waitFor("turn.ended", () => true, 1);
    expect(h.store.get(row.id)!.usage.context).toBe(overThreshold);
    expect(h.store.get(row.id)!.usage.context).toBeGreaterThan(HANDOVER_TOKEN_THRESHOLD);

    // 发送 /compact 走 RPC compact 而非 prompt，并发出 context.compacted 与压缩后的 usage.context
    await h.driver.send(row.id, { messageIds: [71], source: "user", text: "/compact 保留关键架构决定" });
    await h.waitFor("turn.ended", () => true, 2);

    const compactRpc = h.rpcIn().find((m) => m.type === "compact");
    expect(compactRpc?.customInstructions).toBe("保留关键架构决定");
    const compacted = h.of("context.compacted")[0]!;
    expect(compacted.trigger).toBe("manual");
    expect(compacted.preTokens).toBe(overThreshold);
    expect(compacted.postTokens).toBe(24_000);
    expect(h.store.get(row.id)!.usage.context).toBe(24_000);
  });

  it("not_found：找不到 pi 可执行文件时报 DriverError(pi_not_found)", async () => {
    const h = makePiHarness({
      driver: { executablePath: "/nonexistent/path/to/pi-missing-bin" },
    });
    const row = h.addSession();

    await expect(
      h.driver.send(row.id, { messageIds: [80], source: "user", text: "你好" }),
    ).rejects.toSatisfy((err: unknown) => err instanceof DriverError && err.code === "pi_not_found");
  });

  it("toolcall_start / toolcall_delta 流式早捕获：提前发出工具名与路径 agent.tool_preview，最终 agent.tool 只发一次", async () => {
    const h = makePiHarness({
      script: {
        turns: [
          {
            tools: [
              {
                id: "call-edit-1",
                name: "edit",
                partialShape: true,
                argDeltas: ['{"path": "/repo/src/', 'app.ts", "oldText": ', '"a", "newText": "b"}'],
                arguments: { path: "/repo/src/app.ts", oldText: "a", newText: "b" },
              },
            ],
            textDeltas: ["改好了"],
          },
        ],
      },
    });
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [81], source: "user", text: "修改 app.ts" });
    await h.waitFor("turn.ended");

    expect(h.of("agent.tool_preview").map((e) => ({ toolUseId: e.toolUseId, name: e.name, input: e.input }))).toEqual([
      { toolUseId: expect.stringMatching(/:call-edit-1$/u), name: "edit", input: {} },
      { toolUseId: expect.stringMatching(/:call-edit-1$/u), name: "edit", input: { path: "/repo/src/app.ts" } },
    ]);
    expect(h.of("agent.tool")).toHaveLength(1);
    expect(h.of("agent.tool")[0]).toMatchObject({
      toolUseId: expect.stringMatching(/:call-edit-1$/u),
      name: "edit",
      input: { path: "/repo/src/app.ts", oldText: "a", newText: "b" },
    });
  });

  it("冷启动 prepareLaunch 期间 isBusy 为真；end() 介入后抛 session_ended 且不再写 prompt", async () => {
    let releasePrepare!: () => void;
    let enteredPrepare!: () => void;
    const prepareEntered = new Promise<void>((r) => (enteredPrepare = r));
    const prepareGate = new Promise<void>((r) => (releasePrepare = r));

    const h = makePiHarness({
      driver: {
        prepareLaunch: async (session) => {
          enteredPrepare();
          await prepareGate;
          const promptFile = join(h.stateDir, `prompt-${session.id}.md`);
          writeFileSync(promptFile, "hi");
          return { promptFile, env: {}, fingerprint: "fp-pi-race" };
        },
      },
    });
    const row = h.addSession();
    const sendPromise = h.driver.send(row.id, { messageIds: [90], source: "user", text: "hello" });
    await prepareEntered;
    expect(h.driver.isBusy(row.id)).toBe(true);

    const endPromise = h.driver.end(row.id);
    releasePrepare();
    await expect(sendPromise).rejects.toSatisfy((err: unknown) => err instanceof DriverError && err.code === "session_ended");
    await endPromise;
    expect(h.driver.isBusy(row.id)).toBe(false);
    expect(h.rpcIn().filter((m) => m.type === "prompt")).toHaveLength(0);
  });
});

it.each(["aborted event", "silent close"])("preserves a Pi steer on daemon shutdown (%s)", async (mode) => {
  const h = makePiHarness({ script: { turns: [{ waitForAbort: true, abortOnSigint: mode === "aborted event" }] } });
  const row = h.addSession();
  await h.driver.send(row.id, { messageIds: [1], source: "user", text: "Start" });
  await h.waitFor("message.processing");
  await expect(h.driver.send(row.id, { messageIds: [2], source: "user", text: "Follow up" })).resolves.toEqual({ kind: "written", midTurn: true });
  await h.driver.shutdown();
  if (mode === "silent close") {
    expect(h.of("session.exited")).toContainEqual(expect.objectContaining({ reason: "shutdown", messageIds: [1] }));
  } else {
    expect(h.of("turn.ended")).toContainEqual(expect.objectContaining({ shutdown: true, messageIds: [1] }));
  }
  expect(h.of("message.requeued")).toContainEqual(expect.objectContaining({ messageIds: [2] }));
  expect(h.of("message.cancelled")).toEqual([]);
});

describe("PiDriver 鉴权失败、403 退休与跨账号损坏恢复", () => {
  it("启动 get_state 返回 401/403 时抛不可重试 DriverError(auth_failed)", async () => {
    for (const failGetStateError of ["401 Unauthorized: invalid_api_key", "HTTP 403 PERMISSION_DENIED"]) {
      const h = makePiHarness({ script: { failGetStateError } });
      const row = h.addSession();
      await expect(h.driver.send(row.id, { messageIds: [1], source: "user", text: "hi" }), failGetStateError).rejects.toMatchObject({
        code: "auth_failed",
        retryable: false,
      });
    }
  });

  it("轮次命中 403 归 account_blocked 并退休进程；命中签名损坏归 session_poisoned 并轮换会话；工具 403 不误杀热进程", async () => {
    const hWarm = makePiHarness({
      driver: { idleCloseMs: 600_000 },
      script: {
        turns: [
          {
            tools: [{ id: "t403", name: "bash", arguments: { cmd: "git push" }, output: "fatal: Error 403 Forbidden", isError: true }],
            finalText: "git push failed with 403",
          },
          { finalText: "still warm" },
        ],
      },
    });
    const warmRow = hWarm.addSession();
    await hWarm.driver.send(warmRow.id, { messageIds: [1], source: "user", text: "push" });
    expect((await hWarm.waitFor("turn.ended")).ok).toBe(true);
    const warmPid = hWarm.store.get(warmRow.id)!.pid;
    expect(warmPid).not.toBeNull();
    await hWarm.driver.send(warmRow.id, { messageIds: [2], source: "user", text: "again" });
    expect((await hWarm.waitFor("turn.ended", undefined, 2)).ok).toBe(true);
    expect(hWarm.store.get(warmRow.id)!.pid).toBe(warmPid);

    const hBlocked = makePiHarness({
      driver: { idleCloseMs: 600_000 },
      script: { turns: [{ errorMessage: "HTTP 403 PERMISSION_DENIED: account restricted" }] },
    });
    const blockedRow = hBlocked.addSession();
    await hBlocked.driver.send(blockedRow.id, { messageIds: [10], source: "user", text: "go" });
    const blockedEnd = await hBlocked.waitFor("turn.ended");
    await hBlocked.waitFor("session.exited");
    expect(blockedEnd).toMatchObject({ ok: false, error: { subtype: "account_blocked" } });
    expect(hBlocked.store.get(blockedRow.id)!.pid).toBeNull();

    const hPoison = makePiHarness({
      driver: { idleCloseMs: 600_000 },
      script: {
        writeSessionFile: true,
        turns: [
          { errorMessage: "Invalid signature in thinking block" },
        ],
      },
    });
    const poisonRow = hPoison.addSession();
    const oldId = poisonRow.vendorSessionId;
    await hPoison.driver.send(poisonRow.id, { messageIds: [20], source: "user", text: "first" });
    const poisonEnd = await hPoison.waitFor("turn.ended");
    await hPoison.waitFor("session.exited");
    expect(poisonEnd).toMatchObject({ ok: false, error: { subtype: "session_poisoned" } });
    const nextId = hPoison.store.get(poisonRow.id)!.vendorSessionId;
    expect(nextId).not.toBe(oldId);
    expect(hPoison.store.get(poisonRow.id)!.hasCompletedTurn).toBe(false);
  });
});

describe("PiDriver：守护进程重启后的事件 uuid", () => {
  it("two driver generations resuming the same vendorSessionId never emit the same agent.text / thinking / tool uuid", async () => {
    const turn = { thinkingDeltas: ["想一想"], tools: [{ id: "call-1", name: "read", arguments: { path: "a" } }], textDeltas: ["回复"] };
    const run = async (resume: boolean): Promise<string[]> => {
      const h = makePiHarness({ script: { turns: [turn] } });
      const row = h.addSession({ vendorSessionId: "pi-sess-shared", hasCompletedTurn: resume });
      await h.driver.send(row.id, { messageIds: [1], source: "user", text: "hi" });
      await h.waitFor("turn.ended");
      const uuids = [...h.of("agent.thinking"), ...h.of("agent.text"), ...h.of("agent.tool")].map((e) => e.uuid);
      await h.driver.shutdown();
      return uuids;
    };
    const before = await run(false);
    const after = await run(true);
    expect(before).toHaveLength(3);
    expect(after).toHaveLength(3);
    expect(before.filter((u) => after.includes(u))).toEqual([]);
  });
});

describe("PiDriver：单轮内错误自动重试恢复与耗尽", () => {
  it("只提交成功消息，保留同轮同文多块、工具顺序与已执行结果", async () => {
    const h = makePiHarness({
      script: {
        turns: [{
          tools: [
            { id: "a", name: "read", textBefore: "same" },
            { id: "b", name: "edit", textBefore: "same" },
          ],
          failedAttempts: [{
            tools: [
              { id: "unused", name: "write", textBefore: "same" },
              { id: "cut", name: "bash", incomplete: true },
            ],
            errorMessage: "UND_ERR_SOCKET",
          }],
          textDeltas: ["same"],
        }],
      },
    });
    await h.driver.send(h.addSession().id, { messageIds: [203], source: "user", text: "hi" });
    expect(await h.waitFor("turn.ended")).toMatchObject({ ok: true });
    expect(h.of("agent.text_delta")).toHaveLength(4);
    expect(h.of("agent.tool_preview").map((e) => e.name)).toEqual(["read", "edit", "write", "bash"]);
    expect(h.events.flatMap(({ event }) => {
      if (event.type === "agent.text") return [event.text];
      if (event.type === "agent.tool") return [event.name];
      if (event.type === "agent.tool_result") return ["result"];
      return [];
    })).toEqual(["same", "read", "same", "edit", "result", "result", "same"]);
    expect(new Set(h.of("agent.text").map((e) => e.uuid)).size).toBe(3);
  });

  it.each([true, false])("文本后工具断流再恢复，重置增量且不写入失败内容 (text_end=%s)", async (endedText) => {
    const h = makePiHarness({
      script: {
        turns: [
          {
            failedAttempts: [
              {
                textDeltas: endedText ? [] : ["partial-broken-1"],
                tools: [
                  {
                    textBefore: endedText ? "partial-broken-1" : undefined,
                    id: "call-broken-1",
                    name: "edit",
                    partialShape: true,
                    incomplete: true,
                    argDeltas: ['{"path":"/tmp/x"'],
                    arguments: { path: "/tmp/x" },
                  },
                ],
                errorMessage: "terminated: other side closed (UND_ERR_SOCKET)",
                delayMs: 20,
              },
            ],
            textDeltas: ["recovered-", "ok"],
            usage: { input: 15, output: 5 },
            contextTokens: 20,
          },
        ],
      },
    });
    const row = h.addSession();

    await h.driver.send(row.id, { messageIds: [201], source: "user", text: "hi" });
    const ended = await h.waitFor("turn.ended");
    expect(ended).toMatchObject({ ok: true, interrupted: false, messageIds: [201] });
    expect(ended.error).toBeUndefined();
    expect(h.of("api_retry")[0]?.info.error).toBe("terminated: other side closed (UND_ERR_SOCKET)");
    expect(h.of("agent.tool")).toEqual([]);
    expect(h.of("agent.text").map((e) => e.text)).toEqual(["recovered-ok"]);
    expect(h.of("agent.text_delta").map((e) => ({ delta: e.delta, reset: e.reset }))).toEqual([
      { delta: "partial-broken-1", reset: true },
      { delta: "recovered-", reset: true },
      { delta: "ok", reset: undefined },
    ]);
    expect(h.store.get(row.id)!.hasCompletedTurn).toBe(true);
  });

  it("自动重试耗尽后仍判定 ok:false，不写入已结束的文本块和未执行的工具", async () => {
    const h = makePiHarness({
      script: {
        turns: [
          {
            failedAttempts: [
              {
                tools: [{ id: "unused", name: "read", textBefore: "partial-broken-1" }],
                errorMessage: "terminated: other side closed (UND_ERR_SOCKET)",
                delayMs: 20,
              },
            ],
            textDeltas: ["partial-broken-2"],
            errorMessage: "terminated: other side closed (UND_ERR_SOCKET)",
            usage: { input: 0, output: 0 },
          },
        ],
      },
    });
    const row = h.addSession();

    await h.driver.send(row.id, { messageIds: [202], source: "user", text: "hi" });
    const ended = await h.waitFor("turn.ended");
    expect(ended).toMatchObject({
      ok: false,
      interrupted: false,
      messageIds: [202],
      error: { message: "terminated: other side closed (UND_ERR_SOCKET)" },
    });
    expect(h.of("agent.text")).toEqual([]);
    expect(h.of("agent.tool")).toEqual([]);
  });
});


it("takes system priority after checking capabilities on a Pi steer", async () => {
  let phase = "before";
  const h = makePiHarness({
    capabilityFingerprint: async () => { phase = "checked"; return "same"; },
    driver: { deliverySuffix: () => ({ text: "extra", priority: { text: phase, required: true } }) },
  });
  const hold = join(h.dir, "hold");
  h.fake.updateScript({ turns: [{ holdFile: hold, tools: [{ id: "bash", name: "bash", arguments: {} }] }] });
  const row = h.addSession();
  await h.driver.send(row.id, { messageIds: [1], source: "user", text: "Start" });
  await h.waitFor("agent.tool");
  phase = "before";
  await h.driver.send(row.id, { messageIds: [2], source: "system", text: "End" });
  writeFileSync(hold, "");
  await h.waitFor("turn.ended");
  expect(h.rpcIn().filter(r => r.type === "prompt").map(r => r.message)).toEqual(["Start\n\nextra", "End\n\nchecked\n\nextra"]);
});
