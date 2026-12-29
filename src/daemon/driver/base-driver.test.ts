import { PM_NOTICE_IDLE_MS } from "../../shared/limits.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { listActions } from "../actions/index.ts";
import { canDeliverSystemMessage, createSessionSendHandler } from "../handlers.ts";
import { groupHint as hint, groupReceiptFixture } from "../ledger/group-receipt-fixture.ts";
import { createSessionStore } from "../store/index.ts";
import { makeHarness } from "./test-helpers.ts";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDriverTarget } from "./fake-driver-target.ts";
import {
  CRASH_RECOVERY_NOTE,
  EMPTY_TOKEN_USAGE,
  HANDOVER_DELIVERY_SUFFIX_RESERVE_BYTES,
  RELAUNCH_NOTE,
  RESEND_NOTE,
  RESTART_RECOVERY_NOTE,
  STEER_INTERRUPT_NOTE,
  backgroundTasksKilledNote,
  type AgentSessionPatch,
  type AgentSessionRow,
  type DriverEvent,
  type DriverSendInput,
  type DriverSendResult,
  type LaunchFiles,
  type SessionId,
  type SessionPreambleOptions,
} from "../../shared/index.ts";
import {
  BaseSessionDriver,
  NO_NOTES,
  USAGE_THROTTLE_MS,
  classifyStartupDriverError,
  closingExitReason,
  createBaseSessionState,
  entryParts,
  flatEntryText,
  formatStartupExitDetail,
  launchChanged,
  shouldRetireProcessAfterTurn,
  takePendingBatch,
  within,
  type BaseBatch,
  type BaseDriverOptions,
  type BaseProc,
  type BaseSessionState,
  type PendingEntry,
} from "./base-driver.ts";
import { claudeComposerBase } from "../../vendors/claude/composer.ts";
import { MACOS_NESTED_SANDBOX_MESSAGE, describeFailure } from "../../shared/errors.ts";

interface DummyBatch extends BaseBatch {
  text: string;
  prefixes: string[];
}

type DummyProc = BaseProc;
type DummyState = BaseSessionState<DummyProc, DummyBatch>;

let fakePidSeq = 4242;

class DummyDriver extends BaseSessionDriver<DummyProc, DummyBatch, DummyState> {
  readonly writtenBatches: DummyBatch[] = [];
  readonly autoExitOnStdinEnd: boolean;

  constructor(options: Omit<BaseDriverOptions, "composer"> & { autoExitOnStdinEnd?: boolean }) {
    const { autoExitOnStdinEnd = false, ...rest } = options;
    super("claude", { ...rest, composer: claudeComposerBase });
    this.autoExitOnStdinEnd = autoExitOnStdinEnd;
  }

  protected createSessionState(id: SessionId): DummyState {
    return createBaseSessionState(id);
  }

  protected takeBatch(st: DummyState): DummyBatch | null {
    const taken = this.takePendingEntryBatch(st);
    if (!taken) return null;
    if (taken.command) {
      return {
        messageIds: taken.messageIds,
        text: taken.body.text,
        prefixes: taken.body.prefixes,
        notes: NO_NOTES,
        delivered: false,
        processing: false,
        source: taken.source,
      };
    }
    const { notes, prefixes } = this.takeNotesPrefixes(st, { turnBody: taken.body });
    return {
      messageIds: taken.messageIds,
      text: taken.body.text,
      prefixes: [...prefixes, ...taken.body.prefixes],
      notes,
      delivered: false,
      processing: false,
      source: taken.source,
    };
  }

  protected async startup(st: DummyState, batch: DummyBatch, existing: DummyProc | null): Promise<void> {
    const proc = existing ?? (await this.spawnIdleProcess(st, false));
    st.inFlight = [batch];
    this.writtenBatches.push(batch);
    this.markDelivered(st, batch);
    this.markProcessing(st, batch, Date.now());
    void proc;
  }

  protected async writeBatch(st: DummyState, _proc: DummyProc, batch: DummyBatch): Promise<void> {
    st.inFlight.push(batch);
    this.writtenBatches.push(batch);
    this.markDelivered(st, batch);
  }

  protected async spawnIdleProcess(st: DummyState, resume: boolean): Promise<DummyProc> {
    const { row, files } = await this.resolveLaunchFiles(st, null);
    const child = fakeDriverTarget(fakePidSeq++, { autoExitOnStdinEnd: this.autoExitOnStdinEnd });
    // A plain ChildProcess would route the synthetic PID to OS process-group and tree cleanup.
    expect(child).toHaveProperty("main", expect.any(Promise));
    const { baseProc, resolveExited } = this.createBaseProc(child, resume, row, files);
    this.attachChildProcess(st, baseProc, resolveExited);
    if (this.completeHandshake(st, baseProc)) {
      baseProc.resolveReady({ kind: "ok" });
      this.markHealthy(st.id);
    }
    return baseProc;
  }

  protected resumeFor(st: DummyState): boolean {
    return this.store(st).hasCompletedTurn;
  }

  protected async identifyStaleProcess(): Promise<number | null> {
    return null;
  }

  protected onParsedLine(): void {}

  protected onProcessClose(
    st: DummyState,
    proc: DummyProc,
    code: number | null,
    signal: NodeJS.Signals | null,
    resolveExited: () => void,
  ): void {
    const at = this.beginProcessClose(st, proc);
    st.inFlight = [];
    st.selfTurn = false;
    this.emit(st.id, {
      type: "session.exited",
      reason: closingExitReason(proc.closing),
      exitCode: code,
      signal,
      hadResult: true,
      messageIds: [],
      at,
    });
    this.resolveInterrupt(st);
    resolveExited();
    this.settled(st);
  }

  async send(sessionId: SessionId, input: DriverSendInput): Promise<DriverSendResult> {
    this.assertRunning();
    const st = this.state(sessionId);
    this.assertNotEnded(st);
    if (input.messageIds.length === 0) {
      this.invalidInput(st, "messageIds 是空的", input.messageIds);
      return { kind: "rejected" };
    }
    if (input.recovery) st.recoveryNote = true;
    this.enqueuePending(st, {
      messageIds: input.messageIds,
      source: input.source,
      text: input.text,
      prefixes: input.prefixes ?? [],
      resend: input.resend ?? false,
    });
    await this.pump(st);
    return input.messageIds.every((id) => st.written.has(id)) ? { kind: "written" } : { kind: "queued" };
  }

  // 测试暴露包装
  exposeState(id: SessionId): DummyState {
    return this.state(id);
  }
  exposeTakeBatch(id: SessionId): DummyBatch | null {
    return this.takeBatch(this.state(id));
  }
  exposeDropBatch(id: SessionId, batch: DummyBatch): void {
    this.dropBatch(this.state(id), batch);
  }
  exposeConsumeStoppedBatch(id: SessionId, batch: DummyBatch): boolean {
    return this.consumeStoppedBatch(this.state(id), batch);
  }
  exposeReleaseUntaken(id: SessionId, batches: DummyBatch[], stopped: boolean, at: number): void {
    this.releaseUntaken(this.state(id), batches, stopped ? "user_stop" : "turn_end", at);
  }
  exposePushUsage(id: SessionId, input: number): void {
    this.pushUsage(this.state(id), { ...EMPTY_TOKEN_USAGE, input });
  }
  exposeFlushUsage(id: SessionId): void {
    this.flushUsage(this.state(id));
  }
  exposeBackgroundChanged(id: SessionId, tasks: unknown): void {
    const st = this.state(id);
    if (st.proc) this.onBackgroundTasksChanged(st, st.proc, tasks);
  }
  exposeReportError(id: SessionId, detail: string): void {
    this.internalError(id, detail);
  }
  exposeMarkHealthy(id: SessionId): void {
    this.markHealthy(id);
  }
  exposeFinishTurn(
    id: SessionId,
    outcome: { ok: boolean; interrupted?: boolean; afterUserStop?: boolean; error?: { subtype: string; message: string } },
  ): void {
    const st = this.state(id);
    const proc = st.proc;
    const batches = st.inFlight.splice(0);
    st.stopRequested = false;
    st.turnInterrupted = false;
    this.emit(id, {
      type: "turn.ended",
      ok: outcome.ok,
      interrupted: outcome.interrupted ?? false,
      messageIds: batches.flatMap((b) => b.messageIds),
      durationMs: 10,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      at: Date.now(),
    });
    this.resolveInterrupt(st);
    if (proc) this.afterTurn(st, proc, outcome.afterUserStop ? { afterUserStop: true } : undefined);
  }
  exposeEmit(id: SessionId, event: DriverEvent): void {
    this.emit(id, event);
  }
}

const dummyLaunchFiles = async (): Promise<LaunchFiles> => ({
  promptFile: "/tmp/prompt.md",
  settingsFile: "/tmp/settings.json",
  fingerprint: "fp",
  env: {},
});

function makeMemoryStore(initial?: Partial<AgentSessionRow>) {
  const rows = new Map<SessionId, AgentSessionRow>();
  const baseRow: AgentSessionRow = {
    id: 1,
    vendor: "claude",
    vendorSessionId: "sess-1",
    role: "worker",
    pmId: 1,
    workerId: 1,
    conversationId: 1,
    generation: 1,
    model: "claude-sonnet-4-6",
    effort: "medium",
    cwd: process.cwd(),
    addDirs: [],
    status: "idle",
    pid: null,
    hasCompletedTurn: false,
    personaRevision: 1,
    usage: { ...EMPTY_TOKEN_USAGE },
    rateLimit: null,
    lastEventAt: 1000,
    createdAt: 1000,
    updatedAt: 1000,
    ...initial,
  };
  rows.set(baseRow.id, baseRow);
  return {
    rows,
    store: {
      get: (id: SessionId) => rows.get(id) ?? null,
      update: (id: SessionId, patch: AgentSessionPatch) => {
        const cur = rows.get(id) ?? baseRow;
        const next = { ...cur, ...patch };
        rows.set(id, next);
        return next;
      },
      listWithProcess: () => [...rows.values()].filter((r) => r.pid !== null),
    },
  };
}

describe("base-driver 纯函数与队列合并", () => {
  it("entryParts 与 flatEntryText：正确处理 resend 说明与调用方前缀", () => {
    const normal: PendingEntry = { messageIds: [1], source: "user", text: "你好", prefixes: ["【标签】"], resend: false };
    expect(entryParts(normal)).toEqual({ prefixes: ["【标签】"], text: "你好" });
    expect(flatEntryText(normal)).toBe("【标签】\n你好");

    const resent: PendingEntry = { ...normal, resend: true };
    expect(entryParts(resent)).toEqual({ prefixes: [RESEND_NOTE, "【标签】"], text: "你好" });
    expect(flatEntryText(resent)).toBe(`${RESEND_NOTE}\n\n【标签】\n你好`);
  });

  it("takePendingBatch：多条用户消息合并、命令拆分、用户优先于系统消息", () => {
    const isCmd = (t: string) => t.startsWith("/");
    const pending: PendingEntry[] = [
      { messageIds: [1], source: "system", text: "系统通知", prefixes: [], resend: false },
      { messageIds: [2], source: "user", text: "第一句", prefixes: [], resend: false },
      { messageIds: [3], source: "user", text: "第二句", prefixes: [], resend: false },
      { messageIds: [4], source: "user", text: "/compact", prefixes: [], resend: false },
      { messageIds: [5], source: "user", text: "第三句", prefixes: [], resend: false },
    ];

    // 1. 先合并第一条命令前的用户消息（2, 3）
    const step1 = takePendingBatch(pending, isCmd)!;
    expect(step1.taken.messageIds).toEqual([2, 3]);
    expect(step1.taken.command).toBe(false);
    expect(step1.taken.source).toBe("user");
    expect(step1.taken.body.prefixes[0]).toContain("【用户连发了 2 条】");
    expect(step1.taken.body.text).toBe("2. 第二句");

    // 2. 接着单独取出命令（4）
    const step2 = takePendingBatch(step1.remaining, isCmd)!;
    expect(step2.taken.messageIds).toEqual([4]);
    expect(step2.taken.command).toBe(true);
    expect(step2.taken.body.text).toBe("/compact");

    // 3. 再取出命令后的用户消息（5）
    const step3 = takePendingBatch(step2.remaining, isCmd)!;
    expect(step3.taken.messageIds).toEqual([5]);
    expect(step3.taken.command).toBe(false);

    // 4. 用户消息取空后才取系统消息（1）
    const step4 = takePendingBatch(step3.remaining, isCmd)!;
    expect(step4.taken.messageIds).toEqual([1]);
    expect(step4.taken.source).toBe("system");
    expect(step4.remaining).toEqual([]);
  });

  it("launchChanged 与 within：检测启动快照差异及超时竞速", async () => {
    const snap = { fingerprint: "fp1", cwd: "/a", addDirs: ["/b"], model: "m1", effort: "high" };
    const { store } = makeMemoryStore({ cwd: "/a", addDirs: ["/b"], model: "m1", effort: "high" });
    const row = store.get(1)!;
    expect(launchChanged(snap, row, "fp1")).toBe(false);
    expect(launchChanged(snap, row, "fp2")).toBe(true);
    expect(launchChanged(snap, { ...row, model: "m2" }, "fp1")).toBe(true);
    expect(launchChanged(snap, { ...row, addDirs: ["/b", "/c"] }, "fp1")).toBe(true);

    expect(await within(Promise.resolve("ok"), 100)).toBe("done");
    expect(await within(new Promise((r) => setTimeout(r, 200)), 20)).toBe("timeout");
  });
});

describe("BaseSessionDriver 公共状态机", () => {
  it.each([
    { trigger: "stdin", reason: "crash", exitCode: 0, signal: null },
    { trigger: "signal", reason: "crash", exitCode: null, signal: "SIGTERM" },
    { trigger: "shutdown", reason: "shutdown", exitCode: 0, signal: null },
    { trigger: "timeout", reason: "shutdown", exitCode: null, signal: "SIGKILL" },
  ])("settles fake exits in memory on $trigger", async ({ trigger, reason, exitCode, signal }) => {
    const { store, rows } = makeMemoryStore();
    const events: DriverEvent[] = [];
    const driver = new DummyDriver({ store, prepareLaunch: dummyLaunchFiles, autoExitOnStdinEnd: trigger !== "timeout", shutdownGraceMs: 0 });
    driver.onEvent((_id, event) => events.push(event));
    await driver.start(1);
    const { child, exited } = driver.exposeState(1).proc!;
    expect(rows.get(1)?.pid).toBe(child.pid);

    if (trigger === "stdin" || trigger === "signal") {
      assert("main" in child);
      if (trigger === "signal") child.signal("SIGTERM");
      child.stdin.end();
      await exited;
    }
    await driver.shutdown();

    expect(child.stdin.writableEnded).toBe(true);
    expect(events.filter((e) => e.type === "session.exited")).toMatchObject([{ reason, exitCode, signal }]);
    expect(driver.exposeState(1).proc).toBeNull();
    expect(rows.get(1)?.pid).toBeNull();
  });

  it("首次轮次前缀组装与 dropBatch 回退：恢复、崩溃、重启、后台任务被杀、换代开场与性格设定说明", () => {
    let preambleRestored = false;
    let personaRestored = false;
    const { store } = makeMemoryStore({ personaRevision: 1 });
    const driver = new DummyDriver({
      store,
      prepareLaunch: dummyLaunchFiles,
      sessionPreamble: () => "【换代说明】",
      personaNote: () => ({ revision: 2, note: "【性格更新】" }),
    });

    const st = driver.exposeState(1);
    st.recoveryNote = true;
    st.crashNote = true;
    st.relaunchNote = RELAUNCH_NOTE;
    st.killedNote = backgroundTasksKilledNote("relaunch", ["sleep 10"]);
    st.pending.push({ messageIds: [10], source: "user", text: "干活", prefixes: ["【用户前缀】"], resend: false });

    const batch = driver.exposeTakeBatch(1)!;
    expect(batch.prefixes).toEqual([
      "【换代说明】",
      RESTART_RECOVERY_NOTE,
      CRASH_RECOVERY_NOTE,
      RELAUNCH_NOTE,
      backgroundTasksKilledNote("relaunch", ["sleep 10"]),
      "【性格更新】",
      "【用户前缀】",
    ]);
    expect(st.recoveryNote).toBe(false);
    expect(st.crashNote).toBe(false);
    expect(st.relaunchNote).toBeNull();
    expect(st.killedNote).toBeNull();
    expect(st.preambleTaken).toBe(true);
    expect(st.personaSeen).toBe(2);

    // 钩住 restore 验证回退
    const origPreambleRestore = batch.notes.preamble!.restore;
    batch.notes.preamble!.restore = () => {
      preambleRestored = true;
      origPreambleRestore();
    };
    const origPersonaRestore = batch.notes.persona!.restore;
    batch.notes.persona!.restore = () => {
      personaRestored = true;
      origPersonaRestore();
    };

    driver.exposeDropBatch(1, batch);
    expect(st.recoveryNote).toBe(true);
    expect(st.crashNote).toBe(true);
    expect(st.relaunchNote).toBe(RELAUNCH_NOTE);
    expect(st.killedNote).toBe(backgroundTasksKilledNote("relaunch", ["sleep 10"]));
    expect(preambleRestored).toBe(true);
    expect(personaRestored).toBe(true);
    expect(st.preambleTaken).toBe(false);
    expect(st.personaSeen).toBe(1);
  });

  it("takeNotesPrefixes 将本轮合并后的用户正文、其他前缀与投递后缀预留字节传给 sessionPreamble", () => {
    const received: Array<SessionPreambleOptions | undefined> = [];
    const { store } = makeMemoryStore({ personaRevision: 1 });
    const driver = new DummyDriver({
      store,
      prepareLaunch: dummyLaunchFiles,
      sessionPreamble: (_id, opts) => {
        received.push(opts);
        return "【预算内开场】";
      },
      personaNote: () => ({ revision: 2, note: "【性格更新】" }),
    });

    const st = driver.exposeState(1);
    const bodyText = "最".repeat(4_000);
    st.pending.push({ messageIds: [11], source: "user", text: bodyText, prefixes: ["【用户前缀】"], resend: false });

    const batch = driver.exposeTakeBatch(1)!;
    expect(batch.prefixes[0]).toBe("【预算内开场】");
    expect(received).toHaveLength(1);
    expect(received[0]?.reservedBytes).toBeGreaterThanOrEqual(
      Buffer.byteLength(bodyText, "utf8") +
        Buffer.byteLength("【性格更新】", "utf8") +
        Buffer.byteLength("【用户前缀】", "utf8") +
        HANDOVER_DELIVERY_SUFFIX_RESERVE_BYTES,
    );
  });

  it("首轮 sessionPreamble 因预算不足返回 null 时仍占住首轮开场窗口并在 dropBatch 时可回退", () => {
    let calls = 0;
    const { store } = makeMemoryStore({ personaRevision: 1 });
    const driver = new DummyDriver({
      store,
      prepareLaunch: dummyLaunchFiles,
      sessionPreamble: () => {
        calls += 1;
        return calls === 1 ? null : "【不该在第 2 轮中途补发】";
      },
    });

    const st = driver.exposeState(1);
    st.pending.push({ messageIds: [21], source: "user", text: "超长首轮消息", prefixes: [], resend: false });
    const batch1 = driver.exposeTakeBatch(1)!;
    expect(batch1.prefixes).toEqual([]);
    expect(batch1.notes.preamble).not.toBeNull();
    expect(batch1.notes.preamble?.note).toBeNull();
    expect(st.preambleTaken).toBe(true);

    // A pipelined Turn 2 must not re-fetch sessionPreamble while Turn 1 holds the opening window.
    st.pending.push({ messageIds: [22], source: "user", text: "短二轮", prefixes: [], resend: false });
    const batch2 = driver.exposeTakeBatch(1)!;
    expect(batch2.prefixes).toEqual([]);
    expect(calls).toBe(1);

    // Dropping Turn 1 (e.g. startup crash) restores preambleTaken so a retry can request it again.
    driver.exposeDropBatch(1, batch1);
    expect(st.preambleTaken).toBe(false);
  });

  it("停止与未取走批次结算：用户消息标 message.cancelled，系统消息标 message.requeued 并从 written 移除", () => {
    const { store } = makeMemoryStore();
    const events: DriverEvent[] = [];
    const driver = new DummyDriver({
      store,
      prepareLaunch: dummyLaunchFiles,
    });
    driver.onEvent((_id, ev) => events.push(ev));

    const st = driver.exposeState(1);
    st.written.add(101);
    st.written.add(102);

    const batches: DummyBatch[] = [
      { messageIds: [101], text: "u", prefixes: [], notes: NO_NOTES, delivered: true, processing: false, source: "user" },
      { messageIds: [102], text: "s", prefixes: [], notes: NO_NOTES, delivered: true, processing: false, source: "system" },
    ];

    driver.exposeReleaseUntaken(1, batches, true, 5000);
    expect(events).toEqual([
      { type: "message.cancelled", messageIds: [101], reason: "stop", at: 5000 },
      { type: "message.requeued", messageIds: [102], at: 5000 },
    ]);
    expect(st.written.has(101)).toBe(true);
    expect(st.written.has(102)).toBe(false);
  });

  it("用量实时节流上报：USAGE_THROTTLE_MS 内合并推送，flushUsage 立即落库", () => {
    vi.useFakeTimers();
    try {
      const { store, rows } = makeMemoryStore();
      const driver = new DummyDriver({
        store,
        prepareLaunch: dummyLaunchFiles,
      });

      driver.exposePushUsage(1, 100);
      expect(rows.get(1)!.usage.input).toBe(100);

      // 同一节流窗口内连续推送，不会立即写库，到点写入最新值
      driver.exposePushUsage(1, 200);
      driver.exposePushUsage(1, 350);
      expect(rows.get(1)!.usage.input).toBe(100);

      vi.advanceTimersByTime(USAGE_THROTTLE_MS);
      expect(rows.get(1)!.usage.input).toBe(350);
    } finally {
      vi.useRealTimers();
    }
  });

  it("后台任务跟踪与空闲关闭延长、停止时清理", async () => {
    const { store } = makeMemoryStore();
    const events: DriverEvent[] = [];
    const driver = new DummyDriver({
      store,
      idleCloseMs: 60,
      backgroundHoldMaxMs: 400,
      interruptGraceMs: 30,
      prepareLaunch: dummyLaunchFiles,
    });
    driver.onEvent((_id, ev) => events.push(ev));

    await driver.start(1);
    expect(driver.isRunning(1)).toBe(true);

    // 注入后台任务：发射 background.changed，且超过 idleCloseMs 仍不关闭
    driver.exposeBackgroundChanged(1, [{ task_id: "bg-1", description: "后台构建" }]);
    expect(events.filter((e) => e.type === "background.changed")).toMatchObject([{ type: "background.changed", count: 1 }]);

    await new Promise((r) => setTimeout(r, 120));
    expect(driver.isRunning(1)).toBe(true);

    // 空闲但只剩后台任务时调用 interrupt()：立即关闭进程并记录 stopped 说明
    await driver.interrupt(1);
    expect(driver.isRunning(1)).toBe(false);
    expect(driver.exposeState(1).killedNote).toBe(backgroundTasksKilledNote("stopped", ["后台构建"]));
  });

  it("驱动健康状态报错（reportError / markHealthy）与监听者异常隔离", () => {
    const { store } = makeMemoryStore();
    const events: DriverEvent[] = [];
    const driver = new DummyDriver({
      store,
      prepareLaunch: dummyLaunchFiles,
    });

    expect(driver.getHealth(1)).toEqual({ healthy: true, lastError: null });

    driver.exposeReportError(1, "boom");
    const healthAfterErr = driver.getHealth(1);
    expect(healthAfterErr.healthy).toBe(false);
    expect(healthAfterErr.lastError).toMatchObject({
      type: "driver.error",
      code: "internal_error",
      message: "internal_error: boom",
    });

    driver.exposeMarkHealthy(1);
    expect(driver.getHealth(1).healthy).toBe(true);
    expect(driver.getHealth(1).lastError).toMatchObject({ code: "internal_error" });

    // 监听者抛错时隔离为 internal_error 事件，不向外抛出
    driver.onEvent((_id, ev) => {
      events.push(ev);
      if (ev.type === "turn.started") throw new Error("listener crashed");
    });
    expect(() => driver.exposeEmit(1, { type: "turn.started", at: 123 })).not.toThrow();
    expect(events.map((e) => e.type)).toEqual(["turn.started", "driver.error"]);
  });

  it("isBusy / markEnding / onSessionQuiescent：冷启动和投递准备期间占忙，结束后回调，markEnding 立即丢弃排队消息", async () => {
    const { store } = makeMemoryStore();
    const quiescent: SessionId[] = [];
    let releasePrepare!: () => void;
    let enteredPrepare!: () => void;
    const prepareGate = new Promise<void>((r) => (releasePrepare = r));
    const prepareEntered = new Promise<void>((r) => (enteredPrepare = r));
    let calls = 0;

    const driver = new DummyDriver({
      store,
      interruptGraceMs: 30,
      onSessionQuiescent: (id) => quiescent.push(id),
      prepareLaunch: async () => {
        calls++;
        if (calls === 1) {
          enteredPrepare();
          await prepareGate;
        }
        return dummyLaunchFiles();
      },
    });

    expect(driver.isBusy(1)).toBe(false);
    const starting = driver.start(1);
    await prepareEntered;
    expect(driver.isBusy(1)).toBe(true);
    expect(quiescent).toEqual([]);

    releasePrepare();
    await starting;
    expect(driver.isBusy(1)).toBe(false);
    expect(quiescent).toEqual([1]);

    // markEnding synchronously marks ended and clears st.pending so later send throws session_ended.
    const st = driver.exposeState(1);
    st.pending.push({ messageIds: [99], source: "user", text: "queued", prefixes: [], resend: false });
    driver.markEnding(1);
    expect(st.ended).toBe(true);
    expect(st.pending).toEqual([]);
    await expect(driver.send(1, { messageIds: [100], source: "user", text: "late" })).rejects.toThrow(/session_ended/);
    await driver.end(1);
  });

  it("acceptance S2/S11: formatStartupExitDetail returns actionable nested macOS sandbox message for exit 71 sandbox_apply and standard message otherwise", () => {
    expect(
      formatStartupExitDetail({
        vendorLabel: "agy",
        phase: "init",
        exitCode: 71,
        signal: null,
        stderr: "sandbox-exec: sandbox_apply: Operation not permitted\n",
      }),
    ).toBe(MACOS_NESTED_SANDBOX_MESSAGE);

    expect(
      formatStartupExitDetail({
        vendorLabel: "claude",
        phase: "system/init",
        exitCode: 71,
        signal: null,
        stderr: "unrelated os error",
      }),
    ).toBe("claude exited before system/init (exit code 71): unrelated os error");
  });

  it("classifyStartupDriverError, shouldRetireProcessAfterTurn, and closingExitReason classify auth/403 vs retryable errors", () => {
    expect(closingExitReason("auth_refresh")).toBe("idle");
    expect(closingExitReason(null)).toBe("crash");
    expect(closingExitReason(null, "interrupt")).toBe("interrupt");

    const auth401 = classifyStartupDriverError("agy", "agy exited before init: HTTP 401 unauthorized");
    expect(auth401.code).toBe("auth_failed");
    expect(auth401.retryable).toBe(false);

    const blocked403 = classifyStartupDriverError("agy", "agy exited before init: 403 PERMISSION_DENIED");
    expect(blocked403.code).toBe("auth_failed");
    expect(blocked403.retryable).toBe(false);

    const quota429 = classifyStartupDriverError("claude", "claude exited before system/init (exit code 1): HTTP 429 rate_limit_error");
    expect(quota429.code).toBe("quota_exceeded");
    expect(quota429.retryable).toBe(false);
    expect(describeFailure(quota429.message, { vendor: "claude" }).kind).toBe("quota");

    const sandbox = classifyStartupDriverError("claude", "sandbox-exec: sandbox_apply: Operation not permitted");
    expect(sandbox.code).toBe("spawn_failed");
    expect(sandbox.retryable).toBe(true);

    const bwrapPerm = classifyStartupDriverError("claude", "bwrap: setting up uid map: Permission denied");
    expect(bwrapPerm.code).toBe("spawn_failed");
    expect(bwrapPerm.retryable).toBe(true);

    expect(shouldRetireProcessAfterTurn("agy", { subtype: "account_blocked", message: "403" })).toBe("account_blocked");
    expect(shouldRetireProcessAfterTurn("agy", { subtype: "auth_required", message: "expired" })).toBe("auth");
    expect(shouldRetireProcessAfterTurn("agy", { subtype: "quota_exceeded", message: "limit" })).toBe("quota");
    expect(shouldRetireProcessAfterTurn("agy", { subtype: "session_poisoned", message: "invalid signature" })).toBe("session_poisoned");
    expect(shouldRetireProcessAfterTurn("agy", { subtype: "error_during_execution", message: "HTTP 403 Forbidden" })).toBe("account_blocked");
    expect(shouldRetireProcessAfterTurn("agy", { subtype: "error_during_execution", message: "529 Overloaded" })).toBeNull();
  });

  it("switches healthy idle process on credentialRevision change without RELAUNCH_NOTE and keeps steady-state warm reuse on tool 403", async () => {
    const { store } = makeMemoryStore();
    let rev = "rev-account-a";
    const onCredentialChanged = vi.fn();
    const events: DriverEvent[] = [];
    const driver = new DummyDriver({
      store,
      autoExitOnStdinEnd: true,
      prepareLaunch: dummyLaunchFiles,
      credentialRevision: async () => rev,
      onCredentialChanged,
    });
    driver.onEvent((_id, ev) => events.push(ev));

    // Turn 1 succeeds on account A and even sees a 403 inside a normal tool output without retiring.
    await driver.send(1, { messageIds: [1], source: "user", text: "turn 1" });
    const pid1 = driver.exposeState(1).proc!.child.pid;
    driver.exposeEmit(1, {
      type: "agent.tool_result",
      toolUseIds: ["t1"],
      outputs: { t1: "fatal: unable to access repo: The requested URL returned error: 403 Forbidden" },
      at: Date.now(),
    });
    driver.exposeFinishTurn(1, { ok: true });
    expect(driver.exposeState(1).proc?.child.pid).toBe(pid1);

    // Steady-state Turn 2 (same credentialRevision) reuses the warm PID.
    await driver.send(1, { messageIds: [2], source: "user", text: "turn 2" });
    expect(driver.exposeState(1).proc?.child.pid).toBe(pid1);
    driver.exposeFinishTurn(1, { ok: true });
    expect(onCredentialChanged).not.toHaveBeenCalled();

    // External healthy account switch changes credentialRevision -> Turn 3 retires old PID cleanly without RELAUNCH_NOTE.
    rev = "rev-account-b";
    await driver.send(1, { messageIds: [3], source: "user", text: "turn 3" });
    const pid2 = driver.exposeState(1).proc!.child.pid;
    expect(pid2).not.toBe(pid1);
    expect(onCredentialChanged).toHaveBeenCalledTimes(1);
    const turn3Batch = driver.writtenBatches.at(-1)!;
    expect(turn3Batch.notes.relaunch).toBeNull();
    expect(turn3Batch.prefixes.some((p) => p.includes(RELAUNCH_NOTE))).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: "session.exited", reason: "idle" }));

    driver.exposeFinishTurn(1, { ok: true });
    await driver.shutdown();
  });

  it("isolates busy vs idle sessions on invalidateVendorAuth and retires failed turns immediately after the turn or the turn following a background drain", async () => {
    const { rows, store } = makeMemoryStore({ id: 1 });
    rows.set(2, { ...rows.get(1)!, id: 2, vendorSessionId: "sess-2" });
    const driver = new DummyDriver({
      store,
      autoExitOnStdinEnd: true,
      idleCloseMs: 600_000,
      prepareLaunch: dummyLaunchFiles,
      credentialRevision: async () => "rev-1",
    });

    // Session 1 stays busy mid-turn; Session 2 finishes Turn 1 and sits idle.
    await driver.send(1, { messageIds: [1], source: "user", text: "busy work" });
    await driver.send(2, { messageIds: [2], source: "user", text: "idle work" });
    const pid1 = driver.exposeState(1).proc!.child.pid;
    const pid2 = driver.exposeState(2).proc!.child.pid;
    driver.exposeFinishTurn(2, { ok: true });
    expect(driver.isRunning(2)).toBe(true);

    // Other vendor invalidation is ignored.
    driver.invalidateVendorAuth("codex");
    expect(driver.isRunning(2)).toBe(true);

    // Target vendor invalidation closes idle Session 2 immediately, leaving busy Session 1 untouched.
    const proc2Exited = driver.exposeState(2).proc!.exited;
    driver.invalidateVendorAuth("claude");
    await proc2Exited;
    expect(driver.exposeState(2).proc).toBeNull();
    expect(driver.exposeState(1).proc?.child.pid).toBe(pid1);

    // When Session 1 finishes its turn, stale authEpoch retires it immediately instead of waiting 10 min.
    const proc1Exited = driver.exposeState(1).proc!.exited;
    driver.exposeFinishTurn(1, { ok: true });
    await proc1Exited;
    expect(driver.exposeState(1).proc).toBeNull();

    // Next turn on Session 1 spawns a brand-new PID.
    await driver.send(1, { messageIds: [3], source: "user", text: "after switch" });
    const pid1Next = driver.exposeState(1).proc!.child.pid;
    expect(pid1Next).not.toBe(pid1);
    expect(pid1Next).not.toBe(pid2);

    // Failure turn with active background task defers retirement past the drain, because the vendor may start its own turn right after it.
    driver.exposeBackgroundChanged(1, [{ task_id: "bg-1", description: "server", started_at: Date.now() }]);
    driver.exposeFinishTurn(1, { ok: false, error: { subtype: "account_blocked", message: "HTTP 403 PERMISSION_DENIED" } });
    expect(driver.exposeState(1).proc?.retireReason).toBe("account_blocked");
    expect(driver.exposeState(1).proc?.closing).toBeNull();

    const retiredExited = driver.exposeState(1).proc!.exited;
    driver.exposeBackgroundChanged(1, []);
    expect(driver.exposeState(1).proc?.closing).toBeNull();
    driver.exposeFinishTurn(1, { ok: true });
    await retiredExited;
    expect(driver.exposeState(1).proc).toBeNull();

    await driver.shutdown();
  });

  it("rechecks authEpoch and retireReason after await prepareLaunch in deliverNext before reusing an idle process", async () => {
    const { store } = makeMemoryStore();
    let prepareCall = 0;
    let enteredSecondPrepare!: () => void;
    const secondPrepareEntered = new Promise<void>((r) => (enteredSecondPrepare = r));
    let releaseSecondPrepare!: () => void;
    const secondPrepareGate = new Promise<void>((r) => (releaseSecondPrepare = r));

    const driver = new DummyDriver({
      store,
      autoExitOnStdinEnd: true,
      prepareLaunch: async () => {
        prepareCall += 1;
        if (prepareCall === 2) {
          enteredSecondPrepare();
          await secondPrepareGate;
        }
        return dummyLaunchFiles();
      },
    });

    await driver.send(1, { messageIds: [1], source: "user", text: "turn 1" });
    const pid1 = driver.exposeState(1).proc!.child.pid;
    driver.exposeFinishTurn(1, { ok: true });

    // Start Turn 2; while deliverNext awaits prepareLaunch, invalidateVendorAuth bumps authEpoch.
    const send2 = driver.send(1, { messageIds: [2], source: "user", text: "turn 2" });
    await secondPrepareEntered;
    driver.invalidateVendorAuth("claude");
    releaseSecondPrepare();
    await send2;

    const pid2 = driver.exposeState(1).proc!.child.pid;
    expect(pid2).not.toBe(pid1);
    const turn2Batch = driver.writtenBatches.at(-1)!;
    expect(turn2Batch.notes.relaunch).toBeNull();
    expect(turn2Batch.prefixes.some((p) => p.includes(RELAUNCH_NOTE))).toBe(false);

    driver.exposeFinishTurn(1, { ok: true });
    await driver.shutdown();
  });

  it("steerNotice 前缀组装与 dropBatch 回退：携带打断工具清单并在回退时恢复，停止时清空", () => {
    const { store } = makeMemoryStore();
    const driver = new DummyDriver({
      store,
      prepareLaunch: dummyLaunchFiles,
    });

    const st = driver.exposeState(1);
    st.steerNotice = { tools: ["aws login"] };
    st.pending.push({ messageIds: [12], source: "user", text: "改做 B", prefixes: [], resend: false });

    const batch = driver.exposeTakeBatch(1)!;
    expect(batch.prefixes.some((p) => p.includes("aws login") && p.includes("重新启动"))).toBe(true);
    expect(st.steerNotice).toBeNull();

    driver.exposeDropBatch(1, batch);
    expect(st.steerNotice).toEqual({ tools: ["aws login"] });

    st.pending.push({ messageIds: [13], source: "user", text: "改做 C", prefixes: [], resend: false });
    const stoppedBatch = driver.exposeTakeBatch(1)!;
    expect(stoppedBatch.prefixes.some((p) => p.includes("aws login"))).toBe(true);
    st.stopRequested = true;
    expect(driver.exposeConsumeStoppedBatch(1, stoppedBatch)).toBe(true);
    expect(st.steerNotice).toBeNull();

    st.steerNotice = { tools: [] };
    st.pending.push({ messageIds: [14], source: "user", text: "改做 D", prefixes: [], resend: false });
    const plainBatch = driver.exposeTakeBatch(1)!;
    expect(plainBatch.prefixes).toContain(STEER_INTERRUPT_NOTE);
    expect(st.steerNotice).toBeNull();
  });

  it("#2616: afterTurn({ afterUserStop: true }) 清空残余 user 排队并发出 message.cancelled，同时保留 system 消息", async () => {
    const { store } = makeMemoryStore();
    const events: DriverEvent[] = [];
    const driver = new DummyDriver({
      store,
      prepareLaunch: dummyLaunchFiles,
      shutdownGraceMs: 0,
    });
    driver.onEvent((_id, ev) => events.push(ev));

    await driver.send(1, { messageIds: [1], source: "user", text: "第一轮" });
    const st = driver.exposeState(1);
    st.pending.push(
      { messageIds: [2], source: "user", text: "旧排队消息", prefixes: [], resend: false },
      { messageIds: [3], source: "system", text: "系统通知", prefixes: [], resend: false },
    );

    driver.exposeFinishTurn(1, { ok: false, interrupted: true, afterUserStop: true });
    await vi.waitFor(() => expect(driver.writtenBatches.map((b) => b.messageIds)).toContainEqual([3]));

    expect(events).toContainEqual(expect.objectContaining({ type: "message.cancelled", messageIds: [2] }));
    expect(driver.writtenBatches.map((b) => b.messageIds)).not.toContainEqual([2]);
    expect(driver.writtenBatches.map((b) => b.messageIds)).toEqual([[1], [3]]);

    driver.exposeFinishTurn(1, { ok: true });
    await driver.shutdown();
  });

  it("afterTurn({ afterUserStop: true }) 保留本轮 stop 之后新发的消息，仅取消 stop 前残余排队，二次 stop 时再取消", async () => {
    const { store } = makeMemoryStore();
    const events: DriverEvent[] = [];
    const driver = new DummyDriver({
      store,
      prepareLaunch: dummyLaunchFiles,
      shutdownGraceMs: 100,
    });
    driver.onEvent((_id, ev) => events.push(ev));

    await driver.send(1, { messageIds: [1], source: "user", text: "第一轮" });
    const st = driver.exposeState(1);
    const stopping = driver.interrupt(1);
    await expect(driver.send(1, { messageIds: [2], source: "user", text: "stop 后新发" })).resolves.toEqual({ kind: "queued" });
    st.pending.push({ messageIds: [3], source: "user", text: "stop 前残留", prefixes: [], resend: false });

    driver.exposeFinishTurn(1, { ok: false, interrupted: true, afterUserStop: true });
    await stopping;
    await vi.waitFor(() => expect(driver.writtenBatches.map((b) => b.messageIds)).toContainEqual([2]));

    expect(events).toContainEqual(expect.objectContaining({ type: "message.cancelled", messageIds: [3] }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: "message.cancelled", messageIds: [2] }));

    const stopping2 = driver.interrupt(1);
    await expect(driver.send(1, { messageIds: [4], source: "user", text: "第一次 stop 后新发" })).resolves.toEqual({ kind: "queued" });
    const stopping3 = driver.interrupt(1);
    expect(events).toContainEqual(expect.objectContaining({ type: "message.cancelled", messageIds: [4] }));

    driver.exposeFinishTurn(1, { ok: false, interrupted: true, afterUserStop: true });
    await Promise.all([stopping2, stopping3]);
    await driver.shutdown();
  });

  it("acquireSessionExclusive：忙碌/后台任务/重入返回 null，空闲时优雅关闭常驻进程并等待退出，租约期间阻塞 start/end 并在释放后唤醒", async () => {
    const { store } = makeMemoryStore();
    const driver = new DummyDriver({
      store,
      autoExitOnStdinEnd: true,
      idleCloseMs: 600_000,
      prepareLaunch: dummyLaunchFiles,
      shutdownGraceMs: 100,
    });

    await driver.send(1, { messageIds: [1], source: "user", text: "turn 1" });
    expect(await driver.acquireSessionExclusive(1)).toBeNull();
    expect(driver.isSessionExclusiveHeld(1)).toBe(false);

    driver.exposeBackgroundChanged(1, [{ task_id: "bg-1", description: "watcher", started_at: Date.now() }]);
    driver.exposeFinishTurn(1, { ok: true });
    expect(await driver.acquireSessionExclusive(1)).toBeNull();

    driver.exposeBackgroundChanged(1, []);
    const idleProc = driver.exposeState(1).proc!;
    expect(idleProc).not.toBeNull();

    const release = await driver.acquireSessionExclusive(1);
    expect(release).not.toBeNull();
    expect(driver.isSessionExclusiveHeld(1)).toBe(true);
    expect(driver.exposeState(1).proc).toBeNull();
    expect(await driver.acquireSessionExclusive(1)).toBeNull();

    let startResolved = false;
    const startWait = driver.start(1).then(() => { startResolved = true; });
    await Promise.resolve();
    expect(startResolved).toBe(false);

    release!();
    expect(driver.isSessionExclusiveHeld(1)).toBe(false);
    await startWait;
    expect(startResolved).toBe(true);
    expect(driver.exposeState(1).proc).not.toBeNull();

    const release2 = await driver.acquireSessionExclusive(1);
    expect(release2).not.toBeNull();
    let endResolved = false;
    const endWait = driver.end(1).then(() => { endResolved = true; });
    await Promise.resolve();
    expect(endResolved).toBe(false);
    release2!();
    await endWait;
    expect(endResolved).toBe(true);

    await driver.shutdown();
    expect(await driver.acquireSessionExclusive(1)).toBeNull();
  });
});

describe("PM group reminders through the shared delivery queue", () => {
  let f: ReturnType<typeof groupReceiptFixture>;
  beforeEach(() => { f = groupReceiptFixture(); });
  afterEach(() => f.close());

  function groupNotice(failure = false) {
    const id = f.finish(failure);
    f.db.run("UPDATE messages SET status='replied' WHERE session_id=? AND status='queued' AND id<? AND meta->>'event'='report'", f.pm.sessionId, id);
    f.advance(PM_NOTICE_IDLE_MS);
    return id;
  }

  function sendAction(id: number) {
    const action = listActions(f.db).find(a => a.type === "session.send" && a.params.messageId === id);
    if (action?.type !== "session.send") throw new Error("Missing send action");
    return action;
  }

  it.each([
    { failure: false, close: false }, { failure: false, close: true },
    { failure: true, close: false }, { failure: true, close: true },
  ])("checks the PM's actual input after launch (failure=$failure close=$close)", async ({ failure, close }) => {
    const { ledger, db, pm } = f;
    const id = groupNotice(failure);
    const action = sendAction(id);
    const promptFile = join(f.root, "prompt");
    writeFileSync(promptFile, "Check");
    const t = makeHarness({ driver: {
      canDeliverSystemMessage: canDeliverSystemMessage.bind(null, ledger), deliverySuffix: ledger.deliverySuffix,
      prepareLaunch: async () => {
        if (close) f.hub("group.set", { groupId: 1, status: "closed", requestId: "close" });
        return { promptFile, fingerprint: "", env: {} };
      },
    } });
    t.addSession({ id: pm.sessionId });
    const unsubscribe = t.driver.onEvent((sid, event) => ledger.applyDriverEvent(sid, event));
    try {
      const send = createSessionSendHandler({ driver: t.driver, ledger, sessions: createSessionStore(db), tokens: { revoke: vi.fn() }, now: f.now });
      await send(action);
      const expected = !close || failure;
      if (t.stdinTexts().length === 0) await t.driver.send(pm.sessionId, { source: "user", messageIds: [999], text: "CONTROL" });
      await t.waitFor("turn.ended");
      await ledger.settleDriverEvents();
      const received = t.stdinTexts();
      expect(received).toHaveLength(1);
      if (!expected) expect(received).toEqual(["CONTROL"]);
      expect(received.join("").split(hint)).toHaveLength(close ? 1 : 2);
      expect(received.join("").includes("TEST_CAUSE")).toBe(failure);
      expect(db.all("SELECT taken_at FROM turn_inputs WHERE message_id=? AND taken_at IS NOT NULL", id)).toHaveLength(Number(expected));
      expect(db.all("SELECT id FROM messages WHERE instr(text,?)", hint)).toEqual([]);
      expect(ledger.pendingCards(pm.pm.id)).toEqual([]);
      expect(ledger.getMessage(id)?.status).toBe(expected ? "replied" : "stopped");
      const next = f.restart();
      try { expect(next.recoverAfterRestart().resentMessageIds).not.toContain(id); } finally { next.close(); }
    } finally {
      unsubscribe();
      await t.cleanup();
    }
  });

  it("skips the old action and delivers the same notice with the new PM's opening brief", async () => {
    const { ledger, db, pm } = f;
    const id = groupNotice();
    const old = sendAction(id);
    ledger.renewSession(pm.pm.id);
    const { handoverId } = ledger.claimHandover()!;
    ledger.handoverForked(handoverId, { kind: "native", ref: { forker: "fake-native", handle: { forkId: "test" } } });
    ledger.handoverWritten(handoverId, { text: "BRIEF", usage: EMPTY_TOKEN_USAGE });
    const current = sendAction(id);
    expect(current.params.sessionId).not.toBe(old.params.sessionId);
    const t = makeHarness({ driver: {
      canDeliverSystemMessage: canDeliverSystemMessage.bind(null, ledger), deliverySuffix: ledger.deliverySuffix,
      sessionPreamble: (sid, options) => ledger.sessionPreamble(sid, options),
    } });
    t.addSession({ id: current.params.sessionId });
    const unsubscribe = t.driver.onEvent((sid, event) => ledger.applyDriverEvent(sid, event));
    try {
      const send = createSessionSendHandler({ driver: t.driver, ledger, sessions: createSessionStore(db), tokens: { revoke: vi.fn() }, now: f.now });
      expect(await send(old)).toMatchObject({ skipped: true });
      expect(ledger.getMessage(id)?.status).toBe("queued");
      await send(current);
      await t.waitFor("turn.ended");
      await ledger.settleDriverEvents();
      expect(t.stdinTexts()).toEqual([expect.stringContaining("BRIEF")]);
      expect(t.stdinTexts()[0]!.split(hint)).toHaveLength(2);
      expect(ledger.getMessage(id)?.status).toBe("replied");
    } finally {
      unsubscribe();
      await t.cleanup();
    }
  });

  it.each(["read error", "stale end"])("restores the opening brief and rider after a %s", async mode => {
    const id = f.finish();
    const { ledger, pm } = f;
    let fail = mode === "read error";
    const promptFile = join(f.root, "prompt");
    writeFileSync(promptFile, "Check");
    const t = makeHarness({ driver: {
      canDeliverSystemMessage: (sid, mid) => mid === 999 || canDeliverSystemMessage(ledger, sid, mid),
      prepareLaunch: async () => {
        if (mode === "stale end") f.hub("group.set", { groupId: 1, status: "closed", requestId: "close" });
        return { promptFile, fingerprint: "", env: {} };
      },
      deliverySuffix: (...args) => {
        if (fail) throw new Error("read failed");
        return ledger.deliverySuffix!(...args);
      },
      sessionPreamble: () => "BRIEF",
    } });
    t.addSession({ id: pm.sessionId });
    try {
      await t.driver.send(pm.sessionId, { source: "system", messageIds: [999], rider: true, text: "RIDER" });
      const input = { source: "system" as const, messageIds: [id], text: ledger.getMessage(id)!.text };
      if (fail) await expect(t.driver.send(pm.sessionId, input)).rejects.toThrow("read failed");
      else await t.driver.send(pm.sessionId, input);
      expect(t.of("message.delivered")).toEqual([]);
      expect(ledger.getMessage(id)?.status).toBe(fail ? "queued" : "stopped");
      fail = false;
      await t.driver.send(pm.sessionId, mode === "read error" ? input : { source: "user", messageIds: [998], text: "CONTROL" });
      await t.waitFor("turn.ended");
      expect(t.stdinTexts()).toHaveLength(1);
      const wire = t.stdinBlocks().flat().join("\n");
      for (const part of ["RIDER", "BRIEF"]) expect(wire.split(part)).toHaveLength(2);
      expect(wire.includes(hint)).toBe(mode === "read error");
      expect(wire.includes("CONTROL")).toBe(mode === "stale end");
    } finally { await t.cleanup(); }
  });

  it.each([false, true])("rechecks a busy PM's queue after reassignment (failure=%s)", async failure => {
    const id = f.finish(failure);
    const { ledger, pm } = f;
    const gate = join(f.root, "go");
    const t = makeHarness({
      script: { capabilities: [], turns: [{ steps: [{ text: "Running" }, { waitFile: gate }] }] },
      driver: { canDeliverSystemMessage: canDeliverSystemMessage.bind(null, ledger), deliverySuffix: ledger.deliverySuffix },
    });
    t.addSession({ id: pm.sessionId });
    try {
      await t.driver.send(pm.sessionId, { source: "user", messageIds: [998], text: "CONTROL" });
      await t.waitFor("agent.text");
      const send = (messageId: number) => t.driver.send(pm.sessionId, {
        source: "system", messageIds: [messageId], text: ledger.deliveryOf(ledger.getMessage(messageId)!).text,
      });
      expect((await send(id)).kind).toBe("queued");
      const next = f.hub("worker.start", { title: "Again", task: "Check", groupId: 1, requestId: "two", noWorktree: true }).data.worker;
      f.ledger.endWorkerConversation(next.workerConversationId);
      const fresh = f.db.get<{ id: number }>("SELECT id FROM messages WHERE dedupe_key='worker:2:ended'")!;
      await send(fresh.id);
      writeFileSync(gate, "");
      await t.waitFor("turn.ended", e => e.messageIds.includes(fresh.id));
      const wire = t.stdinTexts();
      expect(wire).toHaveLength(failure ? 3 : 2);
      expect(wire[0]).toContain("CONTROL");
      if (failure) expect(wire[1]).toContain("TEST_CAUSE");
      expect(wire.at(-1)).toContain(hint);
      expect(wire.join("").split(hint)).toHaveLength(2);
    } finally { await t.cleanup(); }
  });
});
