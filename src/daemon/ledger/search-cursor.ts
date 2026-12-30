import { clearIndex } from "./search-index.ts";
import { LRUCache } from "lru-cache";
import { createHash, randomBytes } from "node:crypto";
import type { HubArgs } from "../../shared/hub.ts";
import { HUB_SEARCH_CURSOR_TTL_MS, HUB_SEARCH_MAX_WINDOWS, HUB_SEARCH_VIEWS } from "../../shared/limits.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { stopSearch, type Proof } from "./search-proof.ts";
import { fail, type LedgerContext } from "./context.ts";

export type ReadQuery = Exclude<HubArgs<"search">, { keywords: string[] } | { cursor: string }>;
export interface KeywordWindow {
  literalOnly?: true;
  keywords: string[]; scope: import("../../shared/hub.ts").SearchScope; limit: number;
  ceiling: number; worker: number; offset: number; expires: number; version: string;
}
export type Reader = { session: number; generation: number; conversation: number; pm: boolean };
export type Position = [anchor: number, order: number, at: number, id: number];
export interface SearchWindow {
  query: ReadQuery;
  ceiling: number;
  expires: number;
  version: string;
  position?: Position;
  offset: number;
}

export function restart(query: ReadQuery): never {
  const args = "at" in query
    ? `--at ${query.answer ? "a" : ""}${query.at}${query.end ? "-" + query.end : query.around !== undefined ? " --around " + query.around : ""}`
    : `--scope ${query.scope}${query.after ? " --after " + query.after : ""}${query.limit ? " --limit " + query.limit : ""}`;
  throw fail("invalid", `续页已过期或记录有变化（可能有新增答复），请重新查询：${HUB_COMMAND} search ${args}`);
}

export interface SearchView {
  proof?: Proof;
  session: number;
  version: string;
  ids: number[];
  replies: Position[];
  uncertain: boolean;
}

function createCache() {
  return {
    active: new Map<number, { readers: number }>(),
    windows: new LRUCache<string, { owner: string; session: number; state: SearchWindow | KeywordWindow }>({
      max: HUB_SEARCH_MAX_WINDOWS, ttl: HUB_SEARCH_CURSOR_TTL_MS,
    }),
    views: new LRUCache<string, SearchView>({ max: HUB_SEARCH_VIEWS, ttl: HUB_SEARCH_CURSOR_TTL_MS }),
  };
}

const caches = new WeakMap<LedgerContext, ReturnType<typeof createCache>>();

function cache(ctx: LedgerContext) {
  let value = caches.get(ctx);
  if (!value) caches.set(ctx, value = createCache());
  return value;
}

// An archive followed by an immediate restore must still cancel already decoded pages.
export function holdSearch(ctx: LedgerContext, session: number) {
  const { active } = cache(ctx);
  const entry = active.get(session) ?? { readers: 0 };
  if (!entry.readers) active.set(session, entry);
  entry.readers++;
  const valid = () => active.get(session) === entry;
  return {
    valid,
    release() {
      entry.readers--;
      if (!entry.readers && valid()) active.delete(session);
    },
  };
}

export function forgetSearch(ctx: LedgerContext, session?: number) {
  clearIndex(ctx, session);
  if (session === undefined) {
    stopSearch(ctx.db);
    return caches.delete(ctx);
  }
  const value = caches.get(ctx);
  if (!value) return;
  value.active.delete(session);
  for (const entry of [value.windows, value.views]) {
    for (const [key, saved] of entry) if (saved.session === session) entry.delete(key);
  }
}

export function pagination(ctx: LedgerContext, reader: Reader) {
  const { windows, views } = cache(ctx);
  const owner = JSON.stringify(reader);
  let previous: string | undefined;
  function encode(state: SearchWindow | KeywordWindow) {
    const key = "s" + (previous ? createHash("sha256").update(previous).update(JSON.stringify(state)).digest("base64url") : randomBytes(32).toString("base64url"));
    windows.set(key, { owner, session: reader.session, state: { ...state } });
    return key;
  }
  function decode(cursor: string) {
    const entry = windows.get(cursor);
    if (!entry || entry.owner !== owner) throw fail("invalid", `续页码不可用，请重新运行原查询，或用 ${HUB_COMMAND} search --scope chat 浏览`);
    if (ctx.now() >= entry.state.expires) {
      if ("query" in entry.state) restart(entry.state.query);
      throw fail("invalid", "续页已过期，请重新运行原关键词查询");
    }
    previous = cursor;
    return { ...entry.state };
  }
  return { encode, decode, views, owner };
}
