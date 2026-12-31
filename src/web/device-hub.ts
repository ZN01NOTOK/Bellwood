import { reconcileIdleWindows, updateIdleWindows } from "./idle-window.ts";
import { createLiveStreamStore } from "./stream-store.ts";
import { isPlaybackReplay, PlaybackRecovery } from "./playback-recovery.ts";
import { modelsQueryKey, refreshDeviceModels } from "./models.tsx";
import { invalidateProjectTerminal, projectTerminalKey } from "./terminal-model.ts";
import { invalidateProjectFiles } from "./useProjectFiles.ts";
import type { QueryClient } from "@tanstack/react-query";
import { createStore, type StoreApi } from "zustand";
import {
  ATTACHMENTS_MISSING_MESSAGE,
  CONVERSATION_LOOKUP_MAX_IDS,
  MAX_CONVERSATION_LOOKUP_STATES,
  MAX_MESSAGE_BYTES,
  MAX_REWOUND_PENDING_KEYS,
  findRewindableMessage,
  healthEntryKey,
  isWorkerEndLine,
  normalizeHealthVendor,
  workerEventOf,
  type Change,
  type ConversationId,
  type HealthEntry,
  type AgentVendor,
  type MessageId,
  type MessagesPage,
  type PostMessageRequest,
  type PmId,
  type StateSnapshot,
  type StopConversationResponse,
  type WsServerMessage,
  type WorkerId,
  type WorkerPick,
  WS_BURST_FRAME_LIMIT,
  WS_FRAME_BUDGET_MS,
  userMessageDedupeKey,
  workerPickOf,
} from "../shared/index.ts";
import type { ChangeCursor } from "../shared/change-stream.ts";
import { byteLength } from "./format.ts";
import { ApiError, onMessagesRead, registerDeviceLink, type HubClient } from "./client.ts";
import { openChangeStream, planSnapshotRecovery, reconnectDelay, type ChangeStream, type ChangeStreamConnection, type RecoveryFrame } from "./connection.ts";
import { LOCAL_DEVICE, OFFLINE_AFTER_MS, takesWrites, type DeviceKey, type LinkHistory } from "./devices.ts";
import { ErrorNotice, errorText, newClientId } from "./format.ts";
import { advanceQueryGeneration, completedWorkKey, invalidateAccount, queryClient } from "./query-client.ts";
import { rereadActiveWork, resumeEmptyReads } from "./read-cache.ts";
import { holdRead, onReadScopeRemoved, revokeReadScope, revokeReadScopes, scopeCovers, type ReadScope } from "./read-scope.ts";
import { withReadTimes } from "./read-times.ts";
import { conversationPmOf, conversationScopeOf, projectScopeOf, scopesCleanedUp, scopesEndedBy } from "./state-removal.ts";
import { LossHints, canReplay, holdFrame, requireCursor, waitForRecoveryRetry, type RecoveryStart, type StreamRecovery } from "./stream-recovery.ts";
import { uploadThenSend } from "./upload.ts";
import { rereadWork } from "./work-refresh.ts";
import { initialState, oldestMessageId, referencesUnknownConversation, reducer, workChangePm, type HubState, type PendingMessage } from "./state.ts";
import { WaitingBudget, WaitingReader } from "./waiting-reader.ts";

type UnsentMessage = Omit<PendingMessage, "phase">;

function messageBody({ clientId, text, attachments, workerPick }: UnsentMessage): PostMessageRequest {
  return { clientId, text, ...(attachments.length > 0 && { attachmentIds: attachments.map(({ id }) => id) }), ...(workerPick !== undefined && { workerPick }) };
}

type Action = Parameters<typeof reducer>[1];

function isDocumentHidden(): boolean {
  return typeof document === "object" && document.visibilityState === "hidden";
}

export class DeviceHub {
  readonly store: StoreApi<HubState> = createStore<HubState>(() => initialState);
  readonly streams = createLiveStreamStore();
  private readonly playback = new PlaybackRecovery(this.store, this.streams);
  readonly link: LinkHistory = { lastOnlineAt: null, disconnectedAt: null };
  private cursor: ChangeCursor | null = null;
  private connection: ChangeStreamConnection | null = null;
  private recovery: StreamRecovery | null = null;
  private loading: AbortController | null = null;
  private readonly olderInFlight = new Set<ConversationId>();
  private lookupGeneration = 0;
  private readonly lastProjectChange = new Map<PmId, number>();
  private lastPurge = 0;
  private readonly requestedWorkers = new Set<WorkerId>();
  private readonly inFlightWorkerLookups = new Map<WorkerId, Promise<void>>();
  private readonly inFlightPosts = new Map<string, { conversationId: ConversationId; after: "none" | "stop" | "rewind" }>();
  private readonly rewindBarriers = new Map<ConversationId, number>();
  private readonly stopRequests = new Map<ConversationId, Promise<StopConversationResponse | void>>();
  private readonly dismissingHealth = new Map<string, Promise<void>>();
  private alive = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private offlineTimer: ReturnType<typeof setTimeout> | undefined;
  private notifyRaf: number | undefined;
  private frameResetRaf: number | undefined;
  private frameChangeCount = 0;
  private frameRenderMs = 0;
  private stream: ChangeStream | null = null;
  private loadAttempt = 0;
  private offReadScope: (() => void) | null = null;
  private readonly hints = new LossHints();
  /** Whether this computer's proxy reports reaching a remote device. Read from the local snapshot, never from the remote one. */
  proxyConfirms: () => boolean = () => false;
  private offLink: (() => void) | null = null;
  private offMessages: (() => void) | null = null;
  private offVisibility: (() => void) | null = null;

  readonly key: DeviceKey;
  readonly client: HubClient;
  /** Reads what the snapshot and the events leave open about waiting cards. */
  readonly waiting: WaitingReader;
  private readonly onChange: () => void;
  private readonly onResync: (() => void) | undefined;
  private readonly onBoot: ((bootId: string) => void) | undefined;
  private readonly onAccountUpdated: (() => void) | undefined;
  private readonly qc: QueryClient;

  constructor(
    key: DeviceKey,
    client: HubClient,
    onChange: () => void,
    qc: QueryClient = queryClient,
    onResync?: () => void,
    onBoot?: (bootId: string) => void,
    onAccountUpdated?: () => void,
    waitingBudget = new WaitingBudget(),
  ) {
    this.key = key;
    this.client = client;
    const current = () => this.state;
    this.waiting = new WaitingReader({ key, client, get state() { return current(); }, apply: (action) => this.dispatch(action) }, waitingBudget);
    this.onChange = onChange;
    this.onResync = onResync;
    this.onBoot = key === LOCAL_DEVICE ? onBoot : undefined;
    this.onAccountUpdated = key === LOCAL_DEVICE ? onAccountUpdated : undefined;
    this.qc = qc;
  }

  get state(): HubState {
    return this.store.getState();
  }

  set state(next: HubState) {
    this.store.setState(next, true);
  }

  subscribe = (listener: (state: HubState, prevState: HubState) => void): (() => void) => this.store.subscribe(listener);

  private get remote(): boolean {
    return this.key !== LOCAL_DEVICE;
  }

  private dispatch(action: Action): void {
    if (action.type === "loaded") {
      this.lookupGeneration++;
      this.lastProjectChange.clear();
      this.requestedWorkers.clear();
      this.inFlightWorkerLookups.clear();
    }
    const before = this.state;
    const next = withReadTimes(before, reducer(before, action), action, Date.now());
    if (next !== before) this.playback.recordState(next, action, before.seq);
    this.state = next;
    if (this.state.phase !== "ready" && before.phase === "ready") this.stopStream();
    for (const id of this.rewindBarriers.keys()) {
      if (!this.state.conversations[id] || this.state.conversations[id]?.conversation.purgedAt !== undefined) this.rewindBarriers.delete(id);
    }
    this.trackLink();
    if (action.type === "change") this.scheduleChangeNotify();
    else {
      this.flushPendingNotify();
      this.onChange();
    }
    const { state } = this;
    if ((["waiting", "pendingCardsRev", "pms", "snapshotRev", "phase", "connection", "recovering"] as const).some((part) => state[part] !== before[part])) this.waiting.poke();
  }

  private scheduleFrameReset(): void {
    if (this.frameResetRaf !== undefined || typeof requestAnimationFrame !== "function") return;
    this.frameResetRaf = requestAnimationFrame(() => {
      this.frameResetRaf = undefined;
      this.frameChangeCount = 0;
      this.frameRenderMs = 0;
    });
  }

  private clearFrameResetRaf(): void {
    this.frameChangeCount = 0;
    this.frameRenderMs = 0;
    if (this.frameResetRaf !== undefined) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.frameResetRaf);
      this.frameResetRaf = undefined;
    }
  }

  private flushPendingNotify(): boolean {
    this.clearFrameResetRaf();
    if (this.notifyRaf === undefined) return false;
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.notifyRaf);
    this.notifyRaf = undefined;
    return true;
  }

  private handleVisibilityChange = (): void => {
    const hadPending = this.flushPendingNotify();
    // A suspended page's timers did not run, so the time since the drop has to be read again.
    const lost = this.link.disconnectedAt !== null && !isDocumentHidden();
    if ((hadPending || lost) && (this.alive || this.cursor !== null)) this.onChange();
    if (!isDocumentHidden()) this.waiting.poke();
  };

  private scheduleChangeNotify(): void {
    // Browsers and WKWebView suspend rAF while hidden, which would stall background notifications.
    if (isDocumentHidden() || typeof requestAnimationFrame !== "function") {
      this.flushPendingNotify();
      if (this.alive || this.cursor !== null) this.onChange();
      return;
    }
    this.frameChangeCount++;
    this.scheduleFrameReset();
    const coalesce = this.frameChangeCount > WS_BURST_FRAME_LIMIT || this.frameRenderMs >= WS_FRAME_BUDGET_MS;
    if (coalesce) {
      if (this.notifyRaf !== undefined) return;
      this.notifyRaf = requestAnimationFrame(() => {
        this.notifyRaf = undefined;
        this.clearFrameResetRaf();
        if (this.alive || this.cursor !== null) this.onChange();
      });
      return;
    }
    if (this.notifyRaf !== undefined) return;
    const t0 = typeof performance === "object" ? performance.now() : 0;
    if (this.alive || this.cursor !== null) this.onChange();
    if (typeof performance === "object") this.frameRenderMs += performance.now() - t0;
  }

  private trackLink(): void {
    const online = this.state.phase === "ready" && this.state.connection === "open";
    if (online) {
      this.link.disconnectedAt = null;
      if (this.offlineTimer !== undefined) {
        clearTimeout(this.offlineTimer);
        this.offlineTimer = undefined;
      }
      return;
    }
    if (this.state.phase === "ready" && this.state.connection === "reconnecting" && this.link.disconnectedAt === null) {
      this.link.disconnectedAt = Date.now();
      if (this.offlineTimer !== undefined) clearTimeout(this.offlineTimer);
      this.offlineTimer = setTimeout(() => {
        this.offlineTimer = undefined;
        if (this.alive) this.onChange();
      }, OFFLINE_AFTER_MS);
    }
  }

  start(): void {
    this.alive = true;
    this.offVisibility?.();
    if (typeof document === "object" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", this.handleVisibilityChange);
      this.offVisibility = () => document.removeEventListener("visibilitychange", this.handleVisibilityChange);
    }
    this.offReadScope?.();
    this.offReadScope = onReadScopeRemoved((scope) => {
      if (!scopeCovers(scope, { device: this.key })) return;
      this.release();
      this.cursor = null;
      this.link.lastOnlineAt = null;
      this.link.disconnectedAt = null;
      this.dispatch({ type: "loadFailed", unauthorized: true });
    });
    this.offLink?.();
    this.offLink = registerDeviceLink(this.client.device, {
      writable: () => takesWrites(this.state), suspect: this.suspect,
      refreshTrigger: seen => {
        const current = this.state.triggers.find(t => t.id === seen.id);
        if (current && current.toggleVersion === seen.toggleVersion) void this.reload();
      },
    });
    this.offMessages?.();
    this.offMessages = onMessagesRead(this.client.device, (messages) => this.dispatch({ type: "messagesRead", messages }));
    this.waiting.start();
    void this.load();
  }

  /** Something suggests this computer is reachable again, so retry without waiting for the current delay. */
  wake(): void {
    if (this.state.phase === "error") void this.load();
    else this.stream?.retryNow();
  }

  /** A failed request does not make this computer offline, but writes wait until it has answered a later one. */
  private suspect = (): void => {
    this.hints.add();
    this.settle();
  };

  private settle(): void {
    const recovering = this.recovery !== null || this.hints.open;
    if (recovering !== this.state.recovering) this.dispatch({ type: "recovering", recovering });
    if (this.hints.open) this.hints.schedule(this.verify);
  }

  private verify = (): void => {
    if (this.hints.open && this.connection && this.cursor && !this.recovery) void this.resync(this.connection, { buffered: [], replayFrom: this.cursor.seq });
  };

  dispose(): void {
    this.alive = false;
    this.waiting.stop();
    this.offLink?.();
    this.offLink = null;
    this.offMessages?.();
    this.offMessages = null;
    this.offReadScope?.();
    this.offReadScope = null;
    this.offVisibility?.();
    this.offVisibility = null;
    this.release();
  }

  private release(): void {
    this.playback.dispose();
    this.lookupGeneration++;
    this.lastProjectChange.clear();
    this.streams.clearAll();
    this.loading?.abort();
    this.loading = null;
    this.inFlightPosts.clear();
    this.stopRequests.clear();
    this.dismissingHealth.clear();
    this.rewindBarriers.clear();
    this.olderInFlight.clear();
    clearTimeout(this.timer);
    clearTimeout(this.offlineTimer);
    this.offlineTimer = undefined;
    this.hints.dispose();
    this.flushPendingNotify();
    this.stopStream();
  }

  private applyChange(change: Change, isLive = this.playback.enabled): void {
    if (!this.cursor || change.seq <= this.cursor.seq) return;
    this.cursor = { bootId: this.cursor.bootId, seq: change.seq };
    if (change.type === "project.updated" && change.data.taskGroupsChanged) {
      this.lastProjectChange.set(change.data.project.pmId, change.seq);
      const updates = change.data.taskGroupsChanged.idleChanges;
      if (updates?.length) updateIdleWindows(this.qc, this.key, change.data.project.pmId, updates, this.state);
    }
    if (change.type === "pm.removed") this.lastProjectChange.set(change.data.pmId, change.seq);
    const ended: ReadScope[] = [];
    if (change.type === "pm.removed") ended.push(projectScopeOf(this.state, this.key, change.data.pmId));
    if (change.type === "conversation.purged") {
      this.lastPurge = change.seq;
      ended.push(conversationScopeOf(this.state, this.key, change.data.conversationId));
    }
    const pmId = this.completedWorkPmOf(change);
    if (change.type === "message.created") {
      const message = change.data.message;
      if (message.sender === "agent" && message.kind === "text") {
        this.streams.announce(message, isLive && !isPlaybackReplay(change));
        this.streams.clearConversation(message.conversationId, message.sessionId);
      }
    }
    if (change.type === "session.status") this.streams.applyLegacySessionStatus(change.data.session, isPlaybackReplay(change));
    if (change.type === "worker.ended") this.streams.clearConversation(change.data.conversationId);
    const workPm = workChangePm(this.state, change);
    revokeReadScopes(ended, () => this.dispatch({ type: "change", change }));
    if (workPm) rereadWork(this.qc, this.key, workPm);
    if (change.type === "folders.updated") {
      const projectId = change.data.projectId;
      const project = this.state.projects.find(p => p.id === projectId);
      if (project && this.qc.getQueryCache().find({ queryKey: ["project-files", this.key, project.pmId], exact: false })) {
        void invalidateProjectFiles(this.qc, this.key, project.pmId);
      }
      if (project && this.qc.getQueryCache().find({ queryKey: projectTerminalKey(this.client.device, project.pmId), exact: true })) {
        void invalidateProjectTerminal(this.qc, this.client.device, project.pmId);
      }
    }
    if (change.type === "pm.updated" && change.data.pm.archivedAt != null) rereadActiveWork(this.qc, this.key, change.data.pm.id);
    if (change.type === "pm.updated" && change.data.pm.archivedAt != null &&
        this.qc.getQueryCache().find({ queryKey: projectTerminalKey(this.client.device, change.data.pm.id), exact: true })) {
      void invalidateProjectTerminal(this.qc, this.client.device, change.data.pm.id);
    }
    if (change.type === "router.capabilities.updated") {
      this.invalidateCachedRouterCapabilities();
    }
    if (pmId !== null) {
      const queryKey = completedWorkKey(this.key, pmId);
      // Invalidation alone leaves a fetch with no cached data running.
      void this.qc.cancelQueries({ queryKey, exact: true });
      void this.qc.invalidateQueries({ queryKey, exact: true });
    }
  }

  private completedWorkPmOf(change: Change): PmId | null {
    if (change.type === "project.updated" && change.data.taskGroupsChanged) return change.data.project.pmId;
    if (change.type === "task_graph.updated" && change.data.graph.status !== "active") return change.data.graph.pmId;
    if (change.type === "conversation.purged") return workChangePm(this.state, change) || null;
    if (change.type === "worker.ended") {
      const view = this.state.conversations[change.data.conversationId];
      return view?.workerEnded === true || view?.workerLine?.endedAt != null ? null : change.data.pmId;
    }
    if (change.type === "session.status") {
      const session = change.data.session;
      if (session.status !== "ended" || session.conversationId === null) return null;
      const view = this.state.conversations[session.conversationId];
      return view?.workerKind === "side_chat" && view.workerLine?.endedAt == null && view.workerEnded !== true ? view.conversation.pmId : null;
    }
    if (change.type !== "message.created") return null;
    const { message } = change.data;
    const line = workerEventOf(message);
    if (line === null || !isWorkerEndLine(line)) return null;
    return this.state.conversations[message.conversationId]?.conversation.pmId ?? null;
  }

  private installSnapshot(snapshot: StateSnapshot, cursor: ChangeCursor): void {
    const replacing = this.cursor !== null;
    this.streams.clearAll();
    this.playback.hydrate(snapshot.sessions, !replacing && !this.remote);
    this.cursor = cursor;
    reconcileIdleWindows(this.qc, this.key, snapshot, this.state);
    revokeReadScopes(scopesEndedBy(snapshot, this.state, this.key), () => this.dispatch({ type: "loaded", snapshot }));
    if (!replacing) resumeEmptyReads(this.qc, this.key);
    else {
      const queryKey = ["completed-work", this.key];
      void this.qc.cancelQueries({ queryKey });
      void this.qc.invalidateQueries({ queryKey });
      rereadWork(this.qc, this.key);
      this.invalidateCachedRouterCapabilities();
    }
    this.onBoot?.(cursor.bootId);
  }

  private async load(): Promise<void> {
    if (!this.alive) return;
    this.playback.start();
    clearTimeout(this.timer);
    this.loading?.abort();
    const request = new AbortController();
    const held = holdRead({ device: this.key });
    this.loading = request;
    this.stopStream();
    if (!this.remote || this.state.phase === "loading") this.dispatch({ type: "loading" });
    try {
      const answered = this.hints.ask();
      const snapshot = await this.client.fetchState(request.signal);
      if (request.signal.aborted) return;
      answered();
      const cursor = requireCursor(snapshot);
      this.loadAttempt = 0;
      this.link.lastOnlineAt = Date.now();
      this.installSnapshot(snapshot, cursor);
      this.openStream();
    } catch (err) {
      if (request.signal.aborted) return;
      if (err instanceof ApiError && err.status === 401) return this.refused(held, err);
      if (!this.remote || this.state.phase === "loading") this.dispatch({ type: "loadFailed", unauthorized: false, error: errorText(err) });
      if (this.remote) this.timer = setTimeout(() => void this.load(), reconnectDelay(this.loadAttempt++));
    } finally {
      if (this.loading === request) this.loading = null;
    }
  }

  private refused(held: () => boolean, refusal: Error): void {
    if (held()) revokeReadScope(this.remote ? { kind: "device", device: this.key, refusal } : { kind: "session" });
  }

  reload = (): Promise<void> => {
    if (!this.recovery) this.playback.replace();
    return this.connection ? this.resync(this.connection) : this.load();
  };

  private resync(connection: ChangeStreamConnection, start: RecoveryStart = { buffered: [], replayFrom: null }): Promise<void> {
    if (this.recovery?.connection === connection) return this.recovery.done;
    const recovery: StreamRecovery = {
      ...start,
      received: start.buffered?.findLast((frame) => frame.type !== "session.stream")?.seq ?? this.state.seq,
      connection,
      done: Promise.resolve().then(() => this.recoverSnapshot(recovery)),
    };
    this.recovery = recovery;
    this.settle();
    this.onResync?.();
    return recovery.done;
  }

  private async recoverSnapshot(recovery: StreamRecovery): Promise<void> {
    const { connection } = recovery;
    const held = holdRead({ device: this.key });
    while (!connection.signal.aborted) {
      try {
        let { snapshot } = recovery;
        if (snapshot === undefined) {
          const answered = this.hints.ask();
          snapshot = await this.client.fetchState(connection.signal);
          if (connection.signal.aborted) return;
          answered();
        }
        recovery.snapshot = undefined;
        return this.finishRecovery(recovery, snapshot);
      } catch (err) {
        if (connection.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) return this.refused(held, err);
        this.dispatch({ type: "connection", status: "reconnecting" });
        await waitForRecoveryRetry(connection.signal);
      }
    }
  }

  private finishRecovery({ connection, buffered, replayFrom }: StreamRecovery, snapshot: StateSnapshot): void {
    const cursor = requireCursor(snapshot);
    let plan = planSnapshotRecovery(connection, cursor, buffered, replayFrom);
    if (plan.kind === "ignore") return;
    this.link.lastOnlineAt = Date.now();
    this.recovery = null;
    if (plan.kind === "resume") {
      if (this.replay(buffered ?? []) !== null) {
        this.playback.committed(this.state);
        return this.markOpen();
      }
      plan = planSnapshotRecovery(connection, cursor, buffered);
    }
    const sameBoot = cursor.bootId === connection.requestedCursor.bootId;
    const changes = plan.kind === "apply" && !this.streams.hasActiveDeltaStream() ? plan.changes : null;
    if (!changes) this.stopStream(sameBoot);
    // A full buffer can already have committed changes beyond this snapshot.
    if (!sameBoot || cursor.seq >= this.state.seq) this.installSnapshot(snapshot, cursor);
    else if (!changes) this.streams.clearAll();
    if (!changes) return this.openStream();
    for (const change of changes) this.applyChange(change);
    this.playback.committed(this.state);
    this.markOpen();
  }

  /** Applies frames in the order they arrived and returns the sequence reached, or null at a change that only a full snapshot can place. */
  private replay = (frames: readonly RecoveryFrame[]): number | null => {
    if (!canReplay(this.state, frames)) return null;
    for (const frame of frames) {
      if (frame.type === "session.stream") this.streams.applyStreamEvent(frame, isPlaybackReplay(frame));
      else this.applyChange(frame);
    }
    return this.cursor!.seq;
  };

  private receive(message: WsServerMessage, connection: ChangeStreamConnection): void {
    this.link.lastOnlineAt = Date.now();
    const recovery = this.recovery?.connection === connection ? this.recovery : null;
    if ("seq" in message) {
      if (message.seq <= (recovery?.received ?? this.state.seq)) return;
      if (recovery) recovery.received = message.seq;
      this.playback.recordChange(message, recovery !== null);
    } else this.playback.record(message);
    if (message.type === "account.updated") {
      if (!this.remote) {
        void invalidateAccount(this.qc);
        this.onAccountUpdated?.();
      }
    } else if (message.type === "terminal.changed") {
      if (this.qc.getQueryCache().find({ queryKey: projectTerminalKey(this.client.device, message.pmId), exact: true })) {
        void invalidateProjectTerminal(this.qc, this.client.device, message.pmId);
      }
    } else if (message.type === "models.updated") {
      if (this.qc.getQueryCache().find({ queryKey: modelsQueryKey(this.client.device ?? ""), exact: true })) {
        refreshDeviceModels(this.qc, this.client);
      }
    } else if (message.type === "session.stream") {
      if (recovery !== null && recovery.replayFrom !== null) return holdFrame(recovery, message, this.replay);
      // Stream frames have no ledger cursor. A fresh subscription replays the current prefix.
      if (recovery !== null) recovery.buffered = null;
      this.playback.applyStreamEvent(message);
    } else if (message.type === "resync") {
      this.playback.resync();
      if (recovery !== null) recovery.replayFrom = null;
      if (!this.remote) void invalidateAccount(this.qc);
      this.invalidateCachedTerminals();
      if (this.qc.getQueryCache().find({ queryKey: modelsQueryKey(this.client.device ?? ""), exact: true })) {
        refreshDeviceModels(this.qc, this.client);
      }
      void this.resync(connection);
    } else if (recovery !== null) {
      holdFrame(recovery, message, this.replay);
    } else if (referencesUnknownConversation(this.state, message)) {
      this.playback.resync();
      void this.resync(connection, { buffered: [message], replayFrom: null });
    } else {
      this.applyChange(message, true);
    }
  }

  private openStream(): void {
    if (this.stream || !this.alive || !this.cursor || this.state.phase !== "ready") return;
    this.stream = openChangeStream({
      url: this.client.changeStreamUrl,
      reportPresence: !this.remote,
      getCursor: () => this.cursor!,
      onStatus: (status, connection) => {
        if (connection !== null) return this.confirmed(connection);
        if (status === "reconnecting") {
          this.playback.disconnected();
          this.streams.clearAll();
        }
        this.connection = null;
        this.recovery = null;
        this.dispatch({ type: "connection", status });
      },
      ...(this.remote && { onUnconfirmed: (connection) => {
        if (!this.proxyConfirms()) void this.probe(connection);
      } }),
      onMessage: (message, connection) => this.receive(message, connection),
      onReplayReady: (id) => this.playback.ready(id),
    });
  }

  /** A proxy that never reports reaching the device leaves a quiet stream unproven, so ask the device itself. */
  private async probe(connection: ChangeStreamConnection): Promise<void> {
    const held = holdRead({ device: this.key });
    while (!connection.signal.aborted && this.connection !== connection) {
      try {
        const answered = this.hints.ask();
        const snapshot = await this.client.fetchState(connection.signal);
        if (!connection.confirm()) return;
        answered();
        return this.confirmed(connection, snapshot);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && !connection.signal.aborted) return this.refused(held, err);
        await waitForRecoveryRetry(connection.signal);
      }
    }
  }

  private confirmed(connection: ChangeStreamConnection, snapshot?: StateSnapshot): void {
    this.connection = connection;
    this.playback.connected(connection.probeReplay, this.remote);
    this.recovery = null;
    this.link.lastOnlineAt = Date.now();
    // Reaching a remote device says nothing about the state on screen, which may predate a restart. Only its own snapshot settles that.
    if (this.remote) void this.resync(connection, { buffered: [], replayFrom: this.cursor!.seq, snapshot });
    else this.markOpen();
  }

  private markOpen(): void {
    this.settle();
    if (this.state.connection === "open") return;
    const returned = this.link.disconnectedAt !== null;
    this.dispatch({ type: "connection", status: "open" });
    if (!returned) return;
    if (!this.remote) {
      void invalidateAccount(this.qc);
      this.onAccountUpdated?.();
    }
    this.invalidateCachedTerminals();
    this.invalidateCachedRouterCapabilities();
  }

  private invalidateCachedRouterCapabilities(): void {
    const queryKey = ["capabilities", this.key, "router"] as const;
    if (!this.qc.getQueryCache().find({ queryKey, exact: true })) return;
    advanceQueryGeneration(this.qc, `capabilities:${this.key}:router`);
    void this.qc.invalidateQueries({ queryKey, exact: true });
  }

  private invalidateCachedTerminals(): void {
    for (const q of this.qc.getQueryCache().findAll({ queryKey: ["project-terminal", this.client.device] })) {
      const pmId = q.queryKey[2];
      if (typeof pmId === "number") void invalidateProjectTerminal(this.qc, this.client.device, pmId);
    }
  }

  private stopStream(preserveArrivals = false): void {
    const { stream } = this;
    if (stream) this.playback.disconnected(preserveArrivals);
    this.stream = null;
    this.connection = null;
    this.recovery = null;
    stream?.close();
  }

  /** False once this hub, its computer or the conversation's project stops being ours, even if the same ids come back. */
  private hold({ conversationId, pmId }: Pick<PendingMessage, "conversationId" | "pmId">): () => boolean {
    const held = holdRead({ device: this.key, conversationId, pmId: pmId ?? null });
    return () => this.alive && held();
  }

  /** Notes the owner at once: when an upload ends or a retry starts, nothing may list the conversation any more. */
  private unsent(conversationId: ConversationId, text: string, workerPick: WorkerPick | null): UnsentMessage {
    return { clientId: newClientId(), conversationId, pmId: conversationPmOf(this.state, conversationId), text, attachments: [], ...(workerPick !== null && { workerPick }), createdAt: Date.now() };
  }

  /** Takes a message back once a stop under way is done, unless the conversation is no longer ours by then. */
  private rewindAfter(stopped: Promise<unknown>, conversationId: ConversationId, held: () => boolean): void {
    void stopped.then(() => (held() ? this.client.postRewind(conversationId) : undefined)).catch(() => {});
  }

  private async submit(message: UnsentMessage): Promise<void> {
    const { clientId, conversationId } = message;
    const flight = { conversationId, after: "none" as "none" | "stop" | "rewind" };
    this.inFlightPosts.set(clientId, flight);
    const held = this.hold(message);
    try {
      await this.client.postMessage(conversationId, messageBody(message));
      if (held()) {
        if (flight.after === "rewind") this.rewindAfter(this.stop(conversationId), conversationId, held);
        else if (flight.after === "stop") void this.client.postStop(conversationId).catch(() => {});
      }
    } catch (err) {
      // A 400 means the server rejected this clientId; retrying can never succeed.
      const rejected = err instanceof ApiError && err.status === 400;
      const reason = errorText(err);
      const missing = rejected && reason.text === ATTACHMENTS_MISSING_MESSAGE;
      if (held() && flight.after !== "rewind") {
        this.dispatch({
          type: "pendingPhase",
          clientId,
          phase: "failed",
          ...(missing ? { failure: "attachments_missing" as const } : rejected ? { failure: "rejected" as const, reason } : {}),
        });
      }
    } finally {
      this.inFlightPosts.delete(clientId);
    }
  }

  private post(message: UnsentMessage): void {
    this.dispatch({ type: "pendingAdd", pending: { ...message, phase: "sending" } });
    void this.submit(message);
  }

  send = (conversationId: ConversationId, text: string, workerPick: WorkerPick | null = null): void => this.post(this.unsent(conversationId, text, workerPick));

  sendChecked = async (conversationId: ConversationId, text: string, workerPick: WorkerPick | null = null): Promise<void> => {
    const message = this.unsent(conversationId, text, workerPick);
    const held = this.hold(message);
    try {
      await this.client.postMessage(conversationId, messageBody(message));
    } catch (err) {
      if (err instanceof ApiError && err.status === 400) throw new ErrorNotice(errorText(err));
      if (held()) this.dispatch({ type: "pendingAdd", pending: { ...message, phase: "failed" } });
      return;
    }
    const key = userMessageDedupeKey(conversationId, message.clientId);
    const arrived = this.state.conversations[conversationId]?.messages.some((m) => m.sender === "user" && m.dedupeKey === key);
    if (held() && !arrived) this.dispatch({ type: "pendingAdd", pending: { ...message, phase: "sending" } });
  };

  sendWithFiles = async (conversationId: ConversationId, text: string, files: File[], workerPick: WorkerPick | null = null): Promise<void> => {
    const message = this.unsent(conversationId, text, workerPick);
    await uploadThenSend(files, { client: this.client, held: this.hold(message) }, (attachments) => this.post({ ...message, attachments, createdAt: Date.now() }));
  };

  retrySend = (clientId: string): void => {
    const pending = this.state.pending.find((p) => p.clientId === clientId);
    if (!pending) return;
    this.dispatch({ type: "pendingPhase", clientId, phase: "sending" });
    void this.submit(pending);
  };

  retryMessage = async (messageId: MessageId, vendor?: AgentVendor): Promise<void> => {
    const at = Object.values(this.state.conversations).find(({ messages }) => messages.some((message) => message.id === messageId))?.conversation;
    const held = at ? this.hold({ conversationId: at.id, pmId: at.pmId }) : holdRead({ device: this.key });
    this.dispatch({ type: "retryStart", messageId });
    try {
      await this.client.postRetryMessage(messageId, vendor === undefined ? undefined : { vendor });
    } catch {
      if (this.alive && held()) this.dispatch({ type: "retryFailed", messageId });
    }
  };

  stop = (conversationId: ConversationId): Promise<StopConversationResponse | void> => {
    for (const flight of this.inFlightPosts.values()) {
      if (flight.conversationId === conversationId && flight.after === "none") flight.after = "stop";
    }
    const request = this.client.postStop(conversationId);
    this.stopRequests.set(conversationId, request);
    void request.finally(() => {
      if (this.stopRequests.get(conversationId) === request) this.stopRequests.delete(conversationId);
    }).catch(() => {});
    return request;
  };

  rewind = (conversationId: ConversationId, stopping: boolean, draftText = ""): { text: string; workerPick: WorkerPick | null } | null => {
    const fits = (text: string): boolean => {
      const merged = draftText.trim() === "" || draftText === text ? text : `${text}\n${draftText}`;
      return byteLength(merged) <= MAX_MESSAGE_BYTES;
    };
    const held = this.hold({ conversationId, pmId: conversationPmOf(this.state, conversationId) });
    const persist = () => this.rewindAfter(this.stopRequests.get(conversationId) ?? Promise.resolve(), conversationId, held);
    const pending = this.state.pending.findLast((p) => p.conversationId === conversationId);
    if (pending !== undefined) {
      if (!stopping || pending.phase !== "sending" || (pending.text === "" && pending.workerPick === undefined)) return null;
      if (!fits(pending.text)) return null;
      const flight = this.inFlightPosts.get(pending.clientId);
      if (flight) flight.after = "rewind";
      const lastId = this.state.conversations[conversationId]?.messages.at(-1)?.id ?? 0;
      this.rewindBarriers.delete(conversationId);
      this.rewindBarriers.set(conversationId, lastId);
      if (this.rewindBarriers.size > MAX_REWOUND_PENDING_KEYS) this.rewindBarriers.delete(this.rewindBarriers.keys().next().value!);
      this.streams.clearConversation(conversationId);
      this.dispatch({ type: "pendingRewind", clientId: pending.clientId });
      if (!flight) persist();
      return { text: pending.text, workerPick: pending.workerPick ?? null };
    }
    const view = this.state.conversations[conversationId];
    if (!view) return null;
    const target = findRewindableMessage(view.messages, { stopping });
    if (target === null || !fits(target.text)) return null;
    const barrier = this.rewindBarriers.get(conversationId);
    if (barrier !== undefined && target.id <= barrier) return null;
    this.rewindBarriers.delete(conversationId);
    this.streams.clearConversation(conversationId);
    this.dispatch({ type: "messageRewind", conversationId, messageId: target.id });
    persist();
    return { text: target.text, workerPick: workerPickOf(target) };
  };

  ensureConversation = (conversationId: ConversationId): void => {
    const status = this.state.lookups[conversationId];
    if (this.state.phase !== "ready" || this.state.conversations[conversationId] || status === "loading" || status === "missing") return;
    void this.lookup([conversationId], []);
  };

  ensureWorkers = (workerIds: readonly WorkerId[]): Promise<void> => {
    if (this.state.phase !== "ready") return Promise.resolve();
    const pending: Promise<void>[] = [];
    const fresh: WorkerId[] = [];
    const seen = new Set<WorkerId>();
    for (const id of workerIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const existing = this.inFlightWorkerLookups.get(id);
      if (existing !== undefined) {
        pending.push(existing);
        continue;
      }
      if (!this.requestedWorkers.has(id)) fresh.push(id);
    }
    if (fresh.length > 0) {
      if (this.requestedWorkers.size + fresh.length > MAX_CONVERSATION_LOOKUP_STATES) this.requestedWorkers.clear();
      for (const id of fresh) this.requestedWorkers.add(id);
      for (let i = 0; i < fresh.length; i += CONVERSATION_LOOKUP_MAX_IDS) {
        const batch = fresh.slice(i, i + CONVERSATION_LOOKUP_MAX_IDS);
        const req = this.lookup([], batch).finally(() => {
          for (const id of batch) {
            if (this.inFlightWorkerLookups.get(id) === req) this.inFlightWorkerLookups.delete(id);
          }
        });
        for (const id of batch) this.inFlightWorkerLookups.set(id, req);
        pending.push(req);
      }
    }
    return pending.length === 0 ? Promise.resolve() : Promise.all(pending).then(() => undefined);
  };

  private async lookup(ids: ConversationId[], workerIds: WorkerId[]): Promise<void> {
    const generation = this.lookupGeneration;
    const current = () => this.alive && this.state.phase === "ready" && this.lookupGeneration === generation;
    if (ids.length > 0) this.dispatch({ type: "lookupStart", ids });
    try {
      while (current()) {
        const since = this.state.seq;
        const lookup = await this.client.fetchConversationsLookup({ ids, workerIds });
        if (!current()) return;
        // A group change or a clean-up can affect a Worker that wasn't loaded when the event arrived.
        if (this.lastPurge > since || lookup.conversations.some(({ conversation }) =>
          conversation.pmId != null && (this.lastProjectChange.get(conversation.pmId) ?? 0) > since)) continue;
        // A lookup can be the first to say that a conversation no snapshot lists was cleaned up.
        revokeReadScopes(scopesCleanedUp(this.state, lookup.conversations, this.key), () => this.dispatch({ type: "lookupDone", ids, lookup }));
        return;
      }
    } catch {
      if (!current()) return;
      if (ids.length > 0) this.dispatch({ type: "lookupFailed", ids });
      for (const id of workerIds) this.requestedWorkers.delete(id);
    }
  }

  loadOlder = async (conversationId: ConversationId): Promise<void> => {
    const view = this.state.conversations[conversationId];
    if (!view?.hasMore || this.olderInFlight.has(conversationId)) return;
    const before = oldestMessageId(view) ?? Number.MAX_SAFE_INTEGER;
    const held = this.hold({ conversationId, pmId: view.conversation.pmId });
    this.olderInFlight.add(conversationId);
    this.dispatch({ type: "olderStart", conversationId });
    const outside = () => this.state.conversations[conversationId]?.outsideRev;
    try {
      let page: MessagesPage;
      let rev: number | undefined;
      // A message outside the loaded ones that changed on the way may be on this page as it was before.
      do {
        rev = outside();
        page = await this.client.fetchOlderMessages(conversationId, before);
      } while (held() && outside() !== rev);
      if (held()) this.dispatch({ type: "olderDone", conversationId, messages: page.messages, hasMore: page.hasMore, turns: page.turns });
    } catch {
      if (held()) this.dispatch({ type: "olderFailed", conversationId });
    } finally {
      this.olderInFlight.delete(conversationId);
    }
  };

  dismissHealth = (entry: Pick<HealthEntry, "module" | "vendor">): Promise<void> => {
    const vendor = normalizeHealthVendor(entry.module, entry.vendor);
    const key = healthEntryKey({ module: entry.module, vendor });
    const existing = this.dismissingHealth.get(key);
    if (existing !== undefined) return existing;
    const req = this.client
      .postDismissHealth({ module: entry.module, ...(vendor === null ? {} : { vendor }) })
      .finally(() => {
        if (this.dismissingHealth.get(key) === req) this.dismissingHealth.delete(key);
      });
    this.dismissingHealth.set(key, req);
    return req;
  };
}
