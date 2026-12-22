import type { TurnSummary } from "../shared/turn.ts";
import {
  MAX_CONVERSATION_LOOKUP_STATES,
  MAX_PENDING_CARDS_PER_PM,
  MAX_REWOUND_PENDING_KEYS,
  ROUTER_ACTIVE_ITEMS_SNAPSHOT_MAX,
  ROUTER_STREAM_LIVE_MAX,
  PENDING_SANDBOX_APPROVALS_SNAPSHOT_MAX,
  PENDING_APP_APPROVALS_SNAPSHOT_MAX,
  TURN_HISTORY_MAX_PER_CONV,
  formatAppApprovalCardText,
  type AppApprovalRef,
  askOf,
  healthEntryKey,
  formatSandboxApprovalCardText,
  clearRateLimitRejection,
  emptyRouterSlice,
  isQuotaExhausted,
  isRewoundMessage,
  isWorkerEndLine,
  serverInfoFor,
  sessionOf,
  systemEventOf,
  userMessageDedupeKey,
  workerEventOf,
  type Attachment,
  type Change,
  type ConversationId,
  type ConversationSnapshot,
  type ConversationsLookup,
  type FallbackChoice,
  type HealthEntry,
  type Message,
  type MessageId,
  type Pm,
  type PmId,
  type Project,
  type ProjectFolder,
  type RouterItem,
  type RouterSlice,
  type TriggerRecord,
  type ServerInfo,
  type SessionState,
  type StateSnapshot,
  type TaskGraph,
  type WorkerId,
  type WorkerPick,
} from "../shared/index.ts";
import type { ErrorInfo } from "./format.ts";
import { normalizeTaskGraph, normalizeTaskGraphs } from "./task-graph-compat.ts";
import type { ConnectionStatus } from "./connection.ts";
import { updateWorkerGroups, withWorkerGroup, workerGroupField, type WithWorkerGroup } from "./worker-group.ts";

export interface PendingMessage {
  clientId: string;
  conversationId: ConversationId;
  text: string;
  attachments: Attachment[];
  workerPick?: WorkerPick;
  phase: "sending" | "failed";
  failure?: "attachments_missing" | "rejected";
  reason?: ErrorInfo;
  createdAt: number;
}

export type OlderState = "loading" | "error";

export type RetryPhase = "retrying" | "error";

export interface ConversationView extends WithWorkerGroup {
  conversation: ConversationSnapshot["conversation"];
  messages: Message[];
  hasMore: boolean;
  workerId?: WorkerId;
  workerEnded?: boolean;
  workerLine?: ConversationSnapshot["workerLine"];
  workerBranch?: string | null;
  workerWorkspace?: ConversationSnapshot["workerWorkspace"];
  workerKind?: ConversationSnapshot["workerKind"];
  outsideRev?: number;
  /** Summaries of the turns behind the loaded messages, merged by turn id; absent when the daemon predates the turn ledger. */
  turns?: readonly TurnSummary[];
}

type Phase = "loading" | "ready" | "error" | "unauthorized";

interface PendingSandboxCard {
  id: number;
  workerId?: number;
  conversationId: ConversationId;
  text: string;
}

type PendingAppCard = AppApprovalRef & { conversationId: ConversationId; text: string };

export interface HubState {
  groupsEnabled?: boolean;
  workRevision?: Record<PmId, number | undefined>;
  phase: Phase;
  loadError?: ErrorInfo;
  connection: ConnectionStatus;
  /** Writes to a remote computer wait while missed changes or a hint of loss are still being checked. */
  recovering: boolean;
  seq: number;
  bootId: string | null;
  pms: Pm[];
  projects: Project[];
  folders: ProjectFolder[];
  personaRev: Record<PmId, number | undefined>;
  snapshotRev: number;
  pendingCardsRev: Record<PmId, number | undefined>;
  settledCards: { id: MessageId; seq: number }[];
  conversations: Record<ConversationId, ConversationView>;
  sessions: SessionState[];
  health: HealthEntry[];
  triggers: TriggerRecord[];
  router: RouterSlice;
  fallback?: FallbackChoice;
  pendingAppCards?: readonly PendingAppCard[];
  pendingSandboxCards?: readonly PendingSandboxCard[];
  activeTaskGraphs: TaskGraph[];
  lookups: Record<ConversationId, "loading" | "missing" | "error" | undefined>;
  server: ServerInfo;
  pending: PendingMessage[];
  older: Record<ConversationId, OlderState | undefined>;
  olderLoaded?: Record<ConversationId, boolean | undefined>;
  retry: Record<MessageId, RetryPhase | undefined>;
  rewoundKeys?: readonly string[];
}

export const MAX_LIVE_MESSAGES = 200;

export const initialState: HubState = {
  phase: "loading",
  connection: "connecting",
  recovering: false,
  seq: 0,
  bootId: null,
  pms: [],
  projects: [],
  folders: [],
  personaRev: {},
  snapshotRev: 0,
  pendingCardsRev: {},
  settledCards: [],
  conversations: {},
  sessions: [],
  health: [],
  triggers: [],
  router: emptyRouterSlice(),
  activeTaskGraphs: [],
  lookups: {},
  server: serverInfoFor("darwin"),
  pending: [],
  older: {},
  retry: {},
};

export type HubAction =
  | { type: "loading" }
  | { type: "loaded"; snapshot: StateSnapshot }
  | { type: "loadFailed"; unauthorized: boolean; error?: ErrorInfo }
  | { type: "change"; change: Change }
  | { type: "connection"; status: ConnectionStatus }
  | { type: "recovering"; recovering: boolean }
  | { type: "olderStart"; conversationId: ConversationId }
  | { type: "olderDone"; conversationId: ConversationId; messages: Message[]; hasMore: boolean; turns?: readonly TurnSummary[] }
  | { type: "olderFailed"; conversationId: ConversationId }
  | { type: "pendingAdd"; pending: PendingMessage }
  | { type: "pendingPhase"; clientId: string; phase: PendingMessage["phase"]; failure?: PendingMessage["failure"]; reason?: ErrorInfo }
  | { type: "pendingRewind"; clientId: string }
  | { type: "messageRewind"; conversationId: ConversationId; messageId: MessageId }
  | { type: "lookupStart"; ids: readonly ConversationId[] }
  | { type: "lookupDone"; ids: readonly ConversationId[]; lookup: ConversationsLookup }
  | { type: "lookupFailed"; ids: readonly ConversationId[] }
  | { type: "retryStart"; messageId: MessageId }
  | { type: "retryFailed"; messageId: MessageId };

function withRewoundMeta(message: Message): Message {
  if (isRewoundMessage(message)) return message;
  return { ...message, meta: { ...(message.meta ?? {}), rewound: true } };
}

export function upsertMessage(messages: Message[], message: Message): Message[] {
  const last = messages.at(-1);
  if (last === undefined || message.id > last.id) return [...messages, message];
  if (message.id === last.id) return messages.with(messages.length - 1, isRewoundMessage(last) ? withRewoundMeta(message) : message);
  const index = messages.findIndex((m) => m.id >= message.id);
  const existing = messages[index];
  if (existing?.id === message.id) return messages.with(index, isRewoundMessage(existing) ? withRewoundMeta(message) : message);
  return messages.toSpliced(index, 0, message);
}

function dropConfirmed(pending: PendingMessage[], messages: Message[]): PendingMessage[] {
  if (pending.length === 0) return pending;
  const keys = new Set(messages.filter((m) => m.sender === "user").map((m) => m.dedupeKey));
  const rest = pending.filter((p) => !keys.has(userMessageDedupeKey(p.conversationId, p.clientId)));
  return rest.length === pending.length ? pending : rest;
}

function upsertBy<T>(list: T[], item: T, same: (a: T, b: T) => boolean): T[] {
  const index = list.findIndex((x) => same(x, item));
  return index === -1 ? [...list, item] : list.with(index, item);
}

function dropSessionQuotaRejection(
  sessions: SessionState[],
  conversationId: ConversationId,
  sessionId?: number | null,
): SessionState[] {
  const current = sessionOf({ sessions }, conversationId);
  const targetId = sessionId ?? current?.sessionId;
  if (targetId == null) return sessions;
  if (current?.sessionId === targetId && !isQuotaExhausted(current.rateLimit)) return sessions;
  if (!sessions.some((s) => s.sessionId === targetId && isQuotaExhausted(s.rateLimit))) return sessions;
  return sessions.map((s) =>
    s.sessionId === targetId && s.rateLimit !== null && isQuotaExhausted(s.rateLimit)
      ? { ...s, rateLimit: clearRateLimitRejection(s.rateLimit) }
      : s,
  );
}

function capRouterItems(items: RouterItem[]): { items: RouterItem[]; reportsTrimmed: boolean } {
  let decisions = 0;
  let reports = 0;
  let decisionsTrimmed = false;
  let reportsTrimmed = false;
  for (const x of items) {
    if (x.kind === "decision") {
      if (++decisions > ROUTER_ACTIVE_ITEMS_SNAPSHOT_MAX) decisionsTrimmed = true;
    } else if (++reports > ROUTER_STREAM_LIVE_MAX) {
      reportsTrimmed = true;
    }
  }
  if (!decisionsTrimmed && !reportsTrimmed) return { items, reportsTrimmed: false };
  decisions = 0;
  reports = 0;
  return {
    items: items.filter((x) =>
      x.kind === "decision" ? ++decisions <= ROUTER_ACTIVE_ITEMS_SNAPSHOT_MAX : ++reports <= ROUTER_STREAM_LIVE_MAX,
    ),
    reportsTrimmed,
  };
}

function dropRetryIfSettled(retry: HubState["retry"], message: Message): HubState["retry"] {
  if (message.status === "failed" || retry[message.id] === undefined) return retry;
  const { [message.id]: _settled, ...rest } = retry;
  return rest;
}

function advanceWorkerLine(
  conversations: Record<ConversationId, ConversationView>,
  message: Message,
): Record<ConversationId, ConversationView> {
  const line = workerEventOf(message);
  if (line === null) return conversations;
  const target = conversations[line.workerConversationId];
  if (!target) return conversations;
  const prev = target.workerLine;
  const endedAt = isWorkerEndLine(line) ? Math.max(prev?.endedAt ?? 0, message.createdAt) : (prev?.endedAt ?? null);
  const workerLine =
    prev === undefined || message.id >= prev.messageId
      ? { messageId: message.id, at: message.createdAt, line, endedAt }
      : { ...prev, endedAt };
  return { ...conversations, [line.workerConversationId]: { ...target, workerLine } };
}

function clearConversationStreaming(sessions: SessionState[], conversationId: ConversationId): SessionState[] {
  if (!sessions.some((s) => s.conversationId === conversationId && s.streamingText !== undefined)) return sessions;
  return sessions.map((s) => {
    if (s.conversationId !== conversationId || s.streamingText === undefined) return s;
    const { streamingText: _, ...clean } = s;
    return clean;
  });
}

function withSandboxCard(state: HubState, message: Message): HubState {
  if (message.meta?.needsUser !== true || !("sandboxApprovalRef" in message.meta)) return state;
  const ask = askOf(message);
  const id = ask?.sandboxApprovalRef?.approvalId;
  if (id === undefined) return state;
  const cards = state.pendingSandboxCards ?? [];
  const remaining = cards.filter((card) => card.id !== id);
  if (ask?.answered || ask?.closed) return remaining.length === cards.length ? state : { ...state, pendingSandboxCards: remaining };
  const card = { id, workerId: ask?.sandboxApprovalRef?.workerId, conversationId: message.conversationId, text: message.text };
  return { ...state, pendingSandboxCards: [card, ...remaining].slice(0, PENDING_SANDBOX_APPROVALS_SNAPSHOT_MAX) };
}

function withAppCard(state: HubState, message: Message): HubState {
  if (message.meta?.appApprovalRef === undefined) return state;
  const ask = askOf(message);
  const ref = ask?.appApprovalRef;
  if (ask === null || ref === undefined) return state;
  const cards = state.pendingAppCards ?? [];
  const index = cards.findIndex((card) => card.approvalId === ref.approvalId);
  if (ask.answered === true || ask.closed === true) {
    return index < 0 ? state : { ...state, pendingAppCards: cards.filter((_, i) => i !== index) };
  }
  const old = cards[index];
  if (old !== undefined && old.text === message.text && old.workerTitle === ref.workerTitle &&
      (old.warning ?? null) === (ref.warning ?? null) && old.expiresAt === ref.expiresAt &&
      old.appName === ref.appName && old.appId === ref.appId && old.riskLevel === ref.riskLevel) return state;
  const card: PendingAppCard = { ...ref, conversationId: message.conversationId, text: message.text };
  return { ...state, pendingAppCards: [card, ...cards.filter((_, i) => i !== index)].slice(0, PENDING_APP_APPROVALS_SNAPSHOT_MAX) };
}

function sameTurn(a: TurnSummary, b: TurnSummary): boolean {
  return a === b || (
    a.id === b.id && a.conversationId === b.conversationId && a.sessionId === b.sessionId &&
    a.status === b.status && a.outcome === b.outcome && a.cause === b.cause &&
    a.stopSource === b.stopSource && (a.failureReason ?? null) === (b.failureReason ?? null) && a.parentTurnId === b.parentTurnId &&
    a.startedAt === b.startedAt && a.endedAt === b.endedAt && a.durationMs === b.durationMs &&
    a.firstOutputId === b.firstOutputId && a.lastOutputId === b.lastOutputId &&
    a.background?.activeCount === b.background?.activeCount &&
    a.background?.waitingSince === b.background?.waitingSince &&
    a.background?.remindersSent === b.background?.remindersSent &&
    a.inputs.length === b.inputs.length && a.inputs.every((input, i) => {
      const other = b.inputs[i]!;
      return input.messageId === other.messageId && input.role === other.role && input.afterMessageId === other.afterMessageId;
    })
  );
}

function preferTurn(current: TurnSummary | undefined, incoming: TurnSummary, olderPage = false): TurnSummary {
  if (current === undefined) return incoming;
  if (current.status === "ended" && incoming.status === "running") return current;
  if (olderPage && (current.status === "ended" || incoming.status === "running")) return current;
  return sameTurn(current, incoming) ? current : incoming;
}

function boundTurns(turns: TurnSummary[]): readonly TurnSummary[] {
  return turns.length > TURN_HISTORY_MAX_PER_CONV ? turns.slice(-TURN_HISTORY_MAX_PER_CONV) : turns;
}

function mergeOlderTurns(current: ConversationView["turns"], incoming: ConversationView["turns"]): ConversationView["turns"] {
  if (incoming === undefined || incoming.length === 0) return current ?? incoming;
  if (current === undefined || current.length === 0) return incoming;
  const byId = new Map(current.map((turn) => [turn.id, turn]));
  let changed = false;
  for (const turn of incoming) {
    const previous = byId.get(turn.id);
    const next = preferTurn(previous, turn, true);
    if (next === previous) continue;
    changed = true;
    byId.set(turn.id, next);
  }
  return changed ? boundTurns([...byId.values()].sort((a, b) => a.id - b.id)) : current;
}

function snapshotTurns(current: ConversationView["turns"], incoming: ConversationView["turns"]): ConversationView["turns"] {
  if (current === undefined || incoming === undefined) return incoming;
  const byId = new Map(current.map((turn) => [turn.id, turn]));
  const merged = incoming.map((turn) => preferTurn(byId.get(turn.id), turn));
  return merged.length === current.length && merged.every((turn, i) => turn === current[i]) ? current : merged;
}

export function applyTurnUpdate(state: HubState, turn: TurnSummary): HubState {
  const view = state.conversations[turn.conversationId];
  if (view === undefined || view.conversation.purgedAt !== undefined) return state;
  const current = view.turns ?? [];
  const index = current.findIndex((entry) => entry.id === turn.id);
  const previous = current[index];
  const next = preferTurn(previous, turn);
  if (next === previous) return state;
  const turns = index === -1 ? boundTurns([...current, next].sort((a, b) => a.id - b.id)) : current.with(index, next);
  return { ...state, conversations: { ...state.conversations, [turn.conversationId]: { ...view, turns } } };
}

function applyMessageChange(
  state: HubState,
  next: HubState,
  change: Extract<Change, { type: "message.created" | "message.updated" }>,
): HubState {
  const raw = change.data.message;
  const wasRewoundPending = state.rewoundKeys?.includes(raw.dedupeKey) === true;
  const message = wasRewoundPending ? withRewoundMeta(raw) : raw;
  const prepared = withAppCard(withSandboxCard(next, message), message);
  const nextBase = wasRewoundPending ? { ...prepared, rewoundKeys: state.rewoundKeys!.filter((k) => k !== raw.dedupeKey) } : prepared;
  const afterStreaming =
    change.type === "message.created" &&
    message.sender === "agent" &&
    message.sessionId !== null &&
    state.sessions.some((s) => s.sessionId === message.sessionId && s.streamingText !== undefined)
      ? state.sessions.map((s) => {
          if (s.sessionId !== message.sessionId || s.streamingText === undefined) return s;
          const { streamingText: _, ...clean } = s;
          return clean;
        })
      : state.sessions;
  const sessions =
    change.type === "message.created" &&
    message.status === "queued" &&
    (message.sender === "user" || message.sender === "pm")
      ? dropSessionQuotaRejection(afterStreaming, message.conversationId, message.sessionId)
      : afterStreaming;
  const view = state.conversations[message.conversationId];
  if (!view) return { ...nextBase, sessions };
  if (
    view.conversation.kind === "worker" &&
    view.messages.length === 0 &&
    view.hasMore &&
    state.older[message.conversationId] !== "loading"
  ) {
    return {
      ...nextBase,
      sessions,
      pending: dropConfirmed(state.pending, [message]),
      retry: dropRetryIfSettled(state.retry, message),
    };
  }
  if (view.hasMore && view.messages.length > 0 && message.id < view.messages[0]!.id) {
    const advanced = advanceWorkerLine(state.conversations, message);
    const conversations = { ...advanced, [message.conversationId]: { ...view, outsideRev: (view.outsideRev ?? 0) + 1 } };
    return { ...nextBase, sessions, conversations, pending: dropConfirmed(state.pending, [message]), retry: dropRetryIfSettled(state.retry, message) };
  }
  const updated = upsertMessage(view.messages, message);
  const trim =
    !state.olderLoaded?.[message.conversationId] &&
    state.older[message.conversationId] !== "loading" &&
    updated.length > MAX_LIVE_MESSAGES;
  const messages = trim ? updated.slice(-MAX_LIVE_MESSAGES) : updated;
  const conversations = advanceWorkerLine(
    {
      ...state.conversations,
      [message.conversationId]: { ...view, messages, hasMore: view.hasMore || trim },
    },
    message,
  );
  const roleChangedPmId =
    change.type === "message.created" &&
    message.sender === "system" &&
    view.conversation.pmId !== null &&
    systemEventOf(message)?.event === "worker_role.changed"
      ? view.conversation.pmId
      : null;
  const personaRev =
    roleChangedPmId === null
      ? nextBase.personaRev
      : { ...nextBase.personaRev, [roleChangedPmId]: (nextBase.personaRev[roleChangedPmId] ?? 0) + 1 };
  return {
    ...nextBase,
    personaRev,
    sessions,
    conversations,
    pending: dropConfirmed(state.pending, [message]),
    retry: dropRetryIfSettled(state.retry, message),
  };
}

function invalidateCards(next: HubState, pmId: PmId | null | undefined, settled?: MessageId | null) {
  if (pmId == null || !next.pms.some(pm => pm.id === pmId)) return;
  next.pendingCardsRev = { ...next.pendingCardsRev, [pmId]: next.seq };
  if (settled != null) next.settledCards = [...next.settledCards, { id: settled, seq: next.seq }].slice(-MAX_PENDING_CARDS_PER_PM);
}

function workChangePm(state: HubState, change: Change) {
  switch (change.type) {
    case "project.updated": return change.data.taskGroupsChanged && change.data.project.pmId;
    case "worker.ended": return change.data.pmId;
    case "conversation.created": return change.data.conversation.pmId;
    case "task_graph.updated": return change.data.graph.pmId;
    case "conversation.purged": return state.conversations[change.data.conversationId]?.conversation.pmId;
    case "message.updated":
    case "message.created": return change.data.message.kind === "worker" || askOf(change.data.message)?.sandboxApprovalRef ?
      state.conversations[change.data.message.conversationId]?.conversation.pmId : null;
    case "session.status": {
      const { conversationId, status } = change.data.session;
      const view = conversationId && state.conversations[conversationId];
      return view && view.workerKind === "side_chat" && status === "ended" ? view.conversation.pmId : null;
    }
    default: return null;
  }
}

export function applyChange(state: HubState, change: Change): HubState {
  if (change.seq <= state.seq) return state;
  const next = { ...state, seq: change.seq };
  if (state.groupsEnabled) {
    const pm = workChangePm(state, change);
    if (pm && state.pms.some(p => p.id === pm)) next.workRevision = { ...state.workRevision, [pm]: change.seq };
  }
  switch (change.type) {
    case "message.created":
    case "message.updated": {
      const { message } = change.data;
      const ask = askOf(message);
      if (ask) invalidateCards(next, state.conversations[message.conversationId]?.conversation.pmId, ask.answered || ask.closed ? message.id : null);
      return applyMessageChange(state, next, change);
    }
    case "session.status":
      return { ...next, sessions: upsertBy(state.sessions, change.data.session, (a, b) => a.sessionId === b.sessionId) };
    case "health.updated":
      return { ...next, health: upsertBy(state.health, change.data.health, (a, b) => healthEntryKey(a) === healthEntryKey(b)) };
    case "trigger.updated":
      return { ...next, triggers: upsertBy(state.triggers, change.data.trigger, (a, b) => a.id === b.id) };
    case "trigger.removed":
      return { ...next, triggers: state.triggers.filter((x) => x.id !== change.data.triggerId) };
    case "pm.created":
      return { ...next, pms: upsertBy(state.pms, change.data.pm, (a, b) => a.id === b.id) };
    case "pm.updated": {
      const { pm } = change.data;
      return {
        ...next,
        pms: upsertBy(state.pms, pm, (a, b) => a.id === b.id),
        personaRev: { ...state.personaRev, [pm.id]: (state.personaRev[pm.id] ?? 0) + 1 },
      };
    }
    case "pm.removed": {
      const { pmId } = change.data;
      const { [pmId]: _removed, ...pendingCardsRev } = state.pendingCardsRev;
      const { [pmId]: _work, ...workRevision } = state.workRevision ?? {};
      const removedProjectIds = new Set(state.projects.filter((p) => p.pmId === pmId).map((p) => p.id));
      const conversations = Object.fromEntries(
        Object.entries(state.conversations).filter(([, view]) => view.conversation.pmId !== pmId),
      );
      const routerItems = state.router.items.filter((i) => i.pmId !== pmId);
      const router = routerItems.length === state.router.items.length ? state.router : { ...state.router, items: routerItems };
      const activeTaskGraphs = state.activeTaskGraphs.filter((g) => g.pmId !== pmId);
      return {
        ...next,
        pms: state.pms.filter((p) => p.id !== pmId),
        pendingCardsRev, workRevision,
        projects: state.projects.filter((p) => p.pmId !== pmId),
        folders: state.folders.filter((f) => !removedProjectIds.has(f.projectId)),
        conversations,
        triggers: state.triggers.filter((s) => s.pmId !== pmId),
        router,
        activeTaskGraphs: activeTaskGraphs.length === state.activeTaskGraphs.length ? state.activeTaskGraphs : activeTaskGraphs,
      };
    }
    case "project.created":
    case "project.updated":
      if (change.type === "project.updated") next.conversations = updateWorkerGroups(state.conversations, change.data);
      return { ...next, projects: upsertBy(state.projects, change.data.project, (a, b) => a.id === b.id) };
    case "folders.updated": {
      const { projectId, folders } = change.data;
      return { ...next, folders: [...state.folders.filter((f) => f.projectId !== projectId), ...folders] };
    }
    case "conversation.created": {
      const { conversation, workerId, workerKind, workerWorkspace } = change.data;
      const prev = state.conversations[conversation.id];
      const group = workerGroupField(change.data);
      const extra = {
        ...(workerId !== undefined ? { workerId } : {}),
        ...(workerWorkspace !== undefined ? { workerWorkspace } : {}),
        ...(workerKind === "side_chat" ? { workerKind } : {}),
        ...group,
      };
      if (workerKind === "side_chat") {
        return { ...next, conversations: { ...state.conversations, [conversation.id]: { messages: [], hasMore: false, ...prev, conversation, ...extra } } };
      }
      if (prev) {
        const patchGroup = !prev.taskGroup && !prev.workerGroup && (group.taskGroup || group.workerGroup);
        if (
          (workerId !== undefined && prev.workerId === undefined) ||
          (workerWorkspace !== undefined && prev.workerWorkspace === undefined) ||
          patchGroup
        ) {
          return {
            ...next,
            conversations: {
              ...state.conversations,
              [conversation.id]: {
                ...prev,
                ...(workerId !== undefined ? { workerId } : {}),
                ...(workerWorkspace !== undefined ? { workerWorkspace } : {}),
                ...(patchGroup ? group : {}),
              },
            },
          };
        }
        return next;
      }
      return {
        ...next,
        conversations: { ...state.conversations, [conversation.id]: { conversation, messages: [], hasMore: false, ...extra } },
      };
    }
    case "conversation.purged": {
      const { conversationId, purgedAt } = change.data;
      const view = state.conversations[conversationId];
      if (!view) return next;
      const { [conversationId]: _older, ...older } = state.older;
      return {
        ...next,
        conversations: {
          ...state.conversations,
          [conversationId]: { ...view, conversation: { ...view.conversation, purgedAt }, messages: [], hasMore: false, turns: undefined },
        },
        ...(state.older[conversationId] !== undefined ? { older } : {}),
      };
    }
    case "session.created":
      return { ...next, sessions: upsertBy(state.sessions, change.data.session, (a, b) => a.sessionId === b.sessionId) };
    case "router.settings.updated":
      return { ...next, router: { ...state.router, settings: change.data.settings } };
    case "router.capabilities.updated":
      return next;
    case "fallback.updated":
      return { ...next, fallback: change.data.vendor };
    case "router.item.created":
    case "router.item.updated": {
      const { item } = change.data;
      const existingIndex = state.router.items.findIndex((x) => x.id === item.id);
      if (item.kind === "decision") {
        invalidateCards(next, item.pmId, item.status !== "pending" ? item.askMessageId : null);
        if (item.status !== "pending") {
          if (existingIndex === -1) return next;
          return {
            ...next,
            router: { ...state.router, items: state.router.items.filter((x) => x.id !== item.id) },
          };
        }
        const items =
          existingIndex === -1
            ? capRouterItems([item, ...state.router.items]).items
            : state.router.items.with(existingIndex, item);
        return { ...next, router: { ...state.router, items } };
      }
      if (change.type === "router.item.updated") {
        if (existingIndex === -1) return next;
        return { ...next, router: { ...state.router, items: state.router.items.with(existingIndex, item) } };
      }
      if (existingIndex !== -1) {
        return { ...next, router: { ...state.router, items: state.router.items.with(existingIndex, item) } };
      }
      const capped = capRouterItems([item, ...state.router.items]);
      return {
        ...next,
        router: {
          ...state.router,
          items: capped.items,
          briefingsHasMore: state.router.briefingsHasMore || capped.reportsTrimmed,
        },
      };
    }
    case "router.reports.archived_all": {
      const archived = new Set(change.data.archivedIds);
      let changed = false;
      const items = state.router.items.map((x) => {
        if (x.kind === "report" && archived.has(x.id) && x.status !== "archived") {
          changed = true;
          return { ...x, status: "archived" as const, updatedAt: change.data.updatedAt };
        }
        return x;
      });
      return changed ? { ...next, router: { ...state.router, items } } : next;
    }
    case "router.command.created": {
      const { command } = change.data;
      const existingIndex = state.router.commands.findIndex((c) => c.id === command.id);
      if (existingIndex !== -1) {
        return { ...next, router: { ...state.router, commands: state.router.commands.with(existingIndex, command) } };
      }
      const combined = [command, ...state.router.commands];
      const trimmed = combined.length > ROUTER_STREAM_LIVE_MAX;
      const commands = trimmed ? combined.slice(0, ROUTER_STREAM_LIVE_MAX) : combined;
      return {
        ...next,
        router: {
          ...state.router,
          commands,
          commandsHasMore: state.router.commandsHasMore || trimmed,
        },
      };
    }
    case "router.command.updated": {
      const { command } = change.data;
      const existingIndex = state.router.commands.findIndex((c) => c.id === command.id);
      if (existingIndex === -1) return next;
      return { ...next, router: { ...state.router, commands: state.router.commands.with(existingIndex, command) } };
    }
    case "turn.updated":
      return applyTurnUpdate(next, change.data.turn);
    case "worker.ended": {
      invalidateCards(next, change.data.pmId);
      const { conversationId, workerId } = change.data;
      const view = state.conversations[conversationId];
      const sessions = clearConversationStreaming(state.sessions, conversationId);
      if (!view) return sessions === state.sessions ? next : { ...next, sessions };
      const patchId = view.workerId === undefined;
      const patchEnded = view.workerEnded !== true;
      if (!patchId && !patchEnded) return sessions === state.sessions ? next : { ...next, sessions };
      return {
        ...next,
        sessions,
        conversations: {
          ...state.conversations,
          [conversationId]: {
            ...view,
            ...(patchId ? { workerId } : {}),
            ...(patchEnded ? { workerEnded: true } : {}),
          },
        },
      };
    }
    case "task_graph.created":
    case "task_graph.updated": {
      invalidateCards(next, change.data.graph.pmId);
      const graph = normalizeTaskGraph(change.data.graph);
      const existingIndex = state.activeTaskGraphs.findIndex((g) => g.id === graph.id);
      if (graph.status !== "active") {
        if (existingIndex === -1) return next;
        return {
          ...next,
          activeTaskGraphs: state.activeTaskGraphs.filter((g) => g.id !== graph.id),
        };
      }
      const activeTaskGraphs =
        existingIndex === -1
          ? [graph, ...state.activeTaskGraphs]
          : state.activeTaskGraphs.with(existingIndex, graph);
      return { ...next, activeTaskGraphs };
    }
  }
}

export function referencesUnknownConversation(state: HubState, change: Change): boolean {
  return change.type === "message.created" && !state.conversations[change.data.message.conversationId];
}

function mergeLoaded(state: HubState, lookup: ConversationsLookup): Pick<HubState, "conversations" | "sessions"> {
  let conversations = state.conversations;
  for (const c of lookup.conversations) {
    const existing = conversations[c.conversation.id];
    if (existing !== undefined) {
      const patchId = c.workerId !== undefined && existing.workerId === undefined;
      const patchEnded = c.workerEnded === true && existing.workerEnded !== true;
      const grouped = withWorkerGroup(existing, workerGroupField(c));
      if (patchId || patchEnded || grouped !== existing) {
        if (conversations === state.conversations) conversations = { ...state.conversations };
        conversations[c.conversation.id] = {
          ...grouped,
          ...(patchId ? { workerId: c.workerId } : {}),
          ...(patchEnded ? { workerEnded: true } : {}),
        };
      }
      continue;
    }
    if (conversations === state.conversations) conversations = { ...state.conversations };
    conversations[c.conversation.id] = {
      conversation: c.conversation,
      messages: c.messages,
      hasMore: c.hasMore,
      turns: c.turns,
      ...(c.workerId !== undefined ? { workerId: c.workerId } : {}),
      ...(c.workerEnded ? { workerEnded: true } : {}),
      ...(c.workerLine !== undefined ? { workerLine: c.workerLine } : {}),
      ...(c.workerKind ? { workerKind: c.workerKind } : {}),
      ...(c.workerBranch !== undefined ? { workerBranch: c.workerBranch } : {}),
      ...(c.workerWorkspace !== undefined ? { workerWorkspace: c.workerWorkspace } : {}),
      ...workerGroupField(c),
    };
  }
  const known = new Set(state.sessions.map((s) => s.sessionId));
  const added = lookup.sessions.filter((s) => !known.has(s.sessionId));
  return { conversations, sessions: added.length === 0 ? state.sessions : [...state.sessions, ...added] };
}

function withLookups(
  lookups: HubState["lookups"],
  ids: readonly ConversationId[],
  value: HubState["lookups"][ConversationId],
): HubState["lookups"] {
  const next = { ...lookups };
  for (const id of ids) {
    if (value === undefined) delete next[id];
    else next[id] = value;
  }
  if (Object.keys(next).length > MAX_CONVERSATION_LOOKUP_STATES) {
    for (const [id, status] of Object.entries(next)) {
      if (status !== "loading" && !ids.includes(Number(id))) delete next[Number(id)];
    }
  }
  return next;
}

function keepStillFailed(retry: HubState["retry"], messages: Message[]): HubState["retry"] {
  const failed = new Set(messages.filter((m) => m.status === "failed").map((m) => m.id));
  return Object.fromEntries(Object.entries(retry).filter(([id]) => failed.has(Number(id))));
}

function withoutLoadError(state: HubState): HubState {
  const { loadError: _loadError, ...rest } = state;
  return rest;
}

function endedBefore(state: HubState, conversationId: ConversationId): boolean {
  if (state.conversations[conversationId]?.workerEnded === true) return true;
  const sessions = state.sessions.filter((s) => s.conversationId === conversationId);
  return sessions.length > 0 && sessions.every((s) => s.status === "ended");
}

// Older remote daemons omit commandsHasMore/briefingsHasMore; assume more pages when the window is non-empty.
function normalizeRouterSlice(router: RouterSlice): RouterSlice {
  const raw = router as Partial<Pick<RouterSlice, "commandsHasMore" | "briefingsHasMore">> & RouterSlice;
  if (typeof raw.commandsHasMore === "boolean" && typeof raw.briefingsHasMore === "boolean") {
    return router;
  }
  return {
    ...router,
    commandsHasMore: raw.commandsHasMore ?? router.commands.length > 0,
    briefingsHasMore: raw.briefingsHasMore ?? router.items.some((x) => x.kind === "report"),
  };
}

function fromSnapshot(state: HubState, snapshot: StateSnapshot): HubState {
  const conversations: Record<ConversationId, ConversationView> = {};
  for (const c of snapshot.conversations) {
    const prev = state.conversations[c.conversation.id];
    const keepLoaded =
      c.messages.length === 0 && c.hasMore && prev !== undefined && prev.messages.length > 0 && endedBefore(state, c.conversation.id);
    const workerId = c.workerId !== undefined ? { workerId: c.workerId } : prev?.workerId !== undefined ? { workerId: prev.workerId } : {};
    const workerEnded = c.workerEnded === true ? { workerEnded: true } : {};
    const workerLine = c.workerLine !== undefined ? { workerLine: c.workerLine } : {};
    const workerBranch = c.workerBranch !== undefined ? { workerBranch: c.workerBranch } : {};
    const workerWorkspace =
      c.workerWorkspace !== undefined
        ? { workerWorkspace: c.workerWorkspace }
        : prev?.workerWorkspace !== undefined
          ? { workerWorkspace: prev.workerWorkspace }
          : {};
    const turns = keepLoaded ? mergeOlderTurns(prev.turns, c.turns) : snapshotTurns(prev?.turns, c.turns);
    conversations[c.conversation.id] = {
      conversation: c.conversation, messages: keepLoaded ? prev.messages : c.messages,
      hasMore: keepLoaded ? prev.hasMore : c.hasMore, ...(turns === undefined ? {} : { turns }), ...workerId, ...workerEnded, ...workerLine, ...workerBranch, ...workerWorkspace, ...(c.workerKind ? { workerKind: c.workerKind } : {}),
      ...workerGroupField(c),
    };
  }
  const all = snapshot.conversations.flatMap((c) => c.messages);
  const base = withoutLoadError(state);
  return {
    ...base,
    phase: "ready",
    seq: snapshot.seq,
    bootId: snapshot.bootId ?? null,
    groupsEnabled: snapshot.workCapabilities?.groups === true && snapshot.workCapabilities.windows === true, workRevision: {},
    snapshotRev: state.snapshotRev + 1,
    pendingCardsRev: {},
    settledCards: [],
    pms: snapshot.pms,
    projects: snapshot.projects,
    folders: snapshot.folders,
    conversations,
    sessions: snapshot.sessions,
    health: snapshot.health,
    triggers: snapshot.triggers ?? [],
    router: normalizeRouterSlice(snapshot.router),
    fallback: snapshot.fallback ?? "off",
    pendingAppCards: snapshot.pendingAppApprovals?.map((approval) => ({
      ...approval, approvalId: approval.id, text: formatAppApprovalCardText(approval),
    })),
    pendingSandboxCards: snapshot.pendingSandboxApprovals?.map((approval) => ({
      id: approval.id, workerId: approval.workerId, conversationId: approval.conversationId, text: formatSandboxApprovalCardText(approval),
    })),
    activeTaskGraphs: normalizeTaskGraphs(snapshot.activeTaskGraphs),
    lookups: {},
    server: snapshot.server,
    pending: dropConfirmed(state.pending, all),
    older: {},
    olderLoaded: {},
    retry: keepStillFailed(state.retry, all),
  };
}

export function reducer(state: HubState, action: HubAction): HubState {
  switch (action.type) {
    case "loading":
      return { ...state, phase: "loading" };
    case "loaded":
      return fromSnapshot(state, action.snapshot);
    case "loadFailed": {
      const { loadError: _old, ...rest } = state;
      const phase = action.unauthorized ? "unauthorized" : state.phase === "ready" ? "ready" : "error";
      return { ...rest, phase, ...(phase === "error" && action.error ? { loadError: action.error } : {}) };
    }
    case "change":
      return applyChange(state, action.change);
    case "connection":
      return { ...state, connection: action.status };
    case "recovering":
      return { ...state, recovering: action.recovering };
    case "olderStart":
      return {
        ...state,
        older: { ...state.older, [action.conversationId]: "loading" },
        olderLoaded: { ...state.olderLoaded, [action.conversationId]: true },
      };
    case "olderFailed":
      return { ...state, older: { ...state.older, [action.conversationId]: "error" } };
    case "olderDone": {
      const view = state.conversations[action.conversationId];
      if (!view || view.conversation.purgedAt !== undefined) return state;
      const known = new Set(view.messages.map((m) => m.id));
      const earlier = action.messages.filter((m) => !known.has(m.id));
      return {
        ...state,
        conversations: {
          ...state.conversations,
          [action.conversationId]: {
            ...view,
            messages: earlier.length === 0 ? view.messages : [...earlier, ...view.messages].toSorted((a, b) => a.id - b.id),
            hasMore: action.hasMore,
            turns: mergeOlderTurns(view.turns, action.turns),
          },
        },
        older: { ...state.older, [action.conversationId]: undefined },
        olderLoaded: { ...state.olderLoaded, [action.conversationId]: true },
      };
    }
    case "lookupStart":
      return { ...state, lookups: withLookups(state.lookups, action.ids, "loading") };
    case "lookupFailed":
      return { ...state, lookups: withLookups(state.lookups, action.ids, "error") };
    case "lookupDone": {
      const merged = mergeLoaded(state, action.lookup);
      const found = action.ids.filter((id) => merged.conversations[id] !== undefined);
      const missing = action.ids.filter((id) => merged.conversations[id] === undefined);
      return { ...state, ...merged, lookups: withLookups(withLookups(state.lookups, found, undefined), missing, "missing") };
    }
    case "pendingAdd":
      return {
        ...state,
        sessions: dropSessionQuotaRejection(state.sessions, action.pending.conversationId),
        pending: [...state.pending, action.pending],
      };
    case "retryStart": {
      let retryConvId: ConversationId | null = null;
      for (const view of Object.values(state.conversations)) {
        const m = view.messages.find((x) => x.id === action.messageId);
        if (m) {
          if (m.sender === "user") retryConvId = m.conversationId;
          break;
        }
      }
      const sessions = retryConvId === null ? state.sessions : dropSessionQuotaRejection(state.sessions, retryConvId);
      return { ...state, sessions, retry: { ...state.retry, [action.messageId]: "retrying" } };
    }
    case "retryFailed":
      return { ...state, retry: { ...state.retry, [action.messageId]: "error" } };
    case "pendingPhase":
      return {
        ...state,
        pending: state.pending.map((p) => {
          if (p.clientId !== action.clientId) return p;
          const { failure: _old, reason: _oldReason, ...rest } = p;
          return { ...rest, phase: action.phase, ...(action.failure ? { failure: action.failure } : {}), ...(action.reason ? { reason: action.reason } : {}) };
        }),
      };
    case "pendingRewind": {
      const target = state.pending.find((p) => p.clientId === action.clientId);
      if (!target) return state;
      const key = userMessageDedupeKey(target.conversationId, target.clientId);
      const keys = [...(state.rewoundKeys ?? []).filter((k) => k !== key), key].slice(-MAX_REWOUND_PENDING_KEYS);
      const pending =
        target.attachments.length === 0
          ? state.pending.filter((p) => p.clientId !== action.clientId)
          : state.pending.map((p) => {
              if (p.clientId !== action.clientId) return p;
              const { workerPick: _pick, ...rest } = p;
              return { ...rest, text: "" };
            });
      return { ...state, pending, rewoundKeys: keys, sessions: clearConversationStreaming(state.sessions, target.conversationId) };
    }
    case "messageRewind": {
      const view = state.conversations[action.conversationId];
      if (!view) return state;
      const idx = view.messages.findIndex((m) => m.id === action.messageId);
      if (idx === -1 || isRewoundMessage(view.messages[idx]!)) return state;
      const messages = view.messages.with(idx, withRewoundMeta(view.messages[idx]!));
      return {
        ...state,
        sessions: clearConversationStreaming(state.sessions, action.conversationId),
        conversations: { ...state.conversations, [action.conversationId]: { ...view, messages } },
      };
    }
  }
}

export function oldestMessageId(view: ConversationView): MessageId | null {
  return view.messages[0]?.id ?? null;
}
