import { createStreamChannel } from "../ledger/stream-channel.ts";
import type { TurnId } from "../../shared/turn.ts";
import {
  applyCapabilitiesPatch,
  applyCapabilityLayerPatch,
  capabilityLayerEmpty,
  CHANGE_BUFFER_SIZE,
  ConversationNotFoundError,
  defaultCapabilityPolicy,
  defaultRouterSettings,
  EMPTY_CAPABILITY_LAYER,
  layerCapabilityPolicy,
  deliveryParts,
  emptyRouterSlice,
  findRewindableMessage,
  healthEntryKey,
  LedgerRequestError,
  MESSAGE_PAGE_SIZE,
  normalizeHealthVendor,
  userMessageDedupeKey,
  type AgentVendor,
  type ArchiveAllReportsResponse,
  type CancelTaskGraphRequest,
  type CancelTaskGraphResponse,
  type Change,
  type ChangeDataMap,
  type ChangesSince,
  type CompletedCursor,
  type CompletedWorkPage,
  type ConversationId,
  type ConversationsLookup,
  type WorkerId,
  type CreatePmInput,
  type CreatePmResult,
  type DecideTaskNodeRequest,
  type DecideTaskNodeResponse,
  type DeviceRouterDigest,
  type EditPersonaInput,
  type EditPersonaResult,
  type FallbackChoice,
  type HealthEntry,
  type HealthModule,
  type Ledger,
  type LedgerActor,
  type MemoryFileDetail,
  type MemoryOwner,
  type MemoryTreeItem,
  type Message,
  type MessageId,
  type MessagesPage,
  type PersonaChange,
  type PersonaChangeId,
  type PersonaView,
  type Pm,
  type PmFallbackChoice,
  type PmLookSetting,
  type CapabilitiesPatch,
  type CapabilityLayer,
  type CapabilityPolicy,
  type CapabilityScope,
  type ScopeCapabilities,
  type PmId,
  type PostUserMessageInput,
  type PostUserMessageResult,
  type Project,
  type ProjectId,
  type RecheckUserBlockerResponse,
  type ResolveRouterItemRequest,
  type ResolveRouterItemResponse,
  type RouterItemId,
  type RouterItemsPage,
  type RouterSettings,
  type TriggerRecord,
  type SessionId,
  type SkipTaskNodeRequest,
  type SkipTaskNodeResponse,
  type LedgerSnapshot,
  type TaskGraph,
  type TaskGraphId,
  type TurnReplyView,
  type TaskNodeKey,
  type Unsubscribe,
  type UpdateRouterSettingsRequest,
  type UserBlockerId,
} from "../../shared/index.ts";

function makeTrigger(over: Partial<TriggerRecord>): TriggerRecord {
  return {
    id: 1,
    pmId: 1,
    name: "晨报",
    command: "hub clock --daily 09:00",
    body: "x",
    enabled: true,
    status: "active",
    once: false,
    maxPerHour: 12,
    expiresAt: null,
    nextFireAt: 1,
    lastFireAt: null,
    lastStatus: null,
    lastError: null,
    lastMessageId: null,
    graphId: null,
    workerId: null,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

export function makeMessage(id: number, conversationId: number, text = `m${id}`): Message {
  return {
    id,
    conversationId,
    sessionId: null,
    workerId: null,
    sender: "user",
    kind: "text",
    text,
    meta: null,
    collapsed: false,
    dedupeKey: userMessageDedupeKey(conversationId, `c${id}`),
    status: "queued",
    failureReason: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makePersonaChange(id = 1, pmId = 1): PersonaChange {
  return {
    id,
    pmId,
    actor: "user",
    sessionId: null,
    textBefore: "旧",
    textAfter: "新",
    vendorBefore: "claude",
    vendorAfter: "claude",
    modelBefore: null,
    modelAfter: null,
    effortBefore: null,
    effortAfter: null,
    reason: null,
    revertOf: null,
    createdAt: 1,
  };
}

function makePersonaView(pmId: PmId, changes: PersonaChange[] = []): PersonaView {
  return {
    pmId,
    text: "性格设定正文",
    vendor: "claude",
    model: null,
    effort: null,
    changes,
    revertableChangeId: changes[0]?.id ?? null,
  };
}

export class FakeLedger {
  readonly streams = createStreamChannel();
  conversations = new Set<ConversationId>([1]);
  messages: Message[] = [];
  readonly posted: PostUserMessageInput[] = [];
  readonly stopped: ConversationId[] = [];
  readonly endedWorkerConversations: ConversationId[] = [];
  readonly rewoundConversations: ConversationId[] = [];
  readonly messagesBeforeCalls: Array<{ conversationId: ConversationId; before: MessageId }> = [];
  readonly lookupCalls: Array<{ ids: readonly ConversationId[]; workerIds: readonly WorkerId[] }> = [];
  readonly completedWorkCalls: Array<{ pmId: PmId; cursor: CompletedCursor | null; limit: number }> = [];
  completedWorkPageValue: CompletedWorkPage = { items: [], total: 0, next: null };
  readonly changesSinceCalls: number[] = [];
  readonly createdPms: CreatePmInput[] = [];
  readonly personaReads: PmId[] = [];
  readonly personaEdits: Array<{ pmId: PmId; input: EditPersonaInput; actor: LedgerActor }> = [];
  readonly memoryTreeCalls: MemoryOwner[] = [];
  readonly memoryFileReads: Array<{ owner: MemoryOwner; path: string }> = [];
  readonly memoryFileWrites: Array<{ owner: MemoryOwner; path: string; content: string }> = [];
  readonly memoryFileDeletes: Array<{ owner: MemoryOwner; path: string }> = [];
  memoryTreeValue: MemoryTreeItem[] = [];
  memoryFiles = new Map<string, MemoryFileDetail>();
  readonly reverted: PersonaChangeId[] = [];
  readonly retried: MessageId[] = [];
  readonly retriedCalls: Array<{ messageId: MessageId; vendor?: AgentVendor }> = [];
  readonly continuedCalls: Array<{ turnId: TurnId; vendor?: AgentVendor }> = [];
  readonly fallbackCalls: FallbackChoice[] = [];
  readonly pmFallbackCalls: Array<{ pmId: PmId; vendor: PmFallbackChoice }> = [];
  readonly triggerCalls: Array<{ call: "add" | "enable" | "remove"; args: unknown[] }> = [];
  readonly routerCalls: Array<{ call: string; args: unknown[] }> = [];
  readonly taskGraphCalls: Array<{ call: string; args: unknown[] }> = [];
  readonly renewed: PmId[] = [];
  readonly archived: PmId[] = [];
  readonly unarchived: PmId[] = [];
  readonly lookCalls: Array<{ pmId: PmId; look: PmLookSetting }> = [];
  readonly pinCalls: Array<{ pmId: PmId; pinned: boolean }> = [];
  readonly healthCalls: Array<{ module: HealthModule; error: string | null; vendor: AgentVendor | null }> = [];
  nextPinTimestamp = 1_000;
  readonly capabilityReads: CapabilityScope[] = [];
  readonly capabilityPatches: Array<{ scope: CapabilityScope; patch: CapabilitiesPatch }> = [];
  readonly capabilityResets: PmId[] = [];
  readonly pmLayers = new Map<PmId, CapabilityLayer>();
  defaultPolicy: CapabilityPolicy = defaultCapabilityPolicy("default");
  routerPolicy: CapabilityPolicy = defaultCapabilityPolicy("router");
  readonly setupCommandEdits: Array<{ projectId: ProjectId; command: string | null }> = [];
  readonly pmMainFolders = new Map<PmId, string | null>();
  personaChange: PersonaChange | null = makePersonaChange();
  snapshotValue: LedgerSnapshot = {
    seq: 0,
    pms: [],
    projects: [],
    folders: [],
    conversations: [],
    sessions: [],
    health: [],
    triggers: [],
    schedules: [],
    router: emptyRouterSlice(),
    activeTaskGraphs: [],
  };
  routerDigestValue: DeviceRouterDigest = { generatedAt: 1, pms: [] };
  routerItemsPageValue: RouterItemsPage = { items: [], nextCursor: null, hasMore: false };
  readonly storedMessages = new Map<MessageId, Message>();
  readonly turnReplies = new Map<MessageId, TurnReplyView>();
  sentFileAllows: (sessionId: SessionId, realPath: string) => boolean = () => true;
  failWith: Error | null = null;

  readonly initialSeq: number;
  private seq: number;
  private buffer: Change[] = [];
  private listeners = new Set<(change: Change) => void>();
  private clientIds = new Map<string, MessageId>();
  private nextMessageId = 1;

  constructor(initialSeq = 100) {
    this.initialSeq = initialSeq;
    this.seq = initialSeq;
  }

  get currentSeq(): number {
    return this.seq;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  emitHealthChange(lastError: string | null = null): Change {
    const seq = this.seq + 1;
    return this.emitChange("health.updated", {
      health: { module: "driver", consecutiveFailures: lastError === null ? 0 : 1, lastError, updatedAt: seq },
    });
  }

  emitChange<T extends Change["type"]>(type: T, data: ChangeDataMap[T]): Change {
    const change = { seq: ++this.seq, type, data } as Change;
    this.buffer.push(change);
    if (this.buffer.length > CHANGE_BUFFER_SIZE) this.buffer.shift();
    for (const listener of [...this.listeners]) listener(change);
    return change;
  }

  private check(): void {
    if (this.failWith !== null) throw this.failWith;
  }

  private requireConversation(id: ConversationId): void {
    if (!this.conversations.has(id)) throw new ConversationNotFoundError(id);
  }

  postUserMessage(input: PostUserMessageInput): PostUserMessageResult {
    this.check();
    this.requireConversation(input.conversationId);
    this.posted.push(input);
    const key = userMessageDedupeKey(input.conversationId, input.clientId);
    const existing = this.clientIds.get(key);
    if (existing !== undefined) return { messageId: existing };
    const messageId = this.nextMessageId++;
    this.clientIds.set(key, messageId);
    this.messages.push(makeMessage(messageId, input.conversationId, input.text));
    return { messageId };
  }

  requestStop(conversationId: ConversationId): void {
    this.check();
    this.requireConversation(conversationId);
    this.stopped.push(conversationId);
  }

  endWorkerConversation(conversationId: ConversationId): void {
    this.check();
    this.requireConversation(conversationId);
    this.endedWorkerConversations.push(conversationId);
  }

  rewindLastUserMessage(conversationId: ConversationId): Message | null {
    this.check();
    this.requireConversation(conversationId);
    this.rewoundConversations.push(conversationId);
    const convMessages = this.messages.filter((m) => m.conversationId === conversationId);
    const target = findRewindableMessage(convMessages);
    if (target === null) return null;
    const updated: Message = { ...target, meta: { ...target.meta, rewound: true } };
    const idx = this.messages.findIndex((m) => m.id === target.id);
    if (idx !== -1) this.messages[idx] = updated;
    this.emitChange("message.updated", { message: updated });
    return updated;
  }

  createPm(input: CreatePmInput): CreatePmResult {
    this.check();
    this.createdPms.push(input);
    return {
      pm: {
        id: 7,
        name: input.name,
        vendor: input.vendor ?? "claude",
        defaultModel: input.defaultModel ?? null,
        effort: input.effort ?? null,
        personaFile: null,
        createdAt: 1,
      },
      conversation: { id: 70, kind: "pm", pmId: 7, projectId: null, title: input.name, createdAt: 1 },
      sessionId: 700,
      project:
        input.folder === undefined
          ? null
          : { id: 8, name: "foo", description: null, status: "active", pmId: 7, conversationId: 70, setupCommand: null, createdAt: 1, updatedAt: 1 },
    };
  }

  getPersona(pmId: PmId): PersonaView {
    this.check();
    this.personaReads.push(pmId);
    return makePersonaView(pmId, this.personaChange === null ? [] : [this.personaChange]);
  }

  editPersona(pmId: PmId, input: EditPersonaInput, actor: LedgerActor): EditPersonaResult {
    this.check();
    this.personaEdits.push({ pmId, input, actor });
    return { change: this.personaChange, persona: makePersonaView(pmId, this.personaChange === null ? [] : [this.personaChange]) };
  }

  private pmCapabilities(pmId: PmId): ScopeCapabilities {
    const inheritance = { defaults: this.defaultPolicy, layer: this.pmLayers.get(pmId) ?? EMPTY_CAPABILITY_LAYER };
    return { policy: layerCapabilityPolicy(inheritance.defaults, inheritance.layer), inheritance };
  }

  getPmCapabilityPolicy(pmId: PmId): CapabilityPolicy {
    this.check();
    return this.pmCapabilities(pmId).policy;
  }

  getRouterCapabilityPolicy(): CapabilityPolicy {
    this.check();
    return this.routerPolicy;
  }

  getCapabilities(scope: CapabilityScope): ScopeCapabilities {
    this.check();
    this.capabilityReads.push(scope);
    if (scope.kind === "pm") return this.pmCapabilities(scope.pmId);
    return { policy: scope.kind === "router" ? this.routerPolicy : this.defaultPolicy, inheritance: null };
  }

  patchCapabilities(scope: CapabilityScope, patch: CapabilitiesPatch): ScopeCapabilities {
    this.check();
    this.capabilityPatches.push({ scope, patch });
    if (scope.kind === "pm") {
      this.pmLayers.set(scope.pmId, applyCapabilityLayerPatch(this.defaultPolicy, this.pmLayers.get(scope.pmId) ?? EMPTY_CAPABILITY_LAYER, patch));
      return this.pmCapabilities(scope.pmId);
    }
    if (scope.kind === "router") this.routerPolicy = applyCapabilitiesPatch(this.routerPolicy, patch);
    else this.defaultPolicy = applyCapabilitiesPatch(this.defaultPolicy, patch);
    return { policy: scope.kind === "router" ? this.routerPolicy : this.defaultPolicy, inheritance: null };
  }

  resetPmCapabilities(pmId: PmId): ScopeCapabilities {
    this.check();
    this.capabilityResets.push(pmId);
    this.pmLayers.delete(pmId);
    return this.pmCapabilities(pmId);
  }

  customizedCapabilityPms(): PmId[] {
    this.check();
    return [...this.pmLayers].filter(([, layer]) => !capabilityLayerEmpty(layer)).map(([pmId]) => pmId).sort((a, b) => a - b);
  }

  setProjectSetupCommand(projectId: ProjectId, command: string | null): Project {
    this.check();
    this.setupCommandEdits.push({ projectId, command });
    return { id: projectId, name: "foo", description: null, status: "active", pmId: 7, conversationId: 70, setupCommand: command, createdAt: 1, updatedAt: 2 };
  }

  pmProjectMainFolder(pmId: PmId): string | null {
    this.check();
    return this.pmMainFolders.get(pmId) ?? null;
  }

  revertPersonaChange(changeId: PersonaChangeId): EditPersonaResult {
    this.check();
    this.reverted.push(changeId);
    const pmId = this.personaChange?.pmId ?? 1;
    return { change: this.personaChange, persona: makePersonaView(pmId, this.personaChange === null ? [] : [this.personaChange]) };
  }

  retryMessage(messageId: MessageId, vendor?: AgentVendor): { messageId: MessageId } {
    this.check();
    this.retried.push(messageId);
    this.retriedCalls.push(vendor === undefined ? { messageId } : { messageId, vendor });
    return { messageId };
  }

  continueTurn(turnId: TurnId, vendor?: AgentVendor): { messageId: MessageId } {
    this.check();
    this.continuedCalls.push(vendor === undefined ? { turnId } : { turnId, vendor });
    return { messageId: turnId * 100 };
  }

  setDefaultFallback(vendor: FallbackChoice): FallbackChoice {
    this.check();
    this.fallbackCalls.push(vendor);
    if (this.snapshotValue.fallback !== vendor) {
      this.snapshotValue = { ...this.snapshotValue, fallback: vendor };
      this.emitChange("fallback.updated", { vendor });
    }
    return vendor;
  }

  setPmFallback(pmId: PmId, vendor: PmFallbackChoice): Pm {
    this.check();
    this.pmFallbackCalls.push({ pmId, vendor });
    const index = this.snapshotValue.pms.findIndex((p) => p.id === pmId);
    if (index === -1) throw new LedgerRequestError("not_found", `没有编号 ${pmId} 的项目经理`);
    const existing = this.snapshotValue.pms[index]!;
    if (existing.archivedAt != null) throw new LedgerRequestError("conflict", "这个项目经理已归档，请先恢复");
    const changed = (existing.fallback ?? "default") !== vendor;
    const pm: Pm = { ...existing, fallback: vendor };
    if (changed) {
      this.snapshotValue = { ...this.snapshotValue, pms: this.snapshotValue.pms.with(index, pm) };
      this.emitChange("pm.updated", { pm });
    }
    return pm;
  }

  renewSession(pmId: PmId): { handoverId: number } {
    this.check();
    this.renewed.push(pmId);
    return { handoverId: 50 };
  }

  archivePm(pmId: PmId): Pm {
    this.check();
    this.archived.push(pmId);
    return {
      id: pmId,
      name: `pm-${pmId}`,
      vendor: "claude",
      defaultModel: null,
      effort: null,
      personaFile: null,
      createdAt: 1,
      archivedAt: 1_000,
    };
  }

  setPmLook(pmId: PmId, look: PmLookSetting): Pm {
    this.check();
    this.lookCalls.push({ pmId, look });
    const index = this.snapshotValue.pms.findIndex((p) => p.id === pmId);
    if (index === -1) throw new LedgerRequestError("not_found", `没有编号 ${pmId} 的项目经理`);
    const pm: Pm = { ...this.snapshotValue.pms[index]!, avatarFruit: look.fruit, avatarColor: look.color };
    this.snapshotValue = { ...this.snapshotValue, pms: this.snapshotValue.pms.with(index, pm) };
    this.emitChange("pm.updated", { pm });
    return pm;
  }

  setPmPinned(pmId: PmId, pinned: boolean): Pm {
    this.check();
    this.pinCalls.push({ pmId, pinned });
    const index = this.snapshotValue.pms.findIndex((p) => p.id === pmId);
    if (index === -1) throw new LedgerRequestError("not_found", `没有编号 ${pmId} 的项目经理`);
    const existing = this.snapshotValue.pms[index]!;
    if (existing.archivedAt != null) throw new LedgerRequestError("conflict", "这个项目经理已归档，请先恢复");
    const currentPinned = existing.pinnedAt ?? null;
    const nextPinnedAt = pinned ? (currentPinned ?? this.nextPinTimestamp++) : null;
    const changed = currentPinned !== nextPinnedAt;
    const pm: Pm = { ...existing, pinnedAt: nextPinnedAt };
    if (changed) {
      this.snapshotValue = { ...this.snapshotValue, pms: this.snapshotValue.pms.with(index, pm) };
      this.emitChange("pm.updated", { pm });
    }
    return pm;
  }

  unarchivePm(pmId: PmId): Pm {
    this.check();
    this.unarchived.push(pmId);
    return {
      id: pmId,
      name: `pm-${pmId}`,
      vendor: "claude",
      defaultModel: null,
      effort: null,
      personaFile: null,
      createdAt: 1,
      archivedAt: null,
    };
  }

  snapshot(): LedgerSnapshot {
    this.check();
    return { ...this.snapshotValue, seq: this.seq };
  }

  messagesBefore(conversationId: ConversationId, before: MessageId): MessagesPage {
    this.check();
    this.messagesBeforeCalls.push({ conversationId, before });
    this.requireConversation(conversationId);
    const older = this.messages.filter((m) => m.conversationId === conversationId && m.id < before);
    return { messages: older.slice(-MESSAGE_PAGE_SIZE), hasMore: older.length > MESSAGE_PAGE_SIZE };
  }

  lookupConversations(query: { ids: readonly ConversationId[]; workerIds: readonly WorkerId[] }): ConversationsLookup {
    this.check();
    this.lookupCalls.push(query);
    const ids = new Set(query.ids);
    const workerIds = new Set(query.workerIds);
    return {
      conversations: this.snapshotValue.conversations.filter(
        (c) => ids.has(c.conversation.id) || (c.workerId !== undefined && workerIds.has(c.workerId)),
      ),
      sessions: [],
    };
  }

  completedWork(pmId: PmId, cursor: CompletedCursor | null, limit: number): CompletedWorkPage {
    this.check();
    this.completedWorkCalls.push({ pmId, cursor, limit });
    if (!this.snapshotValue.pms.some((p) => p.id === pmId)) throw new LedgerRequestError("not_found", `Unknown project manager ${pmId}`);
    return this.completedWorkPageValue;
  }

  changesSince(seq: number): ChangesSince {
    this.check();
    this.changesSinceCalls.push(seq);
    const oldest = this.buffer[0]?.seq ?? this.seq + 1;
    if (seq < this.initialSeq || seq > this.seq || seq < oldest - 1) return { kind: "resync" };
    return { kind: "ok", changes: this.buffer.filter((c) => c.seq > seq) };
  }

  onChange(listener: (change: Change) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getRouterDigest(): DeviceRouterDigest {
    this.check();
    this.routerCalls.push({ call: "digest", args: [] });
    return this.routerDigestValue;
  }

  listRouterItems(beforeCursor?: string, limit?: number, kind?: "report"): RouterItemsPage {
    this.check();
    this.routerCalls.push({ call: "listItems", args: kind === undefined ? [beforeCursor, limit] : [beforeCursor, limit, kind] });
    return this.routerItemsPageValue;
  }

  answerAsk(askMessageId: MessageId, input: ResolveRouterItemRequest): ResolveRouterItemResponse {
    this.check();
    this.routerCalls.push({ call: "answerAsk", args: [askMessageId, input] });
    return this.resolveRouterItem(askMessageId, input);
  }

  userBlockerVendors = new Map<UserBlockerId, AgentVendor>();

  recheckUserBlocker(id: UserBlockerId): RecheckUserBlockerResponse {
    this.check();
    const vendor = this.userBlockerVendors.get(id);
    if (vendor === undefined) throw new LedgerRequestError("not_found", "这张卡不在了");
    this.userBlockerVendors.delete(id);
    return { blocker: { id, kind: "vendor_signed_out", vendor, device: "测试机", recheckedAs: null }, resolved: true };
  }

  deliveryOf(message: Pick<Message, "workerId" | "sender" | "text" | "meta">): { prefixes: string[]; text: string } {
    return deliveryParts(message);
  }

  resolveRouterItem(itemId: RouterItemId, input: ResolveRouterItemRequest): ResolveRouterItemResponse {
    this.check();
    this.routerCalls.push({ call: "resolveItem", args: [itemId, input] });
    if ("action" in input) {
      return {
        item: {
          id: itemId,
          kind: "report",
          status: "archived",
          pmId: 1,
          projectId: null,
          conversationId: 1,
          summary: "已归档",
          links: [],
          createdAt: 1,
          updatedAt: 2,
        },
      };
    }
    return {
      item: {
        id: itemId,
        kind: "decision",
        status: "resolved",
        pmId: 1,
        projectId: null,
        conversationId: 1,
        question: "q",
        context: "",
        options: ["A", "B"],
        askMessageId: null,
        resolution: {
          chosenIndex: input.optionIndex ?? null,
          chosenOption: (input.optionIndex ?? null) === null ? (input.choice ?? null) : "A",
          note: input.note ?? "",
          actor: "router",
          resolvedAt: 2,
          clientId: input.clientId,
        },
        createdAt: 1,
        updatedAt: 2,
      },
      messageId: 99,
    };
  }

  archiveAllRouterReports(): ArchiveAllReportsResponse {
    this.check();
    this.routerCalls.push({ call: "archiveAllReports", args: [] });
    return { archivedIds: [1], updatedAt: 2 };
  }

  updateRouterSettings(input: UpdateRouterSettingsRequest): RouterSettings {
    this.check();
    this.routerCalls.push({ call: "updateSettings", args: [input] });
    return { ...defaultRouterSettings(), ...input, updatedAt: 2 };
  }

  listRouterCommands(beforeCursor?: string, limit?: number): import("../../shared/index.ts").RouterCommandsPage {
    this.check();
    this.routerCalls.push({ call: "listCommands", args: [beforeCursor, limit] });
    return { commands: [], nextCursor: null, hasMore: false };
  }

  private makeTaskGraph(graphId: TaskGraphId, status: TaskGraph["status"] = "active"): TaskGraph {
    return {
      id: graphId,
      projectId: 1,
      pmId: 1,
      conversationId: 1,
      title: `g-${graphId}`,
      status,
      originMsgId: null,
      nodes: [],
      edges: [],
      createdAt: 1,
      updatedAt: 2,
      completedAt: status === "active" ? null : 2,
      readySince: null,
    };
  }

  decideTaskNode(graphId: TaskGraphId, nodeKey: TaskNodeKey, input: DecideTaskNodeRequest): DecideTaskNodeResponse {
    this.check();
    this.taskGraphCalls.push({ call: "decideNode", args: [graphId, nodeKey, input] });
    return { graph: this.makeTaskGraph(graphId), messageId: 101 };
  }

  skipTaskNode(graphId: TaskGraphId, nodeKey: TaskNodeKey, input: SkipTaskNodeRequest): SkipTaskNodeResponse {
    this.check();
    this.taskGraphCalls.push({ call: "skipNode", args: [graphId, nodeKey, input] });
    return { graph: this.makeTaskGraph(graphId), messageId: 102 };
  }

  cancelTaskGraph(graphId: TaskGraphId, input: CancelTaskGraphRequest): CancelTaskGraphResponse {
    this.check();
    this.taskGraphCalls.push({ call: "cancelGraph", args: [graphId, nodeKeyOrReason(input)] });
    return { graph: this.makeTaskGraph(graphId, "cancelled"), messageId: 103 };
  }

  asLedger(): Ledger {
    const unused = (name: string) => () => {
      throw new Error(`FakeLedger.${name} is not used by ui-server`);
    };
    return {
      postUserMessage: (i) => this.postUserMessage(i),
      requestStop: (c) => this.requestStop(c),
      startSideChat: unused("startSideChat"),
      draftSideChatSummary: unused("draftSideChatSummary"),
      returnSideChatToPm: unused("returnSideChatToPm"),
      renameSideChat: unused("renameSideChat"),
      endWorkerConversation: (c) => this.endWorkerConversation(c),
      rewindLastUserMessage: (c) => this.rewindLastUserMessage(c),
      composerTarget: unused("composerTarget"),
      snapshot: () => this.snapshot(),
      messagesBefore: (c, b) => this.messagesBefore(c, b),
      messagesAfter: unused("messagesAfter"),
      lookupConversations: (q) => this.lookupConversations(q),
      pendingCards: () => [],
      waitingCards: unused("waitingCards"),
      taskGroupPage: unused("taskGroupPage"),
      completedWork: (p, c, l) => this.completedWork(p, c, l),
      currentChangeSeq: () => this.currentSeq,
      changesSince: (s) => this.changesSince(s),
      onStream: this.streams.subscribe,
      streamPreview: this.streams.previewOf,
      onChange: (l) => this.onChange(l),
      onStopRequested: unused("onStopRequested"),
      onActionEnqueued: unused("onActionEnqueued"),
      applyDriverEvent: unused("applyDriverEvent"),
      settleDriverEvents: unused("settleDriverEvents"),
      refreshSessionState: unused("refreshSessionState"),
      turnsLostOnShutdown: unused("turnsLostOnShutdown"),
      recoverAfterRestart: unused("recoverAfterRestart"),
      createPm: (i) => this.createPm(i),
      archivePm: (p) => this.archivePm(p),
      unarchivePm: (p) => this.unarchivePm(p),
      purgeExpiredArchivedPms: unused("purgeExpiredArchivedPms"),
      getMessage: (id) => this.storedMessages.get(id) ?? null,
      turnReplyOf: (id) => this.turnReplies.get(id) ?? null,
      sentFileAllows: (s, p) => this.sentFileAllows(s, p),
      shareHubFiles: unused("shareHubFiles"),
      onActionFailed: unused("onActionFailed"),
      stopMessage: unused("stopMessage"),
      reportHealth: (module, error, vendor) => {
        this.check();
        const normalized = normalizeHealthVendor(module, vendor);
        this.healthCalls.push({ module, error, vendor: normalized });
        const key = healthEntryKey({ module, vendor: normalized });
        const idx = this.snapshotValue.health.findIndex((entry) => healthEntryKey(entry) === key);
        if (error === null) {
          const existing = idx === -1 ? undefined : this.snapshotValue.health[idx];
          if (existing === undefined || (existing.consecutiveFailures === 0 && existing.lastError === null)) return;
          const cleared: HealthEntry = { ...existing, consecutiveFailures: 0, lastError: null, updatedAt: this.seq + 1 };
          this.snapshotValue.health[idx] = cleared;
          this.emitChange("health.updated", { health: cleared });
          return;
        }
        const prev = idx === -1 ? undefined : this.snapshotValue.health[idx];
        const next: HealthEntry = {
          module,
          ...(normalized === null ? {} : { vendor: normalized }),
          consecutiveFailures: (prev?.consecutiveFailures ?? 0) + 1,
          lastError: error,
          updatedAt: this.seq + 1,
        };
        if (idx === -1) this.snapshotValue.health.push(next);
        else this.snapshotValue.health[idx] = next;
        this.emitChange("health.updated", { health: next });
      },
      getPersona: (p) => this.getPersona(p),
      listWorkerRoles: () => [],
      getWorkerRole: () => { throw new Error("getWorkerRole not used in UI tests"); },
      getWorkerRoleById: () => { throw new Error("getWorkerRoleById not used in UI tests"); },
      setWorkerRole: () => { throw new Error("setWorkerRole not used in UI tests"); },
      updateWorkerRoleById: () => { throw new Error("updateWorkerRoleById not used in UI tests"); },
      removeWorkerRole: () => { throw new Error("removeWorkerRole not used in UI tests"); },
      archiveWorkerRoleById: () => { throw new Error("archiveWorkerRoleById not used in UI tests"); },
      restoreWorkerRole: () => { throw new Error("restoreWorkerRole not used in UI tests"); },
      resolveWorkerRoleForDispatch: () => { throw new Error("resolveWorkerRoleForDispatch not used in UI tests"); },
      resolveWorkerRoleForSession: () => null,
      roleCatalogForProject: () => [],
      activeRoleIdsForPm: () => [],
      editPersona: (p, i, a) => this.editPersona(p, i, a),
      revertPersonaChange: (c) => this.revertPersonaChange(c),
      listMemoryTree: (owner) => {
        this.check();
        this.memoryTreeCalls.push(owner);
        return this.memoryTreeValue;
      },
      getMemoryTree: (owner) => {
        this.check();
        this.memoryTreeCalls.push(owner);
        const items = this.memoryTreeValue;
        const totalBytes = items.reduce((sum, item) => (item.isDir ? sum : sum + item.bytes), 0);
        return { items, totalBytes };
      },
      getMemoryFile: (owner, path) => {
        this.check();
        this.memoryFileReads.push({ owner, path });
        const found = this.memoryFiles.get(path);
        if (!found) throw new LedgerRequestError("not_found", `Memory file not found: ${path}`);
        return found;
      },
      putMemoryFile: (owner, path, content, options) => {
        this.check();
        if (options?.createOnly && this.memoryFiles.has(path)) {
          throw new LedgerRequestError("conflict", `File already exists: ${path}`);
        }
        this.memoryFileWrites.push({ owner, path, content });
        const bytes = Buffer.byteLength(content, "utf8");
        const file: MemoryFileDetail = { path, content, bytes, updatedAt: 1_000 };
        this.memoryFiles.set(path, file);
        const totalBytes = [...this.memoryFiles.values()].reduce((sum, f) => sum + f.bytes, 0);
        return { file, totalBytes };
      },
      deleteMemoryFile: (owner, path) => {
        this.check();
        this.memoryFileDeletes.push({ owner, path });
        if (!this.memoryFiles.delete(path)) throw new LedgerRequestError("not_found", `Memory file not found: ${path}`);
      },
      getMemoryEnv: () => [],
      setMemoryEnv: (_owner, entries) => [...entries],
      listMemoryEnvKeys: () => [],
      getPmCapabilityPolicy: (p) => this.getPmCapabilityPolicy(p),
      getRouterCapabilityPolicy: () => this.getRouterCapabilityPolicy(),
      getCapabilities: (scope) => this.getCapabilities(scope),
      patchCapabilities: (scope, patch) => this.patchCapabilities(scope, patch),
      resetPmCapabilities: (p) => this.resetPmCapabilities(p),
      customizedCapabilityPms: () => this.customizedCapabilityPms(),
      setProjectSetupCommand: (id, command) => this.setProjectSetupCommand(id, command),
      setPmLook: (p, look) => this.setPmLook(p, look),
      setPmPinned: (p, pinned) => this.setPmPinned(p, pinned),
      setHandoverThreshold: (tokens) => {
        this.snapshotValue = { ...this.snapshotValue, handoverThreshold: tokens };
        this.emitChange("handover.threshold.updated", { tokens });
        return tokens;
      },
      setDefaultFallback: (v) => this.setDefaultFallback(v),
      setPmFallback: (p, v) => this.setPmFallback(p, v),
      pmProjectMainFolder: (p) => this.pmProjectMainFolder(p),
      retryMessage: (m, v) => this.retryMessage(m, v),
      continueTurn: (t, v) => this.continueTurn(t, v),
      renewSession: (p) => this.renewSession(p),
      waitsForHandover: unused("waitsForHandover"),
      runAutoRenew: unused("runAutoRenew"),
      sessionPreamble: unused("sessionPreamble"),
      claimHandover: unused("claimHandover"),
      handoverForked: unused("handoverForked"),
      handoverWritten: unused("handoverWritten"),
      handoverFailed: unused("handoverFailed"),
      handoverCleaned: unused("handoverCleaned"),
      uncleanedHandovers: unused("uncleanedHandovers"),
      addTrigger: (pmId, args) => {
        this.check();
        this.triggerCalls.push({ call: "add", args: [pmId, args] });
        return makeTrigger({ id: 5, pmId, name: args.name, command: args.on, body: args.body });
      },
      setTriggerEnabled: (id, enabled) => {
        this.check();
        this.triggerCalls.push({ call: "enable", args: [id, enabled] });
        return makeTrigger({ id, enabled });
      },
      removeTrigger: (id) => {
        this.check();
        this.triggerCalls.push({ call: "remove", args: [id] });
      },
      getRouterDigest: () => this.getRouterDigest(),
      listRouterItems: (c, l, k) => this.listRouterItems(c, l, k),
      resolveRouterItem: (id, i) => this.resolveRouterItem(id, i),
      answerAsk: (id, i) => this.answerAsk(id, i),
      recheckUserBlocker: (id) => this.recheckUserBlocker(id),
      userBlockerVendor: (id) => this.userBlockerVendors.get(id) ?? null,
      deliveryOf: (m) => this.deliveryOf(m),
      archiveAllRouterReports: () => this.archiveAllRouterReports(),
      updateRouterSettings: (i) => this.updateRouterSettings(i),
      listRouterCommands: (c, l) => this.listRouterCommands(c, l),
      decideTaskNode: (g, k, i) => this.decideTaskNode(g, k, i),
      skipTaskNode: (g, k, i) => this.skipTaskNode(g, k, i),
      cancelTaskGraph: (g, i) => this.cancelTaskGraph(g, i),
      hubCall: unused("hubCall"),
      sessionRole: unused("sessionRole"),
      workerStartFolder: unused("workerStartFolder"),
      workerPrTarget: unused("workerPrTarget"),
      workerTranscriptTarget: unused("workerTranscriptTarget"),
      getLaunchContext: unused("getLaunchContext"),
      personaUpdate: unused("personaUpdate"),
      getWorktreeTask: unused("getWorktreeTask"),
      onSetupStarted: unused("onSetupStarted"),
      waitsForTurnCompletion: unused("waitsForTurnCompletion"),
      waitsForFirstTurn: unused("waitsForFirstTurn"),
      onWorktreeCreated: unused("onWorktreeCreated"),
      recordReviewCheckout: unused("recordReviewCheckout"),
      recordReviewSnapshot: unused("recordReviewSnapshot"),
      noteWorkspaceCheckout: unused("noteWorkspaceCheckout"),
      getWorktreeSyncTask: unused("getWorktreeSyncTask"),
      onWorktreeSynced: unused("onWorktreeSynced"),
      getReviewVerifyTask: unused("getReviewVerifyTask"),
      onReviewVerified: unused("onReviewVerified"),
      syncPersonaFiles: unused("syncPersonaFiles"),
    };
  }
}

function nodeKeyOrReason(input: CancelTaskGraphRequest): CancelTaskGraphRequest {
  return input;
}
