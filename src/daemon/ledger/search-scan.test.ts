import { expect, it, vi } from "vitest";
import * as store from "../store/db.ts";
import { createPmFrictionFixture } from "./pm-friction-fixture.ts";

vi.mock("../../shared/limits.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../shared/limits.ts")>(),
  HUB_SEARCH_INDEX_BYTES: 256 * 1024,
}));

it("discards a corrupt index and never treats unknown failures as a capacity limit", () => {
  const { ledger, lin, close } = createPmFrictionFixture();
  const open = vi.spyOn(store, "openDatabase");
  try {
    const query = () => ledger.hubCall(lin.sessionId, "search", { keywords: ["marker"] });
    ledger.postUserMessage({ conversationId: lin.conversationId, clientId: "m", text: "marker" });
    open.mockImplementationOnce(() => { throw Object.assign(new Error("bad index"), { errcode: 11 }); });
    expect(query).toThrow(/索引损坏/);
    open.mockImplementationOnce(() => { throw new Error("unknown"); });
    expect(query).toThrow("unknown");
    expect(query().data).toMatchObject({ total: 1 });
  } finally { open.mockRestore(); close(); }
});

it("continues a full index as a literal scan and verifies each continuation against visible sources", () => {
  const { ledger, lin, createPm, db, close } = createPmFrictionFixture();
  try {
    const other = createPm("Other");
    const post = (text: string) => ledger.postUserMessage({ conversationId: lin.conversationId, clientId: text, text }).messageId;
    const early = post("ＥＡＲＬＹ running");
    const query = { keywords: ["early", "runs", "尾部"], limit: 1 };
    const search = () => ledger.hubCall(lin.sessionId, "search", query);
    expect(search().data).toMatchObject({ total: 1, counts: [1, 1, 0] });
    const card = ledger.hubCall(lin.sessionId, "ask", { text: "选项", options: ["尾部", "另一项"] }).data;
    db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1500)
      INSERT INTO messages (conversation_id,sender,kind,text,dedupe_key,created_at,updated_at)
      SELECT ?, 'user','text',hex(zeroblob(120))||i,'f'||i,1,1 FROM n`, lin.conversationId);
    const tail = post("尾部记录");
    const notice = ledger.resolveRouterItem(card.item!.id, { clientId: "answer", choice: "尾部" }).messageId!;
    ledger.applyDriverEvent(lin.sessionId, { type: "message.delivered", messageIds: [notice], at: 10 });
    const first = search();
    expect(first.data).toMatchObject({ literalOnly: true, counts: [1, 0, 2], total: 3, hits: [{ messageId: early }] });
    expect(first.text).toContain("字面");
    expect(search().data).toMatchObject({ literalOnly: true, hits: [{ messageId: early }] });
    const more = (cursor: string, session = lin.sessionId) => ledger.hubCall(session, "search", { cursor }).data;
    const cursor = first.data.cursor!;
    expect(() => more(cursor, other.sessionId)).toThrow(/续页/);
    const second = more(cursor);
    expect(second).toMatchObject({ literalOnly: true, hits: [{ messageId: card.messageId, answer: true }] });
    expect(more(cursor)).toEqual(second);
    expect(more(second.cursor!)).toMatchObject({ literalOnly: true, hits: [{ messageId: tail }], truncated: false });
    db.run("DELETE FROM router_items WHERE id=?", card.item!.id);
    expect(search().data).toMatchObject({ total: 3 });
    const saved = search().data.cursor!;
    db.run("UPDATE messages SET text='尾部已改' WHERE id=?", tail);
    expect(() => more(saved)).toThrow(/变化/);
    const changed = search().data.cursor!;
    db.run("UPDATE messages SET status='cancelled' WHERE id=?", early);
    expect(() => more(changed)).toThrow(/变化/);
    expect(search().data).toMatchObject({ total: 2, counts: [0, 0, 2] });
  } finally { close(); }
});
