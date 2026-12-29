import { expect, it } from "vitest";
import { HUB_SEARCH_CURSOR_TTL_MS, HUB_SEARCH_SCAN_MAX_MESSAGES, HUB_SEARCH_PAGE_BYTES } from "../../shared/limits.ts";
import type { HubArgs } from "../../shared/hub.ts";
import { createPmFrictionFixture } from "./pm-friction-fixture.ts";

function fixture() {
  const f = createPmFrictionFixture();
  const { ledger, lin, db } = f;
  let seq = 0;
  const post = (text: string) => ledger.postUserMessage({ conversationId: lin.conversationId, clientId: String(++seq), text }).messageId;
  const read = (args: HubArgs<"search">, session = lin.sessionId) => {
    const { data, text } = ledger.hubCall(session, "search", args);
    if (data.mode === "search") throw Error("expected a page");
    expect(Buffer.byteLength(text + "\n")).toBeLessThanOrEqual(HUB_SEARCH_PAGE_BYTES);
    return { ...data, text };
  };
  return { ...f, post, read, db };
}

it("reassembles the target before large context, preserving every UTF-8 byte", () => {
  const { post, db, read, close } = fixture();
  try {
    post("前".repeat(3000));
    const at = post("placeholder");
    const source = " \r\n\t👩🏽‍🚀é汉 🇨🇳  ".repeat(2200);
    db.run("UPDATE messages SET text=? WHERE id=?", source, at);
    post("后".repeat(3000));
    let page = read({ at });
    expect(page.entries[0]?.target).toBe(true);
    const parts = [...page.entries];
    while (page.cursor) {
      const next = read({ cursor: page.cursor });
      expect(read({ cursor: page.cursor })).toEqual(next);
      page = next;
      parts.push(...page.entries);
    }
    expect(parts.filter(p => p.target).map(p => p.text).join("")).toBe(source);
    expect(parts.filter(p => !p.target).map(p => p.text).join("")).toBe("前".repeat(3000) + "后".repeat(3000));
  } finally { close(); }
});

it("pins the end, rechecks both sides of the cursor, and keeps search out of audits", () => {
  const { read, post, db, ledger, lin, createPm, close } = fixture();
  try {
    const a = post("secretA");
    const b = post("secretB");
    const cursor = read({ scope: "user", limit: 1 }).cursor!;
    const other = createPm("Other");
    expect(() => read({ cursor }, other.sessionId)).toThrow();
    post("secretC");
    const second = read({ cursor });
    expect(second.entries.map(e => e.text)).toEqual(["secretB"]);
    expect(second.text).toContain("新增");
    expect(read({ scope: "user", after: b }).entries.map(e => e.text)).toEqual(["secretC"]);
    db.run("UPDATE messages SET text='edited' WHERE id=?", a);
    expect(() => read({ cursor })).toThrow(/重新/);
    const next = read({ scope: "user", limit: 1 }).cursor!;
    db.run("UPDATE messages SET status='cancelled' WHERE id=?", b);
    expect(() => read({ cursor: next })).toThrow(/重新/);
    expect(() => read({ at: b })).toThrow();
    ledger.hubCall(lin.sessionId, "search", { keywords: ["secret"] });
    expect(() => read({ cursor: "secret" })).toThrow();
    const audit = db.all("SELECT args,result FROM hub_calls WHERE command='search'");
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain("secret");
    expect(JSON.stringify(audit)).not.toContain(cursor);
  } finally { close(); }
});

it("merges old step answers between messages including at the range boundary", () => {
  const { read, post, ledger, lin, createGraph, close } = fixture();
  try {
    const graphId = createGraph({ title: "Steps", steps: [{ key: "one", title: "one", deps: [] }] }).data.graph.id;
    const id = ledger.hubCall(lin.sessionId, "ask", { graphId, node: "one", text: "question", options: ["yes", "no"] }).data.messageId;
    const after = post("middle");
    expect(read({ scope: "user", after }).entries).toEqual([]);
    ledger.decideTaskNode(graphId, "one", { clientId: "user", choice: "yes", askMessageId: id, note: "later" });
    const end = post("last");
    expect(read({ scope: "user", after }).entries.map(e => e.text)).toEqual(["yes\nlater", "last"]);
    expect(read({ at: after, end }).entries.map(e => e.messageId)).toEqual([after, id, end]);
    expect(read({ at: id, end: after }).text).not.toContain("later");
    expect(read({ at: id, answer: true, around: 0 }).text).toContain("later");
  } finally { close(); }
});

it("expires pages, and invalidates a previous query on a late answer without a new message", () => {
  const { read, post, ledger, lin, createGraph, clock, close } = fixture();
  try {
    const graphId = createGraph({ title: "Steps", steps: [{ key: "node", title: "node", deps: [] }] }).data.graph.id;
    const id = ledger.hubCall(lin.sessionId, "ask", { graphId, node: "node", text: "question", options: ["yes", "no"] }).data.messageId;
    post("one");
    post("two");
    const first = () => read({ scope: "user", limit: 1 }).cursor!;
    const cursor = first();
    expect(read({ cursor }).text).toContain("two");
    ledger.decideTaskNode(graphId, "node", { clientId: "user", choice: "yes", askMessageId: id });
    expect(() => read({ cursor })).toThrow(/新增答复.*search --scope user/);
    const next = read({ cursor: first() });
    expect(read({ cursor: next.cursor! }).text).toContain("yes");
    clock.now += HUB_SEARCH_CURSOR_TTL_MS;
    expect(() => read({ cursor: next.cursor! })).toThrow(/过期.*search --scope user/);
    expect(read({ cursor: first() }).text).toContain("two");
  } finally { close(); }
});

it("keeps a linked notice in the answer slot across cleanup and does not give PM pages to side chat", () => {
  const { read, post, db, ledger, lin, workerSessionOf, clock, close } = fixture();
  try {
    const card = ledger.hubCall(lin.sessionId, "ask", { text: "question" }).data;
    const after = post("middle");
    const notice = ledger.resolveRouterItem(card.item!.id, { clientId: "answer", note: "private" }).messageId!;
    ledger.applyDriverEvent(lin.sessionId, { type: "message.delivered", messageIds: [notice], at: clock.now });
    const side = ledger.startSideChat({ pmId: lin.pmId, clientId: "side", initialText: "side-only" });
    const session = workerSessionOf(side.workerId).id;
    const range = read({ at: after, end: notice }).entries;
    expect(range.map(e => e.messageId)).toEqual([after, card.messageId]);
    const pm = read({ scope: "chat", limit: 1 });
    expect(() => read({ cursor: pm.cursor! }, session)).toThrow(/续页/);
    expect(read({ scope: "chat" }, session).text).not.toContain("private");
    expect(read({ scope: "chat" }).text).not.toContain("side-only");
    const fresh = () => read({ scope: "chat", after });
    expect(fresh().text.match(/private/g)).toHaveLength(1);
    const owner = read({ scope: "user", after });
    expect(owner.text).not.toContain("private");
    expect(owner.text).toContain("决定人未确认");
    db.run("DELETE FROM router_items WHERE id=?", card.item!.id);
    expect(() => read({ cursor: pm.cursor! })).toThrow(/重新/);
    expect(fresh().text.match(/private/g)).toHaveLength(1);
    db.run("UPDATE messages SET status='cancelled' WHERE id=?", notice);
    expect(fresh().text).not.toContain("private");
  } finally { close(); }
});

it("walks beyond the keyword scan cap with an owner-only filter and no skipped UTF-8 tails", () => {
  const { read, post, db, lin, close } = fixture();
  try {
    const early = post("early");
    const guest = post("guest");
    const origin = { kind: "feishu", role: "guest", mode: "shared", name: "Guest", openId: "ou_guest", context: [] };
    db.run("UPDATE messages SET meta=? WHERE id=?", JSON.stringify({ origin }), guest);
    db.run(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
            INSERT INTO messages (conversation_id,sender,kind,text,dedupe_key,created_at,updated_at)
            SELECT ?, 'agent','text','fill','fill'||i,1,1 FROM n`, HUB_SEARCH_SCAN_MAX_MESSAGES + 1, lin.conversationId);
    const long = post("last");
    const source = "👁️‍🗨️".repeat(900) + "\n\r\n";
    db.run("UPDATE messages SET text=? WHERE id=?", source, long);
    expect(read({ at: early, end: guest }).text).toContain("访客");
    let page = read({ scope: "user", limit: 1 });
    expect(page.entries.map(e => e.messageId)).toEqual([early]);
    let body = "";
    while (page.cursor) {
      page = read({ cursor: page.cursor });
      expect(page.entries[0]?.offsetBytes).toBe(Buffer.byteLength(body));
      body += page.entries[0]!.text;
    }
    expect(body).toBe(source);
  } finally { close(); }
});

it("rejects edits with unchanged clocks and cannot resume a page from an ended session", () => {
  const { read, post, db, lin, close } = fixture();
  try {
    const at = post("x".repeat(9000));
    const first = () => read({ at, around: 0 }).cursor!;
    const cursor = first();
    expect(read({ cursor }).entries[0]?.text).toContain("xxx");
    db.run("UPDATE messages SET text=replace(text,'x','y') WHERE id=?", at);
    expect(() => read({ cursor })).toThrow(/重新查询.*--at/);
    const next = first();
    db.run("UPDATE agent_sessions SET status='ended' WHERE id=?", lin.sessionId);
    expect(() => read({ cursor: next })).toThrow(/续页/);
  } finally { close(); }
});
