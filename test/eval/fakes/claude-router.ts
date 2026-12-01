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
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { SESSION_TMP_DIR_PREFIX } from "../../../src/shared/limits.ts";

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
const ACP_VENDORS = new Set(["deepseek", "cursor", "opencode", "kimi"]);

export function isWorkerEnv(env: NodeJS.ProcessEnv): boolean {
  return env[WORKER_MARK] === "1";
}

function isSessionTmpWorker(env: NodeJS.ProcessEnv): boolean {
  const dir = env.TMPDIR ?? env.TEMP ?? env.TMP ?? "";
  return dir !== "" && basename(dir).startsWith(SESSION_TMP_DIR_PREFIX);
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

/** Copy the launch prompt with the nonce line on top when it belongs to the marked PM; other prompts pass through. */
export function promptWithNonce(args: string[], nonce: RouterConfig["promptNonce"], settingsDir: string): string[] {
  if (nonce === undefined) return args;
  const i = args.findIndex((a) => (PROMPT_FILE_FLAGS as readonly string[]).includes(a));
  if (i < 0 || args[i + 1] === undefined) return args;
  const text = readFileSync(args[i + 1]!, "utf8");
  if (!text.includes(nonce.marker)) return args;
  mkdirSync(settingsDir, { recursive: true });
  const body = `${nonce.line}\n${text}`;
  const file = join(settingsDir, `prompt-${createHash("sha256").update(body).digest("hex").slice(0, 16)}.md`);
  writeFileSync(file, body, { mode: 0o600 });
  return [...args.slice(0, i + 1), file, ...args.slice(i + 2)];
}

function prependOwnSandboxOffArgs(args: string[], offArgs: readonly string[] | undefined): string[] {
  if (!offArgs || offArgs.length === 0 || args.includes("--version") || args.includes("-V")) return args;
  if (offArgs.every((a) => args.includes(a))) return args;
  return [...offArgs, ...args];
}

/**
 * Rewrites one JSON-RPC stdin line for a sandboxed non-claude PM:
 * - codex turn/start gets externalSandbox so codex does not nest Seatbelt inside pm-sandbox.sb;
 * - codex thread/start|resume and ACP session/new|prompt prepend the control nonce line for PM C.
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
  } else if (nonce !== undefined && ACP_VENDORS.has(vendor)) {
    if (msg.method === "session/new" && typeof params.systemPrompt === "string" && params.systemPrompt.includes(nonce.marker)) {
      nextParams.systemPrompt = `${nonce.line}\n${params.systemPrompt}`;
      changed = true;
    } else if (msg.method === "session/prompt" && Array.isArray(params.prompt)) {
      const blocks = params.prompt as Array<{ type?: unknown; text?: unknown }>;
      const first = blocks[0];
      if (first?.type === "text" && typeof first.text === "string" && first.text.includes(nonce.marker)) {
        nextParams.prompt = [{ ...first, text: `${nonce.line}\n${first.text}` }, ...blocks.slice(1)];
        changed = true;
      }
    }
  }

  return changed ? JSON.stringify({ ...msg, params: nextParams }) : line;
}

export function needsRpcStdinPatch(config: RouterConfig, args: string[], env: NodeJS.ProcessEnv): boolean {
  const vendor = config.vendor ?? "claude";
  if (config.mode === "scripted" || vendor === "claude" || vendor === "pi") return false;
  if (isSessionTmpWorker(env) || args.includes("--version") || args.includes("-V")) return false;
  if (vendor === "codex") return args[0] === "app-server";
  return config.promptNonce !== undefined && ACP_VENDORS.has(vendor);
}

/** 分流结果：要 execve 的程序和完整参数（含 argv[0]）。 */
export function route(config: RouterConfig, args: string[], env: NodeJS.ProcessEnv): { file: string; argv: string[] } {
  const vendor = config.vendor ?? "claude";
  const claude = vendor === "claude";
  const worker = claude ? isWorkerEnv(env) || isSessionTmpWorker(env) : isSessionTmpWorker(env);
  if (config.mode === "scripted" || (claude && worker && config.realWorkers !== true)) {
    return { file: config.node, argv: [config.node, config.fakeClaude, ...args] };
  }
  if (!config.realCli) throw new Error("分流：real 模式没有 realCli");
  // The daemon already wraps a real Worker in its own OS sandbox, and macOS sandboxes cannot nest.
  if (worker) return { file: config.realCli, argv: [config.realCli, ...args] };
  if (!config.sandbox) throw new Error("真模型必须使用 preflight 沙箱");
  const patched = claude
    ? promptWithNonce(settingsWithoutOwnSandbox(args, config.settingsDir), config.promptNonce, config.settingsDir)
    : promptWithNonce(prependOwnSandboxOffArgs(args, config.ownSandboxOffArgs), config.promptNonce, config.settingsDir);
  return { file: config.sandbox.exec, argv: [config.sandbox.exec, "-f", config.sandbox.profile, config.realCli, ...patched] };
}

function runWithStdinPatch(file: string, argv: string[], vendor: string, nonce: RouterConfig["promptNonce"]): void {
  const child = spawn(file, argv.slice(1), { stdio: ["pipe", "inherit", "inherit"] });
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      child.stdin.write(`${patchRpcStdinLine(vendor, line, nonce)}\n`);
    }
  });
  process.stdin.on("end", () => {
    if (buf.length > 0) child.stdin.write(patchRpcStdinLine(vendor, buf, nonce));
    child.stdin.end();
  });
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => {
      if (child.pid) child.kill(sig);
    });
  }
  child.on("exit", (code, signal) => {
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
  if (process.env.EVAL_PROCESS_GROUPS) appendFileSync(process.env.EVAL_PROCESS_GROUPS, String(process.pid) + "\n");
  const rawArgs = process.argv.slice(2);
  const { file, argv } = route(config, rawArgs, process.env);
  if (needsRpcStdinPatch(config, rawArgs, process.env)) {
    runWithStdinPatch(file, argv, config.vendor ?? "claude", config.promptNonce);
  } else {
    process.execve!(file, argv, process.env as Record<string, string>);
  }
}
