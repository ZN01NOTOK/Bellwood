import type { Db } from "./db.ts";

const updates = new WeakMap<Db, number>();

export function standaloneActivityRows(db: Db) {
  return updates.get(db) ?? 0;
}

// Only direct updates outside transactions can be excluded from both change and row-growth checks.
export function countStandaloneUpdate(db: Db, changes: number) {
  if (changes && !db.inTransaction) updates.set(db, standaloneActivityRows(db) + changes);
}
