import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { LedgerRequestError } from "../../../shared/ledger.ts";
import { TRIGGER_LINE_MAX_BYTES, WORKER_START_CONFIRM_TTL_MS } from "../../../shared/limits.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import type { ResolvedWorkerRole } from "../../../shared/worker-roles.ts";
import { fail } from "../context.ts";
import { truncateField } from "../files.ts";
import type { ProjectDbRow } from "../rows.ts";
import type { WorkersCtx } from "./types.ts";

interface StartMatch {
  triggerId: number;
  revision: number;
  // Include the latest relevant report even when the displayed chain is unchanged.
  factsKey: string;
  text: string;
  evidence: string;
}

export type BeforeWorkerStart = (input: {
  pmId: number;
  projectId: number;
  groupId: number;
  roleId: number | null;
  requestId: string;
  now: number;
}) => readonly StartMatch[];

export class WorkerStartReminder extends LedgerRequestError {
  readonly audit: string;

  constructor(summary: string, detail: string) {
    super("conflict", summary + "\n" + detail);
    this.audit = summary;
  }
}

const secret = randomBytes(32);

function confirmed(token: string, now: number, sign: (at: number) => string) {
  const [issued, mac] = token.split(".");
  const at = Number(issued);
  if (!Number.isSafeInteger(at) || at > now || now - at >= WORKER_START_CONFIRM_TTL_MS) return false;
  const actual = Buffer.from(mac ?? "");
  const expected = Buffer.from(sign(at));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function checkBeforeStart(
  w: WorkersCtx, project: ProjectDbRow, role: ResolvedWorkerRole | null,
  request: { groupId: number; requestId: string; digest: string }, token?: string,
) {
  const match = w.options.beforeWorkerStart;
  if (!match && token === undefined) return;
  const now = w.now();
  const { groupId, requestId, digest } = request;
  const scope = { pmId: project.pm_id, projectId: project.id, groupId, roleId: role?.roleId ?? null, requestId };
  let hits: StartMatch[];
  try {
    hits = match ? w.db.transaction(() => [...match({ ...scope, now })].sort((a, b) => a.triggerId - b.triggerId)) : [];
  } catch {
    w.options.log?.(`before-worker-start failed for PM #${scope.pmId} G${groupId} request ${requestId}`);
    return;
  }
  if (!hits.length) {
    if (token === undefined) return;
    throw fail("conflict", `尚未派出 Worker。原提醒已失效，请重新核对。仍需派工时保留 --request-id ${requestId} 和原参数，去掉 --confirm-start 再试。`);
  }
  const facts = hits.map(h => [h.triggerId, h.revision, h.factsKey]);
  const sign = (at: number) => createHmac("sha256", secret)
    .update(JSON.stringify([at, scope, project.updated_at, role?.revision, digest, facts])).digest("base64url");
  if (token !== undefined && confirmed(token, now, sign)) return;
  const summary = `尚未派出 Worker（G${groupId}，请求号 ${requestId}）。${token === undefined ? "" : "原确认已失效，请重新核对。"}`;
  const lines = hits.map(h => `触发器 #${h.triggerId}：${truncateField(h.text, TRIGGER_LINE_MAX_BYTES)}\n依据：${truncateField(h.evidence, TRIGGER_LINE_MAX_BYTES)}`);
  lines.push(`确认继续时，重跑原 ${HUB_COMMAND} worker start 命令，保留原参数和标准输入，以下两项各写一次：\n--request-id ${requestId} --confirm-start ${now}.${sign(now)}`);
  throw new WorkerStartReminder(summary, lines.join("\n\n"));
}
