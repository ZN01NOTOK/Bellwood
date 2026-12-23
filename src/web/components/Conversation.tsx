import type { LiveStreamStore } from "../stream-store.ts";
import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { effectiveFallback, HUB_COMPOSER_COMMANDS, type ConversationId, type FallbackChoice, type MessageId, type PmId, type WorkerPick } from "../../shared/index.ts";
import { errorText, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { visibleMessages, type ConversationEntry } from "../selectors.ts";
import type { ConversationView, OlderState, PendingMessage } from "../state.ts";
import type { SessionState } from "../../shared/index.ts";
import { Button } from "../ui/button.tsx";
import { ChevronDown } from "../ui/icons.ts";
import type { DraftSlot, StagedFiles } from "../upload.ts";
import { conversationSource } from "../composer-suggest.ts";
import { ContentOwner, useClient } from "../device-scope.tsx";
import { readDevice } from "../read-scope.ts";
import { useAskHistory } from "../useAskHistory.ts";
import { useMobileDraftMove, type SideChatSend } from "../use-side-chat.ts";
import { SideChatHeaderButton, type OpenSideChat } from "./SideChatTriggers.tsx";

const NO_SIDE_CHATS: readonly OpenSideChat[] = [];
const NO_PENDING: PendingMessage[] = [];
import { DraftComposer, type ComposerLink } from "./Composer.tsx";
import { ConversationTerminal, ConversationTerminalSlot } from "./ConversationTerminal.tsx";
import { FileDropZone } from "./FileDropZone.tsx";
import { MessageList } from "./MessageList.tsx";
import type { MessageActions } from "./Messages.tsx";
import { PmModelSwitcher } from "./PmModelSwitcher.tsx";
import { inputSpent } from "../retry-rules.ts";
import type { ResumeContext } from "./RetryMenu.tsx";
import { RowError } from "./SettingsList.tsx";
import { ArchiveRemaining } from "./TimeAgo.tsx";
import { useStop, type StopRequestResult } from "../useStop.ts";
import { actionStartedAt, useAgentStatusNode } from "./AgentStatus.tsx";

function ArchivedBanner({ pmId, archivedAt }: { pmId: PmId; archivedAt: number }) {
  const client = useClient();
  const [unarchiving, setUnarchiving] = useState(false);
  const [error, setError] = useState<ErrorLike | null>(null);
  const unarchive = async () => {
    setUnarchiving(true);
    setError(null);
    try {
      await client.postUnarchivePm(pmId);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setUnarchiving(false);
    }
  };
  return (
    <div className="rounded-sm border border-border bg-panel px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span>Archived</span>
          <span className="text-minor text-muted-foreground"><ArchiveRemaining archivedAt={archivedAt} /></span>
        </div>
        <Button variant="outline" size="sm" disabled={unarchiving} onClick={() => void unarchive()}>
          {unarchiving ? "Restoring…" : "Restore"}
        </Button>
      </div>
      {error && (
        <div className="mt-2">
          <RowError error={error} />
        </div>
      )}
    </div>
  );
}

function ProjectProfileButton({ name, mobile, onOpen }: { name: string; mobile: boolean; onOpen: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const hintId = useId();
  const [inspecting, setInspecting] = useState(false);
  const [clipped, setClipped] = useState(false);
  const showHint = !mobile && inspecting && clipped;
  useLayoutEffect(() => {
    const label = heading.current;
    if (!inspecting || !label) return;
    const measure = () => setClipped(label.scrollWidth > label.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(label);
    return () => observer.disconnect();
  }, [inspecting, name]);
  return <>
    <button
      type="button"
      aria-label={`View ${name}'s profile`}
      aria-describedby={showHint ? hintId : undefined}
      className={cn(
        "-ml-1.5 flex min-w-0 max-w-full cursor-pointer items-center pr-2 pl-1.5 text-left transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-border-focus",
        mobile ? "touch-slot h-11 gap-2.5" : "chat-head-profile h-8 gap-2",
      )}
      onClick={onOpen}
      onFocus={(event) => setInspecting(!mobile && event.currentTarget.matches(":focus-visible"))}
      onBlur={() => setInspecting(false)}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !showHint) return;
        event.preventDefault();
        event.stopPropagation();
        setInspecting(false);
      }}
    >
      <h1 ref={heading} title={name} className="min-w-0 truncate text-title leading-snug font-semibold text-foreground">{name}</h1>
      <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>
    {showHint && <span id={hintId} role="tooltip" className="chat-head-name-hint">{name}</span>}
  </>;
}

export const Conversation = memo(function Conversation({
  entry,
  deviceLabel,
  view,
  snapshotRev,
  pending,
  session,
  streams,
  older,
  draft,
  staging,
  mobile = false,
  autoFocus = !mobile,
  leading,
  panelToggle,
  toolbar,
  top,
  notices,
  onSend,
  onRetry,
  onStop,
  onRewind,
  onLoadOlder,
  actions,
  link = null,
  openSideChats = NO_SIDE_CHATS,
  onOpenSideChat,
  onSideChatDraft,
  onMobileMove,
  sideChatActive,
  focus,
  onFocusDone,
  onOpenProfile,
  onManageProviders,
  defaultFallback,
  personaRev = 0,
}: {
  entry: ConversationEntry;
  deviceLabel?: string | null;
  view: ConversationView;
  snapshotRev?: number;
  pending: PendingMessage[];
  session: SessionState | null;
  streams?: LiveStreamStore;
  older: OlderState | undefined;
  draft: DraftSlot;
  staging: StagedFiles;
  leading?: React.ReactNode;
  mobile?: boolean;
  autoFocus?: boolean;
  panelToggle?: React.ReactNode;
  toolbar: React.ReactNode;
  top: React.ReactNode;
  notices: React.ReactNode;
  onSend: (conversationId: ConversationId, text: string, files: File[]) => void | Promise<void>;
  onRetry: (clientId: string) => void;
  onStop: (conversationId: ConversationId) => Promise<StopRequestResult>;
  onRewind?: (conversationId: ConversationId, stopping: boolean, draftText: string) => { text: string; workerPick: WorkerPick | null } | null;
  onLoadOlder: (conversationId: ConversationId) => void;
  actions: MessageActions;
  link?: ComposerLink | null;
  openSideChats?: readonly OpenSideChat[];
  onOpenSideChat?: (id: ConversationId) => void;
  onSideChatDraft: () => void;
  onMobileMove?: SideChatSend;
  sideChatActive?: boolean;
  focus: { id: MessageId; n: number } | null;
  onFocusDone: () => void;
  onOpenProfile: (pmId: PmId) => void;
  onManageProviders?: () => void;
  /** This computer's Fallback, which a PM set to Default follows. */
  defaultFallback?: FallbackChoice;
  personaRev?: number;
}) {
  const id = view.conversation.id;
  const streamSource = useMemo(() => streams && id !== undefined ? { id, store: streams } : undefined, [streams, id]);
  const hasQueuedUser = useMemo(
    () => pending.some((p) => p.phase === "sending") || view.messages.some((m) => m.sender === "user" && m.status === "queued"),
    [pending, view.messages],
  );
  const stop = useStop(session, () => onStop(id), hasQueuedUser);
  const handleRewind = useCallback(
    (stopping: boolean): boolean => {
      const res = onRewind?.(id, stopping, draft.store.getState()) ?? null;
      if (res === null) return false;
      draft.restore(res.text, res.workerPick);
      return true;
    },
    [onRewind, id, draft],
  );
  const client = useClient();
  const isPm = view.conversation.kind === "pm";
  const source = useMemo(() => conversationSource(id, client.url, isPm ? HUB_COMPOSER_COMMANDS : undefined), [id, client, isPm]);
  const jump = useAskHistory(view, focus, !mobile && isPm, onFocusDone, snapshotRev);
  const displayed = jump.history ?? view;
  const detached = jump.history?.joined === false;
  const messages = useMemo(() => visibleMessages(displayed.messages), [displayed.messages]);
  const archived = entry.pm?.archivedAt != null;
  const readOnly = !!link?.readOnly || !!link?.waiting;
  const sideChatPm = isPm && !archived ? entry.pm?.id ?? null : null;
  const modelSwitcher = useMemo(
    () =>
      !mobile && isPm && !archived && !readOnly && entry.pm !== null ? (
        <PmModelSwitcher pm={entry.pm} rev={personaRev} onManageProviders={onManageProviders} />
      ) : null,
    [mobile, isPm, archived, readOnly, entry.pm, personaRev, onManageProviders],
  );
  const { move, busy, error } = useMobileDraftMove(onMobileMove, { device: readDevice(client.device), pmId: view.conversation.pmId, conversationId: id }, draft, staging);
  const composerSideChat = useMemo(() => !move || sideChatPm === null ? undefined : { pmBusy: stop.busy, openCount: openSideChats.length, move },
    [move, sideChatPm, stop.busy, openSideChats.length]);
  const turnsRef = useRef(view.turns);
  turnsRef.current = view.turns;
  const resumeVendor = sideChatPm !== null ? entry.pm?.vendor : undefined;
  const resumeFallback = effectiveFallback(entry.pm?.fallback, defaultFallback);
  const resume = useMemo<ResumeContext | null>(() => resumeVendor === undefined ? null : {
    current: resumeVendor,
    fallback: resumeFallback,
    spent: (messageId) => inputSpent(turnsRef.current, messageId),
    continueTurn: (turnId, vendor) => client.postContinueTurn(turnId, vendor === undefined ? undefined : { vendor }),
  }, [resumeVendor, resumeFallback, client]);
  const messageActions = useMemo<MessageActions>(
    () => (archived ? actions : { ...actions, ...(resume !== null && { resume }), onAnswerAsk: async (messageId, body) => void (await client.postAnswerAsk(messageId, body)) }),
    [actions, archived, client, resume],
  );

  const agent = useMemo(() => ({ name: entry.name, look: entry.look }), [entry.name, entry.look]);
  const agentOf = useCallback(() => agent, [agent]);
  const handleLoadOlder = useCallback(() => onLoadOlder(id), [onLoadOlder, id]);
  const returnToLive = jump.anchor !== null || jump.waiting ? jump.reset : undefined;
  const handleSend = useCallback((text: string, files: File[]) => {
    returnToLive?.();
    return onSend(id, text, files);
  }, [onSend, id, returnToLive]);
  const statusNode = useAgentStatusNode(session);
  const headerTools = <>
    {sideChatPm !== null && <SideChatHeaderButton active={sideChatActive} disabled={readOnly} busy={mobile && busy} openChats={openSideChats} onOpenChat={onOpenSideChat} onStartSideChat={onSideChatDraft} />}
    <ConversationTerminalSlot slot="trigger" />
    {toolbar}
  </>;
  return (
    <ConversationTerminal pm={isPm ? entry.pm : null} folders={entry.folders} readOnly={readOnly} mobile={mobile}>
    <FileDropZone className="chat-text flex min-h-0 flex-1 flex-col" aria-label={entry.name} onFiles={staging.add}>
      <header
        data-window-drag
        data-shell-header
        className={
          mobile
            ? "flex min-h-14 min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 overflow-hidden border-b border-border pt-[var(--safe-top)] pr-[var(--header-gutter-end)] pb-1 pl-[var(--header-gutter-start)]"
            : "chat-head min-w-0 shrink-0 overflow-hidden pr-[var(--header-gutter-end)] pl-[var(--header-gutter-start)]"
        }
      >
        <div className={cn("flex min-w-0 items-center gap-2", mobile ? "grow basis-32" : "chat-head-lead")}>
          {leading}
          {entry.pm ? (
            <ProjectProfileButton name={entry.name} mobile={mobile} onOpen={() => entry.pm && onOpenProfile(entry.pm.id)} />
          ) : (
            <div className={cn("flex min-w-0 items-center", mobile ? "gap-2.5" : "gap-2")}>
              <h1 title={entry.name} className="min-w-0 truncate text-title leading-snug font-semibold text-foreground">
                {entry.name}
              </h1>
            </div>
          )}
          {deviceLabel && <span className="max-w-[45%] truncate type-meta text-muted-foreground" title={deviceLabel}>{deviceLabel}</span>}
        </div>
        {mobile ? (
          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">{headerTools}{panelToggle}</div>
        ) : (
          <>
            <div className="chat-head-tools">{headerTools}</div>
            {panelToggle !== undefined && <div className="chat-head-toggle">{panelToggle}</div>}
          </>
        )}
      </header>
      {top}
      {notices}
      {error && <div role="alert" className="px-5 py-2 text-minor text-danger">{error}</div>}
      <div className="relative min-h-0 flex-1"><ContentOwner pmId={view.conversation.pmId} conversationId={view.conversation.id}>
        <MessageList
          key={jump.anchor}
          messages={messages}
          turns={displayed.turns}
          activeTurnId={detached ? null : session?.activeTurnId}
          pending={detached ? NO_PENDING : pending}
          agentOf={agentOf}
          hasMore={displayed.hasMore}
          older={jump.history ? jump.older : older}
          onLoadOlder={jump.history ? jump.loadOlder : handleLoadOlder}
          onLoadNewer={detached ? jump.loadNewer : undefined}
          onFollowingChange={jump.history ? jump.setFollowing : undefined}
          onReturnToLive={jump.history ? jump.reset : undefined}
          onCancelJump={jump.waiting ? jump.reset : undefined}
          onRetry={onRetry}
          actions={messageActions}
          focus={jump.focus}
          onFocusDone={onFocusDone}
          status={detached ? null : statusNode}
          stepStartedAt={actionStartedAt(session)}
          statusAgent={agent}
          streamSource={streamSource}
          streamingText={detached ? null : session?.streamingText ?? null}
        />
      </ContentOwner></div>
      <div className="chat-column pointer-events-none relative z-10 -mt-6.5 w-full shrink-0 composer-dock *:pointer-events-auto">
        {entry.pm?.archivedAt != null ? (
          <ArchivedBanner key={entry.pm.id} pmId={entry.pm.id} archivedAt={entry.pm.archivedAt} />
        ) : (
          <DraftComposer
            mobileMove={composerSideChat}
            sending={busy}
            autoFocus={autoFocus}
            draft={draft}
            recipient={!mobile && isPm ? `PM: ${entry.name}` : undefined}
            placeholder={mobile ? "Message…" : `Message ${entry.name}…`}
            staging={staging}
            stop={stop}
            onRewind={onRewind ? handleRewind : undefined}
            link={link}
            source={source}
            trailingAction={modelSwitcher}
            onManageProviders={onManageProviders}
            onSend={handleSend}
          />
        )}
      </div>
      <ConversationTerminalSlot slot="pane" />
    </FileDropZone>
    </ConversationTerminal>
  );
});
