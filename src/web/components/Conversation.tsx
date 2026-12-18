import type { LiveStreamStore } from "../stream-store.ts";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { effectiveFallback, HUB_COMPOSER_COMMANDS, type ConversationId, type FallbackChoice, type MessageId, type PmId, type WorkerPick } from "../../shared/index.ts";
import { errorText, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { visibleMessages, type ConversationEntry } from "../selectors.ts";
import type { ConversationView, OlderState, PendingMessage } from "../state.ts";
import type { SessionState } from "../../shared/index.ts";
import { Button } from "../ui/button.tsx";
import { ChevronDown } from "../ui/icons.ts";
import { Avatar } from "./Avatar.tsx";
import type { DraftSlot, StagedFiles } from "../upload.ts";
import { conversationSource } from "../composer-suggest.ts";
import { useClient } from "../device-scope.tsx";
import { useUnsavedGuard } from "../unsaved-guard.tsx";
import { useSideChatSend, type SideChatSend } from "../use-side-chat.ts";
import { SideChatHeaderButton, type OpenSideChat } from "./SideChatTriggers.tsx";

const NO_SIDE_CHATS: readonly OpenSideChat[] = [];
import { DraftComposer, type ComposerLink } from "./Composer.tsx";
import { ConversationTerminal, ConversationTerminalSlot } from "./ConversationTerminal.tsx";
import { FileDropZone } from "./FileDropZone.tsx";
import { MessageList } from "./MessageList.tsx";
import type { MessageActions } from "./Messages.tsx";
import { PmModelSwitcher } from "./PmModelSwitcher.tsx";
import { inputSpent, type ResumeContext } from "./RetryMenu.tsx";
import { RowError } from "./SettingsList.tsx";
import { ArchiveRemaining } from "./TimeAgo.tsx";
import { useStop, type StopRequestResult } from "../useStop.ts";
import { actionStartedAt, hasAgentStatus, useAgentStatusNode } from "./AgentStatus.tsx";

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

export const Conversation = memo(function Conversation({
  entry,
  view,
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
  onSideChatSend,
  sideChatActive,
  focus,
  onFocusDone,
  onOpenProfile,
  onManageProviders,
  defaultFallback,
  personaRev = 0,
}: {
  entry: ConversationEntry;
  view: ConversationView;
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
  onSideChatSend: SideChatSend;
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
  const messages = useMemo(() => visibleMessages(view.messages), [view.messages]);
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
  const { guard } = useUnsavedGuard();
  const { submit, busy, error } = useSideChatSend(onSideChatSend);
  const move = useCallback(async () => {
    const text = draft.get().trim();
    const files = staging.files.map(item => item.file);
    let edited = false;
    const unsubscribe = draft.subscribe(() => { edited = true; });
    try {
      if (await submit(text, files)) {
        if (!edited) draft.set("");
        staging.removeSent(files);
      }
    } finally {
      unsubscribe();
    }
  }, [submit, draft, staging]);
  const guardedMove = useCallback(() => guard(() => { void move(); }), [guard, move]);
  const composerSideChat = useMemo(() => sideChatPm === null ? undefined : { pmBusy: stop.busy, openCount: openSideChats.length, busy, move: guardedMove },
    [sideChatPm, stop.busy, openSideChats.length, busy, guardedMove]);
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
  const handleSend = useCallback((text: string, files: File[]) => onSend(id, text, files), [onSend, id]);
  const statusNode = useAgentStatusNode(session);
  const avatarSize = mobile ? 34 : 24;
  return (
    <ConversationTerminal pm={isPm ? entry.pm : null} folders={entry.folders} readOnly={readOnly} mobile={mobile}>
    <FileDropZone className="chat-text flex min-h-0 flex-1 flex-col" aria-label={entry.name} onFiles={staging.add}>
      <header
        data-window-drag
        className={
          mobile
            ? "flex min-h-14 min-w-0 shrink-0 items-center justify-between gap-2 overflow-hidden border-b border-border pt-[var(--safe-top)] pr-[var(--header-gutter-end)] pl-[var(--header-gutter-start)]"
            : "chat-head min-w-0 shrink-0 overflow-hidden border-b border-border pr-[var(--header-gutter-end)] pl-[var(--header-gutter-start)]"
        }
      >
        <div className={cn("flex min-w-0 items-center gap-2", mobile ? "flex-1" : "chat-head-lead")}>
          {leading}
          {entry.pm ? (
            <button
              type="button"
              aria-label={`View ${entry.pm.name}'s profile`}
              className={cn(
                "-ml-1.5 flex min-w-0 max-w-full cursor-pointer items-center pr-2 pl-1.5 text-left transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-border-focus",
                mobile ? "h-11 gap-2.5" : "h-8 gap-2",
              )}
              onClick={() => entry.pm && onOpenProfile(entry.pm.id)}
            >
              <Avatar look={entry.look} size={avatarSize} working={hasAgentStatus(session)} className="shrink-0" />
              <h1 title={entry.name} className="min-w-0 truncate text-title leading-snug font-semibold text-foreground">
                {entry.name}
              </h1>
              <ChevronDown className="size-pixel-sm shrink-0 text-muted-foreground" aria-hidden="true" />
            </button>
          ) : (
            <div className={cn("flex min-w-0 items-center", mobile ? "gap-2.5" : "gap-2")}>
              <Avatar look={entry.look} size={avatarSize} working={hasAgentStatus(session)} className="shrink-0" />
              <h1 title={entry.name} className="min-w-0 truncate text-title leading-snug font-semibold text-foreground">
                {entry.name}
              </h1>
            </div>
          )}
        </div>
        <div className={mobile ? "ml-auto flex shrink-0 items-center gap-2" : "chat-head-tools"}>
          {sideChatPm !== null && <SideChatHeaderButton active={sideChatActive} disabled={readOnly} busy={busy} onStartSideChat={onSideChatDraft}
            openChats={openSideChats} {...(onOpenSideChat !== undefined ? { onOpenChat: onOpenSideChat } : {})} />}
          <ConversationTerminalSlot slot="trigger" />
          {toolbar}
        </div>
        {panelToggle !== undefined && <div className={mobile ? "flex shrink-0 items-center" : "chat-head-toggle"}>{panelToggle}</div>}
      </header>
      {top}
      {notices}
      {error && <div role="alert" className="px-5 py-2 text-minor text-danger">{error}</div>}
      <div className="relative min-h-0 flex-1">
        <MessageList
          messages={messages}
          turns={view.turns}
          activeTurnId={session?.activeTurnId}
          pending={pending}
          agentOf={agentOf}
          hasMore={view.hasMore}
          older={older}
          onLoadOlder={handleLoadOlder}
          onRetry={onRetry}
          actions={messageActions}
          focus={focus}
          onFocusDone={onFocusDone}
          status={statusNode}
          stepStartedAt={actionStartedAt(session)}
          statusAgent={agent}
          streamSource={streamSource}
          streamingText={session?.streamingText ?? null}
        />
      </div>
      <div className="chat-column pointer-events-none relative z-10 -mt-6.5 w-full shrink-0 composer-dock *:pointer-events-auto">
        {entry.pm?.archivedAt != null ? (
          <ArchivedBanner key={entry.pm.id} pmId={entry.pm.id} archivedAt={entry.pm.archivedAt} />
        ) : (
          <DraftComposer
            sideChat={composerSideChat}
            autoFocus={autoFocus}
            draft={draft}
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
