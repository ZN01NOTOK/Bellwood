import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import type { HubArgs } from "../../shared/hub.ts";
import { createPmFrictionFixture } from "./pm-friction-fixture.ts";

function fixture() {
  const f = createPmFrictionFixture();
  const { ledger, lin } = f;
  let seq = 0;
  const post = (text: string, pm = lin) => ledger.postUserMessage({
    conversationId: pm.conversationId, clientId: String(++seq), text,
  }).messageId;
  async function search(args: HubArgs<"search">, pm = lin) {
    const gen = ledger.searchBatches!(pm.sessionId, args);
    let step = gen.next();
    while (!step.done) {
      await step.value;
      step = gen.next();
    }
    return step.value.data;
  }
  return { ...f, post, search };
}

it("sends only proven appends and preserves worker ranking and page versions across a cold rebuild", async () => {
  const { post, search, ledger, lin, db, close, clock, createPm } = fixture();
  const send = vi.spyOn(Worker.prototype, "postMessage");
  const sent = () => send.mock.calls.flatMap(([request]) => request.batch ?? []).map(doc => doc.ref.id);
  const reads = vi.spyOn(db, "all");
  const scanned = () => reads.mock.calls.filter(([sql]) => sql.includes("AS decision")).map(args => args.slice(2, 4));
  try {
    const other = createPm("Other");
    post("match elsewhere", other);
    ledger.hubCall(lin.sessionId, "worker.start", { title: "match", task: "matching", noWorktree: true }, {});
    const first = post("match first");
    const args = { keywords: ["match", "runs"] };
    await search(args);
    expect(sent()).toContain(first);
    expect(scanned().length).toBeGreaterThan(0);
    send.mockClear();
    reads.mockClear();
    ledger.applyDriverEvent(lin.sessionId, { type: "agent.tool", name: "read_file", uuid: "tool", toolUseId: "tool", input: {}, at: ++clock.now });
    await search(args);
    expect(sent()).toEqual([]);
    expect(scanned()).toEqual([[first + 1, first + 1]]);
    ledger.applyDriverEvent(lin.sessionId, { type: "agent.text", uuid: "reply", text: "running", at: ++clock.now });
    await search(args);
    const last = post("last match");
    const incremental = await search(args);
    expect(sent()).toEqual([first + 2, last]);
    expect(scanned().at(-1)).toEqual([last, last]);
    expect(incremental).toEqual(ledger.hubCall(lin.sessionId, "search", args).data);
    const page = await search({ ...args, limit: 1 });
    const cursor = { cursor: page.cursor! };
    const second = await search(cursor);
    const [foreign, local] = await Promise.all([search(args, other), search(cursor)]);
    expect(foreign).toMatchObject({ total: 1, hits: [{ snippet: "match elsewhere" }] });
    expect(local).toEqual(second);
    await expect(search(cursor, other)).rejects.toThrow(/续页/);
  } finally { reads.mockRestore(); send.mockRestore(); close(); }
});

it("rejects edits, deletions and replacements hidden among plain inserts", async () => {
  const { post, search, db, close } = fixture();
  try {
    const a = post("match a");
    const b = post("match b");
    const args = { keywords: ["match"], limit: 1 };
    const page = await search(args);
    db.run("UPDATE messages SET text='edited' WHERE id=?", a);
    post("match c");
    expect(await search(args)).toMatchObject({ total: 2 });
    await expect(search({ cursor: page.cursor! })).rejects.toThrow(/变化/);
    db.run("DELETE FROM messages WHERE id=?", b);
    post("match d");
    expect(await search(args)).toMatchObject({ total: 2 });
    db.run(`INSERT OR REPLACE INTO messages(conversation_id,sender,kind,text,dedupe_key,created_at,updated_at)
      SELECT conversation_id,sender,kind,'match replacement',dedupe_key,created_at,updated_at FROM messages WHERE id=?`, a);
    expect(await search({ keywords: ["edited", "match"] })).toMatchObject({ counts: [0, 3] });
  } finally { close(); }
});

it("rechecks old cards after late answers and notification removal, including backdated appends", async () => {
  const { post, search, ledger, lin, db, close, clock } = fixture();
  try {
    const card = ledger.hubCall(lin.sessionId, "ask", { text: "question" }).data;
    post("later");
    const args = { keywords: ["signal"] };
    expect(await search(args)).toMatchObject({ total: 0 });
    const notice = ledger.resolveRouterItem(card.item!.id, { clientId: "reply", note: "signal" }).messageId!;
    ledger.applyDriverEvent(lin.sessionId, { type: "message.delivered", messageIds: [notice], at: ++clock.now });
    expect(await search(args)).toMatchObject({ total: 1, hits: [{ answer: true, label: expect.stringContaining("#" + notice) }] });
    db.run("DELETE FROM messages WHERE id=?", notice);
    const saved = await search(args);
    expect(saved).toMatchObject({ total: 1, hits: [{ answer: true }] });
    expect(await search(args)).toEqual(saved);
    clock.now -= 100;
    post("earlier clock");
    expect(await search(args)).toEqual(ledger.hubCall(lin.sessionId, "search", args).data);
    db.run("UPDATE messages SET status='cancelled' WHERE id=?", card.messageId);
    expect(await search(args)).toMatchObject({ total: 0 });
  } finally { close(); }
});
