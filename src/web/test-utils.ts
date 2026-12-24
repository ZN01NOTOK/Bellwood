// 网页测试的假后端：假 fetch（/api/*）和假 WebSocket（/api/ws），不连真服务。
import { beforeEach, vi } from "vitest";
import { registerDeviceLink } from "./client.ts";
import {
  AGENT_VENDORS,
  askOf,
  API_PATHS,
  DEFAULT_AGENT_VENDOR,
  EMPTY_CAPABILITY_LAYER,
  applyCapabilitiesPatch,
  applyCapabilityLayerPatch,
  capabilityLayerEmpty,
  defaultCapabilityPolicy,
  layerCapabilityPolicy,
  emptyRouterSlice,
  emptyWorkerRoleBareBaseline,
  emptyWorkerRoleScorecard,
  isQuietMessage,
  parseMemoryOwnerKey,
  serverInfoFor,
  splitCardTitle,
  WS_UPSTREAM_OPEN_TEXT,
  vendorLabel,
  vendorSupportsCapabilityIsolation,
  workerReportHeader,
} from "../shared/index.ts";
import type {
  AddTriggerRequest,
  AgentVendor,
  Attachment,
  CapabilitiesPatch,
  CapabilitiesView,
  CapabilityInventory,
  CapabilityLayer,
  CapabilityPolicy,
  CapabilityScope,
  TriggerRecord,
  Change,
  CompletedWorkPage,
  Conversation,
  ConversationSnapshot,
  CreatePmRequest,
  CreateWorkerRoleRequest,
  CancelTaskGraphRequest,
  DismissHealthRequest,
  CancelTaskGraphResponse,
  DecideTaskNodeRequest,
  PickFolderRequest,
  EditPersonaRequest,
  RetryMessageRequest,
  ContinueTurnRequest,
  PutFallbackRequest,
  PutPmFallbackRequest,
  HealthEntry,
  Message,
  ConversationsLookup,
  MessagesPage,
  PersonaChange,
  PersonaView,
  Pm,
  PmLookRequest,
  MemoryEnvResponse,
  MemoryFileDetail,
  MemoryOwner,
  MemoryTreeResponse,
  PostMessageRequest,
  StartSideChatRequest,
  PostRouterCommandRequest,
  Project,
  ProjectFolder,
  ProviderCancelAuthRequest,
  ProviderCancelJobRequest,
  ProviderLogoutRequest,
  ProviderSaveApiKeyRequest,
  ProviderStartAuthRequest,
  ProviderStatusItem,
  ProviderSubmitAuthRequest,
  ProvidersStatusResponse,
  PutMemoryEnvRequest,
  PutMemoryFileRequest,
  PutProjectSetupCommandRequest,
  RecheckUserBlockerResponse,
  ResourceCleanupResponse,
  ResourceDecisionRequest,
  ResourceDecisionResponse,
  ResourcesSnapshot,
  ResolveRouterItemRequest,
  RetryRouterCommandRequest,
  RouterDecisionItem,
  RouterItemsPage,
  SessionState,
  StateSnapshot,
  SystemMessageMeta,
  UpdateRouterSettingsRequest,
  UpdateWorkerRoleRequest,
  AnswerApprovalRequest,
  SetCenterPriorityRequest,
  StartLoginRequest,
  VendorSyncChoice,
  VendorSyncApplyRequest,
  VendorSyncPreviewResponse,
  WaitingCardsPage,
  WorkerMessageMeta,
  WorkerRoleDetail,
  WorkerRoleId,
  WorkerRoleView,
  WorkerRolesListResponse,
  WsServerMessage,
} from "../shared/index.ts";
import type { WaitingCard } from "./waiting-cards.ts";

// ---- 数据构造 ----

export function makePm(over: Partial<Pm> = {}): Pm {
  return {
    id: 1,
    name: "项目经理",
    vendor: DEFAULT_AGENT_VENDOR,
    defaultModel: null,
    effort: null,
    personaFile: null,
    createdAt: 1_000,
    ...over,
  };
}

export function makeConversation(over: Partial<Conversation> = {}): Conversation {
  return { id: 1, kind: "pm", pmId: 1, projectId: null, title: "项目经理", createdAt: 1_000, ...over };
}

export function makeMessage(over: Partial<Message> & Pick<Message, "id">): Message {
  const conversationId = over.conversationId ?? 1;
  return {
    conversationId,
    sessionId: 1,
    workerId: null,
    sender: "agent",
    kind: "text",
    text: `消息 ${over.id}`,
    meta: null,
    collapsed: false,
    dedupeKey: `session:1:u${over.id}`,
    status: null,
    failureReason: null,
    createdAt: 10_000 + over.id * 1_000,
    updatedAt: 10_000 + over.id * 1_000,
    ...over,
  };
}

export function makeUserMessage(over: Partial<Message> & Pick<Message, "id">): Message {
  return makeMessage({
    sender: "user",
    sessionId: null,
    status: "replied",
    dedupeKey: `client:${over.conversationId ?? 1}:c${over.id}`,
    ...over,
  });
}

/** 一个上传好的文件（服务端上传接口的响应）。 */
export function makeAttachment(over: Partial<Attachment> = {}): Attachment {
  const name = over.name ?? "报告.pdf";
  const id = over.id ?? "0123456789abcdef";
  return { id, name, path: `/Users/u/.agent-hub/uploads/${id}/${name}`, size: 2048, mime: "application/octet-stream", ...over };
}

export function makeToolMessage(over: Partial<Message> & Pick<Message, "id">): Message {
  return makeMessage({
    kind: "tool",
    collapsed: true,
    text: `Bash: 命令 ${over.id}`,
    meta: { toolUseId: `t${over.id}`, name: "Bash", input: {} },
    ...over,
  });
}

export function makeWorkerRoleView(over: Partial<WorkerRoleView> = {}): WorkerRoleView {
  const revision = over.revision ?? 1;
  return {
    id: 1,
    projectId: 1,
    name: "reviewer",
    summary: "Reviews PR diffs",
    revision,
    memoryBytes: 24,
    fileCount: 0,
    findingCount: 0,
    archivedAt: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    recentWorkers: [],
    scorecard: emptyWorkerRoleScorecard(revision),
    ...over,
  };
}

export function makeWorkerRoleDetail(over: Partial<WorkerRoleDetail> = {}): WorkerRoleDetail {
  const memory = over.memory ?? "- [rule] Check diffs.\n";
  return {
    ...makeWorkerRoleView({ memoryBytes: new TextEncoder().encode(memory).length, ...over }),
    memory,
    findings: [],
    files: [],
    changes: [],
    envKeys: [],
    bareBaseline: emptyWorkerRoleBareBaseline(),
    ...over,
  };
}

export function makeProject(over: Partial<Project> = {}): Project {
  return {
    id: 1,
    name: "foo",
    description: null,
    status: "active",
    pmId: 1,
    conversationId: 2,
    setupCommand: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...over,
  };
}

export function makeFolder(over: Partial<ProjectFolder> = {}): ProjectFolder {
  return { id: 1, projectId: 1, path: "/work/foo", isMain: true, addedAt: 1_000, removedAt: null, ...over };
}

export function makeSystemMessage(over: Partial<Message> & Pick<Message, "id"> & { event?: SystemMessageMeta }): Message {
  const { event, ...rest } = over;
  return makeMessage({
    sender: "system",
    sessionId: null,
    meta: event ?? { event: "project.created", projectId: 1 },
    dedupeKey: `system:${rest.conversationId ?? 1}:test:${rest.id}`,
    ...rest,
  });
}

/** 项目经理对话里那一行 Worker 汇报（M3）。 */
export function makeWorkerLine(
  over: Partial<Message> & Pick<Message, "id"> & { line?: Partial<WorkerMessageMeta> },
): Message {
  const { line, ...rest } = over;
  const meta: WorkerMessageMeta = {
    workerId: 3,
    workerConversationId: 30,
    title: "修 X",
    readonly: false,
    event: "started",
    status: null,
    summary: null,
    ...line,
  };
  return makeMessage({
    sender: "system",
    sessionId: null,
    kind: "worker",
    workerId: meta.workerId,
    text: workerReportHeader(meta.workerId, meta.title),
    meta,
    dedupeKey: `worker:${meta.workerId}:${meta.event}:${rest.id}`,
    ...rest,
  });
}

/** Worker 自己的对话（M3）：左栏不显示，点项目经理对话里那一行打开。 */
export function makeWorkerConversation(over: Partial<Conversation> = {}): Conversation {
  return { id: 30, kind: "worker", pmId: 1, projectId: 1, title: "修 X", createdAt: 1_000, ...over };
}

export function makePersonaChange(over: Partial<PersonaChange> = {}): PersonaChange {
  return {
    id: 1,
    pmId: 1,
    actor: "user",
    sessionId: null,
    textBefore: "旧设定",
    textAfter: "新设定",
    vendorBefore: DEFAULT_AGENT_VENDOR,
    vendorAfter: DEFAULT_AGENT_VENDOR,
    modelBefore: null,
    modelAfter: null,
    effortBefore: null,
    effortAfter: null,
    reason: null,
    revertOf: null,
    createdAt: 20_000,
    ...over,
  };
}

export function makePersonaView(over: Partial<PersonaView> = {}): PersonaView {
  return {
    pmId: 1,
    text: "# 性格设定\n\n说大白话",
    vendor: DEFAULT_AGENT_VENDOR,
    model: null,
    effort: null,
    changes: [],
    revertableChangeId: null,
    ...over,
  };
}

export function makeTrigger(over: Partial<TriggerRecord> = {}): TriggerRecord {
  return {
    id: 1,
    pmId: 1,
    name: "晨报",
    command: "hub clock --daily 09:00",
    body: "整理昨天的进展",
    enabled: true,
    status: "active",
    once: false,
    maxPerHour: 12,
    expiresAt: null,
    nextFireAt: new Date(2030, 0, 2, 9, 0).getTime(),
    lastFireAt: null,
    lastStatus: null,
    lastError: null,
    lastMessageId: null,
    graphId: null,
    workerId: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...over,
  };
}

export function makeSession(over: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: 1,
    conversationId: 1,
    pmId: null,
    generation: 1,
    status: "idle",
    activity: "idle",
    currentTool: null,
    rateLimit: null,
    lastEventAt: null,
    ...over,
  };
}

export function makeHealth(over: Partial<HealthEntry> = {}): HealthEntry {
  return { module: "driver", consecutiveFailures: 1, lastError: null, updatedAt: 1_000, ...over };
}

export function makeConvSnapshot(
  messages: Message[],
  over: { conversation?: Partial<Conversation>; hasMore?: boolean; workerId?: number; workerEnded?: boolean; workerBranch?: string | null; workerWorkspace?: "worktree" | "main" } = {},
): ConversationSnapshot {
  return {
    conversation: makeConversation(over.conversation),
    messages,
    hasMore: over.hasMore ?? false,
    ...(over.workerId !== undefined ? { workerId: over.workerId } : {}),
    ...(over.workerEnded ? { workerEnded: true } : {}),
    ...(over.workerBranch !== undefined ? { workerBranch: over.workerBranch } : {}),
    ...(over.workerWorkspace !== undefined ? { workerWorkspace: over.workerWorkspace } : {}),
  };
}

export const TEST_BOOT_ID = "00000000-0000-4000-8000-000000000001";
export const OTHER_BOOT_ID = "00000000-0000-4000-8000-000000000002";

export function makeWaitingCard(over: Partial<WaitingCard> = {}): WaitingCard {
  return {
    key: "card", kind: "question", device: "", pmId: 1, conversationId: 1, askMessageId: 1, question: "Ship it?", createdAt: 1_000, expiresAt: null, options: [], recommended: null,
    context: null, files: [], deliverables: [], decision: null, sandbox: null, app: null, ready: true, arrived: false, ...over,
  };
}

/** The Router items a ledger keeps for the open questions in these chats. */
function questionsIn(conversations: readonly ConversationSnapshot[]): RouterDecisionItem[] {
  return conversations.flatMap(({ conversation, messages }) => messages.flatMap((message): RouterDecisionItem[] => {
    const ask = askOf(message);
    if (ask === null || ask.answered || ask.closed || ask.gateRef || ask.blockerRef || ask.sandboxApprovalRef || ask.appApprovalRef) return [];
    if (conversation.kind !== "pm" || conversation.pmId === null) return [];
    const { title, body } = splitCardTitle(message.text);
    return [{
      id: 100_000 + message.id, kind: "decision", status: "pending", pmId: conversation.pmId, projectId: conversation.projectId, conversationId: conversation.id,
      question: title, context: body, options: ask.options ?? [], askMessageId: message.id, resolution: null, createdAt: message.createdAt, updatedAt: message.createdAt,
    }];
  }));
}

export function makeSnapshot(over: Partial<StateSnapshot> = {}): StateSnapshot {
  return {
    seq: 10,
    bootId: TEST_BOOT_ID,
    pms: [makePm()],
    projects: [],
    folders: [],
    conversations: [makeConvSnapshot([])],
    sessions: [],
    health: [],
    schedules: [],
    triggers: [],
    router: { ...emptyRouterSlice(), items: questionsIn(over.conversations ?? []) },
    activeTaskGraphs: [],
    server: { ...serverInfoFor("darwin"), confirmsUpstream: true },
    ...over,
  };
}

/** 小而全的能力清单：共用的 MCP 和技能、部分厂商共用的 MCP、项目技能、默认厂商的插件包（MCP 加技能）和连接器、另一家厂商的插件包。 */
export function makeCapabilityInventory(over: Partial<CapabilityInventory> = {}): CapabilityInventory {
  const vendor = DEFAULT_AGENT_VENDOR;
  const other = AGENT_VENDORS.find((v) => v !== vendor && vendorSupportsCapabilityIsolation(v, "skill"))!;
  const gmail = `connector:${vendor}:gmail`;
  return {
    scannedAt: 1_000,
    truncated: false,
    items: [
      { key: "mcp:playwright", kind: "mcp", name: "playwright", description: null, groupId: "mcp:global", vendors: AGENT_VENDORS },
      { key: "mcp:linear", kind: "mcp", name: "linear", description: null, groupId: "mcp:global", vendors: AGENT_VENDORS },
      { key: "mcp:node_repl", kind: "mcp", name: "node_repl", description: null, groupId: "mcp:global", vendors: [vendor, other] },
      { key: "mcp:plugin:design:figma", kind: "mcp", name: "plugin:design:figma", description: null, groupId: `mcp:plugin:${vendor}:design`, vendors: [vendor], plugins: { [vendor]: "design@synced" } },
      { key: "skill:design:critique", kind: "skill", name: "design:critique", description: "Critique a design", groupId: `skill:plugin:${vendor}:design`, vendors: [vendor], plugins: { [vendor]: "design@synced" } },
      { key: "skill:sheets:build", kind: "skill", name: "sheets:build", description: "Build a spreadsheet", groupId: `skill:plugin:${other}:sheets`, vendors: [other], plugins: { [other]: "sheets@curated" } },
      { key: "skill:frontend-rules", kind: "skill", name: "frontend-rules", description: "Rules for UI work", groupId: "skill:project:demo", vendors: AGENT_VENDORS },
      { key: "skill:verify", kind: "skill", name: "verify", description: "Run the local smoke check", groupId: "skill:global", vendors: AGENT_VENDORS },
      { key: "skill:unslop", kind: "skill", name: "unslop", description: "Remove AI filler", groupId: "skill:global", vendors: AGENT_VENDORS },
      { key: gmail, kind: "connector", name: "Gmail", description: null, groupId: `connector:account:${vendor}`, vendors: [vendor] },
    ],
    groups: [
      { id: "mcp:global", kind: "mcp", label: "Global", source: { kind: "global" }, itemKeys: ["mcp:playwright", "mcp:linear", "mcp:node_repl"] },
      { id: `mcp:plugin:${vendor}:design`, kind: "mcp", label: "design", source: { kind: "plugin", vendor, plugin: "design@synced" }, itemKeys: ["mcp:plugin:design:figma"] },
      { id: `skill:plugin:${vendor}:design`, kind: "skill", label: "design", source: { kind: "plugin", vendor, plugin: "design@synced" }, itemKeys: ["skill:design:critique"] },
      { id: `skill:plugin:${other}:sheets`, kind: "skill", label: "sheets", source: { kind: "plugin", vendor: other, plugin: "sheets@curated" }, itemKeys: ["skill:sheets:build"] },
      { id: "skill:global", kind: "skill", label: "Global", source: { kind: "global" }, itemKeys: ["skill:verify", "skill:unslop"] },
      { id: "skill:project:demo", kind: "skill", label: "demo", source: { kind: "project", projectLabel: "demo" }, itemKeys: ["skill:frontend-rules"] },
      { id: `connector:account:${vendor}`, kind: "connector", label: vendorLabel(vendor), source: { kind: "account", vendor }, itemKeys: [gmail] },
    ],
    ...over,
  };
}

/** Project defaults 和总助看的是全局清单：没有项目自己的技能。 */
function globalInventory(inventory: CapabilityInventory): CapabilityInventory {
  const projectKeys = new Set(inventory.groups.filter((g) => g.source.kind === "project").flatMap((g) => g.itemKeys));
  return { ...inventory, items: inventory.items.filter((i) => !projectKeys.has(i.key)), groups: inventory.groups.filter((g) => g.source.kind !== "project") };
}

/** 跟真接口一样：Project defaults 和总助只有自己的选择；项目带上继承的默认和自己的特例。 */
export function makeCapabilitiesView(
  scope: CapabilityScope,
  options: { policy?: CapabilityPolicy; defaults?: CapabilityPolicy; layer?: CapabilityLayer; inventory?: CapabilityInventory } = {},
): CapabilitiesView {
  const inventory = options.inventory ?? makeCapabilityInventory();
  if (scope.kind !== "pm") return { scope, inventory, policy: options.policy ?? defaultCapabilityPolicy(scope.kind), inheritance: null };
  const defaults = options.defaults ?? defaultCapabilityPolicy("default");
  const layer = options.layer ?? EMPTY_CAPABILITY_LAYER;
  return { scope, inventory, policy: layerCapabilityPolicy(defaults, layer), inheritance: { defaults, layer } };
}

// ---- 假 fetch ----

export interface RecordedCall {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

export type Reply = { status: number; body?: unknown };

/** 上传接口收到的一个文件（请求体是文件原样的字节，文件名在 ?name=）。 */
export interface RecordedUpload {
  name: string | null;
  file: Blob;
  contentType: string | null;
}

function jsonResponse(reply: Reply): Response {
  const body = reply.body === undefined ? null : JSON.stringify(reply.body);
  return new Response(body, { status: reply.status, headers: { "content-type": "application/json" } });
}

/** What the ledger returns for an answer it has just recorded, which names the request. */
export function answeredItem(over: Partial<RouterDecisionItem>, body: ResolveRouterItemRequest): Reply {
  const { clientId = "", optionIndex = null, choice = null, note = "" } = body as { clientId?: string; optionIndex?: number | null; choice?: string | null; note?: string };
  const chosenOption = choice ?? (optionIndex === null ? null : (over.options?.[optionIndex] ?? null));
  const item: RouterDecisionItem = {
    id: 1, kind: "decision", pmId: 1, projectId: null, conversationId: 1, question: "", context: "", options: [], askMessageId: null, createdAt: 1_000, updatedAt: 1_000, ...over,
    status: "resolved", resolution: { chosenIndex: optionIndex, chosenOption, note, actor: "router", resolvedAt: 1_000, clientId },
  };
  return { status: 200, body: { item } };
}

/** 每个接口一个可替换的回应；calls 记下所有请求，测试拿它对答案。 */
export class FakeApi {
  calls: RecordedCall[] = [];
  state: () => Reply | Promise<Reply>;
  /** GET /api/pms/:id/pending-cards?view=waiting. Empty unless the test stores cards. */
  waitingCards: (pmId: number, cursor: string | null) => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { cards: [], next: null, seq: 0, serverNow: Date.now() } satisfies WaitingCardsPage,
  });
  startSideChat: (pmId: number, body: StartSideChatRequest) => Reply | Promise<Reply> = () => ({ status: 201, body: { conversationId: 99 } });
  postMessage: (conversationId: number, body: PostMessageRequest) => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { messageId: 999 },
  });
  stop: (conversationId: number) => Reply | Promise<Reply> = () => ({ status: 202 });
  endWorker: (conversationId: number) => Reply | Promise<Reply> = () => ({ status: 202 });
  rewind: (conversationId: number) => Reply | Promise<Reply> = () => ({ status: 200, body: { message: null } });
  older: (conversationId: number, before: number) => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { messages: [], hasMore: false } satisfies MessagesPage,
  });
  /** GET /api/conversations/lookup。默认：一个都没有。 */
  lookup: (query: URLSearchParams) => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { conversations: [], sessions: [] } satisfies ConversationsLookup,
  });
  pendingCards: (pmId: number) => Reply | Promise<Reply>;
  /** GET /api/pms/:id/completed. Defaults to an empty page. */
  completedWork: (pmId: number, query: URLSearchParams) => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { items: [], total: 0, next: null } satisfies CompletedWorkPage,
  });
  createPm: (body: CreatePmRequest) => Reply | Promise<Reply> = () => ({
    status: 201,
    body: { pmId: 50, conversationId: 50 },
  });
  getPersona: (pmId: number) => Reply | Promise<Reply> = (pmId) => ({ status: 200, body: makePersonaView({ pmId }) });
  putPersona: (pmId: number, body: EditPersonaRequest) => Reply | Promise<Reply> = (pmId) => ({
    status: 200,
    body: { changed: true, persona: makePersonaView({ pmId }) },
  });
  /** PUT /api/pms/:id/look。默认：照收到的两项改好返回。 */
  putPmLook: (pmId: number, body: PmLookRequest) => Reply | Promise<Reply> = (pmId, body) => ({
    status: 200,
    body: { pm: makePm({ id: pmId, avatarFruit: body.fruit, avatarColor: body.color }) },
  });
  putPmPin: (pmId: number, body: { pinned: boolean }) => Reply | Promise<Reply> = (pmId, body) => ({
    status: 200,
    body: { pm: makePm({ id: pmId, pinnedAt: body.pinned ? 1_000 : null }) },
  });
  revertPersona: (changeId: number) => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { changed: true, persona: makePersonaView() },
  });
  getMemoryTree: (owner: MemoryOwner) => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { items: [], totalBytes: 0 } satisfies MemoryTreeResponse,
  });
  getMemoryFile: (owner: MemoryOwner, path: string) => Reply | Promise<Reply> = (_owner, path) => ({
    status: 200,
    body: { path, content: "", bytes: 0, updatedAt: 1_000 } satisfies MemoryFileDetail,
  });
  putMemoryFile: (owner: MemoryOwner, path: string, body: PutMemoryFileRequest) => Reply | Promise<Reply> = (_owner, path, body) => {
    const bytes = new TextEncoder().encode(body.content).length;
    return {
      status: 200,
      body: { file: { path, content: body.content, bytes, updatedAt: 1_000 }, totalBytes: bytes },
    };
  };
  deleteMemoryFile: (owner: MemoryOwner, path: string) => Reply | Promise<Reply> = () => ({ status: 204 });
  getMemoryEnv: (owner: MemoryOwner) => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { entries: [] } satisfies MemoryEnvResponse,
  });
  putMemoryEnv: (owner: MemoryOwner, body: PutMemoryEnvRequest) => Reply | Promise<Reply> = (_owner, body) => ({
    status: 200,
    body: { entries: [...body.entries] } satisfies MemoryEnvResponse,
  });
  getWorkerRoles: (projectId: number, includeArchived: boolean) => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { roles: [], bareBaseline: emptyWorkerRoleBareBaseline() } satisfies WorkerRolesListResponse,
  });
  postWorkerRole: (projectId: number, body: CreateWorkerRoleRequest) => Reply | Promise<Reply> = (projectId, body) => ({
    status: 201,
    body: {
      created: true,
      changed: true,
      role: makeWorkerRoleDetail({ projectId, name: body.name, summary: body.summary, memory: body.text ?? "" }),
    },
  });
  getWorkerRole: (projectId: number, roleId: WorkerRoleId) => Reply | Promise<Reply> = (projectId, roleId) => ({
    status: 200,
    body: makeWorkerRoleDetail({ id: roleId, projectId }),
  });
  putWorkerRole: (projectId: number, roleId: WorkerRoleId, body: UpdateWorkerRoleRequest) => Reply | Promise<Reply> = (
    projectId,
    roleId,
    body,
  ) => ({
    status: 200,
    body: {
      created: false,
      changed: true,
      role: makeWorkerRoleDetail({
        id: roleId,
        projectId,
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.summary !== undefined ? { summary: body.summary } : {}),
        ...(body.text !== undefined ? { memory: body.text } : {}),
        revision: 2,
      }),
    },
  });
  deleteWorkerRole: (projectId: number, roleId: WorkerRoleId) => Reply | Promise<Reply> = (_projectId, roleId) => ({
    status: 200,
    body: { roleId, name: "reviewer", alreadyArchived: false },
  });
  restoreWorkerRole: (projectId: number, roleId: WorkerRoleId) => Reply | Promise<Reply> = (projectId, roleId) => ({
    status: 200,
    body: makeWorkerRoleDetail({ id: roleId, projectId, archivedAt: null }),
  });
  addTrigger: (pmId: number, body: AddTriggerRequest) => Reply | Promise<Reply> = (pmId, body) => ({
    status: 201,
    body: makeTrigger({ id: 50, pmId, name: body.name, body: body.body }),
  });
  setTriggerEnabled: (id: number, enabled: boolean) => Reply | Promise<Reply> = (id, enabled) => ({ status: 200, body: makeTrigger({ id, enabled }) });
  removeTrigger: (id: number) => Reply | Promise<Reply> = () => ({ status: 204 });
  uploads: RecordedUpload[] = [];
  /** 默认：200，编号按收到的顺序 0000000000000001、0000000000000002…，名字原样，类型按扩展名（图片 image/*）。 */
  upload: (name: string | null, file: Blob) => Reply | Promise<Reply> = (name, file) => {
    const id = String(this.uploads.length).padStart(16, "0");
    const fileName = name ?? "文件";
    return { status: 200, body: makeAttachment({ id, name: fileName, size: file.size, mime: /\.(png|jpe?g|gif|webp)$/i.test(fileName) ? "image/png" : "application/octet-stream" }) };
  };
  retryMessage: (messageId: number, body: RetryMessageRequest) => Reply | Promise<Reply> = (messageId) => ({ status: 202, body: { messageId } });
  continueTurn: (turnId: number, body: ContinueTurnRequest) => Reply | Promise<Reply> = () => ({ status: 202, body: { messageId: 9_001 } });
  putFallback: (body: PutFallbackRequest) => Reply | Promise<Reply> = (body) => ({ status: 200, body: { vendor: body.vendor } });
  putPmFallback: (pmId: number, body: PutPmFallbackRequest) => Reply | Promise<Reply> = (pmId, body) => ({ status: 200, body: { pm: makePm({ id: pmId, fallback: body.vendor }) } });
  renewSession: (pmId: number) => Reply | Promise<Reply> = () => ({ status: 202, body: { handoverId: 99 } });
  archivePm: (pmId: number) => Reply | Promise<Reply> = (pmId) => ({
    status: 200,
    body: { pm: makePm({ id: pmId, archivedAt: 1_000 }) },
  });
  unarchivePm: (pmId: number) => Reply | Promise<Reply> = (pmId) => ({
    status: 200,
    body: { pm: makePm({ id: pmId, archivedAt: null }) },
  });
  /** 能力选择：Project defaults、总助各一份，项目各存自己的特例；PATCH、DELETE 之后再 GET 拿到的是改过的。 */
  capabilityDefaults: CapabilityPolicy = defaultCapabilityPolicy("default");
  capabilityRouter: CapabilityPolicy = defaultCapabilityPolicy("router");
  capabilityLayers = new Map<number, CapabilityLayer>();
  capabilityInventory: CapabilityInventory = makeCapabilityInventory();
  private capabilityView(scope: CapabilityScope): CapabilitiesView {
    const inventory = scope.kind === "pm" ? this.capabilityInventory : globalInventory(this.capabilityInventory);
    if (scope.kind === "pm") return makeCapabilitiesView(scope, { defaults: this.capabilityDefaults, layer: this.capabilityLayers.get(scope.pmId) ?? EMPTY_CAPABILITY_LAYER, inventory });
    return makeCapabilitiesView(scope, { policy: scope.kind === "router" ? this.capabilityRouter : this.capabilityDefaults, inventory });
  }
  /** GET /api/defaults/capabilities、/api/router/capabilities、/api/pms/:id/capabilities（refresh 为 ?refresh=1）。 */
  getCapabilities: (scope: CapabilityScope, refresh: boolean) => Reply | Promise<Reply> = (scope) => ({ status: 200, body: this.capabilityView(scope) });
  /** PATCH 同上三个路径。默认：照共享的规则改好记下。 */
  patchCapabilities: (scope: CapabilityScope, body: CapabilitiesPatch) => Reply | Promise<Reply> = (scope, body) => {
    if (scope.kind === "pm") this.capabilityLayers.set(scope.pmId, applyCapabilityLayerPatch(this.capabilityDefaults, this.capabilityLayers.get(scope.pmId) ?? EMPTY_CAPABILITY_LAYER, body));
    else if (scope.kind === "router") this.capabilityRouter = applyCapabilitiesPatch(this.capabilityRouter, body);
    else this.capabilityDefaults = applyCapabilitiesPatch(this.capabilityDefaults, body);
    return { status: 200, body: this.capabilityView(scope) };
  };
  /** DELETE /api/pms/:id/capabilities：清掉项目的特例。 */
  resetCapabilities: (pmId: number) => Reply | Promise<Reply> = (pmId) => {
    this.capabilityLayers.delete(pmId);
    return { status: 200, body: this.capabilityView({ kind: "pm", pmId }) };
  };
  /** GET /api/capabilities/customized。 */
  customizedCapabilities: () => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { pmIds: [...this.capabilityLayers].filter(([, layer]) => !capabilityLayerEmpty(layer)).map(([pmId]) => pmId).sort((a, b) => a - b) },
  });
  /** PUT /api/projects/:id/setup-command。默认：照收到的命令改好返回。 */
  putSetupCommand: (projectId: number, body: PutProjectSetupCommandRequest) => Reply | Promise<Reply> = (projectId, body) => ({
    status: 200,
    body: { project: makeProject({ id: projectId, setupCommand: body.command, updatedAt: 2_000 }) },
  });
  /** GET /api/auth/status。 */
  authStatus: () => Reply | Promise<Reply> = () => ({ status: 200, body: { status: "active" } });
  /** GET /api/sessions。默认：只有这一个浏览器。 */
  browserSessions: () => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { sessions: [{ id: "s1", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36", createdAt: 0, lastSeenAt: Date.now(), current: true }] },
  });
  /** DELETE /api/sessions/:id。 */
  deleteBrowserSession: (id: string) => Reply | Promise<Reply> = () => ({ status: 204 });
  /** POST /api/sessions/logout-all。 */
  logoutAll: () => Reply | Promise<Reply> = () => ({ status: 204 });
  /** POST /api/login-links。 */
  loginLink: () => Reply | Promise<Reply> = () => ({ status: 201, body: { url: "http://127.0.0.1:4317/auth#link=fake-code", expiresAt: Date.now() + 300_000 } });
  /** GET /api/account。默认没登录。 */
  account: () => Reply | Promise<Reply> = () => ({ status: 200, body: { state: "signed_out", lastError: null } });
  /** POST /api/account/login。 */
  accountLogin: (_body: StartLoginRequest) => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { state: "signing_in", userCode: "ABCD-EFGH", verificationUri: "https://github.com/login/device", expiresAt: Date.now() + 900_000 },
  });
  /** DELETE /api/account/login。 */
  accountCancelLogin: () => Reply | Promise<Reply> = () => ({ status: 200, body: { state: "signed_out", lastError: null } });
  /** POST /api/account/logout。 */
  accountLogout: () => Reply | Promise<Reply> = () => ({ status: 200, body: { state: "signed_out", lastError: null } });
  /** POST /api/account/approvals/:id/begin。 */
  accountApprovalBegin: (_id: string) => Reply | Promise<Reply> = () => ({ status: 200, body: { state: "signed_out", lastError: null } });
  /** POST /api/account/approvals/:id/answer。 */
  accountApprovalAnswer: (_id: string, _body: AnswerApprovalRequest) => Reply | Promise<Reply> = () => ({ status: 200, body: { state: "signed_out", lastError: null } });
  /** PUT /api/account/priority。 */
  accountPriority: (_body: SetCenterPriorityRequest) => Reply | Promise<Reply> = () => ({ status: 200, body: { state: "signed_out", lastError: null } });
  /** GET /api/models。默认 404：网页用打包的名单。 */
  models: () => Reply | Promise<Reply> = () => ({ status: 404, body: { error: "not found" } });
  /** GET /api/quota。默认 404：不显示那一块。 */
  quota: () => Reply | Promise<Reply> = () => ({ status: 404, body: { error: "not found" } });
  /** GET /api/update and POST /api/update/check. Defaults to 404, so the sidebar shows no update badge. */
  update: () => Reply | Promise<Reply> = () => ({ status: 404, body: { error: "not found" } });
  updateCheck: () => Reply | Promise<Reply> = () => this.update();
  /** GET /api/resources, POST /api/resources/decision, and POST /api/resources/cleanup. Defaults to 404 so existing tests get no attention badge. */
  resources: (_query: URLSearchParams, _device: string | null) => Reply | Promise<Reply> = () => ({ status: 404, body: { error: "not found" } });
  resourceDecision: (_body: ResourceDecisionRequest, _device: string | null) => Reply | Promise<Reply> = () => ({ status: 404, body: { error: "not found" } });
  resourceCleanup: (_device: string | null) => Reply | Promise<Reply> = () => ({ status: 404, body: { error: "not found" } });
  /** POST /api/pick-folder。默认：用户选了 /Users/me/picked。 */
  pickFolder: (body: PickFolderRequest) => Reply | Promise<Reply> = () => ({ status: 200, body: { path: "/Users/me/picked" } });
  /** GET /api/router/digest。 */
  routerDigest: () => Reply | Promise<Reply> = () => ({ status: 200, body: { generatedAt: Date.now(), pms: [] } });
  /** GET /api/router/items。 */
  routerItems: (query: URLSearchParams) => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { items: [], nextCursor: null, hasMore: false } satisfies RouterItemsPage,
  });
  /** POST /api/router/items/:id/resolve。 */
  resolveRouterItem: (id: number, body: ResolveRouterItemRequest) => Reply | Promise<Reply> = (id, body) => answeredItem({ id }, body);
  /** POST /api/user-blockers/:id/recheck（提醒卡上点 Done）。默认：重查还没登录。 */
  recheckUserBlocker: (id: number) => Reply | Promise<Reply> = (id) => ({
    status: 200,
    body: {
      blocker: { id, kind: "vendor_signed_out", vendor: DEFAULT_AGENT_VENDOR, device: "东京", recheckedAs: "signed_out" },
      resolved: false,
    } satisfies RecheckUserBlockerResponse,
  });
  /** POST /api/asks/:messageId/answer（在对话里的提问卡上点选项或填写）。默认：回一张已拍板的卡。 */
  answerAsk: (messageId: number, body: ResolveRouterItemRequest) => Reply | Promise<Reply> = (messageId, body) => answeredItem({ id: messageId, askMessageId: messageId }, body);
  /** POST /api/router/reports/archive-all。 */
  archiveAllRouterReports: () => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { archivedIds: [], updatedAt: Date.now() },
  });
  dismissHealth: (body: DismissHealthRequest, device: string | null) => Reply | Promise<Reply> = () => ({
    status: 204,
  });
  /** PUT /api/router/settings。 */
  putRouterSettings: (body: UpdateRouterSettingsRequest) => Reply | Promise<Reply> = (body) => ({
    status: 200,
    body: { settings: { vendor: body.vendor, model: body.model, effort: body.effort, updatedAt: Date.now() } },
  });
  /** POST /api/task-graphs/:id/cancel。默认：回一张已取消的空图。 */
  cancelTaskGraph: (graphId: number, body: CancelTaskGraphRequest) => Reply | Promise<Reply> = (graphId) => ({
    status: 200,
    body: {
      graph: {
        id: graphId,
        projectId: 1,
        pmId: 1,
        conversationId: 1,
        title: "任务图",
        status: "cancelled",
        originMsgId: null,
        nodes: [],
        edges: [],
        createdAt: 1_000,
        updatedAt: 1_000,
        completedAt: 1_000,
        readySince: null,
      },
      messageId: 778,
    } satisfies CancelTaskGraphResponse,
  });
  /** POST /api/task-graphs/:id/nodes/:nodeKey/decide。 */
  decideTaskNode: (graphId: number, nodeKey: string, body: DecideTaskNodeRequest) => Reply | Promise<Reply> = (graphId) => ({
    status: 200,
    body: {
      graph: {
        id: graphId,
        projectId: 1,
        pmId: 1,
        conversationId: 1,
        title: "任务图",
        status: "active",
        nodes: [],
        edges: [],
        createdAt: 1_000,
        updatedAt: 1_000,
      },
      messageId: 777,
    },
  });
  /** POST /api/router/commands。 */
  postRouterCommand: (body: PostRouterCommandRequest) => Reply | Promise<Reply> = (body) => ({
    status: 200,
    body: {
      command: {
        id: 800,
        clientId: body.clientId,
        inputText: body.text,
        vendor: DEFAULT_AGENT_VENDOR,
        model: null,
        effort: null,
        status: "planning",
        plan: null,
        dispatched: null,
        error: null,
        durationMs: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    },
  });
  /** POST /api/router/commands/:id/retry：跟守护进程一样，新的一轮带上这次重试的编号。 */
  retryRouterCommand: (id: number, body: RetryRouterCommandRequest) => Reply | Promise<Reply> = (id, body) => ({
    status: 200,
    body: {
      command: {
        id,
        clientId: `retry-${id}`,
        inputText: "重试指令",
        vendor: DEFAULT_AGENT_VENDOR,
        model: null,
        effort: null,
        status: "planning",
        plan: { intent: "dispatch", reply: "", actions: [], retryId: body.retryId },
        dispatched: null,
        error: null,
        durationMs: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    },
  });
  /** GET /api/vendor-sync/preview（支持 /d/<device>/api/vendor-sync/preview，本机 device 为 null）。 */
  vendorSyncPreview: (device: string | null) => Reply | Promise<Reply> = () => ({
    status: 200,
    body: { scannedAt: Date.now(), mcpServers: [], skills: [], nonSyncable: [], truncated: false } satisfies VendorSyncPreviewResponse,
  });
  vendorSyncChoice: (body: VendorSyncChoice, device: string | null) => Reply | Promise<Reply> = body => ({ status: 200, body });
  /** POST /api/vendor-sync/apply（支持 /d/<device>/api/vendor-sync/apply，本机 device 为 null）。 */
  vendorSyncApply: (body: VendorSyncApplyRequest, device: string | null) => Reply | Promise<Reply> = (body) => ({
    status: 200,
    body: {
      backupId: "20261111-120000-abcd",
      syncedMcpCount: body.selectedMcpKeys.length,
      removedMcpCount: body.removeMcpKeys.length,
      linkedSkillCount: body.selectedSkillKeys.length,
      unlinkedSkillCount: body.removeSkillKeys.length,
      preservedPrivateSkillCount: 0,
      updatedFiles: 1,
    },
  });
  /** GET /api/providers（支持 /d/<device>/api/providers）。 */
  providersStatus: (options: { refresh: boolean; device: string | null }) => Reply | Promise<Reply> = () => ({
    status: 200,
    body: {
      platform: "darwin",
      gitInstalled: true,
      canInstallGit: false,
      gitJob: null,
      providers: AGENT_VENDORS.map((vendor) => ({
        vendor,
        label: vendorLabel(vendor),
        installed: true,
        version: "1.0.0",
        availability: "available",
        accountSummary: "Signed in",
        canInstall: false,
        canUpdate: true,
        canSignOut: true,
        authMethods: [
          { id: "browser", kind: "browser_oauth", label: "Browser", manualInput: "code_or_callback" },
          { id: "api_key", kind: "api_key", label: "API key", placeholder: "sk-..." },
        ],
        job: null,
        authFlow: null,
      })),
    } satisfies ProvidersStatusResponse,
  });
  providerGitInstall: (device: string | null) => Reply | Promise<Reply> = () => ({
    status: 200,
    body: {
      platform: "win32",
      gitInstalled: false,
      canInstallGit: false,
      gitJob: {
        jobId: "git-job-1",
        kind: "install",
        phase: "running",
        progressLine: "Installing Git via WinGet…",
        error: null,
        logTail: "",
        startedAt: Date.now(),
        finishedAt: null,
      },
      providers: [],
    } satisfies ProvidersStatusResponse,
  });
  providerInstall: (vendor: AgentVendor, device: string | null) => Reply | Promise<Reply> = (vendor) => ({
    status: 200,
    body: {
      vendor,
      label: vendorLabel(vendor),
      installed: false,
      version: null,
      availability: "not_installed",
      accountSummary: null,
      canInstall: false,
      canUpdate: false,
      canSignOut: false,
      authMethods: [],
      job: {
        jobId: `job-${vendor}`,
        kind: "install",
        phase: "running",
        progressLine: "Installing package…",
        error: null,
        logTail: "",
        startedAt: Date.now(),
        finishedAt: null,
      },
      authFlow: null,
    } satisfies ProviderStatusItem,
  });
  providerUpdate: (vendor: AgentVendor, device: string | null) => Reply | Promise<Reply> = (vendor) => ({
    status: 200,
    body: {
      vendor,
      label: vendorLabel(vendor),
      installed: true,
      version: "1.0.0",
      availability: "available",
      accountSummary: "Signed in",
      canInstall: false,
      canUpdate: false,
      canSignOut: false,
      authMethods: [],
      job: {
        jobId: `job-upd-${vendor}`,
        kind: "update",
        phase: "running",
        progressLine: "Updating CLI…",
        error: null,
        logTail: "",
        startedAt: Date.now(),
        finishedAt: null,
      },
      authFlow: null,
    } satisfies ProviderStatusItem,
  });
  providerJobCancel: (vendor: AgentVendor, body: ProviderCancelJobRequest, device: string | null) => Reply | Promise<Reply> = (
    vendor,
    body,
  ) => ({
    status: 200,
    body: {
      vendor,
      label: vendorLabel(vendor),
      installed: false,
      version: null,
      availability: "not_installed",
      accountSummary: null,
      canInstall: true,
      canUpdate: false,
      canSignOut: false,
      authMethods: [],
      job: {
        jobId: body.jobId,
        kind: "install",
        phase: "cancelled",
        progressLine: null,
        error: null,
        logTail: "",
        startedAt: Date.now(),
        finishedAt: Date.now(),
      },
      authFlow: null,
    } satisfies ProviderStatusItem,
  });
  providerAuthStart: (vendor: AgentVendor, body: ProviderStartAuthRequest, device: string | null) => Reply | Promise<Reply> = (
    vendor,
    body,
  ) => ({
    status: 200,
    body: {
      vendor,
      label: vendorLabel(vendor),
      installed: true,
      version: "1.0.0",
      availability: "signed_out",
      accountSummary: null,
      canInstall: false,
      canUpdate: true,
      canSignOut: false,
      authMethods: [
        { id: "browser", kind: "browser_oauth", label: "Browser", manualInput: "code_or_callback" },
        { id: "device_code", kind: "device_code", label: "Device code" },
        { id: "api_key", kind: "api_key", label: "API key", placeholder: "sk-..." },
      ],
      job: null,
      authFlow:
        body.methodId === "device_code"
          ? {
              flowId: `device-flow-${vendor}`,
              methodId: body.methodId,
              phase: "waiting_device_code",
              authorizeUrl: null,
              verificationUrl: "https://auth.example.com/device",
              userCode: "WXYZ-5678",
              manualInput: "none",
              ownedByOtherClient: false,
              error: null,
              expiresAt: Date.now() + 300_000,
            }
          : {
              flowId: `flow-${vendor}`,
              methodId: body.methodId,
              phase: "waiting_browser",
              authorizeUrl: "https://auth.example.com/authorize?state=st1",
              verificationUrl: null,
              userCode: null,
              manualInput: "code_or_callback",
              ownedByOtherClient: false,
              error: null,
              expiresAt: Date.now() + 300_000,
            },
    } satisfies ProviderStatusItem,
  });
  providerAuthSubmit: (vendor: AgentVendor, body: ProviderSubmitAuthRequest, device: string | null) => Reply | Promise<Reply> = (
    vendor,
    body,
  ) => ({
    status: 200,
    body: {
      vendor,
      label: vendorLabel(vendor),
      installed: true,
      version: "1.0.0",
      availability: "available",
      accountSummary: "Signed in",
      canInstall: false,
      canUpdate: true,
      canSignOut: true,
      authMethods: [
        { id: "browser", kind: "browser_oauth", label: "Browser", manualInput: "code_or_callback" },
        { id: "device_code", kind: "device_code", label: "Device code" },
        { id: "api_key", kind: "api_key", label: "API key", placeholder: "sk-..." },
      ],
      job: null,
      authFlow: {
        flowId: body.flowId,
        methodId: "browser",
        phase: "succeeded",
        authorizeUrl: null,
        verificationUrl: null,
        userCode: null,
        manualInput: "code_or_callback",
        ownedByOtherClient: false,
        error: null,
        expiresAt: Date.now() + 300_000,
      },
    } satisfies ProviderStatusItem,
  });
  providerAuthCancel: (vendor: AgentVendor, body: ProviderCancelAuthRequest, device: string | null) => Reply | Promise<Reply> = (
    vendor,
    body,
  ) => ({
    status: 200,
    body: {
      vendor,
      label: vendorLabel(vendor),
      installed: true,
      version: "1.0.0",
      availability: "signed_out",
      accountSummary: null,
      canInstall: false,
      canUpdate: true,
      canSignOut: false,
      authMethods: [
        { id: "browser", kind: "browser_oauth", label: "Browser", manualInput: "code_or_callback" },
        { id: "device_code", kind: "device_code", label: "Device code" },
        { id: "api_key", kind: "api_key", label: "API key", placeholder: "sk-..." },
      ],
      job: null,
      authFlow: {
        flowId: body.flowId,
        methodId: "browser",
        phase: "cancelled",
        authorizeUrl: null,
        verificationUrl: null,
        userCode: null,
        manualInput: "none",
        ownedByOtherClient: false,
        error: null,
        expiresAt: Date.now() + 300_000,
      },
    } satisfies ProviderStatusItem,
  });
  providerAuthApiKey: (vendor: AgentVendor, body: ProviderSaveApiKeyRequest, device: string | null) => Reply | Promise<Reply> = (
    vendor,
  ) => ({
    status: 200,
    body: {
      vendor,
      label: vendorLabel(vendor),
      installed: true,
      version: "1.0.0",
      availability: "available",
      accountSummary: "API key configured",
      canInstall: false,
      canUpdate: true,
      canSignOut: true,
      authMethods: [
        { id: "browser", kind: "browser_oauth", label: "Browser", manualInput: "code_or_callback" },
        { id: "api_key", kind: "api_key", label: "API key", placeholder: "sk-..." },
      ],
      job: null,
      authFlow: null,
    } satisfies ProviderStatusItem,
  });
  providerAuthLogout: (vendor: AgentVendor, body: ProviderLogoutRequest, device: string | null) => Reply | Promise<Reply> = (
    vendor,
  ) => ({
    status: 200,
    body: {
      vendor,
      label: vendorLabel(vendor),
      installed: true,
      version: "1.0.0",
      availability: "signed_out",
      accountSummary: null,
      canInstall: false,
      canUpdate: true,
      canSignOut: false,
      authMethods: [
        { id: "browser", kind: "browser_oauth", label: "Browser", manualInput: "code_or_callback" },
        { id: "api_key", kind: "api_key", label: "API key", placeholder: "sk-..." },
      ],
      job: null,
      authFlow: null,
    } satisfies ProviderStatusItem,
  });
  /** 跟真的 fetch 一样：init.signal 断了（超时、取消）就以它的 reason 失败，哪怕回应还没好。 */
  fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal;
    if (!signal) return this.respond(input, init);
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<Response>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      this.respond(input, init).then(resolve, reject);
    });
  });

  private async respond(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = new URL(String(input), "http://127.0.0.1:1");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (method === "POST" && url.pathname === "/api/uploads") {
      this.calls.push({ method, path: url.pathname, query: url.searchParams, body: init?.body });
      this.uploads.push({ name: url.searchParams.get("name"), file: init?.body as Blob, contentType: new Headers(init?.headers).get("content-type") });
      return jsonResponse(await this.upload(url.searchParams.get("name"), init?.body as Blob));
    }
    // 跟真的界面服务（Fastify）一样：声明了 JSON 却没有请求体，回 400
    const contentType = new Headers(init?.headers).get("content-type");
    if (contentType?.startsWith("application/json") && (init?.body === undefined || init.body === "")) {
      this.calls.push({ method, path: url.pathname, query: url.searchParams, body });
      return jsonResponse({ status: 400, body: { error: "Body cannot be empty when content-type is set to 'application/json'" } });
    }
    this.calls.push({ method, path: url.pathname, query: url.searchParams, body });
    if (method === "GET" && url.pathname === "/api/state") return jsonResponse(await this.state());
    const dismissHealthMatch = /^(?:\/d\/([^/]+))?\/api\/state\/health\/dismiss$/.exec(url.pathname);
    if (dismissHealthMatch && method === "POST") {
      const device = dismissHealthMatch[1] ? decodeURIComponent(dismissHealthMatch[1]) : null;
      return jsonResponse(await this.dismissHealth(body, device));
    }
    if (method === "GET" && url.pathname === "/api/models") return jsonResponse(await this.models());
    if (method === "GET" && url.pathname === "/api/quota") return jsonResponse(await this.quota());
    if (method === "GET" && url.pathname === API_PATHS.update) return jsonResponse(await this.update());
    if (method === "POST" && url.pathname === API_PATHS.updateCheck) return jsonResponse(await this.updateCheck());
    const resourcesMatch = /^(?:\/d\/([^/]+))?\/api\/resources(?:\/(decision|cleanup))?$/.exec(url.pathname);
    if (resourcesMatch) {
      const device = resourcesMatch[1] ?? null;
      const sub = resourcesMatch[2];
      if (sub === undefined && method === "GET") return jsonResponse(await this.resources(url.searchParams, device));
      if (sub === "decision" && method === "POST") return jsonResponse(await this.resourceDecision(body, device));
      if (sub === "cleanup" && method === "POST") return jsonResponse(await this.resourceCleanup(device));
    }
    if (method === "GET" && url.pathname === "/api/conversations/lookup") return jsonResponse(await this.lookup(url.searchParams));
    const sideChat = /^\/api\/pms\/(\d+)\/side-chats$/.exec(url.pathname);
    if (method === "POST" && sideChat) return jsonResponse(await this.startSideChat(Number(sideChat[1]), body));
    const cards = /^\/api\/pms\/(\d+)\/pending-cards$/.exec(url.pathname);
    if (method === "GET" && cards) {
      const { view, cursor = null } = Object.fromEntries(url.searchParams);
      return jsonResponse(await (view === "waiting" ? this.waitingCards(Number(cards[1]), cursor) : this.pendingCards(Number(cards[1]))));
    }
    const completed = /^\/api\/pms\/(\d+)\/completed$/.exec(url.pathname);
    if (method === "GET" && completed) {
      return jsonResponse(await this.completedWork(Number(completed[1]), url.searchParams));
    }
    const m = /^\/api\/conversations\/(\d+)\/(messages|stop|end|rewind)$/.exec(url.pathname);
    if (m) {
      const id = Number(m[1]);
      if (m[2] === "messages" && method === "POST") return jsonResponse(await this.postMessage(id, body));
      if (m[2] === "messages" && method === "GET") {
        return jsonResponse(await this.older(id, Number(url.searchParams.get("before"))));
      }
      if (m[2] === "stop" && method === "POST") return jsonResponse(await this.stop(id));
      if (m[2] === "end" && method === "POST") return jsonResponse(await this.endWorker(id));
      if (m[2] === "rewind" && method === "POST") return jsonResponse(await this.rewind(id));
    }
    if (method === "GET" && url.pathname === API_PATHS.authStatus) return jsonResponse(await this.authStatus());
    if (method === "GET" && url.pathname === "/api/sessions") return jsonResponse(await this.browserSessions());
    if (method === "POST" && url.pathname === "/api/sessions/logout-all") return jsonResponse(await this.logoutAll());
    if (method === "POST" && url.pathname === "/api/login-links") return jsonResponse(await this.loginLink());
    const browserSession = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
    if (browserSession && method === "DELETE") return jsonResponse(await this.deleteBrowserSession(decodeURIComponent(browserSession[1]!)));
    if (method === "GET" && url.pathname === API_PATHS.account) return jsonResponse(await this.account());
    if (method === "POST" && url.pathname === API_PATHS.accountLogin) return jsonResponse(await this.accountLogin(body));
    if (method === "DELETE" && url.pathname === API_PATHS.accountLogin) return jsonResponse(await this.accountCancelLogin());
    if (method === "POST" && url.pathname === API_PATHS.accountLogout) return jsonResponse(await this.accountLogout());
    if (method === "PUT" && url.pathname === API_PATHS.accountPriority) return jsonResponse(await this.accountPriority(body));
    const approvalBegin = /^\/api\/account\/approvals\/([^/]+)\/begin$/.exec(url.pathname);
    if (approvalBegin && method === "POST") return jsonResponse(await this.accountApprovalBegin(decodeURIComponent(approvalBegin[1]!)));
    const approvalAnswer = /^\/api\/account\/approvals\/([^/]+)\/answer$/.exec(url.pathname);
    if (approvalAnswer && method === "POST") return jsonResponse(await this.accountApprovalAnswer(decodeURIComponent(approvalAnswer[1]!), body));
    const vendorSyncScoped = /^(?:\/d\/([^/]+))?(\/api\/vendor-sync\/.*)$/.exec(url.pathname);
    if (vendorSyncScoped) {
      const device = vendorSyncScoped[1] === undefined ? null : decodeURIComponent(vendorSyncScoped[1]);
      const subPath = vendorSyncScoped[2];
      if (method === "GET" && subPath === API_PATHS.vendorSyncPreview) return jsonResponse(await this.vendorSyncPreview(device));
      if (method === "PUT" && subPath === API_PATHS.vendorSyncChoice) return jsonResponse(await this.vendorSyncChoice(body, device));
      if (method === "POST" && subPath === API_PATHS.vendorSyncApply) return jsonResponse(await this.vendorSyncApply(body, device));
    }
    const providerScoped = /^(?:\/d\/([^/]+))?(\/api\/providers(?:\/.*)?)$/.exec(url.pathname);
    if (providerScoped) {
      const device = providerScoped[1] ? decodeURIComponent(providerScoped[1]) : null;
      const subPath = providerScoped[2]!;
      if (method === "GET" && subPath === API_PATHS.providers) {
        return jsonResponse(await this.providersStatus({ refresh: url.searchParams.get("refresh") === "1", device }));
      }
      if (method === "POST" && subPath === API_PATHS.providerGitInstall) {
        return jsonResponse(await this.providerGitInstall(device));
      }
      const vendorAction = /^\/api\/providers\/([^/]+)\/(install|update|job\/cancel|auth\/start|auth\/submit|auth\/cancel|auth\/api-key|auth\/logout)$/.exec(
        subPath,
      );
      if (vendorAction && method === "POST") {
        const vendor = decodeURIComponent(vendorAction[1]!) as AgentVendor;
        const action = vendorAction[2]!;
        if (action === "install") return jsonResponse(await this.providerInstall(vendor, device));
        if (action === "update") return jsonResponse(await this.providerUpdate(vendor, device));
        if (action === "job/cancel") return jsonResponse(await this.providerJobCancel(vendor, body, device));
        if (action === "auth/start") return jsonResponse(await this.providerAuthStart(vendor, body, device));
        if (action === "auth/submit") return jsonResponse(await this.providerAuthSubmit(vendor, body, device));
        if (action === "auth/cancel") return jsonResponse(await this.providerAuthCancel(vendor, body, device));
        if (action === "auth/api-key") return jsonResponse(await this.providerAuthApiKey(vendor, body, device));
        if (action === "auth/logout") return jsonResponse(await this.providerAuthLogout(vendor, body ?? {}, device));
      }
    }
    if (method === "POST" && url.pathname === "/api/pick-folder") return jsonResponse(await this.pickFolder(body));
    if (method === "POST" && url.pathname === "/api/pms") return jsonResponse(await this.createPm(body));
    if (method === "GET" && url.pathname === API_PATHS.customizedCapabilities) return jsonResponse(await this.customizedCapabilities());
    const capabilities = /^\/api\/(defaults|router|pms\/(\d+))\/capabilities$/.exec(url.pathname);
    if (capabilities) {
      const scope: CapabilityScope = capabilities[2] !== undefined ? { kind: "pm", pmId: Number(capabilities[2]) } : { kind: capabilities[1] === "router" ? "router" : "default" };
      if (method === "GET") return jsonResponse(await this.getCapabilities(scope, url.searchParams.get("refresh") === "1"));
      if (method === "PATCH") return jsonResponse(await this.patchCapabilities(scope, body));
      if (method === "DELETE" && scope.kind === "pm") return jsonResponse(await this.resetCapabilities(scope.pmId));
    }
    const setupCommand = /^\/api\/projects\/(\d+)\/setup-command$/.exec(url.pathname);
    if (setupCommand && method === "PUT") return jsonResponse(await this.putSetupCommand(Number(setupCommand[1]), body));
    const rolesList = /^\/api\/projects\/(\d+)\/roles$/.exec(url.pathname);
    if (rolesList) {
      const projectId = Number(rolesList[1]);
      if (method === "GET") {
        const inc = url.searchParams.get("includeArchived");
        return jsonResponse(await this.getWorkerRoles(projectId, inc === "1" || inc === "true"));
      }
      if (method === "POST") return jsonResponse(await this.postWorkerRole(projectId, body));
    }
    const roleRestore = /^\/api\/projects\/(\d+)\/roles\/(\d+)\/restore$/.exec(url.pathname);
    if (roleRestore && method === "POST") {
      return jsonResponse(await this.restoreWorkerRole(Number(roleRestore[1]), Number(roleRestore[2])));
    }
    const roleItem = /^\/api\/projects\/(\d+)\/roles\/(\d+)$/.exec(url.pathname);
    if (roleItem) {
      const projectId = Number(roleItem[1]);
      const roleId = Number(roleItem[2]);
      if (method === "GET") return jsonResponse(await this.getWorkerRole(projectId, roleId));
      if (method === "PUT") return jsonResponse(await this.putWorkerRole(projectId, roleId, body));
      if (method === "DELETE") return jsonResponse(await this.deleteWorkerRole(projectId, roleId));
    }
    const persona = /^\/api\/pms\/(\d+)\/persona$/.exec(url.pathname);
    if (persona && method === "GET") return jsonResponse(await this.getPersona(Number(persona[1])));
    if (persona && method === "PUT") return jsonResponse(await this.putPersona(Number(persona[1]), body));
    const look = /^\/api\/pms\/(\d+)\/look$/.exec(url.pathname);
    if (look && method === "PUT") return jsonResponse(await this.putPmLook(Number(look[1]), body));
    const pin = /^\/api\/pms\/(\d+)\/pin$/.exec(url.pathname);
    if (pin && method === "PUT") return jsonResponse(await this.putPmPin(Number(pin[1]), body));
    const revert = /^\/api\/persona-changes\/(\d+)\/revert$/.exec(url.pathname);
    if (revert && method === "POST") return jsonResponse(await this.revertPersona(Number(revert[1])));
    const memEnv = /^\/api\/memory\/([^/]+)\/env$/.exec(url.pathname);
    if (memEnv) {
      const owner = parseMemoryOwnerKey(decodeURIComponent(memEnv[1]!));
      if (owner === null) return jsonResponse({ status: 400, body: { error: "invalid memory owner" } });
      if (method === "GET") return jsonResponse(await this.getMemoryEnv(owner));
      if (method === "PUT") return jsonResponse(await this.putMemoryEnv(owner, body));
    }
    const memFiles = /^\/api\/memory\/([^/]+)\/files$/.exec(url.pathname);
    if (memFiles && method === "GET") {
      const owner = parseMemoryOwnerKey(decodeURIComponent(memFiles[1]!));
      if (owner === null) return jsonResponse({ status: 400, body: { error: "invalid memory owner" } });
      return jsonResponse(await this.getMemoryTree(owner));
    }
    const memFile = /^\/api\/memory\/([^/]+)\/files\/(.+)$/.exec(url.pathname);
    if (memFile) {
      const owner = parseMemoryOwnerKey(decodeURIComponent(memFile[1]!));
      if (owner === null) return jsonResponse({ status: 400, body: { error: "invalid memory owner" } });
      const path = memFile[2]!.split("/").map(decodeURIComponent).join("/");
      if (method === "GET") return jsonResponse(await this.getMemoryFile(owner, path));
      if (method === "PUT") return jsonResponse(await this.putMemoryFile(owner, path, body));
      if (method === "DELETE") return jsonResponse(await this.deleteMemoryFile(owner, path));
    }
    const addTrigger = /^\/api\/pms\/(\d+)\/triggers$/.exec(url.pathname);
    if (addTrigger && method === "POST") return jsonResponse(await this.addTrigger(Number(addTrigger[1]), body));
    const trigger = /^\/api\/triggers\/(\d+)$/.exec(url.pathname);
    if (trigger && method === "PUT") return jsonResponse(await this.setTriggerEnabled(Number(trigger[1]), body.enabled));
    if (trigger && method === "DELETE") return jsonResponse(await this.removeTrigger(Number(trigger[1])));
    const renew = /^\/api\/pms\/(\d+)\/renew-session$/.exec(url.pathname);
    if (renew && method === "POST") return jsonResponse(await this.renewSession(Number(renew[1])));
    const archive = /^\/api\/pms\/(\d+)\/archive$/.exec(url.pathname);
    if (archive && method === "POST") return jsonResponse(await this.archivePm(Number(archive[1])));
    const unarchive = /^\/api\/pms\/(\d+)\/unarchive$/.exec(url.pathname);
    if (unarchive && method === "POST") return jsonResponse(await this.unarchivePm(Number(unarchive[1])));
    const retry = /^\/api\/messages\/(\d+)\/retry$/.exec(url.pathname);
    if (retry && method === "POST") return jsonResponse(await this.retryMessage(Number(retry[1]), body ?? {}));
    const continueTurn = /^\/api\/turns\/(\d+)\/continue$/.exec(url.pathname);
    if (continueTurn && method === "POST") return jsonResponse(await this.continueTurn(Number(continueTurn[1]), body ?? {}));
    if (method === "PUT" && url.pathname === API_PATHS.fallback) return jsonResponse(await this.putFallback(body));
    const pmFallback = /^\/api\/pms\/(\d+)\/fallback$/.exec(url.pathname);
    if (pmFallback && method === "PUT") return jsonResponse(await this.putPmFallback(Number(pmFallback[1]), body));
    if (method === "GET" && url.pathname === API_PATHS.routerDigest) return jsonResponse(await this.routerDigest());
    if (method === "GET" && url.pathname === API_PATHS.routerItems) return jsonResponse(await this.routerItems(url.searchParams));
    if (method === "POST" && url.pathname === API_PATHS.routerReportsArchiveAll) return jsonResponse(await this.archiveAllRouterReports());
    if (method === "PUT" && url.pathname === API_PATHS.routerSettings) return jsonResponse(await this.putRouterSettings(body));
    if (method === "POST" && url.pathname === API_PATHS.routerCommands) return jsonResponse(await this.postRouterCommand(body));
    const resolveItem = /^\/api\/router\/items\/(\d+)\/resolve$/.exec(url.pathname);
    if (resolveItem && method === "POST") return jsonResponse(await this.resolveRouterItem(Number(resolveItem[1]), body));
    const recheckBlocker = /^\/api\/user-blockers\/(\d+)\/recheck$/.exec(url.pathname);
    if (recheckBlocker && method === "POST") return jsonResponse(await this.recheckUserBlocker(Number(recheckBlocker[1])));
    const answerAsk = /^\/api\/asks\/(\d+)\/answer$/.exec(url.pathname);
    if (answerAsk && method === "POST") return jsonResponse(await this.answerAsk(Number(answerAsk[1]), body));
    const retryCmd = /^\/api\/router\/commands\/(\d+)\/retry$/.exec(url.pathname);
    if (retryCmd && method === "POST") return jsonResponse(await this.retryRouterCommand(Number(retryCmd[1]), body));
    const cancelGraph = /^\/api\/task-graphs\/(\d+)\/cancel$/.exec(url.pathname);
    if (cancelGraph && method === "POST") return jsonResponse(await this.cancelTaskGraph(Number(cancelGraph[1]), body));
    const decideNode = /^\/api\/task-graphs\/(\d+)\/nodes\/([^/]+)\/decide$/.exec(url.pathname);
    if (decideNode && method === "POST") {
      return jsonResponse(await this.decideTaskNode(Number(decideNode[1]), decodeURIComponent(decideNode[2]!), body));
    }
    // 文件接口的 HEAD（卡片探测文件是否已被清理）：假后端里文件都在
    if (method === "HEAD" && /^\/api\/(uploads|sent-files)\//.test(url.pathname)) return new Response(null, { status: 200 });
    return jsonResponse({ status: 404, body: { error: "not found" } });
  }

  constructor(snapshot: StateSnapshot) {
    this.pendingCards = pmId => ({ status: 200, body: snapshot.conversations.flatMap(view =>
      view.conversation.kind !== "pm" || view.conversation.pmId !== pmId ? [] : view.messages.flatMap(message => {
        const ask = askOf(message);
        return !ask || ask.answered || ask.closed ? [] : [{ askMessageId: message.id, question: message.text, createdAt: message.createdAt,
          blockerId: ask.blockerRef?.blockerId, sandboxApprovalId: ask.sandboxApprovalRef?.approvalId }];
      })) });
    this.state = () => ({ status: 200, body: snapshot });
  }

  install(): void {
    vi.stubGlobal("fetch", this.fetch);
  }

  callsTo(method: string, pathPattern: RegExp): RecordedCall[] {
    return this.calls.filter((c) => c.method === method && pathPattern.test(c.path));
  }
}

/**
 * 请求超时（client.ts 用 AbortSignal.timeout）：jsdom 的 AbortSignal.timeout 不受假时钟控制，换成用全局 setTimeout 的（假时钟下跟着走），
 * fire() 让还在等的当场超时（真时钟的界面测试用，不用真等 15 秒）。delays 记下每个请求要的超时。
 */
export function stubRequestTimeouts(): { delays: number[]; fire(): void } {
  const pending: AbortController[] = [];
  const delays: number[] = [];
  const timeout = (controller: AbortController) => controller.abort(new DOMException("signal timed out", "TimeoutError"));
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    const controller = new AbortController();
    pending.push(controller);
    delays.push(ms);
    setTimeout(() => timeout(controller), ms);
    return controller.signal;
  });
  return { delays, fire: () => pending.splice(0).forEach(timeout) };
}

// ---- 假 WebSocket ----

export class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static reset(): void {
    FakeWebSocket.instances = [];
  }
  static get last(): FakeWebSocket {
    const ws = FakeWebSocket.instances.at(-1);
    if (!ws) throw new Error("还没有 WebSocket 连接");
    return ws;
  }

  readonly url: string;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closedByClient = false;

  constructor(url: string | URL) {
    this.url = String(url);
    FakeWebSocket.instances.push(this);
  }

  /** The local entry accepts the socket. A remote computer is not confirmed yet. */
  accept(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  /** Reaches the computer this socket is for. For a remote one the proxy adds its proof. */
  open(): void {
    this.accept();
    if (new URL(this.url).pathname.startsWith("/d/")) this.push(WS_UPSTREAM_OPEN_TEXT);
  }

  /** 服务端推一条。 */
  push(msg: WsServerMessage | Change | string): void {
    this.onmessage?.({ data: typeof msg === "string" ? msg : JSON.stringify(msg) });
  }

  /** 连接断了（服务端关闭、网络断）。 */
  drop(): void {
    this.readyState = 3;
    this.onclose?.();
  }

  close(): void {
    this.closedByClient = true;
    this.readyState = 3;
  }

  get since(): string | null {
    return new URL(this.url).searchParams.get("since");
  }

  send(): void {}
}

/** Reaches a remote computer and lets it answer the check that comes before the page may write to it. */
export async function reachRemote(socket: FakeWebSocket): Promise<void> {
  socket.open();
  await new Promise((resolve) => setTimeout(resolve));
}

/** Stands in for a running DevicesStore in every test of the file. Without one, no remote computer takes writes. */
export function followComputers(...ids: string[]): void {
  beforeEach(() => {
    for (const id of ids) registerDeviceLink(id, { writable: () => true, suspect: () => {} });
  });
}

export function installFakeWebSocket(): void {
  FakeWebSocket.reset();
  vi.stubGlobal("WebSocket", FakeWebSocket);
}

/** 推变化的小工具：seq 由调用者给。 */
export function messageChange(
  seq: number,
  type: "message.created" | "message.updated",
  message: Message,
): Change {
  return { seq, type, data: { message } };
}

export function sessionChange(seq: number, session: SessionState): Change {
  return { seq, type: "session.status", data: { session } };
}

export function healthChange(seq: number, health: HealthEntry): Change {
  return { seq, type: "health.updated", data: { health } };
}

export function changeOf<T extends Change["type"]>(seq: number, type: T, data: Extract<Change, { type: T }>["data"]): Change {
  return { seq, type, data } as Change;
}

// ---- 假浏览器通知（M4） ----

/** 假的 Notification：permission 和 requestPermission 可以改，弹出来的都记在 instances 里。 */
export class FakeNotification {
  static instances: FakeNotification[] = [];
  static permission: NotificationPermission = "granted";
  /** 用户在浏览器弹窗里点了什么；requestPermission 之后 permission 变成它。 */
  static answer: NotificationPermission = "granted";
  static requestPermission = vi.fn(async (): Promise<NotificationPermission> => {
    FakeNotification.permission = FakeNotification.answer;
    return FakeNotification.permission;
  });
  static get last(): FakeNotification {
    const n = FakeNotification.instances.at(-1);
    if (!n) throw new Error("还没弹过通知");
    return n;
  }

  readonly title: string;
  readonly options: NotificationOptions;
  onclick: (() => void) | null = null;
  closed = false;

  constructor(title: string, options: NotificationOptions = {}) {
    this.title = title;
    this.options = options;
    FakeNotification.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }
}

/** 换上假的 Notification；permission 是授权状态，null 表示这个浏览器根本没有通知接口。 */
export function installFakeNotification(permission: NotificationPermission | null = "granted"): void {
  FakeNotification.instances = [];
  FakeNotification.requestPermission.mockClear();
  FakeNotification.answer = "granted";
  if (permission === null) {
    vi.stubGlobal("Notification", undefined);
    return;
  }
  FakeNotification.permission = permission;
  vi.stubGlobal("Notification", FakeNotification);
}

/** 网页在不在前台：标签页可见并且窗口有焦点。 */
export function setForeground(foreground: boolean): void {
  vi.spyOn(document, "hasFocus").mockReturnValue(foreground);
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (foreground ? "visible" : "hidden") });
  window.dispatchEvent(new Event(foreground ? "focus" : "blur"));
  document.dispatchEvent(new Event("visibilitychange"));
}

// ---- 拖放、粘贴的假数据（jsdom 没有 DataTransfer 和 FileSystemEntry） ----

type FakeEntry = Pick<FileSystemEntry, "name" | "isFile" | "isDirectory">;

/** 文件夹里的一个文件。 */
export function fakeFileEntry(file: File): FakeEntry {
  return { name: file.name, isFile: true, isDirectory: false, file: (ok: (f: File) => void) => ok(file) } as FakeEntry;
}

/** 一个文件夹：readEntries 像浏览器一样分批给（每批 batch 项），最后给空数组；broken 时读就报错。 */
export function fakeFolderEntry(name: string, children: FakeEntry[], { batch = 100, broken = false } = {}): FakeEntry {
  const createReader = () => {
    let next = 0;
    return {
      readEntries: (ok: (entries: FakeEntry[]) => void, fail: (err: DOMException) => void) =>
        queueMicrotask(() => {
          if (broken) return fail(new DOMException("不让读", "NotReadableError"));
          ok(children.slice(next, next + batch));
          next += batch;
        }),
    };
  };
  return { name, isFile: false, isDirectory: true, createReader } as FakeEntry;
}

/** 拖进来、粘进来的数据：每一项是一个文件（File）或一个文件夹（fakeFolderEntry）。files 里文件夹是 0 字节的空名文件，和 macOS 上的浏览器一样。 */
export function fakeDropData(things: (File | FakeEntry)[]): { files: FileList; items: DataTransferItemList; types: string[] } {
  const asFile = (t: File | FakeEntry) => (t instanceof File ? t : new File([], t.name));
  const items = things.map((t) => ({
    kind: "file",
    type: "",
    getAsFile: () => asFile(t),
    webkitGetAsEntry: () => (t instanceof File ? fakeFileEntry(t) : t),
  }));
  return { files: things.map(asFile) as unknown as FileList, items: items as unknown as DataTransferItemList, types: ["Files"] };
}

/** 若当前网址是空锚点（否则不动显式路由），切到快照里排第一的未归档 PM 对话（无对话时不改网址，落到首页）。供专测对话页的旧套件复用。 */
export function openFirstConversation(snapshot: StateSnapshot): void {
  if (window.location.hash !== "" && window.location.hash !== "#") return;
  const archived = new Set(snapshot.pms.filter((p) => p.archivedAt != null).map((p) => p.id));
  const pmConvs = snapshot.conversations.filter((c) => c.conversation.kind !== "worker");
  const pool = pmConvs.filter((c) => c.conversation.pmId === null || !archived.has(c.conversation.pmId));
  const list = (pool.length > 0 ? pool : pmConvs).toSorted((a, b) => {
    const ta = a.messages.findLast((m) => !isQuietMessage(m))?.createdAt ?? a.conversation.createdAt;
    const tb = b.messages.findLast((m) => !isQuietMessage(m))?.createdAt ?? b.conversation.createdAt;
    return tb - ta || a.conversation.id - b.conversation.id;
  });
  const first = list[0];
  if (first !== undefined) window.history.replaceState(null, "", `/#/c/${first.conversation.id}`);
}
