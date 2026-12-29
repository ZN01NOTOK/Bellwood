import { expect, it, vi } from "vitest";
import { createAgentApi } from "../agent-api/server.ts";
import { createSessionTokens } from "../agent-api/tokens.ts";
import { createLedger } from "./index.ts";
import { HUB_SEARCH_CURSOR_TTL_MS, HUB_SEARCH_PAGE_BYTES, ROUTER_ITEM_RETENTION_MS } from "../../shared/limits.ts";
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
    const during = ledger.searchBatches!(lin.sessionId, { cursor });
    expect(during.next().done).toBe(false);
    expect(read({ cursor }).text).toContain("two");
    ledger.decideTaskNode(graphId, "node", { clientId: "user", choice: "yes", askMessageId: id });
    expect(() => finish(during)).toThrow(/新增答复/);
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

it("walks beyond the former keyword scan cap with an owner-only filter and no skipped UTF-8 tails", () => {
  const { read, post, db, lin, ledger, close } = fixture();
  try {
    const early = post("early");
    const guest = post("guest");
    const origin = { kind: "feishu", role: "guest", mode: "shared", name: "Guest", openId: "ou_guest", context: [] };
    db.run("UPDATE messages SET meta=? WHERE id=?", JSON.stringify({ origin }), guest);
    db.run(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
            INSERT INTO messages (conversation_id,sender,kind,text,dedupe_key,created_at,updated_at)
            SELECT ?, 'agent','text','fill','fill'||i,1,1 FROM n`, 30_000 + 1, lin.conversationId);
    expect(ledger.hubCall(lin.sessionId, "search", { keywords: ["early"] }).data).toMatchObject({ hits: [{ messageId: early }] });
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

it("keeps search storage off the write path even when all pages expire without another read", () => {
  const { db, post, read, clock, close, pmReplyTo } = fixture();
  try {
    const at = post("x".repeat(9000));
    expect(read({ at }).cursor).toBeTruthy();
    expect(read({ scope: "user" }).cursor).toBeTruthy();
    clock.now += HUB_SEARCH_CURSOR_TTL_MS;
    pmReplyTo(at, "response");
    expect(db.all("SELECT name FROM sqlite_temp_master WHERE name LIKE 'search_%'")).toEqual([]);
  } finally { close(); }
});

it("keeps user pages stable across excluded edits and unrelated notice delivery", () => {
  const { ledger, db, post, read, lin, clock, close } = fixture();
  try {
    const prior = post("prior");
    const after = post("boundary");
    post("first");
    post("last");
    const hidden = post("hidden");
    db.run("UPDATE messages SET meta=? WHERE id=?", JSON.stringify({ rewound: true }), hidden);
    const ask = ledger.hubCall(lin.sessionId, "ask", { text: "question" }).data;
    const id = ledger.resolveRouterItem(ask.item!.id, { clientId: "resolve", note: "private" }).messageId!;
    const cursor = read({ scope: "user", after, limit: 1 }).cursor!;
    expect(read({ cursor }).entries[0]?.text).toBe("last");
    ledger.applyDriverEvent(lin.sessionId, { type: "message.delivered", messageIds: [id], at: ++clock.now });
    db.run("UPDATE messages SET text='changed' WHERE id IN (?,?)", prior, hidden);
    expect(read({ cursor }).entries.map(e => e.text)).toEqual(["last"]);
    db.run("UPDATE messages SET meta=NULL WHERE id=?", hidden);
    expect(() => read({ cursor })).toThrow(/重新/);
  } finally { close(); }
});

function finish<T>(read: Generator<void | Promise<void>, T>) {
  let step = read.next();
  while (!step.done) step = read.next();
  return step.value;
}

it("ignores concurrent Worker status audits during a cold read but invalidates a withdrawn continuation", () => {
  const { ledger, lin, post, db, close } = fixture();
  try {
    const after = post("before");
    post("first");
    const last = post("second");
    const workers = ["A", "B"].map(title => {
      const { worker } = ledger.hubCall(lin.sessionId, "worker.start", { title, task: title, noWorktree: true }).data;
      return db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE worker_id=?", worker.id)!.id;
    });
    const read = ledger.searchBatches!(lin.sessionId, { scope: "user", after, limit: 1 });
    let step = read.next();
    expect(step.done).toBe(false);
    while (!step.done) {
      for (const id of workers) ledger.hubCall(id, "status", {});
      step = read.next();
    }
    const { cursor } = step.value.data;
    expect(cursor).toBeTruthy();
    expect(finish(ledger.searchBatches!(lin.sessionId, { cursor: cursor! })).text).toContain("second");
    db.run("UPDATE messages SET status='cancelled' WHERE id=?", last);
    expect(() => finish(ledger.searchBatches!(lin.sessionId, { cursor: cursor! }))).toThrow(/重新/);
  } finally { close(); }
});

it("checks for edits, cleanup without notifications, and withdrawal across read batches", () => {
  const { ledger, lin, db, post, read, close, clock } = fixture();
  try {
    const id = post("before");
    const card = ledger.hubCall(lin.sessionId, "ask", { text: "question" }).data;
    const notice = ledger.resolveRouterItem(card.item!.id, { clientId: "answer", note: "answer" }).messageId!;
    ledger.applyDriverEvent(lin.sessionId, { type: "message.delivered", messageIds: [notice], at: ++clock.now });
    const cursor = read({ scope: "chat", limit: 1 }).cursor!;
    const batches = (args: HubArgs<"search">) => {
      const gen = ledger.searchBatches!(lin.sessionId, args);
      expect(gen.next().done).toBe(false);
      expect(db.inTransaction).toBe(false);
      return gen;
    };
    const cleanup = batches({ cursor });
    const changes: string[] = [];
    ledger.onChange(c => changes.push(c.type));
    ledger.purgeExpiredRouterAndGraphRecords(clock.now + ROUTER_ITEM_RETENTION_MS + 1);
    expect(changes).toEqual([]);
    expect(db.get("SELECT id FROM router_items WHERE id=?", card.item!.id)).toBeUndefined();
    expect(() => finish(cleanup)).toThrow(/重新/);
    const edit = batches({ scope: "user" });
    db.run("UPDATE messages SET text='edited' WHERE id=?", id);
    expect(finish(edit).text).toContain("edited");
    const cancel = batches({ scope: "user" });
    db.run("UPDATE messages SET status='cancelled' WHERE id=?", id);
    expect(finish(cancel).text).not.toContain("edited");
    const unstable = batches({ scope: "chat" });
    post("first append");
    expect(unstable.next().done).toBe(false);
    post("another append");
    expect(() => finish(unstable)).toThrow(/重试/);
    expect(read({ scope: "user" }).text).toContain("another append");
  } finally { close(); }
});

it("discards an interrupted page on a generation change or ledger shutdown and starts with no previous cursors", () => {
  const { ledger, lin, db, post, read, close, root } = fixture();
  try {
    post("first");
    post("second");
    const cursor = read({ scope: "user", limit: 1 }).cursor!;
    const restarted = createLedger(db, { pmHomeRoot: root, dataHome: root });
    try {
      expect(() => restarted.hubCall(lin.sessionId, "search", { cursor })).toThrow(/续页/);
      expect(restarted.hubCall(lin.sessionId, "search", { scope: "user" }).text).toContain("second");
    } finally { restarted.close(); }
    const gen = ledger.searchBatches!(lin.sessionId, { cursor });
    expect(gen.next().done).toBe(false);
    db.run("UPDATE agent_sessions SET generation=generation+1 WHERE id=?", lin.sessionId);
    expect(() => finish(gen)).toThrow(/会话/);
    const pending = ledger.searchBatches!(lin.sessionId, { scope: "user" });
    expect(pending.next().done).toBe(false);
    ledger.close();
    expect(() => finish(pending)).toThrow(/abort/iu);
  } finally { close(); }
});

it("stops the API before the next batch if its session token was revoked", async () => {
  const { ledger, lin, post, close } = fixture();
  const tokens = createSessionTokens();
  const run = ledger.searchBatches!;
  let resumed = false;
  ledger.searchBatches = function* (session, args) {
    const gen = run(session, args);
    expect(gen.next().done).toBe(false);
    queueMicrotask(() => tokens.revoke(session));
    yield;
    resumed = true;
    return yield* gen;
  };
  const app = createAgentApi({ ledger, tokens });
  try {
    post("private");
    const res = await app.inject({ method: "POST", url: "/v1/search",
      headers: { authorization: `Bearer ${tokens.issue(lin.sessionId)}` }, payload: { scope: "chat" } });
    expect(res.json().code).toBe("unauthorized");
    expect(res.body).not.toContain("private");
    expect(resumed).toBe(false);
  } finally { await app.close(); close(); }
});

it("emits the next record after the final short fragment and keeps later pages stable", () => {
  const { post, read, close } = fixture();
  try {
    const source = "区".repeat(3000);
    post(source);
    post("following");
    const a = read({ scope: "user" });
    const b = read({ cursor: a.cursor! });
    expect(a.entries[0]!.text + b.entries[0]!.text).toBe(source);
    expect(b.entries[1]?.text).toBe("following");
    expect(b.cursor).toBeUndefined();
  } finally { close(); }
});

it("survives a failed search read, then delivers user messages and PM replies", () => {
  const { ledger, post, read, db, pmReplyTo, close, lin } = fixture();
  try {
    post("first");
    const all = db.all;
    const spy = vi.spyOn(db, "all").mockImplementation((sql, ...args) => {
      if (sql.includes("octet_length")) throw Error("synthetic read failure");
      return all(sql, ...args);
    });
    expect(() => finish(ledger.searchBatches!(lin.sessionId, { scope: "chat" }))).toThrow(/synthetic/);
    pmReplyTo(post("second"), "reply");
    spy.mockRestore();
    expect(read({ scope: "chat" }).text).toMatch(/first[\s\S]*second[\s\S]*reply/u);
  } finally { close(); }
});

it("keeps a page across worker output but rejects a mixed transaction with a silent edit", () => {
  const { ledger, db, lin, post, close, clock, workerSessionOf } = fixture();
  try {
    const worker = ledger.hubCall(lin.sessionId, "worker.start", { title: "work", task: "task", noWorktree: true }).data.worker;
    const sid = workerSessionOf(worker.id).id;
    const task = db.get<{ id: number }>("SELECT id FROM messages WHERE dedupe_key=?", `pm:worker:${worker.id}:task`)!.id;
    for (const type of ["message.delivered", "message.processing"] as const) {
      ledger.applyDriverEvent(sid, { type, messageIds: [task], at: ++clock.now });
    }
    const first = post("first");
    post("last");
    const cursor = finish(ledger.searchBatches!(lin.sessionId, { scope: "user", limit: 1 })).data.cursor!;
    const next = () => ledger.searchBatches!(lin.sessionId, { cursor });
    const scans = vi.spyOn(db, "all");
    const tool = () => {
      const id = String(++clock.now);
      ledger.applyDriverEvent(sid, { type: "agent.tool", name: "Read", input: { file_path: "a" }, uuid: id, toolUseId: id, at: clock.now });
      ledger.applyDriverEvent(sid, { type: "agent.tool_result", toolUseIds: [id], at: ++clock.now });
    };
    const progress = () => ledger.applyDriverEvent(sid, { type: "agent.text", text: "progress", uuid: String(++clock.now), at: clock.now });
    for (const write of [tool, progress]) {
      const gen = next();
      expect(gen.next().done).toBe(false);
      write();
      expect(finish(gen).text).toContain("last");
    }
    expect(scans.mock.calls.some(([sql, , lo]) => sql.includes("octet_length") && lo === 1)).toBe(false);
    const pending = next();
    expect(pending.next().done).toBe(false);
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(fn => transaction(() => {
      const result = fn();
      db.run("UPDATE messages SET text='changed' WHERE id=?", first);
      return result;
    }));
    progress();
    expect(() => finish(pending)).toThrow(/重新/);
    expect(scans.mock.calls.some(([sql, , lo]) => sql.includes("octet_length") && lo === 1)).toBe(true);
  } finally { close(); }
});

it("loads only in-range owner candidates and independent decisions before projecting text", () => {
  const { ledger, db, lin, post, read, close, pmReplyTo, createGraph } = fixture();
  try {
    const graphId = createGraph({ title: "step", steps: [{ key: "node", title: "step", deps: [] }] }).data.graph.id;
    const id = ledger.hubCall(lin.sessionId, "ask", { graphId, node: "node", text: "question", options: ["yes", "no"] }).data.messageId;
    const before = post("outside");
    const after = post("boundary");
    pmReplyTo(after, "irrelevant");
    ledger.decideTaskNode(graphId, "node", { clientId: "user", choice: "yes", askMessageId: id, note: "late" });
    const last = post("tail");
    const all = db.all.bind(db);
    const fetched = new Set<number>();
    vi.spyOn(db, "all").mockImplementation((sql, ...params) => {
      const rows = all(sql, ...params);
      if (sql.includes("SELECT * FROM messages WHERE id IN")) {
        for (const row of rows as { id: number }[]) fetched.add(row.id);
      }
      return rows;
    });
    expect(read({ scope: "user", after }).entries.map(e => e.text)).toEqual(["yes\nlate", "tail"]);
    expect(fetched.has(last)).toBe(true);
    expect(fetched.has(id)).toBe(true);
    expect(fetched.has(before)).toBe(false);
    expect(fetched.has(after)).toBe(false);
    expect(fetched.size).toBe(2);
  } finally { close(); }
});

it("finishes fixed owner searches and cursors under continuous PM text and tools but rejects mixed edits", async () => {
  const { ledger, db, lin, post, close, clock } = fixture();
  try {
    const after = post("boundary");
    const first = post("match A");
    const last = post("match B");
    for (const type of ["message.delivered", "message.processing"] as const) {
      ledger.applyDriverEvent(lin.sessionId, { type, messageIds: [last], at: ++clock.now });
    }
    const progress = () => {
      const id = String(++clock.now);
      ledger.applyDriverEvent(lin.sessionId, { type: "agent.text", text: "match private", uuid: id, at: clock.now });
      ledger.applyDriverEvent(lin.sessionId, {
        type: "agent.tool", name: "Read", input: { file_path: "a" }, uuid: id, toolUseId: id, at: ++clock.now,
      });
      ledger.applyDriverEvent(lin.sessionId, { type: "agent.tool_result", toolUseIds: [id], at: ++clock.now });
    };
    const run = async (query: HubArgs<"search">) => {
      const gen = ledger.searchBatches!(lin.sessionId, query);
      let step = gen.next();
      expect(step.done).toBe(false);
      while (!step.done) {
        await step.value;
        progress();
        step = gen.next();
      }
      expect(step.value.text).not.toMatch(/private|有新增/u);
      return step.value.data;
    };
    const page = await run({ scope: "user", after, limit: 1 });
    expect(page).toMatchObject({ entries: [{ messageId: first }] });
    expect(await run({ cursor: page.cursor! })).toMatchObject({ entries: [{ messageId: last }] });
    const keyword = await run({ scope: "user", keywords: ["match"], limit: 1 });
    expect(keyword).toMatchObject({ total: 2, hits: [{ messageId: last }] });
    expect(await run({ cursor: keyword.cursor! })).toMatchObject({ hits: [{ messageId: first }] });
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(fn => transaction(() => {
      const result = fn();
      db.run("UPDATE messages SET text='changed' WHERE id=?", first);
      return result;
    }));
    await expect(run({ cursor: keyword.cursor! })).rejects.toThrow(/变化/);
    await expect(run({ scope: "chat", limit: 1 })).rejects.toThrow(/重试/);
  } finally { close(); }
});
