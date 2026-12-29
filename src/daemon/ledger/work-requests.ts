import { createHash } from "node:crypto";
import type { AgentSessionRow } from "../../shared/domain.ts";
import type { HubArgs } from "../../shared/hub.ts";
import type { Db } from "../store/index.ts";
import { fail } from "./context.ts";

type WorkCommand = "group.set" | "worker.start" | "worker.end" | "worker.send";
type Receipt = { digest: string; group_id: number | null; worker_id: number | null };

export function assertWorkCaller(db: Db, session: AgentSessionRow) {
  if (session.status === "ended" || session.status === "broken" || session.conversationId === null ||
      db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE conversation_id=? ORDER BY generation DESC LIMIT 1", session.conversationId)?.id !== session.id) {
    throw fail("forbidden", "请在当前项目经理会话中操作");
  }
}

// Preserve existing flat digests. A JSON replacer array would also filter out nested keys.
function canonicalFields(_key: string, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

export function requestDigest(command: WorkCommand | "trigger.add", input: object) {
  return createHash("sha256").update(command).update(JSON.stringify(input, canonicalFields)).digest("hex");
}

export function priorReceipt(db: Db, pmId: number, id: string) {
  return db.get<Receipt>("SELECT digest,group_id,worker_id FROM task_group_requests WHERE pm_id=? AND request_id=?", pmId, id);
}

export function loadRequest<C extends WorkCommand>(db: Db, pmId: number, command: C, input: HubArgs<C> & { requestId: string }) {
  const id = input.requestId;
  const digest = requestDigest(command, input);
  const prior = priorReceipt(db, pmId, id);
  if (prior && prior.digest !== digest) throw fail("conflict", "同一 --request-id 已用于不同请求");
  return {
    id, prior, digest,
    commit(groupId: number | null, workerId: number | null) {
      db.run("INSERT INTO task_group_requests(pm_id,request_id,digest,group_id,worker_id) VALUES(?,?,?,?,?)",
        pmId, id, digest, groupId, workerId);
    },
  };
}
