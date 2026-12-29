import { expect, it } from "vitest";
import type { HubArgs } from "../../shared/hub.ts";
import { setActionStatus } from "../actions/queue.ts";
import { createSessionStore } from "../store/session-store.ts";
import { createPmFrictionFixture, reportBlock } from "./pm-friction-fixture.ts";

it.each(["notice", "action", "quota", "checklist"])("keeps keyword pages stable during repeated %s writes", async kind => {
  const { ledger, lin, db, enqueued, clock, close } = createPmFrictionFixture();
  const { sessionId, conversationId } = lin;
  const store = createSessionStore(db);
  try {
    const post = (text: string) => ledger.postUserMessage({ conversationId, clientId: text, text }).messageId;
    const first = post("match a"), last = post("match b");
    const action = enqueued.at(-1)!;
    ledger.hubCall(sessionId, "trigger.add", { name: "watch", on: "watch", body: "match" });
    const rule = ledger.triggers.load()[0]!;
    if (kind === "checklist") {
      ledger.hubCall(sessionId, "checklist", { kind: "set", titles: ["previous"] });
      db.run("INSERT INTO session_checklist_turns SELECT session_id, snapshot FROM session_checklists WHERE session_id=?", sessionId);
    }
    const write = () => {
      const at = ++clock.now;
      switch (kind) {
        case "notice": return ledger.triggers.commit(rule, { lastFireAt: at, message: "match" });
        case "action": return setActionStatus(db, action.id, { status: "pending", nextAttemptAt: at }, at);
        case "quota": return store.update(sessionId, { rateLimit: { status: "allowed", resetsAt: null, windows: {} } });
        case "checklist": return ledger.hubCall(sessionId, "checklist", { kind: "set", titles: [`match ${at}`] });
      }
    };
    async function search(args: HubArgs<"search">) {
      const gen = ledger.searchBatches!(sessionId, args);
      let step = gen.next();
      while (!step.done) {
        await step.value;
        write();
        step = gen.next();
      }
      return step.value.data;
    }
    const args = { keywords: ["match"], limit: 1 };
    const page = await search(args);
    expect(page).toMatchObject({ total: 2, hits: [{ messageId: last }] });
    expect(await search({ cursor: page.cursor! })).toMatchObject({ total: 2, hits: [{ messageId: first }] });
    expect(await search(args)).toMatchObject({ total: 2 });
    db.run("UPDATE messages SET text='edited' WHERE id=?", first);
    post("match c");
    expect(await search(args)).toMatchObject({ total: 2 });
    await expect(search({ cursor: page.cursor! })).rejects.toThrow(/变化/);
  } finally { close(); }
});

it("finishes each page once during cross-project requests, reports and decisions", async () => {
  const f = createPmFrictionFixture();
  const { ledger, db, lin, clock } = f;
  let sequence = 0;
  const request = () => "req" + ++sequence;
  const start = (sessionId: number) => ledger.hubCall(sessionId, "worker.start", {
    title: "match", task: "work", noWorktree: true, newGroup: request(), requestId: request(),
  }, {}).data.worker.id;
  const report = (workerId: number) => f.workerTurn(workerId, reportBlock({ status: "做完了", summary: "match " + request() }));
  try {
    const pm = f.createPm("Other");
    const id = pm.sessionId;
    const store = createSessionStore(db);
    for (let i = 0; i < 3; i++) {
      report(start(lin.sessionId));
      ledger.postUserMessage({ conversationId: lin.conversationId, clientId: request(), text: "match" });
    }
    const totals = ledger.hubCall(lin.sessionId, "search", { keywords: ["match"], limit: 1 }).data;
    let cycles = 0;
    function traffic() {
      cycles++;
      const message = ledger.postUserMessage({ conversationId: pm.conversationId, clientId: request(), text: "outside" });
      const uuid = request();
      ledger.applyDriverEvent(id, { type: "agent.tool", name: "read_file", uuid, toolUseId: uuid, input: {}, at: ++clock.now });
      f.pmReplyTo(message.messageId, "outside", pm);
      store.update(id, { rateLimit: { status: "allowed", resetsAt: null, windows: {} } });
      ledger.hubCall(id, "checklist", { kind: "set", titles: [request()] });
      const workerId = start(id);
      report(workerId);
      ledger.hubCall(id, "worker.send", { workerId, text: "again", requestId: request() }, {});
      report(workerId);
      ledger.hubCall(id, "worker.end", { workerId, requestId: request() }, {});
      const ask = ledger.hubCall(id, "ask", { text: request(), options: ["yes", "no"] }).data;
      const notice = ledger.resolveRouterItem(ask.item!.id, { clientId: request(), choice: "yes" }).messageId!;
      ledger.applyDriverEvent(id, { type: "message.delivered", messageIds: [notice], at: ++clock.now });
    }
    const search = async (args: HubArgs<"search">) => {
      const gen = ledger.searchBatches!(lin.sessionId, args);
      let step = gen.next();
      while (!step.done) {
        await step.value;
        traffic();
        step = gen.next();
      }
      return step.value.data;
    };
    const first = await search({ keywords: ["match"], limit: 1 });
    expect(first).toEqual({ ...totals, cursor: expect.any(String) });
    const more = await search({ keywords: ["work"], scope: "workers", limit: 1 });
    const owner = await search({ keywords: ["match"], scope: "user", limit: 1 });
    for (const page of [first, more, owner]) {
      const args = { cursor: page.cursor! };
      expect(await search(args)).toEqual(ledger.hubCall(lin.sessionId, "search", args).data);
    }
    expect(db.get("SELECT count(*) n FROM task_group_requests WHERE pm_id=?", pm.pmId)).toEqual({ n: cycles * 3 });
    expect(db.get("SELECT count(*) n FROM messages WHERE conversation_id=? AND kind='worker' AND meta->>'event'='report'", pm.conversationId))
      .toEqual({ n: cycles * 2 });
  } finally { f.close(); }
});
