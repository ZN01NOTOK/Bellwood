// Invariants: the daemon decides when a PM's memory review is due; the PM decides what changes.
// A review is planned from the always-loaded memory text, one bounded directory audit, and the last memory wakeup only.
// The audit never follows symbolic links and reads at most PM_MEMORY_MAX_DIR_SCAN entries.

import type { PmId } from "../shared/domain.ts";

export interface PmMemoryDirItem {
  name: string;
  kind: "file" | "dir" | "link";
  bytes: number;
  /** The always-loaded memory mentions this name, ignoring case. */
  referenced: boolean;
  /** A file over `PM_MEMORY_MAX_SUBFILE_BYTES`. */
  oversize: boolean;
}

export interface PmMemoryDirAudit {
  /** Top-level items except the `MEMORY.md` mirror, sorted by name. */
  items: PmMemoryDirItem[];
  totalBytes: number;
  scanTruncated: boolean;
}

export interface PmMemoryEntryRef {
  line: number;
  head: string;
}

export type PmMemoryReviewTrigger =
  | { kind: "near_budget"; bytes: number; budgetBytes: number }
  | { kind: "expired"; entries: readonly PmMemoryEntryRef[] }
  | { kind: "undated_project"; entries: readonly PmMemoryEntryRef[] }
  | { kind: "oversize_file"; name: string; bytes: number; maxBytes: number }
  | { kind: "orphan"; names: readonly string[] }
  | { kind: "dir_over_total"; bytes: number; maxBytes: number }
  | { kind: "interval"; since: number };

export interface PmMemoryLastReview {
  at: number;
  outcome: "open" | "done" | "failed";
  fingerprint: string;
}

export interface PmMemoryReviewInput {
  coreText: string;
  audit: PmMemoryDirAudit | null;
  nowMs: number;
  lastReview: PmMemoryLastReview | null;
  /** Time of the earliest memory change after `lastReview.at` (or ever, without a last review); `null` when none. */
  memoryChangedSince: number | null;
}

export interface PmMemoryReviewPlan {
  triggers: readonly PmMemoryReviewTrigger[];
  /** Identifies the memory state the triggers describe; equal state gives an equal fingerprint. */
  fingerprint: string;
  /** Wakeup deduplication ref; parsing it with `pmMemoryReviewFingerprintOf` returns `fingerprint`. */
  ref: string;
}

/** Precondition: none; a missing directory yields an empty audit. Postcondition: see `PmMemoryDirAudit`. */
export function auditPmMemoryDir(_pmMemoryDir: string, _pmId: PmId, _coreText: string): PmMemoryDirAudit {
  throw new Error("Not implemented");
}

/**
 * Postcondition: `null` while the last review is open, within `PM_MEMORY_REVIEW_MIN_GAP_MS` of a finished one,
 * within `PM_MEMORY_REVIEW_RETRY_MS` of a failed one, or when no trigger holds. State triggers whose fingerprint equals
 * a finished review's fingerprint do not fire again; a failed review's triggers fire again after the retry wait.
 */
export function planPmMemoryReview(_input: PmMemoryReviewInput): PmMemoryReviewPlan | null {
  throw new Error("Not implemented");
}

/** Postcondition: the fingerprint a plan's `ref` carries, or `null` for a ref this module did not produce. */
export function pmMemoryReviewFingerprintOf(_ref: string): string | null {
  throw new Error("Not implemented");
}
