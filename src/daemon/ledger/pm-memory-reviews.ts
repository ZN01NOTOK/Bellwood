// Invariants: at most one open `memory` wakeup per PM conversation; review state lives only in those wakeup messages,
// so restarts, archive, and unarchive need no extra bookkeeping. Directory audits run outside the write transaction.

import type { PmId } from "../../shared/domain.ts";
import type { LedgerContext } from "./context.ts";
import type { LedgerPersona } from "./persona.ts";

export interface LedgerPmMemoryReviews {
  /**
   * Plans a memory review for every unarchived PM whose current session has been idle for `PM_MEMORY_REVIEW_IDLE_MS`
   * and queues one `pm.wakeup` with source `memory` for each due plan.
   * Postcondition: returns the PMs that got a new wakeup; running it again with unchanged state queues nothing.
   */
  runPmMemoryReviews(): { queued: PmId[] };
}

/** Precondition: persona was created on the same ledger context. */
export function createLedgerPmMemoryReviews(
  _ctx: LedgerContext,
  _persona: Pick<LedgerPersona, "pmRow" | "assertPmNotArchived">,
  _pmMemoryDir: string | undefined,
): LedgerPmMemoryReviews {
  return {
    runPmMemoryReviews() {
      throw new Error("Not implemented");
    },
  };
}
