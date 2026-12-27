import { GROUP_SHOW_FLAGS } from "./registry.ts";
import { randomUUID } from "node:crypto";
import { groupEditSchema, groupQuerySchema, groupStartSchema } from "../shared/task-group-input.ts";
import { allowOnly, idOf, UsageError, type GroupArgs, type Options, type Parsed } from "./args.ts";

export function groupStartFields(v: Options, protectionId?: string) {
  if ([v["group-id"], v["new-group"], v.include].every(x => x === undefined) && (protectionId || v["request-id"] === undefined)) return {};
  if (v.group !== undefined || v.node !== undefined || v.graph !== undefined) throw new UsageError("任务组不能和 --group、--node 或 --graph 同用");
  const result = groupStartSchema.safeParse({
    newGroup: v["new-group"], requestId: protectionId ?? v["request-id"] ?? randomUUID(),
    groupId: v["group-id"] === undefined ? undefined : idOf(v["group-id"], "worker start", "任务组"),
    include: v.include?.map(x => idOf(x, "worker start", "Worker")),
  });
  if (!result.success) throw new UsageError(`请核对 --new-group、--include、--group-id、--request-id：${result.error.issues[0]!.message}`);
  return result.data;
}

export function parseGroupCommand({ group, action, rest, values: v }: GroupArgs): Parsed | undefined {
  if (group !== "group" || (action !== "set" && action !== "show")) return;
  const what = "group " + action;
  if (rest.length > 1) throw new UsageError(`${what} 最多传一个任务组编号`);
  const id = (s: string | undefined) => s === undefined ? undefined : idOf(s, what, "参数");
  const groupId = id(rest[0]);
  if (action === "set") {
    allowOnly(v, ["new-group", "add", "remove", "from", "name", "status", "request-id"], what);
    const input = groupEditSchema.safeParse({
      groupId, status: v.status, newGroup: v["new-group"], fromGroupId: id(v.from), name: v.name, add: v.add?.map(id), remove: v.remove?.map(id),
      requestId: v["request-id"] ?? (v["new-group"] === undefined && !v.status ? undefined : randomUUID()),
    });
    if (!input.success) throw new UsageError(`group set 参数无效：${input.error.issues[0]!.message}`);
    return { command: "group.set", body: input.data, textSource: null };
  }
  allowOnly(v, [...GROUP_SHOW_FLAGS], what);
  const input = groupQuerySchema.safeParse({ groupId, name: v.name, history: v.history, workerId: id(v.worker),
    messageId: id(v.message), limit: id(v.limit), cursor: v.cursor });
  if (!input.success) throw new UsageError(`group show 参数无效：${input.error.issues[0]!.message}`);
  return { command: "group.show", body: input.data, textSource: null };
}
