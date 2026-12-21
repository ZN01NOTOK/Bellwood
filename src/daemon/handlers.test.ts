import { describe, expect, it, vi } from "vitest";
import {
  deliveryParts,
  DriverError,
  QUEUED_RECHECK_MS,
  SessionTokenRevokedError,
  WORKER_FIRST_TURN_RECHECK_MS,
  type ActionRow,
  type AgentSessionRow,
  type DriverSendResult,
  type Message,
  type RateLimitInfo,
  type SetupOutcome,
  type WorktreeSyncTask,
  type WorktreeTask,
} from "../shared/index.ts";
import {
  createSessionEndHandler,
  createSessionSendHandler,
  createReviewObserver,
  createSessionStartHandler,
  createWorktreeCreateHandler,
  createWorktreeSyncHandler,
  endedOnRevokedTokens,
  type HandlerDeps,
} from "./handlers.ts";
import type { BranchTip, WorktreeSyncResult } from "./git/index.ts";
import type { SetupJob } from "./setup/index.ts";

const NOW = 1_800_000_000_000;

function message(patch: Partial<Message> = {}): Message {
  return {
    id: 7,
    conversationId: 1,
    sessionId: 1,
    workerId: null,
    sender: "user",
    kind: "text",
    text: "你好",
    meta: null,
    collapsed: false,
    dedupeKey: "client:1:a",
    status: "queued",
    failureReason: null,
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  };
}

function action<T extends "session.start" | "session.send" | "session.end" | "worktree.create" | "worktree.sync">(type: T, params: ActionRow<T>["params"]): ActionRow<T> {
  return { id: 1, type, dedupeKey: "k", params, status: "running", attempts: 0, nextAttemptAt: 0, lastError: null, createdAt: 0, updatedAt: 0 };
}

function deps(
  options: { message?: Message | null; send?: DriverSendResult | Error; rateLimit?: RateLimitInfo | null; waitsForFirstTurn?: boolean; waitsForHandover?: boolean; waitsForStop?: boolean } = {},
) {
  const send = vi.fn(async () => {
    if (options.send instanceof Error) throw options.send;
    return options.send ?? { kind: "written" as const };
  });
  const start = vi.fn(async () => {});
  const end = vi.fn(async () => {});
  // 默认的消息：driver.send 之后再读是已送达（驱动层写进去时同步出 message.delivered，账本当场改）
  const getMessage = vi.fn(() => (options.message === undefined ? message(send.mock.calls.length > 0 ? { status: "delivered" } : {}) : options.message));
  const onActionFailed = vi.fn();
  const refreshSessionState = vi.fn();
  const stopMessage = vi.fn();
  const revoke = vi.fn();
  const waitsForFirstTurn = vi.fn(() => options.waitsForFirstTurn ?? false);
  const waitsForHandover = vi.fn(() => options.waitsForHandover ?? false);
  const waitsForStop = vi.fn(() => options.waitsForStop ?? false);
  const d: HandlerDeps = {
    driver: { start, send, end },
    ledger: { waitsForTurnCompletion: () => false, waitsForStop, getMessage, onActionFailed, refreshSessionState, stopMessage, waitsForFirstTurn, waitsForHandover, deliveryOf: deliveryParts },
    sessions: { get: () => ({ rateLimit: options.rateLimit ?? null }) as AgentSessionRow },
    tokens: { revoke },
    now: () => NOW,
  };
  return { d, send, start, end, getMessage, onActionFailed, refreshSessionState, stopMessage, revoke, waitsForFirstTurn, waitsForHandover, waitsForStop };
}

const sendAction = (extra: { resend?: boolean } = {}) =>
  action("session.send", { sessionId: 1, messageId: 7, source: "user", ...extra });

describe("session.send 处理函数：带附件的消息", () => {
  const attachment = { id: "0123456789abcdef", name: "图.png", path: "/data/uploads/0123456789abcdef/图.png", size: 12, mime: "image/png" };

  it("发给 agent 的正文 = 用户写的字 + 附件的完整绝对路径", async () => {
    const { d, send } = deps({ message: message({ text: "看这张", meta: { attachments: [attachment] } }) });
    await createSessionSendHandler(d)(sendAction());
    const text = (send.mock.calls[0] as unknown as [number, { text: string }])[1].text;
    expect(text.startsWith("看这张\n\n")).toBe(true);
    expect(text).toContain(`- \`${attachment.path}\``);
  });

  it("只有文件：正文就是路径清单", async () => {
    const { d, send } = deps({ message: message({ text: "", meta: { attachments: [attachment] } }) });
    await createSessionSendHandler(d)(sendAction());
    const text = (send.mock.calls[0] as unknown as [number, { text: string }])[1].text;
    expect(text).toContain(attachment.path);
    expect(text.startsWith("\n")).toBe(false);
  });

  it("没有附件的消息（含 meta 是 null 的老消息）：原文不变", async () => {
    const { d, send } = deps({ message: message({ text: "你好" }) });
    await createSessionSendHandler(d)(sendAction());
    expect((send.mock.calls[0] as unknown as [number, { text: string }])[1].text).toBe("你好");
  });
});

describe("session.start 处理函数", () => {
  it("调 driver.start", async () => {
    const { d, start } = deps();
    expect(await createSessionStartHandler(d)(action("session.start", { sessionId: 3, generation: 1 }))).toEqual({ kind: "done" });
    expect(start).toHaveBeenCalledWith(3);
  });

  it("会话已经结束（session_ended）→ done，不抛给执行器（不计入 driver 的 health）", async () => {
    const { d, start } = deps();
    start.mockRejectedValueOnce(new DriverError("session_ended", "session 3 has been ended"));
    expect(await createSessionStartHandler(d)(action("session.start", { sessionId: 3, generation: 1 }))).toEqual({ kind: "done", skipped: true });
  });

  it("skips a late start for a Worker still waiting in its queue and starts it once released", async () => {
    const { d, start } = deps();
    let waiting = true;
    const handler = createSessionStartHandler({ ...d, ledger: { queueWaitingSession: (id: number) => id === 3 && waiting } });
    expect(await handler(action("session.start", { sessionId: 3, generation: 1 }))).toEqual({ kind: "done", skipped: true });
    expect(start).not.toHaveBeenCalled();
    waiting = false;
    expect(await handler(action("session.start", { sessionId: 3, generation: 1 }))).toEqual({ kind: "done" });
    expect(start).toHaveBeenCalledWith(3);
  });

  it("起不来的 DriverError 抛给执行器退避", async () => {
    const { d, start } = deps();
    start.mockRejectedValueOnce(new DriverError("claude_not_found", "claude: ENOENT"));
    await expect(createSessionStartHandler(d)(action("session.start", { sessionId: 3, generation: 1 }))).rejects.toThrow(/^claude_not_found/);
  });
});

describe("session.send 处理函数", () => {
  it("R1 Worker 还没开工、或者任务说明还没写进去（ledger.waitsForFirstTurn）：later，不调 driver.send，会话不会被拉起来", async () => {
    const { d, send, waitsForFirstTurn } = deps({ waitsForFirstTurn: true });
    expect(await createSessionSendHandler(d)(sendAction())).toEqual({ kind: "later", delayMs: WORKER_FIRST_TURN_RECHECK_MS, reason: "worker_not_started" });
    expect(waitsForFirstTurn).toHaveBeenCalledWith(1, 7);
    expect(send).not.toHaveBeenCalled();
  });

  it("项目经理在写交接、新会话的第一条还没发（ledger.waitsForHandover）：later，换代后再发给新会话", async () => {
    const { d, send, waitsForHandover } = deps({ waitsForHandover: true });
    expect(await createSessionSendHandler(d)(sendAction())).toEqual({ kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "handover" });
    expect(waitsForHandover).toHaveBeenCalledWith(7);
    expect(send).not.toHaveBeenCalled();
  });

  it("#2616: 会话正在停止中（ledger.waitsForStop）：返回 later session_stopping，不调用 driver.send", async () => {
    const { d, send, waitsForStop } = deps({ waitsForStop: true });
    expect(await createSessionSendHandler(d)(sendAction())).toEqual({ kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "session_stopping" });
    expect(waitsForStop).toHaveBeenCalledWith(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("方案 U1 interruptIfBusy：仅人工与 PM 新消息为 true，system、pm.wakeup、resend、recovery、rider 一律不传", async () => {
    for (const m of [
      message({ sender: "user", workerId: null }),
      message({ sender: "user", workerId: 3 }),
      message({ sender: "pm", workerId: 3 }),
    ]) {
      const { d, send } = deps({ message: m });
      await createSessionSendHandler(d)(sendAction());
      expect(send).toHaveBeenCalledWith(1, expect.objectContaining({ interruptIfBusy: true }));
    }

    for (const [m, act] of [
      [message({ sender: "system" }), action("session.send", { sessionId: 1, messageId: 7, source: "system" })],
      [message({ sender: "system", meta: { event: "pm.wakeup", source: "task_graph", ref: "r1" } }), sendAction()],
      [message({ status: "processing" }), sendAction({ resend: true })],
      [message({ status: "processing" }), action("session.send", { sessionId: 1, messageId: 7, source: "user", resend: true, recovery: true })],
      [message({ sender: "system", meta: { event: "checklist.reminder", sessionId: 1, uuid: "u1", toolUseId: "t1" } }), action("session.send", { sessionId: 1, messageId: 7, source: "system", rider: true })],
    ] as const) {
      const { d, send } = deps({ message: m });
      await createSessionSendHandler(d)(act);
      expect(send).toHaveBeenCalledTimes(1);
      expect((send.mock.calls[0] as unknown as [number, Record<string, unknown>])[1]).not.toHaveProperty("interruptIfBusy");
    }
  });

  it("读出消息文字，调 driver.send；写进去了 → done", async () => {
    const { d, send } = deps();
    expect(await createSessionSendHandler(d)(sendAction())).toEqual({ kind: "done" });
    expect(send).toHaveBeenCalledWith(1, { messageIds: [7], source: "user", text: "你好", interruptIfBusy: true });
  });

  it("Worker 对话里用户直接说的话：带【用户直接对你说】标签（prefixes，驱动层放在原文前面单独一块）；项目经理的话、项目经理对话里用户的话原样发", async () => {
    for (const [patch, extra] of [
      [{ workerId: 3, sender: "user" }, { prefixes: ["【用户直接对你说】"] }],
      [{ workerId: 3, sender: "pm" }, {}],
      [{ workerId: null, sender: "user" }, {}],
    ] as const) {
      const { d, send } = deps({ message: message(patch) });
      await createSessionSendHandler(d)(sendAction());
      expect(send).toHaveBeenCalledWith(1, { messageIds: [7], source: "user", text: "你好", interruptIfBusy: true, ...extra });
    }
  });

  it("重启后重发：resend 传过去（重发说明由驱动层加，这里不加标签）", async () => {
    const { d, send } = deps({ message: message({ status: "processing" }) });
    await createSessionSendHandler(d)(sendAction({ resend: true }));
    expect(send).toHaveBeenCalledWith(1, { messageIds: [7], source: "user", text: "你好", resend: true });
  });

  it("重启恢复的第一条：recovery 传过去（恢复说明由驱动层和这条写在同一行）", async () => {
    const { d, send } = deps();
    await createSessionSendHandler(d)(action("session.send", { sessionId: 1, messageId: 7, source: "user", resend: true, recovery: true }));
    expect(send).toHaveBeenCalledWith(1, { messageIds: [7], source: "user", text: "你好", resend: true, recovery: true });
  });

  it("会话正忙、在驱动层排队 → later，过一会儿再问", async () => {
    const { d } = deps({ send: { kind: "queued" } });
    expect(await createSessionSendHandler(d)(sendAction())).toEqual({ kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "session_busy" });
  });

  it("send 还没返回时这条被收回了（message.requeued，账本放回排队中、重新登记的 session.send 被这次在跑的吞掉）→ later，再发一次", async () => {
    const { d, getMessage } = deps();
    getMessage.mockReturnValueOnce(message()).mockReturnValueOnce(message({ status: "queued" }));
    expect(await createSessionSendHandler(d)(sendAction())).toEqual({ kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "requeued" });
    // 平常写进去了（账本已经是已送达、处理中）照旧 done
    for (const status of ["delivered", "processing", "cancelled"] as const) {
      const { d: d2, getMessage: get2 } = deps();
      get2.mockReturnValueOnce(message()).mockReturnValueOnce(message({ status }));
      expect(await createSessionSendHandler(d2)(sendAction())).toEqual({ kind: "done" });
    }
  });

  it("停止时被取消了（cancelled）→ done", async () => {
    const { d } = deps({ send: { kind: "cancelled" } });
    expect(await createSessionSendHandler(d)(sendAction())).toEqual({ kind: "done", skipped: true });
  });

  it("写入前校验没过 → done（驱动层已经出了 driver.error，账本标失败）", async () => {
    const { d } = deps({ send: { kind: "rejected" } });
    expect(await createSessionSendHandler(d)(sendAction())).toEqual({ kind: "done", skipped: true });
  });

  it("可重试的 DriverError 直接抛出去", async () => {
    const { d } = deps({ send: new DriverError("spawn_failed", "boom") });
    await expect(createSessionSendHandler(d)(sendAction())).rejects.toBeInstanceOf(DriverError);
  });

  it("真人主动发消息与项目经理 worker.send（sender pm）：即使旧 resetsAt 未到期也直接调 driver.send，不压着", async () => {
    const rateLimit = { status: "rejected", resetsAt: NOW / 1000 + 3600, windows: {} };
    for (const m of [
      message({ sender: "user", meta: null, text: "继续" }),
      message({ sender: "user", meta: { origin: { chatType: "p2p", chatId: "oc_1", openId: "ou_1", senderName: "张三" } }, text: "继续" }),
      message({ workerId: 3, sender: "pm", meta: null, text: "继续" }),
    ]) {
      const { d, send, getMessage } = deps({ rateLimit });
      getMessage.mockReturnValueOnce(m).mockReturnValueOnce({ ...m, status: "delivered" });
      expect(await createSessionSendHandler(d)(sendAction())).toEqual({ kind: "done" });
      expect(send).toHaveBeenCalledTimes(1);
    }
  });

  it("系统消息、账本代发唤醒、重启恢复与退避重试：额度用完时 later 到恢复之后，不调 driver", async () => {
    const resetsAt = NOW / 1000 + 60;
    const rateLimit = { status: "rejected", resetsAt, windows: {} };
    for (const [m, act] of [
      [message({ sender: "system", meta: { event: "trigger.fire", triggerId: 1, name: "早报", firedAt: 1 } }), action("session.send", { sessionId: 1, messageId: 7, source: "system" })],
      [message({ sender: "system", meta: { event: "pm.wakeup", source: "task_graph", ref: "test" } }), sendAction()],
      [message({ status: "processing" }), sendAction({ resend: true })],
      [message({ status: "processing" }), action("session.send", { sessionId: 1, messageId: 7, source: "user", resend: true, recovery: true })],
      [message(), { ...sendAction(), attempts: 1 }],
    ] as const) {
      const { d, send } = deps({ message: m, rateLimit });
      expect(await createSessionSendHandler(d)(act)).toEqual({ kind: "later", delayMs: 61_000, reason: "rate_limited" });
      expect(send).not.toHaveBeenCalled();
    }
  });

  it("自动唤醒在额度很久以后才恢复时：最多推迟 5 分钟再看", async () => {
    const { d } = deps({
      message: message({ sender: "system", meta: { event: "pm.wakeup", source: "task_graph", ref: "test" } }),
      rateLimit: { status: "rejected", resetsAt: NOW / 1000 + 3600, windows: {} },
    });
    expect(await createSessionSendHandler(d)(sendAction())).toMatchObject({ kind: "later", delayMs: 300_000, reason: "rate_limited" });
  });

  it("额度快用完（allowed_warning）、或者恢复时间已经过了：照常发", async () => {
    for (const rateLimit of [
      { status: "allowed_warning", resetsAt: NOW / 1000 + 60, windows: {} },
      { status: "rejected", resetsAt: NOW / 1000 - 1, windows: {} },
      { status: "rejected", resetsAt: null, windows: {} },
    ]) {
      const { d, send } = deps({ rateLimit });
      expect(await createSessionSendHandler(d)(sendAction())).toEqual({ kind: "done" });
      expect(send).toHaveBeenCalledTimes(1);
    }
  });

  it("PM 自身会话未记 rateLimit 但 observedQuota 标记该厂商/分桶限额时：系统唤醒同样退避，健康邻桶与真人主动发消息不受阻", async () => {
    const { createObservedQuotaStore } = await import("./quota/observed-quota.ts");
    const observedQuota = createObservedQuotaStore({ now: () => NOW });
    observedQuota.observeTurnError("agy", "429 third-party quota reached, resets in 90s", {
      model: "claude-opus-5-5",
      at: NOW,
    });
    const sysWake = message({ sender: "system", meta: { event: "pm.wakeup", source: "task_graph", ref: "r1" } });

    // Same bucket (agy + claude-sonnet-5-5 -> claude_gpt): system wakeup backs off 90s + 1s pad = 91_000ms.
    const { d: limitedDeps, send: limitedSend } = deps({ message: sysWake });
    limitedDeps.sessions = { get: () => ({ vendor: "agy", model: "claude-sonnet-5-5", rateLimit: null }) as AgentSessionRow };
    limitedDeps.observedQuota = observedQuota;
    expect(
      await createSessionSendHandler(limitedDeps)(action("session.send", { sessionId: 1, messageId: 7, source: "system" })),
    ).toEqual({ kind: "later", delayMs: 91_000, reason: "rate_limited" });
    expect(limitedSend).not.toHaveBeenCalled();

    // Human message on the same limited bucket still goes straight through.
    const humanMsg = message({ sender: "user", meta: null, text: "立刻试一下" });
    const { d: humanDeps, send: humanSend, getMessage } = deps();
    getMessage.mockReturnValueOnce(humanMsg).mockReturnValueOnce({ ...humanMsg, status: "delivered" });
    humanDeps.sessions = { get: () => ({ vendor: "agy", model: "claude-sonnet-5-5", rateLimit: null }) as AgentSessionRow };
    humanDeps.observedQuota = observedQuota;
    expect(await createSessionSendHandler(humanDeps)(sendAction())).toEqual({ kind: "done" });
    expect(humanSend).toHaveBeenCalledTimes(1);

    // Sibling healthy bucket on the same vendor (agy + gemini-4-neon -> gemini): system wakeup sends immediately!
    const { d: healthyDeps, send: healthySend, getMessage: getHealthyMsg } = deps();
    getHealthyMsg.mockReturnValueOnce(sysWake).mockReturnValueOnce({ ...sysWake, status: "delivered" });
    healthyDeps.sessions = { get: () => ({ vendor: "agy", model: "gemini-4-neon", rateLimit: null }) as AgentSessionRow };
    healthyDeps.observedQuota = observedQuota;
    expect(
      await createSessionSendHandler(healthyDeps)(action("session.send", { sessionId: 1, messageId: 7, source: "system" })),
    ).toEqual({ kind: "done" });
    expect(healthySend).toHaveBeenCalledTimes(1);
  });

  it("消息不在了，或者已经有结果（已回复、已停止）→ done，不再发", async () => {
    for (const m of [null, message({ status: "replied" }), message({ status: "stopped" }), message({ status: "cancelled" })]) {
      const { d, send } = deps({ message: m });
      expect(await createSessionSendHandler(d)(sendAction())).toEqual({ kind: "done", skipped: true });
      expect(send).not.toHaveBeenCalled();
    }
  });

  it("失败过的消息只剩旧动作重试时不再发；用户重试会先把它改回排队中", async () => {
    const { d, send } = deps({ message: message({ status: "failed", failureReason: "crash" }) });
    expect(await createSessionSendHandler(d)(sendAction())).toEqual({ kind: "done", skipped: true });
    expect(send).not.toHaveBeenCalled();
  });

  it("这个会话还有没落账的回合结果：先等，不往驱动里发", async () => {
    const { d, send } = deps({ message: message({ status: "queued" }) });
    d.ledger.waitsForTurnCompletion = () => true;
    expect(await createSessionSendHandler(d)(sendAction())).toMatchObject({ kind: "later", reason: "turn_completion" });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("session.send 处理函数：撞上 session_ended（会话已经结束，比如迁移 0003 结束了老项目群的会话）", () => {
  it("已经写进去一半（已送达、处理中，重启恢复时会遇到）→ 按这一轮被打断处理，标已停止，不标失败，done", async () => {
    for (const status of ["delivered", "processing"] as const) {
      const { d, onActionFailed, stopMessage } = deps({ send: new DriverError("session_ended", "session 1 has been ended"), message: message({ sessionId: 1, status }) });
      expect(await createSessionSendHandler(d)(sendAction({ resend: true }))).toEqual({ kind: "done", skipped: true });
      expect(stopMessage).toHaveBeenCalledWith(7, 1);
      expect(onActionFailed).not.toHaveBeenCalled();
    }
  });

  it("还在排队（queued）：停不了（排队中没有这一轮）→ 标失败，写中文原因", async () => {
    const { d, onActionFailed, stopMessage } = deps({ send: new DriverError("session_ended", "session 1 has been ended"), message: message({ sessionId: 1, status: "queued" }) });
    const row = sendAction();
    expect(await createSessionSendHandler(d)(row)).toEqual({ kind: "done", skipped: true });
    expect(stopMessage).not.toHaveBeenCalled();
    expect(onActionFailed).toHaveBeenCalledWith(row, "这个会话已经结束，发不出去了");
  });

  it("重读时消息没了 → done", async () => {
    const { d, getMessage, onActionFailed } = deps({ send: new DriverError("session_ended", "x") });
    getMessage.mockReturnValueOnce(message()).mockReturnValueOnce(null);
    expect(await createSessionSendHandler(d)(sendAction())).toEqual({ kind: "done", skipped: true });
    expect(onActionFailed).not.toHaveBeenCalled();
  });
});

describe("session.end 处理函数", () => {
  const endAction = () => action("session.end", { sessionId: 4, generation: 1 });

  it("调 driver.end，等它结束后作废令牌、推一次会话状态，done", async () => {
    const { d, end, revoke, refreshSessionState } = deps();
    let finish!: () => void;
    end.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    const pending = createSessionEndHandler(d)(endAction());
    await Promise.resolve();
    expect(end).toHaveBeenCalledWith(4);
    // 还在等这一轮回完：令牌不能先作废（agent 这一轮里可能还要用 hub）
    expect(revoke).not.toHaveBeenCalled();
    finish();
    expect(await pending).toEqual({ kind: "done" });
    expect(revoke).toHaveBeenCalledWith(4);
    expect(refreshSessionState).toHaveBeenCalledWith(4);
  });

  it("18 先停掉这个会话正在跑的准备命令，再 driver.end", async () => {
    const { d, end } = deps();
    const order: string[] = [];
    const cancel = vi.fn(() => void order.push("cancel"));
    end.mockImplementationOnce(async () => void order.push("end"));
    expect(await createSessionEndHandler({ ...d, setup: { cancel } })(endAction())).toEqual({ kind: "done" });
    expect(cancel).toHaveBeenCalledWith(4);
    expect(order).toEqual(["cancel", "end"]);
  });

  it("driver.end 出错：抛给执行器重试，令牌不作废", async () => {
    const { d, end, revoke } = deps();
    end.mockRejectedValueOnce(new DriverError("internal_error", "boom"));
    await expect(createSessionEndHandler(d)(endAction())).rejects.toThrow(/^internal_error/);
    expect(revoke).not.toHaveBeenCalled();
  });

  it("reaps the session's processes, removes session tmpDir, and trims ended Worker steps in order after driver.end", async () => {
    const { d, end, revoke, refreshSessionState } = deps();
    const order: string[] = [];
    const cancel = vi.fn(() => void order.push("cancel"));
    end.mockImplementationOnce(async () => void order.push("end"));
    revoke.mockImplementationOnce(() => void order.push("revoke"));
    const reapSessionProcesses = vi.fn(async (id: number) => {
      order.push(`reap:${id}`);
    });
    const remove = vi.fn(async (id: number) => {
      order.push(`tmp:${id}`);
      return true;
    });
    const trimEndedWorkerSteps = vi.fn((id: number) => {
      order.push(`trim:${id}`);
      return 3;
    });
    refreshSessionState.mockImplementationOnce(() => void order.push("refresh"));

    expect(
      await createSessionEndHandler({
        ...d,
        ledger: { ...d.ledger, trimEndedWorkerSteps },
        setup: { cancel },
        sessionTmp: { remove },
        reapSessionProcesses,
      })(endAction()),
    ).toEqual({ kind: "done" });

    expect(order).toEqual(["cancel", "end", "revoke", "reap:4", "tmp:4", "trim:4", "refresh"]);
  });

  it("still removes tmpDir, trims steps, and refreshes state even if reaping or sessionTmp.remove rejects", async () => {
    const { d, refreshSessionState } = deps();
    const reapSessionProcesses = vi.fn(async () => {
      throw new Error("ps unavailable");
    });
    const remove = vi.fn(async () => {
      throw new Error("ebusy");
    });
    const trimEndedWorkerSteps = vi.fn(() => 0);

    expect(
      await createSessionEndHandler({
        ...d,
        ledger: { ...d.ledger, trimEndedWorkerSteps },
        sessionTmp: { remove },
        reapSessionProcesses,
      })(endAction()),
    ).toEqual({ kind: "done" });

    expect(reapSessionProcesses).toHaveBeenCalledWith(4);
    expect(remove).toHaveBeenCalledWith(4);
    expect(trimEndedWorkerSteps).toHaveBeenCalledWith(4);
    expect(refreshSessionState).toHaveBeenCalledWith(4);
  });

  it("awaits setup.cancelAndWait before driver.end and notifies onSessionEnded after refreshSessionState", async () => {
    const { d, end, refreshSessionState } = deps();
    const order: string[] = [];
    const cancel = vi.fn(() => void order.push("cancel"));
    let releaseSetup!: () => void;
    const cancelAndWait = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          order.push("cancelAndWait:start");
          releaseSetup = () => {
            order.push("cancelAndWait:done");
            resolve();
          };
        }),
    );
    end.mockImplementationOnce(async () => void order.push("end"));
    refreshSessionState.mockImplementationOnce(() => void order.push("refresh"));
    const onSessionEnded = vi.fn((id: number) => void order.push(`ended:${id}`));

    const pending = createSessionEndHandler({
      ...d,
      setup: { cancel, cancelAndWait },
      onSessionEnded,
    })(endAction());
    await Promise.resolve();
    expect(end).not.toHaveBeenCalled();
    releaseSetup();
    expect(await pending).toEqual({ kind: "done" });
    expect(cancel).not.toHaveBeenCalled();
    expect(order).toEqual(["cancelAndWait:start", "cancelAndWait:done", "end", "refresh", "ended:4"]);
  });
});

describe("worktree.create 处理函数（m3-plan 第 3 节接口约定）", () => {
  const task: WorktreeTask = {
    workerId: 3,
    sessionId: 30,
    repo: "/code/foo",
    worktreePath: "/data/worktrees/1/3",
    checkout: { kind: "branch", branch: "hub/3-fix-x" },
    status: "open",
    setupCommand: null,
  };

  function worktreeDeps(options: { task?: WorktreeTask | null; add?: Error; preparing?: boolean } = {}) {
    const calls: string[] = [];
    const getWorktreeTask = vi.fn(() => (options.task === undefined ? task : options.task));
    const onSetupStarted = vi.fn(() => {
      calls.push("onSetupStarted");
      return options.preparing ?? true;
    });
    const onWorktreeCreated = vi.fn(() => void calls.push("onWorktreeCreated"));
    const addWorktree = vi.fn(async () => {
      calls.push("addWorktree");
      if (options.add) throw options.add;
      return { created: true, baseCommit: "c0ffee" };
    });
    const jobs: SetupJob[] = [];
    const start = vi.fn((job: SetupJob) => {
      calls.push("setup.start");
      jobs.push(job);
      return true;
    });
    const recordReviewSnapshot = vi.fn(() => void calls.push("recordReviewSnapshot"));
    const noteWorkspaceCheckout = vi.fn(() => void calls.push("noteWorkspaceCheckout"));
    const resolveTip = vi.fn(async (): Promise<BranchTip> => {
      calls.push("resolveTip");
      return { commit: "beef01", local: "dead02", remote: { name: "up", sha: "beef01" }, findings: [{ kind: "remote_ahead", remote: "up", local: "dead02" }] };
    });
    const probePr = vi.fn(async () => ({ number: 7, state: "OPEN" as const, url: "https://x/pull/7" }));
    const deps = {
      ledger: { getWorktreeTask, onSetupStarted, onWorktreeCreated, recordReviewSnapshot, noteWorkspaceCheckout },
      resolveTip,
      probePr,
      addWorktree,
      setup: { start },
      setupLogPath: (id: number) => `/data/state/logs/setup/worker-${id}.log`,
    };
    return { deps, getWorktreeTask, onSetupStarted, onWorktreeCreated, recordReviewSnapshot, noteWorkspaceCheckout, resolveTip, probePr, addWorktree, start, jobs, calls };
  }

  it("先取任务，再在主文件夹里建 worktree，最后把起点提交交给账本", async () => {
    const t = worktreeDeps();
    const result = await createWorktreeCreateHandler(t.deps)(action("worktree.create", { workerId: 3 }));
    expect(result).toEqual({ kind: "done" });
    expect(t.getWorktreeTask).toHaveBeenCalledWith(3);
    expect(t.addWorktree).toHaveBeenCalledWith({ repoFolder: "/code/foo", worktreePath: "/data/worktrees/1/3", branch: "hub/3-fix-x" });
    expect(t.resolveTip).not.toHaveBeenCalled();
    expect(t.recordReviewSnapshot).not.toHaveBeenCalled();
    expect(t.onWorktreeCreated).toHaveBeenCalledWith(3, "c0ffee");
    expect(t.calls).toEqual(["addWorktree", "onWorktreeCreated"]);
  });

  it("16 没配准备命令：建好马上交给账本，不跑准备命令", async () => {
    const t = worktreeDeps();
    await createWorktreeCreateHandler(t.deps)(action("worktree.create", { workerId: 3 }));
    expect(t.start).not.toHaveBeenCalled();
    expect(t.onSetupStarted).not.toHaveBeenCalled();
    expect(t.onWorktreeCreated).toHaveBeenCalledWith(3, "c0ffee");
  });

  it("17 配了准备命令：标准备中、交给 runner，自己马上做完；跑完 runner 才把起点提交和结果交给账本", async () => {
    const t = worktreeDeps({ task: { ...task, setupCommand: "pnpm install" } });
    expect(await createWorktreeCreateHandler(t.deps)(action("worktree.create", { workerId: 3 }))).toEqual({ kind: "done" });
    expect(t.calls).toEqual(["addWorktree", "onSetupStarted", "setup.start"]);
    expect(t.onWorktreeCreated).not.toHaveBeenCalled();
    expect(t.jobs[0]).toMatchObject({
      workerId: 3,
      sessionId: 30,
      command: "pnpm install",
      cwd: "/data/worktrees/1/3",
      rootPath: "/code/foo",
      logPath: "/data/state/logs/setup/worker-3.log",
    });
    const outcome: SetupOutcome = { kind: "failed", command: "pnpm install", exitCode: 1, signal: null, error: null, timeoutMs: 600_000, durationMs: 5, tail: "x", logPath: "/l", logError: null };
    t.jobs[0]!.onDone(outcome);
    expect(t.onWorktreeCreated).toHaveBeenCalledWith(3, "c0ffee", outcome);
  });

  it("R2 建 worktree 的时候收工了（onSetupStarted 返回 false）：不跑准备命令、不交给账本，做完", async () => {
    const t = worktreeDeps({ task: { ...task, setupCommand: "pnpm install" }, preparing: false });
    expect(await createWorktreeCreateHandler(t.deps)(action("worktree.create", { workerId: 3 }))).toEqual({ kind: "done" });
    expect(t.calls).toEqual(["addWorktree", "onSetupStarted"]);
    expect(t.start).not.toHaveBeenCalled();
    expect(t.onWorktreeCreated).not.toHaveBeenCalled();
  });

  it("Worker 不在了、不用 worktree（null）或已经收工：直接做完，不碰 git", async () => {
    for (const value of [null, { ...task, status: "ended" as const }]) {
      const t = worktreeDeps({ task: value });
      expect(await createWorktreeCreateHandler(t.deps)(action("worktree.create", { workerId: 3 }))).toEqual({ kind: "done" });
      expect(t.addWorktree).not.toHaveBeenCalled();
      expect(t.onWorktreeCreated).not.toHaveBeenCalled();
    }
  });

  it("review Worker: detached checkout of the branch's delivered tip; the snapshot records the checkout, the local branch, the remote, and the PR", async () => {
    const t = worktreeDeps({ task: { ...task, checkout: { kind: "review", branch: "hub/2-impl", expected: "beef01" } } });
    expect(await createWorktreeCreateHandler(t.deps)(action("worktree.create", { workerId: 3 }))).toEqual({ kind: "done" });
    expect(t.resolveTip).toHaveBeenCalledWith("/code/foo", "hub/2-impl", "beef01");
    expect(t.addWorktree).toHaveBeenCalledWith({ repoFolder: "/code/foo", worktreePath: "/data/worktrees/1/3", branch: null, base: "beef01" });
    expect(t.probePr).toHaveBeenCalledWith("/code/foo", "hub/2-impl");
    expect(t.recordReviewSnapshot).toHaveBeenCalledWith(3, {
      sha: "c0ffee", local: "dead02", remote: { name: "up", sha: "beef01" }, pr: { number: 7, state: "OPEN", url: "https://x/pull/7" },
    });
    expect(t.noteWorkspaceCheckout).toHaveBeenCalledWith(3, { branch: "hub/2-impl", commit: "c0ffee", findings: [{ kind: "remote_ahead", remote: "up", local: "dead02" }] });
    expect(t.calls).toEqual(["resolveTip", "addWorktree", "recordReviewSnapshot", "noteWorkspaceCheckout", "onWorktreeCreated"]);
  });

  it("fork Worker: the new branch starts from the base branch's delivered tip, not the local ref", async () => {
    const t = worktreeDeps({ task: { ...task, checkout: { kind: "branch", branch: "hub/3-fix-x", base: "hub/2-impl" } } });
    await createWorktreeCreateHandler(t.deps)(action("worktree.create", { workerId: 3 }));
    expect(t.resolveTip).toHaveBeenCalledWith("/code/foo", "hub/2-impl", null);
    expect(t.addWorktree).toHaveBeenCalledWith({ repoFolder: "/code/foo", worktreePath: "/data/worktrees/1/3", branch: "hub/3-fix-x", base: "beef01" });
    expect(t.recordReviewSnapshot).not.toHaveBeenCalled();
    expect(t.calls).toEqual(["resolveTip", "addWorktree", "noteWorkspaceCheckout", "onWorktreeCreated"]);
  });

  it("git 出错：原样抛给执行器重试（次数用完由执行器调 onActionFailed），不告诉账本建好了", async () => {
    const t = worktreeDeps({ add: new Error("分支 hub/3-fix-x 已经存在") });
    await expect(createWorktreeCreateHandler(t.deps)(action("worktree.create", { workerId: 3 }))).rejects.toThrow("已经存在");
    expect(t.onWorktreeCreated).not.toHaveBeenCalled();
  });

  it("allocates session tmpDir and passes session owner tag into setup.start", async () => {
    const t = worktreeDeps({ task: { ...task, setupCommand: "pnpm install" } });
    const allocate = vi.fn(() => "/tmp/bh-12345678/s30");
    const sessionTagEnv = vi.fn(() => "s30:abc");
    expect(
      await createWorktreeCreateHandler({ ...t.deps, sessionTmp: { allocate }, sessionTagEnv })(action("worktree.create", { workerId: 3 })),
    ).toEqual({ kind: "done" });
    expect(allocate).toHaveBeenCalledWith(30);
    expect(sessionTagEnv).toHaveBeenCalledWith(30);
    expect(t.jobs[0]).toMatchObject({ tmpDir: "/tmp/bh-12345678/s30", sessionTagEnv: "s30:abc" });
  });

  it("notifies onReviewWorktreeEnded when a review worker ends during addWorktree or setup, but not for active or branch workers", async () => {
    const reviewTask: WorktreeTask = { ...task, checkout: { kind: "review", branch: "hub/2-impl", expected: "beef01" } };

    const endedDuringAdd = worktreeDeps({ task: reviewTask });
    endedDuringAdd.getWorktreeTask
      .mockReturnValueOnce(reviewTask)
      .mockReturnValueOnce({ ...reviewTask, status: "ended" });
    const onEnded1 = vi.fn();
    await createWorktreeCreateHandler({ ...endedDuringAdd.deps, onReviewWorktreeEnded: onEnded1 })(action("worktree.create", { workerId: 3 }));
    expect(onEnded1).toHaveBeenCalledWith(3);

    const endedBeforeSetup = worktreeDeps({ task: { ...reviewTask, setupCommand: "pnpm install" }, preparing: false });
    const onEnded2 = vi.fn();
    await createWorktreeCreateHandler({ ...endedBeforeSetup.deps, onReviewWorktreeEnded: onEnded2 })(action("worktree.create", { workerId: 3 }));
    expect(onEnded2).toHaveBeenCalledWith(3);

    const endedDuringSetup = worktreeDeps({ task: { ...reviewTask, setupCommand: "pnpm install" } });
    endedDuringSetup.getWorktreeTask
      .mockReturnValueOnce({ ...reviewTask, setupCommand: "pnpm install" })
      .mockReturnValueOnce({ ...reviewTask, setupCommand: "pnpm install", status: "ended" });
    const onEnded3 = vi.fn();
    await createWorktreeCreateHandler({ ...endedDuringSetup.deps, onReviewWorktreeEnded: onEnded3 })(action("worktree.create", { workerId: 3 }));
    expect(onEnded3).not.toHaveBeenCalled();
    endedDuringSetup.jobs[0]!.onDone({
      kind: "stopped", command: "pnpm install", exitCode: null, signal: "SIGTERM", error: null,
      timeoutMs: 60_000, durationMs: 10, tail: "", logPath: "/l", logError: null,
    });
    expect(onEnded3).toHaveBeenCalledWith(3);

    const endedAndFailed = worktreeDeps({ task: reviewTask });
    endedAndFailed.getWorktreeTask
      .mockReturnValueOnce(reviewTask)
      .mockReturnValueOnce({ ...reviewTask, status: "ended" });
    endedAndFailed.addWorktree.mockRejectedValueOnce(new Error("partial checkout"));
    const onEndedFailed = vi.fn();
    await expect(
      createWorktreeCreateHandler({ ...endedAndFailed.deps, onReviewWorktreeEnded: onEndedFailed })(action("worktree.create", { workerId: 3 })),
    ).rejects.toThrow("partial checkout");
    expect(onEndedFailed).toHaveBeenCalledWith(3);

    const branchEnded = worktreeDeps({ task: { ...task, setupCommand: "pnpm install" }, preparing: false });
    const onEnded4 = vi.fn();
    await createWorktreeCreateHandler({ ...branchEnded.deps, onReviewWorktreeEnded: onEnded4 })(action("worktree.create", { workerId: 3 }));
    expect(onEnded4).not.toHaveBeenCalled();

    const detachedTask: WorktreeTask = { ...task, checkout: { kind: "detached" } };
    const detached = worktreeDeps({ task: detachedTask });
    const onDetachedEnded = vi.fn();
    await createWorktreeCreateHandler({ ...detached.deps, onDisposableWorktreeEnded: onDetachedEnded })(action("worktree.create", { workerId: 3 }));
    expect(detached.addWorktree).toHaveBeenCalledWith({ repoFolder: "/code/foo", worktreePath: "/data/worktrees/1/3", branch: null });
    expect(detached.recordReviewSnapshot).not.toHaveBeenCalled();
    expect(detached.probePr).not.toHaveBeenCalled();
    expect(onDetachedEnded).not.toHaveBeenCalled();

    const detachedEndedDuringAdd = worktreeDeps({ task: detachedTask });
    detachedEndedDuringAdd.getWorktreeTask
      .mockReturnValueOnce(detachedTask)
      .mockReturnValueOnce({ ...detachedTask, status: "ended" });
    const onDetachedEarlyEnd = vi.fn();
    await createWorktreeCreateHandler({ ...detachedEndedDuringAdd.deps, onDisposableWorktreeEnded: onDetachedEarlyEnd })(
      action("worktree.create", { workerId: 3 }),
    );
    expect(onDetachedEarlyEnd).toHaveBeenCalledWith(3);
  });

  it("notifies onReviewWorktreeEnded on early return when review worker is already ended, and when reconcileWorkerGraph or resolveWorktreePlacement throws", async () => {
    const reviewTask: WorktreeTask = { ...task, checkout: { kind: "review", branch: "hub/2-impl", expected: "beef01" } };

    const earlyEnded = worktreeDeps({ task: { ...reviewTask, status: "ended" } });
    const onEarlyEnded = vi.fn();
    expect(
      await createWorktreeCreateHandler({ ...earlyEnded.deps, onReviewWorktreeEnded: onEarlyEnded })(action("worktree.create", { workerId: 3 })),
    ).toEqual({ kind: "done" });
    expect(earlyEnded.addWorktree).not.toHaveBeenCalled();
    expect(onEarlyEnded).toHaveBeenCalledWith(3);

    const placementFailed = worktreeDeps({ task: reviewTask });
    placementFailed.getWorktreeTask
      .mockReturnValueOnce(reviewTask)
      .mockReturnValueOnce({ ...reviewTask, status: "ended" });
    const onPlacementFailed = vi.fn();
    await expect(
      createWorktreeCreateHandler({
        ...placementFailed.deps,
        resolveWorktreePlacement: async () => {
          throw new Error("placement failed");
        },
        onReviewWorktreeEnded: onPlacementFailed,
      })(action("worktree.create", { workerId: 3 })),
    ).rejects.toThrow("placement failed");
    expect(onPlacementFailed).toHaveBeenCalledWith(3);

    const reconcileFailed = worktreeDeps({ task: { ...reviewTask, status: "ended" } });
    const onReconcileFailed = vi.fn();
    await expect(
      createWorktreeCreateHandler({
        ...reconcileFailed.deps,
        ledger: {
          ...reconcileFailed.deps.ledger,
          reconcileWorkerGraph: async () => {
            throw new Error("reconcile failed");
          },
        },
        onReviewWorktreeEnded: onReconcileFailed,
      })(action("worktree.create", { workerId: 3 })),
    ).rejects.toThrow("reconcile failed");
    expect(onReconcileFailed).toHaveBeenCalledWith(3);

    const setupNotStarted = worktreeDeps({ task: { ...reviewTask, setupCommand: "pnpm install" } });
    setupNotStarted.getWorktreeTask
      .mockReturnValueOnce({ ...reviewTask, setupCommand: "pnpm install" })
      .mockReturnValueOnce({ ...reviewTask, setupCommand: "pnpm install", status: "ended" });
    setupNotStarted.start.mockReturnValueOnce(false);
    const onSetupNotStarted = vi.fn();
    expect(
      await createWorktreeCreateHandler({ ...setupNotStarted.deps, onReviewWorktreeEnded: onSetupNotStarted })(action("worktree.create", { workerId: 3 })),
    ).toEqual({ kind: "done" });
    expect(onSetupNotStarted).toHaveBeenCalledWith(3);

    const branchEarlyEnded = worktreeDeps({ task: { ...task, status: "ended" } });
    const onBranchEnded = vi.fn();
    expect(
      await createWorktreeCreateHandler({ ...branchEarlyEnded.deps, onReviewWorktreeEnded: onBranchEnded })(action("worktree.create", { workerId: 3 })),
    ).toEqual({ kind: "done" });
    expect(onBranchEnded).not.toHaveBeenCalled();

    const branchPlacementFailed = worktreeDeps({ task });
    branchPlacementFailed.getWorktreeTask
      .mockReturnValueOnce(task)
      .mockReturnValueOnce({ ...task, status: "ended" });
    const onBranchPlacementFailed = vi.fn();
    await expect(
      createWorktreeCreateHandler({
        ...branchPlacementFailed.deps,
        resolveWorktreePlacement: async () => {
          throw new Error("branch placement failed");
        },
        onReviewWorktreeEnded: onBranchPlacementFailed,
      })(action("worktree.create", { workerId: 3 })),
    ).rejects.toThrow("branch placement failed");
    expect(onBranchPlacementFailed).not.toHaveBeenCalled();
  });
});

describe("endedOnRevokedTokens：给 prepareLaunch 的令牌", () => {
  it("同一个会话照常拿令牌；revoke 过的会话 issue 抛 DriverError(session_ended)，不是可重试的错", () => {
    const revoked = new Set<number>();
    const tokens = endedOnRevokedTokens({
      issue: (id) => {
        if (revoked.has(id)) throw new SessionTokenRevokedError(id);
        return `t${id}`;
      },
    });
    expect(tokens.issue(1)).toBe("t1");
    revoked.add(1);
    let caught: unknown;
    try {
      tokens.issue(1);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DriverError);
    expect((caught as DriverError).code).toBe("session_ended");
    expect((caught as DriverError).retryable).toBe(false);
  });

  it("issue 抛的别的错（不是令牌已作废）原样抛出，不当成 session_ended", () => {
    const boom = new Error("random source failed");
    const tokens = endedOnRevokedTokens({
      issue: () => {
        throw boom;
      },
    });
    expect(() => tokens.issue(1)).toThrow(boom);
  });
});

describe("session.send 处理函数：任务图交付单发送前异步补齐 diff 与 PR", () => {
  it("命中 graphDeliveryProbeTarget 时并行探 diff 与 PR、写回正文后再送入 driver.send；探测抛错也不阻断投递", async () => {
    let stored = message({
      sender: "system",
      text: "【任务图 #3，改造 待交付】\n原始正文",
      meta: { event: "task_graph.ready_to_finish", graphId: 3, seq: 1, diffProbed: false },
    });
    const { d, send } = deps();
    d.ledger.getMessage = vi.fn(() => (send.mock.calls.length > 0 ? { ...stored, status: "delivered" as const } : stored));
    d.ledger.graphDeliveryProbeTarget = vi.fn(() => ({
      graphId: 3,
      repoFolder: "/repo",
      branches: [
        { branch: "hub/1-a", cwd: "/repo", baseCommit: "base1" },
        { branch: "hub/2-b", cwd: "/repo", baseCommit: "base2" },
      ],
    }));
    const enrich = vi.fn((_id: number, input: unknown) => {
      const typed = input as { files?: ReadonlyArray<{ file: string; added: number | null; deleted: number | null }>; prs?: Record<string, { number: number }> };
      stored = {
        ...stored,
        text: `${stored.text}\n文件数=${typed.files?.length ?? 0} PR=${typed.prs?.["hub/1-a"]?.number ?? "none"}`,
      };
    });
    d.ledger.enrichDeliveryNoteMessage = enrich;
    d.probeDiffNumstat = vi.fn(async (_repo, branch) => {
      if (branch === "hub/2-b") throw new Error("git timeout");
      return [{ file: "src/a.ts", added: 10, deleted: 2 }];
    });
    d.probePr = vi.fn(async (_cwd, branch) =>
      branch === "hub/1-a" ? { number: 42, state: "MERGED", url: "https://github.com/o/r/pull/42" } : { unavailable: "gh missing" },
    );

    expect(await createSessionSendHandler(d)(action("session.send", { sessionId: 1, messageId: 7, source: "system" }))).toEqual({
      kind: "done",
    });
    expect(enrich).toHaveBeenCalledWith(7, {
      files: [{ file: "src/a.ts", added: 10, deleted: 2 }],
      prs: { "hub/1-a": { number: 42, state: "MERGED", url: "https://github.com/o/r/pull/42" } },
    });
    expect(send).toHaveBeenCalledWith(1, {
      messageIds: [7],
      source: "system",
      text: "【任务图 #3，改造 待交付】\n原始正文\n文件数=1 PR=42",
    });
  });

  it("shutdownSignal aborts during delivery probe or reconcile: defers with shutting_down without writing diffProbed or calling driver.send", async () => {
    const abortAtProbe = new AbortController();
    const { d: d1, send: send1 } = deps({
      message: message({ sender: "system", text: "交付单", meta: { event: "task_graph.ready_to_finish", graphId: 3, seq: 1, diffProbed: false } }),
    });
    d1.shutdownSignal = abortAtProbe.signal;
    d1.ledger.graphDeliveryProbeTarget = vi.fn(() => ({
      graphId: 3,
      repoFolder: "/repo",
      branches: [{ branch: "hub/1-a", cwd: "/repo", baseCommit: "base1" }],
    }));
    const enrich1 = vi.fn();
    d1.ledger.enrichDeliveryNoteMessage = enrich1;
    d1.probeDiffNumstat = vi.fn(async () => {
      abortAtProbe.abort();
      return null;
    });
    expect(await createSessionSendHandler(d1)(action("session.send", { sessionId: 1, messageId: 7, source: "system" }))).toEqual({
      kind: "later",
      delayMs: QUEUED_RECHECK_MS,
      reason: "shutting_down",
    });
    expect(enrich1).not.toHaveBeenCalled();
    expect(send1).not.toHaveBeenCalled();

    const abortAtReconcile = new AbortController();
    const { d: d2, send: send2 } = deps({
      message: message({ sender: "system", text: "交付单", meta: { event: "task_graph.ready_to_finish", graphId: 3, seq: 1, diffProbed: false } }),
    });
    d2.shutdownSignal = abortAtReconcile.signal;
    d2.ledger.graphDeliveryProbeTarget = vi.fn(() => ({
      graphId: 3,
      repoFolder: "/repo",
      branches: [{ branch: "hub/1-a", cwd: "/repo", baseCommit: "base1" }],
    }));
    d2.ledger.reconcileWorktreeBranches = vi.fn(async () => {
      abortAtReconcile.abort();
    });
    const probe2 = vi.fn(async () => null);
    const enrich2 = vi.fn();
    d2.probeDiffNumstat = probe2;
    d2.ledger.enrichDeliveryNoteMessage = enrich2;
    expect(await createSessionSendHandler(d2)(action("session.send", { sessionId: 1, messageId: 7, source: "system" }))).toEqual({
      kind: "later",
      delayMs: QUEUED_RECHECK_MS,
      reason: "shutting_down",
    });
    expect(probe2).not.toHaveBeenCalled();
    expect(enrich2).not.toHaveBeenCalled();
    expect(send2).not.toHaveBeenCalled();
  });

  it("shutdownSignal aborts on entry, during reconcile, or during handoff nav probe: defers with shutting_down without writing navEnriched or calling driver.send", async () => {
    const navTarget = {
      graphId: 3,
      workerId: 9,
      repoFolder: "/repo",
      sources: [
        {
          key: "impl",
          title: "Implement",
          workerId: 8,
          branch: "hub/8-impl",
          worktreePath: "/wt/8",
          baseCommit: "base1",
          recordedHead: "head1",
          prevVerifiedSha: null,
          isReviewStep: true,
        },
      ],
    };

    const preAborted = new AbortController();
    preAborted.abort();
    const { d: d0, send: send0 } = deps({ message: message({ sender: "pm", workerId: 9, text: "review task" }) });
    d0.shutdownSignal = preAborted.signal;
    const target0 = vi.fn(() => navTarget);
    const enrich0 = vi.fn();
    d0.ledger.workerHandoffNavTarget = target0;
    d0.ledger.enrichWorkerHandoffNav = enrich0;
    expect(await createSessionSendHandler(d0)(sendAction())).toEqual({
      kind: "later",
      delayMs: QUEUED_RECHECK_MS,
      reason: "shutting_down",
    });
    expect(target0).not.toHaveBeenCalled();
    expect(enrich0).not.toHaveBeenCalled();
    expect(send0).not.toHaveBeenCalled();

    const abortAtReconcile = new AbortController();
    const { d: d1, send: send1 } = deps({ message: message({ sender: "pm", workerId: 9, text: "review task" }) });
    d1.shutdownSignal = abortAtReconcile.signal;
    d1.ledger.workerHandoffNavTarget = vi.fn(() => navTarget);
    d1.ledger.reconcileWorktreeBranches = vi.fn(async () => {
      abortAtReconcile.abort();
    });
    const probe1 = vi.fn(async () => null);
    const enrich1 = vi.fn();
    d1.probeHandoffGitNav = probe1;
    d1.ledger.enrichWorkerHandoffNav = enrich1;
    expect(await createSessionSendHandler(d1)(sendAction())).toEqual({
      kind: "later",
      delayMs: QUEUED_RECHECK_MS,
      reason: "shutting_down",
    });
    expect(probe1).not.toHaveBeenCalled();
    expect(enrich1).not.toHaveBeenCalled();
    expect(send1).not.toHaveBeenCalled();

    const abortAtProbe = new AbortController();
    const { d: d2, send: send2 } = deps({ message: message({ sender: "pm", workerId: 9, text: "review task" }) });
    d2.shutdownSignal = abortAtProbe.signal;
    d2.ledger.workerHandoffNavTarget = vi.fn(() => navTarget);
    const enrich2 = vi.fn();
    d2.ledger.enrichWorkerHandoffNav = enrich2;
    d2.probeHandoffGitNav = vi.fn(async () => {
      abortAtProbe.abort();
      return null;
    });
    expect(await createSessionSendHandler(d2)(sendAction())).toEqual({
      kind: "later",
      delayMs: QUEUED_RECHECK_MS,
      reason: "shutting_down",
    });
    expect(enrich2).not.toHaveBeenCalled();
    expect(send2).not.toHaveBeenCalled();
  });

  it("skips initial rate-limit hold for turn.continued on attempt 0, holds retries, and returns handover when fallbackOnHold triggers", async () => {
    const resetsAt = Math.floor((NOW + 120_000) / 1000);
    const rateLimit: RateLimitInfo = { status: "rejected", resetsAt, windows: {} };

    // Manual same-vendor Continue (turn.continued) skips waitsForRateLimitReset on attempt 0.
    const contMsg = message({
      sender: "system",
      text: "【系统】继续",
      meta: { event: "turn.continued", sessionId: 1, turnId: 42 },
    });
    const t1 = deps({ message: contMsg, rateLimit });
    t1.d.ledger.getMessage = vi.fn(() => (t1.send.mock.calls.length > 0 ? { ...contMsg, status: "delivered" as const } : contMsg));
    expect(await createSessionSendHandler(t1.d)(action("session.send", { sessionId: 1, messageId: 7, source: "system" }))).toEqual({
      kind: "done",
    });
    expect(t1.send).toHaveBeenCalledTimes(1);

    // Retrying turn.continued (attempts > 0) respects waitsForRateLimitReset again.
    const t2 = deps({ message: contMsg, rateLimit });
    const retryAction = { ...action("session.send", { sessionId: 1, messageId: 7, source: "system" }), attempts: 1 };
    const heldRetry = await createSessionSendHandler(t2.d)(retryAction);
    expect(heldRetry).toMatchObject({ kind: "later", reason: "rate_limited" });

    // Normal held system message triggers fallbackOnHold -> handover deferral when true, rate_limited when false.
    const wakeMsg = message({ sender: "system", text: "wakeup", meta: { event: "pm.wakeup", source: "task_graph", ref: "1" } });
    const t3 = deps({ message: wakeMsg, rateLimit });
    t3.d.ledger.fallbackOnHold = vi.fn(() => true);
    expect(await createSessionSendHandler(t3.d)(action("session.send", { sessionId: 1, messageId: 7, source: "system" }))).toEqual({
      kind: "later",
      delayMs: QUEUED_RECHECK_MS,
      reason: "handover",
    });
    expect(t3.d.ledger.fallbackOnHold).toHaveBeenCalledWith(1);
    expect(t3.send).not.toHaveBeenCalled();

    const t4 = deps({ message: wakeMsg, rateLimit });
    t4.d.ledger.fallbackOnHold = vi.fn(() => false);
    expect(await createSessionSendHandler(t4.d)(action("session.send", { sessionId: 1, messageId: 7, source: "system" }))).toMatchObject({
      kind: "later",
      reason: "rate_limited",
    });
  });
});

describe("worktree.sync handler", () => {
  const syncTask: WorktreeSyncTask = { kind: "sync", repo: "/code/foo", worktreePath: "/data/worktrees/1/2", branch: "hub/2-impl", expected: "beef01" };
  const tip: BranchTip = { commit: "beef01", local: "dead02", remote: { name: "up", sha: "beef01" }, findings: [{ kind: "remote_ahead", remote: "up", local: "dead02" }] };

  function syncDeps(result: WorktreeSyncResult, found: WorktreeSyncTask | null = syncTask) {
    const onWorktreeSynced = vi.fn();
    const syncWorktree = vi.fn(async () => result);
    return { onWorktreeSynced, syncWorktree, handler: createWorktreeSyncHandler({ ledger: { getWorktreeSyncTask: () => found, onWorktreeSynced }, syncWorktree }) };
  }

  it("fast-forwards the inherited branch and tells the ledger what happened", async () => {
    const t = syncDeps({ tip, outcome: { kind: "fast_forwarded", from: "dead02", to: "beef01" } });
    expect(await t.handler(action("worktree.sync", { workerId: 2 }))).toEqual({ kind: "done" });
    expect(t.syncWorktree).toHaveBeenCalledWith("/code/foo", "/data/worktrees/1/2", "hub/2-impl", "beef01");
    expect(t.onWorktreeSynced).toHaveBeenCalledWith(2, {
      branch: "hub/2-impl", commit: "beef01", findings: tip.findings, sync: { kind: "fast_forwarded", from: "dead02", to: "beef01" },
    });
  });

  it("a dirty worktree stays on the local commit", async () => {
    const t = syncDeps({ tip, outcome: { kind: "dirty", to: "beef01" } });
    await t.handler(action("worktree.sync", { workerId: 2 }));
    expect(t.onWorktreeSynced).toHaveBeenCalledWith(2, expect.objectContaining({ commit: "dead02", sync: { kind: "dirty", to: "beef01" } }));
  });

  it("starts the Worker without a note when the worktree is not on its branch or the Worker has no worktree", async () => {
    const off = syncDeps({ tip: null, outcome: { kind: "not_on_branch" } });
    await off.handler(action("worktree.sync", { workerId: 2 }));
    expect(off.onWorktreeSynced).toHaveBeenCalledWith(2, null);
    const gone = syncDeps({ tip: null, outcome: { kind: "not_on_branch" } }, null);
    await gone.handler(action("worktree.sync", { workerId: 2 }));
    expect(gone.syncWorktree).not.toHaveBeenCalled();
    expect(gone.onWorktreeSynced).toHaveBeenCalledWith(2, null);
  });

  it("waits without touching git while another Worker on the worktree is still exiting", async () => {
    const t = syncDeps({ tip, outcome: { kind: "up_to_date" } }, { kind: "wait" });
    expect(await t.handler(action("worktree.sync", { workerId: 2 }))).toMatchObject({ kind: "later", reason: "worktree_busy" });
    expect(t.syncWorktree).not.toHaveBeenCalled();
    expect(t.onWorktreeSynced).not.toHaveBeenCalled();
  });
});

describe("review observer", () => {
  it("a review that started with no remote and no PR probes neither", async () => {
    const remoteBranchHead = vi.fn(async () => undefined);
    const probePr = vi.fn(async () => null);
    const observe = createReviewObserver({ resolveCommit: async () => "abc", remoteBranchHead, probePr });
    expect(await observe("/repo", "feature", { sha: "abc", remote: null, pr: null })).toEqual({ sha: "abc", remote: null, pr: null });
    expect(remoteBranchHead).not.toHaveBeenCalled();
    expect(probePr).not.toHaveBeenCalled();
  });
});
