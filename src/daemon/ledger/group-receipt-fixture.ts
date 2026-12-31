import { join } from "node:path";
import { listActions } from "../actions/index.ts";
import { createLedger } from "./index.ts";
import { workerOpsFixture } from "./test-helpers.ts";

export const groupHint = "G1 has no Workers left and is still open. If the job is done, run hub group set 1 --status closed. Otherwise leave it open.";

export function groupReceiptFixture() {
  const f = workerOpsFixture({ workerPlatform: "darwin" });
  function finish(failure = false) {
    const w = f.ledger.hubCall(f.pm.sessionId, "worker.start", {
      title: "Export", task: "Check", newGroup: "A", requestId: "one", noWorktree: !failure,
    }, { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } }).data.worker;
    if (failure) f.ledger.onActionFailed(listActions(f.db).find(a => a.type === "worktree.create")!, "TEST_CAUSE");
    else {
      f.begin(w.id);
      f.emit(w.id, { type: "agent.text", uuid: "reply", text: "=== 汇报 ===\n状态: 做完了\n摘要: Done\n=== 汇报结束 ===", at: f.now() });
      f.end(w.id);
      f.ledger.endWorkerConversation(w.workerConversationId);
    }
    return f.db.get<{ id: number }>(
      "SELECT id FROM messages WHERE worker_id=? AND sender='system' AND status='queued' AND meta->>'event'=?",
      w.id, failure ? "worktree_failed" : "ended",
    )!.id;
  }

  function restart() {
    const dataHome = join(f.root, "state");
    return createLedger(f.db, { dataHome, now: f.now, pmHomeRoot: join(dataHome, "pm-home"), worktreesDir: join(dataHome, "worktrees"), userHome: f.root });
  }
  return { ...f, finish, restart };
}
