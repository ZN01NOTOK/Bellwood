import type { WorkerProgress } from "./checklist.ts";
import type { StartProtection, EndProtection } from "./worker-protection.ts";
import type { GroupStart, GroupEdit, GroupQuery, GroupReceipt, GroupPage, WorkCapabilities } from "./task-groups.ts";
import type { WorkerQueueState } from "./worker-queue.ts";
import type {
  AgentRole,
  ConversationId,
  MessageId,
  PersonaChange,
  PmId,
  Project,
  ProjectFolder,
  ProjectId,
  RouterItemId,
  SessionId,
  TaskGraph,
  TaskGraphId,
  TaskGraphStatus,
  TaskNode,
  TaskNodeKey,
  WorkerRecord,
  WorkerId,
  WorkerKind,
} from "./domain.ts";
import { SIDE_CHAT_HUB_COMMANDS } from "./side-chat.ts";
import type { HubFileArg } from "./deliverables.ts";
import type { HubCapsArgs, HubCapsData } from "./hub-caps.ts";
import type { HubChecklistRequest } from "./hub-checklist.ts";
import type { WorkerCapabilityMode } from "./pm-capabilities.ts";
import type { RouterItem, RouterReportLink } from "./router.ts";
import { hubLimitMaximum } from "./hub-limits.ts";
import type { SelfReloadStatus } from "./api.ts";
import type { AskDetail, PendingAsk } from "./pending-asks.ts";
import type { TriggerEventInput, TriggerEventTestArgs, TriggerEventTestResult } from "./trigger-event.ts";
import type { TriggerId, TriggerRecord, TriggerRunSummary } from "./trigger.ts";
import type { AgentVendor, VendorAvailability } from "./vendors.ts";
import { API_ERRORS } from "./errors.ts";
import { LEDGER_ERROR_HTTP_STATUS } from "./ledger.ts";
import { HUB_COMMAND } from "./names.ts";
import type { LedgerErrorCode } from "./ledger.ts";
import type { MemoryFinding } from "./memory-audit.ts";
import type { RemoveWorkerRoleResult, SetWorkerRoleResult, WorkerRoleDetail, WorkerRoleView } from "./worker-roles.ts";

export { ENV_HUB_SESSION_GRANT, ENV_HUB_SOCK, ENV_HUB_TOKEN } from "./hub-env.ts";

// Windows PowerShell 5.1 pipes text to native programs as ASCII unless $OutputEncoding says otherwise, so CJK arrives as "?".
export const POWERSHELL_UTF8_PIPE = "$OutputEncoding = [Text.UTF8Encoding]::new($false)";

export const STDIN_SHELL_NOTE = `bash、zsh 用 \`--stdin <<'EOF'\`（引号不能省）；PowerShell 用单引号 here-string 管道传入：第一行写 \`${POWERSHELL_UTF8_PIPE}; @'\`（不设编码的话，Windows PowerShell 5.1 会把中文等非 ASCII 字符变成问号），正文另起行，最后一行顶格写 \`'@ | ${HUB_COMMAND} … --stdin\`。`;

export const HUB_COMMANDS = [
  "status",
  "ack",
  "resume",
  "checklist",
  "search",
  "project.create",
  "project.attach",
  "project.detach",
  "project.setup",
  "memory.show",
  "memory.set",
  "role.list",
  "role.show",
  "role.set",
  "role.remove",
  "group.set", "group.show",
  "worker.start",
  "worker.send",
  "worker.max-time",
  "worker.end",
  "worker.list",
  "worker.show",
  "worker.log",
  "models",
  "caps",
  "ask",
  "ask.close",
  "ask.list",
  "ask.show",
  "trigger.add",
  "trigger.list",
  "trigger.show",
  "trigger.test",
  "trigger.edit",
  "trigger.pause",
  "trigger.resume",
  "trigger.remove",
  "router.report",
  "graph.create",
  "graph.show",
  "graph.list",
  "graph.patch",
  "graph.done",
  "graph.decide",
  "graph.skip",
  "graph.cancel",
  "graph.finish",
  "terminal.run",
  "terminal.read",
  "terminal.send",
  "terminal.end",
] as const;
export type HubCommand = (typeof HUB_COMMANDS)[number];

export const TERMINAL_HUB_KEYS = ["enter", "ctrl-c", "ctrl-d", "esc", "tab", "up", "down"] as const;
export type TerminalHubKey = (typeof TERMINAL_HUB_KEYS)[number];

export const HUB_COMMAND_ROLES: Readonly<Record<HubCommand, readonly AgentRole[]>> = {
  status: ["pm", "worker"],
  ack: ["pm"],
  resume: ["pm"],
  checklist: ["pm", "worker"],
  search: ["pm"],
  "project.create": ["pm"],
  "project.attach": ["pm"],
  "project.detach": ["pm"],
  "project.setup": ["pm"],
  "memory.show": ["pm"],
  "memory.set": ["pm"],
  "role.list": ["pm"],
  "role.show": ["pm"],
  "role.set": ["pm"],
  "role.remove": ["pm"],
  "group.set": ["pm"], "group.show": ["pm"],
  "worker.start": ["pm"],
  "worker.send": ["pm"],
  "worker.max-time": ["pm"],
  "worker.end": ["pm"],
  "worker.list": ["pm"],
  "worker.show": ["pm"],
  "worker.log": ["pm"],
  models: ["pm"],
  caps: ["pm"],
  ask: ["pm"],
  "ask.close": ["pm"],
  "ask.list": ["pm"],
  "ask.show": ["pm"],
  "trigger.add": ["pm"],
  "trigger.list": ["pm"],
  "trigger.show": ["pm"],
  "trigger.test": ["pm"],
  "trigger.edit": ["pm"],
  "trigger.pause": ["pm"],
  "trigger.resume": ["pm"],
  "trigger.remove": ["pm"],
  "router.report": ["pm"],
  "graph.create": ["pm"],
  "graph.show": ["pm"],
  "graph.list": ["pm"],
  "graph.patch": ["pm"],
  "graph.done": ["pm"],
  "graph.decide": ["pm"],
  "graph.skip": ["pm"],
  "graph.cancel": ["pm"],
  "graph.finish": ["pm"],
  "terminal.run": ["pm"],
  "terminal.read": ["pm"],
  "terminal.send": ["pm"],
  "terminal.end": ["pm"],
};

/**
 * Commands documented in `hub help` but not in the system prompt, so adding them never changes a live session's cached prefix.
 * Each value is the hint printed in the output where the PM needs that command; the producer of that output must print it verbatim.
 */
export const HUB_HELP_ONLY_COMMANDS = {
  resume: `用户明确说继续后，运行 ${HUB_COMMAND} resume`,
  caps: `查看可用外接能力：${HUB_COMMAND} caps`,
  "ask.list": `看全部在等用户的卡：${HUB_COMMAND} ask list`,
  "ask.show": `看全文：${HUB_COMMAND} ask show <编号>`,
  "trigger.show": `看全文和最近几次触发：${HUB_COMMAND} trigger show <编号>`,
  "trigger.test": `试算历史匹配情况：${HUB_COMMAND} trigger test <编号>`,
  "trigger.edit": `原地修改用 ${HUB_COMMAND} trigger edit <编号>，改正文加 --stdin，替换整组事件条件加 --event，参数见 ${HUB_COMMAND} help trigger edit`,
} as const satisfies Partial<Record<HubCommand, string>>;

export type HubHelpOnlyCommand = keyof typeof HUB_HELP_ONLY_COMMANDS;

export function hubCommandAllowed(role: AgentRole, command: HubCommand, workerKind: WorkerKind = "task"): boolean {
  if (role === "worker" && workerKind === "side_chat") return SIDE_CHAT_HUB_COMMANDS.includes(command);
  return HUB_COMMAND_ROLES[command].includes(role);
}

export const SELF_RELOAD_AGENT_PATH = "/v1/self.reload";
export const SELF_RELOAD_UNSUPPORTED_MESSAGE = "这台守护进程不是由 Bellwood 应用或 systemd 拉起的，退出后没人自动重启，不能热重启；请手动重启";

export function hubPath(command: HubCommand): string {
  return `/v1/${command}`;
}

export const SEARCH_SCOPES = ["all", "user", "chat", "workers"] as const;
export type SearchScope = (typeof SEARCH_SCOPES)[number];

export interface HubArgsMap {
  status: { after?: MessageId };
  ack: { messageIds: MessageId[] };
  resume: { stopId: MessageId };
  checklist: HubChecklistRequest;
  search:
    | { keywords: string[]; scope?: SearchScope; limit?: number }
    | { at: MessageId; around?: number; answer?: boolean; end?: MessageId }
    | { scope: "user" | "chat"; after?: MessageId; limit?: number }
    | { cursor: string };
  "project.create": { folder: string; name?: string; description?: string };
  "project.attach": { folder: string };
  "project.detach": { folder: string };
  "project.setup": { command: string | null };
  "memory.show": Record<string, never>;
  "memory.set": { text: string; reason?: string };
  "role.list": Record<string, never>;
  "role.show": { name: string };
  "role.set": { name: string; summary?: string; text: string; reason: string };
  "role.remove": { name: string; reason: string };
  "group.set": GroupEdit;
  "group.show": GroupQuery;
  "worker.start": GroupStart & StartProtection & {
    confirmStart?: string;
    queue?: string;
    group?: string;
    title?: string;
    task?: string;
    role?: string;
    vendor?: AgentVendor;
    model?: string;
    effort?: string | null;
    maxTimeMs?: number;
    readonly?: boolean;
    caps?: WorkerCapabilityMode;
    allow?: string[];
    noWorktree?: boolean;
    noOuterSandbox?: boolean;
    node?: TaskNodeKey;
    graphId?: TaskGraphId;
  };
  "worker.send": { requestId?: string; turnId?: number; workerId: WorkerId; text: string; maxTimeMs?: number; resume?: MessageId };
  "worker.max-time": { workerId: WorkerId; maxTimeMs: number };
  "worker.end": EndProtection & { turnId?: number; workerId: WorkerId };
  "worker.list": { vendor?: AgentVendor; role?: string };
  "worker.show": { workerId: WorkerId; workspace?: true; task?: boolean; report?: number | "latest" };
  "worker.log": { workerId: WorkerId; last?: number; stats?: boolean };
  models: { vendor?: AgentVendor; refresh?: boolean };
  caps: HubCapsArgs;
  ask: {
    text: string;
    options?: string[];
    recommended?: string;
    node?: TaskNodeKey;
    graphId?: TaskGraphId;
    replaceItemId?: RouterItemId;
    files?: HubFileArg[];
  };
  "ask.close": { itemId: RouterItemId } | { messageId: MessageId };
  "ask.list": Record<string, never>;
  "ask.show": { itemId: RouterItemId } | { messageId: MessageId };
  "trigger.add": {
    name: string;
    on?: string;
    event?: TriggerEventInput;
    body: string;
    once?: boolean;
    immediate?: boolean;
    maxPerHour?: number;
    expiresMs?: number;
    graphId?: TaskGraphId;
    workerId?: WorkerId;
  };
  "trigger.list": Record<string, never>;
  "trigger.show": { triggerId: TriggerId };
  "trigger.test": TriggerEventTestArgs;
  "trigger.edit": { triggerId: TriggerId; immediate?: boolean; event?: TriggerEventInput; name?: string; on?: string; body?: string; maxPerHour?: number; expiresMs?: number };
  "trigger.pause": { triggerId: TriggerId };
  "trigger.resume": { triggerId: TriggerId };
  "trigger.remove": { triggerId: TriggerId };
  "router.report": {
    summary: string;
    links?: RouterReportLink[];
    files?: HubFileArg[];
  };
  "graph.create": {
    title?: string;
    specJson: string;
  };
  "graph.show": {
    graphId?: TaskGraphId;
  };
  "graph.list": {
    all?: boolean;
    status?: TaskGraphStatus;
  };
  "graph.patch": {
    graphId?: TaskGraphId;
    specJson: string;
  };
  "graph.done": {
    nodeKey: TaskNodeKey;
    graphId?: TaskGraphId;
    prUrl?: string;
    commit?: string;
    branch?: string;
    summary?: string;
    note?: string;
  };
  "graph.decide": {
    nodeKey: TaskNodeKey;
    graphId?: TaskGraphId;
    choice: string;
    note?: string;
  };
  "graph.skip": {
    nodeKey: TaskNodeKey;
    graphId?: TaskGraphId;
    reason?: string;
  };
  "graph.cancel": {
    graphId?: TaskGraphId;
    reason?: string;
  };
  "graph.finish": {
    graphId?: TaskGraphId;
    unmergedOk?: boolean;
    summary: string;
  };
  "terminal.run": {
    command: string;
    folder?: string;
    waitMs?: number;
  };
  "terminal.read": {
    lines?: number;
    waitMs?: number;
  };
  "terminal.send": {
    text?: string;
    key?: TerminalHubKey;
    waitMs?: number;
  };
  "terminal.end": Record<string, never>;
}

export interface CreateTaskGraphNodeInput {
  key: TaskNodeKey;
  title: string;
  brief?: string;
  role?: string;
  vendor?: AgentVendor;
  model?: string;
  effort?: string;
  maxTime?: string | number;
  readonly?: boolean;
  noOuterSandbox?: boolean;
  caps?: WorkerCapabilityMode;
  allow?: string[];
  confirm?: boolean;
  review?: boolean;
  base?: string;
  slot?: string;
  deps?: TaskNodeKey[];
}

export type CreateTaskGraphStepInput = CreateTaskGraphNodeInput;

export interface CreateTaskGraphEdgeInput {
  from: TaskNodeKey;
  to: TaskNodeKey;
}

export interface CreateTaskGraphSpecInput {
  title?: string;
  goal?: string;
  originMsgId?: MessageId;
  steps?: CreateTaskGraphStepInput[];
  nodes?: CreateTaskGraphNodeInput[];
  edges?: CreateTaskGraphEdgeInput[];
}

export interface PatchTaskGraphNodeInput {
  key: TaskNodeKey;
  title?: string;
  brief?: string | null;
  role?: string | null;
  vendor?: AgentVendor | null;
  model?: string | null;
  effort?: string | null;
  maxTime?: string | number | null;
  readonly?: boolean;
  noOuterSandbox?: boolean;
  caps?: WorkerCapabilityMode | null;
  allow?: string[];
  confirm?: boolean;
  review?: boolean;
  base?: string | null;
  slot?: string | null;
  deps?: TaskNodeKey[];
}

export type PatchTaskGraphStepInput = PatchTaskGraphNodeInput;

export interface PatchTaskGraphSpecInput {
  title?: string;
  goal?: string | null;
  addSteps?: CreateTaskGraphStepInput[];
  updateSteps?: PatchTaskGraphStepInput[];
  removeSteps?: TaskNodeKey[];
  skipSteps?: TaskNodeKey[];
  doneSteps?: TaskNodeKey[];
  addNodes?: CreateTaskGraphNodeInput[];
  updateNodes?: PatchTaskGraphNodeInput[];
  removeNodes?: TaskNodeKey[];
  skipNodes?: TaskNodeKey[];
  addEdges?: CreateTaskGraphEdgeInput[];
  removeEdges?: CreateTaskGraphEdgeInput[];
}

export const ASK_CARD_WHERE = "卡片显示在对话里，用户直接在卡上点选；没回答时右栏和总助也会列出，回答后自动移走";
export const ASK_CARD_TELL_USER = "跟用户说“卡在上面，直接点选”，别让用户去右栏找";

const EXAMPLE_BRIEF = `…（最多 ${hubLimitMaximum("step.brief")}）`;
export const TASK_GRAPH_CREATE_JSON_HINT =
  `{"title":"…","goal":"…","steps":[{"key":"step1","title":"…","brief":"${EXAMPLE_BRIEF}"},{"key":"step2","title":"…","brief":"${EXAMPLE_BRIEF}"}]}`;

export const TASK_GRAPH_PATCH_JSON_HINT =
  `{"goal":"…","addSteps":[{"key":"step3","title":"…","brief":"${EXAMPLE_BRIEF}","deps":["step2"]}],"updateSteps":[{"key":"step2","brief":"${EXAMPLE_BRIEF}"}],"removeSteps":["old"],"skipSteps":["optional"],"doneSteps":[]}`;

export type HubArgs<C extends HubCommand> = HubArgsMap[C];

export interface ProjectCard {
  id: ProjectId;
  name: string;
  description: string | null;
  mainFolder: string;
  otherFolders: string[];
}

export interface PmActiveGraphSummary {
  id: TaskGraphId;
  title: string;
  totalNodes: number;
  doneCount: number;
  runningCount: number;
  waitingPmCount: number;
  waitingUserCount: number;
  readyToFinish: boolean;
}

interface PmHubStatus {
  turnId?: number | null;
  workCapabilities?: WorkCapabilities;
  role: "pm";
  pm: { id: PmId; name: string };
  sessionId: SessionId;
  conversationId: ConversationId;
  project: ProjectCard | null;
  setupCommand: string | null;
  activeTaskGraphs?: PmActiveGraphSummary[];
  selfReload?: SelfReloadStatus;
}

export interface WorkerHubStatusUpstream {
  key: TaskNodeKey;
  title: string;
  skipped: boolean;
  summary: string | null;
  branch: string | null;
  prUrl: string | null;
  reportFile: string | null;
}

export interface WorkerHubStatus {
  role: "worker";
  pm: { id: PmId; name: string };
  sessionId: SessionId;
  conversationId: ConversationId;
  worker: WorkerRecord;
  project: ProjectCard | null;
  taskGraph?: {
    id: TaskGraphId;
    title: string;
    goal: string | null;
    stepKey: TaskNodeKey;
    stepTitle: string;
    stepIndex: number;
    totalSteps: number;
    brief: string | null;
    upstream: WorkerHubStatusUpstream[];
  };
}

export type HubSearchHit =
  | {
      kind: "message";
      label?: string;
      answer?: true;
      messageId: MessageId;
      where: "user" | "pm" | "handover";
      createdAt: number;
      snippet: string;
    }
  | {
      kind: "worker";
      workerId: WorkerId;
      title: string;
      status: string;
      where: "title" | "task" | "report" | "direct";
      messageId?: MessageId;
      report?: number;
      createdAt: number;
      snippet: string;
    };

export interface HubSearchAtEntry {
  offsetBytes?: number;
  answer?: boolean;
  label?: string;
  messageId: MessageId;
  where: "user" | "pm" | "handover";
  createdAt: number;
  text: string;
  target?: boolean;
  truncated?: boolean;
}

export interface WorkerLogStep {
  at: number;
  kind: "tool" | "thinking" | "text" | "turn_ended";
  text: string;
}

export interface WorkerPr {
  number: number;
  state: string;
  url: string;
}

export type WorkerPrProbeResult = WorkerPr | { unavailable: string } | null;

export interface HubModelQuota {
  status: "limited" | "auth_failed";
  source: "observed" | "fetched" | "rate_limit";
  bucket: string;
  resetsAt: number | null;
  observedAt: number;
  reason: string | null;
}

export interface HubBucketQuota {
  bucket: string;
  status: "ok" | "limited" | "auth_failed";
  source: "observed" | "fetched" | "rate_limit";
  resetsAt: number | null;
  observedAt: number;
  reason: string | null;
  windows?: readonly HubVendorQuotaWindow[];
}

export interface HubModelEntry {
  id: string;
  label: string;
  efforts: string[];
  quota?: HubModelQuota;
}

export interface HubVendorQuotaWindow {
  id: string;
  label: string;
  utilization: number;
  resetsAt: number | null;
}

export interface HubVendorQuota {
  status: "ok" | "partial" | "limited" | "auth_failed";
  source: "observed" | "fetched" | "rate_limit";
  resetsAt: number | null;
  observedAt: number;
  reason: string | null;
  windows?: readonly HubVendorQuotaWindow[];
  buckets?: readonly HubBucketQuota[];
}

export interface HubVendorModels {
  vendor: AgentVendor;
  label: string;
  source: "vendor" | "bundled";
  availability: VendorAvailability;
  quota?: HubVendorQuota;
  defaultModel: string | null;
  defaultModelId: string | null;
  defaultEffort: string | null;
  defaultEfforts: string[];
  efforts: string[];
  effortLabels?: Record<string, string>;
  models: HubModelEntry[];
}

export type WorkerQueryResult = WorkerRecord & { progress?: WorkerProgress };

interface HubDataMap {
  ack: { messageIds: MessageId[] };
  resume: { stopId: MessageId };
  status: PmHubStatus | WorkerHubStatus;
  checklist: null;
  search:
    | { mode: "search"; scope: SearchScope; total: number; truncated: boolean; hits: HubSearchHit[]; cursor?: string; counts: number[]; direct: number; literalOnly?: true }
    | { mode: "at"; messageId: MessageId; truncated: boolean; entries: HubSearchAtEntry[]; cursor?: string }
    | { mode: "browse"; truncated: boolean; entries: HubSearchAtEntry[]; cursor?: string };
  "project.create": { project: Project; mainFolder: ProjectFolder };
  "project.attach": { project: Project; folder: ProjectFolder };
  "project.detach": { project: Project; folder: ProjectFolder };
  "project.setup": { project: Project; setupCommand: string | null };
  "memory.show": { text: string; findings?: readonly MemoryFinding[] };
  "memory.set": { change: PersonaChange | null };
  "role.list": { roles: WorkerRoleView[] };
  "role.show": { role: WorkerRoleDetail };
  "role.set": SetWorkerRoleResult;
  "role.remove": RemoveWorkerRoleResult;
  "group.set": GroupReceipt;
  "group.show": GroupPage;
  "worker.start": { worker: WorkerRecord; queue?: WorkerQueueState; dispatch?: { groupId: number; workerId: number; included: number[]; requestId: string; replayed: boolean } };
  "worker.send": { worker: WorkerRecord; messageId: MessageId };
  "worker.max-time": { worker: WorkerRecord; maxTimeMs: number };
  "worker.end": { worker: WorkerRecord };
  "worker.list": { workers: WorkerQueryResult[] };
  "worker.show": { worker: WorkerQueryResult; deliverables?: import("./deliverables.ts").Deliverable[]; prUrl?: string; queue?: WorkerQueueState; review?: import("./review.ts").ReviewStart };
  "worker.log": { worker: WorkerRecord; steps: WorkerLogStep[] };
  models: { vendors: HubVendorModels[] };
  caps: HubCapsData;
  ask: { messageId: MessageId; graph?: TaskGraph; item?: RouterItem };
  "ask.close": { item: RouterItem } | { messageId: MessageId };
  "ask.list": { asks: PendingAsk[] };
  "ask.show": { ask: AskDetail };
  "trigger.add": { trigger: TriggerRecord };
  "trigger.list": { triggers: TriggerRecord[] };
  "trigger.show": { trigger: TriggerRecord; runs: TriggerRunSummary[] };
  "trigger.test": TriggerEventTestResult;
  "trigger.edit": { trigger: TriggerRecord };
  "trigger.pause": { trigger: TriggerRecord };
  "trigger.resume": { trigger: TriggerRecord };
  "trigger.remove": { trigger: TriggerRecord };
  "router.report": { item: RouterItem };
  "graph.create": { graph: TaskGraph };
  "graph.show": { graph: TaskGraph };
  "graph.list": { graphs: TaskGraph[] };
  "graph.patch": { graph: TaskGraph };
  "graph.done": { graph: TaskGraph };
  "graph.decide": { graph: TaskGraph };
  "graph.skip": { graph: TaskGraph };
  "graph.cancel": { graph: TaskGraph };
  "graph.finish": { graph: TaskGraph; reportItem: RouterItem };
  "terminal.run": { terminal: import("./terminal.ts").TerminalSessionSummary; reused: boolean; output: string };
  "terminal.read": { terminal: import("./terminal.ts").TerminalSessionSummary; output: string };
  "terminal.send": { terminal: import("./terminal.ts").TerminalSessionSummary; output: string };
  "terminal.end": { ended: boolean };
}

export type HubData<C extends HubCommand> = HubDataMap[C];

/** A step that `worker start --node` put in line for its slot instead of starting a Worker. */
export interface StepSlotQueueReceipt extends NonNullable<TaskNode["slotQueue"]> {
  graphId: TaskGraphId;
  nodeKey: TaskNodeKey;
  slot: string;
}

export interface HubResult<C extends HubCommand> {
  text: string;
  data: HubData<C>;
}

/**
 * `worker start --node` on a step whose slot is held puts the step in line instead of starting a Worker.
 * Callers that read `data.worker` from a `--node` start must check for null.
 */
export interface WorkerStartQueuedResult {
  text: string;
  data: { worker: null; slotQueue: StepSlotQueueReceipt };
}

export type HubErrorCode = LedgerErrorCode | "unauthorized" | "internal" | "shutting_down";

export const HUB_ERROR_HTTP_STATUS: Readonly<Record<HubErrorCode, number>> = {
  ...LEDGER_ERROR_HTTP_STATUS,
  unauthorized: API_ERRORS.unauthorized.status,
  internal: API_ERRORS.internal.status,
  shutting_down: API_ERRORS.shutting_down.status,
};

export type HubResponse<C extends HubCommand = HubCommand> =
  | { ok: true; text: string; data: HubData<C> }
  | { ok: false; code: HubErrorCode; message: string };

export const HUB_EXIT = { ok: 0, rejected: 1, usage: 2, unreachable: 3, internal: 4 } as const;

export const HUB_TOKEN_BYTES = 32;

// issue() must return the existing token: prepareLaunch runs repeatedly and a fresh token would invalidate the live process.
export interface SessionTokens {
  issue(sessionId: SessionId): string;
  resolve(token: string): SessionId | null;
  revoke(sessionId: SessionId): void;
}

export class SessionTokenRevokedError extends Error {
  constructor(sessionId: SessionId) {
    super(`session ${sessionId} token was revoked; no new token is issued`);
    this.name = "SessionTokenRevokedError";
  }
}
