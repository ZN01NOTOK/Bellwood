import { createHash } from "node:crypto";
import { LRUCache } from "lru-cache";
import { constants as C, DatabaseSync, type StatementColumnMetadata } from "node:sqlite";
import { HUB_SEARCH_BATCH_MS, HUB_SEARCH_STATEMENTS } from "../../shared/limits.ts";
import type { Db } from "./db.ts";

export type Write = { table: string; column: string; op: number; indirect: boolean };
export type Access = {
  reads: Set<string>;
  hash?: string;
  writes: Write[];
  columns: StatementColumnMetadata[];
  subquery: boolean;
};

export function environment(db: Db) {
  const { schema_version: schema } = db.get<{ schema_version: number }>("PRAGMA schema_version")!;
  const { schema_version: temp } = db.get<{ schema_version: number }>("PRAGMA temp.schema_version")!;
  const { data_version: data } = db.get<{ data_version: number }>("PRAGMA data_version")!;
  const precise = db.get<{ foreign_keys: number }>("PRAGMA foreign_keys")!.foreign_keys === 1
    && db.get<{ recursive_triggers: number }>("PRAGMA recursive_triggers")!.recursive_triggers === 0
    && !db.get("SELECT 1 FROM sqlite_temp_schema LIMIT 1")
    && !db.get("SELECT 1 FROM pragma_database_list WHERE name NOT IN ('main','temp')");
  return { data, schema: JSON.stringify([schema, temp, precise]), precise };
}

export type Compiler = ReturnType<typeof statementAccess> extends Generator<void, infer T> ? T : never;

export function* statementAccess(db: Db) {
  const schema = db.all<{ sql: string; type: string }>(
    `SELECT sql,type FROM sqlite_schema WHERE sql IS NOT NULL AND substr(name,1,7)!='sqlite_'
     ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, rowid`);
  const mirror = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
  const unique = new Set<string>();
  const integerIds = new Set<string>();
  const cache = new LRUCache<string, Access>({ max: HUB_SEARCH_STATEMENTS });
  let current: Access | undefined;
  let prepared = false;

  try {
    mirror.function("casefold", { deterministic: true }, value => String(value).toLowerCase());
    let start = performance.now();
    for (const { sql, type } of schema) {
      if (type === "table" && sql.toUpperCase().includes("REPLACE")) throw new Error("Implicit replacement");
      mirror.exec(sql);
      if (performance.now() - start >= HUB_SEARCH_BATCH_MS) {
        yield;
        start = performance.now();
      }
    }
    for (const row of mirror.prepare(`SELECT t.name AS tbl,p.name AS col,p.type FROM sqlite_schema t,
      pragma_table_info(t.name) p WHERE t.type='table' AND p.pk`).all()) {
      unique.add(`${row.tbl}.${row.col}`);
      if (row.col === "id" && row.type === "INTEGER") integerIds.add(String(row.tbl));
    }
    for (const row of mirror.prepare(`SELECT t.name AS tbl, i.partial, c.name AS col FROM sqlite_schema t,
      pragma_index_list(t.name) i, pragma_index_info(i.name) c WHERE t.type='table' AND i."unique"`).all()) {
      unique.add(`${row.tbl}.${row.partial || !row.col ? "*" : row.col}`);
      if (row.col === "id") integerIds.delete(String(row.tbl));
    }
    mirror.setAuthorizer((op, table, col, database, via) => {
      if (!current || (database && database !== "main")) return C.SQLITE_DENY;
      if (op === C.SQLITE_READ && table) { current.reads.add(table + ".*"); if (col) current.reads.add(table + "." + col); }
      else if (table && (op === C.SQLITE_INSERT || op === C.SQLITE_DELETE || op === C.SQLITE_UPDATE)) {
        const whole = op !== C.SQLITE_UPDATE || !col || col === "ROWID" || unique.has(table + "." + col) || unique.has(table + ".*");
        current.writes.push({ table, column: whole ? "*" : col, op, indirect: via !== null });
      } else if (op === C.SQLITE_SELECT) {
        if (!via) current.subquery = true;
      } else if (op !== C.SQLITE_FUNCTION && op !== C.SQLITE_RECURSIVE) return C.SQLITE_DENY;
      return C.SQLITE_OK;
    });
    prepared = true;
  } finally {
    if (!prepared) mirror.close();
  }

  function compile(sql: string): Access {
    const found = cache.get(sql);
    if (found) return found;
    current = { reads: new Set(), writes: [], columns: [], subquery: false };
    try {
      const statement = mirror.prepare(sql);
      if (statement.sourceSQL !== sql) throw new Error("Incomplete classification");
      current.columns = statement.columns();
      if (current.writes.length) current.hash = createHash("sha256").update(sql).digest("hex").slice(0, 12);
      cache.set(sql, current);
      return current;
    } finally { current = undefined; }
  }
  return { compile, integerIds, close: () => mirror.close() };
}
