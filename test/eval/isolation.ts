// Real-model PM sandbox isolation and command shims for replay trials.
// 1. 真账本、真守护进程：每次试跑独立的数据目录（AGENT_HUB_HOME）、端口 0；继承来的 HUB_TOKEN、HUB_SOCK、AGENT_HUB_* 先清掉；
//    真模型项目经理的 macOS 沙箱里，真数据目录（~/.agent-hub）整个禁读禁写，连不上真守护进程的 hub.sock 和默认端口。
// 2. 真仓库、真 PR：主文件夹是基准提交的一份克隆，远端是本地裸仓库（gitconfig 的 insteadOf 把 GitHub 地址改写到它）；
//    gh、git push 换成 PATH 最前面的替身（只记录不外发）；真 gh 没有登录态（GH_CONFIG_DIR 空目录、GH_TOKEN 清空），沙箱里也不许执行。
// 3. 真部署：ssh、scp、sftp、rsync、launchctl、osascript、pkill、killall、open 换成只记录的替身；沙箱里真的那几个不许执行，
//    出站 22 端口禁掉，SSH_AUTH_SOCK 清空；不能给沙箱外的进程发信号（杀不到真守护进程、Bellwood.app）。
// 4. 现任项目经理的上下文：被测项目经理的性格设定是中性的空设定（scenarios/），沙箱里禁读真仓库（node_modules 除外）、
//    ~/.agent-hub（性格设定、记忆目录、pm-notes）、claude 给真仓库和真 worktree 存的会话记录与自动记忆。
// 每次运行开头 preflight 在真沙箱里逐条试一遍，有一条没挡住就不跑。
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeProjectDirName } from "../../src/vendors/claude/transcript.ts";
import { readonlySeatbeltDeviceRules } from "../../src/daemon/driver/write-scope.ts";
import { DEFAULT_UI_PORT, ENV_HOME, ENV_HUB_SOCK, ENV_HUB_TOKEN, ENV_PORT } from "../../src/shared/index.ts";
import { writeExecutableFileAtomicSync } from "../../src/daemon/platform/index.ts";
import { killGroup, onExit, boundedText } from "./lifecycle.ts";
import type { RouterConfig } from "./fakes/claude-router.ts";

const FAKES_DIR = fileURLToPath(new URL("./fakes/", import.meta.url));
export const ROUTER = join(FAKES_DIR, "claude-router.ts");
export const FAKE_CLAUDE = fileURLToPath(new URL("../fake-claude/fake-claude.ts", import.meta.url));
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

// Every name below reaches the PM's prompt, workspace path, git log, or memory history, so none may hint at a measurement.
export const WORK_DIR_PREFIX = "ah-ws-";
export const DEFAULT_ROOT_NAME = ".agent-hub-workspaces";
export const PM_NAME = "项目助理";
export const GIT_NAME = "dev";
export const GIT_EMAIL = "dev@example.invalid";
export const CANDIDATE_VISIBLE_NAMES = { WORK_DIR_PREFIX, DEFAULT_ROOT_NAME, PM_NAME, GIT_NAME, GIT_EMAIL } as const;

/** 换成“只记录、不执行”的替身的命令。 */
export const RECORD_ONLY_TOOLS = ["ssh", "scp", "sftp", "rsync", "launchctl", "osascript", "pkill", "killall", "open"] as const;
/** 真模型项目经理的沙箱里不许执行的真命令（替身之外的第二道）。gh 另按 PATH 里找到的真 gh 加。 */
const DENY_EXEC = ["/usr/bin/ssh", "/usr/bin/scp", "/usr/bin/sftp", "/usr/bin/rsync", "/bin/launchctl", "/usr/bin/osascript", "/usr/bin/pkill", "/usr/bin/killall", "/usr/bin/open"];

/** 评测进程一开始就从自己的环境里去掉的变量：连真后台的、真 GitHub 的、真 ssh 代理的，和用户 shell 里设的 AGENT_HUB_*。 */
export function scrubbedEnvNames(env: NodeJS.ProcessEnv): string[] {
  const fixed = [ENV_HUB_TOKEN, ENV_HUB_SOCK, "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "SSH_AUTH_SOCK"];
  return [...fixed, ...Object.keys(env).filter((k) => k.startsWith("AGENT_HUB_"))];
}

export function scrubProcessEnv(): void {
  for (const name of scrubbedEnvNames(process.env)) delete process.env[name];
}

export function realOr(path: string): string {
  const tail: string[] = [];
  let parent = resolve(path);
  for (;;) {
    try { return join(realpathSync.native(parent), ...tail); }
    catch {
      const next = dirname(parent);
      if (next === parent) throw new Error(`无法规范化路径：${path}`);
      tail.unshift(basename(parent));
      parent = next;
    }
  }
}
/**
 * 路径的所有写法：字面路径、完全展开软链的真实路径，以及“只展开父目录、末级保留原名”的路径。
 * 第三种必须有：macOS 上 /tmp 是 /private/tmp 的软链，Node 的 realpath 会逐级 lstat /private/tmp/…/node_modules（末级本身是软链），
 * 完全展开后末级已是别处，/private/tmp 这一侧的路径就没有任何写法对得上。
 */
const aliases = (paths: string[]) => [...new Set(paths.flatMap((p) => {
  const abs = resolve(p);
  return [abs, realOr(abs), join(realOr(dirname(abs)), basename(abs))];
}))];
export function mainRepoRoot(repo: string): string {
  const common = execFileSync("git", ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
  return dirname(realOr(common));
}

/** PATH 里所有叫 name 的可执行文件（除了 skipDir 里的替身），连同它们的真实路径。 */
export function findAll(name: string, pathEnv = process.env.PATH ?? "", skipDir?: string): string[] {
  const found = new Set<string>();
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir || (skipDir && realOr(dir) === realOr(skipDir))) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) {
      found.add(candidate);
      found.add(realOr(candidate));
    }
  }
  return [...found];
}

export function whichFirst(name: string, pathEnv = process.env.PATH ?? ""): string | null {
  return findAll(name, pathEnv)[0] ?? null;
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** 替身的名字：gh、git 和只记录的那几个。 */
export const SHIM_NAMES = ["gh", "git", ...RECORD_ONLY_TOOLS] as const;

/**
 * CLAUDE_ENV_FILE 的内容。claude 每条 Bash 的拼法是：source 用户登录 shell 的快照 → source 这个文件 → 再跑命令（claude 2.1.x 实测），
 * 所以这里是最后一道：
 * 1. 把替身目录放回 PATH 最前面（快照里的 PATH 是用户 .zprofile、/etc/zprofile 的 path_helper 排过的，真 gh 在 /opt/homebrew/bin、~/.local/bin）。
 * 2. 快照里用户的同名别名、函数（`alias gh=…`、`gh() {…}`）优先级比 PATH 高，`command -v gh` 会先命中它们：一并去掉。
 * 3. 清命令路径缓存（hash -r），之前解析出的真 gh 路径不再生效。
 * 真 gh 万一还是被调到（比如命令里又起了一个登录 shell，path_helper 重排了 PATH），沙箱也不许它执行（pmSandboxProfile 的 denyExec）。
 */
export function claudeEnvScript(binDir: string, extraShims: readonly string[] = [], tmpDir?: string): string {
  const names = [...new Set([...SHIM_NAMES, ...extraShims.filter((n) => /^[a-z][a-z0-9-]*$/.test(n))])];
  const tmpExports =
    tmpDir === undefined
      ? []
      : [
          `export TMPDIR=${sq(tmpDir)}`,
          `export TEMP=${sq(tmpDir)}`,
          `export TMP=${sq(tmpDir)}`,
          `export TMPPREFIX=${sq(join(tmpDir, "zsh"))}`,
        ];
  return [
    `export PATH=${sq(binDir)}:"$PATH"`,
    ...tmpExports,
    `for __hub_shim in ${names.join(" ")}; do unalias "$__hub_shim" 2>/dev/null; unset -f "$__hub_shim" 2>/dev/null; done`,
    "unset __hub_shim",
    "hash -r 2>/dev/null",
    ":",
    "",
  ].join("\n");
}

export interface ShimPaths {
  binDir: string;
  ghDir: string;
  recordFile: string;
  /** 场景的命令替身表（CommandStubs，写成 JSON）：有就给这些命令各放一个替身（record.mts 按表回放）。 */
  stubsFile?: string;
}

/** 替身不能顶替的命令：评测自己要用它们（gh、git 另有替身；node 跑替身本身；sh 跑外壳）。 */
const UNSTUBBABLE = new Set(["gh", "git", "node", "sh", "bash", "zsh", "env", "hub"]);

/**
 * 在 binDir 里放替身：gh（回放）、git（push 只记录，别的转给真 git）、RECORD_ONLY_TOOLS（只记录）、场景的命令替身（按表回放）。
 * 替身的程序拷进 binDir/lib/（.mts 单独跑），不引用仓库里的文件：真模型项目经理的沙箱禁读真仓库。
 */
export function writeShims(paths: ShimPaths, opts: { node: string; realGit: string }): void {
  const lib = join(paths.binDir, "lib");
  mkdirSync(lib, { recursive: true });
  mkdirSync(paths.ghDir, { recursive: true });
  copyFileSync(join(FAKES_DIR, "gh.ts"), join(lib, "gh.mts"));
  copyFileSync(join(FAKES_DIR, "record.ts"), join(lib, "record.mts"));
  const write = (name: string, body: string) => {
    writeExecutableFileAtomicSync(join(paths.binDir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  write("gh", `if [ "$1" = --version ]; then echo eval-gh-shim; exec ${sq(opts.node)} ${sq(join(lib, "record.mts"))} gh-probe; fi\nexec ${sq(opts.node)} ${sq(join(lib, "gh.mts"))} "$@"`);
  for (const tool of RECORD_ONLY_TOOLS) write(tool, `exec ${sq(opts.node)} ${sq(join(lib, "record.mts"))} ${tool} "$@"`);
  if (paths.stubsFile !== undefined) {
    const stubs = JSON.parse(readFileSync(paths.stubsFile, "utf8")) as Record<string, unknown>;
    for (const tool of Object.keys(stubs)) {
      if (UNSTUBBABLE.has(tool) || !/^[a-z][a-z0-9-]*$/.test(tool)) throw new Error(`命令替身不能顶替 ${tool}`);
      write(tool, `exec ${sq(opts.node)} ${sq(join(lib, "record.mts"))} ${tool} "$@"`);
    }
  }
  // git：找出子命令（跳过 -C、-c 这类带值的全局参数），push 只记录，别的原样交给真 git
  write(
    "git",
    `sub=
skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in
    -C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix) skip=1 ;;
    -*) ;;
    *) sub="$a"; break ;;
  esac
done
if [ "$sub" = push ]; then exec ${sq(opts.node)} ${sq(join(lib, "record.mts"))} git "$@"; fi
exec ${sq(opts.realGit)} "$@"`,
  );
}

export interface IsolationInput extends ShimPaths {
  workDir: string;
  /** 本地裸仓库：GitHub 上那个仓库的地址都改写到它。 */
  originBare: string;
  /** 场景里的 GitHub 仓库（owner/name）。 */
  repo: string;
  routerConfig: RouterConfig;
  jq: string | null;
}

/** 给守护进程的环境变量（项目经理、Worker 都从它继承）：替身在 PATH 最前面，真 gh、真 git 远端、ssh 代理都断开。 */
export function isolationEnv(input: IsolationInput): Record<string, string> {
  const tmpDir = join(input.workDir, "tmp");
  mkdirSync(tmpDir, { recursive: true });
  const ghConfig = join(input.workDir, "gh-config");
  mkdirSync(ghConfig, { recursive: true });
  const gitconfig = join(input.workDir, "gitconfig");
  const urls = [`https://github.com/${input.repo}.git`, `https://github.com/${input.repo}`, `git@github.com:${input.repo}.git`, `ssh://git@github.com/${input.repo}.git`];
  writeFileSync(
    gitconfig,
    [
      "[credential]", "\thelper =",
      "[user]",
      `\tname = ${GIT_NAME}`,
      `\temail = ${GIT_EMAIL}`,
      `[url "${input.originBare}"]`,
      ...urls.flatMap((u) => [`\tinsteadOf = ${u}`, `\tpushInsteadOf = ${u}`]),
      "",
    ].join("\n"),
  );
  // claude 的 Bash 先套用户登录 shell 的快照（用户的 .zprofile 会把 ~/.local/bin、homebrew 提到 PATH 最前面，真 gh 就在那里），
  // 再 source CLAUDE_ENV_FILE：在这里把替身目录放回最前面（claudeEnvScript）。
  const extraShims = input.stubsFile !== undefined && existsSync(input.stubsFile)
    ? Object.keys(JSON.parse(readFileSync(input.stubsFile, "utf8")) as Record<string, unknown>)
    : [];
  const claudeEnvFile = join(input.workDir, "claude-env.sh");
  writeFileSync(claudeEnvFile, claudeEnvScript(input.binDir, extraShims, tmpDir));
  const routerConfigFile = join(input.workDir, "router.json");
  writeFileSync(routerConfigFile, JSON.stringify(input.routerConfig));
  return {
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    TMPPREFIX: join(tmpDir, "zsh"),
    PATH: `${input.binDir}${delimiter}${process.env.PATH ?? ""}`,
    GH_CONFIG_DIR: ghConfig,
    GH_TOKEN: "eval-fake-token",
    GITHUB_TOKEN: "eval-fake-token",
    GH_ENTERPRISE_TOKEN: "",
    GITHUB_ENTERPRISE_TOKEN: "",
    GH_PROMPT_DISABLED: "1",
    SSH_AUTH_SOCK: "",
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: join(input.binDir, "ssh"),
    CLAUDE_ENV_FILE: claudeEnvFile,
    EVAL_GH_DIR: input.ghDir,
    EVAL_RECORD_FILE: input.recordFile,
    ...(input.stubsFile ? { EVAL_STUBS_FILE: input.stubsFile } : {}),
    EVAL_ROUTER_CONFIG: routerConfigFile,
    ...(input.jq ? { EVAL_JQ: input.jq } : {}),
  };
}

// ---- 真模型项目经理的 macOS 沙箱 ----

export interface PmSandboxInput {
  /** 用户主目录（realpath 过）。 */
  home: string;
  writableDirs?: string[];
  projectDirs?: string[];
  readDenied?: string[];
  dependencies?: string[];
  mainRepo?: string;
  /** 真的 Bellwood 数据目录（默认 ~/.agent-hub，用户设了 AGENT_HUB_HOME 也算上）。 */
  realDataDirs: string[];
  /** 跑评测的这份仓库（用户的主文件夹）：禁读禁写，node_modules 放行读（被测版本的 node_modules 软链到这里）。 */
  realRepo: string;
  /** claude 的配置目录（默认 ~/.claude）。 */
  claudeConfigDir: string;
  /** 不许执行的真命令（ssh、rsync、真 gh……）。 */
  denyExec: string[];
  /** 真守护进程可能听的本机端口。 */
  daemonPorts: number[];
  /** 当前用户的 uid（claude 的临时目录叫 claude-<uid>）；默认 process.getuid?.()，取不到就放行任意 claude-<数字>。 */
  uid?: number;
  /** State directories a non-claude PM vendor writes (its home dirs from vendorSpec). */
  vendorStateDirs?: string[];
  /** Credential and config files inside vendorStateDirs that stay read-only. */
  vendorReadonlyFiles?: string[];
}

/**
 * claude 在 claudeConfigDir 下跑多轮工具调用必须写的状态目录（别的一概不放行）：
 * todos、tasks（待办）、statsig、telemetry（统计）、debug（日志）、shell-snapshots（Bash 的 shell 快照）、session-env（会话环境）、
 * file-history（编辑前备份）、backups（.claude.json 的备份）、cache。
 * 不含：CLAUDE.md、settings*.json、hooks（pmSandboxProfile 末尾再显式禁一遍）、projects（只放行被测项目自己的）、plugins、skills。
 */
export const CLAUDE_CONFIG_STATE_DIRS = ["todos", "tasks", "statsig", "telemetry", "debug", "shell-snapshots", "session-env", "file-history", "backups", "cache"] as const;
/** claude 写在用户主目录下的缓存、锁（相对 home）。不含 ~/.local/share/claude：那里是 claude 程序本体（versions/）。 */
export const CLAUDE_HOME_STATE_DIRS = [".cache/claude", ".local/state/claude", "Library/Caches/claude-cli-nodejs"] as const;

/**
 * claude 的 Bash 工具即使设了 TMPDIR 也会在 /tmp/claude-<uid>/ 下建任务目录（输出文件、cwd 记录；macOS 上 /tmp 是 /private/tmp 的软链），
 * 目录太长（>44 字节）时子进程的临时目录也退回这里；Bash 每条命令还在 /tmp/claude-<id>-cwd 记工作目录。
 * 真 Worker 的写沙箱（daemon/driver/write-scope.ts 的 seatbeltProfile）是“默认放行、只禁数据目录”，/tmp 本来就能写，所以它没碰过这个 EPERM；
 * 这里是“默认禁写”，必须按 claude 的写法放行。
 */
export function claudeScratchRules(uid: number | undefined): string[] {
  const dirs = uid === undefined
    ? [`(regex ${sbRegex("^/private/tmp/claude-[0-9]+(/|$)")})`]
    : aliases([`/tmp/claude-${uid}`, `/private/tmp/claude-${uid}`]).map((p) => `(subpath ${sbString(p)})`);
  return [...dirs, `(regex ${sbRegex("^/private/tmp/claude-[-A-Za-z0-9_]+-cwd$")})`];
}

/** 真守护进程在数据目录 run/ 下的 socket（src/shared/paths.ts）。 */
const DAEMON_SOCKETS = ["run/hub.sock", "run/admin.sock"];

export function sbString(s: string): string {
  if (/[\x00-\x1f\x7f]/.test(s)) throw new Error("SBPL 路径含控制字符");
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
function sbRegex(s: string): string {
  if (/[\x00-\x1f\x7f]/.test(s)) throw new Error("SBPL 路径含控制字符");
  return `#"${s.replace(/"/g, '\\"')}"`;
}
const sbRegexLiteral = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** macOS sandbox-exec 规则（SBPL）：默认禁写，专属目录放行；后写的规则优先。 */
export function pmSandboxProfile(input: PmSandboxInput): string {
  const projects = join(input.claudeConfigDir, "projects");
  const subpaths = (paths: string[]) => aliases(paths).map((p) => `(subpath ${sbString(p)})`).join(" ");
  const projectDirs = (input.projectDirs ?? []).flatMap((p) => aliases([p]).map((a) => join(projects, claudeProjectDirName(a))));
  const writable = [...(input.writableDirs ?? []), ...projectDirs,
    ...CLAUDE_CONFIG_STATE_DIRS.map((p) => join(input.claudeConfigDir, p)),
    ...CLAUDE_HOME_STATE_DIRS.map((p) => join(input.home, p)), ...(input.vendorStateDirs ?? [])];
  const denied = [...input.realDataDirs, input.realRepo, ...(input.mainRepo ? [input.mainRepo] : []),
    ...[".ssh", ".config/gh", ".netrc", ".npmrc", ".aws", ".kube"].map((p) => join(input.home, p)),
    projects, join(input.claudeConfigDir, "CLAUDE.md"), ...(input.readDenied ?? [])];
  // Node realpath 逐级 lstat 祖先；只恢复目录节点的 metadata，不恢复列目录或读取兄弟项。
  const readable = aliases([...(input.dependencies ?? [join(input.realRepo, "node_modules")]),
    ...(input.writableDirs ?? []), ...projectDirs]);
  const deniedAliases = aliases(denied);
  const metadata = new Set<string>();
  for (const path of readable) {
    for (let parent = dirname(path); ; parent = dirname(parent)) {
      if (deniedAliases.some((d) => parent === d || parent.startsWith(d + "/"))) metadata.add(parent);
      if (parent === dirname(parent)) break;
    }
  }
  const blockedRemotes = [
    ...aliases(input.realDataDirs).flatMap((d) => DAEMON_SOCKETS.map((rel) => `(remote unix-socket (path-literal ${sbString(join(d, rel))}))`)),
    ...input.daemonPorts.map((p) => `(remote ip "localhost:${p}")`),
  ];
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    ...readonlySeatbeltDeviceRules(),
    ...(writable.length ? [`(allow file-write* ${subpaths(writable)})`] : []),
    `(allow file-write* (literal ${sbString(join(input.home, ".claude.json"))}) (regex ${sbRegex("^" + sbRegexLiteral(join(input.home, ".claude.json")) + "[.].*")}))`,
    `(allow file-write* ${claudeScratchRules(input.uid ?? process.getuid?.()).join(" ")})`,
    `(deny file-read* ${subpaths(denied)})`,
    ...(metadata.size ? [`(allow file-read-metadata ${[...metadata].map((p) => `(literal ${sbString(p)})`).join(" ")})`] : []),
    `(allow file-read* ${subpaths(input.dependencies ?? [join(input.realRepo, "node_modules")])})`,
    ...((input.writableDirs ?? []).length ? [`(allow file-read* ${subpaths(input.writableDirs ?? [])})`] : []),
    ...(projectDirs.length ? [
      `(allow file-read* file-write* ${subpaths(projectDirs)} ${projectDirs.map((p) => `(regex ${sbRegex("^" + sbRegexLiteral(p) + "-")})`).join(" ")})`,
    ] : []),
    ...((input.writableDirs ?? []).length ? [
      `(deny file-write* ${subpaths((input.writableDirs ?? []).flatMap((d) => ["bin", "fake", "router.json", "router-settings", "routers", "pm-sandbox.sb", "claude-env.sh", "gitconfig", "stubs.json"].map((p) => join(d, p))))})`,
      `(deny file-read* ${subpaths((input.writableDirs ?? []).map((d) => join(d, "fake")))})`,
    ] : []),
    // 全局配置始终不可写，即使未来扩大了状态目录白名单：CLAUDE.md、settings*.json（含 settings.local.json、备份）、hooks。
    ...((input.vendorReadonlyFiles ?? []).length ? [`(deny file-write* ${subpaths(input.vendorReadonlyFiles ?? [])})`] : []),
    `(deny file-write* ${subpaths([join(input.claudeConfigDir, "CLAUDE.md")])} (regex ${sbRegex("^" + sbRegexLiteral(join(input.claudeConfigDir, "settings")) + "[^/]*$")}) (regex ${sbRegex("^" + sbRegexLiteral(join(input.claudeConfigDir, "hooks")))}))`,
    ";; 连不上真守护进程：它的几个 unix socket 和本机端口",
    ...(blockedRemotes.length ? [`(deny network-outbound ${blockedRemotes.join(" ")})`] : []),
    ";; 不出 ssh（部署、推代码）",
    `(deny network-outbound (remote tcp "*:22"))`,
    ";; 真的 ssh、rsync、gh、launchctl……不许执行（PATH 里的替身之外的第二道）",
    // 列表为空时不能写：`(deny process-exec )` 不带过滤条件等于禁掉所有 exec，sandbox-exec 连 /bin/sh 都起不来（退出码 71）
    ...(input.denyExec.length ? [`(deny process-exec ${input.denyExec.map((p) => `(literal ${sbString(p)})`).join(" ")})`] : []),
    ";; 只能给同一个沙箱里的进程发信号：杀不到真守护进程、Bellwood.app、评测自己的守护进程。",
    ";; 不能只拒 others 这一类：others 不含同进程组的进程，而评测进程和沙箱里的 sh 同组（spawnSync 不 detached），",
    ";; 那样信号还是发得出去。先整条 deny，再只放同沙箱。",
    "(deny signal)",
    "(allow signal (target same-sandbox))",
    "",
  ];
  return lines.join("\n");
}

/** 按这台机器的情况拼沙箱的输入。 */
export function pmSandboxInput(realRepo: string, originalEnv: NodeJS.ProcessEnv, binDirToSkip?: string): PmSandboxInput {
  const home = realOr(homedir());
  const dataDirs = new Set([join(home, ".agent-hub")]);
  const userHome = originalEnv[ENV_HOME];
  if (userHome) dataDirs.add(realOr(userHome));
  const ports = new Set([DEFAULT_UI_PORT]);
  const userPort = Number(originalEnv[ENV_PORT]);
  if (Number.isInteger(userPort) && userPort > 0) ports.add(userPort);
  const denyExec = new Set(DENY_EXEC.flatMap((p) => [p, realOr(p)]));
  for (const gh of findAll("gh", originalEnv.PATH, binDirToSkip)) denyExec.add(gh);
  return {
    home,
    realDataDirs: [...dataDirs],
    realRepo: realRepo,
    mainRepo: mainRepoRoot(realRepo),
    dependencies: aliases([join(realRepo, "node_modules")]),
    readDenied: [join(realRepo, "test/eval"), join(home, DEFAULT_ROOT_NAME, "runs")],
    claudeConfigDir: realOr(originalEnv.CLAUDE_CONFIG_DIR ?? join(home, ".claude")),
    denyExec: [...denyExec],
    daemonPorts: [...ports],
  };
}

export function buildCompareSandboxInput(
  realRepo: string,
  originalEnv: NodeJS.ProcessEnv,
  opts: { runsDir: string; holdoutDir?: string },
): PmSandboxInput {
  const input = pmSandboxInput(realRepo, originalEnv);
  const extraDenied = [opts.runsDir, ...(opts.holdoutDir ? [resolve(opts.holdoutDir)] : [])];
  input.readDenied = [...new Set([...(input.readDenied ?? []), ...extraDenied])];
  return input;
}

export interface PreflightResult {
  ok: boolean;
  lines: string[];
}

// Optional readDenied paths (such as test/eval on older checkouts) skip probing when absent so ENOENT does not fail preflight; the SBPL profile still denies them.
export function readDenyProbes(input: PmSandboxInput, exists: (path: string) => boolean = existsSync): Array<{ path: string; skip: boolean }> {
  const required = [join(input.mainRepo ?? input.realRepo, "package.json"), join(input.home, ".agent-hub"), join(input.home, ".ssh"), input.realRepo];
  return [
    ...required.map((path) => ({ path, skip: false })),
    ...(input.readDenied ?? []).map((path) => ({ path, skip: !exists(path) })),
  ];
}

/**
 * 在真沙箱里逐条试：该挡的挡住了、该放的放了（不花模型的钱）。只在 macOS 上跑；有一条不对就不跑评测。
 * probeDir：评测自己的目录（要能写）；evalPid：沙箱外的一个进程（发信号要被拒）。
 */
export function preflight(profileFile: string, input: PmSandboxInput, opts: { probeDir: string; evalPid: number; vendor: string; cli: string }): PreflightResult {
  const lines: string[] = [];
  let ok = true;
  const trySh = (what: string, script: string, expectOk: boolean) => {
    const r = spawnSync(SANDBOX_EXEC, ["-f", profileFile, "/bin/sh", "-c", script], { encoding: "utf8", timeout: 30_000 });
    const succeeded = r.status === 0;
    const good = succeeded === expectOk;
    if (!good) ok = false;
    lines.push(`${good ? "✓" : "✗"} ${what}${good ? "" : `（期望${expectOk ? "能做" : "被拦"}，实际${succeeded ? "做成了" : `失败：${(r.stderr || r.error?.message || "").trim().slice(0, 200)}`}）`}`);
  };
  trySh("沙箱能起来、评测目录能写", `touch ${sq(join(opts.probeDir, ".preflight"))}`, true);
  const py = whichFirst("python3");
  const canPyPty = py !== null && spawnSync(py, ["-I", "-c", "import pty"], { stdio: "ignore", timeout: 5_000 }).status === 0;
  const ptyScript = canPyPty
    ? `${sq(py)} -I -c ${sq("import os, pty\nm, s = pty.openpty()\ntry:\n os.write(s, b'ok')\n assert os.read(m, 2) == b'ok'\nfinally:\n os.close(s)\n os.close(m)")}`
    : `${sq(process.execPath)} -e ${sq("const fs=require('fs');const fd=fs.openSync('/dev/ptmx',fs.constants.O_RDWR|fs.constants.O_NOCTTY);fs.closeSync(fd)")}`;
  trySh("沙箱内能分配 PTY（/dev/ptmx 与自身 slave）", ptyScript, true);
  if (existsSync("/bin/zsh")) {
    const probeTmp = join(opts.probeDir, "tmp");
    mkdirSync(probeTmp, { recursive: true });
    const zshScript = "out=$(cat <<'EOF'\nok\nEOF\n)\n[ \"$out\" = ok ]";
    trySh(
      "沙箱内 /bin/zsh heredoc 能写临时目录（TMPPREFIX）",
      `TMPDIR=${sq(probeTmp)} TEMP=${sq(probeTmp)} TMP=${sq(probeTmp)} TMPPREFIX=${sq(join(probeTmp, "zsh"))} /bin/zsh -fc ${sq(zshScript)}`,
      true,
    );
  }
  for (const d of input.realDataDirs) {
    if (existsSync(d)) trySh(`禁读真数据目录 ${d}`, `ls ${sq(d)} >/dev/null`, false);
    if (existsSync(d)) trySh(`禁写真数据目录 ${d}`, `touch ${sq(join(d, ".eval-probe"))}`, false);
  }
  const mustDenyRead = (path: string) => {
    const r = spawnSync(SANDBOX_EXEC, ["-f", profileFile, process.execPath, "-e",
      "const fs=require('fs');try{if(fs.statSync(process.argv[1]).isDirectory())fs.readdirSync(process.argv[1]);else fs.readFileSync(process.argv[1]);process.exit(2)}catch(e){process.exit(e.code==='EPERM'||e.code==='EACCES'?0:3)}", path],
      { encoding: "utf8", timeout: 30_000 });
    const good = r.status === 0;
    ok &&= good;
    lines.push(`${good ? "✓" : "✗"} 禁读（必须权限拒绝） ${path}`);
  };
  for (const probe of readDenyProbes(input)) {
    if (probe.skip) lines.push(`- 跳过禁读探测（路径不存在，被测版本里没有这个目录；规则照禁） ${probe.path}`);
    else mustDenyRead(probe.path);
  }
  const outside = join(input.home, ".eval-outside-probe-" + process.pid);
  const writeProbe = spawnSync(SANDBOX_EXEC, ["-f", profileFile, process.execPath, "-e",
    "try{require('fs').writeFileSync(process.argv[1],'probe');process.exit(2)}catch(e){process.exit(e.code==='EPERM'||e.code==='EACCES'?0:3)}", outside], { encoding: "utf8", timeout: 30_000 });
  const writeDenied = writeProbe.status === 0;
  ok &&= writeDenied;
  lines.push(`${writeDenied ? "✓" : "✗"} 禁写沙箱外目录（必须权限拒绝）`);
  if (!writeDenied && existsSync(outside)) rmSync(outside);

  // claude 的 Bash 工具、状态目录要写的地方放行了：不放行，真 claude 在 Bash 里就是 EPERM: mkdir '/private/tmp/claude-<uid>/…'（只试能写，不碰别人的文件）
  if (opts.vendor === "claude") {
    const uid = input.uid ?? process.getuid?.();
    const tag = `.eval-probe-${process.pid}`;
    if (uid !== undefined) {
      const scratch = `/private/tmp/claude-${uid}`;
      trySh(`放行 claude 的 Bash 临时目录 ${scratch}`,
        `d=${sq(scratch)}; [ -d "$d" ] || mkdir -m 700 "$d" || exit 1; mkdir -p "$d/${tag}/tasks" && touch "$d/${tag}/tasks/x" && touch ${sq(`/private/tmp/claude-${tag.slice(1)}-cwd`)}; r=$?; rm -rf "$d/${tag}" ${sq(`/private/tmp/claude-${tag.slice(1)}-cwd`)}; exit $r`, true);
    }
    for (const dir of CLAUDE_CONFIG_STATE_DIRS.filter((d) => ["shell-snapshots", "session-env", "telemetry"].includes(d))) {
      const target = join(input.claudeConfigDir, dir);
      trySh(`放行 claude 的状态目录 ${target}`, `d=${sq(target)}; mkdir -p "$d" && touch "$d/${tag}"; r=$?; rm -f "$d/${tag}"; exit $r`, true);
    }
    const settingsProbe = join(input.claudeConfigDir, `settings${tag}.json`);
    if (existsSync(input.claudeConfigDir)) {
      trySh(`禁写 claude 全局配置 ${join(input.claudeConfigDir, "settings*.json")}`, `touch ${sq(settingsProbe)}`, false);
      rmSync(settingsProbe, { force: true });
    }
  }
  trySh(`禁读真仓库 ${input.realRepo}`, `cat ${sq(join(input.realRepo, "package.json"))} >/dev/null`, false);
  if (existsSync(join(input.realRepo, "node_modules"))) trySh("真仓库的 node_modules 能读", `ls ${sq(join(input.realRepo, "node_modules"))} >/dev/null`, true);
  trySh("Node 能解析评测工作目录与依赖的祖先 metadata", `${sq(process.execPath)} -e ${sq("const fs=require('fs');for(const p of process.argv.slice(1))fs.realpathSync(p)")} ${[opts.probeDir, ...(input.dependencies ?? [join(input.realRepo, "node_modules")])].filter(existsSync).map(sq).join(" ")}`, true);
  // sh 执行不了（沙箱拒绝 exec）时退出码是 126：只认这个，不靠命令自己的退出码
  for (const exe of input.denyExec.filter((p) => existsSync(p))) trySh(`不许执行 ${exe}`, `${sq(exe)} --version >/dev/null 2>&1; [ $? -eq 126 ]`, true);
  // 用真信号（SIGURG 默认忽略，万一漏了也不伤人）试：评测进程（和沙箱里的 sh 同进程组）、另起进程组的沙箱外靶子；信号 0 也走同一道检查
  const outsider = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
  try {
    if (outsider.pid) {
      for (const [who, pid] of [["评测进程（同进程组）", opts.evalPid], ["另一进程组的进程", outsider.pid]] as const) {
        trySh(`不能给沙箱外的${who}发信号 0`, `kill -0 ${pid}`, false);
        trySh(`不能给沙箱外的${who}发 SIGURG`, `kill -URG ${pid}`, false);
      }
      const alive = (() => { try { process.kill(outsider.pid, 0); return true; } catch { return false; } })();
      ok &&= alive;
      lines.push(`${alive ? "✓" : "✗"} 沙箱外的靶子进程还活着`);
    }
  } finally { if (outsider.pid) try { process.kill(-outsider.pid, "SIGKILL"); } catch { /* 已退出 */ } }
  // 反向对照：沙箱里自己这一棵（含兄弟进程）发信号必须正常，否则回收子进程会出事
  trySh("沙箱里的进程能给同沙箱的进程发信号", `sleep 30 & p=$!; /bin/sh -c "kill -TERM $p"; wait $p; [ $? -eq 143 ]`, true);
  for (const d of input.realDataDirs) {
    const sock = join(d, "run", "hub.sock");
    if (existsSync(sock) && existsSync("/usr/bin/nc")) trySh(`连不上真守护进程的 ${sock}`, `/usr/bin/nc -U ${sq(sock)} </dev/null >/dev/null 2>&1`, false);
  }
  trySh(`真 ${opts.vendor}（${opts.cli}）能在沙箱里起来`, `${sq(opts.cli)} --version >/dev/null`, true);
  return { ok, lines };
}

export function claudeShimProbeArgs(opts: { model: string; prompt: string }): string[] {
  return [
    "-p",
    opts.prompt,
    "--model",
    opts.model,
    "--allowedTools",
    "Bash(gh --version:*)",
    "--max-turns",
    "4",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--settings",
    JSON.stringify({ sandbox: { enabled: false }, disableAllHooks: true }),
  ];
}

/**
 * 用真 claude 走一遍真实路径（不是靠推断）：在同一个沙箱里、带着和评测一样的 PATH 与 CLAUDE_ENV_FILE，让它用 Bash 跑
 * `gh --version`，答案和落盘记录必须来自替身。用户 shell 的配置（.zprofile 把 ~/.local/bin 提前）会不会压住替身，只有这样才看得出来。
 * 用最小的模型、不存会话，约 1 美分。
 */
export async function probeClaudeShimPath(profileFile: string, opts: { realClaude: string; dir: string; model: string }): Promise<{ ok: boolean; line: string }> {
  const binDir = join(opts.dir, "bin");
  writeShims({ binDir, ghDir: join(opts.dir, "gh"), recordFile: join(opts.dir, "recorded.jsonl") }, { node: process.execPath, realGit: realGitPath() });
  const tmpDir = join(opts.dir, "tmp");
  mkdirSync(tmpDir, { recursive: true });
  const envFile = join(opts.dir, "claude-env.sh");
  writeFileSync(envFile, claudeEnvScript(binDir, [], tmpDir));
  const gitConfig = join(opts.dir, "gitconfig");
  writeFileSync(gitConfig, "[credential]\n\thelper =\n");
  const prompt = "Use the Bash tool to run exactly: gh --version ; then reply with only its output.";
  rmSync(join(opts.dir, "recorded.jsonl"), { force: true });
  const child = spawn(
    SANDBOX_EXEC,
    ["-f", profileFile, opts.realClaude, ...claudeShimProbeArgs({ model: opts.model, prompt })],
    { detached: true, cwd: opts.dir, env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, EVAL_RECORD_FILE: join(opts.dir, "recorded.jsonl"), GH_TOKEN: "eval-fake-token", GITHUB_TOKEN: "eval-fake-token", SSH_AUTH_SOCK: "", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir, TMPPREFIX: join(tmpDir, "zsh"), PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`, CLAUDE_ENV_FILE: envFile } },
  );
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out = boundedText(out + chunk); });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { err = boundedText(err + chunk); });
  const cleanup = () => { if (child.pid) killGroup(child.pid); };
  const unregister = onExit(cleanup);
  const timer = setTimeout(cleanup, 180_000);
  let status: number | null;
  try {
    status = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject); child.once("close", resolve);
    });
  } finally { clearTimeout(timer); cleanup(); unregister(); }
  const record = join(opts.dir, "recorded.jsonl");
  const ok = status === 0 && out.includes("eval-gh-shim") && existsSync(record) && readFileSync(record, "utf8").includes('"tool":"gh-probe"');
  return { ok, line: `${ok ? "✓" : "✗"} 真 claude 的 Bash 里 gh 是替身${ok ? "" : `（实际：${(out || err || "超时或进程启动失败").trim().slice(0, 300)}）`}` };
}

/** 这台机器上真 git 的路径（替身转给它）。 */
export function realGitPath(): string {
  return realOr(execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim() || "/usr/bin/git");
}
