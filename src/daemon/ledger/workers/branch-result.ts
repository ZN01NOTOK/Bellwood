import { isAncestorCommit } from "../../git/git.ts";
import { reviewPrNumber, type newBranchPr } from "../../git/pr.ts";
import type { Db } from "../../store/index.ts";
import { ordinaryWorkerSql } from "../group-status.ts";
import type { WorkerDbRow } from "../rows.ts";

export async function observeBranchResult(
  db: Db, session: number, path: string, branch: string, head: string, signal: AbortSignal, probe?: typeof newBranchPr,
  stillCurrent?: () => Promise<boolean>,
) {
  const row = db.get<{
    id: number; started: number; reply: number | null; chat: number; brief: number; previous: string; base: string; owner: number;
  }>(
    `SELECT t.id,t.started_at started,t.reply_message_id reply,b.id brief,
      a.turn_id IS NOT NULL AND coalesce((SELECT min(m.sender='user') FROM turn_inputs i JOIN messages m ON m.id=i.message_id WHERE i.turn_id=t.id),0) chat,
      CASE WHEN a.turn_id IS NOT NULL AND t.cause='self' AND NOT EXISTS(SELECT 1 FROM turn_inputs WHERE turn_id=t.id)
        THEN a.turn_id ELSE t.id END owner,
      coalesce(b.meta->>'$.observedHead',w.base_commit) previous,w.base_commit base
    FROM turns t JOIN workers w ON w.worker_conversation_id=t.conversation_id
    JOIN messages b ON b.dedupe_key='pm:worker:'||w.id||':task'
    LEFT JOIN turn_background_waits a ON a.session_id=t.session_id
    WHERE t.session_id=? AND t.status='running' AND w.status='open' AND w.worktree_path=? AND w.branch=? AND ${ordinaryWorkerSql}`,
    session, path, branch);
  if (!row || signal.aborted) return;
  if (row.chat || row.reply) {
    if (row.previous !== head) db.run("UPDATE messages SET meta=json_set(coalesce(meta,'{}'),'$.observedHead',?) WHERE id=?", head, row.brief);
    return;
  }
  // Reserve this observation before awaiting I/O. A branch change invalidates it even if HEAD never moves.
  const reserved = db.run(`UPDATE messages SET meta=json_set(coalesce(meta,'{}'),'$.observedHead',?,
    '$.branchResult',json_set(CASE WHEN meta->>'$.branchResult.turn'=? AND meta->>'$.branchResult.branch'=?
      THEN meta->'$.branchResult' ELSE json_object('turn',?,'branch',?) END,'$.observing',?))
    WHERE id=? AND meta->>'$.branchResult.observing' IS NOT ?`,
  head, row.owner, branch, row.owner, branch, row.id, row.brief, row.id);
  if (!reserved.changes) return;
  const [commit, pr] = await Promise.all([
    head !== row.previous && head !== row.base && isAncestorCommit(path, row.previous, head, { signal }).catch(() => false),
    probe?.(path, branch, row.started, signal).catch(() => null),
  ]);
  if (signal.aborted) return;
  const current = await stillCurrent?.();
  if (signal.aborted || current === false) return;
  const verified = pr && reviewPrNumber(pr) !== null ? pr : null;
  if (!commit && !verified) return;
  db.run(`UPDATE messages SET meta=json_patch(meta,json_object('branchResult',json(?)))
    WHERE id=? AND meta->>'$.branchResult.observing'=? AND EXISTS(
      SELECT 1 FROM turns t JOIN workers w ON w.worker_conversation_id=t.conversation_id
      WHERE t.id=? AND t.status='running' AND w.status='open' AND w.branch=? AND w.worktree_path=?)`,
  JSON.stringify({ ...(commit && { commitTurn: row.id }), ...(verified && { pr: verified, prTurn: row.id }) }),
  row.brief, row.id, row.id, branch, path);
}

export function continueBranchResult(db: Db, worker: WorkerDbRow, from: number, to: number) {
  db.run(`UPDATE messages SET meta=json_set(meta,'$.branchResult.turn',?)
    WHERE dedupe_key=? AND meta->>'$.branchResult.turn'=? AND meta->>'$.branchResult.branch'=?`,
  to, `pm:worker:${worker.id}:task`, from, worker.branch);
}

export function branchEvidence(db: Db, worker: WorkerDbRow, turn?: number) {
  if (!turn || !worker.branch) return;
  return db.get<{ committed: number; pr: string | null }>(
    `SELECT EXISTS(SELECT 1 FROM turns WHERE id=b.meta->>'$.branchResult.commitTurn' AND session_id=t.session_id AND outcome='ok') committed,
       CASE WHEN EXISTS(SELECT 1 FROM turns WHERE id=b.meta->>'$.branchResult.prTurn' AND session_id=t.session_id AND outcome='ok')
         THEN b.meta->>'$.branchResult.pr' END pr
     FROM messages b JOIN turns t ON t.id=? AND t.conversation_id=? AND t.outcome='ok'
     WHERE b.dedupe_key=? AND b.meta->>'$.branchResult.turn'=t.id AND b.meta->>'$.branchResult.branch'=?`,
    turn, worker.worker_conversation_id, `pm:worker:${worker.id}:task`, worker.branch);
}
