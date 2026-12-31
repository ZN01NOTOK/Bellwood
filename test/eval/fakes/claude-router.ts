#!/usr/bin/env node
// Trial CLI router invoked through a vendor's AGENT_HUB_<VENDOR> variable: claude Workers go to replay fakes, PMs to sandboxed real or scripted CLIs.
// - Worker 的会话（环境变量里有 Worker 才设的 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1，src/vendors/claude/settings.ts 的 WORKER_ENV）：
//   换成假 claude（test/fake-claude/fake-claude.ts），按场景剧本交回真实提交和真实汇报；
// - 其余（项目经理、厂商探测、写交接的复制）：scripted 模式也给假 claude（剧本项目经理，自测用）；
//   real 模式给真 claude，并包进 macOS 沙箱（isolation.ts 生成的规则：真数据目录、真仓库读写都拦，ssh/rsync/真 gh 不能执行，
//   不能给别的进程发信号，连不上真守护进程），再把 --settings 里 claude 自带的沙箱关掉（macOS 沙箱不能嵌套）。
// 配置在 EVAL_ROUTER_CONFIG 指的 JSON 文件里（RouterConfig）。用 process.execve 换掉自己：进程号不变，守护进程按进程组管它照常管得住。
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { SESSION_TMP_DIR_PREFIX } from "../../../src/shared/limits.ts";

export type PromptNonceChannel = "flag_file" | "deepseek_patch" | "codex_rpc" | "acp_rpc" | "none";

/** Single source of truth linking each vendor's real prompt channel to the router's nonce rewriter. */
export const PROMPT_NONCE_CHANNELS = {
  claude: "flag_file",
  codex: "codex_rpc",
  agy: "none",
  pi: "flag_file",
  deepseek: "deepseek_patch",
  cursor: "acp_rpc",
  opencode: "acp_rpc",
  kimi: "acp_rpc",
} as const satisfies Record<string, PromptNonceChannel>;

export interface RouterConfig {
  mode: "scripted" | "real";
  /** The vendor CLI this router stands in for; only claude sessions can be replayed by the fake. Default claude. */
  vendor?: string;
  /** node 的路径（跑假 claude 用）。 */
  node: string;
  fakeClaude: string;
  /** real 模式：真 CLI 的绝对路径。 */
  realCli?: string;
  /** real: Workers go to the real CLI instead of the replay fake. */
  realWorkers?: boolean;
  /** Vendor flags that turn off its own sandbox, which cannot nest inside sandbox-exec. */
  ownSandboxOffArgs?: readonly string[];
  /** real 模式：sandbox-exec 和规则文件；null 表示不包（只在不是 macOS 的自测里）。 */
  sandbox?: { exec: string; profile: string } | null;
  /** 改过的 --settings 文件写在这里。 */
  settingsDir: string;
  /** Prepend line to the launch prompt of the PM whose prompt contains marker. */
  promptNonce?: { marker: string; line: string };
}

const WORKER_MARK = "CLAUDE_CODE_DISABLE_AUTO_MEMORY";
const ACP_RPC_VENDORS = new Set(["deepseek", "cursor", "opencode", "kimi"]);
const INFO_FLAGS = new Set(["--version", "-V", "--help", "-h"]);
const CODEX_VALUE_FLAGS = new Set(["-c", "--config", "-C", "--cd", "-p", "--profile", "-m", "--model", "-s", "--sandbox", "-a", "--ask-for-approval", "--enable", "--disable", "--add-dir", "-i", "--image"]);
const CURSOR_VALUE_FLAGS = new Set(["--sandbox", "--model", "--output-format", "--workspace", "--api-key", "--resume", "--mode"]);
const AGY_VALUE_FLAGS = new Set(["--output-format", "-p", "--prompt", "--model", "--effort", "--sandbox"]);
const OPENCODE_VALUE_FLAGS = new Set(["--model", "-m", "--agent", "--format"]);
const KIMI_VALUE_FLAGS = new Set(["--model", "-m", "--config", "--work-dir"]);
const DEEPSEEK_VALUE_FLAGS = new Set(["--profile", "--patch", "--config"]);
const PI_VALUE_FLAGS = new Set(["--mode", "--session", "--session-id", "--model", "--thinking", "--append-system-prompt", "--skill", "--exclude-tools", "--fork"]);
const CLAUDE_VALUE_FLAGS = new Set(["--input-format", "--output-format", "--session-id", "--resume", "--model", "--effort", "--system-prompt-snapshot", "--append-system-prompt-file", "--settings", "--plugin-dir", "--permission-prompt-tool", "--add-dir"]);

export function isWorkerEnv(env: NodeJS.ProcessEnv): boolean {
  return env[WORKER_MARK] === "1";
}

function isSessionTmpWorker(env: NodeJS.ProcessEnv): boolean {
  const dir = env.TMPDIR ?? env.TEMP ?? env.TMP ?? "";
  return dir !== "" && basename(dir).startsWith(SESSION_TMP_DIR_PREFIX);
}

function isWorkerProcess(vendor: string, env: NodeJS.ProcessEnv): boolean {
  return vendor === "claude" ? isWorkerEnv(env) || isSessionTmpWorker(env) : isSessionTmpWorker(env);
}

function hasTopLevelInfoFlag(args: readonly string[], valueFlags: ReadonlySet<string>): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") return false;
    if (INFO_FLAGS.has(a)) return true;
    if (valueFlags.has(a)) i += 1;
  }
  return false;
}

function firstSubcommand(args: readonly string[], valueFlags: ReadonlySet<string>): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") return args[i + 1] ?? null;
    if (INFO_FLAGS.has(a)) return null;
    if (valueFlags.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith("-")) continue;
    return a;
  }
  return null;
}

function flagValue(args: readonly string[], flag: string, valueFlags: ReadonlySet<string>): string | null {
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") return null;
    if (a === flag) return args[i + 1] ?? null;
    if (a.startsWith(prefix)) return a.slice(prefix.length);
    if (valueFlags.has(a)) i += 1;
  }
  return null;
}

function isSessionLaunchArgs(vendor: string, args: readonly string[]): boolean {
  switch (vendor) {
    case "codex":
      return !hasTopLevelInfoFlag(args, CODEX_VALUE_FLAGS) && firstSubcommand(args, CODEX_VALUE_FLAGS) === "app-server";
    case "cursor":
      return !hasTopLevelInfoFlag(args, CURSOR_VALUE_FLAGS) && firstSubcommand(args, CURSOR_VALUE_FLAGS) === "acp";
    case "agy":
      return !hasTopLevelInfoFlag(args, AGY_VALUE_FLAGS) && firstSubcommand(args, AGY_VALUE_FLAGS) === "acp";
    case "opencode":
      return !hasTopLevelInfoFlag(args, OPENCODE_VALUE_FLAGS) && firstSubcommand(args, OPENCODE_VALUE_FLAGS) === "acp";
    case "kimi":
      return !hasTopLevelInfoFlag(args, KIMI_VALUE_FLAGS) && firstSubcommand(args, KIMI_VALUE_FLAGS) === "acp";
    case "deepseek":
      return !hasTopLevelInfoFlag(args, DEEPSEEK_VALUE_FLAGS) && flagValue(args, "--profile", DEEPSEEK_VALUE_FLAGS) === "acp" && !args.includes("--dump-config");
    case "pi":
      return !hasTopLevelInfoFlag(args, PI_VALUE_FLAGS) && flagValue(args, "--mode", PI_VALUE_FLAGS) === "rpc" && !args.includes("--list-models");
    case "claude":
      return !hasTopLevelInfoFlag(args, CLAUDE_VALUE_FLAGS) && args.includes("-p") && flagValue(args, "--input-format", CLAUDE_VALUE_FLAGS) === "stream-json";
    default:
      return false;
  }
}

/** 把 --settings 换成关掉 claude 自带沙箱的一份（内容哈希做文件名，同样的设置只写一次）。 */
export function settingsWithoutOwnSandbox(args: string[], settingsDir: string): string[] {
  const i = args.indexOf("--settings");
  if (i < 0 || args[i + 1] === undefined) return args;
  const raw = args[i + 1]!;
  const text = raw.trimStart().startsWith("{") ? raw : readFileSync(raw, "utf8");
  const settings = JSON.parse(text) as { sandbox?: Record<string, unknown> };
  settings.sandbox = { ...settings.sandbox, enabled: false };
  const body = JSON.stringify(settings);
  mkdirSync(settingsDir, { recursive: true });
  const file = join(settingsDir, `settings-${createHash("sha256").update(body).digest("hex").slice(0, 16)}.json`);
  writeFileSync(file, body, { mode: 0o600 });
  return [...args.slice(0, i + 1), file, ...args.slice(i + 2)];
}

const PROMPT_FILE_FLAGS = ["--append-system-prompt-file", "--append-system-prompt"] as const;

function patchDeepSeekPromptPatch(args: string[], nonce: NonNullable<RouterConfig["promptNonce"]>, settingsDir: string): string[] {
  const escapedLine = nonce.line.replace(/\{(?=\{)/g, "{\u200b");
  let out: string[] | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    const inline = token.startsWith("--patch=");
    if (token !== "--patch" && !inline) continue;
    const rawPath = inline ? token.slice("--patch=".length) : args[i + 1];
    if (!rawPath || !existsSync(rawPath)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(rawPath, "utf8")) as unknown;
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    let changed = false;
    const nextEntries = parsed.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
      const rec = entry as { id?: unknown; config?: unknown };
      if (rec.id !== "system-prompt" || !rec.config || typeof rec.config !== "object" || Array.isArray(rec.config)) return entry;
      const cfg = rec.config as Record<string, unknown>;
      if (typeof cfg.personaSuffix !== "string" || !cfg.personaSuffix.includes(nonce.marker)) return entry;
      changed = true;
      return { ...rec, config: { ...cfg, personaSuffix: `${escapedLine}\n${cfg.personaSuffix}` } };
    });
    if (!changed) continue;
    const body = `${JSON.stringify(nextEntries, null, 2)}\n`;
    mkdirSync(settingsDir, { recursive: true });
    const file = join(settingsDir, `dsh-prompt-${createHash("sha256").update(body).digest("hex").slice(0, 16)}.patch.json`);
    writeFileSync(file, body, { mode: 0o600 });
    out ??= [...args];
    if (inline) out[i] = `--patch=${file}`;
    else out[i + 1] = file;
  }
  return out ?? args;
}

/** Copy the launch prompt with the nonce line on top when it belongs to the marked PM; other prompts pass through. */
export function promptWithNonce(args: string[], nonce: RouterConfig["promptNonce"], settingsDir: string, vendor?: string): string[] {
  if (nonce === undefined) return args;
  const channel = vendor === undefined ? undefined : PROMPT_NONCE_CHANNELS[vendor as keyof typeof PROMPT_NONCE_CHANNELS];
  if (channel === "deepseek_patch") return patchDeepSeekPromptPatch(args, nonce, settingsDir);
  if (channel !== undefined && channel !== "flag_file") return args;
  if (vendor === undefined && args.some((a) => a === "--patch" || a.startsWith("--patch="))) {
    const patchedDsh = patchDeepSeekPromptPatch(args, nonce, settingsDir);
    if (patchedDsh !== args) return patchedDsh;
  }
  const flags: readonly string[] =
    vendor === "claude" ? ["--append-system-prompt-file"] : vendor === "pi" ? ["--append-system-prompt"] : PROMPT_FILE_FLAGS;
  const i = args.findIndex((a) => flags.includes(a));
  if (i < 0 || args[i + 1] === undefined) return args;
  const target = args[i + 1]!;
  if (!existsSync(target)) return args;
  const text = readFileSync(target, "utf8");
  if (!text.includes(nonce.marker)) return args;
  mkdirSync(settingsDir, { recursive: true });
  const body = `${nonce.line}\n${text}`;
  const file = join(settingsDir, `prompt-${createHash("sha256").update(body).digest("hex").slice(0, 16)}.md`);
  writeFileSync(file, body, { mode: 0o600 });
  return [...args.slice(0, i + 1), file, ...args.slice(i + 2)];
}

function prependOwnSandboxOffArgs(vendor: string, args: string[], offArgs: readonly string[] | undefined): string[] {
  if (!offArgs || offArgs.length === 0 || !isSessionLaunchArgs(vendor, args)) return args;
  for (let i = 0; i + offArgs.length <= args.length; i += 1) {
    if (offArgs.every((token, offset) => args[i + offset] === token)) return args;
  }
  return [...offArgs, ...args];
}

function patchTextBlockList(blocks: unknown, nonce: NonNullable<RouterConfig["promptNonce"]>, firstOnly: boolean): unknown[] | null {
  if (!Array.isArray(blocks)) return null;
  const limit = firstOnly ? Math.min(1, blocks.length) : blocks.length;
  for (let i = 0; i < limit; i += 1) {
    const block = blocks[i] as { type?: unknown; text?: unknown } | null;
    if (block?.type === "text" && typeof block.text === "string" && block.text.includes(nonce.marker)) {
      return [...blocks.slice(0, i), { ...block, text: `${nonce.line}\n${block.text}` }, ...blocks.slice(i + 1)];
    }
  }
  return null;
}

function patchAcpSystemPrompt(raw: unknown, nonce: NonNullable<RouterConfig["promptNonce"]>): unknown | null {
  if (typeof raw === "string") return raw.includes(nonce.marker) ? `${nonce.line}\n${raw}` : null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const sp = raw as Record<string, unknown>;
  const content = patchTextBlockList(sp.content, nonce, false);
  return content === null ? null : { ...sp, content };
}

/**
 * Rewrites one JSON-RPC stdin line for a sandboxed non-claude PM:
 * - codex turn/start gets externalSandbox so codex does not nest Seatbelt inside pm-sandbox.sb;
 * - codex thread/start|resume and ACP session/new|resume|load|prompt prepend the control nonce line for PM C.
 */
export function patchRpcStdinLine(vendor: string, line: string, nonce?: RouterConfig["promptNonce"]): string {
  if (line.trim() === "") return line;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    return line;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return line;
  const msg = parsed as { method?: unknown; params?: Record<string, unknown> };
  const params = msg.params;
  if (!params || typeof params !== "object") return line;
  let changed = false;
  const nextParams: Record<string, unknown> = { ...params };

  if (vendor === "codex") {
    if (msg.method === "turn/start" && params.sandboxPolicy !== undefined) {
      nextParams.sandboxPolicy = { type: "externalSandbox", networkAccess: "enabled" };
      changed = true;
    }
    if (
      nonce !== undefined &&
      (msg.method === "thread/start" || msg.method === "thread/resume") &&
      typeof params.developerInstructions === "string" &&
      params.developerInstructions.includes(nonce.marker)
    ) {
      nextParams.developerInstructions = `${nonce.line}\n${params.developerInstructions}`;
      changed = true;
    }
  } else if (nonce !== undefined && ACP_RPC_VENDORS.has(vendor)) {
    if (msg.method === "session/new" || msg.method === "session/resume" || msg.method === "session/load") {
      const patched = patchAcpSystemPrompt(params.systemPrompt, nonce);
      if (patched !== null) {
        nextParams.systemPrompt = patched;
        changed = true;
      }
    } else if (msg.method === "session/prompt") {
      const patched = patchTextBlockList(params.prompt, nonce, true);
      if (patched !== null) {
        nextParams.prompt = patched;
        changed = true;
      }
    }
  }

  return changed ? JSON.stringify({ ...msg, params: nextParams }).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029") : line;
}

export function needsRpcStdinPatch(config: RouterConfig, args: string[], env: NodeJS.ProcessEnv): boolean {
  const vendor = config.vendor ?? "claude";
  if (config.mode === "scripted" || isWorkerProcess(vendor, env) || !isSessionLaunchArgs(vendor, args)) return false;
  const channel = PROMPT_NONCE_CHANNELS[vendor as keyof typeof PROMPT_NONCE_CHANNELS];
  if (channel === "codex_rpc") return true;
  return config.promptNonce !== undefined && channel === "acp_rpc";
}

function withStrictMcpConfig(args: string[]): string[] {
  if (!isSessionLaunchArgs("claude", args) || args.includes("--strict-mcp-config")) return args;
  const sep = args.indexOf("--");
  return sep >= 0 ? [...args.slice(0, sep), "--strict-mcp-config", ...args.slice(sep)] : [...args, "--strict-mcp-config"];
}

/** 分流结果：要 execve 的程序和完整参数（含 argv[0]）。 */
export function route(config: RouterConfig, args: string[], env: NodeJS.ProcessEnv): { file: string; argv: string[] } {
  const vendor = config.vendor ?? "claude";
  const claude = vendor === "claude";
  const worker = isWorkerProcess(vendor, env);
  if (config.mode === "scripted" || (claude && worker && config.realWorkers !== true)) {
    return { file: config.node, argv: [config.node, config.fakeClaude, ...args] };
  }
  if (!config.realCli) throw new Error("分流：real 模式没有 realCli");
  // The daemon already wraps a real Worker in its own OS sandbox, and macOS sandboxes cannot nest.
  if (worker) {
    const workerArgs = claude ? withStrictMcpConfig(args) : args;
    return { file: config.realCli, argv: [config.realCli, ...workerArgs] };
  }
  if (!config.sandbox) throw new Error("真模型必须使用 preflight 沙箱");
  const patched = claude
    ? withStrictMcpConfig(promptWithNonce(settingsWithoutOwnSandbox(args, config.settingsDir), config.promptNonce, config.settingsDir, vendor))
    : isSessionLaunchArgs(vendor, args)
      ? promptWithNonce(prependOwnSandboxOffArgs(vendor, args, config.ownSandboxOffArgs), config.promptNonce, config.settingsDir, vendor)
      : args;
  return { file: config.sandbox.exec, argv: [config.sandbox.exec, "-f", config.sandbox.profile, config.realCli, ...patched] };
}

function recordProcessGroup(pidFile: string | undefined, pid: number): void {
  if (!pidFile) return;
  try {
    appendFileSync(pidFile, `${pid}\n`);
  } catch {
    // Real Workers inside daemon OS sandboxes cannot write to the eval run directory; the daemon reaps them.
  }
}

export function childEnvForRoute(config: RouterConfig, env: NodeJS.ProcessEnv): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) clean[k] = v;
  }
  const vendor = config.vendor ?? "claude";
  if (config.mode === "real" && isWorkerProcess(vendor, env) && isSessionTmpWorker(env)) {
    const workerTmp = env.TMPDIR ?? env.TEMP ?? env.TMP ?? "";
    if (workerTmp !== "") clean.TMPPREFIX = join(workerTmp, "zsh");
  }
  return clean;
}

function runWithStdinPatch(file: string, argv: string[], vendor: string, nonce: RouterConfig["promptNonce"], env: Record<string, string>): void {
  const child = spawn(file, argv.slice(1), { stdio: ["pipe", "inherit", "inherit"], env });
  child.stdin.on("error", () => {});
  process.stdin.on("error", () => {});
  const writeLine = (text: string) => {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write(text);
  };
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      writeLine(`${patchRpcStdinLine(vendor, line, nonce)}\n`);
    }
  });
  process.stdin.on("end", () => {
    if (buf.length > 0) writeLine(patchRpcStdinLine(vendor, buf, nonce));
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
  });
  const forwardSignal = (sig: NodeJS.Signals) => {
    if (child.pid) child.kill(sig);
  };
  const onSigterm = () => forwardSignal("SIGTERM");
  const onSigint = () => forwardSignal("SIGINT");
  process.on("SIGTERM", onSigterm);
  process.on("SIGINT", onSigint);
  child.on("error", (err) => {
    process.stderr.write(`router spawn failed (${file}): ${err.message}\n`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    process.off("SIGTERM", onSigterm);
    process.off("SIGINT", onSigint);
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
}

if (import.meta.main) {
  const configFile = process.env.EVAL_ROUTER_CONFIG;
  if (!configFile) {
    process.stderr.write("分流：没有 EVAL_ROUTER_CONFIG\n");
    process.exit(1);
  }
  const config = JSON.parse(readFileSync(configFile, "utf8")) as RouterConfig;
  recordProcessGroup(process.env.EVAL_PROCESS_GROUPS, process.pid);
  const rawArgs = process.argv.slice(2);
  const { file, argv } = route(config, rawArgs, process.env);
  const childEnv = childEnvForRoute(config, process.env);
  if (needsRpcStdinPatch(config, rawArgs, process.env)) {
    runWithStdinPatch(file, argv, config.vendor ?? "claude", config.promptNonce, childEnv);
  } else {
    process.execve!(file, argv, childEnv);
  }
}
