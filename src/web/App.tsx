import { FilePreviewHostProvider, useWorkPanelPreview } from "./file-preview-host.tsx";
import { WorkPanelFilePreview } from "./components/WorkPanelFilePreview.tsx";
import { ProjectFilesPanel } from "./components/ProjectFilesPanel.tsx";
import { cn } from "./lib/utils.ts";
import { routeHash } from "./route.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { pickableVendorCatalogs } from "../shared/index.ts";
import type { HubClient } from "./client.ts";
import { AppRail } from "./components/AppRail.tsx";
import { CapabilityProjects } from "./components/CapabilitiesSettings.tsx";
import { NewPmDialog } from "./components/NewPmDialog.tsx";
import { SettingsDialog } from "./components/SettingsDialog.tsx";
import { WorkPanelToggle } from "./components/WorkPanel.tsx";
import type { ShellContent, ShellModel } from "./components/WorkPanelShell.tsx";
import { useComputerRename, useRelayDraft, type ComputerRenameApi } from "./settings-drafts.ts";
import { Surface, SurfaceOutlet, SurfaceScope } from "./shell-surfaces.tsx";
import { settingsBodies, WorkbenchSettings } from "./WorkbenchSettings.tsx";
import { FullPage, WorkbenchSurfaces } from "./WorkbenchSurfaces.tsx";
import { dialogTabOf, sectionForDialogTab } from "./workbench-nav.ts";
import { DeviceScope, FleetLooks } from "./device-scope.tsx";
import { LOCAL_DEVICE, routeDeviceOf } from "./devices.ts";
import { errorTitle } from "./format.ts";
import { HEADER_ICON, HEADER_TOOL_CLASS, SHELL_CHAT_MIN_REM, SHELL_EXPANDED_GRAPH_CHAT_REM, SHELL_LIST_REM, SHELL_PANEL_REM } from "./limits.ts";
import { mobileBack } from "./mobile/back.ts";
import { MobileShell } from "./mobile/MobileShell.tsx";
import { TabBar, mobileTabOf, type MobileTab } from "./mobile/TabBar.tsx";
import { ModelCatalogProvider, useServerModelCatalogs } from "./models.tsx";
import { usePaneWidths } from "./pane-widths.ts";
import { quotaMeterOf } from "./rail-model.ts";
import { useResourcesAttention } from "./resources-model.ts";
import { quotaUsage } from "./selectors.ts";
import { useNativeWindowMinSizeSync } from "./desktop-window-bridge.ts";
import { desktopPanePresentationOf, nativeWindowMinSizePx, useDesktopShellFloor, useDesktopViewportFit, useMobileShell, type DesktopPanePresentation } from "./shell-layout.ts";
import { useSideChatNavigation } from "./use-side-chat.ts";
import { workPanelOf } from "./side-panel.ts";
import { useShellModel } from "./shell-model.ts";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogContent } from "./ui/dialog.tsx";
import { ArrowLeft, Folder, PanelLeftOpen } from "./ui/icons.ts";
import { Pane, PaneGroup, PaneHandle } from "./ui/resizable.tsx";
import { useUpdateReminder } from "./update-model.ts";
import { UnsavedGuardProvider, useUnsavedGuard } from "./unsaved-guard.tsx";
import { useAutoHideScrollbars } from "./useAutoHideScrollbars.ts";

const SIGN_IN_ON_COMPUTER = "On a computer, open the sign-in link printed in the terminal at startup";
const SIGN_IN_ON_PHONE = "On a phone, scan the code under Settings → Security & Access → Sign in on another device on a signed-in computer";
const NO_SESSION_QUOTA: ReturnType<typeof quotaUsage> = [];

function gatePage({ local, route, routedDevice, fleet }: ShellModel, mobile: boolean): React.ReactNode {
  if (local.state.phase === "loading" || (route?.device !== undefined && routedDevice === undefined && !fleet.listed)) {
    return <FullPage busy title="Loading…" />;
  }
  if (local.state.phase === "unauthorized") {
    return (
      <FullPage
        testId="unauthenticated"
        title="Not signed in"
        lines={mobile ? [SIGN_IN_ON_PHONE, SIGN_IN_ON_COMPUTER] : [SIGN_IN_ON_COMPUTER, SIGN_IN_ON_PHONE]}
      />
    );
  }
  if (local.state.phase === "error") {
    const error = local.state.loadError;
    return (
      <FullPage
        title={error?.text ?? "Can't reach the daemon"}
        titleTip={error ? errorTitle(error) : undefined}
        lines={error?.hint ? [error.hint] : []}
        action={<Button size="sm" onClick={() => void fleet.hub(LOCAL_DEVICE).reload()}>Retry</Button>}
      />
    );
  }
  return null;
}

interface LayoutProps {
  model: ShellModel;
  content: ShellContent;
  quota: ReturnType<typeof quotaUsage>;
  panel: "panel" | "worker" | "files" | "preview" | null;
  rename: ComputerRenameApi;
}

function DesktopWorkbench({
  model: { current, state, navigation },
  content: c,
  quota,
  panel,
  rename,
  panes,
  expandedGraph,
}: LayoutProps & { panes: DesktopPanePresentation; expandedGraph: boolean }) {
  const { widths, commit, reset } = usePaneWidths((s) => s);
  const { guard } = useUnsavedGuard();
  const { selectComputer } = c;
  const guardedRouter = useMemo(
    () => ({ ...c.routerSummary, onSelect: () => guard(c.routerSummary.onSelect) }),
    [c.routerSummary, guard],
  );
  const guardedSelectComputer = useCallback(
    (key: Parameters<typeof selectComputer>[0]) => guard(() => selectComputer(key)),
    [selectComputer, guard],
  );
  const meter = useMemo(() => quotaMeterOf(quota), [quota]);
  const settings = navigation.nav.settings;
  const tab = dialogTabOf(settings?.section, c.deviceSettings !== null);
  return (
    <div
      data-shell="desktop"
      data-graph-expanded={expandedGraph ? "true" : undefined}
      className="wood relative flex h-full w-full min-w-0 flex-col overflow-hidden"
    >
      <SurfaceOutlet id="topbar" />
      <div className="flex min-h-0 min-w-0 flex-1">
        <AppRail
          router={guardedRouter}
          computers={c.railComputers}
          selectedComputer={c.routerActive ? null : current.key}
          meter={meter}
          quota={quota}
          quotaFetchable={state.server.currentQuota === true || c.quotaFetchable}
          quotaReady={state.phase === "ready"}
          onSelectComputer={guardedSelectComputer}
          onOpenSettings={() => c.openSettingsSection("scale")}
          settingsOpen={settings !== null}
          onOpenUpdates={() => c.openSettingsSection("updates")}
          onOpenAccount={() => c.openSettingsSection(c.accountTarget)}
        />
        <div className="shell-frame flex min-h-0 min-w-0 flex-1">
          {c.routerActive && panel === null ? (
            <main className="shell-group chat-main flex min-h-0 min-w-0 flex-1 flex-col bg-background">
              <SurfaceOutlet id="router" />
            </main>
          ) : !panes.showChatColumn && panel !== null ? (
            <div className="shell-sheet flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <SurfaceOutlet id={panel} />
            </div>
          ) : (
            <div className="shell-group flex min-h-0 min-w-0 flex-1">
              <PaneGroup id="shell-panes">
                {!c.routerActive && panes.showListColumn && <>
                  <Pane
                    key="list"
                    id="list"
                    defaultRem={widths.list}
                    minRem={SHELL_LIST_REM.min}
                    maxRem={SHELL_LIST_REM.max}
                    onCommit={(rem) => commit("list", rem)}
                  >
                    <SurfaceOutlet id="list" />
                  </Pane>
                  <PaneHandle seam="joint" label="Resize project list" onReset={() => reset("list")} />
                </>}
                <Pane
                  key="chat"
                  id="chat"
                  defaultRem={expandedGraph ? SHELL_EXPANDED_GRAPH_CHAT_REM.default : undefined}
                  minRem={panes.workPanelLayout === "sheet" ? 0 : expandedGraph ? SHELL_EXPANDED_GRAPH_CHAT_REM.min : SHELL_CHAT_MIN_REM}
                  maxRem={expandedGraph ? SHELL_EXPANDED_GRAPH_CHAT_REM.max : undefined}
                  className="shell-sheet shell-sheet-joined"
                >
                  <SurfaceOutlet id={c.routerActive ? "router" : "conversation"} />
                </Pane>
                {panel !== null && (
                  <PaneHandle
                    seam="gap"
                    label="Resize side panel"
                    onReset={() => {
                      if (!expandedGraph) reset("panel");
                    }}
                  />
                )}
                {panel !== null && (
                  <Pane
                    key="panel"
                    id="panel"
                    className="shell-sheet"
                    defaultRem={expandedGraph ? undefined : widths.panel}
                    minRem={SHELL_PANEL_REM.min}
                    maxRem={expandedGraph ? undefined : SHELL_PANEL_REM.max}
                    onCommit={expandedGraph ? undefined : (rem) => commit("panel", rem)}
                  >
                    <SurfaceOutlet id={panel} />
                  </Pane>
                )}
              </PaneGroup>
            </div>
          )}
        </div>
      </div>
      <SettingsDialog
        open={settings !== null}
        onOpenChange={(open) => { if (!open) navigation.closeSettings(); }}
        onSectionChange={(next) => navigation.showSettingsSection(sectionForDialogTab(next, settings?.section, c.deviceSettings !== null))}
        {...(tab === undefined ? {} : { section: tab })}
        notify={c.reminders.notify}
        devices={c.deviceSettings}
        rename={rename}
        bodies={settingsBodies}
      />
    </div>
  );
}

function MobileWorkbench({ model, content: c, panel }: Omit<LayoutProps, "quota" | "rename">) {
  const { route, navigation, replace } = model;
  const { guard } = useUnsavedGuard();
  const settings = navigation.nav.settings;
  const tab = panel === "preview" ? null : settings === null ? mobileTabOf(route) : settings.section === undefined ? "settings" : null;
  const updateWaiting = useUpdateReminder() !== null;
  const resources = useResourcesAttention();

  const selectTab = (next: MobileTab) => {
    if (next === "projects") guard(() => replace(null));
    else if (next === "router") guard(c.routerSummary.onSelect);
    else c.openSettings();
  };

  let body: React.ReactNode;
  if (settings !== null) {
    body = <SurfaceOutlet id="settings:mobile" />;
  } else if (panel !== null) {
    body = <SurfaceOutlet id={panel} />;
  } else if (route?.view === "router") {
    body = (
      <main className="chat-main flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
        <SurfaceOutlet id="router" />
      </main>
    );
  } else {
    body = <SurfaceOutlet id="conversation" />;
  }
  return (
    <MobileShell
      tabBar={tab === null ? undefined : (
        <TabBar active={tab} routerBadge={c.routerSummary.pendingCount} settingsAttention={updateWaiting || resources.attention} onSelect={selectTab} />
      )}
    >
      {settings === null && route === null ? <SurfaceOutlet id="list" /> : body}
    </MobileShell>
  );
}

function Workbench({
  model,
  content: c,
  mobile,
  quota,
  openLocalProviders,
  openCurrentProviders,
}: Omit<LayoutProps, "panel" | "rename"> & {
  mobile: boolean;
  openLocalProviders: () => void;
  openCurrentProviders: () => void;
}) {
  const { route, current, state, replace, navigate } = model;
  const { guard } = useUnsavedGuard();
  const rename = useComputerRename();
  const relayDraft = useRelayDraft();
  const settings = model.navigation.nav.settings;
  const computersDraftAlive =
    c.deviceSettings !== null && settings !== null && (!mobile || settings.section === "computers");
  useEffect(() => {
    if (!computersDraftAlive) {
      rename.finish();
      relayDraft.reset();
      return;
    }
    if (rename.rename !== null && !c.deviceSettings?.devices.some((device) => device.key === rename.rename?.deviceKey)) {
      rename.finish();
    }
  }, [computersDraftAlive, rename, relayDraft, c.deviceSettings]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const keepPanelOpen = useRef(false);
  useEffect(() => {
    if (keepPanelOpen.current) keepPanelOpen.current = false;
    else setDrawerOpen(false);
  }, [route, current.key]);
  const showMobileList = useCallback((routeChanges: boolean) => {
    if (!mobile) return;
    keepPanelOpen.current = routeChanges;
    setDrawerOpen(true);
  }, [mobile]);
  const location = (route ? routeHash(route) : "") + "/" + current.key + "/" + c.activeId;
  const returnLabel = route?.view === "worker" ? "Back to Worker" : route?.view === "files" ? "Back to files" :
    route?.view === "profile" || (!c.routerActive && (mobile ? drawerOpen : c.railOpen)) ? "Back to work panel" : null;
  const panelPreview = useWorkPanelPreview(location, returnLabel, c.staging.of);
  const sideChat = useSideChatNavigation(model, c, mobile ? drawerOpen : c.railOpen, showMobileList, panelPreview.restorePreview);
  const draftPreview = useWorkPanelPreview(sideChat.draft, "Back to side chat", key =>
    sideChat.staging?.conversationKey === key ? sideChat.staging : c.staging.of(key));
  const host = sideChat.draft ? draftPreview : panelPreview;
  const { activePreview, closePreview } = host;
  const [filesVisit, setFilesVisit] = useState<{ key: number; folderId: number | null }>({ key: 0, folderId: null });
  const activePmId = c.active?.pm?.archivedAt == null ? c.active?.pm?.id : undefined;
  const openFiles = useCallback((folderId?: number) => {
    if (activePmId === undefined) return;
    guard(() => {
      closePreview();
      setFilesVisit(visit => ({ key: visit.key + 1, folderId: folderId ?? null }));
      navigate({ view: "files", pmId: activePmId, ...routeDeviceOf(current.key) });
    });
  }, [activePmId, guard, closePreview, navigate, current.key]);
  const closeFiles = useCallback(() => {
    c.toggleRail(false);
    if (c.activeId !== null) navigate({ view: "conversation", id: c.activeId, ...routeDeviceOf(current.key) });
  }, [c.toggleRail, c.activeId, current.key, navigate]);
  const panelContent = workPanelOf({ route, open: c.railOpen, tab: c.workTab, preview: activePreview, sideChatDraft: sideChat.draft });
  const desktopPanel = !c.routerActive && state.phase === "ready" && panelContent !== null &&
    (panelContent.kind !== "info" || c.profile !== null);
  const mobilePanel = !c.routerActive && state.phase === "ready" && (
    route?.view === "profile" ? c.profile !== null : c.openWorker !== null || drawerOpen
  );
  const filesRoute = state.phase === "ready" && route?.view === "files" ? route : null;
  const filesPmId = filesRoute?.pmId ?? sideChat.filesPmId;
  const showPanel = sideChat.draft !== null || (mobile ? mobilePanel : desktopPanel);
  const panel = activePreview ? "preview" : filesRoute && !sideChat.draft ? "files" : showPanel ? (panelContent?.kind === "worker" ? "worker" : "panel") : null;
  const [graphExpanded, setGraphExpanded] = useState(false);
  const [expandedResetNonce, setExpandedResetNonce] = useState(0);
  const workerReturnPanelRef = useRef<number | null>(null);
  const [workerReturnToGraph, setWorkerReturnToGraph] = useState<number | null>(null);
  const resetExpandedGraph = useCallback(() => setExpandedResetNonce((n) => n + 1), []);
  useEffect(() => {
    setGraphExpanded(false);
    workerReturnPanelRef.current = null;
    setWorkerReturnToGraph(null);
  }, [current.key, c.activeId]);
  useEffect(() => {
    if (route?.view !== "worker") {
      workerReturnPanelRef.current = null;
      setWorkerReturnToGraph(null);
    }
  }, [route?.view]);
  const { openWorkerConversation } = c;
  const openGraphWorker = useCallback((id: number) => {
    guard(() => {
      if (mobile || graphExpanded) workerReturnPanelRef.current = id;
      setWorkerReturnToGraph(graphExpanded ? id : null);
      openWorkerConversation(id);
    });
  }, [guard, mobile, graphExpanded, openWorkerConversation]);
  const expandedGraph = graphExpanded && panel === "panel" && !mobile && !c.routerActive && sideChat.draft === null;

  const { remPx } = useDesktopShellFloor("chat-panel");
  const fit = useDesktopViewportFit(remPx);
  const panes = desktopPanePresentationOf(fit, panel !== null, expandedGraph);
  useNativeWindowMinSizeSync(nativeWindowMinSizePx(remPx), { enabled: !mobile });
  const panelLayout = mobile ? "page" : panes.workPanelLayout;
  const [listOpen, setListOpen] = useState(false);
  const listButton = useRef<HTMLButtonElement>(null);
  const canOpenList = !mobile && !c.routerActive && panes.showListToggle && panes.showChatColumn;
  useEffect(() => { setListOpen(false); }, [canOpenList, current.key, route, settings]);
  const closeList = useCallback(() => setListOpen(false), []);
  const selectFromList = useCallback<ShellContent["select"]>((ref) => {
    guard(() => {
      setListOpen(false);
      c.select(ref);
    });
  }, [guard, c.select]);

  const back = useCallback(() => {
    guard(() => {
      mobileBack(
        route?.view !== "conversation" && c.activeId !== null
          ? { view: "conversation", id: c.activeId, ...routeDeviceOf(current.key) } : null,
        replace,
      );
    });
  }, [guard, route?.view, c.activeId, current.key, replace]);

  const onWorkerBack = useCallback(() => {
    if (mobile && c.openWorker !== null && workerReturnPanelRef.current === c.openWorker) {
      workerReturnPanelRef.current = null;
      showMobileList(true);
    }
    back();
  }, [mobile, c.openWorker, showMobileList, back]);

  const { draft: sideDraft, discard } = sideChat;
  const toggleWorkPanel = useCallback(() => {
    if (activePreview) { closePreview(); return; }
    if (sideDraft) {
      panelPreview.closePreview();
      discard();
      c.toggleRail(false);
      setDrawerOpen(false);
      if (c.activeId !== null && route?.view !== "conversation") c.select({ device: current.key, id: c.activeId });
      return;
    }
    if (route?.view === "files") closeFiles();
    else if (mobile) {
      guard(() => setDrawerOpen((open) => !open));
    } else if (c.activeId !== null && desktopPanel && (route?.view === "worker" || route?.view === "profile")) {
      guard(() => {
        resetExpandedGraph();
        c.toggleRail(false);
        c.select({ device: current.key, id: c.activeId! });
      });
    } else {
      guard(() => {
        if (desktopPanel) resetExpandedGraph();
        c.toggleRail();
      });
    }
  }, [sideDraft, discard, panelPreview.closePreview, activePreview, closePreview, closeFiles, mobile, guard, c.activeId, c.toggleRail, c.select, desktopPanel, route?.view, current.key, resetExpandedGraph]);

  const leading = useMemo(() => mobile ? (
    <Button variant="slot" size="icon" className="shrink-0" aria-label="Back" onClick={back}>
      <ArrowLeft aria-hidden="true" />
    </Button>
  ) : canOpenList ? (
    <Button ref={listButton} variant="slot" size="icon" className="shrink-0" aria-label="Show project list" aria-haspopup="dialog" onClick={() => setListOpen(true)}>
      <PanelLeftOpen />
    </Button>
  ) : null, [mobile, back, canOpenList]);
  const closeMobilePanel = useCallback(() => setDrawerOpen(false), []);
  const panelOpen = sideDraft !== null || (mobile ? drawerOpen : desktopPanel);
  const hasFolders = activePmId !== undefined && !!c.active?.folders.length;
  const toolbar = useMemo(() => c.activeId === null || !hasFolders ? null : (
    <Button variant="ghost" size="icon-sm" className={cn(HEADER_TOOL_CLASS, "w-7 pointer-coarse:w-8")} title="Browse project files" aria-label="Browse project files" onClick={() => openFiles()}><Folder {...HEADER_ICON} /></Button>
  ), [openFiles, hasFolders, c.activeId]);
  const panelToggle = useMemo(() => c.activeId === null ? null : (
    <WorkPanelToggle open={panelOpen} attention={c.railAttention} look={c.look} onToggle={toggleWorkPanel} />
  ), [c.activeId, panelOpen, c.railAttention, c.look, toggleWorkPanel]);

  const { setCreating, created } = c;
  const handleCreatedPm = useCallback((device: string, conversationId: number) => {
    setCreating(false);
    guard(() => created(device, conversationId));
  }, [setCreating, created, guard]);

  return (
    <FilePreviewHostProvider value={host}><SurfaceScope>
      {activePreview && <Surface id="preview"><WorkPanelFilePreview preview={activePreview} layout={panelLayout} onBack={activePreview.returnLabel ? closePreview : undefined} onClose={closePreview} /></Surface>}
      {filesPmId !== null && <Surface id="files"><ProjectFilesPanel key={current.key + "/" + filesPmId + "/" + c.activeId + "/" + filesVisit.key} layout={panelLayout} deviceKey={current.key}
        pmId={filesPmId} folders={activePmId === filesPmId ? c.active?.folders ?? [] : []} initialFolderId={filesVisit.folderId} onClose={closeFiles} /></Surface>}
      {mobile
        ? <MobileWorkbench model={model} content={c} panel={panel} />
        : <DesktopWorkbench model={model} content={c} quota={quota} panel={panel} rename={rename} panes={panes} expandedGraph={expandedGraph} />}
      <NewPmDialog
        open={c.creating}
        devices={c.newPmDevices}
        defaultDevice={current.key}
        onOpenChange={c.setCreating}
        onCreated={handleCreatedPm}
        onManageProviders={c.openManageProviders}
      />
      {canOpenList && <Dialog open={listOpen} onOpenChange={setListOpen}>
        <DialogContent workspace="drawer" title="Project list" onCloseAutoFocus={(event) => {
          event.preventDefault();
          listButton.current?.focus();
        }}>
          <SurfaceOutlet id="list" />
        </DialogContent>
      </Dialog>}
      {(mobile || settings !== null) && (
        <FleetLooks lookOf={c.routerView.lookOf}>
          <WorkbenchSettings
            mobile={mobile}
            open={settings !== null}
            section={settings?.section}
            notify={c.reminders.notify}
            devices={c.deviceSettings}
            quota={quota}
            quotaReady={state.phase === "ready"}
            defaultProviderDevice={c.defaultProviderDevice}
            onOpen={c.openSettingsSection}
            onBack={model.navigation.settingsBack}
            onClose={model.navigation.closeSettings}
            rename={rename}
          />
        </FleetLooks>
      )}
      <WorkbenchSurfaces
        model={model}
        content={c}
        mobile={mobile}
        relayDraft={relayDraft}
        onManageLocalProviders={openLocalProviders}
        onManageCurrentProviders={openCurrentProviders}
        sideChat={sideChat}
        chrome={{
          hidePanel: toggleWorkPanel,
          leading,
          openFiles,
          panelToggle,
          toolbar,
          panelLayout,
          onSelectProject: selectFromList,
          onCloseList: listOpen && canOpenList ? closeList : undefined,
          onBack: back,
          onWorkerBack,
          onCloseMobile: closeMobilePanel,
          onExpandedGraphChange: setGraphExpanded,
          returnToTaskGraph: workerReturnToGraph !== null && workerReturnToGraph === c.openWorker,
          onOpenGraphWorker: openGraphWorker,
          onResetExpandedGraph: resetExpandedGraph,
          resetExpandedNonce: expandedResetNonce,
          onSwitchMobileTab: (tab) => {
            c.setWorkTab(tab);
            keepPanelOpen.current = true;
            setDrawerOpen(true);
            if (c.active !== null) navigate({ view: "conversation", id: c.active.id, ...routeDeviceOf(current.key) });
          },
        }}
      />
    </SurfaceScope></FilePreviewHostProvider>
  );
}

function FirstRunProviderCheck({ client, onDone }: { client: HubClient; onDone: (openProviders: boolean) => void }) {
  const catalogs = useServerModelCatalogs({ enabled: true, client });
  useEffect(() => {
    if (catalogs === undefined || catalogs.length === 0) return;
    onDone(pickableVendorCatalogs(catalogs).length === 0);
  }, [catalogs, onDone]);
  return null;
}

export function App() {
  useAutoHideScrollbars();
  const mobile = useMobileShell();
  const model = useShellModel({ mobile });
  const { qc, current, hub, state, content } = model;
  const openManageProvidersRef = content?.openManageProviders;
  const openCurrentProviders = useCallback(() => openManageProvidersRef?.(current.key), [openManageProvidersRef, current.key]);
  const openLocalProviders = useCallback(() => openManageProvidersRef?.(LOCAL_DEVICE), [openManageProvidersRef]);
  const gate = gatePage(model, mobile);
  if (gate !== null) {
    return (
      <div data-window-drag className="wood flex h-full w-full p-[var(--frame-inset)] pt-[var(--topbar-height)]">
        <div role={model.local.state.phase === "loading" ? "status" : "main"} className="shell-sheet flex min-h-0 min-w-0 flex-1 flex-col">{gate}</div>
      </div>
    );
  }
  if (content === null) return null;

  const quota = state.server.currentQuota === true ? NO_SESSION_QUOTA : quotaUsage(state);

  return (
    <QueryClientProvider client={qc}>
      <DeviceScope client={hub.client} server={state.server}>
        <ModelCatalogProvider>
          <CapabilityProjects pms={model.local.state.pms}>
            <div className="relative flex h-full">
              <UnsavedGuardProvider>
                <Workbench
                  model={model}
                  content={content}
                  mobile={mobile}
                  quota={quota}
                  openLocalProviders={openLocalProviders}
                  openCurrentProviders={openCurrentProviders}
                />
              </UnsavedGuardProvider>
              {content.firstRunCheck !== null && (
                <FirstRunProviderCheck client={content.firstRunCheck.client} onDone={content.firstRunCheck.onDone} />
              )}
            </div>
          </CapabilityProjects>
        </ModelCatalogProvider>
      </DeviceScope>
    </QueryClientProvider>
  );
}
