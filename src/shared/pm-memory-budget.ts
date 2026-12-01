// Invariants: this module is the only reader of the note syntax `- [<type> <YYYY-MM-DD>] <text>` in PM memory text.
// Sizes are UTF-8 bytes so one budget means about the same number of tokens in any script.
// Parsing never throws: prose, headings, unknown tags, and malformed dates become untyped or undated entries.

export const PM_MEMORY_ENTRY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type PmMemoryEntryType = (typeof PM_MEMORY_ENTRY_TYPES)[number];

export interface PmMemoryEntry {
  /** 1-based line of the entry's first line in the source text. */
  line: number;
  /** `null` for prose blocks, untagged list items, and unknown tags. */
  type: PmMemoryEntryType | null;
  /** ISO day `YYYY-MM-DD` when the tag carries a valid calendar date, otherwise `null`. */
  date: string | null;
  /** The entry's full text including continuation lines, with line endings normalized to `\n`. */
  text: string;
  bytes: number;
}

export interface PmMemoryUsage {
  bytes: number;
  budgetBytes: number;
  entries: number;
}

export type PmMemoryWriteProblem =
  | { kind: "over_budget"; bytes: number; budgetBytes: number }
  | { kind: "entry_too_long"; line: number; head: string; bytes: number; maxBytes: number }
  | { kind: "project_undated"; line: number; head: string };

/** Postcondition: returns the top-level entries in source order; headings and blank lines are not entries. */
export function parsePmMemoryEntries(_text: string): PmMemoryEntry[] {
  throw new Error("Not implemented");
}

/** Postcondition: `bytes` is the UTF-8 size of the whole text and `budgetBytes` is `PM_MEMORY_CORE_BUDGET_BYTES`. */
export function pmMemoryUsage(_text: string): PmMemoryUsage {
  throw new Error("Not implemented");
}

/**
 * Checks a PM's replacement of the saved text with a new text.
 * Postcondition: reports `over_budget` only when the new text exceeds the budget and is larger than the saved text;
 * reports `entry_too_long` and `project_undated` only for entries of the new text that are new or changed.
 * An empty array means the write is allowed.
 */
export function checkPmMemoryWrite(_before: string, _after: string): PmMemoryWriteProblem[] {
  throw new Error("Not implemented");
}

/** Postcondition: true only for a dated `project` entry whose date is at least `PM_MEMORY_PROJECT_TTL_DAYS` before the given time. */
export function isPmMemoryEntryExpired(_entry: PmMemoryEntry, _nowMs: number): boolean {
  throw new Error("Not implemented");
}

/** Postcondition: the entries for which `isPmMemoryEntryExpired` holds, in source order. */
export function expiredPmMemoryEntries(_text: string, _nowMs: number): PmMemoryEntry[] {
  throw new Error("Not implemented");
}
