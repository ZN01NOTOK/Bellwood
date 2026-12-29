import { createHash, randomBytes } from "node:crypto";
import type { HubArgs } from "../../shared/hub.ts";
import { HUB_SEARCH_MAX_WINDOWS } from "../../shared/limits.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { fail, type LedgerContext } from "./context.ts";

export type ReadQuery = Exclude<HubArgs<"search">, { keywords: string[] } | { cursor: string }>;
export type Reader = { started: number; session: number; generation: number; conversation: number; pm: boolean };
export type Position = [anchor: number, order: number, at: number, id: number];
export interface SearchWindow {
  query: ReadQuery;
  ceiling: number;
  expires: number;
  version: string;
  cardIds?: number[];
  position?: Position;
  offset: number;
}

export function restart(query: ReadQuery): never {
  const args = "at" in query
    ? `--at ${query.answer ? "a" : ""}${query.at}${query.end ? "-" + query.end : query.around !== undefined ? " --around " + query.around : ""}`
    : `--scope ${query.scope}${query.after ? " --after " + query.after : ""}${query.limit ? " --limit " + query.limit : ""}`;
  throw fail("invalid", `续页已过期或记录有变化（可能有新增答复），请重新查询：${HUB_COMMAND} search ${args}`);
}

// Connection-local windows catch edits even when updated_at and the change log do not move.
function watch(ctx: LedgerContext) {
  const { db } = ctx;
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS search_windows (
      key TEXT PRIMARY KEY, session INTEGER, reader TEXT, conversation INTEGER, hi INTEGER, expires INTEGER,
      state TEXT, stale INTEGER DEFAULT 0
    );
    CREATE TEMP TRIGGER IF NOT EXISTS search_edit AFTER UPDATE ON main.messages
    WHEN (OLD.kind='text' OR NEW.kind='text') AND (
      OLD.text IS NOT NEW.text OR OLD.meta IS NOT NEW.meta OR OLD.sender IS NOT NEW.sender OR
      OLD.kind IS NOT NEW.kind OR OLD.conversation_id IS NOT NEW.conversation_id OR OLD.id IS NOT NEW.id OR
      OLD.created_at IS NOT NEW.created_at OR OLD.dedupe_key IS NOT NEW.dedupe_key OR
      (OLD.status IS NOT NEW.status AND (OLD.sender='system' OR OLD.status='cancelled' OR NEW.status='cancelled')))
    BEGIN
      UPDATE search_windows SET stale=1 WHERE stale=0 AND ((conversation=OLD.conversation_id AND OLD.id <= hi)
        OR (conversation=NEW.conversation_id AND NEW.id <= hi));
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS search_remove AFTER DELETE ON main.messages WHEN OLD.kind='text'
    BEGIN UPDATE search_windows SET stale=1 WHERE stale=0 AND conversation=OLD.conversation_id AND OLD.id <= hi; END;
    CREATE TEMP TRIGGER IF NOT EXISTS search_insert AFTER INSERT ON main.messages WHEN NEW.kind='text'
    BEGIN UPDATE search_windows SET stale=1 WHERE stale=0 AND conversation=NEW.conversation_id AND NEW.id <= hi; END;
    CREATE TEMP TRIGGER IF NOT EXISTS search_end AFTER UPDATE OF status,generation ON main.agent_sessions
    WHEN NEW.status='ended' OR NEW.generation!=OLD.generation
    BEGIN DELETE FROM search_windows WHERE session=OLD.id; END;
    CREATE TEMP TRIGGER IF NOT EXISTS search_drop AFTER DELETE ON main.agent_sessions
    BEGIN DELETE FROM search_windows WHERE session=OLD.id; END;
  `);
}

export function pagination(ctx: LedgerContext, reader: Reader) {
  const { db } = ctx;
  const owner = JSON.stringify([reader.session, reader.generation, reader.conversation, reader.pm]);
  let previous: string | undefined;
  function candidates(ceiling: number) {
    if (!db.get("SELECT 1 FROM sqlite_temp_master WHERE name='search_windows'")) return;
    const row = db.get<{ state: string; hi: number }>(
      "SELECT state, hi FROM search_windows WHERE reader=? AND stale=0 AND hi<=? AND expires>? ORDER BY hi DESC, rowid DESC LIMIT 1",
      owner, ceiling, ctx.now());
    if (!row) return;
    if (row.hi < ceiling && db.get(
      "SELECT 1 FROM messages WHERE conversation_id=? AND id>? AND id<=? AND kind='text' AND sender IN ('agent','system') AND meta IS NOT NULL LIMIT 1",
      reader.conversation, row.hi, ceiling)) return;
    return (JSON.parse(row.state) as SearchWindow).cardIds;
  }
  function encode(state: SearchWindow) {
    watch(ctx);
    const value = JSON.stringify(state);
    const hi = "at" in state.query && !state.query.end ? 0 : state.ceiling;
    const key = "s" + (previous ? createHash("sha256").update(previous).update(value).digest("base64url") : randomBytes(32).toString("base64url"));
    db.run("DELETE FROM search_windows WHERE expires<=?", ctx.now());
    db.run(`INSERT OR IGNORE INTO search_windows (key,session,reader,conversation,hi,expires,state)
            VALUES (?,?,?,?,?,?,?)`, key, reader.session, owner, reader.conversation, hi, state.expires, value);
    db.run("DELETE FROM search_windows WHERE rowid IN (SELECT rowid FROM search_windows ORDER BY rowid DESC LIMIT -1 OFFSET ?)", HUB_SEARCH_MAX_WINDOWS);
    return key;
  }
  function decode(cursor: string): SearchWindow {
    const row = db.get("SELECT 1 FROM sqlite_temp_master WHERE name='search_windows'") &&
      db.get<{ state: string; stale: number }>(
        `SELECT w.state, w.stale FROM search_windows w
           JOIN agent_sessions s ON s.id=w.session AND s.status!='ended'
           JOIN conversations c ON c.id=w.conversation
           LEFT JOIN workers a ON a.id=s.worker_id
          WHERE w.key=? AND w.reader=? AND (s.worker_id IS NULL OR a.status!='ended')
            AND NOT EXISTS (SELECT 1 FROM pm_archives WHERE pm_id=c.pm_id)`, cursor, owner);
    if (!row) throw fail("invalid", `续页码不可用，请重新运行原查询，或用 ${HUB_COMMAND} search --scope chat 浏览`);
    const state: SearchWindow = JSON.parse(row.state);
    if (ctx.now() >= state.expires || row.stale) restart(state.query);
    previous = cursor;
    return state;
  }
  return { encode, decode, candidates };
}
