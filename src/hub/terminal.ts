import { HUB_COMMAND_ROLES, TERMINAL_HUB_KEYS } from "../shared/hub.ts";
import { checkHubLimitAmount, formatHubLimitViolations } from "../shared/hub-limits.ts";
import { TERMINAL_HUB_LINES_DEFAULT, TERMINAL_HUB_RUN_WAIT_MS, TERMINAL_HUB_WAIT_MAX_MS } from "../shared/limits.ts";
import { HUB_COMMAND } from "../shared/names.ts";
import { parseDurationMs } from "../shared/schedule.ts";
import { UsageError, allowOnly, expandPath, expectPositionals, textSourceOf, type GroupArgs, type Parsed } from "./args.ts";
import type { HubCliEntry } from "./registry.ts";

const hub = HUB_COMMAND;
const MAX_WAIT_S = TERMINAL_HUB_WAIT_MAX_MS / 1_000;
const RUN_WAIT_S = TERMINAL_HUB_RUN_WAIT_MS / 1_000;

function parseWaitMs(raw: string): number {
  if (raw === "0" || raw === "0s" || raw === "0ms") return 0;
  const msMatch = /^([1-9][0-9]*)ms$/.exec(raw);
  const ms = msMatch ? Number(msMatch[1]) : parseDurationMs(raw);
  if (ms === null) throw new UsageError(`--wait 要写成 0s、500ms、2s 或 ${MAX_WAIT_S}s 这样的时长`);
  if (ms > TERMINAL_HUB_WAIT_MAX_MS) throw new UsageError(`--wait 最长 ${MAX_WAIT_S}s`);
  return ms;
}

function parseLines(raw: string): number {
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new UsageError(`${hub} terminal read --lines 要正整数`);
  }
  const n = Number(raw);
  const violation = checkHubLimitAmount("terminal.lines", n);
  if (violation !== null) throw new UsageError(formatHubLimitViolations([violation]));
  return n;
}

export function parseTerminalCommand({ group, action, rest, values, env, cwd }: GroupArgs): Parsed | undefined {
  if (group !== "terminal") return undefined;
  if (action === "run") {
    allowOnly(values, ["folder", "wait", "text", "stdin"], "terminal run");
    expectPositionals(rest, 0, "terminal run");
    const textSource = textSourceOf(values);
    if (textSource === null) throw new UsageError(`${hub} terminal run 要命令内容（--stdin 或 --text）`);
    const body: Record<string, unknown> = {};
    if (values.folder !== undefined) body.folder = expandPath(values.folder, env, cwd);
    if (values.wait !== undefined) body.waitMs = parseWaitMs(values.wait);
    return { command: "terminal.run", body, textSource, textField: "command" };
  }
  if (action === "read") {
    allowOnly(values, ["lines", "wait"], "terminal read");
    expectPositionals(rest, 0, "terminal read");
    const body: Record<string, unknown> = {};
    if (values.lines !== undefined) body.lines = parseLines(values.lines);
    if (values.wait !== undefined) body.waitMs = parseWaitMs(values.wait);
    return { command: "terminal.read", body, textSource: null };
  }
  if (action === "send") {
    allowOnly(values, ["key", "wait", "text", "stdin"], "terminal send");
    expectPositionals(rest, 0, "terminal send");
    const textSource = textSourceOf(values);
    if (values.key !== undefined && textSource !== null) {
      throw new UsageError("--key 不能和 --stdin 或 --text 同时用");
    }
    if (values.key === undefined && textSource === null) {
      throw new UsageError(`${hub} terminal send 要输入内容（--stdin、--text 或 --key <${TERMINAL_HUB_KEYS.join("|")}>）`);
    }
    if (values.key !== undefined && !(TERMINAL_HUB_KEYS as readonly string[]).includes(values.key)) {
      throw new UsageError(`--key 只能是 ${TERMINAL_HUB_KEYS.join("、")}`);
    }
    const body: Record<string, unknown> = {};
    if (values.key !== undefined) body.key = values.key;
    if (values.wait !== undefined) body.waitMs = parseWaitMs(values.wait);
    return values.key !== undefined
      ? { command: "terminal.send", body, textSource: null }
      : { command: "terminal.send", body, textSource, textField: "text" };
  }
  if (action === "end") {
    allowOnly(values, [], "terminal end");
    expectPositionals(rest, 0, "terminal end");
    return { command: "terminal.end", body: {}, textSource: null };
  }
  return undefined;
}

export const TERMINAL_CLI_ENTRIES: readonly HubCliEntry[] = [
  {
    id: "terminal.run",
    category: "terminal",
    group: "terminal",
    action: "run",
    cli: "terminal run",
    summary: "Keep a command open for browser login, confirmation or later turns",
    usage: `  ${hub} terminal run [--folder <folder>] [--wait <duration>] (--stdin | --text <command>)
  For browser login, pass the trusted sign-in command on stdin. Let the user take over and check progress with ${hub} terminal read.
  Launch or reuse an interactive shell. The user can watch and take over in the web app. It survives turn boundaries and interruptions. Wait defaults to ${RUN_WAIT_S}s, maximum ${MAX_WAIT_S}s.`,
    allowedFlags: ["folder", "wait", "stdin", "text"],
    minPositionals: 0,
    maxPositionals: 0,
    roles: HUB_COMMAND_ROLES["terminal.run"],
  },
  {
    id: "terminal.read",
    category: "terminal",
    group: "terminal",
    action: "read",
    cli: "terminal read",
    summary: "Read recent terminal output",
    usage: `  ${hub} terminal read [--lines <count>] [--wait <duration>]
  Defaults to ${TERMINAL_HUB_LINES_DEFAULT} lines. Wait up to ${MAX_WAIT_S}s for new output.`,
    allowedFlags: ["lines", "wait"],
    minPositionals: 0,
    maxPositionals: 0,
    roles: HUB_COMMAND_ROLES["terminal.read"],
  },
  {
    id: "terminal.send",
    category: "terminal",
    group: "terminal",
    action: "send",
    cli: "terminal send",
    summary: "Send text or a key",
    usage: `  ${hub} terminal send [--wait <duration>] (--stdin | --text <text> | --key <${TERMINAL_HUB_KEYS.join("|")}>)
  Use --key enter for a newline or --key ctrl-c to interrupt.`,
    allowedFlags: ["wait", "stdin", "text", "key"],
    minPositionals: 0,
    maxPositionals: 0,
    roles: HUB_COMMAND_ROLES["terminal.send"],
  },
  {
    id: "terminal.end",
    category: "terminal",
    group: "terminal",
    action: "end",
    cli: "terminal end",
    summary: "Close the terminal and stop its child processes",
    usage: `  ${hub} terminal end
  Safe to repeat.`,
    allowedFlags: [],
    minPositionals: 0,
    maxPositionals: 0,
    roles: HUB_COMMAND_ROLES["terminal.end"],
  },
];
