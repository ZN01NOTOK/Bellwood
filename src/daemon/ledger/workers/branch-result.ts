import { isAncestorCommit } from "../../git/git.ts";
import type { newBranchPr } from "../../git/pr.ts";
import type { Db } from "../../store/index.ts";
import { ordinaryWorkerSql } from "../group-status.ts";

export async function observeBranchResult(
  db: Db, session: number, path: string, branch: string, head: string, signal: AbortSignal, probe?: typeof newBranchPr,
) {
  const row = db.get<{ id: number; started: number; reply: number | null; chat: number; brief: number; previous: string; base: string }>(
    `SELECT t.id,t.started_at started,t.reply_message_id reply,b.id brief,
      EXISTS(SELECT 1 FROM turn_background_waits WHERE session_id=t.session_id) AND
      coalesce((SELECT min(m.sender='user') FROM turn_inputs i JOIN messages m ON m.id=i.message_id WHERE i.turn_id=t.id),0) chat,
      coalesce(b.meta->>'$.observedHead',w.base_commit) previous,w.base_commit base
    FROM turns t JOIN workers w ON w.worker_conversation_id=t.conversation_id
    JOIN messages b ON b.dedupe_key='pm:worker:'||w.id||':task'
    WHERE t.session_id=? AND t.status='running' AND w.status='open' AND w.worktree_path=? AND w.branch=? AND ${ordinaryWorkerSql}`,
    session, path, branch);
  if (!row || signal.aborted) return;
  if (row.chat) {
    // A direct turn advances the head but cannot replace evidence for the held assignment.
    if (row.previous !== head) db.run("UPDATE messages SET meta=json_set(coalesce(meta,'{}'),'$.observedHead',?) WHERE id=?", head, row.brief);
    return;
  }
  const commit = !row.reply && head !== row.previous && head !== row.base &&
    await isAncestorCommit(path, row.previous, head, { signal });
  if (signal.aborted) return;
  const pr = !row.reply && !commit && probe ? await probe(path, branch, row.started, signal) : null;
  if (signal.aborted) return;
  if (!commit && !pr && row.previous === head) return;
  db.run(`UPDATE messages SET meta=json_set(coalesce(meta,'{}'),'$.observedHead',?,
    '$.branchResult',json(?)) WHERE id=? AND EXISTS(SELECT 1 FROM turns WHERE id=? AND status='running')`,
  head, JSON.stringify({ turn: row.id, commit, pr }), row.brief, row.id);
}
