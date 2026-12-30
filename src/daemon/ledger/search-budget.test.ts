import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { HUB_SEARCH_HIT_RESERVE_BYTES, HUB_SEARCH_HIT_RESERVE_PAGES, HUB_SEARCH_INDEX_BYTES } from "../../shared/limits.ts";
import * as store from "../store/db.ts";
import { openIndex, reserveHits } from "./search-budget.ts";
import { ranker } from "./search-rank.ts";
import type { Source } from "./search-sources.ts";

it("reserves only missing hit pages after clearing hits, taking the fewest frozen indexes in LRU order", () => {
  const current = openIndex(), older = openIndex(), newer = openIndex();
  const { db, size } = current;
  try {
    const rows = 1024;
    db.exec(`CREATE TABLE refs(id INTEGER PRIMARY KEY);
      WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<${rows}) INSERT INTO refs SELECT i FROM r;
      CREATE TABLE hits(doc INTEGER PRIMARY KEY, mask, direct_mask, score);
      INSERT INTO hits SELECT id,1,1,0.25 FROM refs`);
    newer.db.exec("CREATE TABLE padding(x)");
    const reserve = Math.ceil(rows * HUB_SEARCH_HIT_RESERVE_BYTES / size) + HUB_SEARCH_HIT_RESERVE_PAGES;
    db.transaction(() => {
      db.exec("DELETE FROM hits");
      const { freelist_count: free } = db.get<{ freelist_count: number }>("PRAGMA freelist_count")!;
      expect(free).toBeGreaterThan(0);
      const evictions = (missing: number) => {
        current.cap(current.bytes() + (reserve - free - missing) * size);
        const frozen = new Map([["old", older], ["new", newer]]);
        const removed: string[] = [];
        reserveHits(current, frozen, key => { frozen.delete(key); removed.push(key); });
        return removed;
      };
      expect(evictions(-1)).toEqual([]);
      expect(evictions(0)).toEqual([]);
      expect(evictions(1)).toEqual(["old"]);
      expect(evictions(older.bytes() / size + 1)).toEqual(["new"]);
      expect(evictions(newer.bytes() / size + 1)).toEqual(["old", "new"]);
      expect(db.get("PRAGMA max_page_count")).toEqual({ max_page_count: Math.floor(HUB_SEARCH_INDEX_BYTES / size) });
    });
  } finally { db.close(); older.db.close(); newer.db.close(); }
});

const batch: Source[] = [
  { ref: { id: 1, worker: 0, field: "body" }, text: "test", anchor: 1,
    hit: { kind: "message", where: "user", messageId: 1, snippet: "", createdAt: 1 } },
  { ref: { id: 0, worker: 1, field: "task" }, text: "test two", anchor: 0,
    hit: { kind: "worker", where: "task", workerId: 1, title: "test", status: "进行中", snippet: "", createdAt: 1 } },
];
const query = { keywords: ["test", "two"], offset: 0, limit: 2 };
const start = (corpus: string) => ({ start: corpus, corpus, mode: "build" as const, deadline: Infinity });

it("closes forgotten indexes and restores the page budget before the next batch", () => {
  const open = vi.spyOn(store, "openDatabase");
  const index = ranker();
  try {
    index.run(start("one"));
    index.run(query);
    index.run(start("two"));
    const [old, active] = open.mock.results.map(r => r.value as store.Db);
    const limit = () => active!.get<{ max_page_count: number }>("PRAGMA max_page_count")!.max_page_count;
    const size = active!.get<{ page_size: number }>("PRAGMA page_size")!.page_size;
    expect(limit()).toBeLessThan(Math.floor(HUB_SEARCH_INDEX_BYTES / size));
    index.forget(["one"]);
    expect(() => old!.get("SELECT 1")).toThrow();
    expect(limit()).toBe(Math.floor(HUB_SEARCH_INDEX_BYTES / size));
    index.run({ batch });
    expect(index.run(query).result).toMatchObject({ total: 2 });
  } finally { index.close(); open.mockRestore(); }
});

it.each(["INSERT INTO docs", "INSERT INTO hits", "DELETE FROM hits WHERE"])("replays only the transaction that filled during %s", sql => {
  const open = vi.spyOn(store, "openDatabase");
  const index = ranker();
  try {
    index.run(start("one"));
    index.run({ batch });
    const expected = index.run(query).result;
    index.run(start("two"));
    const db = open.mock.results.at(-1)!.value as store.Db;
    const { exec, run } = db;
    let attempts = 0;
    const fault = (statement: string) => {
      if (statement.includes(sql) && ++attempts === 1) throw Object.assign(new Error("full"), { errcode: 13 });
    };
    db.run = (statement, ...params) => {
      const result = run(statement, ...params);
      if (statement.includes("INTO hits") || params[0] === 2) fault(statement);
      return result;
    };
    db.exec = statement => { exec(statement); fault(statement); };
    const added = index.run({ batch });
    const ranked = index.run(query);
    expect(attempts).toBeGreaterThan(1);
    expect([...added.evicted, ...ranked.evicted]).toEqual(["one"]);
    expect(ranked.result).toEqual(expected);
    expect(index.run({ ...start("two"), base: "lost", mode: "append" }).result).toBe("build");
  } finally { index.close(); open.mockRestore(); }
});

it("never replays a commit whose outcome cannot be confirmed as rolled back", () => {
  const index = openIndex();
  const exec = DatabaseSync.prototype.exec;
  const recover = vi.fn(() => true);
  const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
    exec.call(this, sql);
    if (sql === "COMMIT") throw Object.assign(new Error("uncertain"), { errcode: 13 });
  });
  try {
    expect(() => index.transaction(() => index.db.exec("CREATE TABLE t(x)"), recover)).toThrow(/rollback not confirmed/);
    expect(recover).not.toHaveBeenCalled();
  } finally { spy.mockRestore(); index.db.close(); }
});
