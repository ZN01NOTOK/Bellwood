import { manualResumeIn, tryAutomatic } from "./manual-resume.ts";
import { createAppApprovalBroker } from "../../app-approvals/broker.ts";
import { createAppApprovalStore, type AppApprovalsDeps } from "../app-approvals.ts";
import { enqueueSystemWakeupIn } from "../system-wakeups.ts";
import { workerRow, workerSession } from "./ctx.ts";
import type { WorkersCtx } from "./types.ts";

export function createWorkerAppApprovals(getWorkers: () => WorkersCtx, ctx: WorkersCtx["ctx"]) {
  let listener: AppApprovalsDeps["onRowChanged"];
  const store = createAppApprovalStore({
    ctx,
    recipients: id => broker.recipients(id),
    delivering: id => broker.delivering(id),
    onRowChanged: (...args) => listener?.(...args),
    onUndeliveredIn(p, grant, outcome) {
      const workers = getWorkers();
      const worker = workerRow(workers, grant.workerId);
      if (worker?.pm_id !== grant.pmId || worker.pm_conversation_id !== grant.conversationId) return;
      manualResumeIn(workers, p, worker, `app:${grant.id}`, outcome === "unknown" ? null : "用户已允许应用控制，但原申请未收到许可");
    },
    insertCardMessageIn(p, input) {
      const { sessions, messages } = getWorkers();
      const session = sessions.currentSession(input.conversationId);
      if (session === null) return null;
      return messages.insertAskMessage(p, session, input.text, undefined, { appApprovalRef: input.ref }).id;
    },
    settleCardMessageIn: (p, id, outcome) => getWorkers().messages.settleAskIn(p, id, outcome),
    notifyWorkerIn(p, workerId, text, approvalId) {
      const workers = getWorkers();
      const worker = workerRow(workers, workerId);
      if (worker === null || worker.status !== "open") return;
      tryAutomatic(workers, p, worker, `app:${approvalId}`, [], staged => enqueueSystemWakeupIn(ctx, staged, workerSession(workers, worker), {
        conversationId: worker.worker_conversation_id, source: "app_approval", ref: String(approvalId), text,
      }));
    },
  });
  const broker = createAppApprovalBroker({
    store,
    onSettled: ctx.workerExit?.recheck,
    valid: input => ctx.workerExit?.allowed(input.sessionId, "model", input.executionId) !== false,
    now: ctx.now,
    workerIdOf: ({ sessionId }) => ctx.db.get<{ workerId: number }>(
      "SELECT worker_id AS workerId FROM agent_sessions WHERE id = ? AND role = 'worker' AND worker_id IS NOT NULL", sessionId,
    )?.workerId ?? null,
    onRowChanged(next) {
      listener = next;
      return () => { listener = undefined; };
    },
  });
  return { store, broker };
}
