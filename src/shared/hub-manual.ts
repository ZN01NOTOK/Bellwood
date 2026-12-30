import type { HubCommand } from "./hub.ts";
import type { AgentSeatKind } from "./agent-seat.ts";
import { HUB_CHECKLIST_COMMAND } from "./hub-checklist.ts";
import { HUB_COMMAND as HUB } from "./names.ts";
import type { AgentVendor } from "./vendors.ts";
import { WORKER_PICK_NOTE_START } from "./worker.ts";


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

export const HUB_MANUAL: readonly HubCapability[] = [
  {
    id: "models",
    title: "模型",
    commands: ["models"],
    seats: ["side_chat"],
    usage: () => `\`${HUB} models [--vendor <厂商>] [--refresh]\``,
    what: "查看可用的厂商、模型和思考程度。",
    when: `派 Worker 或建图要用 \`--vendor\`、\`--model\`、\`--effort\` 时，不写默认和你同一家。用户消息前面带 \`${WORKER_PICK_NOTE_START}…】\` 时，回应这条消息派的 Worker、建的图都按它传，它没写的你自己定，只管这一条消息。`,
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
    seats: ["side_chat", "worker", "worker_readonly"],
    usage: () => `\`${HUB_CHECKLIST_COMMAND} set|start|done|cancel\``,
    what: "更新本轮的进度清单，只影响自己的会话。",
    when: "没有专用清单工具时。",
    visible: "用户在对话里看到清单和每项进度。",
  },
];

function manualIntro(): string {
  const base = `直接在 shell 里运行 \`${HUB} ...\`。**不要**在命令里写任何环境变量（${HUB} 会自己读，写了会被权限检查拒绝），也**不要**在后面接 \`echo $?\`。`;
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
  if (seat === "pm") return "";
  return [`# ${HUB} 能力说明书`, manualIntro(), ...hubManualFor(seat).map((capability) => renderCapability(capability, vendor))].join("\n\n");
}
