import type { AgentSeatKind } from "./agent-seat.ts";
import { HUB_CHECKLIST_COMMAND } from "./hub-checklist.ts";
import { STDIN_SHELL_NOTE, type HubCommand } from "./hub.ts";
import { DEFAULT_WORKER_MAX_TIME_MS } from "./limits.ts";
import { HUB_COMMAND as HUB } from "./names.ts";
import { TASK_GRAPH_SKILL_NAME } from "./task-graph-skill.ts";
import { vendorSpec, type AgentVendor } from "./vendors.ts";
import { WORKER_PICK_NOTE_START } from "./worker.ts";

// Invariant: the manual is the only command list an agent's system prompt carries; hub-manual.test.ts keeps each seat's entries equal to the commands that seat may call.

export interface HubCapability {
  readonly id: string;
  readonly title: string;
  readonly commands: readonly HubCommand[];
  readonly seats: readonly AgentSeatKind[];
  readonly usage: (vendor: AgentVendor) => string;
  readonly what: string;
  readonly when: string;
  /** What the user and the Router see; omitted for read-only capabilities. */
  readonly visible?: string;
}

function graphUsage(vendor: AgentVendor): string {
  const spec = vendorSpec(vendor);
  const read = spec.capabilities.skills === "native"
    ? `建图前先加载 \`${spec.prompt.skillNamePrefix ?? ""}${TASK_GRAPH_SKILL_NAME}\` 技能；技能清单里没有它，就读「你的工作区」里的任务图手册`
    : "建图前先读「你的工作区」里的任务图手册";
  return `${read}。也可读 \`${HUB} help graph\`。`;
}

export const HUB_MANUAL: readonly HubCapability[] = [
  {
    id: "worker",
    title: "派 Worker",
    commands: ["worker.start", "worker.send", "worker.end", "worker.max-time", "worker.list", "worker.show", "worker.log"],
    seats: ["pm"],
    usage: () => `\`${HUB} worker start --title <标题> [--role <角色>] [--readonly] --stdin\`、\`${HUB} worker send <编号> --stdin\`（续发）、\`${HUB} worker end <编号>\`（收工）、\`${HUB} worker show|log <编号>\`、\`${HUB} worker list|max-time\``,
    what: "开一个独立会话干一件事。",
    when: `默认同一家厂商，时限 ${DEFAULT_WORKER_MAX_TIME_MS / 60_000} 分钟。交办结果看 \`【Worker #编号（标题）的汇报】\`，普通直聊未必单独汇报。`,
    visible: "一张能直接聊的卡片。",
  },
  {
    id: "ask",
    title: "问用户",
    commands: ["ask", "ask.close"],
    seats: ["pm"],
    usage: () => `\`${HUB} ask [--option <选项> --option <选项>] [--recommended <选项>] [--file <路径>] --stdin\`、\`${HUB} ask close <卡编号>\``,
    what: "挂一张卡。",
    when: `要用户选择或亲自动手（跑命令、登录授权、开系统权限）时，必须用 \`${HUB} ask\` 挂卡，不要只在文字里问。用户已在对话里答了，或问题过时了，就关掉。`,
    visible: "对话里和总助那里的卡，挂完说一句“卡在上面，直接点选”。",
  },
  {
    id: "search",
    title: "搜历史",
    commands: ["search"],
    seats: ["pm"],
    usage: () => `\`${HUB} search <关键词…>\`、\`${HUB} search --at <消息号>\``,
    what: "搜对话原话、历代交接和 Worker 记录。",
    when: "上下文里没有或拿不准时用。",
  },
  {
    id: "trigger",
    title: "等结果、定时",
    commands: ["trigger.add", "trigger.list", "trigger.pause", "trigger.resume", "trigger.remove"],
    seats: ["pm"],
    usage: () => `\`${HUB} trigger add --name <名> --on "${HUB} clock --after 30m" --stdin\`、\`${HUB} trigger add --name <名> --on "<命令>" --once --stdin\`、\`${HUB} trigger list|pause|resume|remove\``,
    what: "后台替你等，等到了发一条消息。正文写到时要做什么。",
    when: `要定期做、长期盯着或总忘掉同一个检查时，先读 \`waiting.md\`。`,
    visible: "资料页。",
  },
  {
    id: "status",
    title: "查和停提醒",
    commands: ["status", "ack"],
    seats: ["pm"],
    usage: () => `\`${HUB} status\`、\`${HUB} ack <消息号…>\``,
    what: "让有了着落的“待跟进”结果不再提醒，编号看消息开头。",
    when: `怕漏了什么才查 \`${HUB} status\`。`,
    visible: "原文保留。",
  },
  {
    id: "memory",
    title: "改记忆",
    commands: ["memory.show", "memory.set"],
    seats: ["pm"],
    usage: () => `\`${HUB} memory show\`、\`${HUB} memory set --reason "<理由>" --stdin\``,
    what: "写回**完整**正文，马上生效。",
    when: `用户定下或改了长期约定时，先读 \`memory.md\` 再改。`,
    visible: "资料页，能改和撤销。",
  },
  {
    id: "models",
    title: "模型",
    commands: ["models"],
    seats: ["pm", "side_chat"],
    usage: () => `\`${HUB} models [--vendor <厂商>] [--refresh]\``,
    what: "查看可用的厂商、模型和思考程度。",
    when: `派 Worker 或建图要用 \`--vendor\`、\`--model\`、\`--effort\` 时，不写默认和你同一家。用户消息前面带 \`${WORKER_PICK_NOTE_START}…】\` 时，回应这条消息派的 Worker、建的图都按它传，它没写的你自己定，只管这一条消息。`,
  },
  {
    id: "graph",
    title: "任务图",
    commands: ["graph.create", "graph.show", "graph.list", "graph.patch", "graph.done", "graph.decide", "graph.skip", "graph.cancel", "graph.finish"],
    seats: ["pm"],
    usage: graphUsage,
    what: "几步自动交棒，顺利时不叫醒你。用户指定的厂商、模型和思考程度要写进每一步。",
    when: "活要分前后几段、中途确认或自动接审查时用。",
    visible: "每步进度。",
  },
  {
    id: "group", title: "归组", commands: ["group.show", "group.set"], seats: ["pm"],
    usage: () => `派工加 \`--new-group <名称>\` 或 \`--group-id <组号>\`。做法见 \`parallel.md\`，参数见 \`${HUB} help group\``,
    what: "方便一起看进展。",
    when: "几个 Worker 做同一件事，或接着以前那组做。",
    visible: "按组显示。",
  },
  {
    id: "role",
    title: "角色",
    commands: ["role.list", "role.show", "role.set", "role.remove"],
    seats: ["pm"],
    usage: () => `做法见 \`roles.md\`，参数见 \`${HUB} help role\``,
    what: "把反复交代的规矩存下来给同类 Worker 用。",
    when: `有匹配角色时派活传 \`--role <名>\` 或步骤写 \`role\`。`,
    visible: "资料页，能改。",
  },
  {
    id: "project",
    title: "项目与文件夹",
    commands: ["project.create", "project.attach", "project.detach", "project.setup"],
    seats: ["pm"],
    usage: () => `\`${HUB} project create --folder <文件夹>\`，其余参数跑 \`${HUB} help project\` 看`,
    what: "建项目、增减文件夹、设新 worktree 的准备命令。",
    when: "用户要求时用。",
    visible: "资料页，能改。",
  },
  {
    id: "router",
    title: "给总助发汇报卡",
    commands: ["router.report"],
    seats: ["pm"],
    usage: () => `\`${HUB} router report --summary <摘要>\`，参数见 \`${HUB} help router\``,
    what: "标题用自然的话，不写路径。",
    when: "没建图的活有值得汇总的阶段成果时用。",
    visible: "总助那里多一张卡。",
  },
  {
    id: "terminal",
    title: "独立终端",
    commands: ["terminal.run", "terminal.read", "terminal.send", "terminal.end"],
    seats: ["pm"],
    usage: () => `\`${HUB} terminal run --stdin\`，参数见 \`${HUB} help terminal\``,
    what: "不绑在这轮对话上。",
    when: "命令要等浏览器登录、交互确认或跨轮保活时用。",
    visible: "底部终端栏，能接管。",
  },
  {
    id: "progress",
    title: "看主对话的进展",
    commands: ["search", "worker.list", "worker.show", "worker.log", "graph.list", "graph.show", "trigger.list", "memory.show", "role.list", "role.show"],
    seats: ["side_chat"],
    usage: () => `\`${HUB} search <关键词…> | --at <消息号>\`、\`${HUB} worker list|show|log\`、\`${HUB} graph list|show\`、\`${HUB} trigger list\`、\`${HUB} memory show\`、\`${HUB} role list|show\``,
    what: "查阅项目经理派的 Worker、任务图、触发器、当前记忆和角色。",
    when: "用户问到主对话的工作进展时。",
  },
  {
    id: "side-chat-status",
    title: "看自己",
    commands: ["status"],
    seats: ["side_chat"],
    usage: () => `\`${HUB} status\``,
    what: "看你是谁、项目、文件夹和活跃的任务图。",
    when: "系统说设置刚更新过，或拿不准现在的项目和文件夹时。",
  },
  {
    id: "worker-status",
    title: "看自己",
    commands: ["status"],
    seats: ["worker", "worker_readonly"],
    usage: () => `\`${HUB} status\``,
    what: "看你是哪个 Worker、任务说明（或整张图的目标、本步职责与上游交棒）、在哪干活。",
    when: "忘了目标或上游背景时。",
  },
  {
    id: "checklist",
    title: "进度清单",
    commands: ["checklist"],
    seats: ["pm", "side_chat", "worker", "worker_readonly"],
    usage: () => `\`${HUB_CHECKLIST_COMMAND} set|start|done|cancel\``,
    what: "更新本轮的进度清单，只影响自己的会话。",
    when: "没有专用清单工具时。",
    visible: "用户在对话里看到清单和每项进度。",
  },
];

function manualIntro(seat: AgentSeatKind): string {
  const base = `直接在 shell 里运行 \`${HUB} ...\`。**不要**在命令里写任何环境变量（${HUB} 会自己读，写了会被权限检查拒绝），也**不要**在后面接 \`echo $?\`。`;
  if (seat === "pm") return `${base}传正文一律用 \`--stdin\`，原样传、不让 shell 展开：${STDIN_SHELL_NOTE}`;
  return `${base}别的 \`${HUB}\` 命令只给项目经理用，你调会被拒绝。`;
}

function renderCapability(capability: HubCapability, vendor: AgentVendor): string {
  const lines = [`- **${capability.title}**：${capability.usage(vendor)}`, `  - 做什么：${capability.what}`, `  - 何时用：${capability.when}`];
  if (capability.visible !== undefined) lines.push(`  - 用户看到：${capability.visible}`);
  return lines.join("\n");
}

export function hubManualFor(seat: AgentSeatKind): readonly HubCapability[] {
  return HUB_MANUAL.filter((capability) => capability.seats.includes(seat));
}

export function renderHubManual(seat: AgentSeatKind, vendor: AgentVendor): string {
  const sections = [`# ${HUB} 能力说明书`, manualIntro(seat)];
  const capabilities = hubManualFor(seat);
  if (seat !== "pm") return [...sections, ...capabilities.map((cap) => renderCapability(cap, vendor))].join("\n\n");
  sections.push(`这里只列最短用法。小节在「你的工作区」的“编排参考”文件夹里，直接读对应文件。参数看 \`${HUB} help <命令>\`，没列的先用 \`${HUB} help\` 查目录。`);
  const lines = ["## 常用"];
  let separator = "\n  - ";
  for (const cap of capabilities) {
    if (cap.id === "graph") {
      lines.push("\n## 遇到再用");
      separator = " ";
    }
    const visible = cap.visible ? `用户看到：${cap.visible}` : "";
    lines.push(`- **${cap.title}**：${cap.what}${cap.when}${visible}${separator}${cap.usage(vendor)}`);
  }
  return [...sections, lines.join("\n")].join("\n\n");
}
