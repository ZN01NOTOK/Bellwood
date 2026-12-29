import { expect, it } from "vitest";
import type { HubArgs } from "../../shared/hub.ts";
import { createPmFrictionFixture, reportBlock, type PmHandle } from "./pm-friction-fixture.ts";
import { observeSearch } from "./search-proof.ts";

function fixture() {
  const f = createPmFrictionFixture();
  const { db, lin, ledger, clock } = f;
  const other = f.createPm("Other");
  let seq = 0;
  const message = (text: string) => ledger.postUserMessage({ conversationId: lin.conversationId, clientId: String(++seq), text }).messageId;
  const old = message("match first");
  message("match last");
  const graph = (p: PmHandle) => ledger.hubCall(p.sessionId, "graph.create", { specJson: JSON.stringify({
    title: "Test " + ++seq, steps: ["one", "two"].map(key => ({ key, title: key, deps: [] })),
  }) }).data.graph.id;
  const ask = (pm: PmHandle, graphId: number, node = "one") =>
    ledger.hubCall(pm.sessionId, "ask", { graphId, node, text: "choose", options: ["yes", "no"] }).data.messageId;
  const decide = (graphId: number, askMessageId: number) =>
    ledger.decideTaskNode(graphId, "one", { clientId: String(++seq), choice: "yes", note: "match", askMessageId });
  ledger.hubCall(lin.sessionId, "trigger.add", { name: "watch", on: "watch", body: "match" });
  const rule = ledger.triggers.load()[0]!;
  const fire = () => {
    ledger.triggers.commit(rule, { lastFireAt: ++clock.now, message: "reminder" });
    return db.get<{ id: number }>("SELECT last_message_id id FROM triggers WHERE id=?", rule.id)!.id;
  };
  return { ...f, old, other, graph, ask, decide, fire };
}

it.each(["delivery", "overlapping delivery", "step"])("keeps fixed windows through the full %s lifecycle and rechecks local decisions", async kind => {
  const { db, ledger, lin, other, close, clock, fire, pmReplyTo, graph, ask, decide, workerTurn } = fixture();
  try {
    const w = ledger.hubCall(lin.sessionId, "worker.start", { title: "work", task: "task", noWorktree: true }, {}).data.worker;
    workerTurn(w.id, reportBlock({ status: "做完了", summary: "summary" }));
    const local = graph(lin);
    const pending = ask(lin, local);
    let rounds = 0;
    function write() {
      rounds++;
      if (kind !== "step") {
        const id = fire();
        if (kind === "overlapping delivery") {
          const newer = ledger.searchBatches!(lin.sessionId, { keywords: ["match"] });
          expect(newer.next().done).toBe(false);
          newer.return(undefined as never);
        }
        pmReplyTo(id, "reply");
        expect(ledger.getMessage(id)).toMatchObject({ status: "replied", meta: { deliveryConfirmed: true, replyId: expect.any(Number) } });
      } else {
        const id = graph(other);
        const response = decide(id, ask(other, id));
        if (response.messageId) ledger.applyDriverEvent(other.sessionId, { type: "message.delivered", messageIds: [response.messageId], at: ++clock.now });
        expect(db.get("SELECT 1 ok FROM task_graph_steps WHERE graph_id=? AND decision_json IS NOT NULL", id)).toBeTruthy();
      }
    }
    async function search(args: HubArgs<"search">, between = write) {
      const gen = ledger.searchBatches!(lin.sessionId, args);
      let step = gen.next();
      while (!step.done) {
        await step.value;
        between();
        step = gen.next();
      }
      const result = step.value.data;
      const clean = ledger.hubCall(lin.sessionId, "search", args).data;
      expect({ ...result, cursor: !!result.cursor }).toEqual({ ...clean, cursor: !!clean.cursor });
      return result;
    }
    const args = { keywords: ["match"], limit: 1 };
    const first = await search(args);
    const user = await search({ keywords: ["first", "last"], scope: "user", limit: 1 });
    expect(await search({ cursor: first.cursor! })).toMatchObject({ total: 2 });
    expect(await search({ cursor: user.cursor! })).toMatchObject({ total: 2 });
    expect(rounds).toBeGreaterThan(4);
    let answered = false;
    expect(await search(args, () => {
      if (!answered) { answered = true; decide(local, pending); }
    })).toMatchObject({ total: 3 });
    await expect(search({ cursor: first.cursor! })).rejects.toThrow(/变化/);
  } finally { close(); }
});

it("requires a verified old reminder, unchanged identity and a real delivery transition", () => {
  const { db, lin, clock, ledger, old, fire, close } = fixture();
  try {
    const watch = observeSearch(db);
    for (const _ of watch.prepare()) { /* synchronous test */ }
    const read = () => {
      const proof = watch.proof(lin.conversationId, old);
      watch.read(proof, () => db.get("SELECT * FROM messages LIMIT 1"));
      return proof;
    };
    const deliver = (id: number) => ledger.applyDriverEvent(lin.sessionId, { type: "message.delivered", messageIds: [id], at: ++clock.now });
    const positive = read();
    deliver(fire());
    expect(watch.valid(positive)).toBe(true);
    for (const patch of [
      "dedupe_key=dedupe_key||'bad'", "meta=json_set(meta,'$.askMessageId',1)", "meta=json_set(meta,'$.deliveryConfirmed',1)",
      "meta=json_set(meta,'$.event','pm.wakeup')", "meta=json_set(meta,'$.name','wrong')",
    ]) {
      const id = fire();
      db.run(`UPDATE messages SET ${patch} WHERE id=?`, id);
      const proof = read();
      deliver(id);
      expect(ledger.getMessage(id)?.status).toBe("delivered");
      expect(watch.valid(proof), patch).toBe(false);
    }
    const direct = read();
    db.get("UPDATE messages SET status='delivered',meta=json_set(meta,'$.deliveryConfirmed',json('true')) WHERE id=? RETURNING id", fire());
    expect(watch.valid(direct)).toBe(false);
    const queued = fire();
    const mixed = read();
    const run = db.transaction;
    db.transaction = fn => run(() => {
      const result = fn();
      db.run("UPDATE messages SET text='silent' WHERE id=?", old);
      return result;
    });
    deliver(queued);
    expect(watch.valid(mixed)).toBe(false);
    db.transaction = run;
  } finally { close(); }
});

it("invalidates ambiguous gates, ownership moves and batch edits", () => {
  const { db, lin, other, graph, ask, close } = fixture();
  try {
    const a = graph(lin), b = graph(other);
    const card = ask(lin, a);
    const id = ask(other, b);
    ask(other, b, "two");
    const watch = observeSearch(db);
    for (const _ of watch.prepare()) { /* synchronous test */ }
    function read() {
      const proof = watch.proof(lin.conversationId, card);
      watch.read(proof, () => {
        db.get("SELECT g.conversation_id,s.node_key,s.gate_ask_message_id,s.decision_json FROM task_graph_steps s JOIN task_graphs g ON g.id=s.graph_id");
        db.get("SELECT worker_id FROM graph_worker_evidence");
      });
      return proof;
    }
    const positive = read();
    db.get("UPDATE task_graph_steps SET decision_json=NULL WHERE gate_ask_message_id=? RETURNING id", id);
    expect(watch.valid(positive)).toBe(true);
    const original = db.get<{ meta: string }>("SELECT meta FROM messages WHERE id=?", id)!;
    db.run("UPDATE messages SET meta=json_set(meta, '$.gateRef.graphId', ?) WHERE id=?", String(b), id);
    const malformed = read();
    db.get("UPDATE task_graph_steps SET decision_json=NULL WHERE gate_ask_message_id=? RETURNING id", id);
    expect(watch.valid(malformed)).toBe(false);
    db.run("UPDATE messages SET meta=? WHERE id=?", original.meta, id);
    const batch = read();
    db.all("UPDATE task_graph_steps SET decision_json=NULL WHERE graph_id=? RETURNING id", b);
    expect(watch.valid(batch)).toBe(false);
    const moved = read();
    db.get("UPDATE task_graph_steps SET gate_ask_message_id=? WHERE gate_ask_message_id=? RETURNING id", card, id);
    expect(watch.valid(moved)).toBe(false);
    const broken = read();
    db.get("UPDATE task_graph_steps SET decision_json=NULL WHERE graph_id=? AND node_key='one' RETURNING id", b);
    expect(watch.valid(broken)).toBe(false);
    const owner = read();
    db.get("UPDATE task_graphs SET conversation_id=? WHERE id=? RETURNING id", lin.conversationId, b);
    expect(watch.valid(owner)).toBe(false);
  } finally { close(); }
});

it.each(["worker", "changed trigger"])("keeps indirect evidence conservative for %s", mode => {
  const { db, lin, other, ledger, graph, ask, close } = fixture();
  try {
    const worker = ledger.hubCall(lin.sessionId, "worker.start", { title: "w", task: "task", noWorktree: true }, {}).data.worker;
    const id = ask(other, graph(other));
    if (mode === "changed trigger") {
      db.exec(`DROP TRIGGER code_graph_evidence_update;
        CREATE TRIGGER code_graph_evidence_update AFTER UPDATE OF active_worker_id ON task_graph_steps
        BEGIN INSERT INTO graph_worker_evidence(worker_id) VALUES(${worker.id}); END`);
    }
    const watch = observeSearch(db);
    for (const _ of watch.prepare()) { /* synchronous test */ }
    const proof = watch.proof(lin.conversationId, id);
    const query = () => db.get("SELECT 1 FROM graph_worker_evidence WHERE worker_id=?", worker.id);
    expect(watch.read(proof, query)).toBeUndefined();
    db.get("UPDATE task_graph_steps SET active_worker_id=? WHERE gate_ask_message_id=? RETURNING id", mode === "worker" ? worker.id : null, id);
    expect(query()).toBeTruthy();
    expect(watch.valid(proof)).toBe(false);
  } finally { close(); }
});

it("keeps a delivered message when the old-row lookup fails", () => {
  const { db, lin, clock, old, ledger, fire, close } = fixture();
  try {
    const watch = observeSearch(db);
    for (const _ of watch.prepare()) { /* synchronous test */ }
    const id = fire();
    const proof = watch.proof(lin.conversationId, old);
    const get = db.get;
    let attempts = 0;
    db.get = (sql, ...args) => {
      if (sql.includes("JOIN triggers t ON t.id=m.meta")) {
        attempts++;
        throw Error("synthetic observation failure");
      }
      return get(sql, ...args);
    };
    ledger.applyDriverEvent(lin.sessionId, { type: "message.delivered", messageIds: [id], at: ++clock.now });
    db.get = get;
    expect(attempts).toBe(1);
    expect(ledger.getMessage(id)).toMatchObject({ status: "delivered", meta: { deliveryConfirmed: true } });
    expect(watch.valid(proof)).toBe(false);
  } finally { close(); }
});
