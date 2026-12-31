import type { WorkerProgress } from "./checklist.ts";
import type { IdleGroupChange, TaskGroup, WorkQuery, WorkCapabilities } from "./task-groups.ts";
import type {
  Conversation,
  ConversationId,
  FallbackChoice,
  HealthEntry,
  HealthModule,
  Message,
  MessageId,
  PersonaChangeId,
  Pm,
  PmFallbackChoice,
  PmId,
  Project,
  ProjectFolder,
  ProjectFolderId,
  ProjectId,
  RateLimitWindow,
  RouterCommandId,
  RouterItemId,
  SessionId,
  SessionState,
  StopId,
  TaskGraph,
  TaskEdge,
  TaskGraphId,
  TaskNodeKey,
  WorkerId,
  WorkerKind,
  WorkerWorkspace,
} from "./domain.ts";
import type {
  DeviceRouterDigest,
  PostRouterCommandTarget,
  RouterCommandRecord,
  RouterItem,
  RouterSettings,
  RouterSlice,
} from "./router.ts";
import type { LedgerErrorCode, PersonaView } from "./ledger.ts";
import type { PmCapabilitiesStart } from "./pm-capabilities.ts";
import type { SandboxApprovalId, SandboxApprovalSummary } from "./sandbox-approval.ts";
import type { AppApprovalId, AppApprovalSummary } from "./app-approval.ts";
import type { TriggerId, TriggerRecord } from "./trigger.ts";
import type { PmLookSetting } from "./slimes.ts";
import type { WorkerLineSummary } from "./snapshot.ts";
import type { UserBlocker, UserBlockerId } from "./user-blockers.ts";
import type { AgentVendor, ModelCatalog, QuotaWindowKey } from "./vendors.ts";
import type { FileAction } from "./preview.ts";
import type { ServerInfo } from "./server-info.ts";
import type { DeviceFingerprint, MeshLinkKind } from "./mesh.ts";
import type { WaitingCoverage } from "./waiting-cards.ts";
import type { WorkerPick } from "./worker.ts";
import type { TurnId, TurnSummary } from "./turn.ts";
import {
  memoryOwnerKey,
  type MemoryEnvEntry,
  type MemoryFileDetail,
  type MemoryOwner,
  type MemoryTreeItem,
  type WorkerRoleId,
} from "./memory.ts";
import type { RemoveWorkerRoleResult, WorkerRoleDetail, WorkerRoleView } from "./worker-roles.ts";

export const API_PATHS = {
  auth: "/auth",
  state: "/api/state",
  dismissHealth: "/api/state/health/dismiss",
  messages: (conversationId: ConversationId) => `/api/conversations/${conversationId}/messages`,
  conversationsLookup: (q: { ids?: readonly ConversationId[]; workerIds?: readonly WorkerId[] }) =>
    `/api/conversations/lookup?ids=${(q.ids ?? []).join(",")}&workerIds=${(q.workerIds ?? []).join(",")}`,
  stop: (conversationId: ConversationId) => `/api/conversations/${conversationId}/stop`,
  endWorker: (conversationId: ConversationId) => `/api/conversations/${conversationId}/end`,
  rewind: (conversationId: ConversationId) => `/api/conversations/${conversationId}/rewind`,
  pmSideChats: (pmId: PmId) => `/api/pms/${pmId}/side-chats`,
  sideChatDraftSummary: (conversationId: ConversationId) => `/api/conversations/${conversationId}/side-chat/draft-summary`,
  returnSideChat: (conversationId: ConversationId) => `/api/conversations/${conversationId}/return-to-pm`,
  renameConversation: (conversationId: ConversationId) => `/api/conversations/${conversationId}/title`,
  pms: "/api/pms",
  pendingCards: (pmId: PmId) => `/api/pms/${pmId}/pending-cards`,
  waitingCards: (pmId: PmId, cursor: string | null = null) =>
    `/api/pms/${pmId}/pending-cards?${new URLSearchParams({ view: "waiting", ...(cursor !== null && { cursor }) })}`,
  taskGroups: (pmId: PmId, query: WorkQuery = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
    return `/api/pms/${pmId}/task-groups${params.size ? "?" + params.toString() : ""}`;
  },
  completedWork: (pmId: PmId, cursor: CompletedCursor | null) =>
    `/api/pms/${pmId}/completed${cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`}`,
  persona: (pmId: PmId) => `/api/pms/${pmId}/persona`,
  pmLook: (pmId: PmId) => `/api/pms/${pmId}/look`,
  pmPin: (pmId: PmId) => `/api/pms/${pmId}/pin`,
  pmFallback: (pmId: PmId) => `/api/pms/${pmId}/fallback`,
  fallback: "/api/fallback",
  handoverThreshold: "/api/handover-threshold",
  pmCapabilities: (pmId: PmId) => `/api/pms/${pmId}/capabilities`,
  routerCapabilities: "/api/router/capabilities",
  defaultCapabilities: "/api/defaults/capabilities",
  customizedCapabilities: "/api/capabilities/customized",
  projectSetupCommand: (projectId: ProjectId) => `/api/projects/${projectId}/setup-command`,
  projectRoles: (projectId: ProjectId, includeArchived?: boolean) =>
    `/api/projects/${projectId}/roles?v=2${includeArchived ? "&includeArchived=1" : ""}`,
  projectRole: (projectId: ProjectId, roleId: WorkerRoleId) => `/api/projects/${projectId}/roles/${roleId}?v=2`,
  projectRoleRestore: (projectId: ProjectId, roleId: WorkerRoleId) => `/api/projects/${projectId}/roles/${roleId}/restore?v=2`,
  memoryFiles: (owner: MemoryOwner) => `/api/memory/${memoryOwnerKey(owner)}/files`,
  memoryFile: (owner: MemoryOwner, path: string) =>
    `/api/memory/${memoryOwnerKey(owner)}/files/${path.split("/").map(encodeURIComponent).join("/")}`,
  memoryEnv: (owner: MemoryOwner) => `/api/memory/${memoryOwnerKey(owner)}/env`,
  revertPersonaChange: (changeId: PersonaChangeId) => `/api/persona-changes/${changeId}/revert`,
  renewSession: (pmId: PmId) => `/api/pms/${pmId}/renew-session`,
  archivePm: (id: PmId) => `/api/pms/${id}/archive`,
  unarchivePm: (id: PmId) => `/api/pms/${id}/unarchive`,
  retryMessage: (messageId: MessageId) => `/api/messages/${messageId}/retry`,
  continueTurn: (turnId: TurnId) => `/api/turns/${turnId}/continue`,
  messageTurnReply: (messageId: MessageId) => `/api/messages/${messageId}/turn-reply`,
  recheckUserBlocker: (id: UserBlockerId) => `/api/user-blockers/${id}/recheck`,
  decideSandboxApproval: (id: SandboxApprovalId) => `/api/sandbox-approvals/${id}/decide`,
  decideAppApproval: (id: AppApprovalId) => `/api/app-approvals/${id}/decide`,
  uploads: "/api/uploads",
  upload: (id: string, name: string) => `/api/uploads/${id}/${encodeURIComponent(name)}`,
  sentFile: (id: string, name: string) => `/api/sent-files/${id}/${encodeURIComponent(name)}`,
  models: "/api/models",
  quota: "/api/quota",
  pickFolder: "/api/pick-folder",
  desktopWindowMinSize: "/api/desktop/window-min-size",
  sentFileAction: (messageId: MessageId, index: number, action: FileAction) => `/api/messages/${messageId}/files/${index}/${action}`,
  attachmentAction: (id: string, action: FileAction) => `/api/attachments/${id}/${action}`,
  pmTriggers: (pmId: PmId) => `/api/pms/${pmId}/triggers`,
  trigger: (triggerId: TriggerId) => `/api/triggers/${triggerId}`,
  commands: (conversationId: ConversationId) => `/api/conversations/${conversationId}/commands`,
  files: (conversationId: ConversationId, q: string) => `/api/conversations/${conversationId}/files?q=${encodeURIComponent(q)}`,
  pmTerminals: (pmId: PmId) => `/api/pms/${pmId}/terminals`,
  terminal: (terminalId: string) => `/api/terminals/${encodeURIComponent(terminalId)}`,
  terminalWs: (terminalId: string) => `/api/terminals/${encodeURIComponent(terminalId)}/ws`,
  pmFilesList: (pmId: PmId, folderId: ProjectFolderId, relPath: string, cursor?: string | null) => {
    const query: Record<string, string> = { folderId: String(folderId), path: relPath };
    if (cursor) query.cursor = cursor;
    return `/api/pms/${pmId}/files/list?${new URLSearchParams(query).toString()}`;
  },
  pmFilesSearch: (pmId: PmId, folderId: ProjectFolderId | null, q: string) => {
    const qs = new URLSearchParams({ q });
    if (folderId !== null) qs.set("folderId", String(folderId));
    return `/api/pms/${pmId}/files/search?${qs.toString()}`;
  },
  pmFilesContent: (pmId: PmId, folderId: ProjectFolderId, relPath: string) =>
    `/api/pms/${pmId}/files/content?${new URLSearchParams({ folderId: String(folderId), path: relPath }).toString()}`,
  pmFilesAction: (pmId: PmId, action: FileAction) => `/api/pms/${pmId}/files/action/${action}`,
  ws: "/api/ws",
  selfReload: "/api/self-reload",
  update: "/api/update",
  updateCheck: "/api/update/check",
  resources: "/api/resources",
  resourceDecision: "/api/resources/decision",
  resourceCleanup: "/api/resources/cleanup",

  routerDigest: "/api/router/digest",
  routerItems: "/api/router/items",
  askAnswer: (messageId: MessageId) => `/api/asks/${messageId}/answer`,
  routerItemResolve: (id: RouterItemId) => `/api/router/items/${id}/resolve`,
  routerItemDecide: (id: RouterItemId) => `/api/router/items/${id}/decide`,
  routerItemArchive: (id: RouterItemId) => `/api/router/items/${id}/archive`,
  routerReportsArchiveAll: "/api/router/reports/archive-all",
  routerSettings: "/api/router/settings",
  routerCommands: "/api/router/commands",
  routerCommandRetry: (id: RouterCommandId) => `/api/router/commands/${id}/retry`,
  routerTargetOps: "/api/router/target-ops",
  taskGraphDecide: (graphId: TaskGraphId, nodeKey: TaskNodeKey) =>
    `/api/task-graphs/${graphId}/nodes/${encodeURIComponent(nodeKey)}/decide`,
  taskGraphSkip: (graphId: TaskGraphId, nodeKey: TaskNodeKey) =>
    `/api/task-graphs/${graphId}/nodes/${encodeURIComponent(nodeKey)}/skip`,
  taskGraphCancel: (graphId: TaskGraphId) => `/api/task-graphs/${graphId}/cancel`,

  devices: "/api/devices",
  device: (id: DeviceId) => `/api/devices/${id}`,

  peerName: "/api/peer/name",
  peerRenamed: "/api/peer/renamed",
  peerTrust: "/api/peer/trust",
  peerLease: "/api/peer/lease",
  peerFeishuInbound: "/api/peer/feishu/inbound",
  peerFeishuInboundState: "/api/peer/feishu/inbound-state",
  peerFeishuChats: "/api/peer/feishu/chats",
  peerFeishuApp: "/api/peer/feishu/app",
  peerRouterConfig: "/api/peer/router/config",

  account: "/api/account",
  accountLogin: "/api/account/login",
  accountLogout: "/api/account/logout",
  accountApprovalBegin: (requestId: string) => `/api/account/approvals/${encodeURIComponent(requestId)}/begin`,
  accountApprovalAnswer: (requestId: string) => `/api/account/approvals/${encodeURIComponent(requestId)}/answer`,
  accountPriority: "/api/account/priority",

  pushKey: "/api/push/key",
  pushSubscriptions: "/api/push/subscriptions",
  pushUnsubscribe: "/api/push/unsubscribe",

  feishu: "/api/feishu",
  feishuRegistration: "/api/feishu/registration",
  feishuCredentials: "/api/feishu/credentials",
  feishuBindCode: "/api/feishu/bind-code",
  feishuChatPolicy: (pmId: PmId) => `/api/feishu/chats/${pmId}/policy`,
  feishuResync: "/api/feishu/resync",
  feishuDisconnect: "/api/feishu/disconnect",

  authStatus: "/api/auth/status",
  health: "/api/health",
  browserSessions: "/api/sessions",
  browserSession: (id: string) => `/api/sessions/${encodeURIComponent(id)}`,
  logoutAll: "/api/sessions/logout-all",
  loginLinks: "/api/login-links",

  vendorSyncPreview: "/api/vendor-sync/preview",
  vendorSyncChoice: "/api/vendor-sync/choice",
  vendorSyncApply: "/api/vendor-sync/apply",

  providers: "/api/providers",
  providerInstall: (vendor: string) => `/api/providers/${encodeURIComponent(vendor)}/install`,
  providerUpdate: (vendor: string) => `/api/providers/${encodeURIComponent(vendor)}/update`,
  providerJobCancel: (vendor: string) => `/api/providers/${encodeURIComponent(vendor)}/job/cancel`,
  providerGitInstall: "/api/providers/environment/git/install",
  providerAuthStart: (vendor: string) => `/api/providers/${encodeURIComponent(vendor)}/auth/start`,
  providerAuthSubmit: (vendor: string) => `/api/providers/${encodeURIComponent(vendor)}/auth/submit`,
  providerAuthCancel: (vendor: string) => `/api/providers/${encodeURIComponent(vendor)}/auth/cancel`,
  providerAuthApiKey: (vendor: string) => `/api/providers/${encodeURIComponent(vendor)}/auth/api-key`,
  providerAuthLogout: (vendor: string) => `/api/providers/${encodeURIComponent(vendor)}/auth/logout`,
} as const;

export interface StopConversationResponse {
  stopId: StopId | null;
}

export interface ConversationSnapshot {
  conversation: Conversation;
  messages: Message[];
  hasMore: boolean;
  /** Same contract as `MessagesPage.turns`, for the snapshot's message window plus the session's running turn. */
  turns?: readonly TurnSummary[];
  workerId?: WorkerId;
  workerEnded?: boolean;
  endState?: import("./task-groups.ts").WorkerEndState;
  workerLine?: WorkerLineSummary;
  workerBranch?: string | null;
  progress?: WorkerProgress;
  /** Present only while the user's stop is in force: how many messages wait for the resume. */
  heldNotices?: number;
  workerWorkspace?: WorkerWorkspace;
  workerKind?: WorkerKind;
  workerGroup?: string;
  taskGroup?: TaskGroup;
}

export interface StateSnapshot {
  openGroupPmIds?: PmId[];
  idleRevisions?: Record<PmId, number>;
  workCapabilities?: WorkCapabilities & { windows?: boolean };
  seq: number;
  pms: Pm[];
  projects: Project[];
  folders: ProjectFolder[];
  conversations: ConversationSnapshot[];
  sessions: SessionState[];
  health: HealthEntry[];
  /** Absent on a computer that runs a version from before triggers. */
  triggers?: TriggerRecord[];
  /** Always empty: released web builds connected to this computer read it unconditionally. */
  schedules: never[];
  router: RouterSlice;
  fallback?: FallbackChoice;
  handoverThreshold?: number;
  activeTaskGraphs: TaskGraph[];
  pendingSandboxApprovals?: SandboxApprovalSummary[];
  pendingAppApprovals?: AppApprovalSummary[];
  /** Absent on a computer that cannot page its waiting cards. */
  waitingCoverage?: WaitingCoverage;
  server: ServerInfo;
  bootId?: string;
}

export type LedgerSnapshot = Omit<StateSnapshot, "server" | "bootId">;

export interface ConversationsLookup {
  conversations: ConversationSnapshot[];
  sessions: SessionState[];
}

export interface MessagesPage {
  messages: Message[];
  hasMore: boolean;
  /** Turns that produced or took a message on this page, plus running turns; older daemons omit this field. */
  turns?: readonly TurnSummary[];
}

export interface PostMessageRequest {
  clientId: string;
  text: string;
  attachmentIds?: string[];
  workerPick?: WorkerPick;
}

export interface DismissHealthRequest {
  module: HealthModule;
  vendor?: AgentVendor | null;
}

export interface PostMessageResponse {
  messageId: MessageId;
}

export interface ApiErrorBody {
  error: string;
  code?: ApiErrorCode;
}

export type ApiErrorCode = LedgerErrorCode | "device_offline" | "device_not_found";

export interface CreatePmRequest {
  name: string;
  vendor?: AgentVendor;
  defaultModel?: string | null;
  effort?: string | null;
  persona: string;
  folder?: string;
  capabilities?: PmCapabilitiesStart;
}

export interface CreatePmResponse {
  pmId: PmId;
  conversationId: ConversationId;
}

export type PersonaResponse = PersonaView;

export interface EditPersonaRequest {
  text?: string;
  vendor?: AgentVendor;
  model?: string | null;
  effort?: string | null;
  reason?: string;
}

export type PmLookRequest = PmLookSetting;

export interface PmLookResponse {
  pm: Pm;
}

export interface PmPinRequest {
  pinned: boolean;
}

export interface PmPinResponse {
  bootId?: string;
  seq?: number;
  pm: Pm;
}

export interface EditPersonaResponse {
  changed: boolean;
  persona: PersonaView;
}

export interface MemorySharedFileInfo {
  /** Relative path inside PM's shared/ directory (without leading shared/). */
  readonly path: string;
  readonly bytes: number;
}

export interface MemoryTreeResponse {
  items: MemoryTreeItem[];
  totalBytes: number;
  /** PM owner only: map from PM tree path (shared/<relPath>) to active role reference count (> 0). */
  sharedRoleRefCounts?: Readonly<Record<string, number>>;
  /** Role owner only: available files in the owning PM's shared/ directory (relPath without leading shared/). */
  sharedFiles?: readonly MemorySharedFileInfo[];
}

export type MemoryFileResponse = MemoryFileDetail;

export interface PutMemoryFileRequest {
  content: string;
  createOnly?: boolean;
}

export interface PutMemoryFileResponse {
  file: MemoryFileDetail;
  totalBytes: number;
}

export interface MemoryEnvResponse {
  entries: MemoryEnvEntry[];
}

export interface PutMemoryEnvRequest {
  entries: MemoryEnvEntry[];
}

export interface PutMemoryEnvResponse {
  entries: MemoryEnvEntry[];
}

export interface WorkerRolesListResponse {
  roles: WorkerRoleView[];
}

export interface CreateWorkerRoleRequest {
  name: string;
  summary: string;
  text?: string;
  reason?: string;
}

export interface UpdateWorkerRoleRequest {
  name?: string;
  summary?: string;
  text?: string;
  reason?: string;
}

export interface WorkerRoleMutationResponse {
  role: WorkerRoleDetail;
  changed: boolean;
  created: boolean;
}

export type WorkerRoleResponse = WorkerRoleDetail;

export type RemoveWorkerRoleResponse = RemoveWorkerRoleResult;

/** The web form offers clocks only; command triggers come from the PM, which knows the read-only sandbox they run in. */
export interface AddTriggerRequest {
  name: string;
  body: string;
  daily?: string;
  everyMinutes?: number;
}

export interface SetTriggerEnabledRequest {
  toggleVersion?: string;
  enabled: boolean;
}

export const REFRESH_UNUSABLE = "unusable";

export interface ModelsResponse {
  catalogs: ModelCatalog[];
}

export type QuotaRefreshOutcome = "ok" | "unavailable" | "failed";

/** One quota-capable vendor whose CLI is installed. fetchedAt is the probe start time of the readings in groups. */
export interface VendorQuotaStatus {
  vendor: AgentVendor;
  fetchedAt: number | null;
  refreshing: boolean;
  lastAttempt: { at: number; outcome: QuotaRefreshOutcome } | null;
}

/** groups holds the last good reading per vendor; daemons older than vendors status omit it. */
export interface QuotaResponse {
  groups: Array<{ vendor?: AgentVendor; id: string; windows: Partial<Record<QuotaWindowKey, RateLimitWindow>> }>;
  vendors?: VendorQuotaStatus[];
}

export const QUOTA_REFRESH_PARAM = "refresh";

export interface ComposerCommand {
  name: string;
  description: string;
  argumentHint?: string;
  builtin?: true;
}

export const HUB_COMPOSER_COMMANDS: readonly ComposerCommand[] = [
  { name: "hub:worker", description: "Pick provider, model and effort for Workers" },
];

export interface CommandsResponse {
  commands: ComposerCommand[];
}

export interface FileEntry {
  path: string;
  root: string;
  insert: string;
}

export interface FilesResponse {
  entries: FileEntry[];
  truncated: boolean;
}

export interface RenewSessionResponse {
  handoverId: number;
}

export interface ArchivePmResponse {
  pm: Pm;
}

export interface RetryMessageRequest {
  vendor?: AgentVendor;
}

export interface RetryMessageResponse {
  messageId: MessageId;
}

export interface ContinueTurnRequest {
  vendor?: AgentVendor;
}

export interface ContinueTurnResponse {
  messageId: MessageId;
}

export interface PutFallbackRequest {
  vendor: FallbackChoice;
}

export interface PutFallbackResponse {
  vendor: FallbackChoice;
}

export interface PutPmFallbackRequest {
  vendor: PmFallbackChoice;
}

export interface PutPmFallbackResponse {
  pm: Pm;
}

export interface RewindMessageResponse {
  message: Message | null;
}

export interface PickFolderRequest {
  startDir?: string;
}

export interface PutProjectSetupCommandRequest {
  command: string | null;
}

export interface PutProjectSetupCommandResponse {
  project: Project;
}

export interface PickFolderResponse {
  path: string | null;
}

export interface DesktopWindowMinSizeRequest {
  width: number;
  height: number;
}

export interface DesktopWindowMinSizeResponse {
  applied: boolean;
  width: number;
  height: number;
}

export const CHANGE_TYPES = [
  "message.created",
  "message.updated",
  "session.status",
  "health.updated",
  "pm.created",
  "pm.updated",
  "pm.removed",
  "project.created",
  "project.updated",
  "folders.updated",
  "conversation.created",
  "conversation.purged",
  "session.created",
  "trigger.updated",
  "trigger.removed",
  "router.settings.updated",
  "router.capabilities.updated",
  "fallback.updated",
  "handover.threshold.updated",
  "router.item.created",
  "router.item.updated",
  "router.reports.archived_all",
  "router.command.created",
  "router.command.updated",
  "task_graph.created",
  "task_graph.updated",
  "turn.updated",
  "worker.ended",
  "session.activity",
  "tool.updated",
] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

export interface ChangeDataMap {
  "message.created": { message: Message };
  "message.updated": { message: Message };
  "session.status": { session: SessionState };
  "session.activity": Pick<SessionState, "sessionId" | "activeTurnId" | "toolActivity">;
  "tool.updated": { conversationId: ConversationId; messageId: MessageId; updatedAt: number; activity: import("./tool-activity.ts").ToolRecord };
  "health.updated": { health: HealthEntry };
  "pm.created": { pm: Pm };
  "pm.updated": { pm: Pm };
  "pm.removed": { pmId: PmId };
  "project.created": { project: Project };
  "project.updated": {
    project: Project;
    taskGroupsChanged?: { idleChanges?: IdleGroupChange[]; hasOpen?: boolean; current: TaskGroup | null; revision: number; groupIds: number[]; workerIds: number[] };
    /** An approval without a chat message opened or settled, so no message change announces it. */
    waitingCardsChanged?: { pmId: PmId };
  };
  "folders.updated": { projectId: ProjectId; folders: ProjectFolder[] };
  "conversation.created": { conversation: Conversation; workerId?: WorkerId; workerKind?: WorkerKind; workerGroup?: string; taskGroup?: TaskGroup; workerWorkspace?: WorkerWorkspace };
  "conversation.purged": { conversationId: ConversationId; purgedAt: number; endState?: import("./task-groups.ts").WorkerEndState };
  "session.created": { session: SessionState };
  "trigger.updated": { trigger: TriggerRecord };
  "trigger.removed": { triggerId: TriggerId };
  "router.settings.updated": { settings: RouterSettings };
  "router.capabilities.updated": { rev: number; writer: string; updatedAt: number };
  "fallback.updated": { vendor: FallbackChoice };
  "handover.threshold.updated": { tokens: number };
  "router.item.created": { item: RouterItem };
  "router.item.updated": { item: RouterItem };
  "router.reports.archived_all": { archivedIds: RouterItemId[]; updatedAt: number };
  "router.command.created": { command: RouterCommandRecord };
  "router.command.updated": { command: RouterCommandRecord };
  "task_graph.created": { graph: TaskGraph };
  "task_graph.updated": { graph: TaskGraph };
  "turn.updated": { turn: TurnSummary };
  "worker.ended": { conversationId: ConversationId; workerId: WorkerId; pmId: PmId; endedAt: number; endState?: import("./task-groups.ts").WorkerEndState };
}

export type Change = {
  [T in ChangeType]: { seq: number; type: T; data: ChangeDataMap[T] };
}[ChangeType];

interface ResyncMessage {
  type: "resync";
}

export interface AccountUpdatedMessage {
  type: "account.updated";
}

export interface TerminalChangedMessage {
  type: "terminal.changed";
  pmId: PmId;
}

export interface ModelsUpdatedMessage {
  type: "models.updated";
}

export type SessionStreamMode = "reset" | "append" | "clear";

export interface SessionStreamDeltaMessage {
  type: "session.stream";
  sessionId: SessionId;
  conversationId: ConversationId;
  streamSeq: number;
  mode: SessionStreamMode;
  delta?: string;
}

export type WsServerMessage = Change | ResyncMessage | AccountUpdatedMessage | TerminalChangedMessage | ModelsUpdatedMessage | SessionStreamDeltaMessage;

export interface HeartbeatMessage {
  type: "heartbeat";
}

export const WS_HEARTBEAT_TEXT = JSON.stringify({ type: "heartbeat" } satisfies HeartbeatMessage);

/** Sent by the entry computer's own proxy once a change stream has reached the other computer. */
export interface UpstreamOpenMessage {
  type: "upstream.open";
}

export const WS_UPSTREAM_OPEN_TEXT = JSON.stringify({ type: "upstream.open" } satisfies UpstreamOpenMessage);

export interface ReplayProbeMessage {
  type: "replay.probe";
  id: number;
}

export interface ReplayReadyMessage {
  type: "replay.ready";
  id: number;
}

export interface PresenceMessage {
  type: "presence";
  visible: boolean;
  deviceId: DeviceId | null;
  conversationId: ConversationId | null;
}

export type WsClientMessage = PresenceMessage;

export type DeviceId = string;

const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isDeviceId(value: string): value is DeviceId {
  return DEVICE_ID_PATTERN.test(value);
}

export const DEVICE_PROXY_PREFIX = "/d";

export function devicePath(device: DeviceId | null, path: string): string {
  return device === null ? path : `${DEVICE_PROXY_PREFIX}/${device}${path}`;
}

export const PEER_CLIENT_SCOPE_HEADER = "x-agent-hub-client-scope";
export const PEER_LOOPBACK_BRIDGE_HEADER = "x-agent-hub-loopback-bridge";

export const ENTRY_ONLY_API_PREFIXES: readonly string[] = ["/api/devices", "/api/account", "/api/sessions", "/api/login-links", "/api/push/", "/api/auth/", "/api/health", "/api/self-reload", "/api/update", "/api/desktop/"];

export const DEVICE_OFFLINE_WS_CLOSE_CODE = 4502;
export const DEVICE_OFFLINE_REASON = "device_offline";

export interface DeviceInfo {
  id: DeviceId;
  name: string;
  platform: string;
  self: boolean;
  online: boolean;
  link: MeshLinkKind | null;
  fingerprint: DeviceFingerprint | null;
}

export interface DevicesResponse {
  devices: DeviceInfo[];
}

export interface RenameDeviceRequest {
  name: string;
}

export interface StartLoginRequest {
  relayUrl?: string;
  githubClientId?: string;
}

export interface AnswerApprovalRequest {
  match: boolean;
}

export interface SetCenterPriorityRequest {
  priority: DeviceId[];
}

export interface PushKeyResponse {
  publicKey: string;
}

export interface PushSubscribeRequest {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushUnsubscribeRequest {
  endpoint: string;
}

export interface PushPayload {
  title: string;
  url: string;
  tag: string;
}

export interface AuthStatusResponse {
  status: "active" | "unauthenticated";
}

export interface BrowserSessionInfo {
  id: string;
  userAgent: string;
  createdAt: number;
  lastSeenAt: number;
  current: boolean;
}

export interface BrowserSessionsResponse {
  sessions: BrowserSessionInfo[];
}

export interface LoginLinkResponse {
  url: string;
  expiresAt: number;
}

export interface RouterItemsPage {
  items: RouterItem[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface RouterCommandsPage {
  commands: RouterCommandRecord[];
  nextCursor: string | null;
  hasMore: boolean;
}

export type { PostRouterCommandTarget } from "./router.ts";

export type RouterItemsKind = "report";

export type ResolveRouterItemRequest =
  | {
      clientId: string;
      optionIndex?: number | null;
      choice?: string | null;
      note?: string;
    }
  | {
      action: "archive";
    };

export interface ResolveRouterItemResponse {
  item: RouterItem;
  messageId?: MessageId;
}

export interface RecheckUserBlockerResponse {
  blocker: UserBlocker;
  resolved: boolean;
}

export interface ArchiveAllReportsResponse {
  archivedIds: RouterItemId[];
  updatedAt: number;
}

export interface UpdateRouterSettingsRequest {
  vendor: AgentVendor | null;
  model: string | null;
  effort: string | null;
}

export interface UpdateRouterSettingsResponse {
  settings: RouterSettings;
}

export interface PostRouterCommandRequest {
  clientId: string;
  text: string;
  attachmentIds?: string[];
  target?: PostRouterCommandTarget;
  /** Router itself plans the text: a leading `@name` is not forwarded straight to that project, and `target` is not allowed. */
  routerOnly?: boolean;
}

export interface PostRouterCommandResponse {
  command: RouterCommandRecord;
}

export interface RetryRouterCommandRequest {
  /** Client-generated id of this retry; the daemon stores it as the new run's `plan.retryId`. */
  retryId: string;
  /** `plan.retryId` of the failed run being retried, null for the command's first run. A retry of any other run is rejected. */
  fromRetryId: string | null;
}

/** Opaque paging token from a CompletedWorkPage; clients pass it back unchanged. */
export type CompletedCursor = string & { readonly __brand: "CompletedCursor" };

export interface CompletedStep {
  key: TaskNodeKey;
  title: string;
  skipped: boolean;
  done?: boolean;
  workerIds?: WorkerId[];
  summary?: string | null;
}

/** A finished Task Graph or a finished Worker that no Task Graph step owns. */
export type CompletedWorkItem =
  | {
      kind: "graph";
      graphId: TaskGraphId;
      title: string;
      outcome: "done" | "cancelled";
      finishedAt: number;
      prUrl: string | null;
      steps: CompletedStep[];
      edges: TaskEdge[];
    }
  | {
      kind: "worker";
      conversationId: ConversationId;
      workerId: WorkerId;
      workerKind?: WorkerKind;
      workerGroup?: string;
      taskGroup?: TaskGroup;
      title: string;
      outcome: import("./task-groups.ts").WorkerEndOutcome;
      endState?: import("./task-groups.ts").WorkerEndState;
      finishedAt: number;
      prUrl: string | null;
    };

export interface CompletedWorkPage {
  /** Newest finishedAt first; ties break by kind then id, descending, so pages never overlap or skip. */
  items: CompletedWorkItem[];
  /** Finished graphs plus finished standalone Workers for this PM, counted when the page was read. */
  total: number;
  next: CompletedCursor | null;
}

export interface DecideTaskNodeRequest {
  clientId: string;
  askMessageId?: MessageId;
  choice?: string | null;
  note?: string | null;
}

export interface DecideTaskNodeResponse {
  graph: TaskGraph;
  messageId: MessageId | null;
}

export interface SkipTaskNodeRequest {
  reason?: string;
}

export interface SkipTaskNodeResponse {
  graph: TaskGraph;
  messageId: MessageId | null;
}

export interface CancelTaskGraphRequest {
  reason?: string;
}

export interface CancelTaskGraphResponse {
  graph: TaskGraph;
  messageId: MessageId | null;
}

export type SelfReloadState = "idle" | "building" | "draining" | "restarting";

export interface SelfReloadStatus {
  state: SelfReloadState;
  build: boolean;
  requestedAt: number | null;
  deadlineAt: number | null;
  overdue: boolean;
  busy: string[];
  unresumable: string[];
  lastFailure: string | null;
}

export interface SelfReloadRequestBody {
  build?: boolean;
  cancel?: boolean;
  status?: boolean;
}

export interface SelfReloadResponse {
  text: string;
  status: SelfReloadStatus;
}
