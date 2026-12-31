import { LedgerRequestError } from "../shared/ledger.ts";
import { MAX_MODEL_CHARS, TASK_GROUP_BATCH_MAX, TASK_GROUP_REQUEST_MAX } from "../shared/limits.ts";
import { WORKER_CAPABILITY_MODES } from "../shared/pm-capabilities.ts";
import { AGENT_VENDORS } from "../shared/vendors.ts";
import { startConfirmationError } from "../shared/task-group-input.ts";
import { WORK_CAPABILITIES } from "../shared/task-groups.ts";
import { missingProtections, workerProtections } from "../shared/worker-protection.ts";
import { workerQueueConflict } from "../shared/worker-queue.ts";
import type { HubCommand } from "../shared/hub.ts";

export const nameField = { type: "string", minLength: 1 };
export const workerIdField = { type: "integer", minimum: 1 };
export const groupIds = { type: "array", minItems: 1, maxItems: TASK_GROUP_BATCH_MAX, items: workerIdField };
export const groupTarget = { groupId: workerIdField, newGroup: nameField, requestId: { type: "string", minLength: 1, maxLength: TASK_GROUP_REQUEST_MAX } };
export const taskField = { type: "string", minLength: 1 };
export const workerSchemas = {
  "worker.start": {
    type: "object",
    additionalProperties: false,
    anyOf: [{ required: ["title", "task"] }, { required: ["node"] }],
    properties: {
      title: { type: "string", minLength: 1 },
      task: taskField,
      group: nameField,
      ...groupTarget, include: groupIds,
      confirmStart: nameField,
      search: { const: true }, turnId: workerIdField,
      role: nameField,
      vendor: { type: "string", minLength: 1, maxLength: MAX_MODEL_CHARS },
      model: { type: "string", minLength: 1 },
      effort: { type: ["string", "null"], minLength: 1, maxLength: MAX_MODEL_CHARS },
      maxTimeMs: { type: "integer" },
      readonly: { type: "boolean" },
      design: { const: true },
      caps: { type: "string", enum: [...WORKER_CAPABILITY_MODES] },
      allow: { type: "array", items: { type: "string", minLength: 1 } },
      noOuterSandbox: { type: "boolean" },
      noWorktree: { type: "boolean" },
      node: { type: "string", minLength: 1 },
      graphId: workerIdField,
      review: {}, takeover: {}, slot: {}, queue: { type: "string", minLength: 1 },
    },
  },
  "worker.send": {
    type: "object",
    additionalProperties: false,
    required: ["workerId", "text"],
    properties: { workerId: workerIdField, text: taskField, requestId: groupTarget.requestId, turnId: workerIdField, maxTimeMs: { type: "integer" }, resume: workerIdField },
  },
  "worker.max-time": {
    type: "object",
    additionalProperties: false,
    required: ["workerId", "maxTimeMs"],
    properties: { workerId: workerIdField, maxTimeMs: { type: "integer" } },
  },
  "worker.end": {
    type: "object",
    additionalProperties: false,
    required: ["workerId"],
    properties: { workerId: workerIdField, keepWorktree: {}, turnId: workerIdField, requestId: groupTarget.requestId },
  },
  "worker.list": { type: "object", additionalProperties: false, properties: { vendor: { type: "string", enum: [...AGENT_VENDORS] }, role: nameField } },
  "worker.show": {
    type: "object",
    additionalProperties: false,
    required: ["workerId"],
    properties: { workerId: workerIdField, workspace: {}, task: { type: "boolean" }, report: { oneOf: [{ type: "integer" }, { const: "latest" }] } },
  },
  "worker.log": {
    type: "object",
    additionalProperties: false,
    required: ["workerId"],
    properties: { workerId: workerIdField, last: { type: "integer" }, stats: { type: "boolean" } },
  },
};

export function checkWorkerInput(command: HubCommand, args: unknown): void {
  if (!Object.hasOwn(workerSchemas, command)) return;
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new LedgerRequestError("invalid", "Worker 请求须为对象");
  const fields = workerSchemas[command as keyof typeof workerSchemas].properties;
  const extra = Object.keys(args).find(key => !Object.hasOwn(fields, key));
  if (extra !== undefined) throw new LedgerRequestError("invalid", `参数不对：多了 ${extra}`);
  if (command === "worker.start") {
    if (Object.hasOwn(args, "turnId") && (args as Record<string, unknown>).search !== true) throw new LedgerRequestError("invalid", "派工轮次仅用于 --search");
    const { confirmStart, groupId, requestId } = args as Record<string, unknown>;
    const error = startConfirmationError(confirmStart, groupId, requestId);
    if (error) throw new LedgerRequestError("invalid", error);
  }
  const required = workerProtections(command, args as Record<string, unknown>);
  if (typeof required === "string") throw new LedgerRequestError("invalid", required);
  const queueConflict = command === "worker.start" ? workerQueueConflict(args as Record<string, unknown>) : null;
  if (queueConflict !== null) throw new LedgerRequestError("invalid", queueConflict);
  const missing = missingProtections(required, WORK_CAPABILITIES);
  if (missing.length) throw new LedgerRequestError("invalid", `本机不支持所需保护（${missing.join("、")}），请升级后重试`);
}
