import type { SessionState } from "../../../shared/index.ts";
import type { WorkerOutcome } from "../../selectors.ts";
import type { ConversationView } from "../../state.ts";

/** Why a Worker stopped, as its program wrote it, when no message or turn on the page says so. An empty reason is one that nobody recorded. */
export function unshownFailureOf({ conversation, messages, turns }: ConversationView, outcome: WorkerOutcome | null, session: SessionState | null): string | null {
  if (outcome === null || outcome.line.event === "report" || conversation.purgedAt !== undefined) return null;
  const summary = outcome.line.summary?.trim() ?? "";
  // The line in place of the message box already says that there is no worktree.
  if (outcome.line.event === "worktree_failed") return summary === "" ? null : summary;
  if (session !== null && session.activity !== "idle") return null;
  const last = messages.findLast(({ sender }) => sender !== "system");
  if (last !== undefined && last.id > outcome.id) return null;
  if (last?.sender === "user" && last.status === "failed") return null;
  const turn = turns?.at(-1);
  if (turn && (turn.startedAt > outcome.at || (turn.outcome === "failed" && turn.firstOutputId !== null))) return null;
  return (turn?.outcome === "failed" ? turn.failureReason?.trim() : undefined) || summary;
}
