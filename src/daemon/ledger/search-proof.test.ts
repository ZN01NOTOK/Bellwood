import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { HUB_SEARCH_MAX_WINDOWS, HUB_SEARCH_PROJECTS } from "../../shared/limits.ts";
import { migrate, openDatabase } from "../store/index.ts";
import { createPmFrictionFixture } from "./pm-friction-fixture.ts";
import { observeSearch, reuse, stopSearch } from "./search-proof.ts";

afterEach(() => { vi.restoreAllMocks(); });

function fixture() {
  const f = createPmFrictionFixture();
  const { db, ledger, lin } = f;
  const other = f.createPm("Other");
  const post = (p: typeof lin, text: string) => ledger.postUserMessage({ conversationId: p.conversationId, clientId: text, text }).messageId;
  const foreign = post(other, "foreign"), local = post(lin, "local");
  const watch = observeSearch(db);
  for (const _ of watch.prepare()) { /* synchronous test */ }
  const read = (owner = lin.conversationId) => {
    const proof = watch.proof(owner, local);
    watch.read(proof, () => db.all("SELECT * FROM messages"));
    return proof;
  };
  return { ...f, other, foreign, local, watch, read };
}

it("ties RETURNING to every actual target and drops ambiguous origins", () => {
  const { db, local, foreign, read, watch, other, close } = fixture();
  try {
    const one = read(), two = read(other.conversationId);
    db.get("UPDATE messages SET text='foreign' WHERE id=? RETURNING id AS key", foreign);
    expect(watch.valid(one)).toBe(true);
    expect(watch.valid(two)).toBe(false);
    for (const suffix of [
      "RETURNING conversation_id AS id", "RETURNING id, ? AS id", "RETURNING (SELECT id FROM messages WHERE id=?) AS id",
      "RETURNING (SELECT id FROM messages WHERE id=?) AS alias", "RETURNING 1 AS id",
    ]) {
      const proof = read();
      db.get("UPDATE messages SET text='changed' WHERE id=? " + suffix, local, ...(suffix.includes("?") ? [foreign] : []));
      expect(watch.valid(proof), suffix).toBe(false);
    }
    for (const method of ["all", "get"] as const) {
      const proof = read();
      db[method]("UPDATE messages SET text='batch' WHERE id IN (?,?) RETURNING id", foreign, local);
      expect(watch.valid(proof)).toBe(false);
    }
    const mixed = read();
    db.transaction(() => {
      db.get("UPDATE messages SET text='foreign' WHERE id=? RETURNING id", foreign);
      db.get("UPDATE messages SET text='silent' WHERE id=? RETURNING id", local);
    });
    expect(watch.valid(mixed)).toBe(false);
  } finally { close(); }
});

it("invalidates both sides of a move, implicit deletion, identity changes and UPSERT", () => {
  const { db, local, foreign, lin, other, read, watch, close } = fixture();
  try {
    for (const sql of [
      "UPDATE messages SET conversation_id=? WHERE id=? RETURNING id",
      "UPDATE messages SET kind='tool',conversation_id=? WHERE id=? RETURNING id",
      "UPDATE messages SET sender='system',conversation_id=? WHERE id=? RETURNING id",
    ]) {
      const a = read(), b = read(other.conversationId);
      db.get(sql, other.conversationId, local);
      expect([watch.valid(a), watch.valid(b)]).toEqual([false, false]);
      db.run("UPDATE messages SET conversation_id=?,kind='text',sender='user' WHERE id=?", lin.conversationId, local);
    }
    const insert = `INTO messages(conversation_id,sender,kind,text,dedupe_key,created_at,updated_at)
      VALUES(?,'user','text','away',?,1,1)`;
    const key = db.get<{ dedupe_key: string }>("SELECT dedupe_key FROM messages WHERE id=?", local)!.dedupe_key;
    const upsert = read();
    db.run("INSERT " + insert + " ON CONFLICT(dedupe_key) DO UPDATE SET text=excluded.text", other.conversationId, key);
    expect(watch.valid(upsert)).toBe(false);
    const replace = read();
    db.run("INSERT OR REPLACE " + insert, other.conversationId, key);
    expect(watch.valid(replace)).toBe(false);
    expect(db.get("SELECT 1 FROM messages WHERE id=?", local)).toBeUndefined();
    const move = read();
    db.run("UPDATE OR REPLACE messages SET dedupe_key=? WHERE id=?", key, foreign);
    expect(watch.valid(move)).toBe(false);
  } finally { close(); }
});

it("retains writes before first read, inherited dependencies, eviction and listener epochs", () => {
  const { db, lin, local, watch, read, close } = fixture();
  try {
    const proof = watch.proof(lin.conversationId, local);
    db.run("UPDATE messages SET text='edited' WHERE id=?", local);
    expect(watch.valid(proof)).toBe(true);
    watch.read(proof, () => db.get("SELECT text FROM messages WHERE id=?", local));
    expect(watch.valid(proof)).toBe(false);
    const previous = read();
    const next = watch.proof(lin.conversationId, local);
    expect(reuse(db, next, previous)).toBe(true);
    db.run("UPDATE messages SET status='cancelled' WHERE id=?", local);
    expect(watch.valid(next)).toBe(false);
    const before = read();
    for (let i = 1; i <= HUB_SEARCH_PROJECTS; i++) watch.proof(lin.conversationId + i, 1);
    expect(watch.valid(before)).toBe(false);
    const old = read();
    stopSearch(db);
    const again = observeSearch(db);
    expect(reuse(db, again.proof(lin.conversationId, local), old)).toBe(false);
  } finally { close(); }
});

it("separates overlapping message ranges without hiding earlier edits or reviving evicted proofs", () => {
  const { db, ledger, lin, watch, local, read, close } = fixture();
  try {
    const older = read();
    const owner = lin.conversationId;
    const id = ledger.postUserMessage({ conversationId: owner, clientId: "tail", text: "tail" }).messageId;
    const newer = watch.proof(owner, id);
    const edit = (key: number) => db.get("UPDATE messages SET text=text||'!' WHERE id=? RETURNING id", key);
    edit(id);
    watch.read(newer, () => db.get("SELECT text FROM messages WHERE id=?", id));
    expect(watch.valid(older)).toBe(true);
    expect(watch.valid(newer)).toBe(false);
    const last = watch.proof(owner, id);
    db.transaction(() => { edit(local); edit(id); });
    expect(watch.valid(older)).toBe(false);
    for (let i = 1; i <= HUB_SEARCH_MAX_WINDOWS; i++) watch.proof(owner, id + i);
    const replacement = watch.proof(owner, id);
    expect(watch.valid(replacement)).toBe(true);
    expect(watch.valid(last)).toBe(false);
    expect(reuse(db, replacement, last)).toBe(false);
  } finally { close(); }
});

it("retains unread column changes across appends without replacing a newer stamp", () => {
  const { db, ledger, lin, watch, local, close } = fixture();
  try {
    const start = (id: number) => watch.proof(lin.conversationId, id);
    const edit = (id: number) => db.get("UPDATE messages SET text=text||'!' WHERE id=? RETURNING id", id);
    const base = start(local);
    edit(local);
    const tail = ledger.postUserMessage({ conversationId: lin.conversationId, clientId: "tail", text: "tail" }).messageId;
    const append = start(tail);
    expect(reuse(db, append, base)).toBe(true);
    watch.read(append, () => db.get("SELECT text FROM messages LIMIT 1"));
    expect(watch.valid(append)).toBe(false);
    const previous = start(local), current = start(tail);
    edit(tail);
    expect(reuse(db, current, previous)).toBe(true);
    watch.read(current, () => db.get("SELECT text FROM messages LIMIT 1"));
    expect(watch.valid(current)).toBe(false);
  } finally { close(); }
});

it("excludes only canonical newly inserted reminders above the ceiling", () => {
  const { db, lin, ledger, other, watch, read, local, close } = fixture();
  try {
    ledger.hubCall(lin.sessionId, "trigger.add", { name: "watch", on: "watch", body: "match" });
    const triggerId = ledger.triggers.load()[0]!.id;
    const insert = `INSERT INTO messages(conversation_id,session_id,status,sender,kind,text,meta,dedupe_key,created_at,updated_at)
      VALUES(?,?,'queued','system','text','x',?,?,1,1) RETURNING id`;
    const fire = { event: "trigger.fire", triggerId, name: "watch", firedAt: 23 };
    const key = "system:" + lin.conversationId + ":trigger.fire:" + triggerId + ":";
    const before = read();
    db.get(insert, lin.conversationId, lin.sessionId, JSON.stringify(fire), key + 23);
    expect(watch.valid(before)).toBe(true);
    for (const [suffix, data] of [
      [24, fire], [25, { ...fire, firedAt: 25, askMessageId: local }], [26, { ...fire, firedAt: 26, event: "pm.wakeup" }],
      [27, { ...fire, firedAt: 27, name: null }],
    ] as const) {
      const prior = read();
      db.get(insert, lin.conversationId, lin.sessionId, JSON.stringify(data), key + suffix);
      expect(watch.valid(prior)).toBe(false);
    }
    const mismatch = read();
    db.get(insert, lin.conversationId, other.sessionId, JSON.stringify({ ...fire, firedAt: 29 }), key + 29);
    expect(watch.valid(mismatch)).toBe(false);
    const mixed = read();
    db.transaction(() => {
      db.get(insert, lin.conversationId, lin.sessionId, JSON.stringify({ ...fire, firedAt: 28 }), key + 28);
      db.run("UPDATE messages SET text='changed' WHERE id=?", local);
    });
    expect(watch.valid(mixed)).toBe(false);
  } finally { close(); }
});

it("does not veto or replay a write when the compiler fails", () => {
  const { db, local, read, watch, close } = fixture();
  try {
    const proof = read();
    const original = DatabaseSync.prototype.prepare;
    const failure = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementationOnce(function (this: DatabaseSync, sql) {
      return original.call(this, sql);
    }).mockImplementationOnce(() => { throw Error("compiler"); });
    db.run("UPDATE messages SET text=text||'!' WHERE id=?", local);
    expect(failure).toHaveBeenCalledTimes(2);
    expect(db.get("SELECT text FROM messages WHERE id=?", local)).toEqual({ text: "local!" });
    expect(watch.valid(proof)).toBe(false);
  } finally { close(); }
});

it("distinguishes a new composite-key receipt from a hidden replacement by rowid", () => {
  const { db, lin, other, watch, close } = fixture();
  try {
    db.run("INSERT INTO task_groups(id,pm_id,name) VALUES(1,?,'left'),(2,?,'right')", lin.pmId, other.pmId);
    const insert = "INTO task_group_requests(pm_id,request_id,digest,group_id,worker_id) VALUES(?,'send','hash',?,NULL)";
    const { lastInsertRowid } = db.run("INSERT " + insert, lin.pmId, 1);
    const proof = watch.proof(lin.conversationId, 1);
    watch.read(proof, () => db.all("SELECT request_id FROM task_group_requests WHERE pm_id=?", lin.pmId));
    db.run("INSERT " + insert, other.pmId, 2);
    expect(watch.valid(proof)).toBe(true);
    db.run("INSERT OR REPLACE INTO task_group_requests(rowid,pm_id,request_id,digest,group_id,worker_id) VALUES(?,?,'end','hash',?,NULL)",
      lastInsertRowid, other.pmId, 2);
    expect(watch.valid(proof)).toBe(false);
    expect(db.get("SELECT 1 FROM task_group_requests WHERE pm_id=?", lin.pmId)).toBeUndefined();
  } finally { close(); }
});

it("falls back to all changes without blocking quiet reads or ordinary statements", () => {
  const { db, lin, local, ledger, close } = fixture();
  function run() {
    const read = ledger.searchBatches!(lin.sessionId, { at: local, around: 0 });
    let step = read.next();
    while (!step.done) step = read.next();
    return step.value.text;
  }
  try {
    db.exec("PRAGMA foreign_keys=OFF");
    expect(run()).toContain("local");
    db.run("UPDATE messages SET text='foreignKeysOff' WHERE id=?", local);
    expect(run()).toContain("foreignKeysOff");
    db.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON");
    db.run("UPDATE messages SET text='recursive' WHERE id=?", local);
    expect(run()).toContain("recursive");
    db.exec("PRAGMA recursive_triggers=OFF");
    expect(run()).toContain("recursive");
  } finally { close(); }
});

it("discards proofs after a write on another connection to a shared database", () => {
  const { root, close } = createPmFrictionFixture();
  const file = join(root, "shared.db");
  const db = openDatabase(file);
  migrate(db);
  const second = openDatabase(file);
  try {
    const watch = observeSearch(db);
    for (const _ of watch.prepare()) { /* synchronous test */ }
    const proof = watch.proof(1, 1);
    watch.read(proof, () => db.get("SELECT title FROM conversations LIMIT 1"));
    expect(watch.valid(proof)).toBe(true);
    second.run("INSERT INTO conversations(kind,title,created_at) VALUES('pm','added',1)");
    watch.check();
    expect(watch.valid(proof)).toBe(false);
  } finally { stopSearch(db); second.close(); db.close(); close(); }
});
