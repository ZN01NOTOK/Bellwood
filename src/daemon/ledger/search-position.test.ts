import { expect, it, vi } from "vitest";
import type { HubArgs } from "../../shared/hub.ts";
import { openDatabase } from "../store/db.ts";
import { createPmFrictionFixture } from "./pm-friction-fixture.ts";
import { locator } from "./search-timeline.ts";

vi.mock("../../shared/limits.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../../shared/limits.ts")>(),
  HUB_SEARCH_WALK_BLOCK: 2,
  HUB_SEARCH_WALK_PAGES: 3,
  HUB_SEARCH_BATCH_MS: 0,
}));

it("matches an independent lookup across backdated pages, ties, gaps and unrecorded pages", () => {
  const db = openDatabase(":memory:");
  try {
    db.exec(`CREATE TABLE messages(id INTEGER PRIMARY KEY, conversation_id, created_at);
      WITH RECURSIVE x(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM x WHERE i<400)
      INSERT INTO messages SELECT i, i%5=0, CASE WHEN i%5=0 THEN 0 ELSE i/10-(i%7) END FROM x`);
    const get = vi.spyOn(db, "get");
    for (const ceiling of [374, 138]) {
      const locate = locator(db, 0, ceiling);
      for (const at of [0, 3, 0, 15, 9, 25, 22, 35, 40]) {
        for (const id of [1, 42, 127]) {
          const expected = db.get<{ id: number }>(
            "SELECT max(id) id FROM messages WHERE conversation_id=0 AND id<=? AND created_at<=?", ceiling, at)!;
          const walk = locate(id, at);
          for (;;) {
            get.mockClear();
            const step = walk.next();
            expect(get.mock.calls.length).toBeLessThanOrEqual(1);
            if (step.done) {
              expect(step.value).toBe(Math.max(id, expected.id));
              break;
            }
          }
        }
      }
    }
  } finally { db.close(); }
});

it("shares a reverse walk and uses proven reply positions until a tool timestamp changes", async () => {
  const { ledger, lin, clock, db, close } = createPmFrictionFixture();
  const { sessionId, conversationId } = lin;
  async function search(args: HubArgs<"search">) {
    const read = ledger.searchBatches!(sessionId, args);
    let step = read.next();
    while (!step.done) {
      await step.value;
      step = read.next();
    }
    return step.value.data;
  }
  try {
    for (let i = 0; i < 4; i++) {
      const card = ledger.hubCall(sessionId, "ask", { text: "question" }).data;
      const notice = ledger.resolveRouterItem(card.item!.id, { clientId: String(i), note: "needle" }).messageId!;
      ledger.applyDriverEvent(sessionId, { type: "message.delivered", messageIds: [notice], at: clock.now });
      db.run("DELETE FROM messages WHERE id=?", notice);
    }
    const append = (at: number, key: string) => db.run(`INSERT INTO messages
      (conversation_id,sender,kind,text,dedupe_key,created_at,updated_at) VALUES (?,'agent','tool','hidden',?,?,?)`,
    conversationId, key, at, at).lastInsertRowid;
    for (let i = 0; i < 99; i++) append(clock.now + 1, "tool" + i);
    const last = append(clock.now + 1, "last");
    const get = vi.spyOn(db, "get");
    const pages = () => get.mock.calls.filter(([sql]) => sql.includes("min(created_at)")).length;
    const query = { keywords: ["needle"], limit: 2 };
    const first = await search(query);
    expect(first).toMatchObject({ total: 4, hits: [{ answer: true }, { answer: true }] });
    expect(pages()).toBeGreaterThanOrEqual(3);
    expect(pages()).toBeLessThanOrEqual(7);
    get.mockClear();
    await search(query);
    const cursor = { cursor: first.cursor! };
    const second = await search(cursor);
    expect(second).toMatchObject({ hits: [{ answer: true }, { answer: true }] });
    expect(pages()).toBe(0);
    append(clock.now, "tie");
    await search(query);
    expect(await search(cursor)).toEqual(second);
    db.run("UPDATE messages SET created_at=? WHERE id=?", clock.now, last);
    await expect(search(cursor)).rejects.toThrow(/变化/);
  } finally { close(); }
});

it.each(["keywords", "browse", "at"])("stops %s on archive during a reverse walk", async mode => {
  const { ledger, lin, clock, db, close } = createPmFrictionFixture();
  try {
    const card = ledger.hubCall(lin.sessionId, "ask", { text: "question" }).data;
    const notice = ledger.resolveRouterItem(card.item!.id, { clientId: "reply", note: "private" }).messageId!;
    ledger.applyDriverEvent(lin.sessionId, { type: "message.delivered", messageIds: [notice], at: clock.now });
    db.run("DELETE FROM messages WHERE id=?", notice);
    ledger.postUserMessage({ conversationId: lin.conversationId, clientId: "later", text: "later" });
    const get = vi.spyOn(db, "get");
    const read = ledger.searchBatches!(lin.sessionId, mode === "keywords" ? { keywords: ["private"] }
      : mode === "browse" ? { scope: "chat" } : { at: card.messageId, answer: true });
    while (!get.mock.calls.some(([sql]) => sql.includes("min(created_at)"))) {
      const step = read.next();
      if (step.done) throw new Error("Expected a reverse walk");
      await step.value;
    }
    ledger.archivePm(lin.pmId);
    expect(() => read.next()).toThrow(/当前会话已变化/);
  } finally { close(); }
});
