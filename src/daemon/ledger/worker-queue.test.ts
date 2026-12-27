import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { HubArgs, HubCallContext } from "../../shared/index.ts";
import { workerOpsFixture } from "./test-helpers.ts";
import { pmAgendaOf } from "./pm-agenda.ts";
import { createWorkerExit } from "../worker-exit.ts";
import { createResolveFolder } from "./files.ts";
import { createLedger, type LedgerOptions } from "./index.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(() => f.close());

const worktree: HubCallContext = { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } };
const job = (title: string, extra: Partial<HubArgs<"worker.start">> = {}): HubArgs<"worker.start"> =>
  ({ title, task: `Task ${title}`, queue: "lab", requestId: `req-${title}`, ...extra });
const start = (args: HubArgs<"worker.start">, context: HubCallContext = worktree, sessionId = f.pm.sessionId) =>
  f.ledger.hubCall(sessionId, "worker.start", args, context);
const sessionOf = (id: number) => f.sessionOf(id);
const workerConversation = (id: number) => f.db.get<{ c: number }>("SELECT worker_conversation_id c FROM workers WHERE id=?", id)!.c;
/** Queue notices queued for the PM, and whether a delivery to the PM session was enqueued for each. */
const queueNotices = () => f.db.all<{ id: number; text: string; status: string | null; sent: number }>(
  `SELECT m.id, m.text, m.status, (SELECT count(*) FROM actions a WHERE a.type='session.send' AND json_extract(a.params,'$.messageId')=m.id
     AND json_extract(a.params,'$.sessionId')=?) sent
     FROM messages m WHERE m.sender='system' AND json_extract(m.meta,'$.source')='worker_queue' ORDER BY m.id`, f.pm.sessionId,
);
const reopen = (extra: Partial<LedgerOptions>) => {
  const dataHome = join(f.root, "state");
  return createLedger(f.db, {
    now: f.now, dataHome, pmHomeRoot: join(dataHome, "pm-home"), worktreesDir: join(dataHome, "worktrees"),
    resolveFolder: createResolveFolder({ dataHome, userHome: f.root }), osSandboxed: () => true, ...extra,
  });
};

/** Everything that would make a Worker run: brief, actions, timer, started line. */
function trace(id: number) {
  const session = sessionOf(id);
  return {
    briefs: f.db.get<{ n: number }>("SELECT count(*) n FROM messages WHERE session_id=? AND sender='pm'", session)!.n,
    actions: f.db.all<{ type: string }>(
      `SELECT type FROM actions WHERE json_extract(params,'$.workerId')=? OR json_extract(params,'$.sessionId')=? ORDER BY id`, id, session,
    ).map(a => a.type).filter(t => t !== "session.end"),
    timer: f.db.get("SELECT 1 x FROM worker_turn_timeouts WHERE worker_id=?", id) !== undefined,
    started: f.db.get<{ n: number }>(
      "SELECT count(*) n FROM messages WHERE worker_id=? AND kind='worker' AND json_extract(meta,'$.event')='started'", id,
    )!.n,
  };
}
const idle = { briefs: 0, actions: [], timer: false, started: 0 };
const launched = { briefs: 1, actions: ["worktree.create"], timer: true, started: 1 };

describe("explicit worker queue", () => {
  it("starts only the head and releases the next Worker when the head ends, never earlier", () => {
    const a = start(job("A"));
    const b = start(job("B"));
    const c = start(job("C"));
    expect(a.data.queue).toEqual({ name: "lab", waiting: false, headWorkerId: a.data.worker.id, ahead: 0, blocked: null });
    expect(b.data.queue).toEqual({ name: "lab", waiting: true, headWorkerId: a.data.worker.id, ahead: 1, blocked: null });
    expect(c.data.queue).toMatchObject({ waiting: true, headWorkerId: a.data.worker.id, ahead: 2 });
    expect(b.text).toMatch(new RegExp(`等 #${a.data.worker.id} 收工.*尚未开工`, "s"));
    const [ia, ib, ic] = [a.data.worker.id, b.data.worker.id, c.data.worker.id];
    expect(trace(ia)).toEqual(launched);
    expect(trace(ib)).toEqual(idle);
    expect(trace(ic)).toEqual(idle);

    f.db.run("UPDATE workers SET base_commit='abc' WHERE id=?", ia);
    const input = f.begin(ia);
    f.emit(ia, { type: "agent.text", uuid: "r-" + input, text: "done", at: f.now() });
    f.end(ia);
    f.advance(3_600_000);
    f.ledger.hubCall(f.pm.sessionId, "worker.send", { workerId: ia, text: "one more" });
    expect(trace(ib)).toEqual(idle);

    const ended = f.ledger.hubCall(f.pm.sessionId, "worker.end", { workerId: ia });
    expect(ended.text).toContain(`同队的 Worker #${ib} 已轮到`);
    expect(trace(ib)).toEqual(launched);
    expect(trace(ic)).toEqual(idle);
    expect(f.ledger.hubCall(f.pm.sessionId, "worker.end", { workerId: ia }).text).toContain("什么也没做");
    expect(trace(ic)).toEqual(idle);
    f.ledger.hubCall(f.pm.sessionId, "worker.end", { workerId: ib });
    expect(trace(ic)).toEqual(launched);
  });

  it("cancels a waiting Worker without starting it and keeps the head in front", () => {
    const ia = start(job("A")).data.worker.id;
    const ib = start(job("B")).data.worker.id;
    const ic = start(job("C")).data.worker.id;
    const cancelled = f.ledger.hubCall(f.pm.sessionId, "worker.end", { workerId: ib });
    expect(cancelled.text).toContain("从没开工");
    expect(cancelled.text).not.toMatch(/worktree .* 还在/);
    expect(trace(ib)).toEqual(idle);
    expect(trace(ic)).toEqual(idle);
    expect(f.ledger.listEndedWorktreeWorkers().map(x => x.workerId)).not.toContain(ib);
    f.ledger.hubCall(f.pm.sessionId, "worker.end", { workerId: ia });
    expect(trace(ib)).toEqual(idle);
    expect(trace(ic)).toEqual(launched);
  });

  it("refuses to feed, time or recover a waiting Worker through any entry", () => {
    const head = start(job("A")).data.worker.id;
    const waiting = start(job("B", { noWorktree: true }), {}).data.worker;
    const wt = start(job("C")).data.worker;
    for (const id of [waiting.id, wt.id]) {
      expect(() => f.ledger.hubCall(f.pm.sessionId, "worker.send", { workerId: id, text: "hi" })).toThrow(/还在排队/);
      expect(() => f.ledger.hubCall(f.pm.sessionId, "worker.max-time", { workerId: id, maxTimeMs: 600_000 })).toThrow(/还在排队/);
      const conversationId = f.db.get<{ c: number }>("SELECT worker_conversation_id c FROM workers WHERE id=?", id)!.c;
      expect(() => f.ledger.postUserMessage({ conversationId, clientId: `c-${id}`, text: "hello" }))
        .toThrow(/还在排队/);
      expect(f.ledger.getWorktreeTask(id)).toBeNull();
      expect(f.ledger.queueWaitingSession?.(sessionOf(id))).toBe(true);
    }
    f.db.run("UPDATE actions SET status='done'");
    f.ledger.recoverAfterRestart();
    expect(f.db.all("SELECT type, json_extract(params,'$.workerId') AS worker FROM actions WHERE status='pending'")).toEqual([{ type: "worktree.create", worker: head }]);
    expect(trace(waiting.id)).toEqual(idle);
    expect(trace(wt.id)).toEqual(idle);
    expect(pmAgendaOf(f.db, f.pm.pm.id, f.now()).outside.map(item => "workerId" in item ? item.workerId : null)).not.toContain(wt.id);
  });

  it("keeps queues apart per project and PM and leaves plain dispatch untouched", () => {
    const otherFolder = join(f.root, "other");
    mkdirSync(otherFolder);
    const other = f.ledger.createPm({ name: "PM2", vendor: "claude", persona: "" });
    f.ledger.hubCall(other.sessionId, "project.create", { folder: otherFolder });
    const a = start(job("A")).data.worker.id;
    const x = start(job("X"), worktree, other.sessionId);
    expect(x.data.queue).toMatchObject({ waiting: false, ahead: 0 });
    expect(trace(x.data.worker.id)).toEqual(launched);
    const d = start(job("D", { queue: "lab-2" })).data;
    const e = start({ title: "E", task: "Plain" }, worktree).data;
    expect(d.queue).toMatchObject({ waiting: false });
    expect(e.queue).toBeUndefined();
    expect(trace(d.worker.id)).toEqual(launched);
    expect(trace(e.worker.id)).toEqual(launched);
    expect(f.db.get("SELECT 1 x FROM worker_queue_entries WHERE worker_id=?", e.worker.id)).toBeUndefined();
    const y = start(job("Y"), worktree, other.sessionId).data;
    expect(y.queue).toMatchObject({ waiting: true, headWorkerId: x.data.worker.id });
    f.ledger.hubCall(f.pm.sessionId, "worker.end", { workerId: a });
    expect(trace(y.worker.id)).toEqual(idle);
  });

  it("replays a request by id without a second Worker and rejects a changed queue", () => {
    const a = start(job("A"));
    const b = start(job("B"));
    const again = start(job("B"));
    expect(again.data.worker.id).toBe(b.data.worker.id);
    expect(again.data.queue).toMatchObject({ waiting: true, headWorkerId: a.data.worker.id });
    expect(again.text).toMatch(/没有重复派工[\s\S]*已排队/);
    expect(() => start(job("B", { queue: "other" }))).toThrow(/request-id/);
    expect(f.db.get<{ n: number }>("SELECT count(*) n FROM workers")!.n).toBe(2);
    expect(trace(b.data.worker.id)).toEqual(idle);
  });

  it("groups a queued Worker like any start, keeps the legacy label, and preserves order on rename", () => {
    const ia = start(job("A")).data.worker.id;
    const b = start(job("B", { newGroup: "Lab work" }));
    expect(b.data.worker.taskGroup).toMatchObject({ name: "Lab work" });
    expect(b.data.queue).toMatchObject({ waiting: true, ahead: 1 });
    expect(b.text).toContain("任务组 G");
    const members = f.ledger.hubCall(f.pm.sessionId, "group.show", { groupId: b.data.worker.taskGroup!.id });
    expect(members.data.items).toMatchObject([{ workerId: b.data.worker.id, preparing: false, queued: true }]);
    expect(members.text).toContain(`#${b.data.worker.id} B，排队中（未开工）`);
    expect(members.text).not.toContain("准备中");
    expect(() => f.hub("group.set", { groupId: b.data.worker.taskGroup!.id, status: "closed", requestId: "close" })).toThrow(/在岗/);
    const c = start(job("C", { group: "legacy" }));
    expect(c.data.queue).toMatchObject({ waiting: true, ahead: 2 });
    expect(c.data.worker.workerGroup).toBe("legacy");
    expect(() => start(job("D", { newGroup: "X", group: "legacy" }))).toThrow(/--group/);
    f.ledger.hubCall(f.pm.sessionId, "group.set", { groupId: b.data.worker.taskGroup!.id, name: "Renamed" });
    expect(f.hub("group.show", { groupId: b.data.worker.taskGroup!.id }).data).toMatchObject({
      group: { name: "Renamed" }, items: [{ workerId: b.data.worker.id, queued: true }],
    });
    f.ledger.hubCall(f.pm.sessionId, "worker.end", { workerId: ia });
    expect(trace(b.data.worker.id)).toEqual(launched);
    expect(trace(c.data.worker.id)).toEqual(idle);
  });

  it("moves a waiting Worker into the head's group without changing queue order", () => {
    const a = start(job("A", { newGroup: "Destination" })).data.worker;
    const b = start(job("B", { newGroup: "Source" })).data.worker;
    const c = start(job("C")).data.worker;
    const groupId = a.taskGroup!.id;
    const fromGroupId = b.taskGroup!.id;
    expect(f.hub("group.show", { groupId }).data.items).toMatchObject([{ workerId: a.id }]);
    expect(f.hub("group.show", { groupId: fromGroupId }).data.items).toMatchObject([{ workerId: b.id, queued: true }]);
    f.hub("group.set", { groupId, add: [b.id], fromGroupId });
    expect(f.hub("group.show", { groupId: fromGroupId }).data.items).toEqual([]);
    const members = f.hub("group.show", { groupId }).data.items;
    expect(members).toHaveLength(2);
    expect(members).toContainEqual(expect.objectContaining({ workerId: a.id }));
    expect(members).toContainEqual(expect.objectContaining({ workerId: b.id, queued: true, preparing: false }));
    for (const [workerId, ahead] of [[b.id, 1], [c.id, 2]] as const) {
      expect(f.hub("worker.show", { workerId }).data.queue).toEqual({
        name: "lab", waiting: true, headWorkerId: a.id, ahead, blocked: null,
      });
      expect(trace(workerId)).toEqual(idle);
    }
    f.hub("worker.end", { workerId: a.id });
    expect(trace(b.id)).toEqual(launched);
    expect(trace(c.id)).toEqual(idle);
  });

  it("closes the whole queue on archive without starting anyone", () => {
    start(job("A"));
    const ib = start(job("B")).data.worker.id;
    f.ledger.archivePm(f.pm.pm.id);
    expect(trace(ib)).toEqual(idle);
    expect(f.db.get<{ status: string }>("SELECT status FROM workers WHERE id=?", ib)!.status).toBe("ended");
  });

  it("advances when the head's worktree finally fails and when it is ended by the user", () => {
    const ia = start(job("A")).data.worker.id;
    const ib = start(job("B")).data.worker.id;
    const ic = start(job("C")).data.worker.id;
    const action = f.db.get<{ id: number; dedupe_key: string; params: string }>("SELECT id, dedupe_key, params FROM actions WHERE type='worktree.create' AND json_extract(params,'$.workerId')=?", ia)!;
    f.ledger.onActionFailed({ id: action.id, type: "worktree.create", dedupeKey: action.dedupe_key, params: JSON.parse(action.params), status: "running",
      attempts: 3, nextAttemptAt: 0, lastError: null, createdAt: 0, updatedAt: 0 }, "disk full");
    expect(f.db.get("SELECT status FROM workers WHERE id=?", ia)).toEqual({ status: "ended" });
    expect(trace(ib)).toEqual(launched);
    expect(trace(ic)).toEqual(idle);
    expect(f.hub("worker.show", { workerId: ic }).data.queue).toMatchObject({ waiting: true, headWorkerId: ib, ahead: 1 });
    f.ledger.endWorkerConversation(workerConversation(ib));
    expect(trace(ic)).toEqual(launched);
  });

  it("rolls the release back with a failed end and releases exactly once on retry", () => {
    const ia = start(job("A")).data.worker.id;
    const ib = start(job("B")).data.worker.id;
    f.db.exec("CREATE TEMP TRIGGER fail_record BEFORE INSERT ON hub_calls WHEN NEW.command='worker.end' BEGIN SELECT RAISE(ABORT,'disk I/O'); END");
    expect(() => f.ledger.hubCall(f.pm.sessionId, "worker.end", { workerId: ia })).toThrow(/disk I\/O/);
    expect(f.db.get<{ status: string }>("SELECT status FROM workers WHERE id=?", ia)!.status).toBe("open");
    expect(trace(ib)).toEqual(idle);
    f.db.exec("DROP TRIGGER fail_record");
    f.ledger.hubCall(f.pm.sessionId, "worker.end", { workerId: ia });
    f.ledger.hubCall(f.pm.sessionId, "worker.end", { workerId: ia });
    expect(trace(ib)).toEqual(launched);
  });

  it("lets the head end when the next Worker cannot start, delivers the reason to the PM, and holds the queue until the PM acts", () => {
    const [ia, ib, ic, id] = ["A", "B", "C", "D"].map(t => start(job(t)).data.worker.id) as [number, number, number, number];
    f.db.exec(`CREATE TEMP TRIGGER fail_b BEFORE INSERT ON messages WHEN NEW.worker_id=${ib} BEGIN SELECT RAISE(ABORT,'project folder gone'); END`);
    f.ledger.endWorkerConversation(workerConversation(ia));
    f.db.exec("DROP TRIGGER fail_b");
    expect(f.db.get<{ status: string }>("SELECT status FROM workers WHERE id=?", ia)!.status).toBe("ended");
    expect(trace(ib)).toEqual(idle);
    const [notice, ...extra] = queueNotices();
    expect(extra).toEqual([]);
    expect(notice).toMatchObject({ status: "queued", sent: 1 });
    for (const part of [`Worker #${ib}`, "project folder gone", "需要处理", `worker end ${ib}`]) expect(notice!.text).toContain(part);
    const shown = f.ledger.hubCall(f.pm.sessionId, "worker.show", { workerId: ib });
    expect(shown.data.queue).toMatchObject({ waiting: true, headWorkerId: ib, blocked: expect.stringContaining("project folder gone") });
    expect(shown.text).toContain("需要处理");
    expect(shown.text).not.toContain("自动开工");
    expect(shown.text).not.toContain(`等 #${ib}`);
    expect(f.ledger.hubCall(f.pm.sessionId, "worker.list", {}).text).toMatch(new RegExp(`#${ib} B，排队中（队列 lab，开工受阻，需要处理，未开工）`));
    expect(() => f.ledger.hubCall(f.pm.sessionId, "worker.send", { workerId: ib, text: "go" })).toThrow(/需要处理|没能开工/);

    f.ledger.hubCall(f.pm.sessionId, "worker.end", { workerId: ic });
    expect(trace(ib)).toEqual(idle);
    expect(queueNotices()).toHaveLength(1);
    expect(f.ledger.isSystemMessageCurrent!(notice!.id)).toBe(true);
    f.ledger.hubCall(f.pm.sessionId, "worker.end", { workerId: ib });
    expect(f.ledger.isSystemMessageCurrent!(notice!.id)).toBe(false);
    expect(trace(ib)).toEqual(idle);
    expect(trace(id)).toEqual(launched);
  });

  it("re-checks start compatibility when a persisted waiting Worker reaches the front after a restart", () => {
    const ia = start(job("A")).data.worker.id;
    const ib = start(job("B")).data.worker.id;
    const restarted = reopen({ workerExit: createWorkerExit(f.db, () => { throw new Error("no launch"); }) });
    expect(() => restarted.hubCall(f.pm.sessionId, "worker.start", job("Z"), worktree)).toThrow(/受保护启动/);
    const ended = restarted.hubCall(f.pm.sessionId, "worker.end", { workerId: ia });
    expect(ended.text).toContain("受保护启动");
    expect(f.db.get<{ status: string }>("SELECT status FROM workers WHERE id=?", ia)!.status).toBe("ended");
    expect(trace(ib)).toEqual(idle);
    expect(f.db.get<{ p: string | null }>("SELECT pending_start p FROM worker_queue_entries WHERE worker_id=?", ib)!.p).not.toBeNull();
    expect(queueNotices().map(n => n.text)).toEqual([expect.stringContaining("受保护启动")]);
    expect(restarted.hubCall(f.pm.sessionId, "worker.show", { workerId: ib }).text).toContain("需要处理");
  });

  it("refuses combinations it cannot gate before writing anything", () => {
    for (const extra of [{ node: "n" }, { slot: "lab" }, { noOuterSandbox: true }] as const) {
      expect(() => start(job("Z", extra))).toThrow(/--queue|保护|资源/);
    }
    expect(() => start(job("Z", { queue: "Bad Name" }))).toThrow(/--queue/);
    expect(() => start({ title: "Z", task: "t", queue: "lab" })).toThrow(/request-id/);
    expect(f.db.get<{ n: number }>("SELECT count(*) n FROM workers")!.n).toBe(0);
  });

  it("lists and shows waiting Workers without counting them as preparing", () => {
    const ia = start(job("A")).data.worker.id;
    const ib = start(job("B")).data.worker.id;
    const list = f.ledger.hubCall(f.pm.sessionId, "worker.list", {}).text;
    expect(list).toMatch(new RegExp(`#${ib} B，排队中（队列 lab，等 #${ia} 收工，未开工）`));
    expect(list).toMatch(new RegExp(`#${ia} A，队列 lab，`));
    const shown = f.ledger.hubCall(f.pm.sessionId, "worker.show", { workerId: ib });
    expect(shown.data.queue).toMatchObject({ waiting: true, headWorkerId: ia });
    expect(shown.text).toContain("开工时才建");
    expect(shown.text).not.toContain("准备中");
  });
});
