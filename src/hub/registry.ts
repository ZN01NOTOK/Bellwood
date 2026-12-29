// Invariant: every hub CLI command (HUB_COMMANDS, self-reload, and dispatch) has one metadata entry in HUB_CLI_REGISTRY,
// and progressive help, scoped usage, and CLI diagnostic suggestions derive from this registry only.

import type { AgentRole } from "../shared/domain.ts";
import { HUB_CHECKLIST_USAGE } from "../shared/hub-checklist.ts";
import {
  ASK_CARD_WHERE,
  ENV_HUB_SOCK,
  ENV_HUB_TOKEN,
  HUB_COMMANDS,
  HUB_COMMAND_ROLES,
  HUB_HELP_ONLY_COMMANDS,
  POWERSHELL_UTF8_PIPE,
  SEARCH_SCOPES,
  STDIN_SHELL_NOTE,
  TASK_GRAPH_CREATE_JSON_HINT,
  TASK_GRAPH_PATCH_JSON_HINT,
  type HubCommand,
} from "../shared/hub.ts";
import { hubLimitMaximum, hubLimitsHelpLine } from "../shared/hub-limits.ts";
import {
  ASK_MIN_OPTIONS,
  ENV_SETUP_ROOT_PATH,
  ENV_SETUP_WORKTREE_PATH,
  HUB_ERROR_SUGGESTIONS_MAX,
  MEMORY_UNTIL_MAX_DAYS,
  SELF_RELOAD_DRAIN_MAX_MS,
  SETUP_TIMEOUT_MS,
  TRIGGER_AFTER_MAX_MS,
  TRIGGER_CRASH_MAX_STREAK,
  TRIGGER_EVERY_MAX_MINUTES,
  TRIGGER_EVERY_MIN_MINUTES,
  TRIGGER_EVENT_COUNT_MAX,
  TRIGGER_EVENT_COUNT_MIN,
  TRIGGER_EXPIRES_MAX_MS,
  TRIGGER_LINK_EXPIRES_DEFAULT_MS,
  TRIGGER_MAX_PER_HOUR_CAP,
  TRIGGER_MAX_PER_HOUR_DEFAULT,
  HUB_SEARCH_DEFAULT_AROUND,
  HUB_SEARCH_DEFAULT_LIMIT,
  WORKER_LOG_DEFAULT_STEPS,
} from "../shared/limits.ts";
import { HUB_COMMAND, PRODUCT_ID } from "../shared/names.ts";
import { CAPABILITY_KINDS } from "../shared/pm-capabilities.ts";
import { formatDurationShort } from "../shared/schedule.ts";
import { SEARCH_FLAGS } from "../shared/search-input.ts";
import { TASK_GRAPH_MANUAL_SUMMARY } from "../shared/task-graph-skill.ts";
import { AGENT_VENDORS, ALL_EFFORTS } from "../shared/vendors.ts";
import { DISPATCH_CLI_ENTRIES } from "./registry-dispatch.ts";
import { TERMINAL_CLI_ENTRIES } from "./terminal.ts";

const hub = HUB_COMMAND;
export const TRIGGER_EVENT_FLAGS = ["event", "role", "status", "group-id", "nth", "serial", "wake", "check"] as const;
const EVENT_USAGE = "--event <事件> [--role <角色名>] [--status <状态>] [--group-id <组号>] [--nth N | --serial N] [--wake] [--check <命令>]";
export const GROUP_PAGE_OPTIONS = { history: { type: "boolean" }, cursor: { type: "string" } } as const;
export const GROUP_SHOW_FLAGS = ["name", "worker", "message", "limit", ...Object.keys(GROUP_PAGE_OPTIONS) as (keyof typeof GROUP_PAGE_OPTIONS)[]] as const;
const FILE_ARG_PATH_HINT = "标签含斜杠时，用绝对路径或以 ./ 开头的相对路径；不带标签的相对路径若含 =，可在路径前加 ./";

export type HubCommandCategory = "core" | "project" | "memory" | "worker" | "ask" | "trigger" | "graph" | "router" | "dispatch";

export type HubCliCommandId = HubCommand | "caps" | "self.reload" | `dispatch.${string}`;

export interface HubCliEntry {
  readonly id: HubCliCommandId;
  readonly category: HubCommandCategory;
  readonly group: string;
  readonly action?: string;
  readonly cli: string;
  readonly summary: string;
  readonly usage: string;
  readonly allowedFlags: readonly string[];
  readonly minPositionals: number;
  readonly maxPositionals: number | null;
  readonly positionalHint?: string;
  readonly roles: readonly AgentRole[];
  readonly helpOnly?: boolean;
}

export type HelpResolution =
  | { kind: "index" }
  | { kind: "all" }
  | { kind: "graph-manual" }
  | { kind: "entries"; entries: readonly HubCliEntry[]; scopeLabel: string }
  | { kind: "unknown"; query: string; suggestions: readonly string[] };

const HUB_COMMAND_SET: ReadonlySet<string> = new Set(HUB_COMMANDS);
const HELP_ONLY_SET: ReadonlySet<string> = new Set(Object.keys(HUB_HELP_ONLY_COMMANDS));

export function isHubCommandId(id: HubCliCommandId): id is HubCommand {
  return HUB_COMMAND_SET.has(id);
}

function rolesFor(command: HubCommand): readonly AgentRole[] {
  return HUB_COMMAND_ROLES[command];
}

function cmdEntry(
  spec: Omit<HubCliEntry, "roles" | "helpOnly"> & { id: HubCommand },
): HubCliEntry {
  return {
    ...spec,
    roles: rolesFor(spec.id),
    ...(HELP_ONLY_SET.has(spec.id) ? { helpOnly: true } : {}),
  };
}

export const HUB_CLI_REGISTRY: readonly HubCliEntry[] = [
  cmdEntry({
    id: "status",
    category: "core",
    group: "status",
    cli: "status",
    summary: "查看身份、项目和没了结的结果",
    usage: `  ${hub} status [--after <消息编号>]                          身份、项目和没了结的结果，从新到旧翻页`,
    allowedFlags: ["after"],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "ack", category: "core", group: "ack", cli: "ack",
    summary: "停止提醒已收下的结果",
    usage: `  ${hub} ack <消息编号…>                                    停止提醒已收下的结果，不代表验收。续发或收工通常会自动跟进`,
    allowedFlags: [], minPositionals: 1, maxPositionals: null, positionalHint: "<消息编号…>",
  }),
  cmdEntry({
    id: "resume", category: "core", group: "resume", cli: "resume",
    summary: "解除手动停止",
    usage: `  ${hub} resume <停止编号>                                  用户手动停下你以后，只有用户明确说继续才能运行。留着的后台通知跟下一批送到`,
    allowedFlags: [], minPositionals: 1, maxPositionals: 1, positionalHint: "<停止编号>",
  }),
  cmdEntry({
    id: "checklist",
    category: "core",
    group: "checklist",
    cli: "checklist",
    summary: "无专用清单工具时更新本轮进度清单",
    usage: HUB_CHECKLIST_USAGE,
    allowedFlags: [],
    minPositionals: 1,
    maxPositionals: null,
  }),
  cmdEntry({
    id: "search", category: "core", group: "search", cli: "search",
    summary: "搜索对话原话、历代交接和 Worker 记录，或按消息号查上下文",
    usage: `  ${hub} search <关键词…> [--scope ${SEARCH_SCOPES.join("|")}] [--limit N]
                                                          在对话原话、交接和 Worker（含已收工）的标题、任务说明、汇报里搜：
                                                          任一说法命中，原词优先，再看分词和词形扩展，按相关性排序（默认 ${HUB_SEARCH_DEFAULT_LIMIT} 条）
  ${hub} search --at <消息号> [--around N]                  按消息号看该条正文及前后各 N 条上下文（默认前后各 ${HUB_SEARCH_DEFAULT_AROUND} 条；0 只看该条）
  ${hub} search --at a<消息号> [--around N]                 定位答复
  ${hub} search --at <起始消息号>-<结束消息号>              按时间列出两端及其间记录
  ${hub} search --scope user|chat [--after 消息号] [--limit N]  从早到晚浏览主人原话或对话
  ${hub} search --cursor <续页码>                           继续上次搜索、浏览或原文（单独使用）`,
    allowedFlags: SEARCH_FLAGS,
    minPositionals: 0,
    maxPositionals: null,
    positionalHint: "<关键词…>",
  }),
  cmdEntry({
    id: "project.create",
    category: "project",
    group: "project",
    action: "create",
    cli: "project create",
    summary: "建项目（--folder <主文件夹>）",
    usage: `  ${hub} project create --folder <主文件夹> [--name <名>] [--description <说明>]
                                                          建项目（文件夹要已经存在；一个项目经理只管一个项目）`,
    allowedFlags: ["folder", "name", "description"],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "project.attach",
    category: "project",
    group: "project",
    action: "attach",
    cli: "project attach",
    summary: "给项目挂上附加文件夹",
    usage: `  ${hub} project attach <文件夹>                             给项目挂上附加文件夹`,
    allowedFlags: [],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<文件夹>",
  }),
  cmdEntry({
    id: "project.detach",
    category: "project",
    group: "project",
    action: "detach",
    cli: "project detach",
    summary: "从项目上移除附加文件夹",
    usage: `  ${hub} project detach <文件夹>                             从项目上移除附加文件夹`,
    allowedFlags: [],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<文件夹>",
  }),
  cmdEntry({
    id: "project.setup",
    category: "project",
    group: "project",
    action: "setup",
    cli: "project setup",
    summary: "设置或清除 worktree 准备命令（--stdin | --clear）",
    usage: `  ${hub} project setup --stdin | --clear                     设置（从标准输入读）或清除 worktree 准备命令：
                                                          给 Worker 建好 worktree 后先在里面跑它，跑完 Worker 再开工。
                                                          macOS、Linux 用守护进程的 $SHELL -c 跑，Windows 依次找 Git Bash、PowerShell 7、cmd；
                                                          标准输入是空的，最多 ${SETUP_TIMEOUT_MS / 60_000} 分钟；
                                                          能读环境变量 ${ENV_SETUP_ROOT_PATH}（主文件夹）、${ENV_SETUP_WORKTREE_PATH}。
                                                          别把密钥写进命令：原文会出现在日志和失败附注里`,
    allowedFlags: ["stdin", "clear"],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "memory.show",
    category: "memory",
    group: "memory",
    action: "show",
    cli: "memory show",
    summary: "输出当前记忆正文",
    usage: `  ${hub} memory show                                         输出记忆正文（有待整理项时按类输出到 stderr），可增删后用 memory set --stdin 写回`,
    allowedFlags: [],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "memory.set",
    category: "memory",
    group: "memory",
    action: "set",
    cli: "memory set",
    summary: "写回完整记忆",
    usage: `  ${hub} memory set [--reason <理由>] (--stdin | --text <新的完整记忆>)
                                                          正文是改完以后的完整记忆，不是增量；改完马上生效。
                                                          每条须以 - [rule]、- [index] 或 - [until YYYY-MM-DD]（${MEMORY_UNTIL_MAX_DAYS} 天内）开头，专题存记忆目录，启动时列文件名，按需读；与角色共用的参考文件放 shared/，角色里用 shared:<文件> 引用；
                                                          旧超限记忆只要全文变短且不新增不合格项，可分步缩减保存`,
    allowedFlags: ["reason", "stdin", "text"],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "role.list",
    category: "memory",
    group: "role",
    action: "list",
    cli: "role list",
    summary: "列出项目的 Worker 角色",
    usage: `  ${hub} role list                                           列出当前项目的活跃 Worker 角色、修订号、大小和最近 Worker 状态`,
    allowedFlags: [],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "role.show",
    category: "memory",
    group: "role",
    action: "show",
    cli: "role show",
    summary: "查看角色记忆、文件、变量名与最近 Worker",
    usage: `  ${hub} role show <名字>                                    查看角色正文、待整理项、文件、已配私有环境变量名（不含值）及最近 Worker`,
    allowedFlags: [],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<名字>",
  }),
  cmdEntry({
    id: "role.set",
    category: "memory",
    group: "role",
    action: "set",
    cli: "role set",
    summary: "新建或更新角色完整记忆",
    usage: `  ${hub} role set <名字> [--summary <简介>] --reason <理由> (--stdin | --text <正文>)
                                                          幂等新建或更新角色记忆（新建必传 --summary，写何时选用且不含括号），记忆格式同 memory set，可用 shared:<文件> 引用项目经理 shared/ 下的只读参考文件，下一次派活生效`,
    allowedFlags: ["summary", "reason", "stdin", "text"],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<名字>",
  }),
  cmdEntry({
    id: "role.remove",
    category: "memory",
    group: "role",
    action: "remove",
    cli: "role remove",
    summary: "归档不再使用的角色",
    usage: `  ${hub} role remove <名字> --reason <理由>                  归档角色（目录保留，用户可在资料页恢复；已在跑的 Worker 不受影响）`,
    allowedFlags: ["reason"],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<名字>",
  }),
  cmdEntry({
    id: "models",
    category: "core",
    group: "models",
    cli: "models",
    summary: "查看各厂商可用模型、思考程度与额度状态",
    usage: `  ${hub} models [--vendor ${AGENT_VENDORS.join("|")}] [--refresh]               查看各厂商可用的模型和每个模型支持的思考程度（--refresh 重新探测）`,
    allowedFlags: ["vendor", "refresh"],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "caps",
    category: "core",
    group: "caps",
    cli: "caps",
    summary: "查看外接能力（skill/mcp/connector）及开关状态",
    usage: `  ${hub} caps [--kind ${CAPABILITY_KINDS.join("|")}] [--vendor ${AGENT_VENDORS.join("|")}] [--all]
                                                          查看外接能力（skill/mcp/connector）、开关状态、适用厂商及是否支持 --no-outer-sandbox（默认折叠未开启插件，--all 展开全部，只读）`,
    allowedFlags: ["kind", "vendor", "all"],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "group.show", category: "worker", group: "group", action: "show", cli: "group show", summary: "查任务组、历史和汇报",
    usage: `  ${hub} group show [--name <名称或旧名>]
  ${hub} group show <编号> [--history | --worker <成员编号> | --message <原汇报消息号>]
  可加 --limit <条数>、--cursor <游标> 翻页。汇报结论和版本为当时自述，收工不代表通过。`,
    allowedFlags: GROUP_SHOW_FLAGS, minPositionals: 0, maxPositionals: 1,
  }),
  cmdEntry({
    id: "group.set", category: "worker", group: "group", action: "set", cli: "group set", summary: "整理、收工或重开任务组",
    usage: `  ${hub} group set --new-group <名称> --add <Worker编号>... [--request-id <重试号>]
  ${hub} group set <编号> (--add <Worker编号>... [--from <原组号>] | --remove <Worker编号>... | --name <新名称>)
  ${hub} group set <编号> --status <closed|open> [--request-id <重试号>]
  closed 仅收工没有在岗 Worker 的组，保留历史。open 重开后可继续派人。
  多人重复写 --add 或 --remove。移动须核对原组。归组退出旧标签聚合，移出不自动恢复标签。`,
    allowedFlags: ["new-group", "add", "remove", "from", "name", "status", "request-id"], minPositionals: 0, maxPositionals: 1,
  }),
  cmdEntry({
    id: "worker.start",
    category: "worker",
    group: "worker",
    action: "start",
    cli: "worker start",
    summary: "派一个 Worker（或绑定任务图节点换人接手）",
    usage: `  ${hub} worker start --title <标题> [--queue <队名>] [--group <事项名>] [--role <角色>] [--vendor ${AGENT_VENDORS.join("|")}] [--model <模型>] [--effort ${ALL_EFFORTS.join("|")}] [--clear-effort] [--max-time <时长>] [--readonly] [--caps inherit|none|custom [--allow <能力>...]] [--no-outer-sandbox] [--no-worktree] [--node <节点> [--graph <图编号>]] --stdin
                                                          派一个 Worker，任务说明从标准输入读（--role 指定项目 Worker 角色，派发时锁定版本；--max-time 时间预算，默认 30m，从派活时起算、重启不重置，超了叫醒项目经理、不打断 Worker；
                                                          --caps 外接能力：inherit 照项目能力设置挂（默认），none 一个不带，custom 只挂 --allow 点名的
                                                          skill:<名>、mcp:<名>、connector:<厂商>:<编号>（项目里关掉的点名了也挂不上，可用 ${hub} caps 查看）；读写文件、终端和 hub 永远都在；
                                                          --node 绑到任务图里的节点上，不带就是不绑图的临时 Worker）；
                                                          --new-group <名称> [--include <已收工编号>...] 建组（多人重复 --include），或 --group-id <编号> 续派。与 --group 互斥，不共享目录、权限或对话。
                                                          任务组派工、独立审查、排队派工或建组可指定 --request-id <重试号，仅英文字母、数字、点、下划线或短横线>，超时用原号原参数重试。查组和整理用 ${hub} help group。
                                                          --group-id 派工遇到提醒时尚未派出。决定继续就重跑原命令，保持参数和标准输入不变，带上提醒里的 --request-id <原请求号> 和 --confirm-start <确认标识>，各写一次。
                                                          --group <事项名> 只给独立 Worker 记录事项名，可用 ${hub} worker list 或 ${hub} worker show <编号> 查看。同名不传递上下文，也不影响执行。
                                                          --queue <队名>（1～32 个小写字母、数字或 -）主动串行：本项目内同队的 Worker 按派工成功的先后排队，前一个收工（含取消或失败收工）后才自动开工下一个；汇报后没收工就一直等。排队期间不建目录、不跑准备命令、不发任务、不计时，取消用 worker end。下一个要看前一个的结果再定时，先别派。同队不保证不会同时用同一目录或设备。
  ${hub} worker start --title <标题> --review-branch <分支> --expect-commit <完整提交号> [--review-local | --review-remote <远端> [--review-pr <地址>]] --stdin
                                                          独立审查只读检出指定版本，不运行准备命令。未指定范围时，没有远端就查本地，能确定唯一远端就查该远端，否则请明确选择。指定 PR 时同时指定远端。
                                                          不能与 --node、--graph、--queue、--no-worktree 或 --no-outer-sandbox 同用。可加 --group-id 或 --new-group。没有版本可核对时可单独派普通只读调研。
                                                          用 ${hub} worker show <编号> 核对当前版本，--report [N] 查历史。仅核验成功的结论适用于当时的提交，版本变化后要重新派审。收工不代表通过。
  --clear-effort：不继承思考程度，不能与 --effort 同时用。
  --no-outer-sandbox：仅明确挂载 Computer Use 时可申请，Worker 等用户在工作台确认后才开工。Computer Use 控制每个应用前都要等用户在工作台确认；用户拒绝时，换个办法或汇报。
  ${hub} worker start --node <节点> [--graph <图编号>] [--role <角色>] [--vendor …] [--model …] [--clear-effort] [--stdin]
                                                          手动开工或换人接手。节点已有 brief 或有 Worker 经手时，可省略 --title 和 --stdin，正文可补充说明。
                                                          节点上还挂着没收工的旧 Worker 会先按“没做完”收工，新 Worker 接着用前任的 worktree 和分支，
                                                          第一条消息自动带最近几个前任的汇报、最后的文字、最后几步操作和原始记录路径`,
    allowedFlags: ["queue", "review-branch", "expect-commit", "review-local", "review-remote", "review-pr", "title", "group", "new-group", "group-id", "include", "request-id", "confirm-start", "role", "vendor", "model", "effort", "clear-effort", "max-time", "readonly", "caps", "allow", "no-outer-sandbox", "no-worktree", "node", "graph", "stdin"],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "worker.send", category: "worker", group: "worker", action: "send", cli: "worker send",
    summary: "打回或回答 Worker 的问题",
    usage: `  ${hub} worker send <编号> [--request-id <请求号>] [--max-time <时长>] [--resume <停止编号>] --stdin
                                                          打回或回答它的问题，同一个 Worker 接着做（--max-time 重设时间预算，默认 30m）
                                                          用户手动停下它以后，只有用户明确说继续，才加 --resume 写明是哪一次停止`,
    allowedFlags: ["max-time", "stdin", "request-id", "resume"], minPositionals: 1, maxPositionals: 1, positionalHint: "<编号>",
  }),
  cmdEntry({
    id: "worker.max-time",
    category: "worker",
    group: "worker",
    action: "max-time",
    cli: "worker max-time",
    summary: "给在跑的 Worker 延时/更新时间预算",
    usage: `  ${hub} worker max-time <编号> <时长>                       给正在运行的 Worker 单独延时/更新时间预算（如 15m、30m、1h，从现在重新计时）`,
    allowedFlags: [], minPositionals: 2, maxPositionals: 2, positionalHint: "<编号> <时长>",
  }),
  cmdEntry({
    id: "worker.end",
    category: "worker",
    group: "worker",
    action: "end",
    cli: "worker end",
    summary: "停掉并收工一个 Worker",
    usage: `  ${hub} worker end <编号> [--request-id <请求号>]              停掉一个 Worker（正在跑的一轮先被打断）。它在任务图里未完成的步骤会变成等你处理，回执里会写明`,
    allowedFlags: ["request-id"],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<编号>",
  }),
  cmdEntry({
    id: "worker.list",
    category: "worker",
    group: "worker",
    action: "list",
    cli: "worker list",
    summary: "列出未收工和最近收工的 Worker",
    usage: `  ${hub} worker list [--vendor <厂商>] [--role <角色>]         我派出去的 Worker（未收工的和最近收工的）：状态、清单进度、角色、在哪干活、厂商、模型和思考程度`,
    allowedFlags: ["vendor", "role"],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "worker.show",
    category: "worker",
    group: "worker",
    action: "show",
    cli: "worker show",
    summary: "查看单个 Worker 状态、任务或汇报原文",
    usage: `  ${hub} worker show <编号> [--task | --report [N]]            一个 Worker 现在的情况：状态、在干什么、清单进度、这一轮和上一轮、进程、分支和 PR；
                                                          --task 只出任务说明原文，--report [N] 只出第 N 轮汇报原文（N 同 search 里的“汇报 #N”，不写就是最新一轮）`,
    allowedFlags: ["task", "report"],
    minPositionals: 1,
    maxPositionals: 2,
    positionalHint: "<编号> [N]",
  }),
  cmdEntry({
    id: "worker.log",
    category: "worker",
    group: "worker",
    action: "log",
    cli: "worker log",
    summary: "查看 Worker 最近 N 步操作或统计汇总",
    usage: `  ${hub} worker log <编号> [--last N | --stats]                它最近 N 步（默认 ${WORKER_LOG_DEFAULT_STEPS}），一行一步：调了什么工具、思考了多久、回复、一轮怎么结束；
                                                          --stats 不列步骤，只出一张汇总：步数、各类动作次数、读得最多的文件、重复最多的命令、思考和等工具的用时；
                                                          并发调用的重叠时间只算一次，未返回结果的调用不计时`,
    allowedFlags: ["last", "stats"],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<编号>",
  }),
  cmdEntry({
    id: "ask",
    category: "ask",
    group: "ask",
    cli: "ask",
    summary: "向用户挂提问/拍板卡（支持 --node、--option、--file）",
    usage: `  ${hub} ask [--node <步骤>] [--graph <图编号>] [--option <选项>...] [--recommended <选项>] [--replace <编号>] [--file [标签=]路径...] --stdin
                                                          向用户挂一张提问/拍板卡，问题从标准输入读；${ASK_CARD_WHERE}；
                                                          要用户看的文件（文档、报告、截图、录屏等）用 --file 挂在卡片下面，不写进问题里；
                                                          ${FILE_ARG_PATH_HINT}；
                                                          有明确选项时用 --option（至少 ${ASK_MIN_OPTIONS} 个），用 --recommended 标推荐项（选项原文或 1..N 序号）；
                                                          加 --node 挂在任务图步骤上，用户拍板后定案直接交给该步 Worker 接着干（不叫醒项目经理）`,
    allowedFlags: ["node", "graph", "option", "recommended", "replace", "file", "stdin"],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "ask.close",
    category: "ask",
    group: "ask",
    action: "close",
    cli: "ask close",
    summary: "关掉还在等用户回答的提问/拍板卡",
    usage: `  ${hub} ask close <卡编号>                                    关掉自己名下一张还在等用户的提问卡（用户在对话里打字答了、没点卡，或问题过时了）；
                                                          普通卡编号见用户消息前面的说明；步骤拍板卡用 ${hub} ask close --message <消息编号>，编号见 ${hub} graph show`,
    allowedFlags: ["message"],
    minPositionals: 0,
    maxPositionals: 1,
    positionalHint: "<卡编号>",
  }),
  cmdEntry({
    id: "ask.list",
    category: "ask",
    group: "ask",
    action: "list",
    cli: "ask list",
    summary: "列出正在等用户回答的提问/拍板卡",
    usage: `  ${hub} ask list                                            列出自己名下正在等用户回答的卡，含步骤拍板卡和已等时长`,
    allowedFlags: [],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "ask.show",
    category: "ask",
    group: "ask",
    action: "show",
    cli: "ask show",
    summary: "查看单张提问/拍板卡全文、选项和附件",
    usage: `  ${hub} ask show <卡编号>                                   查看自己名下一张卡的全文、选项、文件和状态；
                                                          步骤拍板卡用 ${hub} ask show --message <消息编号>，编号见 ${hub} ask list`,
    allowedFlags: ["message"],
    minPositionals: 0,
    maxPositionals: 1,
    positionalHint: "<卡编号>",
  }),
  cmdEntry({
    id: "trigger.add",
    category: "trigger",
    group: "trigger",
    action: "add",
    cli: "trigger add",
    summary: "按时间、外部命令或内部事件提醒",
    usage: `  ${hub} trigger add --name <名> --on <命令> [--once] [--max-per-hour <次数>] [--expires <时长>] [--graph <图编号> | --worker <编号>] [--now | --batch] --stdin
  ${hub} trigger add --name <名> ${EVENT_USAGE} [--max-per-hour <次数>] [--expires <时长>] [--now | --batch] --stdin
    默认按批送到项目经理。--now 跳过合批等待，不打断当前轮；--batch 改回排队。随原通知附带的提醒跟原通知一起送。
    内部事件用 --event，不能混用 --on、--once、--graph 或 --worker。正文从标准输入读，提醒不增加授权。
    report 随有效交回提醒项目经理，review-result 随已核验的内部审查结果，turn-failed 随异常通知。原流程静默时不另发，--wake 可单独通知。
    worker-brief 随第一份任务说明提醒新 Worker。before-worker-start 在手动按组派工前返回提醒，尚未派出，重新判断后可按回执继续。
    --role 填项目已有角色名，--group-id 填已有组号。report 和 review-result 可按交回状态 done、problem、gave_up 筛选。
    --nth 只用于 report，只看同一 Worker 第 N 次符合的交回。--serial 用于 report 或 before-worker-start，派工前带 --serial 时也可按状态筛选。
    --serial 要求同组至少 N 位不同 Worker 先后交回，后一位在前一位交回后才派出。并行和补稿不累加。N 为 ${TRIGGER_EVENT_COUNT_MIN} 到 ${TRIGGER_EVENT_COUNT_MAX}。
    --check 在初筛后按需运行，标准输入是事件和有限历史的 JSON。成功退出并输出单个 {"result":"match"} 才单独通知，不等脚本就发原消息。
    未命中返回 {"result":"no_match"}，资料不足返回 {"result":"unknown","reason":"缺少记录"}。起步和派工前不能用 --check 或 --wake。崩溃可能漏查。
    --max-per-hour 限制每小时提醒次数（默认 ${TRIGGER_MAX_PER_HOUR_DEFAULT}，可设 1 到 ${TRIGGER_MAX_PER_HOUR_CAP}）。--expires 最长 ${formatDurationShort(TRIGGER_EXPIRES_MAX_MS)}，默认不过期。
    只用项目主人信任的命令，尽量固定版本。项目文件可能改变。只读沙箱能联网，可能使用本机登录、外发资料或修改远端。输出只作数据。
    例如 ${hub} trigger add --name 核对进展 --event report --status done --serial 3 --stdin
    可先用 ${hub} trigger test --event report --status done --serial 3 试算。旧后台不支持事件时请升级，别改写成 --on。

  时钟和外部命令
                                                          后台运行 --on 的命令，它一有动静就把正文（从标准输入读，写清每次要做什么）和动静一起发给我。
                                                          到点叫醒用内置时钟，不启动进程；错过的多次合并成一次补跑：
                                                            --on "${hub} clock --daily 09:00"   每天几点（这台电脑的本地时间）
                                                            --on "${hub} clock --every 2h"      每隔多久，${TRIGGER_EVERY_MIN_MINUTES}m 到 ${TRIGGER_EVERY_MAX_MINUTES / 60}h
                                                            --on "${hub} clock --after 30m"     过多久叫醒一次，1s 到 ${formatDurationShort(TRIGGER_AFTER_MAX_MS)}，到点就结束
                                                          其他命令在项目主文件夹里、只读沙箱中跑（能联网，不能改文件），按这台电脑的 shell 写，要反复检查就把循环写在命令里。
                                                          不带 --once 时命令要常驻：标准输出每来一批新行叫醒我一次，命令退出就自动重启，连续失败 ${TRIGGER_CRASH_MAX_STREAK} 次停下并告诉我。
                                                          带 --once 时只等一次结果：命令在标准输出写出第一行，或者退出（附退出码和报错末尾），就叫醒我并结束；过程日志写到标准错误。
                                                          --max-per-hour 限制外部命令每小时最多叫醒几次（默认 ${TRIGGER_MAX_PER_HOUR_DEFAULT}，可设 1 到 ${TRIGGER_MAX_PER_HOUR_CAP}），超出的不补发，下次叫醒时告诉我略过了几行。
                                                          --expires 是最多等多久，最长 ${formatDurationShort(TRIGGER_EXPIRES_MAX_MS)}；外部命令带 --once 或挂了图、Worker 时默认 ${formatDurationShort(TRIGGER_LINK_EXPIRES_DEFAULT_MS)}，其余不过期。
                                                          --graph / --worker 把它挂到图或 Worker 上：等待期间那一项不算等我处理；图结束或 Worker 收工后它自动结束`,
    allowedFlags: ["name", "on", "now", "batch", "once", "max-per-hour", "expires", "graph", "worker", "stdin", ...TRIGGER_EVENT_FLAGS],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "trigger.list",
    category: "trigger",
    group: "trigger",
    action: "list",
    cli: "trigger list",
    summary: "列出我的触发器和最近结果",
    usage: `  ${hub} trigger list                                        我的触发器：来源、状态、下次触发和上次结果`,
    allowedFlags: [],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "trigger.test",
    category: "trigger",
    group: "trigger",
    action: "test",
    cli: "trigger test",
    summary: "用历史记录试算已保存或临时的事件条件",
    usage: `  ${hub} trigger test <编号> [--group-id <组号>]
  ${hub} trigger test ${EVENT_USAGE}
    编号与 --event 二选一。--group-id 不能与已保存的组号冲突。只试算内部条件，不保存、不运行脚本、不发提醒。历史不足时结果未知。事件参数见 ${hub} help trigger add。`,
    allowedFlags: TRIGGER_EVENT_FLAGS,
    minPositionals: 0,
    maxPositionals: 1,
    positionalHint: "<编号>",
  }),
  cmdEntry({
    id: "trigger.show",
    category: "trigger",
    group: "trigger",
    action: "show",
    cli: "trigger show",
    summary: "查看触发器全文和最近几次触发",
    usage: `  ${hub} trigger show <编号>                                  查看来源、条件、正文和最近运行结果`,
    allowedFlags: [],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<编号>",
  }),
  cmdEntry({
    id: "trigger.edit",
    category: "trigger",
    group: "trigger",
    action: "edit",
    cli: "trigger edit",
    summary: "原地修改触发器名称、条件、限制或正文",
    usage: `  ${hub} trigger edit <编号> [--name <名>] [--on <命令>] [--max-per-hour <次数>] [--expires <时长>] [--now | --batch] [--stdin]
  ${hub} trigger edit <编号> [--name <名>] [${EVENT_USAGE}] [--max-per-hour <次数>] [--expires <时长>] [--now | --batch] [--stdin]
    写 --event 会替换整组条件，保留的筛选、--wake 和 --check 也要重写。只改正文用 --stdin，原条件不变。事件与 --on 不能互转。脚本信任与联网风险见 ${hub} help trigger add。
                                                          原地修改（编号、历史记录和暂停状态不变）；至少给一项要改的，改了命令会马上按新命令重来`,
    allowedFlags: ["name", "on", "now", "batch", "max-per-hour", "expires", "stdin", ...TRIGGER_EVENT_FLAGS],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<编号>",
  }),
  cmdEntry({
    id: "trigger.pause",
    category: "trigger",
    group: "trigger",
    action: "pause",
    cli: "trigger pause",
    summary: "暂停触发器",
    usage: `  ${hub} trigger pause <编号>                                 暂停；正在跑的命令会停下`,
    allowedFlags: [],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<编号>",
  }),
  cmdEntry({
    id: "trigger.resume",
    category: "trigger",
    group: "trigger",
    action: "resume",
    cli: "trigger resume",
    summary: "恢复触发器",
    usage: `  ${hub} trigger resume <编号>                                恢复（事件从现在开始，时钟重算下一次，命令重新启动）`,
    allowedFlags: [],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<编号>",
  }),
  cmdEntry({
    id: "trigger.remove",
    category: "trigger",
    group: "trigger",
    action: "remove",
    cli: "trigger remove",
    summary: "删除触发器",
    usage: `  ${hub} trigger remove <编号>                                删除；正在跑的命令会停下，还没读的叫醒一并撤掉`,
    allowedFlags: [],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<编号>",
  }),
  cmdEntry({
    id: "router.report",
    category: "router",
    group: "router",
    action: "report",
    cli: "router report",
    summary: "向全局总助投递里程碑汇报卡",
    usage: `  ${hub} router report (--summary <摘要> | --stdin) [--pr <URL>] [--worker <编号>] [--file [标签=]路径...] [--link <标签=网址>...]
                                                          向全局总助投递里程碑汇报卡（不打断对话流）；
                                                          本机文件用 --file，--link 只放网址；${FILE_ARG_PATH_HINT}`,
    allowedFlags: ["summary", "pr", "worker", "file", "link", "stdin"],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "graph.create",
    category: "graph",
    group: "graph",
    action: "create",
    cli: "graph create",
    summary: "从 JSON 创建任务图",
    usage: `  ${hub} graph create [--title <标题>] --stdin                  从标准输入 JSON 创建任务流图（steps 不写 deps 默认串接，带 brief 自动开工；confirm: true 完成后等项目经理审）
                                                          JSON：${TASK_GRAPH_CREATE_JSON_HINT}`,
    allowedFlags: ["title", "stdin"],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "graph.show",
    category: "graph",
    group: "graph",
    action: "show",
    cli: "graph show",
    summary: "查看任务图节点、配置与产物详情",
    usage: `  ${hub} graph show [<图编号>]                                查看当前活跃任务图或指定编号任务图：每个节点的状态、厂商、模型、思考程度、执行约束、Worker 和结果（分支、提交、PR、摘要、定案）`,
    allowedFlags: [],
    minPositionals: 0,
    maxPositionals: 1,
    positionalHint: "[<图编号>]",
  }),
  cmdEntry({
    id: "graph.list",
    category: "graph",
    group: "graph",
    action: "list",
    cli: "graph list",
    summary: "列出当前项目的任务图",
    usage: `  ${hub} graph list [--all | --status active|completed|cancelled]
                                                          列出当前项目的任务图与步骤的厂商、模型和思考程度`,
    allowedFlags: ["all", "status"],
    minPositionals: 0,
    maxPositionals: 0,
  }),
  cmdEntry({
    id: "graph.patch",
    category: "graph",
    group: "graph",
    action: "patch",
    cli: "graph patch",
    summary: "从 JSON 增删改步骤或放行步骤",
    usage: `  ${hub} graph patch [<图编号>] --stdin                       从标准输入 JSON 改图。updateSteps 只改配置，waiting 步骤不会自动开工，pending 步骤等前置完成后推进。
                                                          等项目经理处理的步骤用 ${hub} worker start --node <步骤> 启动。
                                                          addSteps 新增、doneSteps 放行或 skipSteps 跳过上游后解锁的步骤，就绪且有 brief 时自动推进。
                                                          JSON：${TASK_GRAPH_PATCH_JSON_HINT}`,
    allowedFlags: ["stdin"],
    minPositionals: 0,
    maxPositionals: 1,
    positionalHint: "[<图编号>]",
  }),
  cmdEntry({
    id: "graph.done",
    category: "graph",
    group: "graph",
    action: "done",
    cli: "graph done",
    summary: "放行步骤或补记 PR/提交/摘要",
    usage: `  ${hub} graph done <节点> [--graph <图编号>] [--pr <URL>] [--commit <SHA>] [--branch <分支>] [--summary <摘要>] [--stdin]
                                                          放行：把没有 Worker 在干的步骤标完了、下游轮到（--stdin 正文是你补给下一步的话），或补记 PR 等结果；
                                                          有 Worker 在干（running）的节点会被拒绝：先 ${hub} worker end 让它收工`,
    allowedFlags: ["graph", "pr", "commit", "branch", "summary", "stdin"],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<节点>",
  }),
  cmdEntry({
    id: "graph.decide",
    category: "graph",
    group: "graph",
    action: "decide",
    cli: "graph decide",
    summary: "记录用户在对话中的口头拍板",
    usage: `  ${hub} graph decide <节点> --choice <选项> [--note <说明>] [--graph <图编号>]
                                                          记录用户在对话中的口头拍板。检查点须已有用户拍板卡；还在等项目经理审的检查点用 graph done 放行`,
    allowedFlags: ["graph", "choice", "note"],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<节点>",
  }),
  cmdEntry({
    id: "graph.skip",
    category: "graph",
    group: "graph",
    action: "skip",
    cli: "graph skip",
    summary: "跳过单个步骤并重算下游",
    usage: `  ${hub} graph skip <节点> [--reason <原因>] [--graph <图编号>]  跳过单个任务图节点（跳过也算完了，不连带跳过下游）并重算下游`,
    allowedFlags: ["graph", "reason"],
    minPositionals: 1,
    maxPositionals: 1,
    positionalHint: "<节点>",
  }),
  cmdEntry({
    id: "graph.cancel",
    category: "graph",
    group: "graph",
    action: "cancel",
    cli: "graph cancel",
    summary: "取消未完结的任务图",
    usage: `  ${hub} graph cancel [<图编号>] [--reason <原因>]             取消未完结的任务图`,
    allowedFlags: ["reason"],
    minPositionals: 0,
    maxPositionals: 1,
    positionalHint: "[<图编号>]",
  }),
  cmdEntry({
    id: "graph.finish",
    category: "graph",
    group: "graph",
    action: "finish",
    cli: "graph finish",
    summary: "全部完成后提交交付摘要结束任务图",
    usage: `  ${hub} graph finish [<图编号>] [--unmerged-ok] --stdin        所有节点完成后结束任务图，正文是交付摘要（自动同步给总助；若有未合并 PR 会在回执中注明，--unmerged-ok 为兼容保留参数）`,
    allowedFlags: ["unmerged-ok", "stdin"],
    minPositionals: 0,
    maxPositionals: 1,
    positionalHint: "[<图编号>]",
  }),
  {
    id: "self.reload",
    category: "core",
    group: "self-reload",
    cli: "self-reload",
    summary: "热重启守护进程（--build / --cancel / --status）",
    usage: `  ${hub} self-reload [--build | --cancel | --status]          ${PRODUCT_ID} 自身代码合进来后热重启守护进程：立即返回，等所有会话这一轮收尾、
                                                          全库空闲后自动重启；最多等 ${SELF_RELOAD_DRAIN_MAX_MS / 60_000} 分钟，之后不再等 Worker 轮次和系统消息（重启后自动重发），
                                                          只等你、总助正在回用户的那一轮回完就重启（回执和 ${hub} status 写明最晚几点与忙碌会话）；
                                                          --build 先在后台构建网页，失败就取消、不重启；--cancel 取消待执行的热重启；--status 只查状态不登记`,
    allowedFlags: ["build", "cancel", "status"],
    minPositionals: 0,
    maxPositionals: 0,
    roles: ["pm"],
  },
  ...TERMINAL_CLI_ENTRIES,
  ...DISPATCH_CLI_ENTRIES,
];

const CATEGORY_ORDER: readonly { key: Exclude<HubCommandCategory, "dispatch">; label: string }[] = [
  { key: "core", label: "核心" },
  { key: "project", label: "项目" },
  { key: "memory", label: "记忆" },
  { key: "worker", label: "Worker" },
  { key: "ask", label: "提问卡" },
  { key: "trigger", label: "触发器" },
  { key: "router", label: "总助汇报" },
  { key: "graph", label: "任务图（完整手册：hub help graph）" },
];

const ALL_GROUPS: readonly string[] = [...new Set(HUB_CLI_REGISTRY.map((e) => e.group))];

function actionsOfGroup(group: string): string[] {
  return HUB_CLI_REGISTRY.filter((e) => e.group === group && e.action !== undefined).map((e) => e.action!);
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

function rankCandidates(query: string, candidates: readonly string[]): string[] {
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

export function findRegistryEntry(group: string | undefined, action?: string): HubCliEntry | undefined {
  if (group === undefined) return undefined;
  if (action !== undefined && !action.startsWith("-")) {
    const exact = HUB_CLI_REGISTRY.find((e) => e.group === group && e.action === action);
    if (exact !== undefined) return exact;
  }
  return HUB_CLI_REGISTRY.find((e) => e.group === group && e.action === undefined);
}

export function isKnownActionGroup(group: string): boolean {
  return actionsOfGroup(group).length > 0;
}

export function resolveHelpTarget(argv: readonly string[]): HelpResolution | null {
  if (argv[0] === "help") {
    const tokens = argv.slice(1).filter((arg) => arg !== "--help" && arg !== "-h");
    if (tokens.length === 0) return { kind: "index" };
    if (tokens.length === 1 && tokens[0] === "--all") return { kind: "all" };
    if (tokens.length === 1 && tokens[0] === "graph") return { kind: "graph-manual" };
    if (tokens.length === 1) {
      const target = tokens[0]!;
      const entries = HUB_CLI_REGISTRY.filter((e) => e.group === target);
      if (entries.length > 0) return { kind: "entries", entries, scopeLabel: target };
      return { kind: "unknown", query: target, suggestions: suggestSubcommands(undefined, target) };
    }
    if (tokens.length === 2) {
      const [group, action] = tokens as [string, string];
      const entries = HUB_CLI_REGISTRY.filter((e) => e.group === group && e.action === action);
      if (entries.length > 0) return { kind: "entries", entries, scopeLabel: `${group} ${action}` };
      const suggestions = ALL_GROUPS.includes(group)
        ? suggestSubcommands(group, action).map((a) => `${group} ${a}`)
        : suggestSubcommands(undefined, group);
      return { kind: "unknown", query: `${group} ${action}`, suggestions };
    }
    return { kind: "unknown", query: tokens.join(" "), suggestions: [] };
  }

  if (argv[0] === "checklist") {
    if (argv.length === 2 && (argv[1] === "--help" || argv[1] === "-h")) {
      const entries = HUB_CLI_REGISTRY.filter((e) => e.group === "checklist");
      return { kind: "entries", entries, scopeLabel: "checklist" };
    }
    return null;
  }

  const end = argv.indexOf("--");
  const scan = end === -1 ? argv : argv.slice(0, end);
  if (!scan.includes("--help") && !scan.includes("-h")) return null;

  const leading: string[] = [];
  for (const token of scan) {
    if (token.startsWith("-")) break;
    leading.push(token);
  }
  if (leading.length === 0) return scan.includes("--all") ? { kind: "all" } : { kind: "index" };
  const [group, action] = leading;
  if (action !== undefined) {
    const exact = HUB_CLI_REGISTRY.filter((e) => e.group === group && e.action === action);
    if (exact.length > 0) return { kind: "entries", entries: exact, scopeLabel: `${group} ${action}` };
    const bare = HUB_CLI_REGISTRY.filter((e) => e.group === group && e.action === undefined);
    if (bare.length > 0) return { kind: "entries", entries: bare, scopeLabel: group! };
    const suggestions = ALL_GROUPS.includes(group!)
      ? suggestSubcommands(group, action).map((a) => `${group} ${a}`)
      : suggestSubcommands(undefined, group!);
    return { kind: "unknown", query: `${group} ${action}`, suggestions };
  }
  const groupEntries = HUB_CLI_REGISTRY.filter((e) => e.group === group);
  if (groupEntries.length > 0) return { kind: "entries", entries: groupEntries, scopeLabel: group! };
  return { kind: "unknown", query: group!, suggestions: suggestSubcommands(undefined, group!) };
}

export function renderEntryUsage(entry: HubCliEntry): string {
  if (!isHubCommandId(entry.id)) return entry.usage;
  const limits = hubLimitsHelpLine(entry.id);
  return limits === null ? entry.usage : `${entry.usage}\n${limits}`;
}

export function renderHelpIndex(): string {
  const lines: string[] = [
    `用法：${hub} <命令> [参数]（按组或单条查完整参数与上限：${hub} help <组> [<动作>] 或 ${hub} <命令> --help；全部展开：${hub} help --all）`,
  ];
  for (const { key, label } of CATEGORY_ORDER) {
    const entries = HUB_CLI_REGISTRY.filter((e) => e.category === key);
    if (entries.length === 0) continue;
    lines.push("", label);
    for (const entry of entries) {
      lines.push(`  ${entry.cli.padEnd(18)} ${entry.summary}`);
    }
  }
  lines.push(
    "",
    `总助调度命令：${hub} help dispatch`,
    `长文本用 --stdin（上限 ${hubLimitMaximum("stdin")}）：${STDIN_SHELL_NOTE}`,
    `令牌与 socket 由 ${hub} 从 ${ENV_HUB_TOKEN}、${ENV_HUB_SOCK} 自动读取，命令里不要写环境变量。`,
  );
  return `${lines.join("\n")}\n`;
}

export function renderScopedHelp(entries: readonly HubCliEntry[]): string {
  const body = entries.map(renderEntryUsage).join("\n");
  return `用法：\n${body}\n（按组查：${hub} help <组>；完整用法运行 ${hub} help --all）\n`;
}

export function renderFullHelp(): string {
  const standardEntries = HUB_CLI_REGISTRY.filter((e) => isHubCommandId(e.id));
  const reloadEntry = HUB_CLI_REGISTRY.find((e) => e.id === "self.reload")!;
  return `用法：
${standardEntries.map(renderEntryUsage).join("\n")}
${reloadEntry.usage}
  ${hub} help graph                                        打印任务图手册：${TASK_GRAPH_MANUAL_SUMMARY}和全部 graph 命令

长文本用 --stdin 从标准输入原样读，标准输入最多 ${hubLimitMaximum("stdin")}。下面的例子照抄时保持顶格，结束标记前不能有空格。
bash、zsh 用 heredoc（引号不能省），例如：
${hub} memory set --stdin <<'EOF'
- [rule] 新的完整记忆
EOF
${hub} worker start --title "修 X" --stdin <<'EOF'
任务说明：目标、验收标准
EOF
${hub} trigger add --name "每日汇报" --on "${hub} clock --daily 09:00" --stdin <<'EOF'
每次要做的事
EOF
PowerShell 用单引号 here-string 管道传入，先把 $OutputEncoding 设成 UTF-8（不设的话，Windows PowerShell 5.1 会把中文等非 ASCII 字符变成问号），例如：
${POWERSHELL_UTF8_PIPE}; @'
任务说明：目标、验收标准
'@ | ${hub} worker start --title "修 X" --stdin
令牌和 socket 路径由 ${hub} 自己从环境变量 ${ENV_HUB_TOKEN}、${ENV_HUB_SOCK} 读，命令里不要写变量。
`;
}

export function renamedCommandHint(group: string, action: string | undefined): string | null {
  if (group !== "persona") return null;
  return `（改名了，用 ${hub} ${action === "edit" ? "memory set" : "memory show"}）`;
}

export function suggestSubcommands(group: string | undefined, token: string): string[] {
  const pool = group === undefined ? ALL_GROUPS : actionsOfGroup(group);
  return rankCandidates(token, pool);
}

export function suggestFlags(rawFlag: string, allowedFlags: readonly string[]): string[] {
  const clean = rawFlag.replace(/^-+/u, "");
  if (clean === "") return [];
  return rankCandidates(clean, allowedFlags).map((flag) => `--${flag}`);
}

export function formatMissingActionError(group: string): string {
  const actions = actionsOfGroup(group);
  return `${hub} ${group} 需要指定子命令：${actions.join("、")}`;
}

export function formatPositionalCountError(
  cli: string,
  expected: { min: number; max: number | null; hint?: string },
  actual: number,
): string {
  const expectText =
    expected.max === null
      ? `至少 ${expected.min} 个`
      : expected.min === expected.max
        ? `${expected.min} 个`
        : `${expected.min}～${expected.max} 个`;
  const hint = expected.hint === undefined || expected.hint === "" ? "" : `（${expected.hint}）`;
  return `${hub} ${cli} 需要 ${expectText}位置参数${hint}，但收到了 ${actual} 个`;
}
