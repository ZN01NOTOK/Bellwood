import { posix, resolve } from "node:path";
import { checkHubLimit, formatHubLimitViolations } from "../shared/hub-limits.ts";
import { parseHubFileArg, type HubFileArg } from "../shared/deliverables.ts";
import { HUB_COMMAND } from "../shared/names.ts";
import { parseWorkerMaxTime } from "../shared/schedule.ts";
import { ALL_EFFORTS, isAgentVendor, normalizeEffortInput } from "../shared/vendors.ts";
import { findRegistryEntry, formatPositionalCountError } from "./registry.ts";
import { UsageError, idOf, type HubEnv, type Options, type Parsed } from "./options.ts";

export { UsageError, allowOnly, idOf, type HubEnv, type Options, type Parsed, type GroupArgs } from "./options.ts";

const hub = HUB_COMMAND;

export function expandPath(raw: string, env: HubEnv, cwd: string): string {
  const resolveFn =
    /^[A-Za-z]:/.test(cwd) || cwd.startsWith("\\\\") || cwd.includes("\\") || /^[A-Za-z]:/.test(raw) || raw.startsWith("\\\\") || raw.includes("\\")
      ? resolve
      : posix.resolve;
  if (raw === "") throw new UsageError("路径不能是空的");
  if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) {
    const home = env.HOME || env.USERPROFILE;
    if (home === undefined || home === "") throw new UsageError("路径以 ~ 开头，但没有设 HOME");
    const resolveHome =
      /^[A-Za-z]:/.test(home) || home.startsWith("\\\\") || home.includes("\\") ? resolve : posix.resolve;
    return resolveHome(home, raw.slice(2));
  }
  return resolveFn(cwd, raw);
}

export function fileArgsOf(raw: string[] | undefined, env: HubEnv, cwd: string): HubFileArg[] | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  const violation = checkHubLimit("files", raw);
  if (violation !== null) throw new UsageError(formatHubLimitViolations([violation]));
  return raw.map((item) => {
    let arg: HubFileArg;
    try {
      arg = parseHubFileArg(item);
    } catch (error) {
      if (error instanceof RangeError) throw new UsageError(error.message);
      throw error;
    }
    return { label: arg.label, path: expandPath(arg.path, env, cwd) };
  });
}

export function expectPositionals(positionals: string[], count: number, what: string): void {
  if (positionals.length !== count) {
    const [group, action] = what.split(" ");
    const hint = findRegistryEntry(group, action)?.positionalHint;
    throw new UsageError(formatPositionalCountError(what, { min: count, max: count, ...(hint !== undefined ? { hint } : {}) }, positionals.length));
  }
}

export function expectOptionalPositional(positionals: string[], what: string): void {
  if (positionals.length > 1) {
    const [group, action] = what.split(" ");
    const hint = findRegistryEntry(group, action)?.positionalHint;
    throw new UsageError(formatPositionalCountError(what, { min: 0, max: 1, ...(hint !== undefined ? { hint } : {}) }, positionals.length));
  }
}

export const workerIdOf = (raw: string | undefined, what: string) => idOf(raw, what, " Worker ");
export const groupIdOf = (raw: string | undefined, what: string) =>
  raw === undefined ? undefined : idOf(raw.replace(/^G/u, ""), what, "任务组");

export function maxTimeMsOf(raw: string): number {
  const parsed = parseWorkerMaxTime(raw);
  if (!parsed.ok) throw new UsageError(parsed.error);
  return parsed.maxTimeMs;
}

export function effortOf(vendor: string | undefined, raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const candidate = normalizeEffortInput(isAgentVendor(vendor) ? vendor : undefined, raw);
  if (candidate === null || !ALL_EFFORTS.includes(candidate)) {
    throw new UsageError(`--effort 只能是 ${ALL_EFFORTS.join("、")}`);
  }
  return candidate;
}

export function requireStdin(values: Options, what: string): Parsed["textSource"] {
  if (values.stdin !== true) throw new UsageError(`${hub} ${what} 要 --stdin，正文从标准输入读`);
  return { kind: "stdin" };
}

export function textSourceOf(values: Options): Parsed["textSource"] {
  if (values.stdin === true && values.text !== undefined) throw new UsageError("--stdin 和 --text 只能用一个");
  if (values.stdin === true) return { kind: "stdin" };
  if (values.text !== undefined) return { kind: "inline", value: values.text };
  return null;
}

export function requireDevice(values: Options, what: string): string {
  const dev = values.device?.trim() ?? "";
  if (dev === "") throw new UsageError(`${hub} ${what} 要 --device <self|deviceId>`);
  return dev;
}

export function requireVerbatimOrStdin(values: Options, what: string): boolean {
  if (values.verbatim === true && values.stdin === true) {
    throw new UsageError("--verbatim 和 --stdin 只能用一个");
  }
  if (values.verbatim !== true && values.stdin !== true) {
    throw new UsageError(`${hub} ${what} 要 --verbatim 或 --stdin`);
  }
  return values.verbatim === true;
}
