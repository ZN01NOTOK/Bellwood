import { expect, it } from "vitest";
import type { HubArgs } from "../../shared/hub.ts";
import { setActionStatus } from "../actions/queue.ts";
import { createSessionStore } from "../store/session-store.ts";
import { createLedgerContext } from "./context.ts";
import { createPmFrictionFixture } from "./pm-friction-fixture.ts";
import { searchRevision } from "./search-cursor.ts";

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

it("accounts for a returned action once even on conflict and never credits failed or transactional updates", () => {
  const { db, ledger, lin, close } = createPmFrictionFixture();
  try {
    const { messageId } = ledger.postUserMessage({ conversationId: lin.conversationId, clientId: "post", text: "original" });
    const ctx = createLedgerContext(db, {});
    const revision = () => searchRevision(ctx, lin.conversationId);
    const before = revision();
    const action = { type: "session.send", params: { sessionId: lin.sessionId, messageId: 123, source: "user" } } as const;
    const enqueue = () => ctx.write(p => {
      ctx.enqueue(p, action);
      return p.actions;
    });
    const [row] = enqueue();
    expect(enqueue()).toEqual([]);
    expect(ctx.committedOutputRows()).toBe(2);
    expect(revision()).toBe(before);
    const update = (id = row!.id) => setActionStatus(db, id, { status: "running" }, 1);
    update();
    update(-1);
    db.exec("PRAGMA query_only = ON");
    expect(() => update()).toThrow(/readonly/);
    db.exec("PRAGMA query_only = OFF");
    expect(revision()).toBe(before);
    db.transaction(() => db.transaction(() => update()));
    expect(revision()).not.toBe(before);
    expect(() => ctx.write(p => {
      ctx.enqueue(p, action);
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(ctx.committedOutputRows()).toBe(2);
    const prior = revision();
    ctx.write(p => {
      ctx.enqueue(p, action);
      db.run("UPDATE messages SET text='edited' WHERE id=?", messageId);
    });
    expect(revision()).not.toBe(prior);
  } finally { close(); }
});
