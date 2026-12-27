import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { expect, it } from "vitest";
import { API_PATHS, type StateSnapshot } from "../../shared/api.ts";
import { workerOpsFixture } from "../ledger/test-helpers.ts";
import { TURN_HISTORY_RETENTION_DAYS, WORKER_RETENTION_MS } from "../../shared/limits.ts";
import { createSessionStore } from "../store/index.ts";
import { createUiServer } from "./server.ts";

it("serves the same scoped pages through authenticated GET and rejects mixed, stale and foreign queries", async () => {
  const f = workerOpsFixture();
  const token = "group-route-test-token";
  const host = "127.0.0.1:4319";
  const app = createUiServer({ ledger: f.ledger, token, port: 4319, staticDir: f.root,
    uploadsDir: join(f.root, "uploads"), sentFilesDir: join(f.root, "sent") });
  try {
    const pmId = f.pm.pm.id;
    const other = f.ledger.createPm({ name: "Other", persona: "" });
    const job = { title: "Investigate", task: "Find out", noWorktree: true };
    const first = f.hub("worker.start", { ...job, newGroup: "Export", requestId: "one" }).data.worker;
    const groupId = first.taskGroup!.id;
    f.hub("worker.start", { ...job, groupId, requestId: "two" });
    const url = API_PATHS.taskGroups(pmId, { groupId, section: "active", limit: 1 });
    expect((await app.inject({ method: "GET", url, headers: { host } })).statusCode).toBe(401);
    const login = await app.inject({ method: "GET", url: "/auth?token=" + token, headers: { host } });
    const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
    const get = (path: string) => app.inject({ method: "GET", url: path, headers: { host, cookie } });
    const state = (await get(API_PATHS.state)).json();
    expect(state.workCapabilities).toMatchObject({ groups: true, windows: true });
    expect(state.bootId).toBeTruthy();
    const stamp = () => ({ bootId: state.bootId, seq: f.ledger.currentChangeSeq() });
    const page = (await get(url)).json();
    expect(page).toEqual({ ...f.ledger.taskGroupPage(pmId, { groupId, section: "active", limit: 1 }), ...stamp() });
    expect(page.seq).toBe(state.seq);
    const next = (await get(url + "&cursor=" + page.next)).json();
    expect(next.items[0].workerId).toBe(first.id);
    expect(next).toEqual({ ...f.ledger.taskGroupPage(pmId, { groupId, section: "active", limit: 1, cursor: page.next }), ...stamp() });
    expect((await get(url + "&history=true")).statusCode).toBe(400);
    expect((await get(url + "&groupId=2")).statusCode).toBe(400);
    expect((await get(url + "&pmId=2")).statusCode).toBe(400);
    expect((await get(API_PATHS.taskGroups(other.pm.id, { groupId }))).statusCode).toBe(404);
    f.hub("worker.end", { workerId: first.id });
    expect((await get(url + "&cursor=" + page.next)).statusCode).toBe(409);
    const byName = API_PATHS.taskGroups(pmId, { name: "Export" });
    expect((await get(byName)).json()).toEqual(f.hub("group.show", { name: "Export" }).data);
    const members = { window: "members", groupId, section: "history", around: "worker:" + first.id } as const;
    const anchored = API_PATHS.taskGroups(pmId, members);
    expect((await app.inject({ method: "GET", url: anchored, headers: { host } })).statusCode).toBe(401);
    const history = (await get(anchored)).json();
    expect(history.items).toMatchObject([{ workerId: first.id }]);
    expect(history).toEqual({ ...f.ledger.taskGroupPage(pmId, members), ...stamp() });
    expect(history.seq).toBeGreaterThan(page.seq);
    expect(history.seq).toBe((await get(API_PATHS.state)).json().seq);
    expect((await get(API_PATHS.taskGroups(other.pm.id, members))).statusCode).toBe(404);
    expect((await get(anchored + "&messageId=1")).statusCode).toBe(400);
    const exact = { window: "workers", search: "#" + first.id } as const;
    const foreign = (await get(API_PATHS.taskGroups(other.pm.id, exact))).json();
    expect(foreign.items).toEqual([]);
    expect(foreign).toEqual({ ...f.ledger.taskGroupPage(other.pm.id, exact), ...stamp() });
  } finally {
    await app.close();
    await f.close();
  }
});

it.each(["turn", "messages"])("tracks %s retention across the stream, snapshot and HTTP pages", async kind => {
  const f = workerOpsFixture();
  const token = "retention-route-test-token";
  const host = "127.0.0.1:4319";
  const app = createUiServer({ ledger: f.ledger, token, port: 4319, staticDir: f.root,
    uploadsDir: join(f.root, "uploads"), sentFilesDir: join(f.root, "sent") });
  try {
    const login = await app.inject({ method: "GET", url: "/auth?token=" + token, headers: { host } });
    const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
    const get = async (url: string) => (await app.inject({ method: "GET", url, headers: { host, cookie } })).json();
    const pm = f.pm.pm.id;
    const job = { title: "Inspect", task: "Check", noWorktree: true };
    const workerId = f.hub("worker.start", job).data.worker.id;
    const input = f.begin(workerId);
    if (kind === "messages") f.emit(workerId, { type: "agent.text", uuid: "reply-" + input, at: f.now(),
      text: "=== 汇报 ===\n状态: 做完了\n摘要: Checked\n=== 汇报结束 ===" });
    f.end(workerId, { ok: kind === "messages" });
    f.hub("worker.end", { workerId });
    createSessionStore(f.db).update(f.sessionOf(workerId), { status: "ended", pid: null });
    f.db.run("UPDATE actions SET status='done' WHERE status IN ('pending','running')");
    f.advance(kind === "turn" ? (TURN_HISTORY_RETENTION_DAYS + 1) * 86_400_000 : WORKER_RETENTION_MS);
    const other = f.hub("worker.start", job).data.worker.id;
    f.begin(other);
    f.end(other, { ok: false });
    f.hub("worker.end", { workerId: other });
    const { bootId } = await get(API_PATHS.state);
    const query = { ids: [], workerIds: [workerId, other] };
    const read = async () => {
      const state: StateSnapshot = await get(API_PATHS.state);
      const stamp = { bootId, seq: f.ledger.currentChangeSeq() };
      expect({ bootId: state.bootId, seq: state.seq }).toEqual(stamp);
      const lookup = await get(API_PATHS.conversationsLookup(query));
      expect(lookup).toEqual({ ...f.ledger.lookupConversations(query), ...stamp });
      const page = await get(API_PATHS.taskGroups(pm, { window: "recent" }));
      expect(page).toEqual({ ...f.ledger.taskGroupPage(pm, { window: "recent" }), ...stamp });
      expect(await get(API_PATHS.completedWork(pm, null))).toEqual({ ...f.ledger.completedWork(pm, null, 50), ...stamp });
      return query.workerIds.map(id => {
        const completion = state.conversations.find(c => c.workerId === id)!.completion!;
        expect(page.items).toContainEqual(expect.objectContaining({ workerId: id, completion }));
        expect(lookup.conversations).toContainEqual(expect.objectContaining({ workerId: id, completion }));
        return completion;
      });
    };
    let [prior, unaffected] = await read();
    expect(prior!.outcome).toBe(kind === "turn" ? "failed" : "done");
    let changed = false;
    for (let i = 0; i < 40; i++) {
      const seq = f.ledger.currentChangeSeq();
      const batch = kind === "turn" ? f.ledger.purgeGrowingTables(f.now(), 1) : f.ledger.purgeExpiredWorkerConversations(f.now(), 1);
      expect(batch.rows).toBeLessThanOrEqual(1);
      const [completion, current] = await read();
      expect(current).toEqual(unaffected);
      const replay = f.ledger.changesSince(seq);
      if (replay.kind !== "ok") throw Error("Missing replay");
      const updates = replay.changes.filter(c => c.type === "worker.ended");
      if (!isDeepStrictEqual(prior, completion)) {
        expect(updates).toMatchObject([{ data: { workerId, evidenceRemoved: true, completion } }]);
        expect(f.ledger.currentChangeSeq()).toBeGreaterThan(seq);
        changed = true;
      } else expect(updates).toEqual([]);
      prior = completion;
      if (!batch.more) break;
    }
    expect(changed).toBe(true);
    expect(prior?.outcome).toBe("ended");
    expect(prior?.sourceMessageId).toBeUndefined();
    if (kind === "turn") expect(prior?.turnId).toBeUndefined();
    else expect(f.ledger.lookupConversations(query).conversations.find(c => c.workerId === workerId)?.conversation.purgedAt).toBe(f.now());
  } finally {
    await app.close();
    await f.close();
  }
});
