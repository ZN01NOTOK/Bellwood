import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { EMPTY_TOKEN_USAGE } from "../../shared/domain.ts";
import type { HubArgs } from "../../shared/hub.ts";
import { migrate, openDatabase } from "../store/index.ts";
import { standaloneActivityRows } from "../store/search-activity.ts";
import { createSessionStore } from "../store/session-store.ts";
import { insertTestSession } from "../store/test-helpers.ts";
import { createPmFrictionFixture } from "./pm-friction-fixture.ts";

it("counts only successful standalone session activity updates on the same connection", () => {
  const { root, close } = createPmFrictionFixture();
  const path = join(root, "activity.db");
  let db = openDatabase(path);
  try {
    migrate(db);
    const id = insertTestSession(db);
    const a = createSessionStore(db), b = createSessionStore(db);
    a.update(id, { lastEventAt: 1 });
    b.update(id, { usage: EMPTY_TOKEN_USAGE });
    a.update(id, { lastEventAt: 2, usage: EMPTY_TOKEN_USAGE });
    expect(standaloneActivityRows(db)).toBe(3);
    expect(() => b.update(id + 1, { lastEventAt: 3 })).toThrow(/not found/);
    db.exec("PRAGMA query_only = ON");
    expect(() => a.update(id, { lastEventAt: 3 })).toThrow(/readonly/);
    db.exec("PRAGMA query_only = OFF");
    a.update(id, { lastEventAt: 4, status: "running" });
    b.update(id, { usage: EMPTY_TOKEN_USAGE, vendorSessionId: "new" });
    db.transaction(() => a.update(id, { lastEventAt: 5 }));
    expect(() => db.transaction(() => {
      db.transaction(() => b.update(id, { lastEventAt: 6 }));
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(a.get(id)?.lastEventAt).toBe(5);
    expect(standaloneActivityRows(db)).toBe(3);
    db.close();
    db = openDatabase(path);
    expect(standaloneActivityRows(db)).toBe(0);
    createSessionStore(db).update(id, { lastEventAt: 7 });
    expect(standaloneActivityRows(db)).toBe(1);
  } finally { db.close(); close(); }
});

it("keeps keyword pages fixed while sessions stream and rechecks edits in the same transaction", async () => {
  const { ledger, lin, db, clock, close } = createPmFrictionFixture();
  const store = createSessionStore(db);
  const send = vi.spyOn(Worker.prototype, "postMessage");
  const post = (text: string) => ledger.postUserMessage({ conversationId: lin.conversationId, clientId: text, text }).messageId;
  const tick = () => store.update(lin.sessionId, { lastEventAt: ++clock.now });
  const stream = () => {
    tick();
    ledger.applyDriverEvent(lin.sessionId, { type: "agent.text", text: "match later", uuid: String(++clock.now), at: clock.now });
  };
  async function run(args: HubArgs<"search">, write: () => void) {
    const gen = ledger.searchBatches!(lin.sessionId, args);
    let step = gen.next();
    expect(step.done).toBe(false);
    while (!step.done) {
      await step.value;
      write();
      step = gen.next();
    }
    return step.value;
  }
  try {
    const first = post("match A"), last = post("match B");
    const args = { keywords: ["match"], limit: 1 };
    const page = await run(args, stream);
    expect(page.data).toMatchObject({ total: 2, hits: [{ messageId: last }] });
    expect(page.text).toContain("新增");
    expect(send.mock.calls.some(([r]) => r.batch)).toBe(true);
    send.mockClear();
    const next = await run({ cursor: page.data.cursor! }, stream);
    expect(next.data).toMatchObject({ total: 2, hits: [{ messageId: first }], truncated: false });
    expect(next.text).toContain("新增");
    expect(send.mock.calls.some(([r]) => r.batch)).toBe(false);
    const fresh = (await run(args, tick)).data;
    expect(fresh.mode === "search" && fresh.total > 2).toBe(true);
    const sent = send.mock.calls.flatMap(([r]) => r.batch ?? []);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every(doc => doc.text === "match later")).toBe(true);
    await expect(run(args, () => db.transaction(() => {
      tick();
      db.run("UPDATE messages SET text='edited' WHERE id=?", first);
    }))).rejects.toThrow(/持续变化/);
    expect((await run({ keywords: ["edited"] }, tick)).data).toMatchObject({ total: 1, hits: [{ messageId: first }] });
    await expect(run({ cursor: page.data.cursor! }, tick)).rejects.toThrow(/记录有变化/);
  } finally { send.mockRestore(); close(); }
});
