import { StatusShimmer } from "./StatusShimmer.tsx";
import { ChevronRight, TriangleAlert, X } from "../ui/icons.ts";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  defaultRouterSettings,
  type ConversationId,
  type PendingDecision,
} from "../../shared/index.ts";
import type { HubClient } from "../client.ts";
import { DeviceScope, DeviceScopeOf, FleetDeviceScopes, FleetLooks, useClient } from "../device-scope.tsx";
import { submitDecision } from "../decision-actions.ts";
import {
  clearDecisionDraft,
  getDecisionDraft,
  routerDecisionDraftKey,
  setDecisionDraft,
  useDecisionDraft,
} from "../decision-drafts.ts";
import type { DeviceView } from "../devices.ts";
import { errorText, webErrorText, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { useRouterChat } from "../use-router-chat.ts";
import type { RouterHost } from "../router-host.ts";
import type {
  FleetDecisionEntry,
  FleetRouterView,
} from "../selectors.ts";
import { useAskDetail } from "../use-waiting.ts";
import type { WaitingCard } from "../waiting-cards.ts";
import { useMobileShell } from "../shell-layout.ts";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.tsx";
import type { DraftSlot, StagedFiles } from "../upload.ts";
import { DraftComposer } from "./Composer.tsx";
import { UnsentDraftBanner } from "./Deliverables.tsx";
import { FileDropZone } from "./FileDropZone.tsx";
import { RouterCapabilitiesPopover } from "./RouterCapabilitiesPopover.tsx";
import { AppApprovalCard } from "./AppApprovalCard.tsx";
import { SandboxApprovalCard } from "./SandboxApprovalCard.tsx";
import { RouterDecisionCard, RouterDecisionPreview } from "./RouterDecisionCard.tsx";
import { RouterModelPicker } from "./RouterModelPicker.tsx";
import type { DeviceStoreLookup } from "../forward-reply.ts";
import { RouterStream } from "./RouterStream.tsx";

const ROUTER_TRAY_VISIBLE_ROWS = 3;

const CHIP_REMOVE_CLASS =
  "touch-target flex size-6 shrink-0 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-border-focus";

const DEFAULT_ROUTER_SETTINGS = defaultRouterSettings();

/** Offers a decision only once everything it allows is on screen. */
function WaitingSandboxCard({ card, online, deviceName }: { card: WaitingCard; online: boolean; deviceName: string | undefined }) {
  const { card: whole, error } = useAskDetail(card, useClient())!;
  if (whole.sandbox === null) return null;
  return (
    <SandboxApprovalCard approvalId={whole.sandbox.approvalId} text={whole.sandbox.text} disabled={!online || !whole.ready} loadError={error ? webErrorText(error) : null} deviceName={deviceName} />
  );
}

function useFleetApprovalCards({ approvals, multiDevice }: FleetRouterView): readonly ReactNode[] {
  return useMemo(() => approvals.map(({ card: waiting, deviceKey, deviceName, self, online }) => {
    const { key, sandbox, app: card, ready } = waiting;
    const name = multiDevice || !self ? deviceName : undefined;
    return (
      <div key={key} data-waiting-card={key}>
        <DeviceScopeOf deviceKey={deviceKey}>
          {sandbox && <WaitingSandboxCard card={waiting} online={online} deviceName={name} />}
          {card && <AppApprovalCard {...card} disabled={!online || !ready} deviceName={name} />}
        </DeviceScopeOf>
      </div>
    );
  }), [approvals, multiDevice]);
}

interface ClosedRouterDraft {
  decisionKey: string;
  draftKey: string;
  pmName: string;
  question: string;
  deviceKey: string;
  conversationId: ConversationId;
}

function closedDraftOf(entry: FleetDecisionEntry): ClosedRouterDraft {
  return {
    decisionKey: entry.decision.key,
    draftKey: routerDecisionDraftKey(entry.deviceId, entry.decision),
    pmName: entry.decision.pmName,
    question: entry.decision.question,
    deviceKey: entry.deviceKey,
    conversationId: entry.decision.conversationId,
  };
}

const ClosedRouterDraftCard = memo(function ClosedRouterDraftCard({
  closed,
  onDismiss,
  onOpenConversation,
}: {
  closed: ClosedRouterDraft;
  onDismiss: () => void;
  onOpenConversation: (deviceKey: string, conversationId: ConversationId) => void;
}) {
  const draft = useDecisionDraft(closed.draftKey);
  if (draft.trim() === "") return null;
  return (
    <article aria-label={closed.question} data-closed-draft-card className="rounded-sm border border-border bg-background p-4">
      <div className="flex flex-wrap items-center gap-2 text-minor">
        <button
          type="button"
          className="touch-target inline-flex cursor-pointer items-center gap-2 text-left font-semibold text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-border-focus"
          onClick={() => onOpenConversation(closed.deviceKey, closed.conversationId)}
        >
          <span className="truncate">{closed.pmName}</span>
        </button>
        <span className="rounded-xs bg-panel px-2 py-0.5 text-xs font-medium text-muted-foreground">Closed</span>
      </div>
      <h3 className="mt-2.5 font-medium text-foreground">{closed.question}</h3>
      <UnsentDraftBanner draft={draft} onDismiss={onDismiss} />
    </article>
  );
});

const RouterNeedsYouTray = memo(function RouterNeedsYouTray({
  decisions,
  sandboxCards,
  closedDraft,
  multiDevice,
  decisionErrors,
  onNoteFocus,
  onNoteChange,
  onDismissClosedDraft,
  onSubmit,
  onOpenConversation,
  clientForDevice,
  selectedKey,
  onSelectKey,
  showCard,
  onShowDecision,
  onCardShown,
}: {
  clientForDevice: (deviceKey: string) => HubClient;
  decisions: readonly FleetDecisionEntry[];
  sandboxCards: readonly ReactNode[];
  closedDraft: ClosedRouterDraft | null;
  multiDevice: boolean;
  decisionErrors: Readonly<Record<string, ErrorLike>>;
  onNoteFocus: (decisionKey: string) => void;
  onNoteChange: (decision: PendingDecision, draftKey: string, value: string) => void;
  onDismissClosedDraft: () => void;
  onSubmit: (entry: FleetDecisionEntry, optionIndex: number | null, note: string) => void;
  onOpenConversation: (deviceKey: string, conversationId: ConversationId) => void;
  selectedKey: string | null;
  onSelectKey: (key: string) => void;
  showCard: string | null;
  onShowDecision: (key: string) => void;
  onCardShown: (() => void) | undefined;
}) {
  const desktop = !useMobileShell();
  const [collapsed, setCollapsed] = useState(false);
  const [rowsExpanded, setRowsExpanded] = useState(false);
  const keyboardSelection = useRef<string | null>(null);
  const questionHeading = useRef<HTMLHeadingElement>(null);

  const hasContent = decisions.length > 0 || sandboxCards.length > 0 || closedDraft !== null;
  useEffect(() => {
    if (!hasContent) {
      setCollapsed(false);
      setRowsExpanded(false);
    }
  }, [hasContent]);

  const expandedEntry =
    closedDraft !== null
      ? null
      : ((selectedKey !== null ? decisions.find((d) => d.decision.key === selectedKey) : undefined) ?? decisions[0] ?? null);

  const expandedKey = expandedEntry?.decision.key;
  const detail = useAskDetail(expandedEntry?.card ?? null, expandedEntry === null ? null : clientForDevice(expandedEntry.deviceKey));
  const wholeEntry = useMemo(
    () => (expandedEntry === null || !detail?.card.decision ? expandedEntry : { ...expandedEntry, card: detail.card, decision: detail.card.decision }),
    [expandedEntry, detail],
  );
  const detailError = useMemo(() => (detail?.error ? webErrorText(detail.error) : null), [detail?.error]);
  useLayoutEffect(() => {
    if (keyboardSelection.current === expandedKey) questionHeading.current?.focus({ preventScroll: true });
    keyboardSelection.current = null;
  }, [expandedKey]);

  const tray = useRef<HTMLElement>(null);
  useEffect(() => {
    if (showCard === null) return;
    const wanted = decisions.find(({ card }) => card.key === showCard)?.decision.key;
    // Each step renders the next, so the card is on the page before it is scrolled to.
    if (collapsed) setCollapsed(false);
    else if (wanted !== undefined && wanted !== expandedKey) onShowDecision(wanted);
    else {
      [...(tray.current?.querySelectorAll("[data-waiting-card]") ?? [])].find((card) => card.getAttribute("data-waiting-card") === showCard)?.scrollIntoView({ block: "nearest" });
      onCardShown?.();
    }
  }, [showCard, decisions, collapsed, expandedKey, onShowDecision, onCardShown]);

  if (!hasContent) return null;

  const otherEntries =
    expandedEntry === null ? decisions : decisions.filter((d) => d.decision.key !== expandedEntry.decision.key);
  const hasMoreRows = otherEntries.length > ROUTER_TRAY_VISIBLE_ROWS;
  const shownRows =
    hasMoreRows && !rowsExpanded ? otherEntries.slice(0, ROUTER_TRAY_VISIBLE_ROWS) : otherEntries;

  return (
    <Collapsible asChild open={!collapsed} onOpenChange={(open) => setCollapsed(!open)}>
      <section ref={tray} aria-label="Needs You" className="chat-column w-full shrink-0 pb-1">
        <div className="border-b border-border pt-2.5">
          <CollapsibleTrigger
            type="button"
            className="touch-target flex h-8 w-full cursor-pointer items-center gap-2 type-section-label text-left text-foreground transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-border-focus"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <ChevronRight
                className={cn("size-3 shrink-0 transition-transform", !collapsed && "rotate-90")}
                aria-hidden="true"
              />
              <span className="truncate">Needs You</span>
            </span>
            <span className="shrink-0 type-meta text-muted-foreground">{decisions.length + sandboxCards.length}</span>
          </CollapsibleTrigger>

          <CollapsibleContent className="space-y-2 pt-2 pb-3">
            {sandboxCards}
            {closedDraft !== null ? (
              <ClosedRouterDraftCard
                closed={closedDraft}
                onDismiss={onDismissClosedDraft}
                onOpenConversation={onOpenConversation}
              />
            ) : wholeEntry !== null ? (
              <div key={wholeEntry.decision.key} data-waiting-card={wholeEntry.card.key}>
                <RouterDecisionCard
                  entry={wholeEntry}
                  desktop={desktop}
                  questionRef={questionHeading}
                  multiDevice={multiDevice}
                  busy={false}
                  error={decisionErrors[wholeEntry.decision.key] ?? detailError}
                  onNoteFocus={onNoteFocus}
                  onNoteChange={onNoteChange}
                  onSubmit={onSubmit}
                  onOpenConversation={onOpenConversation}
                />
              </div>
            ) : null}

            {shownRows.length > 0 && (
              <div className="-mx-3 flex flex-col gap-0.5 pt-0.5">
                {shownRows.map((entry) => (
                  <RouterDecisionPreview
                    key={entry.decision.key}
                    entry={entry}
                    desktop={desktop}
                    multiDevice={multiDevice}
                    onSelect={(key, fromKeyboard) => {
                      keyboardSelection.current = fromKeyboard ? key : null;
                      onSelectKey(key);
                    }}
                  />
                ))}
              </div>
            )}

            {hasMoreRows && (
              <button
                type="button"
                aria-expanded={rowsExpanded}
                className="touch-target -mx-1 inline-flex cursor-pointer items-center gap-1 px-1 py-1 text-minor text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-border-focus"
                onClick={() => setRowsExpanded((v) => !v)}
              >
                {rowsExpanded ? "Show less" : "Show more"}
              </button>
            )}
          </CollapsibleContent>
        </div>
      </section>
    </Collapsible>
  );
});

function decisionInstanceToken(entry: FleetDecisionEntry): string {
  return `${entry.decision.askMessageId ?? ""}:${entry.decision.updatedAt}`;
}

function TargetChip({
  label,
  deviceName,
  onRemove,
}: {
  label: string;
  deviceName: string | null;
  onRemove: () => void;
}) {
  return (
    <li className="flex max-w-full items-center gap-1.5 rounded-xs bg-panel py-1 pr-1 pl-2.5 text-minor text-foreground">
      <span className="truncate font-medium">{label}</span>
      {deviceName !== null && <span className="shrink-0 text-xs text-muted-foreground">{deviceName}</span>}
      <button type="button" className={CHIP_REMOVE_CLASS} aria-label={`Remove target ${label}`} onClick={onRemove}>
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </li>
  );
}

function useRouterDecisions(
  decisions: readonly FleetDecisionEntry[],
  clientForDevice: (deviceKey: string) => HubClient,
) {
  const [hiddenDecisionTokens, setHiddenDecisionTokens] = useState<Readonly<Record<string, string>>>({});
  const [decisionErrors, setDecisionErrors] = useState<Readonly<Record<string, ErrorLike>>>({});
  const [selectedDecisionKey, setSelectedDecisionKey] = useState<string | null>(null);
  const [scrollResetToken, setScrollResetToken] = useState(0);
  const [closedDraft, setClosedDraft] = useState<ClosedRouterDraft | null>(null);
  const [trackedExpanded, setTrackedExpanded] = useState<FleetDecisionEntry | null>(null);
  const decisionsRef = useRef(decisions);
  decisionsRef.current = decisions;

  const visibleDecisions = useMemo(
    () => decisions.filter((d) => hiddenDecisionTokens[d.decision.key] !== decisionInstanceToken(d)),
    [decisions, hiddenDecisionTokens],
  );

  // Promote a remotely closed card with an unsent draft during render so the next card never mounts in its slot.
  let activeClosedDraft = closedDraft;
  if (activeClosedDraft !== null && getDecisionDraft(activeClosedDraft.draftKey).trim() === "") {
    activeClosedDraft = null;
    setClosedDraft(null);
  }
  if (trackedExpanded !== null) {
    const trackedKey = trackedExpanded.decision.key;
    const trackedDraftKey = routerDecisionDraftKey(trackedExpanded.deviceId, trackedExpanded.decision);
    const stillPresent = decisions.some(
      (d) => d.decision.key === trackedKey && routerDecisionDraftKey(d.deviceId, d.decision) === trackedDraftKey,
    );
    const locallyHidden = hiddenDecisionTokens[trackedKey] === decisionInstanceToken(trackedExpanded);
    if (!stillPresent && !locallyHidden && getDecisionDraft(trackedDraftKey).trim() !== "") {
      const nextClosed = closedDraftOf(trackedExpanded);
      activeClosedDraft = nextClosed;
      setClosedDraft(nextClosed);
      setTrackedExpanded(null);
    }
  }

  const currentExpanded =
    activeClosedDraft !== null
      ? null
      : ((selectedDecisionKey !== null ? visibleDecisions.find((d) => d.decision.key === selectedDecisionKey) : undefined) ??
        visibleDecisions[0] ??
        null);

  useEffect(() => {
    setTrackedExpanded((prev) => {
      if (prev === currentExpanded) return prev;
      if (
        prev !== null &&
        currentExpanded !== null &&
        prev.decision.key === currentExpanded.decision.key &&
        routerDecisionDraftKey(prev.deviceId, prev.decision) === routerDecisionDraftKey(currentExpanded.deviceId, currentExpanded.decision)
      ) {
        return prev;
      }
      return currentExpanded;
    });
  }, [currentExpanded]);

  useEffect(() => {
    const activeTokenByKey = new Map(decisions.map((d) => [d.decision.key, decisionInstanceToken(d)]));
    setHiddenDecisionTokens((prev) => {
      const entries = Object.entries(prev);
      if (entries.length === 0) return prev;
      const kept = entries.filter(([k, tok]) => activeTokenByKey.get(k) === tok);
      return kept.length === entries.length ? prev : Object.fromEntries(kept);
    });
    setDecisionErrors((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0 || keys.every((k) => activeTokenByKey.has(k))) return prev;
      return Object.fromEntries(Object.entries(prev).filter(([k]) => activeTokenByKey.has(k)));
    });
  }, [decisions]);

  const handleNoteFocus = useCallback(
    (decisionKey: string) => {
      setSelectedDecisionKey(decisionKey);
    },
    [setSelectedDecisionKey],
  );

  const handleNoteChange = useCallback(
    ({ key: decisionKey, pmId, conversationId }: PendingDecision, draftKey: string, value: string) => {
      setSelectedDecisionKey(decisionKey);
      setDecisionDraft(draftKey, value, { pmId, conversationId });
      setDecisionErrors((prev) => {
        if (prev[decisionKey] === undefined) return prev;
        const { [decisionKey]: _removed, ...rest } = prev;
        return rest;
      });
    },
    [setSelectedDecisionKey],
  );

  const handleShowDecision = useCallback((key: string) => {
    setClosedDraft(null);
    setSelectedDecisionKey(key);
  }, []);

  const handleSelectKey = useCallback(
    (key: string) => {
      handleShowDecision(key);
      setScrollResetToken((n) => n + 1);
    },
    [handleShowDecision],
  );

  const handleDismissClosedDraft = useCallback(() => {
    setClosedDraft((prev) => {
      if (prev !== null) clearDecisionDraft(prev.draftKey);
      return null;
    });
    setSelectedDecisionKey(null);
  }, [setClosedDraft, setSelectedDecisionKey]);

  const inflightDecisions = useRef(new Set<string>());
  const handleDecisionSubmit = useCallback(
    async (entry: FleetDecisionEntry, optionIndex: number | null, note: string) => {
      const key = entry.decision.key;
      const draftKey = routerDecisionDraftKey(entry.deviceId, entry.decision);
      const token = decisionInstanceToken(entry);
      if (inflightDecisions.current.has(key)) return;
      inflightDecisions.current.add(key);
      setHiddenDecisionTokens((prev) => ({ ...prev, [key]: token }));
      setDecisionErrors((prev) => {
        if (prev[key] === undefined) return prev;
        const { [key]: _removed, ...rest } = prev;
        return rest;
      });
      try {
        const client = clientForDevice(entry.deviceKey);
        await submitDecision(client, entry.decision, { optionIndex, note });
        clearDecisionDraft(draftKey);
      } catch (err) {
        setHiddenDecisionTokens((prev) => {
          if (prev[key] !== token) return prev;
          const { [key]: _removed, ...rest } = prev;
          return rest;
        });
        if (!decisionsRef.current.some((d) => d.decision.key === key) && getDecisionDraft(draftKey).trim() !== "") {
          setClosedDraft(closedDraftOf(entry));
        } else {
          setSelectedDecisionKey(key);
          setDecisionErrors((prev) => ({ ...prev, [key]: errorText(err) }));
        }
      } finally {
        inflightDecisions.current.delete(key);
      }
    },
    [clientForDevice, setClosedDraft, setSelectedDecisionKey],
  );

  return {
    visibleDecisions,
    closedDraft: activeClosedDraft,
    decisionErrors,
    selectedDecisionKey,
    scrollResetToken,
    handleNoteFocus,
    handleNoteChange,
    handleShowDecision,
    handleSelectKey,
    handleDismissClosedDraft,
    handleDecisionSubmit,
  };
}

export const RouterWorkbench = memo(function RouterWorkbench({
  leading,
  autoFocus,
  notices,
  view,
  showCard = null,
  onCardShown,
  devices,
  routerHost,
  selfId,
  draft,
  staging,
  clientForDevice,
  storeForDevice,
  onOpenConversation,
  onOpenWorker,
  onManageProviders,
  onOpenRouterCapabilities,
}: {
  leading?: ReactNode;
  autoFocus: boolean;
  notices?: ReactNode;
  view: FleetRouterView;
  /** Key of a card to bring on screen once. */
  showCard?: string | null;
  onCardShown?: () => void;
  devices: readonly DeviceView[];
  routerHost?: RouterHost;
  selfId: string | null;
  draft: DraftSlot;
  staging: StagedFiles;
  clientForDevice: (deviceKey: string) => HubClient;
  storeForDevice: DeviceStoreLookup;
  onOpenConversation: (deviceKey: string, conversationId: ConversationId) => void;
  onOpenWorker: (deviceKey: string, conversationId: ConversationId) => void;
  onManageProviders?: () => void;
  onOpenRouterCapabilities?: () => void;
}) {
  const mobile = useMobileShell();
  const resolvedSelfId = selfId ?? undefined;
  const { host: activeHost, hostClient, hostState, hostNeedsUpdate, markForbiddenPeer, stream, commands, target, source, selectTarget, send, scopeOf } = useRouterChat({
    devices,
    routerHost,
    selfId,
    view,
    draft,
    staging,
    clientForDevice,
  });
  const hostSettings = hostState.router.settings ?? DEFAULT_ROUTER_SETTINGS;

  const {
    visibleDecisions,
    closedDraft,
    decisionErrors,
    selectedDecisionKey,
    scrollResetToken,
    handleNoteFocus,
    handleNoteChange,
    handleShowDecision,
    handleSelectKey,
    handleDismissClosedDraft,
    handleDecisionSubmit,
  } = useRouterDecisions(view.decisions, clientForDevice);

  const sandboxCards = useFleetApprovalCards(view);

  const targetChip = useMemo(
    () => target && <TargetChip label={target.label} deviceName={target.deviceName} onRemove={() => selectTarget(null)} />,
    [target, selectTarget],
  );

  const hasDecisions = visibleDecisions.length > 0 || sandboxCards.length > 0 || closedDraft !== null;
  const hostReconnecting = !activeHost.self && activeHost.status !== "online";
  const showHostLoading = activeHost.resolving || (!activeHost.ready && !activeHost.self);
  const routerTop = useMemo(
    () => (
      <>
        {notices}
        {hostNeedsUpdate && (
          <div className="chat-column flex shrink-0 pt-3 pb-1">
            <div role="status" className="flex w-fit max-w-full items-center gap-2 rounded-sm border border-border bg-panel px-4 py-2 text-minor text-foreground">
              <TriangleAlert className="size-4 shrink-0 text-warn-foreground" aria-hidden="true" />
              <span>Update Bellwood on {activeHost.name} to share Router</span>
            </div>
          </div>
        )}
        <RouterNeedsYouTray
          decisions={visibleDecisions}
          sandboxCards={sandboxCards}
          closedDraft={closedDraft}
          multiDevice={view.multiDevice}
          decisionErrors={decisionErrors}
          onNoteFocus={handleNoteFocus}
          onNoteChange={handleNoteChange}
          onDismissClosedDraft={handleDismissClosedDraft}
          onSubmit={handleDecisionSubmit}
          onOpenConversation={onOpenConversation}
          clientForDevice={clientForDevice}
          selectedKey={selectedDecisionKey}
          onSelectKey={handleSelectKey}
          showCard={showCard}
          onShowDecision={handleShowDecision}
          onCardShown={onCardShown}
        />
      </>
    ),
    [
      notices,
      hostNeedsUpdate,
      activeHost.name,
      visibleDecisions,
      sandboxCards,
      closedDraft,
      view.multiDevice,
      decisionErrors,
      handleNoteFocus,
      handleNoteChange,
      handleDismissClosedDraft,
      handleDecisionSubmit,
      onOpenConversation,
      clientForDevice,
      selectedDecisionKey,
      handleSelectKey,
      showCard,
      handleShowDecision,
      onCardShown,
    ],
  );

  return (
    <FleetDeviceScopes lookup={scopeOf}>
      <FleetLooks lookOf={view.lookOf}>
      <FileDropZone className="chat-text flex min-h-0 flex-1 flex-col" onFiles={staging.add}>
        <header
          data-window-drag data-shell-header
          className="flex h-[var(--topbar-height)] min-w-0 shrink-0 items-center justify-between gap-3 overflow-hidden pr-3 pl-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            {leading}
            <h1 className="shrink-0 text-title font-semibold text-foreground">Router</h1>
            {hostReconnecting && (
              <span className="min-w-0 truncate text-xs text-muted-foreground">Connecting…</span>
            )}
          </div>
          <DeviceScope client={hostClient} server={hostState.server}>
            <div className="flex shrink-0 items-center gap-2">
              {!mobile && (
                <RouterCapabilitiesPopover
                  routerHost={activeHost}
                  client={hostClient}
                  lead={hostSettings.vendor}
                  onOpenSettings={onOpenRouterCapabilities}
                />
              )}
              <RouterModelPicker key={activeHost.key} settings={hostSettings} mobile={mobile} onManageProviders={onManageProviders} />
            </div>
          </DeviceScope>
        </header>

        {showHostLoading ? (
          <div role="status" className="flex flex-1 items-center justify-center gap-2 px-6 text-minor text-muted-foreground">
            <StatusShimmer text="Connecting…" />
          </div>
        ) : (
          <RouterStream
            stream={stream}
            hostKey={activeHost.key}
            selfId={resolvedSelfId}
            pendingTurns={commands.pendingTurns}
            hasDecisions={hasDecisions}
            top={routerTop}
            resetScrollToken={scrollResetToken}
            clientForDevice={clientForDevice}
            storeForDevice={storeForDevice}
            retries={commands.retries}
            onRetryCommand={commands.retryCommand}
            onRetryUnsent={commands.retryUnsent}
            onOpenConversation={onOpenConversation}
            onOpenWorker={onOpenWorker}
            onForbiddenPeer={markForbiddenPeer}
          />
        )}

        <div className="chat-column relative z-10 w-full shrink-0 bg-background pt-2 composer-dock">
          <DraftComposer
            draft={draft}
            staging={staging}
            source={source}
            placeholder={mobile ? "Tell Router…" : "Tell Router, or type @ to pick a project…"}
            autoFocus={autoFocus}
            leadingChip={targetChip}
            onSelectTarget={selectTarget}
            onSend={send}
          />
        </div>
      </FileDropZone>
      </FleetLooks>
    </FleetDeviceScopes>
  );
});
