import type { WorkPage, WorkQuery } from "./task-groups.ts";
import type {
  ArchiveAllReportsResponse,
  RecheckUserBlockerResponse,
  CancelTaskGraphRequest,
  CancelTaskGraphResponse,
  Change,
  SessionStreamDeltaMessage,
  ConversationsLookup,
  DecideTaskNodeRequest,
  DecideTaskNodeResponse,
  CompletedCursor,
  CompletedWorkPage,
  LedgerSnapshot,
  MemoryTreeResponse,
  MessagesPage,
  ResolveRouterItemRequest,
  ResolveRouterItemResponse,
  RouterItemsPage,
  SkipTaskNodeRequest,
  SkipTaskNodeResponse,
  UpdateRouterSettingsRequest,
} from "./api.ts";
import type { StartSideChatRequest, StartSideChatResponse, DraftSideChatSummaryResponse, ReturnSideChatRequest, ReturnSideChatResponse, RenameSideChatResponse } from "./side-chat.ts";
import type { Attachment } from "./attachments.ts";
import type { PendingCard, WaitingCardsPage } from "./waiting-cards.ts";
import type { FeishuMessageOrigin } from "./feishu.ts";
import type { DeliverySuffix, DriverEvent, SessionPreambleOptions } from "./driver.ts";
import type { UpstreamGitNav } from "./handoff-nav.ts";
import type { AnyActionRow, ReviewVerifyParams } from "./actions.ts";
import type {
  AgentRole,
  Conversation,
  ConversationId,
  FallbackChoice,
  HealthModule,
  Message,
  MessageId,
  PersonaChange,
  PersonaChangeId,
  Pm,
  PmFallbackChoice,
  PmId,
  Project,
  ProjectFolder,
  ProjectFolderId,
  ProjectId,
  RouterItemId,
  SessionId,
  StopId,
  TaskGraphId,
  TaskNodeKey,
  WorkerRecord,
  WorkerId,
  WorkerStatus,
  Unsubscribe,
} from "./domain.ts";
import type { DeviceRouterDigest, RouterConfigSyncPayload, RouterSettings } from "./router.ts";
import type { HandoverId, LedgerHandoverWork } from "./handover.ts";
import type { HubArgs, HubCommand, HubResult, HubVendorQuota, ProjectCard, WorkerPr, WorkerPrProbeResult } from "./hub.ts";
import type { CapabilitiesPatch, CapabilityPolicy, CapabilityScope, PmCapabilitiesStart, ScopeCapabilities, WorkerCapabilities } from "./pm-capabilities.ts";
import type { PmLookSetting, SlimeLook } from "./slimes.ts";
import type { ReviewCheckout, ReviewSnapshot, ReviewVerifyResult, ReviewVersion } from "./review.ts";
import type {
  DecideSandboxApprovalRequest,
  DecideSandboxApprovalResponse,
  SandboxApprovalId,
  SandboxApprovalRecord,
} from "./sandbox-approval.ts";
import type { AppApprovalId, DecideAppApprovalRequest, DecideAppApprovalResponse } from "./app-approval.ts";
import type { SelfReloadStatus } from "./api.ts";
import type { TriggerId, TriggerRecord } from "./trigger.ts";
import { API_ERRORS } from "./errors.ts";
import type { AgentVendor, ModelCatalog } from "./vendors.ts";
import type { UserBlockerId } from "./user-blockers.ts";
import type { WorkerPick } from "./worker.ts";
import type { TurnId } from "./turn.ts";
import type { TurnReplyView } from "./turn-reply.ts";
import type { HubFileArg } from "./deliverables.ts";
import type { SentFile } from "./sent-files.ts";
import type { MemoryEnvEntry, MemoryFileDetail, MemoryOwner, MemoryTreeItem, WorkerRoleId } from "./memory.ts";
import type { MemoryFinding } from "./memory-audit.ts";
import type {
  RemoveWorkerRoleResult,
  ResolvedWorkerRole,
  RoleCatalogLine,
  SessionWorkerRole,
  SetWorkerRoleInput,
  SetWorkerRoleResult,
  UpdateWorkerRoleInput,
  WorkerRoleDetail,
  WorkerRoleView,
} from "./worker-roles.ts";

export const LEDGER_ERROR_CODES = ["invalid", "not_found", "forbidden", "conflict", "git_failed"] as const;
export type LedgerErrorCode = (typeof LEDGER_ERROR_CODES)[number];

export const LEDGER_ERROR_HTTP_STATUS: Readonly<Record<LedgerErrorCode, number>> = {
  invalid: API_ERRORS.invalid.status,
  not_found: API_ERRORS.not_found.status,
  forbidden: API_ERRORS.forbidden.status,
  conflict: API_ERRORS.conflict.status,
  git_failed: API_ERRORS.git_failed.status,
};

export class LedgerRequestError extends Error {
  readonly code: LedgerErrorCode;
  constructor(code: LedgerErrorCode, message: string) {
    super(message);
    this.name = "LedgerRequestError";
    this.code = code;
  }
}

export class ConversationNotFoundError extends Error {
  readonly code = "conversation_not_found";
  readonly conversationId: ConversationId;
  constructor(conversationId: ConversationId) {
    super(`conversation ${conversationId} not found`);
    this.name = "ConversationNotFoundError";
    this.conversationId = conversationId;
  }
}

export interface ComposerTarget {
  sessionId: SessionId;
  vendor: string;
  cwd: string;
  addDirs: string[];
  fileRoots: string[];
}

export interface PostUserMessageInput {
  conversationId: ConversationId;
  clientId: string;
  text: string;
  attachments?: Attachment[];
  workerPick?: WorkerPick;
  origin?: FeishuMessageOrigin;
}

export interface PostUserMessageResult {
  messageId: MessageId;
}

export type ChangesSince = { kind: "ok"; changes: Change[] } | { kind: "resync" };

export type StreamSubscription = Unsubscribe & { flushPending(): void };

export type LedgerActor = { kind: "user" } | { kind: "session"; sessionId: SessionId };

export interface CreatePmInput {
  name: string;
  vendor?: AgentVendor;
  defaultModel?: string | null;
  effort?: string | null;
  persona: string;
  folder?: string;
  capabilities?: PmCapabilitiesStart;
  look?: SlimeLook;
}

export interface CreatePmResult {
  pm: Pm;
  conversation: Conversation;
  sessionId: SessionId;
  project: Project | null;
}

export type ResolveFolder = (path: string) => string;

export interface PersonaView {
  pmId: PmId;
  text: string;
  vendor: AgentVendor;
  model: string | null;
  effort: string | null;
  switchingToVendor?: AgentVendor | null;
  memoryFileCount?: number | null;
  envKeyCount?: number;
  workerRoleCount?: number;
  findings?: readonly MemoryFinding[];
  changes: PersonaChange[];
  revertableChangeId: PersonaChangeId | null;
}

export interface EditPersonaInput {
  text?: string;
  vendor?: AgentVendor;
  model?: string | null;
  effort?: string | null;
  reason?: string;
}

export interface EditPersonaResult {
  change: PersonaChange | null;
  persona: PersonaView;
}

export interface SyncPersonaFilesResult {
  recordedPmIds: PmId[];
  rewrittenPmIds: PmId[];
}

export interface LaunchContext {
  handoverAt?: number | null;
  naturalReport?: boolean;
  reviewWorkspace?: import("./review.ts").ReviewWorkspace;
  sessionId: SessionId;
  role: AgentRole;
  conversationId: ConversationId;
  pm: { id: PmId; name: string; vendor?: AgentVendor; persona: string; personaRevision?: number };
  project: ProjectCard | null;
  roles?: readonly RoleCatalogLine[];
  worker: WorkerRecord | null;
  workerRole?: SessionWorkerRole | null;
  workerCapabilities?: WorkerCapabilities;
  design?: true;
  outerSandboxApproval?: SandboxApprovalRecord | null;
  vendor?: AgentVendor;
}

export interface PersonaUpdate {
  revision: number;
  persona: { text: string; bySelf: boolean } | null;
}

export interface WorktreeTask {
  workerId: WorkerId;
  sessionId: SessionId;
  repo: string;
  worktreePath: string;
  checkout:
    | { kind: "branch"; branch: string; base?: string; expected?: string }
    | { kind: "review"; branch: string; expected?: string; independent?: { preflight: ReviewVersion; identity: string | null; generation: number } }
    | { kind: "detached"; base?: string; expected?: string };
  status: WorkerStatus;
  setupCommand: string | null;
}

export type BranchTipFinding =
  | { kind: "remote_ahead"; remote: string; local: string }
  | { kind: "local_ahead"; remote: string; remoteSha: string }
  | { kind: "remote_rewound"; remote: string; local: string; remoteSha: string }
  | { kind: "diverged"; remote: string; local: string; remoteSha: string }
  | { kind: "fetch_failed"; remote: string; error: string }
  | { kind: "no_remote" }
  | { kind: "ambiguous_remote"; remotes: string[] }
  | { kind: "expected_missing"; expected: string };

export type FastForwardOutcome =
  | { kind: "up_to_date" }
  | { kind: "fast_forwarded"; from: string; to: string }
  | { kind: "dirty"; to: string }
  | { kind: "failed"; to: string; error: string };

/** What a Worker is told about how its starting commit was chosen. */
export interface WorkspaceCheckoutNote {
  branch: string;
  commit: string;
  findings: readonly BranchTipFinding[];
  sync?: FastForwardOutcome;
}

/** `wait` while another Worker on the same worktree has not fully exited. */
export type WorktreeSyncTask =
  | { kind: "wait" }
  | { kind: "sync"; repo: string; worktreePath: string; branch: string; expected: string | null };

export interface SetupOutcome {
  kind: "ok" | "failed" | "timeout" | "stopped";
  command: string;
  exitCode: number | null;
  signal: string | null;
  error: string | null;
  timeoutMs: number;
  durationMs: number;
  tail: string;
  logPath: string;
  logError: string | null;
}

export type WorkspaceProbe =
  | { kind: "ok"; isRepoWithCommit: boolean; hasUncommittedChanges: boolean | null }
  | { kind: "failed"; error: string };

export type ResolvedTerminalHubTarget =
  | { readonly ok: true; readonly pmId: PmId; readonly folderId?: ProjectFolderId | null }
  | { readonly ok: false; readonly code: LedgerErrorCode; readonly message: string };

export type TerminalHubOutcome =
  | { readonly ok: true; readonly text: string; readonly data: unknown }
  | { readonly ok: false; readonly code: LedgerErrorCode; readonly message: string };

export interface HubCallContext {
  reviewPreflight?: ReviewVersion;
  currentReview?: import("./review.ts").ReviewCheck;
  dispatchScope?: { pmId: number; projectId: number; folder: string; updatedAt: number; replayOnly: boolean };
  routerDeliveryId?: string;
  capabilityInventory?: import("./pm-capabilities.ts").CapabilityInventory;
  workspace?: WorkspaceProbe;
  pr?: WorkerPrProbeResult;
  prError?: string | null;
  transcript?: string | null;
  modelCatalogs?: readonly ModelCatalog[];
  vendorQuotas?: Readonly<Partial<Record<AgentVendor, HubVendorQuota>>>;
  graphPrs?: Readonly<Record<string, WorkerPr>>;
  selfReload?: SelfReloadStatus;
  sharedFiles?: readonly SentFile[];
  terminalOutcome?: TerminalHubOutcome;
}

export type GraphPrTarget = { cwd: string; branch: string } | { cwd: string; prUrl: string };

export interface WorkerHandoffNavSourceTarget {
  readonly key: TaskNodeKey;
  readonly title: string;
  readonly workerId: WorkerId | null;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly baseCommit: string | null;
  readonly recordedHead: string | null;
  readonly prevVerifiedSha: string | null;
  readonly isReviewStep: boolean;
}

export interface WorkerHandoffNavTarget {
  readonly graphId: TaskGraphId;
  readonly workerId: WorkerId;
  readonly repoFolder: string | null;
  readonly sources: readonly WorkerHandoffNavSourceTarget[];
}

export type { StopId };

export interface StopEvent {
  readonly conversationId: ConversationId;
  readonly sessionId: SessionId;
  readonly stopId?: StopId;
  /** Stopped by hand: background commands go too, or the vendor would start a turn when one ends. */
  readonly manual?: true;
}

export interface StopSettlementState {
  readonly driverBusy: boolean;
  readonly setupActive: boolean;
}

export interface Ledger extends LedgerHandoverWork {
  postUserMessage(input: PostUserMessageInput): PostUserMessageResult;
  composerTarget(conversationId: ConversationId): ComposerTarget;
  requestStop(conversationId: ConversationId): StopId | null | void;
  startSideChat(input: Omit<StartSideChatRequest, "attachmentIds"> & { pmId: PmId; attachments?: Attachment[] }): StartSideChatResponse;
  draftSideChatSummary(id: ConversationId): DraftSideChatSummaryResponse;
  returnSideChatToPm(input: ReturnSideChatRequest & { conversationId: ConversationId }): ReturnSideChatResponse;
  renameSideChat(id: ConversationId, title: string): RenameSideChatResponse;
  endWorkerConversation(conversationId: ConversationId): void;
  rewindLastUserMessage(conversationId: ConversationId): Message | null;
  snapshot(): LedgerSnapshot;
  messagesAfter(conversationId: ConversationId, after: MessageId, limit: number): Message[];
  messagesBefore(conversationId: ConversationId, before: MessageId): MessagesPage;
  lookupConversations(query: { ids: readonly ConversationId[]; workerIds: readonly WorkerId[] }): ConversationsLookup;
  pendingCards(pmId: PmId): PendingCard[];
  /** Postcondition: one page of everything waiting on the user in this project, including cards whose message is gone. */
  waitingCards(pmId: PmId, cursor: string | null): WaitingCardsPage;
  taskGroupPage(pmId: PmId, query: WorkQuery): WorkPage;
  completedWork(pmId: PmId, cursor: CompletedCursor | null, limit: number): CompletedWorkPage;
  currentChangeSeq(): number;
  changesSince(seq: number): ChangesSince;
  onStream(listener: (event: SessionStreamDeltaMessage) => void, replay?: boolean): StreamSubscription;
  streamPreview(sessionId: SessionId): string | undefined;
  onChange(listener: (change: Change) => void): Unsubscribe;

  getPersona(pmId: PmId): PersonaView;
  listWorkerRoles(projectId: ProjectId, options?: { includeArchived?: boolean }): WorkerRoleView[];
  getWorkerRole(projectId: ProjectId, name: string): WorkerRoleDetail;
  getWorkerRoleById(projectId: ProjectId, roleId: WorkerRoleId): WorkerRoleDetail;
  setWorkerRole(actor: LedgerActor, projectId: ProjectId, name: string, input: SetWorkerRoleInput): SetWorkerRoleResult;
  updateWorkerRoleById(
    actor: LedgerActor,
    projectId: ProjectId,
    roleId: WorkerRoleId,
    input: UpdateWorkerRoleInput,
  ): SetWorkerRoleResult;
  removeWorkerRole(actor: LedgerActor, projectId: ProjectId, name: string, reason?: string | null): RemoveWorkerRoleResult;
  archiveWorkerRoleById(actor: LedgerActor, projectId: ProjectId, roleId: WorkerRoleId, reason?: string | null): RemoveWorkerRoleResult;
  restoreWorkerRole(actor: LedgerActor, projectId: ProjectId, roleId: WorkerRoleId, reason?: string | null): WorkerRoleDetail;
  resolveWorkerRoleForDispatch(projectId: ProjectId, name: string): ResolvedWorkerRole;
  resolveWorkerRoleForSession(roleId: WorkerRoleId, roleRevision: number): SessionWorkerRole | null;
  roleCatalogForProject(projectId: ProjectId): RoleCatalogLine[];
  activeRoleIdsForPm(pmId: PmId): WorkerRoleId[];
  listMemoryTree(owner: MemoryOwner): MemoryTreeItem[];
  getMemoryTree(owner: MemoryOwner): MemoryTreeResponse;
  getMemoryFile(owner: MemoryOwner, path: string): MemoryFileDetail;
  putMemoryFile(
    owner: MemoryOwner,
    path: string,
    content: string,
    options?: { readonly createOnly?: boolean },
  ): { file: MemoryFileDetail; totalBytes: number };
  deleteMemoryFile(owner: MemoryOwner, path: string): void;
  getMemoryEnv(owner: MemoryOwner): MemoryEnvEntry[];
  setMemoryEnv(owner: MemoryOwner, entries: readonly MemoryEnvEntry[]): MemoryEnvEntry[];
  listMemoryEnvKeys(owner: MemoryOwner): string[];
  getPmCapabilityPolicy(pmId: PmId): CapabilityPolicy;
  getRouterCapabilityPolicy(): CapabilityPolicy;
  getCapabilities(scope: CapabilityScope): ScopeCapabilities;
  patchCapabilities(scope: CapabilityScope, patch: CapabilitiesPatch): ScopeCapabilities;
  resetPmCapabilities(pmId: PmId): ScopeCapabilities;
  customizedCapabilityPms(): PmId[];
  setProjectSetupCommand(projectId: ProjectId, command: string | null): Project;
  setPmLook(pmId: PmId, look: PmLookSetting): Pm;
  /**
   * Precondition: pmId names an unarchived PM on this computer; otherwise throws LedgerRequestError not_found or conflict.
   * Postcondition: pinned=true keeps an existing pinnedAt or records now(); pinned=false clears it; returns the PM and emits pm.updated only when the pin changed.
   */
  setPmPinned(pmId: PmId, pinned: boolean): Pm;
  setHandoverThreshold(tokens: number): number;
  setDefaultFallback(vendor: FallbackChoice): FallbackChoice;
  setPmFallback(pmId: PmId, vendor: PmFallbackChoice): Pm;
  pmProjectMainFolder(pmId: PmId): string | null;
  pmProjectFolders?(pmId: PmId): ProjectFolder[] | null;
  editPersona(pmId: PmId, input: EditPersonaInput, actor: LedgerActor): EditPersonaResult;
  revertPersonaChange(changeId: PersonaChangeId): EditPersonaResult;
  retryMessage(messageId: MessageId, vendor?: AgentVendor): { messageId: MessageId };
  continueTurn(turnId: TurnId, vendor?: AgentVendor): { messageId: MessageId };
  fallbackOnHold?(sessionId: SessionId): boolean;
  renewSession(pmId: PmId): { handoverId: HandoverId };
  runAutoRenew(): void;
  sessionPreamble(sessionId: SessionId, options?: SessionPreambleOptions): string | null;
  waitsForHandover(messageId: MessageId): boolean;

  hubCall<C extends HubCommand>(sessionId: SessionId, command: C, args: HubArgs<C>, context?: HubCallContext): HubResult<C>;
  assertSearchAccess?(sessionId: SessionId): void;
  searchBatches?(sessionId: SessionId, args: HubArgs<"search">): Generator<void | Promise<void>, HubResult<"search">>;
  resolveTerminalHubTarget?(sessionId: SessionId, command: HubCommand, folder?: string): ResolvedTerminalHubTarget;
  sessionWorkerKind?(sessionId: SessionId): import("./domain.ts").WorkerKind;
  sessionRole(sessionId: SessionId): AgentRole | null;
  inspectDispatch?(sessionId: SessionId, args: HubArgs<"worker.start">): HubCallContext["dispatchScope"];
  workerStartFolder(sessionId: SessionId): string | null;
  workerPrTarget(sessionId: SessionId, workerId: WorkerId): { cwd: string; branch: string } | null;
  reviewForShow?(sessionId: SessionId, workerId: WorkerId): { repo: string; snapshot: ReviewVersion } | null;
  workerTranscriptTarget(sessionId: SessionId, workerId: WorkerId): { vendor: string; vendorSessionId: string; cwd: string } | null;
  listWorktreeBranchTargets?(scope?: { pmId?: PmId; workerId?: WorkerId; graphId?: TaskGraphId }): Array<{ worktreePath: string; branch: string | null }>;
  syncWorktreeBranch?(worktreePath: string, branch: string): { updatedWorkerIds: WorkerId[]; updatedGraphIds: TaskGraphId[] };
  /** Whether the business state behind a system message still holds, so it may be written to a driver. */
  isSystemMessageCurrent?(messageId: MessageId): boolean;
  /** Postcondition: a queued, delivered, or processing message becomes stopped; other statuses are left unchanged. */
  retireStaleSystemMessage?(messageId: MessageId): void;
  reconcileWorktreeBranches?(scope: { graphId?: TaskGraphId; workerId?: WorkerId }): Promise<void> | null;
  reconcileWorkerGraph?(workerId: WorkerId): Promise<void> | null;
  reconcileHubBranches?(sessionId: SessionId, command: HubCommand, body: Record<string, unknown>, signal: AbortSignal): Promise<void> | null;
  graphPrTargets?(sessionId: SessionId, graphId?: TaskGraphId): GraphPrTarget[];
  graphNeedsCapabilityInventory?(sessionId: SessionId, command: HubCommand, body: Record<string, unknown>): boolean;
  graphAutoDispatchVendors?(sessionId: SessionId, command: HubCommand, body: Record<string, unknown>): AgentVendor[];
  graphDeliveryProbeTarget?(messageId: MessageId): {
    graphId: TaskGraphId;
    repoFolder: string | null;
    branches: Array<{ branch: string; cwd: string; baseCommit: string | null }>;
  } | null;
  enrichDeliveryNoteMessage?(
    messageId: MessageId,
    input: {
      files?: ReadonlyArray<{ file: string; added: number | null; deleted: number | null }>;
      prs?: Readonly<Record<string, WorkerPr>>;
    },
  ): void;
  workerHandoffNavTarget?(messageId: MessageId): WorkerHandoffNavTarget | null;
  enrichWorkerHandoffNav?(
    messageId: MessageId,
    input: {
      gitByKey?: Readonly<Record<string, UpstreamGitNav | null>>;
    },
  ): void;
  getLaunchContext(sessionId: SessionId): LaunchContext;
  reviewWorkspaceFor?(sessionId: SessionId): import("./review.ts").ReviewWorkspace | null;
  personaUpdate(sessionId: SessionId, sinceRevision: number): PersonaUpdate | null;

  getWorktreeTask(workerId: WorkerId): WorktreeTask | null;
  onSetupStarted(workerId: WorkerId, executionId?: string): boolean;
  waitsForTurnCompletion(sessionId: SessionId): boolean;
  waitsForFirstTurn(sessionId: SessionId, messageId: MessageId): boolean;
  waitsForStop?(sessionId: SessionId): boolean;
  queueWaitingSession?(sessionId: SessionId): boolean;
  recordReviewCheckout(workerId: WorkerId, path: string, identity: string): boolean;
  onWorktreeCreated(workerId: WorkerId, baseCommit: string, setup?: SetupOutcome, executionId?: string, review?: ReviewCheckout): void;
  recordReviewSnapshot(workerId: WorkerId, snapshot: ReviewSnapshot): void;
  noteWorkspaceCheckout(workerId: WorkerId, note: WorkspaceCheckoutNote): void;
  getWorktreeSyncTask(workerId: WorkerId): WorktreeSyncTask | null;
  onWorktreeSynced(workerId: WorkerId, note: WorkspaceCheckoutNote | { branch: string; error: string } | null): void;

  getReviewVerifyTask(workerId: WorkerId, params?: ReviewVerifyParams): {
    repo: string; branch: string; snapshot: ReviewSnapshot;
    independent?: { path: string; identity: string; version: ReviewVersion };
  } | null;
  onReviewVerified(params: ReviewVerifyParams, result: ReviewVerifyResult): void;

  syncPersonaFiles(): SyncPersonaFilesResult;
  onStopRequested(listener: (event: StopEvent) => void): Unsubscribe;
  /**
   * Precondition: stopId came from a prior StopEvent for sessionId and driver.interrupt(sessionId) has resolved.
   * Postcondition: when sessionId is still stopping for stopId and neither driver, setup, nor pending event drain is active, releases any open background wait, ends any orphaned running turn, and transitions live state to idle.
   */
  settleStop?(sessionId: SessionId, stopId: StopId, state: StopSettlementState): void;
  onActionEnqueued(listener: (action: AnyActionRow) => void): Unsubscribe;
  applyDriverEvent(sessionId: SessionId, event: DriverEvent): void;
  settleDriverEvents(): Promise<void>;
  refreshSessionState(sessionId: SessionId): void;
  turnsLostOnShutdown(): Array<{ sessionId: SessionId; role: AgentRole }>;
  recoverAfterRestart(): { resentMessageIds: MessageId[]; requeuedMessageIds: MessageId[]; recoveredSessionIds: SessionId[] };
  createPm(input: CreatePmInput): CreatePmResult;
  archivePm(pmId: PmId): Pm;
  unarchivePm(pmId: PmId): Pm;
  purgeExpiredArchivedPms(nowMs?: number): PmId[];
  addTrigger(pmId: PmId, args: HubArgs<"trigger.add">, clientId?: string): TriggerRecord;
  setTriggerEnabled(triggerId: TriggerId, enabled: boolean, toggleVersion?: string): TriggerRecord;
  removeTrigger(triggerId: TriggerId): void;
  getMessage(id: MessageId): Message | null;
  turnReplyOf(messageId: MessageId): TurnReplyView | null;
  sentFileAllows(sessionId: SessionId, realPath: string): boolean;
  shareHubFiles(sessionId: SessionId, args: readonly HubFileArg[], signal?: AbortSignal): Promise<SentFile[]>;
  onActionFailed(action: AnyActionRow, error: string): void;
  onSessionQuiescent?(sessionId: SessionId): void;
  stopMessage(messageId: MessageId, sessionId?: SessionId): void;
  reportHealth(module: HealthModule, error: string | null, vendor?: AgentVendor | null): void;
  getRouterDigest(): DeviceRouterDigest;
  listRouterItems(beforeCursor?: string, limit?: number, kind?: import("./api.ts").RouterItemsKind): RouterItemsPage;
  resolveRouterItem(itemId: RouterItemId, input: ResolveRouterItemRequest): ResolveRouterItemResponse;
  answerAsk(askMessageId: MessageId, input: ResolveRouterItemRequest): ResolveRouterItemResponse;
  recheckUserBlocker(id: UserBlockerId): RecheckUserBlockerResponse;
  userBlockerVendor(id: UserBlockerId): AgentVendor | null;
  /**
   * Precondition: called only from authenticated human UI routes (never from agent-api); id names a pending approval for an open Worker.
   * Postcondition: approve transitions status to approved and enqueues the deferred Worker launch; reject transitions to rejected, ends the Worker, and notifies the PM.
   */
  decideSandboxApproval?(id: SandboxApprovalId, input: DecideSandboxApprovalRequest): DecideSandboxApprovalResponse;
  getSandboxApproval?(id: SandboxApprovalId): SandboxApprovalRecord | null;
  /**
   * Precondition: called only from authenticated human UI routes (never from agent-api); id names a pending app approval.
   * Postcondition: allow records a grant for that Worker run and app id and settles every live native request for it;
   * deny records a denial for the same scope. Throws conflict when the card already ended or the Worker is no longer open.
   */
  decideAppApproval?(id: AppApprovalId, input: DecideAppApprovalRequest): DecideAppApprovalResponse;
  deliveryOf(message: Pick<Message, "conversationId" | "workerId" | "sender" | "kind" | "text" | "meta"> & Partial<Pick<Message, "id">>): { prefixes: string[]; text: string };
  deliverySuffix?(sessionId: SessionId, messageIds: readonly MessageId[], preamble?: string): DeliverySuffix;
  archiveAllRouterReports(): ArchiveAllReportsResponse;
  updateRouterSettings(input: UpdateRouterSettingsRequest): RouterSettings;
  exportRouterConfig?(): RouterConfigSyncPayload;
  applyRemoteRouterConfig?(remote: RouterConfigSyncPayload): { config: RouterConfigSyncPayload; changed: { settings: boolean; capabilities: boolean } };
  listRouterCommands?(beforeCursor?: string, limit?: number): import("./api.ts").RouterCommandsPage;
  getRouterCommand?(id: import("./domain.ts").RouterCommandId): import("./router.ts").RouterCommandRecord | null;
  decideTaskNode(graphId: TaskGraphId, nodeKey: TaskNodeKey, input: DecideTaskNodeRequest): DecideTaskNodeResponse;
  skipTaskNode(graphId: TaskGraphId, nodeKey: TaskNodeKey, input: SkipTaskNodeRequest): SkipTaskNodeResponse;
  cancelTaskGraph(graphId: TaskGraphId, input: CancelTaskGraphRequest): CancelTaskGraphResponse;
  clearVendorRateLimitRejections?(vendor: AgentVendor): number;
  close?(): void;
}
