import { SideChatDraftPanel } from "./components/SideChatDraftPane.tsx";
import type { SideChatNavigation } from "./use-side-chat.ts";
import { useCallback, useMemo, type ReactNode } from "react";
import type { HealthEntry } from "../shared/index.ts";
import { Conversation } from "./components/Conversation.tsx";
import { ProjectList } from "./components/ProjectList.tsx";
import { PmWorkPanel, WorkerWorkPanel, type ShellContent, type ShellModel } from "./components/WorkPanelShell.tsx";
import { RouterTopBar } from "./components/RouterTopBar.tsx";
import { Notices } from "./components/Notices.tsx";
import { RouterWorkbench } from "./components/RouterWorkbench.tsx";
import { openSideChatsOfPm } from "./side-chat-selectors.ts";
import { isReadOnly } from "./devices.ts";
import { AccentScope } from "./lib/accent-scope.tsx";
import { failingHealthForConversation, pendingOf, visibleSessionOf } from "./selectors.ts";
import { railComputerKeyOrFallback } from "./shell-actions.ts";
import { ROUTER_DRAFT_KEY } from "./shell-model.ts";
import { Surface } from "./shell-surfaces.tsx";
import { surfaceSetOf } from "./surface-set.ts";
import { useUnsavedGuard } from "./unsaved-guard.tsx";
import type { WorkPanelTab } from "./work-panel-model.ts";
import { Loader2 } from "./ui/icons.ts";

interface SurfaceChrome {
  hidePanel: () => void;
  openFiles: (id?: number) => void;
  leading: ReactNode;
  panelToggle: ReactNode;
  toolbar: ReactNode;
  onSelectProject: ShellContent["select"];
  onCloseList: (() => void) | undefined;
  panelLayout: "side" | "sheet" | "page";
  onBack: () => void;
  onWorkerBack: () => void;
  onCloseMobile: () => void;
  onSwitchMobileTab: (tab: Exclude<WorkPanelTab, "info">) => void;
  onOpenGraphWorker: (id: number) => void;
}

interface WorkbenchSurfacesProps {
  model: ShellModel;
  content: ShellContent;
  mobile: boolean;
  chrome: SurfaceChrome;
  sideChat: SideChatNavigation;
  onManageLocalProviders: () => void;
  onManageCurrentProviders: () => void;
}

export function FullPage({
  title,
  lines = [],
  titleTip,
  busy = false,
  action,
  testId,
}: {
  title: string;
  lines?: readonly string[];
  titleTip?: string;
  busy?: boolean;
  action?: React.ReactNode;
  testId?: string;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center px-6 text-center" data-testid={testId}>
      <div className="flex max-w-88 flex-col items-center gap-2">
        {busy ? (
          <>
            <Loader2 className="size-pixel text-muted-foreground" aria-hidden="true" />
            <p className="text-minor text-muted-foreground">{title}</p>
          </>
        ) : (
          <h1 title={titleTip} className="text-title leading-snug font-semibold">
            {title}
          </h1>
        )}
        {lines.map((line) => (
          <p key={line} className="text-minor leading-relaxed text-muted-foreground">
            {line}
          </p>
        ))}
        {action && <div className="mt-2">{action}</div>}
      </div>
    </div>
  );
}

function DeviceWaiting({ connecting, name }: { connecting: boolean; name: string }) {
  return (
    <>
      <header data-window-drag className="flex h-11 shrink-0 items-center px-3" />
      {connecting ? (
        <FullPage busy title="Loading…" />
      ) : (
        <FullPage title="Not connected to this computer yet" lines={[`Check that the daemon is running on ${name}`]} />
      )}
    </>
  );
}

function ConversationPane({
  model,
  content: c,
  mobile,
  leading,
  panelToggle,
  toolbar,
  notices,
  onManageCurrentProviders,
  sideChat,
}: {
  model: ShellModel;
  content: ShellContent;
  mobile: boolean;
  sideChat: SideChatNavigation;
  leading?: React.ReactNode;
  panelToggle?: React.ReactNode;
  toolbar?: React.ReactNode;
  notices: React.ReactNode;
  onManageCurrentProviders: () => void;
}) {
  const { state, hub, current } = model;
  const { guard } = useUnsavedGuard();
  const { openExisting } = sideChat;
  const { openProfile: openPmProfile, openWorkerConversation } = c;
  const actions = useMemo(() => ({
    ...c.actions,
    onOpenWorker: (id: number) => guard(() => openWorkerConversation(id)),
  }), [c.actions, openWorkerConversation, guard]);
  const selectChat = useCallback((id: number) => guard(() => openExisting(id)), [guard, openExisting]);
  const openProfile = useCallback(
    (pmId: number, page?: Parameters<typeof openPmProfile>[1]) => guard(() => openPmProfile(pmId, page)),
    [guard, openPmProfile],
  );
  if (state.phase !== "ready") return <DeviceWaiting connecting={current.status === "connecting"} name={current.info.name} />;
  if (c.active && c.view) {
    return (
      <Conversation
        streams={hub.streams}
        autoFocus={!mobile && model.route?.view !== "files"}
        mobile={mobile}
        leading={leading}
        key={c.keyOf(c.active.id)}
        onSideChatDraft={sideChat.open}
        sideChatActive={sideChat.draft !== null}
        onMobileMove={mobile ? sideChat.move : undefined}
        openSideChats={c.active.pm ? openSideChatsOfPm(state, c.active.pm.id) : undefined}
        onOpenSideChat={selectChat}
        entry={c.active}
        view={c.view}
        pending={pendingOf(state, c.active.id)}
        session={visibleSessionOf(state, c.active.id)}
        older={state.older[c.active.id]}
        draft={c.drafts.of(c.keyOf(c.active.id))}
        staging={c.staging.of(c.keyOf(c.active.id))}
        panelToggle={panelToggle}
        toolbar={toolbar}
        top={null}
        notices={notices}
        onSend={c.send}
        onRetry={hub.retrySend}
        onStop={hub.stop}
        onRewind={hub.rewind}
        onLoadOlder={c.handleLoadOlder}
        actions={actions}
        focus={c.focus}
        onFocusDone={c.clearFocus}
        onOpenProfile={openProfile}
        onManageProviders={onManageCurrentProviders}
        defaultFallback={state.fallback}
        personaRev={c.active.pm ? (state.personaRev[c.active.pm.id] ?? 0) : 0}
        link={c.link}
      />
    );
  }
  return (
    <>
      {leading}
      {notices}
      <div className="flex flex-1 items-center justify-center text-minor text-muted-foreground">{emptyMainText(model.route, c.workerLoading)}</div>
    </>
  );
}

function emptyMainText(route: ShellModel["route"], workerLoading: boolean): string {
  if (route?.view !== "worker") return "No conversations yet";
  return workerLoading ? "Finding this Worker's project manager…" : "No project manager to message for this Worker";
}

function useNotices(model: ShellModel, c: ShellContent, id: number | null, onManageProviders: () => void) {
  const health = failingHealthForConversation(model.state, id);
  const { reconnecting, offline } = c;
  const { listFailed } = model.fleet;
  const readOnly = isReadOnly(model.current.status);
  const onDismissHealth = useCallback((entry: HealthEntry) => model.hub.dismissHealth(entry), [model.hub]);
  return useMemo(
    () => <Notices {...{ health, reconnecting, offline, readOnly, listFailed, onManageProviders, onDismissHealth }} />,
    [health, reconnecting, offline, readOnly, listFailed, onManageProviders, onDismissHealth],
  );
}

export function WorkbenchSurfaces({ model, content: c, mobile, chrome, sideChat, onManageLocalProviders, onManageCurrentProviders }: WorkbenchSurfacesProps) {
  const { current, fleet, navigation, state } = model;
  const { guard } = useUnsavedGuard();
  const { nav } = navigation;
  const routerNotices = useNotices(model, c, null, onManageCurrentProviders);
  const pmNotices = useNotices(model, c, c.activeId, onManageCurrentProviders);
  const workerNotices = useNotices(model, c, c.openWorker, onManageCurrentProviders);
  const computer = railComputerKeyOrFallback(current.key, fleet.devices);
  const listComputer = useMemo(
    () => ({ key: computer.key, name: computer.info.name, status: computer.status }),
    [computer.key, computer.info.name, computer.status],
  );
  const pmId = c.profile?.id ?? c.active?.pm?.id;
  const conversationKey = c.activeId === null ? current.key : c.keyOf(c.activeId);
  const panelKey = pmId === undefined ? null : `${current.key}:${pmId}`;
  // Remount on departure to the desktop overview even if Activity defers rendering it.
  const panelKind = mobile || c.profile ? "tabs" : "overview";
  const workerKey = c.openWorker === null ? null : c.keyOf(c.openWorker);
  const set = useMemo(
    () => surfaceSetOf({ nav, conversationKey, panelKey, workerKey }),
    [nav, conversationKey, panelKey, workerKey],
  );
  const color = c.active?.look.color ?? null;
  const cancelDraft = () => {
    sideChat.discard();
    if (!mobile) document.querySelector<HTMLButtonElement>(".side-chat-trigger")?.focus({ preventScroll: true });
  };
  const { openSettingsSection, openManageProviders, selectComputer, openDeviceConversation, openDeviceWorker } = c;
  const routerHostKey = c.routerHost.key;
  const openRouterProviders = useCallback(
    () => (routerHostKey === "" ? onManageLocalProviders() : openManageProviders(routerHostKey)),
    [routerHostKey, onManageLocalProviders, openManageProviders],
  );
  const openRouterCapabilities = useCallback(
    () => openSettingsSection("capabilities", undefined, "router"),
    [openSettingsSection],
  );
  const routerOnSelect = c.routerSummary.onSelect;
  const guardedExpand = useCallback(() => guard(routerOnSelect), [guard, routerOnSelect]);
  const guardedOpenDeviceConversation = useCallback<ShellContent["openDeviceConversation"]>(
    (deviceKey, conversationId) => guard(() => openDeviceConversation(deviceKey, conversationId)),
    [guard, openDeviceConversation],
  );
  const guardedOpenDeviceWorker = useCallback<ShellContent["openDeviceWorker"]>(
    (deviceKey, conversationId) => guard(() => openDeviceWorker(deviceKey, conversationId)),
    [guard, openDeviceWorker],
  );
  const listSwitcher = useMemo(() => ({
    computers: c.railComputers,
    onSelectComputer: (key: Parameters<typeof selectComputer>[0]) => guard(() => selectComputer(key)),
    onManageComputers: () => openSettingsSection("computers"),
  }), [c.railComputers, guard, selectComputer, openSettingsSection]);
  return (
    <>
      <Surface id="topbar">
        <RouterTopBar
          hidden={c.routerActive}
          devices={fleet.devices}
          routerHost={c.routerHost}
          selfId={fleet.selfId}
          lookOf={c.routerView.lookOf}
          working={c.routerSummary.working}
          routerDraft={c.drafts.of(ROUTER_DRAFT_KEY)}
          clientForDevice={c.clientForDevice}
          storeForDevice={c.storeForDevice}
          onExpand={guardedExpand}
          onOpenConversation={guardedOpenDeviceConversation}
          onOpenWorker={guardedOpenDeviceWorker}
        />
      </Surface>
      <Surface id="list">
        <ProjectList
          {...(mobile ? { layout: "page", switcher: listSwitcher } : { layout: "column" })}
          computer={listComputer}
          entries={c.listEntries}
          active={c.sidebarActiveRef}
          activeWorking={c.sidebarActiveRef !== null && c.sidebarActiveRef.device === current.key && (visibleSessionOf(state, c.sidebarActiveRef.id)?.activity ?? "idle") !== "idle"}
          waiting={c.reminders.waiting}
          asking={c.reminders.asking}
          readOnly={isReadOnly(current.status)}
          onClose={chrome.onCloseList}
          onSelect={chrome.onSelectProject}
          onNewPm={c.openNewPm}
          onTogglePin={c.togglePin}
        />
      </Surface>
      {set.router && (
        <Surface id="router">
          <RouterWorkbench
            toolbar={null}
            notices={routerNotices}
            view={c.routerView}
            devices={fleet.devices}
            routerHost={c.routerHost}
            selfId={fleet.selfId}
            draft={c.drafts.of(ROUTER_DRAFT_KEY)}
            staging={c.staging.of(ROUTER_DRAFT_KEY)}
            clientForDevice={c.clientForDevice}
            storeForDevice={c.storeForDevice}
            onOpenConversation={guardedOpenDeviceConversation}
            onOpenWorker={guardedOpenDeviceWorker}
            onManageProviders={openRouterProviders}
            onOpenRouterCapabilities={openRouterCapabilities}
          />
        </Surface>
      )}
      {!c.routerActive && set.conversation !== null && (
        <Surface id="conversation" key={set.conversation}>
          <AccentScope color={color}>
            <main className={`chat-main flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${mobile ? "bg-background" : ""}`}>
              <ConversationPane
                model={model}
                content={c}
                mobile={mobile}
                sideChat={sideChat}
                leading={chrome.leading}
                panelToggle={chrome.panelToggle}
                toolbar={chrome.toolbar}
                notices={pmNotices}
                onManageCurrentProviders={onManageCurrentProviders}
              />
            </main>
          </AccentScope>
        </Surface>
      )}
      {state.phase === "ready" && set.panel !== null && (
        <Surface id="panel" key={`${set.panel}:${panelKind}`} keepActive={!!sideChat.draft && c.profile !== null}>
          <AccentScope color={color}>
            <PmWorkPanel model={model} content={c} layout={chrome.panelLayout} {...chrome} />
          </AccentScope>
        </Surface>
      )}
      {state.phase === "ready" && sideChat.draft && sideChat.staging && c.active && (
        <Surface id="draft" key={`draft:${set.panel}`}>
          <AccentScope color={color}>
            <SideChatDraftPanel view={sideChat.draft} staging={sideChat.staging} backToPreview={sideChat.backToPreview} pmName={c.active.name} look={c.active.look} mobile={mobile} layout={chrome.panelLayout}
              onBack={cancelDraft} onClose={mobile ? undefined : chrome.hidePanel} send={sideChat.send} link={c.link} />
          </AccentScope>
        </Surface>
      )}
      {state.phase === "ready" && set.worker !== null && c.openWorker !== null && (
        <Surface id="worker" key={set.worker}>
          <AccentScope color={color}>
            <WorkerWorkPanel
              model={model}
              content={c}
              layout={chrome.panelLayout}
              notices={workerNotices}
              onBack={chrome.onWorkerBack}
              isCurrent={sideChat.isCurrent}
              workerId={c.openWorker}
            />
          </AccentScope>
        </Surface>
      )}
    </>
  );
}
