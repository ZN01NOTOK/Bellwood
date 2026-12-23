import { useMutation } from "@tanstack/react-query";
import { useHubQueryClient } from "../query-client.ts";
import { webErrorText } from "../format.ts";
import { useCallback, useContext } from "react";
import type * as React from "react";
import { DEFAULT_AGENT_VENDOR, isAgentVendor, type Pm, type SessionState, type TaskGraph, type WorkerId, type WorkerWorkspace } from "../../shared/index.ts";
import { isDeviceWritable, isReadOnly, routeDeviceOf } from "../devices.ts";
import { infoPageTitle } from "../info-rows.ts";
import { useModelCatalog } from "../models.tsx";
import { routeHash } from "../route.ts";
import { isRenewing, pendingOf, sessionOf, workerOutcomesOf, workerPhaseOf, type WorkerEntry } from "../selectors.ts";
import { useServerInfo } from "../server-info.tsx";
import type { useShellModel } from "../shell-model.ts";
import type { WorkPanelTab } from "../work-panel-model.ts";
import { useUnsavedGuard } from "../unsaved-guard.tsx";
import { findBoundTaskNode, resolveWorkerHeaderStatus, type BoundTaskNode } from "../work-status.ts";
import { PanelBody, PanelState } from "../ui/panel.tsx";
import { InfoTab } from "./InfoTab.tsx";
import { useWorkAccess } from "../work-visit.ts";
import { useWorkPage } from "../useWorkPage.ts";
import { WorkerFacts } from "./WorkerEvidence.tsx";
import { activityFact } from "../worker-facts.ts";
import { Button } from "../ui/button.tsx";
import { WorkerConversation } from "./WorkerConversation.tsx";
import { SideChatActionBar } from "./SideChatActionBar.tsx";
import { WorkerDetailHeader, readonlyFallbackNoticeOf, workerMenuFactsOf } from "./WorkerDetail.tsx";
import { WorkOverview } from "./WorkOverview.tsx";
import { WorkPanel, WorkPanelDetailHeader, WorkPanelTabsSheet } from "./WorkPanel.tsx";

export type ShellModel = ReturnType<typeof useShellModel>;
export type ShellContent = NonNullable<ShellModel["content"]>;

export function WorkerPane({
  model: { state, hub },
  content: c,
  mobile,
  top,
  notices,
  workerId,
}: {
  model: ShellModel;
  content: ShellContent;
  mobile: boolean;
  top?: React.ReactNode;
  notices: React.ReactNode;
  workerId: number;
}) {
  if (c.workerLookupFailed) {
    return (
      <>
        {top}
        {notices}
        <PanelState variant="error" message="Couldn't load this Worker" onRetry={c.retryWorkerLookup} />
      </>
    );
  }
  return (
    <WorkerConversation
        streams={hub.streams}
      mobile={mobile}
      key={c.keyOf(workerId)}
      title={c.workerView?.conversation.title ?? c.workerLine?.title ?? "Worker"}
      phase={workerPhaseOf(state, workerId)}
      pm={{ name: c.workerPmEntry?.name ?? "Project manager", look: c.workerPmEntry?.look ?? c.look }}
      outcomes={workerOutcomesOf(state, workerId)}
      view={c.workerView}
      loading={c.workerLoading}
      pending={pendingOf(state, workerId)}
      session={sessionOf(state, workerId)}
      older={state.older[workerId]}
      draft={c.drafts.of(c.keyOf(workerId))}
      staging={c.staging.of(c.keyOf(workerId))}
      top={top}
      notices={notices}
      onSend={c.send}
      onRetry={hub.retrySend}
      onStop={hub.stop}
      onRewind={hub.rewind}
      onLoadOlder={c.handleLoadOlder}
      actions={c.actions}
      link={c.link}
    />
  );
}

export function WorkerHeaderSlot({
  mobile,
  title,
  workerId,
  meta,
  boundNode,
  graphStatus,
  session,
  ended,
  createdAt,
  endedAt,
  branch,
  workerWorkspace,
  workerReadonly,
  sideChatPm,
  readOnly,
  backLabel,
  onBack,
  onClose,
  onStop,
  onEnd,
}: {
  mobile: boolean;
  title: string;
  workerId?: WorkerId | null | undefined;
  meta: WorkerEntry | undefined;
  boundNode?: BoundTaskNode | undefined;
  graphStatus?: TaskGraph["status"] | undefined;
  session: SessionState | null;
  ended: boolean;
  createdAt: number | null;
  endedAt: number | null;
  branch: string | null;
  workerWorkspace?: WorkerWorkspace;
  workerReadonly?: boolean;
  sideChatPm?: string;
  readOnly: boolean;
  backLabel: string;
  onBack: () => void;
  onClose?: () => void;
  onStop: () => void;
  onEnd: () => void;
}) {
  const server = useServerInfo();
  const rawVendor = meta?.vendor ?? session?.vendor;
  const knownVendor = isAgentVendor(rawVendor);
  const catalog = useModelCatalog(knownVendor ? rawVendor : DEFAULT_AGENT_VENDOR);
  const record = useContext(WorkerFacts);
  const active = !mobile && !boundNode && !sideChatPm && meta && !ended ? activityFact(meta, record) : null;
  const status = active?.activityUnknown ? null : active?.status ??
    resolveWorkerHeaderStatus({ worker: meta, boundNode, graphStatus, session, ended });
  const running = !ended && !readOnly && (session?.status === "running" || session?.activity === "working" || session?.activity === "preparing");
  const isolation = workerReadonly ? readonlyFallbackNoticeOf(server.readonlySandbox, workerWorkspace) : null;
  const facts = workerMenuFactsOf({
    worker: meta,
    session,
    createdAt,
    endedAt,
    branch,
    readonly: workerReadonly,
    isolation,
    catalog: knownVendor ? catalog : null,
  });
  return (
    <WorkerDetailHeader
      sideChat={!!sideChatPm}
      renameConversationId={sideChatPm && !ended && !readOnly ? meta?.conversationId : undefined}
      workerId={workerId ?? meta?.workerId ?? null}
      title={title}
      status={status}
      endedWithoutStep={ended && !boundNode}
      facts={facts}
      onStop={running ? onStop : null}
      onEnd={!sideChatPm && !ended && !readOnly ? onEnd : null}
      backLabel={backLabel}
      onBack={onBack}
      {...(onClose !== undefined ? { onClose } : {})}
    />
  );
}

function renderInfoTab(
  model: ShellModel,
  c: ShellContent,
  pm: Pm,
  onArchived: () => void,
  openFiles: (id?: number) => void,
  openWorker: (id: number) => void,
  guard: (action: () => void) => void,
) {
  const { state, current } = model;
  const entry = c.profileEntry;
  const pin = c.pins.placements?.get(current.key)?.get(pm.id);
  return (
    <InfoTab
      key={c.keyOf(pm.id)}
      pm={pm}
      project={entry?.project ?? null}
      folders={entry?.folders ?? []}
      triggers={state.triggers.filter((x) => x.pmId === pm.id)}
      rev={state.personaRev[pm.id] ?? 0}
      renewing={entry !== undefined && isRenewing(state, entry.id)}
      page={c.profilePage}
      readOnly={isReadOnly(current.status)}
      onNavigate={(page) => guard(() => c.openProfile(pm.id, page ?? undefined))}
      onBrowseFolder={openFiles}
      onOpenWorker={openWorker}
      onArchived={onArchived}
      pinned={pin?.pinned}
      pinDisabled={!!pin?.locked || !isDeviceWritable(current.status, state)}
      onTogglePin={(pinned) => c.togglePin(pm.id, pinned, current.key)}
      onManageProviders={() => c.openManageProviders(current.key)}
      onEditDefaults={() => c.openSettingsSection("capabilities", current.key, "default")}
      defaultFallback={state.fallback ?? "off"}
    />
  );
}

interface WorkPanelShellProps {
  openFiles: (id?: number) => void;
  model: ShellModel;
  content: ShellContent;
  layout: "side" | "sheet" | "page";
  onBack: () => void;
  onCloseMobile: () => void;
  onSwitchMobileTab: (tab: Exclude<WorkPanelTab, "info">) => void;
  onOpenGraphWorker?: (id: number) => void;
}

export function PmWorkPanel({
  model,
  content: c,
  layout,
  onBack,
  onCloseMobile,
  onSwitchMobileTab,
  onOpenGraphWorker,
  openFiles,
}: WorkPanelShellProps) {
  const { navigate, current, route } = model;
  const { guard } = useUnsavedGuard();
  const mobile = layout === "page";
  const pm = c.profile;
  const pmId = pm?.id ?? c.active?.pm?.id ?? null;

  function closePanel() {
    guard(() => {
      if (mobile) {
        if (pm === null) onCloseMobile();
        else onBack();
        return;
      }
      c.toggleRail(false);
      if (route?.view === "conversation") return;
      if (c.active === null) c.routerSummary.onSelect();
      else navigate({ view: "conversation", id: c.active.id, ...routeDeviceOf(current.key) });
    });
  }

  function selectTab(next: WorkPanelTab) {
    guard(() => {
      if (next === "info") {
        if (pmId !== null && pm === null) c.openProfile(pmId);
      } else if (mobile && pm !== null) {
        onSwitchMobileTab(next);
      } else {
        c.setWorkTab(next);
        if (!mobile) {
          c.toggleRail(true);
          if (route?.view !== "conversation" && c.active !== null) {
            navigate({ view: "conversation", id: c.active.id, ...routeDeviceOf(current.key) });
          }
        }
      }
    });
  }

  const work = useWorkAccess();
  const { openAsk: focusAsk, openWorkerConversation, toggleRail } = c;
  const openAsk = useCallback((id: number) => {
    if (layout === "page") onCloseMobile();
    if (layout === "sheet") {
      if (work?.visit.target.view === "original") work.reveal?.();
      toggleRail(false);
    }
    focusAsk(id);
  }, [layout, onCloseMobile, toggleRail, focusAsk, work]);
  const { open: openRouterCard } = c.routerCard;
  const openRouter = useCallback((card: string) => guard(() => openRouterCard(card)), [guard, openRouterCard]);
  const openWorker = useCallback(
    (id: number) => guard(() => {
      if (!mobile) toggleRail(true);
      openWorkerConversation(id);
    }),
    [guard, mobile, toggleRail, openWorkerConversation],
  );

  const page = c.profilePage;
  const routeKey = `${route ? routeHash(route) : ""}/${current.key}/${c.active?.id ?? ""}`;
  const readOnly = isReadOnly(current.status);

  if (!mobile && pm === null) {
    return (
      <WorkOverview
        layout={layout === "sheet" ? "sheet" : "side"}
        pmId={pmId}
        routeKey={routeKey}
        graphs={c.railGraphs}
        workers={c.railWorkers}
        waiting={c.railWaiting}
        readOnly={readOnly}
        onClose={closePanel}
        onOpenWorker={openWorker}
        {...(onOpenGraphWorker !== undefined ? { onOpenGraphWorker } : {})}
        onOpenAsk={openAsk}
        onOpenRouter={openRouter}
        onNeedWorkers={c.ensureWorkers}
      />
    );
  }

  // On desktop the profile replaces the work list only while it shows, so closing it brings back whatever the panel was.
  const closeProfile = mobile ? closePanel : () => guard(() => {
    if (c.active === null) c.routerSummary.onSelect();
    else navigate({ view: "conversation", id: c.active.id, ...routeDeviceOf(current.key) });
  });
  const info = pm === null ? undefined : {
    label: `${pm.name}'s settings`,
    // Desktop and phone share this tree so a draft in the profile survives a window resize across the layouts.
    body: renderInfoTab(model, c, pm, closeProfile, openFiles, openWorker, guard),
    detailHeader: page === null ? (mobile ? undefined : (
      <WorkPanelDetailHeader
        title={<h1 className="type-panel-title truncate text-foreground">Profile</h1>}
        backLabel="Back"
        onClose={closeProfile}
        closeLabel="Close profile"
      />
    )) : (
      <WorkPanelDetailHeader
        title={<h1 className="type-panel-title truncate text-foreground">{infoPageTitle(page)}</h1>}
        backLabel={mobile ? "Back to Info" : "Back to profile"}
        onBack={() => guard(() => c.openProfile(pm.id))}
        {...(mobile ? {} : { onClose: closeProfile, closeLabel: "Close profile" })}
      />
    ),
  };

  return (
    <WorkPanelTabsSheet
      layout={layout}
      readOnly={readOnly}
      tab={pm === null ? c.workTab : "info"}
      pmId={pmId}
      routeKey={routeKey}
      graphs={c.railGraphs}
      workers={c.railWorkers}
      asks={c.railAsks}
      waiting={c.railWaiting}
      onOpenRouter={openRouter}
      onSelectTab={selectTab}
      onClose={closePanel}
      {...(mobile ? { onBack: closePanel, backLabel: "Back to conversation" } : {})}
      onOpenWorker={openWorker}
      {...(onOpenGraphWorker !== undefined ? { onOpenGraphWorker } : {})}
      onOpenAsk={openAsk}
      onNeedWorkers={c.ensureWorkers}
      info={info}
    />
  );
}

function workerBackLabel({ sideChat, mobile, origin, railOpen, pmName }: {
  sideChat: boolean;
  mobile: boolean;
  origin: ShellModel["navigation"]["previousPage"];
  railOpen: boolean;
  pmName: string | null;
}): string {
  if (sideChat && (mobile || origin?.view === "worker")) return "Back to previous panel";
  if (mobile) return "Back";
  if (origin?.view === "router") return "Back to Router";
  if (origin?.view === "worker") return "Back";
  if (origin?.view === "files") return "Back to files";
  if (origin?.view === "profile") return "Back to profile";
  if (railOpen) return "Back to work";
  return pmName === null ? "Back" : `Back to ${pmName}`;
}

export function WorkerWorkPanel({
  model,
  content: c,
  layout,
  notices,
  onBack,
  isCurrent,
  workerId,
}: Pick<WorkPanelShellProps, "model" | "content" | "layout" | "onBack"> & {
  notices: React.ReactNode;
  isCurrent: () => boolean;
  workerId: number;
}) {
  const { state, hub, current, navigate } = model;
  const mobile = layout === "page";
  const meta = c.railWorkers.find((w) => w.conversationId === workerId);
  const workerEntityId = meta?.workerId ?? c.workerView?.workerId ?? c.workerLine?.workerId ?? null;
  const bound = findBoundTaskNode(c.railGraphs, workerEntityId);
  const session = sessionOf(state, workerId);
  const title = c.workerView?.conversation.title ?? c.workerLine?.title ?? "Worker";
  const ended = workerPhaseOf(state, workerId) === "ended";
  const end = useMutation({ mutationFn: () => hub.client.postEndWorker(workerId) }, useHubQueryClient());
  const sideChat = (c.workerView?.workerKind ?? meta?.workerKind) === "side_chat";
  const access = useWorkAccess();
  const lookup = useWorkPage(access, !mobile && workerEntityId && !sideChat && !bound ?
    { window: "workers", search: "#" + workerEntityId } : null);
  const worker = lookup.first?.kind === "workers" ? lookup.first.items.find(w => w.conversationId === workerId) : undefined;
  const branch = c.workerView?.workerBranch ?? meta?.branch ?? c.workerLine?.branch ?? null;
  // Back leaves the panel as it was before the Worker opened; Close also closes the work panel.
  const origin = mobile ? null : model.navigation.previousPage;
  const parent = c.active?.pm && c.active.pm.archivedAt == null
    ? { view: "conversation", id: c.active.id, ...routeDeviceOf(current.key) } as const : { view: "router" } as const;
  function exit() {
    if (!model.navigation.backToPreviousPage()) model.replace(parent);
  }
  function close() {
    c.toggleRail(false);
    navigate(parent);
  }

  return (
    <WorkerFacts.Provider value={worker ?? (access && !bound && !sideChat ? null : undefined)}><WorkPanel
      layout={layout}
      label={title}
      header={
        <WorkerHeaderSlot
          mobile={mobile}
          title={title}
          workerId={workerEntityId}
          meta={meta}
          boundNode={bound?.node}
          graphStatus={bound?.graphStatus}
          session={session}
          ended={ended}
          createdAt={c.workerView?.conversation.createdAt ?? null}
          endedAt={c.workerView?.workerLine?.endedAt ?? null}
          branch={branch}
          workerWorkspace={sideChat ? "main" : c.workerView?.workerWorkspace}
          sideChatPm={sideChat ? c.workerPmEntry?.name ?? "PM" : undefined}
          workerReadonly={sideChat || c.workerLine?.readonly === true}
          readOnly={isReadOnly(current.status)}
          backLabel={workerBackLabel({ sideChat, mobile, origin, railOpen: c.railOpen, pmName: c.workerPmEntry?.name ?? null })}
          onBack={mobile && !sideChat ? onBack : exit}
          {...(mobile ? {} : { onClose: close })}
          onStop={() => void hub.stop(workerId)}
          onEnd={() => end.mutate()}
        />
      }
    >
      <PanelBody mode="edge">
        {!mobile && !ended && end.isError && (
          <div role="alert" className="panel-col-pad py-2 type-row wrap-anywhere text-danger">Couldn’t end Worker. {webErrorText(end.error).text}</div>
        )}
        {sideChat && !ended && !isReadOnly(current.status) && (
          <SideChatActionBar key={workerId} conversationId={workerId} pmName={c.workerPmEntry?.name ?? "PM"}
            onCloseWithoutSending={() => hub.client.postEndWorker(workerId)} onExited={() => { if (isCurrent()) exit(); }} />
        )}
        <WorkerPane model={model} content={c} mobile={mobile} notices={notices} workerId={workerId}
          top={lookup.failed && <div role="alert" className="flex items-center justify-between gap-2 py-2 type-row">
            Couldn’t load Worker records
            <Button variant="ghost" size="sm" onClick={lookup.retry}>Retry</Button>
          </div>} />
      </PanelBody>
    </WorkPanel></WorkerFacts.Provider>
  );
}
