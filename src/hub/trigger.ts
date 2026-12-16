import { HUB_COMMAND } from "../shared/names.ts";
import { parseDurationMs } from "../shared/schedule.ts";
import { UsageError, allowOnly, expectPositionals, idOf, requireStdin, type GroupArgs, type Options, type Parsed } from "./args.ts";

const hub = HUB_COMMAND;

function limitsOf(values: Options): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (values["max-per-hour"] !== undefined) {
    if (!/^[1-9][0-9]{0,5}$/u.test(values["max-per-hour"])) throw new UsageError("--max-per-hour 要写正整数");
    body.maxPerHour = Number(values["max-per-hour"]);
  }
  if (values.expires !== undefined) {
    const ms = parseDurationMs(values.expires);
    if (ms === null) throw new UsageError("--expires 要写成 30m、2h 或 24h 这样的时长");
    body.expiresMs = ms;
  }
  return body;
}

function parseAdd(rest: string[], values: Options): Parsed {
  const what = "trigger add";
  allowOnly(values, ["name", "on", "once", "max-per-hour", "expires", "graph", "worker", "stdin"], what);
  expectPositionals(rest, 0, what);
  if (values.name === undefined) throw new UsageError(`${hub} ${what} 要 --name <名>`);
  if (values.on === undefined) throw new UsageError(`${hub} ${what} 要 --on <命令>，定时也写在这里，例如 --on "${hub} clock --daily 09:00"`);
  if (values.graph !== undefined && values.worker !== undefined) throw new UsageError("--graph 和 --worker 只能写一个");
  return {
    command: "trigger.add",
    body: {
      name: values.name, on: values.on,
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
  allowOnly(values, ["name", "on", "max-per-hour", "expires", "stdin"], what);
  expectPositionals(rest, 1, what);
  const changes = {
    ...(values.name !== undefined ? { name: values.name } : {}),
    ...(values.on !== undefined ? { on: values.on } : {}),
    ...limitsOf(values),
  };
  if (Object.keys(changes).length === 0 && values.stdin !== true) {
    throw new UsageError(`${hub} ${what} 至少要给一项要改的：--name、--on、--max-per-hour、--expires 或 --stdin`);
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
