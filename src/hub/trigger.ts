import { TRIGGER_EXPIRES_MAX_MS, TRIGGER_MAX_PER_HOUR_CAP } from "../shared/limits.ts";
import { HUB_COMMAND } from "../shared/names.ts";
import { formatDurationShort, parseDurationMs } from "../shared/schedule.ts";
import { validateTriggerName } from "../shared/trigger.ts";
import { validateTriggerEvent } from "../shared/trigger-event.ts";
import { UsageError, allowOnly, expectOptionalPositional, expectPositionals, groupIdOf, idOf, requireStdin, type GroupArgs, type Options, type Parsed } from "./args.ts";
import { TRIGGER_EVENT_FLAGS } from "./registry.ts";

const hub = HUB_COMMAND;

function limitsOf(values: Options): Record<string, unknown> {
  if (values.now && values.batch) throw new UsageError("--now 和 --batch 只能选一个");
  const body: { immediate?: boolean; maxPerHour?: number; expiresMs?: number } = {};
  if (values.now || values.batch) body.immediate = !!values.now;
  if (values["max-per-hour"] !== undefined) {
    if (!/^[1-9][0-9]{0,5}$/u.test(values["max-per-hour"])) throw new UsageError("--max-per-hour 要写正整数");
    body.maxPerHour = Number(values["max-per-hour"]);
    if (values.event !== undefined && body.maxPerHour > TRIGGER_MAX_PER_HOUR_CAP) {
      throw new UsageError(`--max-per-hour 要是 1 到 ${TRIGGER_MAX_PER_HOUR_CAP} 的整数`);
    }
  }
  if (values.expires !== undefined) {
    const ms = parseDurationMs(values.expires);
    if (ms === null) throw new UsageError("--expires 要写成 30m、2h 或 24h 这样的时长");
    if (values.event !== undefined && ms > TRIGGER_EXPIRES_MAX_MS) {
      throw new UsageError(`--expires 要在 ${formatDurationShort(TRIGGER_EXPIRES_MAX_MS)} 以内`);
    }
    body.expiresMs = ms;
  }
  return body;
}

function eventOf(values: Options, what: string) {
  const { event, role, status, nth, serial, wake, check, "group-id": groupId } = values;
  const checked = validateTriggerEvent({
    kind: event,
    ...(role !== undefined ? { role } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(groupId !== undefined ? { groupId: groupIdOf(groupId, what) } : {}),
    ...(nth !== undefined ? { nth: idOf(nth, what, "--nth ") } : {}),
    ...(serial !== undefined ? { serial: idOf(serial, what, "--serial ") } : {}),
    ...(wake ? { wake } : {}),
    ...(check !== undefined ? { check } : {}),
  });
  if (!checked.ok) throw new UsageError(checked.error);
  return checked.value;
}

function sourceOf(values: Options, what: string) {
  if (values.event !== undefined) {
    if (values.on !== undefined) throw new UsageError("--event 和 --on 只能写一个");
    if (values.once || values.worker !== undefined || values.graph !== undefined) throw new UsageError("--event 不能搭配 --once、--worker 或 --graph");
    if (values.name !== undefined) {
      const name = validateTriggerName(values.name);
      if (!name.ok) throw new UsageError(name.error);
    }
    return { event: eventOf(values, what) };
  }
  const flag = TRIGGER_EVENT_FLAGS.find(key => values[key] !== undefined);
  if (flag) throw new UsageError(`--${flag} 要搭配 --event`);
  return values.on === undefined ? {} : { on: values.on };
}

function parseTest(rest: string[], values: Options): Parsed {
  const what = "trigger test";
  expectOptionalPositional(rest, what);
  if (rest.length) {
    allowOnly(values, ["group-id"], what);
    const body = {
      triggerId: idOf(rest[0], what, "触发器"),
      ...(values["group-id"] !== undefined ? { groupId: groupIdOf(values["group-id"], what) } : {}),
    };
    return { command: "trigger.test", body, textSource: null };
  }
  allowOnly(values, [...TRIGGER_EVENT_FLAGS], what);
  if (values.event === undefined) throw new UsageError(`${hub} ${what} 要触发器编号或 --event <事件>`);
  return { command: "trigger.test", body: { event: eventOf(values, what) }, textSource: null };
}

function parseAdd(rest: string[], values: Options): Parsed {
  const what = "trigger add";
  allowOnly(values, ["name", "on", "now", "batch", "once", "max-per-hour", "expires", "graph", "worker", "stdin", ...TRIGGER_EVENT_FLAGS], what);
  expectPositionals(rest, 0, what);
  if (values.name === undefined) throw new UsageError(`${hub} ${what} 要 --name <名>`);
  if (values.on === undefined && values.event === undefined) throw new UsageError(`${hub} ${what} 要 --event <事件> 或 --on <命令>，定时例如 --on "${hub} clock --daily 09:00"`);
  if (values.graph !== undefined && values.worker !== undefined) throw new UsageError("--graph 和 --worker 只能写一个");
  return {
    command: "trigger.add",
    body: {
      name: values.name, ...sourceOf(values, what),
      ...(values.once === true ? { once: true } : {}),
      ...limitsOf(values),
      ...(values.graph !== undefined ? { graphId: idOf(values.graph, `${what} --graph`, "图") } : {}),
      ...(values.worker !== undefined ? { workerId: idOf(values.worker, `${what} --worker`, " Worker ") } : {}),
    },
    textSource: requireStdin(values, what),
    textField: "body",
  };
}

function parseEdit(rest: string[], values: Options): Parsed {
  const what = "trigger edit";
  allowOnly(values, ["name", "on", "now", "batch", "max-per-hour", "expires", "stdin", ...TRIGGER_EVENT_FLAGS], what);
  expectPositionals(rest, 1, what);
  const changes = {
    ...(values.name !== undefined ? { name: values.name } : {}),
    ...sourceOf(values, what),
    ...limitsOf(values),
  };
  if (Object.keys(changes).length === 0 && values.stdin !== true) {
    throw new UsageError(`${hub} ${what} 至少要给一项要改的：--now、--batch、--name、--event、--on、--max-per-hour、--expires 或 --stdin`);
  }
  const body = { triggerId: idOf(rest[0], what, "触发器"), ...changes };
  return values.stdin === true
    ? { command: "trigger.edit", body, textSource: { kind: "stdin" }, textField: "body" }
    : { command: "trigger.edit", body, textSource: null };
}

export function parseTriggerCommand({ group, action, rest, values }: GroupArgs): Parsed | undefined {
  if (group !== "trigger") return undefined;
  if (action === "add") return parseAdd(rest, values);
  if (action === "edit") return parseEdit(rest, values);
  if (action === "test") return parseTest(rest, values);
  if (action === "list") {
    allowOnly(values, [], "trigger list");
    expectPositionals(rest, 0, "trigger list");
    return { command: "trigger.list", body: {}, textSource: null };
  }
  if (action === "show" || action === "pause" || action === "resume" || action === "remove") {
    const what = `trigger ${action}`;
    allowOnly(values, [], what);
    expectPositionals(rest, 1, what);
    return { command: `trigger.${action}`, body: { triggerId: idOf(rest[0], what, "触发器") }, textSource: null };
  }
  return undefined;
}
