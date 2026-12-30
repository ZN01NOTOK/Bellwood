import { HUB_SEARCH_HIT_RESERVE_BYTES, HUB_SEARCH_HIT_RESERVE_PAGES, HUB_SEARCH_INDEX_BYTES } from "../../shared/limits.ts";
import { openDatabase, type Db } from "../store/db.ts";

export const SQLITE_FULL = 13;
export class IndexFull extends Error {}

export function sqliteCode(error: unknown) {
  const code = (error as { errcode?: number } | null)?.errcode;
  return typeof code === "number" ? code & 0xff : undefined;
}

export function checkDeadline(deadline: number) {
  if (performance.now() >= deadline) throw new Error("Search deadline exceeded");
}

function pages(db: Db) {
  return db.get<{ page_count: number }>("PRAGMA main.page_count")!.page_count;
}

export function openIndex() {
  let failed: unknown;
  let committed = 0;
  const db = openDatabase(":memory:", { onTransactionFailure: error => { failed = error; } });
  let size: number;
  try {
    size = db.get<{ page_size: number }>("PRAGMA main.page_size")!.page_size;
  } catch (error) {
    db.close();
    throw error;
  }

  function cap(bytes: number) {
    const limit = Math.floor(bytes / size);
    if (limit <= 0) throw new Error("No index pages available");
    try {
      db.exec(`PRAGMA main.max_page_count=${limit}`);
      if (db.get<{ max_page_count: number }>("PRAGMA main.max_page_count")!.max_page_count !== limit) {
        throw new Error("Index page limit mismatch");
      }
    } catch (error) {
      throw new Error("Cannot set index page limit", { cause: error });
    }
  }

  function transaction<T>(write: () => T, recover: () => boolean): T {
    const next = 1 - committed;
    for (let retry = false; ; retry = true) {
      failed = undefined;
      try {
        const result = db.transaction(() => {
          const value = write();
          // FTS can fill at COMMIT and auto-roll back. Check the in-memory header before replaying.
          db.exec(`PRAGMA main.user_version=${next}`);
          return value;
        });
        committed = next;
        return result;
      } catch (error) {
        if (sqliteCode(error) !== SQLITE_FULL) throw error;
        if (failed !== error || db.get<{ user_version: number }>("PRAGMA main.user_version")?.user_version !== committed) {
          throw new Error("Index rollback not confirmed", { cause: error });
        }
        if (retry || !recover()) throw new IndexFull("Index capacity exhausted", { cause: error });
      }
    }
  }

  return { db, size, cap, transaction, bytes: () => pages(db) * size };
}

export type IndexStorage = ReturnType<typeof openIndex>;

export function reserveHits(index: IndexStorage, frozen: Map<string, IndexStorage>, drop: (corpus: string) => void) {
  if (!frozen.size) return;
  const { db, size } = index;
  const { n } = db.get<{ n: number }>("SELECT count(*) n FROM refs")!;
  if (!n) return;
  const { max_page_count: limit } = db.get<{ max_page_count: number }>("PRAGMA main.max_page_count")!;
  const { freelist_count: free } = db.get<{ freelist_count: number }>("PRAGMA main.freelist_count")!;
  const reserve = Math.ceil(n * HUB_SEARCH_HIT_RESERVE_BYTES / size) + HUB_SEARCH_HIT_RESERVE_PAGES;
  const need = reserve - (limit - pages(db) + free);
  if (need <= 0) return;
  // At most two frozen indexes compete with the foreground query.
  const enough = [...frozen].find(([, other]) => other.bytes() >= need * size);
  if (enough) drop(enough[0]);
  else for (const key of frozen.keys()) drop(key);
  index.cap(availableBytes(frozen));
}

export function availableBytes(frozen: Map<string, IndexStorage>) {
  let remaining = HUB_SEARCH_INDEX_BYTES;
  for (const index of frozen.values()) remaining -= index.bytes();
  return remaining;
}
