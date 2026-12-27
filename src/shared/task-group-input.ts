import { z } from "zod";
import { TASK_GROUP_BATCH_MAX, TASK_GROUP_CURSOR_MAX, TASK_GROUP_PAGE_SIZE, TASK_GROUP_REQUEST_MAX } from "./limits.ts";
import { checkWorkerGroup } from "./worker-group.ts";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const name = z.string().refine(s => checkWorkerGroup(s, false) === null, "任务组名须为有效的单行事项名").transform(s => s.trim());
const ids = z.array(id).min(1).max(TASK_GROUP_BATCH_MAX).transform(list => [...new Set(list)].sort((a, b) => a - b));
export const requestId = z.string().min(1).max(TASK_GROUP_REQUEST_MAX).regex(/^[a-zA-Z0-9._-]+$/);
export function startConfirmationError(token: unknown, group: unknown, request: unknown): string | null {
  if (token === undefined) return null;
  if (group === undefined || !requestId.safeParse(request).success) return "--confirm-start 须带原 --group-id 和 --request-id";
  return typeof token === "string" && /^\d{1,16}\.[\w-]{43}$/.test(token) ? null : "--confirm-start 确认标识格式无效";
}

const target = { groupId: id.optional(), newGroup: name.optional() };
export const groupStartSchema = z.object({ ...target, include: ids.optional(), requestId })
  .refine(a => (a.groupId === undefined) !== (a.newGroup === undefined) && (!a.include || a.newGroup !== undefined),
    "任务组派工须选 --new-group 或 --group-id，--include 仅用于新组");

export const groupEditSchema = z.object({
  status: z.enum(["open", "closed"]).optional(),
  ...target, requestId: requestId.optional(), add: ids.optional(), remove: ids.optional(), name: name.optional(), fromGroupId: id.optional(),
}).strict().refine(a => {
  if (a.status) return !!a.groupId && !!a.requestId && !a.newGroup && !a.add && !a.remove && !a.name && !a.fromGroupId;
  if (a.newGroup !== undefined) return !!a.requestId && !!a.add && !a.name && !a.remove && !a.groupId && !a.fromGroupId;
  return !!a.groupId && !a.requestId && [a.add, a.remove, a.name].filter(Boolean).length === 1 &&
    (!a.fromGroupId || (!!a.add && a.fromGroupId !== a.groupId));
}, "指定组号并选 --add、--remove、--name 或 --status；跨组加入用 --from，新组用 --new-group 和 --add");

export const groupQuerySchema = z.object({
  groupId: id.optional(), name: name.optional(), history: z.literal(true).optional(),
  section: z.enum(["active", "history"]).optional(), workerId: id.optional(), messageId: id.optional(),
  cursor: z.string().min(1).max(TASK_GROUP_CURSOR_MAX).optional(), limit: id.max(TASK_GROUP_PAGE_SIZE).optional(),
}).strict().refine(a => {
  const modes = [a.history, a.workerId, a.section, a.messageId].filter(Boolean).length;
  return a.groupId ? !a.name && modes <= 1 : modes === 0;
}, "按名称查候选，或按组号查成员、历史、成员汇报或原文，每次只选一种");
