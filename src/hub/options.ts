import { parseArgs, type ParseArgsConfig } from "node:util";
import type { HubCommand } from "../shared/hub.ts";
import { HUB_ERROR_SUGGESTIONS_MAX } from "../shared/limits.ts";
import { HUB_COMMAND } from "../shared/names.ts";

const hub = HUB_COMMAND;

export const GROUP_PAGE_OPTIONS = { history: { type: "boolean" }, cursor: { type: "string" } } as const;

export const startProtectionFlags = [
  "search", "review-branch", "expect-commit", "review-local", "review-remote", "review-pr", "takeover", "workspace-revision", "slot",
] as const;

export type HubEnv = Record<string, string | undefined>;

export class UsageError extends Error {}

export function describeParseError(err: unknown, allowedFlags?: readonly string[]): string {
  const code = (err as { code?: unknown }).code;
  const message = err instanceof Error ? err.message : "";
  const quoted = /'(-[^'\s<]+)/.exec(message)?.[1] ?? "";
  if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    const suggestions = allowedFlags !== undefined && quoted !== "" ? suggestFlags(quoted, allowedFlags) : [];
    const hint = suggestions.length > 0 ? `（你是不是想写 ${suggestions.join("、")}？）` : "";
    return `不认识的参数 ${quoted}${hint}`;
  }
  if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
    return message.includes("does not take an argument") ? `${quoted} 不带值` : `${quoted} 后面要跟一个值`;
  }
  if (code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL") return "多了不认识的参数";
  return "参数的写法不对";
}

export type Options = {
  name?: string;
  role?: string;
  group?: string;
  "new-group"?: string;
  "group-id"?: string;
  "request-id"?: string;
  "confirm-start"?: string;
  "review-branch"?: string;
  "expect-commit"?: string;
  "review-local"?: boolean;
  "review-remote"?: string;
  "review-pr"?: string;
  takeover?: string;
  "workspace-revision"?: string;
  slot?: string;
  queue?: string;
  "keep-worktree"?: boolean;
  workspace?: boolean;
  include?: string[];
  add?: string[];
  remove?: string[];
  from?: string;
  history?: boolean;
  cursor?: string;
  folder?: string;
  description?: string;
  text?: string;
  stdin?: boolean;
  reason?: string;
  title?: string;
  vendor?: string;
  refresh?: boolean;
  model?: string;
  effort?: string;
  "clear-effort"?: boolean;
  "max-time"?: string;
  resume?: string;
  readonly?: boolean;
  design?: boolean;
  search?: boolean;
  caps?: string;
  allow?: string[];
  "no-outer-sandbox"?: boolean;
  "no-worktree"?: boolean;
  node?: string;
  graph?: string;
  "unmerged-ok"?: boolean;
  question?: string;
  context?: string;
  replace?: string;
  message?: string;
  summary?: string;
  pr?: string;
  worker?: string;
  file?: string[];
  link?: string[];
  all?: boolean;
  after?: string;
  status?: string;
  recommended?: string;
  commit?: string;
  branch?: string;
  choice?: string;
  note?: string;
  clear?: boolean;
  on?: string;
  event?: string;
  nth?: string;
  serial?: string;
  wake?: boolean;
  check?: string;
  once?: boolean;
  now?: boolean;
  batch?: boolean;
  "max-per-hour"?: string;
  expires?: string;
  last?: string;
  stats?: boolean;
  limit?: string;
  scope?: string;
  at?: string;
  around?: string;
  task?: boolean;
  report?: boolean;
  option?: string[];
  device?: string;
  pm?: string;
  project?: string;
  verbatim?: boolean;
  "pm-name"?: string;
  build?: boolean;
  cancel?: boolean;
  kind?: string;
  wait?: string;
  lines?: string;
  key?: string;
  help?: boolean;
};

export interface Parsed {
  command: HubCommand | "router.dispatch" | "self.reload";
  body: Record<string, unknown>;
  textSource: { kind: "stdin" } | { kind: "inline"; value: string } | null;
  textField?: "text" | "task" | "command" | "context" | "summary" | "note" | "specJson" | "summaryMd" | "question" | "body";
  textOptional?: boolean;
  textPrefix?: string;
}

export const HUB_ARG_OPTIONS = {
  name: { type: "string" },
  role: { type: "string" },
  group: { type: "string" },
  "new-group": { type: "string" },
  "group-id": { type: "string" },
  "request-id": { type: "string" },
  "confirm-start": { type: "string" },
  "review-branch": { type: "string" },
  "expect-commit": { type: "string" },
  "review-local": { type: "boolean" },
  "review-remote": { type: "string" },
  "review-pr": { type: "string" },
  takeover: { type: "string" },
  "workspace-revision": { type: "string" },
  slot: { type: "string" },
  queue: { type: "string" },
  "keep-worktree": { type: "boolean" },
  workspace: { type: "boolean" },
  include: { type: "string", multiple: true },
  add: { type: "string", multiple: true },
  remove: { type: "string", multiple: true },
  from: { type: "string" },
  ...GROUP_PAGE_OPTIONS,
  folder: { type: "string" },
  description: { type: "string" },
  text: { type: "string" },
  stdin: { type: "boolean" },
  reason: { type: "string" },
  title: { type: "string" },
  vendor: { type: "string" },
  refresh: { type: "boolean" },
  model: { type: "string" },
  effort: { type: "string" },
  "clear-effort": { type: "boolean" },
  "max-time": { type: "string" },
  resume: { type: "string" },
  readonly: { type: "boolean" },
  design: { type: "boolean" },
  search: { type: "boolean" },
  caps: { type: "string" },
  allow: { type: "string", multiple: true },
  "no-outer-sandbox": { type: "boolean" },
  "no-worktree": { type: "boolean" },
  node: { type: "string" },
  graph: { type: "string" },
  "unmerged-ok": { type: "boolean" },
  question: { type: "string" },
  context: { type: "string" },
  replace: { type: "string" },
  message: { type: "string" },
  summary: { type: "string" },
  pr: { type: "string" },
  worker: { type: "string" },
  file: { type: "string", multiple: true },
  link: { type: "string", multiple: true },
  all: { type: "boolean" },
  after: { type: "string" },
  status: { type: "string" },
  recommended: { type: "string" },
  commit: { type: "string" },
  branch: { type: "string" },
  choice: { type: "string" },
  note: { type: "string" },
  clear: { type: "boolean" },
  on: { type: "string" },
  event: { type: "string" },
  nth: { type: "string" },
  serial: { type: "string" },
  wake: { type: "boolean" },
  check: { type: "string" },
  once: { type: "boolean" },
  now: { type: "boolean" },
  batch: { type: "boolean" },
  "max-per-hour": { type: "string" },
  expires: { type: "string" },
  last: { type: "string" },
  stats: { type: "boolean" },
  limit: { type: "string" },
  scope: { type: "string" },
  at: { type: "string" },
  around: { type: "string" },
  task: { type: "boolean" },
  report: { type: "boolean" },
  option: { type: "string", multiple: true },
  device: { type: "string" },
  pm: { type: "string" },
  project: { type: "string" },
  verbatim: { type: "boolean" },
  "pm-name": { type: "string" },
  build: { type: "boolean" },
  cancel: { type: "boolean" },
  kind: { type: "string" },
  wait: { type: "string" },
  lines: { type: "string" },
  key: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const satisfies NonNullable<ParseArgsConfig["options"]>;

export interface GroupArgs {
  group: string;
  action: string | undefined;
  rest: string[];
  positionals: string[];
  values: Options;
  env: HubEnv;
  cwd: string;
}

export function allowOnly(values: Options, allowed: (keyof Options)[], what: string): void {
  for (const key of Object.keys(values) as (keyof Options)[]) {
    if (values[key] !== undefined && !allowed.includes(key)) {
      const suggestions = suggestFlags(`--${key}`, allowed);
      const hint = suggestions.length > 0 ? `（你是不是想写 ${suggestions.join("、")}？）` : "";
      throw new UsageError(`${hub} ${what} 不认 --${key}${hint}`);
    }
  }
}

export function idOf(raw: string | undefined, what: string, label: string): number {
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new UsageError(`${hub} ${what} 要一个${label}编号（正整数）`);
  }
  return Number(raw);
}

export function findGitBashMangledArg(argv: readonly string[], env: HubEnv): string | null {
  const msystem = env.MSYSTEM?.trim();
  if (!msystem) return null;
  const prefixes: string[] = [];
  const rawExePath = env.EXEPATH?.trim();
  if (rawExePath) {
    const normalizedExe = rawExePath.replace(/\\/g, "/").replace(/\/+$/, "");
    const gitRoot = normalizedExe.replace(/\/(?:mingw64|mingw32|ucrt64|clang64|usr)(?:\/bin)?$/i, "");
    if (gitRoot) prefixes.push(`${gitRoot.toLowerCase()}/`);
    prefixes.push(`${normalizedExe.toLowerCase()}/`);
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const prev = i > 0 ? argv[i - 1] : undefined;
    if (prev === "--folder") continue;
    const normalized = arg.replace(/\\/g, "/");
    const lower = normalized.toLowerCase();
    const matchedExeRoot = prefixes.some((p) => lower.startsWith(p));
    const matchedDefaultGitRoot = /^[a-z]:\/(?:program files(?: \(x86\))?\/git|git)\/.+/i.test(normalized);
    if (matchedExeRoot || matchedDefaultGitRoot) {
      return arg;
    }
  }
  return null;
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ai === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n]!;
}

export function rankCandidates(query: string, candidates: readonly string[]): string[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [];
  const maxDist = q.length <= 4 ? 2 : Math.max(2, Math.floor(q.length * 0.45));
  const scored: Array<{ candidate: string; score: number }> = [];
  for (const candidate of candidates) {
    const c = candidate.toLowerCase();
    const dist = editDistance(q, c);
    const prefix = c.startsWith(q) || q.startsWith(c);
    if (dist <= maxDist || (prefix && q.length >= 2)) {
      scored.push({ candidate, score: dist * 10 - (prefix ? 3 : 0) });
    }
  }
  scored.sort((x, y) => x.score - y.score || (x.candidate < y.candidate ? -1 : x.candidate > y.candidate ? 1 : 0));
  return scored.slice(0, HUB_ERROR_SUGGESTIONS_MAX).map((s) => s.candidate);
}

export function suggestFlags(rawFlag: string, allowedFlags: readonly string[]): string[] {
  const clean = rawFlag.replace(/^-+/u, "");
  if (clean === "") return [];
  return rankCandidates(clean, allowedFlags).map((flag) => `--${flag}`);
}

export function helpArgs(argv: readonly string[]): readonly string[] | null {
  const end = argv.indexOf("--");
  const scan = end === -1 ? argv : argv.slice(0, end);
  if (!scan.includes("--help") && !scan.includes("-h")) return null;
  return scan;
}

export function checkGitBashArgs(argv: string[], env: HubEnv): void {
  const mangled = findGitBashMangledArg(argv, env);
  if (mangled !== null) {
    throw new UsageError(
      `检测到 Git Bash (MSYSTEM) 自动把以 / 开头的参数改写成了安装目录路径（${mangled}）；请改用 --stdin 传正文，或在命令前加 MSYS_NO_PATHCONV=1（或写成 //）`,
    );
  }
}

export function readGroupArgs(argv: string[], env: HubEnv, cwd: string, allowedFlagsHintFor: (args: string[]) => readonly string[] | undefined): GroupArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      tokens: true,
      allowPositionals: true,
      strict: true,
      options: HUB_ARG_OPTIONS,
    });
  } catch (err) {
    throw new UsageError(describeParseError(err, allowedFlagsHintFor(argv)));
  }
  const values = parsed.values as Options;
  if (values["request-id"] !== undefined || parsed.positionals[0] === "group" || values.event !== undefined || values["group-id"] !== undefined || values["new-group"] !== undefined ||
      startProtectionFlags.some(key => values[key] !== undefined) || values.queue !== undefined || values.workspace || values["keep-worktree"]) {
    const seen = new Set<string>();
    for (const token of parsed.tokens) {
      if (token.kind !== "option" || ["add", "remove", "include", "allow"].includes(token.name)) continue;
      if (seen.has(token.name)) throw new UsageError(`--${token.name} 不能重复指定`);
      seen.add(token.name);
    }
  }
  const [group, action, ...rest] = parsed.positionals;
  if (group === undefined) throw new UsageError("缺子命令");

  return { group, action, rest, positionals: parsed.positionals, values, env, cwd };
}
