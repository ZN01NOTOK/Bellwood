import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionRow } from "../../shared/actions.ts";
import type { MessageId, SessionId, WorkerId } from "../../shared/domain.ts";
import { DEFAULT_WORKER_MAX_TIME_MS, STOPPED_RECHECK_MS } from "../../shared/limits.ts";
import { createSessionSendHandler } from "../handlers.ts";
import { createSetupRunner } from "../setup/index.ts";
import { wireSessionStopHandler } from "../stop-handler.ts";
import { createSessionStore } from "../store/index.ts";
import { createLedger, type SqliteLedger } from "./index.ts";
import { activeStop } from "./manual-stop.ts";
import { createPmFrictionFixture, reportBlock, type PmFrictionFixture } from "./pm-friction-fixture.ts";

let f: PmFrictionFixture;
beforeEach(() => { f = createPmFrictionFixture(); });
afterEach(() => f.close());

const hub: SqliteLedger["hubCall"] = (...args) => f.ledger.hubCall(...args);
const pm = () => f.lin.sessionId;
const stopOf = (conversation: number) => activeStop(f.db, conversation);
const run = (session: SessionId, ...messageIds: MessageId[]) => {
  f.ledger.applyDriverEvent(session, { type: "message.delivered", messageIds, at: ++f.clock.now });
  f.ledger.applyDriverEvent(session, { type: "message.processing", messageIds, at: ++f.clock.now });
};
const finish = (session: SessionId, interrupted: boolean, ...messageIds: MessageId[]) =>
  f.ledger.applyDriverEvent(session, { type: "turn.ended", ok: !interrupted, interrupted, messageIds, durationMs: 1, at: ++f.clock.now });

/** Stops a running turn the way the desktop button does and returns the stop number. */
function stopTurn(conversation: number, session: SessionId, messageId: MessageId): MessageId {
  run(session, messageId);
  f.ledger.requestStop(conversation);
  finish(session, true, messageId);
  return stopOf(conversation)!;
}

const post = (text: string, conversationId: number = f.lin.conversationId) =>
  f.ledger.postUserMessage({ conversationId, clientId: `${text}-${++f.clock.now}`, text }).messageId;

function fire(message: string): MessageId {
  const { trigger } = hub(pm(), "trigger.add", { name: message, on: "watch", body: "查", once: true }).data;
  f.ledger.triggers.commit(f.ledger.triggers.load().find(rule => rule.id === trigger.id)!, { message, lastFireAt: ++f.clock.now, status: "completed" });
  return f.pmMessages().find(m => m.meta?.event === "trigger.fire" && m.meta.triggerId === trigger.id)!.id;
}

const sendAction = (sessionId: SessionId, messageId: MessageId): ActionRow<"session.send"> =>
  ({ id: 1, type: "session.send", dedupeKey: "k", params: { sessionId, messageId, source: "system" }, status: "running", attempts: 0, nextAttemptAt: 0, lastError: null, createdAt: 0, updatedAt: 0 });

/** Runs the real send handler for one queued message; `null` when it stays in the queue. */
async function deliver(session: SessionId, messageId: MessageId, ledger = f.ledger): Promise<string | null> {
  const sent = vi.fn(async (_id: SessionId, _input: { text: string }) => ({ kind: "written" as const }));
  const result = await createSessionSendHandler({
    ledger, sessions: createSessionStore(f.db), tokens: { revoke: vi.fn() }, now: () => f.clock.now,
    driver: { start: vi.fn(), end: vi.fn(), isBusy: () => false, send: sent },
  })(sendAction(session, messageId));
  if (sent.mock.calls.length) return sent.mock.calls[0]![1].text;
  expect(result).toMatchObject({ kind: "later", delayMs: STOPPED_RECHECK_MS, reason: "stopped_by_user" });
  return null;
}

const dueAt = (messageId: MessageId) =>
  f.db.get<{ at: number }>("SELECT next_attempt_at at FROM actions WHERE type='session.send' AND params->>'$.messageId'=?", messageId)!.at;

describe("a Project Manager stopped by hand", () => {
  const stopPm = (text = "干活") => stopTurn(f.lin.conversationId, pm(), post(text));

  it("holds background and immediate notices, still answers the user, and releases them in order on resume", async () => {
    const stop = stopPm();
    const first = fire("一"), second = fire("二");
    expect(await deliver(pm(), first)).toBeNull();
    expect(await deliver(pm(), second)).toBeNull();

    for (const text of ["现在什么情况", "哪个文件", "谢谢"]) {
      const chat = post(text);
      expect(await deliver(pm(), chat)).toContain(text);
      run(pm(), chat);
      finish(pm(), false, chat);
    }
    expect(stopOf(f.lin.conversationId)).toBe(stop);
    expect(await deliver(pm(), first)).toBeNull();
    expect(hub(pm(), "status", {}).text).toContain(`停止编号 ${stop}`);
    expect(hub(pm(), "status", {}).text).toContain("现在留着 2 条");
    expect(f.ledger.snapshot().conversations.find(c => c.conversation.id === f.lin.conversationId)).toMatchObject({ heldNotices: 2 });

    f.db.run("UPDATE actions SET next_attempt_at=?", f.clock.now + STOPPED_RECHECK_MS);
    const ask = post("继续");
    run(pm(), ask);
    f.enqueued.length = 0;
    expect(hub(pm(), "resume", { stopId: stop }).text).toBe("已恢复，放出 2 条留着的通知，跟下一批送到。");
    expect(f.enqueued.map(a => "messageId" in a.params ? a.params.messageId : 0)).toEqual(expect.arrayContaining([first, second]));
    expect([dueAt(first), dueAt(second)].every(at => at <= f.clock.now)).toBe(true);
    expect(f.ledger.getMessage(stop)!.meta).toMatchObject({ resumedBy: ask });
    expect(await deliver(pm(), first)).toContain("一");
    expect(f.ledger.snapshot().conversations.find(c => c.conversation.id === f.lin.conversationId)).not.toHaveProperty("heldNotices");
  });

  it("repeats the receipt without acting twice, and rejects an old number after the next stop", () => {
    const stop = stopPm();
    fire("一");
    const receipt = hub(pm(), "resume", { stopId: stop });
    expect(hub(pm(), "resume", { stopId: stop })).toEqual(receipt);
    const next = stopPm("再干活");
    expect(next).toBeGreaterThan(stop);
    expect(() => hub(pm(), "resume", { stopId: stop })).toThrow(`停止编号 ${stop} 已经过期`);
    expect(stopOf(f.lin.conversationId)).toBe(next);
    expect(() => hub(pm(), "resume", { stopId: 999_999 })).toThrow();
  });

  it("does not take steering or a withdrawn message for a stop", () => {
    const first = post("一");
    run(pm(), first);
    f.ledger.rewindLastUserMessage(f.lin.conversationId);
    expect(stopOf(f.lin.conversationId)).toBeNull();
    finish(pm(), true, first);
    const second = post("二");
    run(pm(), second);
    f.db.run("UPDATE turns SET stop_source='user' WHERE status='running'");
    finish(pm(), true, second);
    expect(stopOf(f.lin.conversationId)).toBeNull();
  });

  it("keeps one stop for repeated presses and records one made between turns", () => {
    f.ledger.requestStop(f.lin.conversationId);
    const stop = stopOf(f.lin.conversationId);
    expect(stop).not.toBeNull();
    f.ledger.requestStop(f.lin.conversationId);
    expect(stopOf(f.lin.conversationId)).toBe(stop);
  });

  it("does not run the stopped message again when the restart lands before the turn settles", () => {
    const id = post("干活");
    run(pm(), id);
    f.ledger.requestStop(f.lin.conversationId);
    const restarted = createLedger(f.db, { now: () => f.clock.now, pmHomeRoot: f.root });
    expect(restarted.recoverAfterRestart()).toEqual({ resentMessageIds: [], requeuedMessageIds: [], recoveredSessionIds: [] });
    expect(restarted.getMessage(id)!.status).toBe("stopped");
    restarted.close();
  });

  it("survives a restart and a new session", async () => {
    const stop = stopPm();
    const notice = fire("一");
    const restarted = createLedger(f.db, { now: () => f.clock.now, pmHomeRoot: f.root });
    restarted.recoverAfterRestart();
    expect(await deliver(pm(), notice, restarted)).toBeNull();
    restarted.close();
    f.db.run(`INSERT INTO agent_sessions(role,conversation_id,pm_id,vendor,vendor_session_id,generation,cwd,created_at,updated_at)
      SELECT role,conversation_id,pm_id,vendor,'next',generation+1,cwd,created_at,updated_at FROM agent_sessions WHERE id=?`, pm());
    const next = f.db.get<{ id: number }>("SELECT max(id) id FROM agent_sessions")!.id;
    f.db.run("UPDATE messages SET session_id=? WHERE id=?", next, notice);
    expect(await deliver(next, notice)).toBeNull();
    expect(stopOf(f.lin.conversationId)).toBe(stop);
  });

  it("states the stop once in the next delivery", () => {
    const suffix = (id: MessageId) => {
      const agenda = f.ledger.deliverySuffix!(pm(), [id]).agenda;
      f.ledger.applyDriverEvent(pm(), { type: "message.delivered", messageIds: [id], at: ++f.clock.now, ...(agenda && { agenda: { messageId: id, footer: agenda } }) });
      return agenda?.kind === "snapshot" ? agenda.text : "";
    };
    const stop = stopPm();
    expect(suffix(post("怎么样")).split("\n")[0]).toBe(`你被用户停下了（停止编号 ${stop}），后台通知先留着。用户明确说继续后，运行 hub resume ${stop}。`);
    expect(suffix(post("好"))).not.toContain("停止编号");
  });

  it("refuses to resume for a guest", () => {
    const stop = stopPm();
    const guest = post("继续");
    const origin = { kind: "feishu", openId: "ou_guest1", name: "guest", role: "guest", mode: "shared", guestTier: "collaborator", context: [] };
    f.db.run("UPDATE messages SET meta=? WHERE id=?", JSON.stringify({ origin }), guest);
    run(pm(), guest);
    expect(() => hub(pm(), "resume", { stopId: stop })).toThrow();
    expect(stopOf(f.lin.conversationId)).toBe(stop);
  });
});

describe("a Worker stopped by hand", () => {
  let worker: { id: WorkerId; conversation: number; session: SessionId };
  const task = () => f.db.get<{ id: number }>("SELECT max(id) id FROM messages WHERE conversation_id=? AND sender='pm'", worker.conversation)!.id;
  const send = (text: string, resume?: MessageId, extra: object = {}) => hub(pm(), "worker.send", { workerId: worker.id, text, ...(resume !== undefined && { resume }), ...extra });
  const inputs = () => f.db.all("SELECT id FROM messages WHERE conversation_id=? AND sender='pm'", worker.conversation).length;
  beforeEach(() => {
    const { id } = hub(pm(), "worker.start", { title: "查", task: "检查", noWorktree: true }).data.worker;
    const row = f.workerSessionOf(id);
    worker = { id, conversation: row.conversation_id, session: row.id };
  });
  const stopWorker = () => stopTurn(worker.conversation, worker.session, task());

  it("rejects a late send without queueing it, and tells the PM the number", () => {
    const stop = stopWorker();
    const before = inputs();
    expect(() => send("接着做")).toThrow(`用户停了它（停止编号 ${stop}）。用户明确说继续后，加 --resume ${stop} 再发。`);
    expect(() => send("接着做", stop - 1)).toThrow(`停止编号 ${stop}`);
    expect(inputs()).toBe(before);
    expect(f.pmMessages().at(-1)!.text).toContain(`--resume ${stop} --stdin`);
    expect(hub(pm(), "worker.show", { workerId: worker.id }).text).toContain(`停止编号 ${stop}`);
  });

  it.each([{}, { requestId: "r1" }])("resumes once and replays the receipt for the same request %j", async extra => {
    const stop = stopWorker();
    const first = send("接着做", stop, extra);
    const count = inputs();
    expect(await deliver(worker.session, first.data.messageId)).toContain("接着做");
    const again = send("接着做", stop, extra);
    expect(again.data.messageId).toBe(first.data.messageId);
    expect(again.text).toBe(first.text);
    expect(inputs()).toBe(count);
    expect(() => send("换个做法", stop)).toThrow();
    expect(stopOf(worker.conversation)).toBeNull();

    const next = stopTurn(worker.conversation, worker.session, first.data.messageId);
    expect(() => send("接着做", stop, extra)).toThrow(`停止编号 ${next}`);
    expect(inputs()).toBe(count);
  });

  it("answers the user directly without resuming", async () => {
    const stop = stopWorker();
    const chat = post("改到哪了", worker.conversation);
    expect(await deliver(worker.session, chat)).toContain("改到哪了");
    run(worker.session, chat);
    finish(worker.session, false, chat);
    expect(stopOf(worker.conversation)).toBe(stop);
    expect(() => send("接着做")).toThrow(`停止编号 ${stop}`);
  });

  it("sends the assignment again when the Worker was stopped before reading it, even after a direct chat", async () => {
    const brief = f.ledger.getMessage(task())!;
    f.ledger.requestStop(worker.conversation);
    const chat = post("在吗", worker.conversation);
    run(worker.session, chat);
    finish(worker.session, false, chat);
    const { messageId } = send("开始吧", stopOf(worker.conversation)!).data;
    const queued = f.db.all<{ id: number; text: string }>("SELECT id,text FROM messages WHERE session_id=? AND status='queued' ORDER BY id", worker.session);
    expect(queued).toMatchObject([{ text: brief.text }, { id: messageId, text: "开始吧" }]);
    expect(await deliver(worker.session, queued[0]!.id)).toContain("检查");

    run(worker.session, queued[0]!.id);
    f.ledger.requestStop(worker.conversation);
    finish(worker.session, true, queued[0]!.id);
    send("再来", stopOf(worker.conversation)!);
    expect(f.db.all("SELECT 1 FROM messages WHERE session_id=? AND text=?", worker.session, brief.text)).toHaveLength(2);
  });

  it("keeps the assignment of a Worker whose worktree is still being prepared", async () => {
    const { id } = hub(pm(), "worker.start", { title: "写", task: "写代码" }, { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } }).data.worker;
    const row = f.workerSessionOf(id);
    const first = f.db.get<{ id: number }>("SELECT id FROM messages WHERE conversation_id=? AND sender='pm'", row.conversation_id)!.id;
    f.ledger.requestStop(row.conversation_id);
    const stop = stopOf(row.conversation_id)!;
    await f.startWorktree(id);
    expect(f.ledger.getMessage(first)!.status).toBe("queued");
    expect(await deliver(row.id, first)).toBeNull();
    hub(pm(), "worker.send", { workerId: id, text: "开始吧", resume: stop });
    expect(await deliver(row.id, first)).toContain("写代码");
  });

  describe("whose assignment is still unread after the preparation", () => {
    const graphSpec = { title: "Export", steps: [{ key: "export", title: "Export", brief: "写代码" }] };
    /** Stops during a real setup command, the way the daemon wires it, and waits until the preparation has settled. */
    async function prepare(graph: boolean) {
      const id = graph ? f.createGraph(graphSpec).data.graph.nodes[0]!.activeWorkerId!
        : hub(pm(), "worker.start", { title: "写", task: "写代码" }, { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } }).data.worker.id;
      const { id: session, conversation_id: conversation } = f.workerSessionOf(id);
      const brief = f.db.get<{ id: number }>("SELECT id FROM messages WHERE conversation_id=? AND sender='pm'", conversation)!.id;
      const setup = createSetupRunner({ log: () => {} });
      const { id: ran } = await new Promise<{ id: string }>(resolve => {
        const unwire = wireSessionStopHandler({ ledger: f.ledger, setup, driver: { interrupt: async () => {} } as never, isClosing: () => false, log: () => {} });
        f.ledger.onSetupStarted(id);
        setup.start({ workerId: id, sessionId: session, command: "sleep 30", cwd: f.repoDir, rootPath: f.repoDir, logPath: join(f.root, "setup.log"),
          onDone: outcome => { unwire(); f.ledger.onWorktreeCreated(id, "c0ffee", outcome); resolve({ id: outcome.kind }); } });
        f.ledger.requestStop(conversation);
      });
      expect(ran).toBe("stopped");
      return { id, session, conversation, brief, stop: stopOf(conversation)! };
    }

    it.each([false, true])("answers the user, releases nothing else, and sends the assignment first and once on resume (graph step: %s)", async graph => {
      const { id, session, conversation, brief, stop } = await prepare(graph);
      expect(f.ledger.getMessage(brief)!.status).toBe("queued");
      const pmBefore = f.pmMessages().length;

      const chat = post("现在什么状态", conversation);
      expect(await deliver(session, chat)).toBe("现在什么状态");
      expect(await deliver(session, brief)).toBeNull();
      run(session, chat);
      f.ledger.applyDriverEvent(session, { type: "agent.text", uuid: "status", text: "还没开始", at: ++f.clock.now });
      finish(session, false, chat);

      expect(stopOf(conversation)).toBe(stop);
      expect(f.ledger.getMessage(brief)!.status).toBe("queued");
      // The PM may read the chat, but nothing credits it to the assignment or closes the step.
      expect(f.pmMessages().slice(pmBefore).map(m => m.meta)).toMatchObject(graph ? [] : [{ event: "report", status: "unformatted", answeredPmInput: "unknown" }]);
      expect(f.db.get("SELECT status FROM workers WHERE id=?", id)).toEqual({ status: "open" });
      expect(hub(pm(), "worker.show", { workerId: id }).text).toContain(`停止编号 ${stop}`);
      if (graph) expect(f.showGraph().nodes[0]).toMatchObject({ status: "running", activeWorkerId: id });

      const sent = hub(pm(), "worker.send", { workerId: id, text: "开始吧", resume: stop }).data.messageId;
      expect(f.ledger.waitsForFirstTurn(session, sent)).toBe(true);
      expect(await deliver(session, brief)).toContain("写代码");
      run(session, brief);
      expect(f.ledger.waitsForFirstTurn(session, sent)).toBe(false);
      expect(f.db.all("SELECT id FROM messages WHERE conversation_id=? AND text LIKE '%写代码%'", conversation)).toEqual([{ id: brief }]);
    });

    it("keeps the assignment through another stop during the chat, and checks again after an await", async () => {
      const { id, session, conversation, brief, stop } = await prepare(false);
      const chat = post("现在什么状态", conversation);
      run(session, chat);
      f.ledger.requestStop(conversation);
      finish(session, true, chat);
      const next = stopOf(conversation)!;
      expect(next).toBeGreaterThan(stop);
      expect(f.ledger.getMessage(brief)!.status).toBe("queued");

      const late = post("还在吗", conversation);
      const sent = vi.fn(async () => ({ kind: "written" as const }));
      const ledger = { ...f.ledger, graphDeliveryProbeTarget: () => ({ graphId: 1, repoFolder: null, branches: [] }) as never,
        reconcileWorktreeBranches: async () => { hub(pm(), "worker.send", { workerId: id, text: "开始吧", resume: next }); } };
      const result = await createSessionSendHandler({
        ledger: ledger as never, sessions: createSessionStore(f.db), tokens: { revoke: vi.fn() }, now: () => f.clock.now,
        driver: { start: vi.fn(), end: vi.fn(), isBusy: () => false, send: sent },
      })(sendAction(session, late));
      expect(result).toMatchObject({ kind: "later", reason: "worker_not_started" });
      expect(sent).not.toHaveBeenCalled();
      expect(await deliver(session, brief)).toContain("写代码");
    });

    it("still makes everything wait for the assignment when nobody stopped the Worker", async () => {
      const { id } = hub(pm(), "worker.start", { title: "写", task: "写代码" }, { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } }).data.worker;
      await f.startWorktree(id);
      const { id: session, conversation_id: conversation } = f.workerSessionOf(id);
      expect(f.ledger.waitsForFirstTurn(session, post("现在什么状态", conversation))).toBe(true);
    });

    it("still refuses the user while the workspace is not ready", () => {
      const { id } = hub(pm(), "worker.start", { title: "写", task: "写代码" }, { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } }).data.worker;
      const { id: session, conversation_id: conversation } = f.workerSessionOf(id);
      f.ledger.requestStop(conversation);
      expect(() => post("现在什么状态", conversation)).toThrow("还在准备");
      expect(f.ledger.waitsForFirstTurn(session, 9_999)).toBe(true);
    });
  });

  it("holds a step decision for a stopped Worker, tells the PM, and sends it ahead of the resume", async () => {
    const graph = f.createGraph({ title: "Export", steps: [{ key: "export", title: "Export", brief: "Add export" }] }).data.graph;
    const id = graph.nodes[0]!.activeWorkerId!;
    await f.startWorktree(id);
    const row = f.workerSessionOf(id);
    const { messageId } = hub(pm(), "ask", { node: "export", text: "Which format?", options: ["CSV", "JSON"] }).data;
    const brief = f.db.get<{ id: number }>("SELECT max(id) id FROM messages WHERE session_id=? AND sender='pm'", row.id)!.id;
    const stop = stopTurn(row.conversation_id, row.id, brief);
    f.ledger.decideTaskNode(graph.id, "export", { clientId: "answer", askMessageId: messageId, choice: "CSV" });
    const decision = f.db.get<{ id: number }>("SELECT max(id) id FROM messages WHERE session_id=? AND sender='pm'", row.id)!.id;
    expect(await deliver(row.id, decision)).toBeNull();
    expect(f.pmMessages().at(-1)!.text).toContain(`--resume ${stop}`);
    const sent = hub(pm(), "worker.send", { workerId: id, text: "继续", resume: stop }).data.messageId;
    expect(sent).toBeGreaterThan(decision);
    expect(f.ledger.getMessage(decision)!.status).toBe("queued");
    expect(await deliver(row.id, decision)).toContain("CSV");
  });

  it("does not run the time budget of a stopped Worker or let the overdue check restart it", () => {
    const stop = stopWorker();
    const before = inputs();
    f.clock.now += DEFAULT_WORKER_MAX_TIME_MS * 3;
    f.ledger.recoverAfterRestart();
    expect(stopOf(worker.conversation)).toBe(stop);
    expect(inputs()).toBe(before);
  });

  it("does not count a finished Worker as stopped", () => {
    f.workerTurn(worker.id, reportBlock({ status: "做完了", summary: "完成" }));
    expect(stopOf(worker.conversation)).toBeNull();
    expect(() => send("再改一处")).not.toThrow();
    hub(pm(), "worker.end", { workerId: worker.id });
    f.ledger.requestStop(worker.conversation);
    expect(stopOf(worker.conversation)).toBeNull();
  });
});
