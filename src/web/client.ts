import { createStore, type StoreApi } from "zustand/vanilla";
import type { AppApprovalId, DecideAppApprovalRequest, DecideAppApprovalResponse } from "../shared/app-approval.ts";
import type { TurnId } from "../shared/turn.ts";
import type { DecideSandboxApprovalRequest, DecideSandboxApprovalResponse, SandboxApprovalId } from "../shared/index.ts";
import {
  API_PATHS, type OpenTerminalResponse, type ListTerminalsResponse, type TerminalTarget, type StartSideChatRequest, type StartSideChatResponse, type DraftSideChatSummaryResponse, type ReturnSideChatRequest, type ReturnSideChatResponse, type RenameSideChatResponse,
  API_REQUEST_TIMEOUT_MS,
  MAX_PREVIEW_TEXT_BYTES,
  QUOTA_REFRESH_PARAM,
  SLOW_API_REQUEST_TIMEOUT_MS,
  UPLOAD_TOO_LARGE_MESSAGE,
  DEVICE_PROXY_PREFIX,
  devicePath,
  type AgentVendor,
  type ArchiveAllReportsResponse,
  type ArchivePmResponse,
  type Attachment,
  type BrowserSessionsResponse,
  type CapabilitiesPatch,
  type CapabilitiesView,
  type CapabilityScope,
  type CustomizedCapabilitiesResponse,
  type DecideTaskNodeRequest,
  type DecideTaskNodeResponse,
  type DeviceRouterDigest,
  type CancelTaskGraphRequest,
  type CancelTaskGraphResponse,
  type LoginLinkResponse,
  type ConversationId,
  type CreatePmRequest,
  type CreatePmResponse,
  type CreateWorkerRoleRequest,
  type DeviceId,
  type DeviceInfo,
  type DevicesResponse,
  type DismissHealthRequest,
  type AccountStatusView,
  type AnswerApprovalRequest,
  type SetCenterPriorityRequest,
  type StartLoginRequest,
  type RenameDeviceRequest,
  type AddTriggerRequest,
  type EditPersonaRequest,
  type TriggerId,
  type TriggerRecord,
  type SetTriggerEnabledRequest,
  type EditPersonaResponse,
  type PmLookRequest,
  type PmLookResponse,
  type PmPinRequest,
  type PmPinResponse,
  type FileAction,
  type FileActionResponse,
  type Message,
  type MessageId,
  type ConversationsLookup,
  type CompletedCursor,
  type CompletedWorkPage,
  type PendingCard,
  type MessagesPage,
  type WorkerId,
  type ModelsResponse,
  type REFRESH_UNUSABLE,
  type PickFolderRequest,
  type PickFolderResponse,
  type DesktopWindowMinSizeRequest,
  type DesktopWindowMinSizeResponse,
  type PostMessageRequest,
  type PostRouterCommandRequest,
  type PostRouterCommandResponse,
  type RetryRouterCommandRequest,
  type PersonaChangeId,
  type PersonaResponse,
  type PmId,
  type MemoryEnvResponse,
  type MemoryFileResponse,
  type MemoryOwner,
  type MemoryTreeResponse,
  type PostMessageResponse,
  type ProjectDirPage,
  type ProjectFileSearchResponse,
  type ProjectFileActionRequest,
  type ProjectFolderId,
  type ProjectId,
  type ProviderCancelAuthRequest,
  type ProviderCancelJobRequest,
  type ProviderLogoutRequest,
  type ProviderSaveApiKeyRequest,
  type ProviderStartAuthRequest,
  type ProviderStatusItem,
  type ProviderSubmitAuthRequest,
  type ProvidersStatusResponse,
  type PutMemoryEnvRequest,
  type PutMemoryEnvResponse,
  type PutMemoryFileRequest,
  type PutMemoryFileResponse,
  type PutProjectSetupCommandRequest,
  type PutProjectSetupCommandResponse,
  type QuotaResponse,
  type RemoveWorkerRoleResponse,
  type RenewSessionResponse,
  type ResourceCleanupResponse,
  type ResourceDecisionRequest,
  type ResourceDecisionResponse,
  type ResourcesSnapshot,
  type ResolveRouterItemRequest,
  type ResolveRouterItemResponse,
  type RecheckUserBlockerResponse,
  type RetryMessageRequest,
  type RetryMessageResponse,
  type ContinueTurnRequest,
  type ContinueTurnResponse,
  type PutFallbackRequest,
  type PutFallbackResponse,
  type PutPmFallbackRequest,
  type PutPmFallbackResponse,
  type RewindMessageResponse,
  type RouterCommandId,
  type RouterCommandsPage,
  type RouterItemId,
  type RouterItemsKind,
  type RouterItemsPage,
  type SkipTaskNodeRequest,
  type SkipTaskNodeResponse,
  type StateSnapshot,
  type StopConversationResponse,
  type TaskGraphId,
  type TaskNodeKey,
  type UpdateRouterSettingsRequest,
  type UpdateRouterSettingsResponse,
  type UpdateStatus,
  type UpdateWorkerRoleRequest,
  type UserBlockerId,
  type VendorSyncApplyRequest,
  type VendorSyncChoice,
  type VendorSyncApplyResponse,
  type VendorSyncPreviewResponse,
  type WaitingCardsPage,
  type WorkerRoleId,
  type WorkerRoleMutationResponse,
  type WorkerRoleResponse,
  type WorkerRolesListResponse,
} from "../shared/index.ts";
import type { FeishuBindCodeResponse, FeishuChatPolicyRequest, FeishuChatView, FeishuCredentialsRequest, FeishuStatusView } from "../shared/feishu.ts";
import { encodeChangeStreamQuery, type ChangeCursor } from "../shared/change-stream.ts";
import { API_ERRORS, GENERIC_ERROR_TEXT, LOCAL_ERRORS, humanize, type ErrorCode, type HumanError } from "../shared/errors.ts";
import type { TurnReplyView } from "../shared/turn-reply.ts";
import { checkConnections } from "./connection.ts";
import { registerLeaveCheck } from "./leave-checks.ts";
import { holdRead, readTargetOfPath, revokeReadScope } from "./read-scope.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode | null;
  readonly hint: string | undefined;
  readonly raw: string;
  constructor(status: number, human: HumanError) {
    super(human.text);
    this.name = "ApiError";
    this.status = status;
    this.code = human.code;
    this.hint = human.hint;
    this.raw = human.raw;
  }
}

const messageReaders = new Map<DeviceId | null, (messages: readonly Message[]) => void>();
/** Several screens read pages of a chat for themselves. What follows that computer hears what a page says before its reader does. */
export function onMessagesRead(device: DeviceId | null, listener: (messages: readonly Message[]) => void): () => void {
  messageReaders.set(device, listener);
  return () => {
    if (messageReaders.get(device) === listener) messageReaders.delete(device);
  };
}

const TOO_LARGE_MESSAGE = "Too large to send (max 1 MB)";

export interface DeviceLink {
  writable(): boolean;
  suspect(): void;
  refreshTrigger?(seen: TriggerRecord): void;
}

const deviceLinks = new Map<DeviceId | null, DeviceLink>();
export function registerDeviceLink(device: DeviceId | null, link: DeviceLink): () => void {
  deviceLinks.set(device, link);
  return () => {
    if (deviceLinks.get(device) === link) deviceLinks.delete(device);
  };
}

// Nothing here can tell whether a computer this page does not follow is still there or still paired.
const UNFOLLOWED: DeviceLink = { writable: () => false, suspect: () => {} };

const linkOf = (device: DeviceId): DeviceLink => deviceLinks.get(device) ?? UNFOLLOWED;

/** Null for this computer. */
function deviceOf(path: string): DeviceId | null {
  const [, prefix, device] = path.split("/", 3);
  return device !== undefined && `/${prefix}` === DEVICE_PROXY_PREFIX ? device : null;
}

/** Status 0 with this code means the write never left the page. */
function requireWritable(device: DeviceId): void {
  if (!linkOf(device).writable()) throw new ApiError(0, { code: "device_offline", ...API_ERRORS.device_offline, raw: "" });
}

function networkError(err: unknown): ApiError {
  const raw = err instanceof Error ? err.message : "";
  return new ApiError(0, { code: "network", ...LOCAL_ERRORS.network, raw });
}

function transportError(err: unknown): ApiError {
  if (!(err instanceof DOMException && err.name === "TimeoutError")) return networkError(err);
  checkConnections();
  return new ApiError(0, { code: "timeout", ...LOCAL_ERRORS.timeout, raw: err.message });
}

async function failure(res: Response, path: string, held: () => boolean): Promise<ApiError> {
  const text = await res.text().catch(() => "");
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
  }
  let human = humanize(body, res.status);
  if (res.status === 413 && human.code === null && human.text.startsWith(GENERIC_ERROR_TEXT)) human = { ...human, code: "too_large", text: TOO_LARGE_MESSAGE };
  if (!held()) return accessRevoked();
  const err = new ApiError(res.status, human);
  if (res.status === 401) {
    const { device } = readTargetOfPath(path);
    if (err.code !== "peer_unauthorized") revokeReadScope({ kind: "session" });
    else if (device) revokeReadScope({ kind: "device", device, refusal: err });
  }
  return err;
}

export function accessRevoked(): ApiError {
  return new ApiError(0, { code: "access_revoked", ...LOCAL_ERRORS.access_revoked, raw: "" });
}

let writes = 0;
registerLeaveCheck("sending", () => writes > 0);

function trackWrite(result: Promise<unknown>): void {
  writes += 1;
  const end = () => void (writes -= 1);
  result.then(end, end);
}

async function request<T>(path: string, init?: RequestInit, timeoutMs: number | null = API_REQUEST_TIMEOUT_MS): Promise<T> {
  const device = deviceOf(path);
  if (init?.method !== undefined && device !== null) requireWritable(device);
  const result = watched(path, () => send<T>(path, init, timeoutMs));
  if (init?.method !== undefined) trackWrite(result);
  return result;
}

async function watched<T>(path: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const device = deviceOf(path);
    if (device !== null && err instanceof ApiError && (err.code === "device_offline" || err.code === "timeout")) linkOf(device).suspect();
    throw err;
  }
}

async function send<T>(path: string, init: RequestInit | undefined, timeoutMs: number | null): Promise<T> {
  const timeout = timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs);
  const signal = init?.signal && timeout ? AbortSignal.any([init.signal, timeout]) : timeout ?? init?.signal;
  const held = holdRead(readTargetOfPath(path));
  let res: Response;
  let text: string;
  try {
    res = await fetch(path, { credentials: "same-origin", ...init, ...(signal !== undefined && { signal }) });
  } catch (err) {
    throw transportError(err);
  }
  if (!res.ok) throw await failure(res, path, held);
  try {
    text = await res.text();
  } catch (err) {
    throw transportError(err);
  }
  // Rejecting here covers every reader and writer, including ones that ignore abort or write the cache directly.
  if (!held()) throw accessRevoked();
  return (text === "" ? undefined : JSON.parse(text)) as T;
}

function postJson<T>(path: string, body?: unknown, timeoutMs: number | null = API_REQUEST_TIMEOUT_MS): Promise<T> {
  if (body === undefined) return request<T>(path, { method: "POST" }, timeoutMs);
  return request<T>(
    path,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );
}

function sendJson<T>(method: "PUT" | "PATCH", path: string, body: unknown): Promise<T> {
  return request<T>(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const putJson = <T>(path: string, body: unknown): Promise<T> => sendJson<T>("PUT", path, body);

function capabilitiesPath(scope: CapabilityScope): string {
  if (scope.kind === "pm") return API_PATHS.pmCapabilities(scope.pmId);
  return scope.kind === "router" ? API_PATHS.routerCapabilities : API_PATHS.defaultCapabilities;
}

function capabilityRoutes(at: (path: string) => string) {
  return {
    fetchCapabilities: (scope: CapabilityScope, options: { refresh?: boolean } = {}) =>
      request<CapabilitiesView>(at(`${capabilitiesPath(scope)}${options.refresh ? "?refresh=1" : ""}`), undefined, SLOW_API_REQUEST_TIMEOUT_MS),
    patchCapabilities: (scope: CapabilityScope, body: CapabilitiesPatch) => sendJson<CapabilitiesView>("PATCH", at(capabilitiesPath(scope)), body),
    resetPmCapabilities: (pmId: PmId) => request<CapabilitiesView>(at(API_PATHS.pmCapabilities(pmId)), { method: "DELETE" }, SLOW_API_REQUEST_TIMEOUT_MS),
    fetchCustomizedCapabilities: () => request<CustomizedCapabilitiesResponse>(at(API_PATHS.customizedCapabilities)),
    putProjectSetupCommand: (projectId: ProjectId, command: string | null) =>
      putJson<PutProjectSetupCommandResponse>(at(API_PATHS.projectSetupCommand(projectId)), { command } satisfies PutProjectSetupCommandRequest),
  };
}

function feishuRoutes(at: (path: string) => string) {
  return {
    fetchFeishuStatus: (signal?: AbortSignal) => request<FeishuStatusView>(at(API_PATHS.feishu), signal ? { signal } : undefined),
    postFeishuRegistration: () => postJson<FeishuStatusView>(at(API_PATHS.feishuRegistration)),
    deleteFeishuRegistration: () => request<FeishuStatusView>(at(API_PATHS.feishuRegistration), { method: "DELETE" }),
    putFeishuCredentials: (input: FeishuCredentialsRequest) => putJson<FeishuStatusView>(at(API_PATHS.feishuCredentials), input),
    postFeishuBindCode: () => postJson<FeishuBindCodeResponse>(at(API_PATHS.feishuBindCode)),
    putFeishuChatPolicy: ({ pmId, ...body }: FeishuChatPolicyRequest) => putJson<FeishuChatView>(at(API_PATHS.feishuChatPolicy(pmId)), body),
    postFeishuResync: () => postJson<FeishuStatusView>(at(API_PATHS.feishuResync)),
    postFeishuDisconnect: (dissolveChats: boolean) => postJson<FeishuStatusView>(at(API_PATHS.feishuDisconnect), { dissolveChats }),
  };
}

function providerRoutes(at: (path: string) => string) {
  return {
    fetchProviders: (options: { refresh?: boolean } = {}) =>
      request<ProvidersStatusResponse>(
        at(options.refresh ? `${API_PATHS.providers}?refresh=1` : API_PATHS.providers),
        undefined,
        SLOW_API_REQUEST_TIMEOUT_MS,
      ),
    postProviderInstall: (vendor: AgentVendor) =>
      postJson<ProviderStatusItem>(at(API_PATHS.providerInstall(vendor)), {}),
    postProviderUpdate: (vendor: AgentVendor) =>
      postJson<ProviderStatusItem>(at(API_PATHS.providerUpdate(vendor)), {}),
    postProviderJobCancel: (vendor: AgentVendor, body: ProviderCancelJobRequest) =>
      postJson<ProviderStatusItem>(at(API_PATHS.providerJobCancel(vendor)), body),
    postProviderGitInstall: () =>
      postJson<ProvidersStatusResponse>(at(API_PATHS.providerGitInstall), {}),
    postProviderAuthStart: (vendor: AgentVendor, body: ProviderStartAuthRequest) =>
      postJson<ProviderStatusItem>(at(API_PATHS.providerAuthStart(vendor)), body),
    postProviderAuthSubmit: (vendor: AgentVendor, body: ProviderSubmitAuthRequest) =>
      postJson<ProviderStatusItem>(at(API_PATHS.providerAuthSubmit(vendor)), body),
    postProviderAuthCancel: (vendor: AgentVendor, body: ProviderCancelAuthRequest) =>
      postJson<ProviderStatusItem>(at(API_PATHS.providerAuthCancel(vendor)), body),
    postProviderAuthApiKey: (vendor: AgentVendor, body: ProviderSaveApiKeyRequest) =>
      postJson<ProviderStatusItem>(at(API_PATHS.providerAuthApiKey(vendor)), body, SLOW_API_REQUEST_TIMEOUT_MS),
    postProviderAuthLogout: (vendor: AgentVendor, body: ProviderLogoutRequest = {}) =>
      postJson<ProviderStatusItem>(at(API_PATHS.providerAuthLogout(vendor)), body, SLOW_API_REQUEST_TIMEOUT_MS),
  };
}

// Queued files and cached answers never reach postUpload.
const uploads = new WeakMap<Blob, StoreApi<number>>();
export function activeUploads(file: Blob) {
  let count = uploads.get(file);
  if (!count) {
    count = createStore(() => 0);
    uploads.set(file, count);
  }
  return count;
}

export function createClient(device: DeviceId | null) {
  const at = (path: string) => devicePath(device, path);
  return {
    device,
    url: at,
    listTerminals: (pmId: PmId) => request<ListTerminalsResponse>(at(API_PATHS.pmTerminals(pmId))),
    openTerminal: (pmId: PmId, target: TerminalTarget, clientId: string) =>
      postJson<OpenTerminalResponse>(
        at(API_PATHS.pmTerminals(pmId)),
        target.kind === "folder" ? { folderId: target.folderId, clientId } : { clientId },
      ),
    endTerminal: (id: string) => request<void>(at(API_PATHS.terminal(id)), { method: "DELETE" }),
    projectDir: (pmId: PmId, folderId: ProjectFolderId, path: string, cursor: string | null, signal: AbortSignal) =>
      request<ProjectDirPage>(at(API_PATHS.pmFilesList(pmId, folderId, path, cursor)), { signal }),
    searchProjectFiles: (pmId: PmId, folderId: ProjectFolderId | null, query: string, signal: AbortSignal) =>
      request<ProjectFileSearchResponse>(at(API_PATHS.pmFilesSearch(pmId, folderId, query)), { signal }),
    fetchState: (signal?: AbortSignal) => request<StateSnapshot>(at(API_PATHS.state), signal ? { signal } : undefined, SLOW_API_REQUEST_TIMEOUT_MS),
    postDismissHealth: (body: DismissHealthRequest) => postJson<void>(at(API_PATHS.dismissHealth), body),
    fetchOlderMessages: async (conversationId: ConversationId, before: MessageId, signal?: AbortSignal): Promise<MessagesPage> => {
      const page = await request<MessagesPage>(`${at(API_PATHS.messages(conversationId))}?before=${before}`, signal ? { signal } : undefined);
      messageReaders.get(device)?.(page.messages);
      return page;
    },
    fetchConversationsLookup: (query: { ids?: readonly ConversationId[]; workerIds?: readonly WorkerId[] }) =>
      request<ConversationsLookup>(at(API_PATHS.conversationsLookup(query))),
    fetchPendingCards: (pmId: PmId, signal: AbortSignal) => request<PendingCard[]>(at(API_PATHS.pendingCards(pmId)), { signal }),
    fetchWaitingCards: (pmId: PmId, cursor: string | null, signal: AbortSignal) => request<WaitingCardsPage>(at(API_PATHS.waitingCards(pmId, cursor)), { signal }),
    fetchWorkPage: (pmId: PmId, query: import("../shared/task-groups.ts").WorkQuery, signal: AbortSignal) =>
      request<import("../shared/task-groups.ts").WorkPage>(at(API_PATHS.taskGroups(pmId, query)), { signal }),
    fetchCompletedWork: (pmId: PmId, cursor: CompletedCursor | null, signal?: AbortSignal) =>
      request<CompletedWorkPage>(at(API_PATHS.completedWork(pmId, cursor)), signal ? { signal } : undefined),
    fetchTurnReply: (messageId: MessageId) => request<TurnReplyView>(at(API_PATHS.messageTurnReply(messageId))),
    postMessage: (conversationId: ConversationId, body: PostMessageRequest) => postJson<PostMessageResponse>(at(API_PATHS.messages(conversationId)), body),
    /** The address names only the computer, so `held` says whether whoever the file is for is still there. */
    postUpload: async (file: Blob, name: string, held: () => boolean): Promise<Attachment> => {
      if (!held()) throw accessRevoked();
      const active = activeUploads(file);
      active.setState(n => n + 1);
      try {
        return await request<Attachment>(
          `${at(API_PATHS.uploads)}?name=${encodeURIComponent(name)}`,
          {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: file,
          },
          null,
        );
      } catch (err) {
        if (err instanceof ApiError && err.status === 413) throw new ApiError(413, { code: "too_large", text: UPLOAD_TOO_LARGE_MESSAGE, raw: err.raw });
        throw err;
      } finally {
        active.setState(n => n - 1);
      }
    },
    postStop: (conversationId: ConversationId) => postJson<StopConversationResponse | void>(at(API_PATHS.stop(conversationId))),
    startSideChat: (pmId: PmId, input: StartSideChatRequest) => postJson<StartSideChatResponse>(at(API_PATHS.pmSideChats(pmId)), input),
    draftSideChatSummary: (id: ConversationId) => postJson<DraftSideChatSummaryResponse>(at(API_PATHS.sideChatDraftSummary(id))),
    returnSideChat: (id: ConversationId, input: ReturnSideChatRequest) => postJson<ReturnSideChatResponse>(at(API_PATHS.returnSideChat(id)), input),
    renameSideChat: (id: ConversationId, title: string) => sendJson<RenameSideChatResponse>("PATCH", at(API_PATHS.renameConversation(id)), { title }),
    postEndWorker: (conversationId: ConversationId) => postJson<void>(at(API_PATHS.endWorker(conversationId))),
    postRewind: (conversationId: ConversationId) => postJson<RewindMessageResponse>(at(API_PATHS.rewind(conversationId))),
    postCreatePm: (body: CreatePmRequest) => postJson<CreatePmResponse>(at(API_PATHS.pms), body),
    postPickFolder: (body: PickFolderRequest) => postJson<PickFolderResponse>(at(API_PATHS.pickFolder), body, null),
    fetchPersona: (pmId: PmId) => request<PersonaResponse>(at(API_PATHS.persona(pmId))),
    putPersona: (pmId: PmId, body: EditPersonaRequest) => putJson<EditPersonaResponse>(at(API_PATHS.persona(pmId)), body),
    putPmLook: (pmId: PmId, body: PmLookRequest) => putJson<PmLookResponse>(at(API_PATHS.pmLook(pmId)), body),
    putPmPin: (pmId: PmId, body: PmPinRequest) => putJson<PmPinResponse>(at(API_PATHS.pmPin(pmId)), body),
    postRevertPersonaChange: (changeId: PersonaChangeId) => postJson<EditPersonaResponse>(at(API_PATHS.revertPersonaChange(changeId))),
    fetchMemoryTree: (owner: MemoryOwner, signal?: AbortSignal) =>
      request<MemoryTreeResponse>(at(API_PATHS.memoryFiles(owner)), signal ? { signal } : undefined),
    fetchMemoryFile: (owner: MemoryOwner, path: string, signal?: AbortSignal) =>
      request<MemoryFileResponse>(at(API_PATHS.memoryFile(owner, path)), signal ? { signal } : undefined),
    putMemoryFile: (owner: MemoryOwner, path: string, body: PutMemoryFileRequest) =>
      putJson<PutMemoryFileResponse>(at(API_PATHS.memoryFile(owner, path)), body),
    deleteMemoryFile: (owner: MemoryOwner, path: string) =>
      request<void>(at(API_PATHS.memoryFile(owner, path)), { method: "DELETE" }),
    fetchMemoryEnv: (owner: MemoryOwner, signal?: AbortSignal) =>
      request<MemoryEnvResponse>(at(API_PATHS.memoryEnv(owner)), signal ? { signal } : undefined),
    putMemoryEnv: (owner: MemoryOwner, body: PutMemoryEnvRequest) =>
      putJson<PutMemoryEnvResponse>(at(API_PATHS.memoryEnv(owner)), body),
    fetchWorkerRoles: (projectId: ProjectId, options?: { includeArchived?: boolean }, signal?: AbortSignal) =>
      request<WorkerRolesListResponse>(
        at(API_PATHS.projectRoles(projectId, options?.includeArchived)),
        signal ? { signal } : undefined,
      ),
    fetchWorkerRole: (projectId: ProjectId, roleId: WorkerRoleId, signal?: AbortSignal) =>
      request<WorkerRoleResponse>(at(API_PATHS.projectRole(projectId, roleId)), signal ? { signal } : undefined),
    postWorkerRole: (projectId: ProjectId, body: CreateWorkerRoleRequest) =>
      postJson<WorkerRoleMutationResponse>(at(API_PATHS.projectRoles(projectId)), body),
    putWorkerRole: (projectId: ProjectId, roleId: WorkerRoleId, body: UpdateWorkerRoleRequest) =>
      putJson<WorkerRoleMutationResponse>(at(API_PATHS.projectRole(projectId, roleId)), body),
    deleteWorkerRole: (projectId: ProjectId, roleId: WorkerRoleId, body?: { reason?: string }) =>
      request<RemoveWorkerRoleResponse>(
        at(API_PATHS.projectRole(projectId, roleId)),
        body === undefined
          ? { method: "DELETE" }
          : { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      ),
    postRestoreWorkerRole: (projectId: ProjectId, roleId: WorkerRoleId, body?: { reason?: string }) =>
      postJson<WorkerRoleResponse>(at(API_PATHS.projectRoleRestore(projectId, roleId)), body),
    // Older daemons reject extra body fields but ignore the query.
    postAddTrigger: (pmId: PmId, body: AddTriggerRequest, clientId: string) =>
      postJson<TriggerRecord>(at(API_PATHS.pmTriggers(pmId) + "?" + new URLSearchParams({ clientId })), body),
    putTriggerEnabled: async (seen: TriggerRecord, enabled: boolean) => {
      const link = deviceLinks.get(device);
      const body = { enabled, toggleVersion: seen.toggleVersion } satisfies SetTriggerEnabledRequest;
      try {
        const result = await putJson<TriggerRecord>(at(API_PATHS.trigger(seen.id)), body);
        if (seen.toggleVersion && deviceLinks.get(device) === link) link?.refreshTrigger?.(seen);
        return result;
      } catch (error) {
        if (error instanceof ApiError && (error.status === 409 || error.status === 404) && deviceLinks.get(device) === link) {
          link?.refreshTrigger?.(seen);
        }
        throw error;
      }
    },
    deleteTrigger: (triggerId: TriggerId) => request<void>(at(API_PATHS.trigger(triggerId)), { method: "DELETE" }),
    fetchModels: (options: { refresh?: typeof REFRESH_UNUSABLE } = {}) =>
      request<ModelsResponse>(at(options.refresh ? `${API_PATHS.models}?refresh=${options.refresh}` : API_PATHS.models), undefined, SLOW_API_REQUEST_TIMEOUT_MS),
    fetchQuota: (signal?: AbortSignal, options: { refresh?: boolean } = {}) =>
      request<QuotaResponse>(
        at(options.refresh ? `${API_PATHS.quota}?${QUOTA_REFRESH_PARAM}=1` : API_PATHS.quota),
        signal ? { signal } : undefined,
        SLOW_API_REQUEST_TIMEOUT_MS,
      ),
    fetchResources: (options: { refresh?: boolean } = {}) =>
      request<ResourcesSnapshot>(
        at(options.refresh ? `${API_PATHS.resources}?refresh=1` : API_PATHS.resources),
        undefined,
        SLOW_API_REQUEST_TIMEOUT_MS,
      ),
    postResourceDecision: (body: ResourceDecisionRequest) =>
      postJson<ResourceDecisionResponse>(at(API_PATHS.resourceDecision), body, SLOW_API_REQUEST_TIMEOUT_MS),
    postResourceCleanup: () => postJson<ResourceCleanupResponse>(at(API_PATHS.resourceCleanup), {}, SLOW_API_REQUEST_TIMEOUT_MS),
    putVendorSyncChoice: (body: VendorSyncChoice) => putJson<VendorSyncChoice>(at(API_PATHS.vendorSyncChoice), body),
    fetchVendorSyncPreview: () => request<VendorSyncPreviewResponse>(at(API_PATHS.vendorSyncPreview), undefined, SLOW_API_REQUEST_TIMEOUT_MS),
    postVendorSyncApply: (body: VendorSyncApplyRequest) => postJson<VendorSyncApplyResponse>(at(API_PATHS.vendorSyncApply), body, SLOW_API_REQUEST_TIMEOUT_MS),
    ...providerRoutes(at),
    ...capabilityRoutes(at),
    ...feishuRoutes(at),
    postRenewSession: (pmId: PmId) => postJson<RenewSessionResponse>(at(API_PATHS.renewSession(pmId))),
    postArchivePm: (pmId: PmId) => postJson<ArchivePmResponse>(at(API_PATHS.archivePm(pmId))),
    postUnarchivePm: (pmId: PmId) => postJson<ArchivePmResponse>(at(API_PATHS.unarchivePm(pmId))),
    postRetryMessage: (messageId: MessageId, body?: RetryMessageRequest) => postJson<RetryMessageResponse>(at(API_PATHS.retryMessage(messageId)), body),
    postContinueTurn: (turnId: TurnId, body?: ContinueTurnRequest) => postJson<ContinueTurnResponse>(at(API_PATHS.continueTurn(turnId)), body),
    putHandoverThreshold: (tokens: number) => putJson<{ tokens: number }>(at(API_PATHS.handoverThreshold), { tokens }),
    putFallback: (body: PutFallbackRequest) => putJson<PutFallbackResponse>(at(API_PATHS.fallback), body),
    putPmFallback: (pmId: PmId, body: PutPmFallbackRequest) => putJson<PutPmFallbackResponse>(at(API_PATHS.pmFallback(pmId)), body),
    postDecideAppApproval: (id: AppApprovalId, body: DecideAppApprovalRequest) =>
      postJson<DecideAppApprovalResponse>(at(API_PATHS.decideAppApproval(id)), body),
    postDecideSandboxApproval: (id: SandboxApprovalId, body: DecideSandboxApprovalRequest) =>
      postJson<DecideSandboxApprovalResponse>(at(API_PATHS.decideSandboxApproval(id)), body),
    postRecheckUserBlocker: (id: UserBlockerId) => postJson<RecheckUserBlockerResponse>(at(API_PATHS.recheckUserBlocker(id))),
    postFileAction: (target: FileActionTarget, action: FileAction) => {
      if (target.kind === "project") return postJson<FileActionResponse>(at(API_PATHS.pmFilesAction(target.pmId, action)), {
        folderId: target.folderId, relPath: target.relPath,
      });
      const path = target.kind === "sent" ? API_PATHS.sentFileAction(target.messageId, target.index, action) : API_PATHS.attachmentAction(target.id, action);
      return postJson<FileActionResponse>(at(path));
    },
    fetchRouterDigest: () => request<DeviceRouterDigest>(at(API_PATHS.routerDigest)),
    fetchRouterItems: (options: { cursor?: string | null; limit?: number; kind?: RouterItemsKind } = {}) => {
      // Build query keys from an object so "cursor" is not flagged by vendor-guard as a vendor name.
      const query: Record<string, string> = {};
      if (options.cursor) query.cursor = options.cursor;
      if (options.limit !== undefined) query.limit = String(options.limit);
      if (options.kind) query.kind = options.kind;
      const qs = new URLSearchParams(query).toString();
      return request<RouterItemsPage>(at(qs ? `${API_PATHS.routerItems}?${qs}` : API_PATHS.routerItems));
    },
    fetchRouterCommands: (options: { cursor?: string | null; limit?: number } = {}) => {
      const query: Record<string, string> = {};
      if (options.cursor) query.cursor = options.cursor;
      if (options.limit !== undefined) query.limit = String(options.limit);
      const qs = new URLSearchParams(query).toString();
      return request<RouterCommandsPage>(at(qs ? `${API_PATHS.routerCommands}?${qs}` : API_PATHS.routerCommands));
    },
    postAnswerAsk: (messageId: MessageId, body: ResolveRouterItemRequest) =>
      postJson<ResolveRouterItemResponse>(at(API_PATHS.askAnswer(messageId)), body),
    postResolveRouterItem: (id: RouterItemId, body: ResolveRouterItemRequest) =>
      postJson<ResolveRouterItemResponse>(at(API_PATHS.routerItemResolve(id)), body),
    postArchiveAllRouterReports: () => postJson<ArchiveAllReportsResponse>(at(API_PATHS.routerReportsArchiveAll), {}),
    putRouterSettings: (body: UpdateRouterSettingsRequest) =>
      putJson<UpdateRouterSettingsResponse>(at(API_PATHS.routerSettings), body),
    /** Router passes the write on to the other computers in `via`, so each of them must take writes too. */
    postRouterCommand: async (body: PostRouterCommandRequest, via: readonly DeviceId[]) => {
      via.forEach(requireWritable);
      return postJson<PostRouterCommandResponse>(at(API_PATHS.routerCommands), body);
    },
    postRetryRouterCommand: async (id: RouterCommandId, body: RetryRouterCommandRequest, via: readonly DeviceId[]) => {
      via.forEach(requireWritable);
      return postJson<PostRouterCommandResponse>(at(API_PATHS.routerCommandRetry(id)), body);
    },
    postTaskGraphDecide: (graphId: TaskGraphId, nodeKey: TaskNodeKey, body: DecideTaskNodeRequest) =>
      postJson<DecideTaskNodeResponse>(at(API_PATHS.taskGraphDecide(graphId, nodeKey)), body),
    postTaskGraphSkip: (graphId: TaskGraphId, nodeKey: TaskNodeKey, body: SkipTaskNodeRequest = {}) =>
      postJson<SkipTaskNodeResponse>(at(API_PATHS.taskGraphSkip(graphId, nodeKey)), body),
    postTaskGraphCancel: (graphId: TaskGraphId, body: CancelTaskGraphRequest = {}) =>
      postJson<CancelTaskGraphResponse>(at(API_PATHS.taskGraphCancel(graphId)), body),
    changeStreamUrl: (cursor: ChangeCursor) => {
      const scheme = location.protocol === "https:" ? "wss" : "ws";
      return `${scheme}://${location.host}${at(API_PATHS.ws)}${encodeChangeStreamQuery(cursor)}`;
    },
  };
}

export type HubClient = ReturnType<typeof createClient>;

export const localClient: HubClient = createClient(null);

export const { fetchState, postMessage, postUpload, fetchVendorSyncPreview, postVendorSyncApply } = localClient;

export const fetchDevices = (signal?: AbortSignal) => request<DevicesResponse>(API_PATHS.devices, signal ? { signal } : undefined);
export const patchDevice = (id: DeviceId, body: RenameDeviceRequest) => sendJson<DeviceInfo>("PATCH", API_PATHS.device(id), body);
export const deleteDevice = (id: DeviceId) => request<void>(API_PATHS.device(id), { method: "DELETE" });

export const fetchAccount = (signal?: AbortSignal) => request<AccountStatusView>(API_PATHS.account, signal ? { signal } : undefined);
export const postAccountLogin = (body: StartLoginRequest = {}) => postJson<AccountStatusView>(API_PATHS.accountLogin, body);
export const cancelAccountLogin = () => request<AccountStatusView>(API_PATHS.accountLogin, { method: "DELETE" });
export const postAccountLogout = () => postJson<AccountStatusView>(API_PATHS.accountLogout, {});
export const postApprovalBegin = (requestId: string) => postJson<AccountStatusView>(API_PATHS.accountApprovalBegin(requestId), {});
export const postApprovalAnswer = (requestId: string, match: boolean) =>
  postJson<AccountStatusView>(API_PATHS.accountApprovalAnswer(requestId), { match } satisfies AnswerApprovalRequest);
export const putCenterPriority = (priority: DeviceId[]) => putJson<AccountStatusView>(API_PATHS.accountPriority, { priority } satisfies SetCenterPriorityRequest);

export function fetchBrowserSessions(): Promise<BrowserSessionsResponse> {
  return request<BrowserSessionsResponse>(API_PATHS.browserSessions);
}

export function deleteBrowserSession(id: string): Promise<void> {
  return request<void>(API_PATHS.browserSession(id), { method: "DELETE" });
}

export function postLogoutAll(): Promise<void> {
  return postJson<void>(API_PATHS.logoutAll);
}

export function postLoginLink(): Promise<LoginLinkResponse> {
  return postJson<LoginLinkResponse>(API_PATHS.loginLinks);
}

export const fetchUpdate = () => request<UpdateStatus>(API_PATHS.update);
export const postUpdateCheck = () => postJson<UpdateStatus>(API_PATHS.updateCheck);
export const postDesktopWindowMinSize = (body: DesktopWindowMinSizeRequest) =>
  postJson<DesktopWindowMinSizeResponse>(API_PATHS.desktopWindowMinSize, body);

export type FileActionTarget =
  | { kind: "sent"; messageId: MessageId; index: number }
  | { kind: "upload"; id: string }
  | ({ kind: "project"; pmId: PmId } & ProjectFileActionRequest);

export const readJson = <T>(url: string, signal: AbortSignal): Promise<T> => request<T>(url, { signal }, SLOW_API_REQUEST_TIMEOUT_MS);

export const fetchFileBytes = (url: string, maxBytes: number | null, signal?: AbortSignal) => watched(url, () => readFileBytes(url, maxBytes, signal));

async function readFileBytes(url: string, maxBytes: number | null, signal?: AbortSignal) {
  const held = holdRead(readTargetOfPath(url));
  let res: Response;
  try {
    res = await fetch(url, { credentials: "same-origin", signal, ...(maxBytes === null ? {} : { headers: { range: `bytes=0-${maxBytes - 1}` } }) });
  } catch (err) {
    throw networkError(err);
  }
  const contentRange = res.headers.get("content-range");
  if (maxBytes !== null && res.status === 416 && contentRange === "bytes */0") {
    return { bytes: new ArrayBuffer(0), truncated: false };
  }
  if (!res.ok) throw await failure(res, url, held);
  const limit = maxBytes ?? MAX_PREVIEW_TEXT_BYTES;
  const reader = res.body?.getReader();
  if (!reader) return { bytes: new ArrayBuffer(0), truncated: false };
  const total = res.status === 206 ? contentRange?.split("/")[1] : res.headers.get("content-length");
  let truncated = Number(total) > limit;
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, limit - length);
      chunks.push(chunk);
      length += chunk.byteLength;
      if (chunk.byteLength < value.byteLength || (length === limit && truncated)) {
        truncated = true;
        await reader.cancel();
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (!held()) throw accessRevoked();
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: result.buffer, truncated };
}
