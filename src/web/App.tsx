import { WorkContext } from "./work-visit.ts";
import { FilePreviewHostProvider, useWorkPanelPreview } from "./file-preview-host.tsx";
import { WorkPanelFilePreview } from "./components/WorkPanelFilePreview.tsx";
import { ProjectFilesPanel } from "./components/ProjectFilesPanel.tsx";
import { usePanelVisits } from "./panel-visits.ts";
import { cn } from "./lib/utils.ts";
import { routeHash } from "./route.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { Activity, Suspense, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pickableVendorCatalogs } from "../shared/index.ts";
import { localClient, type HubClient } from "./client.ts";
import { Sidebar } from "./components/Sidebar.tsx";
import { PinNotice } from "./components/Notices.tsx";
import { SidebarFooter } from "./components/SidebarFooter.tsx";
import { NewPmDialog } from "./components/NewPmDialog.tsx";
import { SettingsDialog } from "./components/SettingsDialog.tsx";
import { WorkPanelToggle } from "./components/WorkPanel.tsx";
import type { ShellContent, ShellModel } from "./components/WorkPanelShell.tsx";
import { useComputersDrafts, type ComputerRenameApi } from "./settings-drafts.ts";
import { shellGateOf, SIGNED_OUT_TEST_ID, type ShellGate } from "./shell-gate.ts";
import { Surface, SurfaceOutlet, SurfaceScope } from "./shell-surfaces.tsx";
import { settingsBodies, WorkbenchSettings } from "./WorkbenchSettings.tsx";
import { FullPage, WorkbenchSurfaces } from "./WorkbenchSurfaces.tsx";
import { dialogTabOf, sectionForDialogTab } from "./workbench-nav.ts";
import { DeviceReadsProvider, WaitingProvider } from "./data-view.ts";
import { DeviceScope, FleetLooks } from "./device-scope.tsx";
import { LOCAL_DEVICE, routeDeviceOf } from "./devices.ts";
import { leaveNewDesktop, saveDesktopLook, useDesktopStart } from "./desktop-start.ts";
import { useDesktopSwitch, useLongWait, useUnsentCheck } from "./desktop-switch.ts";
import { ErrorBoundary } from "./error-boundary.ts";
import { HEADER_ICON, HEADER_TOOL_CLASS, SHELL_CHAT_MIN_REM, SHELL_LIST_REM, SHELL_PANEL_REM } from "./limits.ts";
import { mobileBack } from "./mobile/back.ts";
import { MobileShell } from "./mobile/MobileShell.tsx";
import { TabBar, mobileTabOf, type MobileTab } from "./mobile/TabBar.tsx";
import { ModelCatalogProvider, useServerModelCatalogs } from "./models.tsx";
import { usePaneWidths } from "./pane-widths.ts";
import { loadedOrReloading } from "./preload-recovery.ts";
import { quotaMeterOf } from "./rail-model.ts";
import { useResourcesAttention } from "./resources-model.ts";
import { quotaUsage } from "./selectors.ts";
import type { HubState } from "./state.ts";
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
import { useInputKind } from "./use-input-kind.ts";

const NO_SESSION_QUOTA: ReturnType<typeof quotaUsage> = [];

let nextViews: Promise<typeof import("./next/index.tsx")> | undefined;
// Awaited, since the build moves a then() on the import inside its own error handling, which hides a reload that is on its way.
const importNext = async () => loadedOrReloading(await import("./next/index.tsx"));
// Spelled out where it is used, since the build only drops the code behind it within one file.
const loadNext = import.meta.env.MODE === "desktop-progress" ? () => (nextViews ??= importNext()) : null;

function sessionQuotaOf(state: HubState): ReturnType<typeof quotaUsage> {
  return state.server.currentQuota === true ? NO_SESSION_QUOTA : quotaUsage(state);
}

function gatePage(gate: ShellGate): React.ReactNode {
  if (gate.kind === "loading") return <FullPage busy title="Loading…" />;
  if (gate.kind === "signed-out") return <FullPage testId={SIGNED_OUT_TEST_ID} title="Not signed in" lines={gate.lines} />;
  return (
    <FullPage
      title={gate.text}
      titleTip={gate.tip}
      lines={gate.hint ? [gate.hint] : []}
      action={<Button size="sm" onClick={gate.retry}>Retry</Button>}
    />
  );
}

interface LayoutProps {
  model: ShellModel;
  content: ShellContent;
  quota: ReturnType<typeof quotaUsage>;
  panel: "panel" | "worker" | "files" | "preview" | "draft" | null;
  rename: ComputerRenameApi;
}

function DesktopWorkbench({
  model: { local, navigation },
  content: c,
  panel,
  rename,
  panes,
}: LayoutProps & { panes: DesktopPanePresentation }) {
  const { widths, commit, reset } = usePaneWidths((s) => s);
  const settings = navigation.nav.settings;
  const tab = dialogTabOf(settings?.section, c.deviceSettings !== null);
  const compact = panes.workPanelLayout === "sheet";
  return (
    <div data-shell="desktop" className="shell-surface relative flex h-full w-full min-w-0 flex-col overflow-hidden">
      <div className="flex min-h-0 min-w-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1">
          {!panes.showChatColumn && panel !== null ? (
            <div className="shell-sheet flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <div aria-hidden="true" data-window-drag className="window-controls-space shrink-0" />
              <SurfaceOutlet id={panel} />
            </div>
          ) : (
            <div className="shell-group flex min-h-0 min-w-0 flex-1">
              <PaneGroup id="shell-panes">
                {panes.showListColumn && <>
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
                  minRem={compact ? 0 : SHELL_CHAT_MIN_REM}
                  className={cn("shell-sheet", !compact && !panes.showListColumn && "native-leading-pane")}
                >
                  {compact && <div aria-hidden="true" data-window-drag className="window-controls-space shrink-0" />}
                  {c.routerActive ? <main className="chat-main flex min-h-0 min-w-0 flex-1 flex-col"><SurfaceOutlet id="router" /></main> : <SurfaceOutlet id="conversation" />}
                </Pane>
                {panel !== null && (
                  <PaneHandle seam="gap" label="Resize side panel" onReset={() => reset("panel")} />
                )}
                {panel !== null && (
                  <Pane
                    key="panel"
                    id="panel"
                    className="shell-sheet"
                    defaultRem={widths.panel}
                    minRem={SHELL_PANEL_REM.min}
                    maxRem={SHELL_PANEL_REM.max}
                    onCommit={(rem) => commit("panel", rem)}
                  >
                    <SurfaceOutlet id={panel} />
                  </Pane>
                )}
              </PaneGroup>
            </div>
          )}
        </div>
      </div>
      <DeviceScope client={localClient} server={local.state.server}>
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
      </DeviceScope>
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
  const settings = model.navigation.nav.settings;
  const { rename, relayDraft } = useComputersDrafts(settings !== null && (!mobile || settings.section === "computers") ? c.deviceSettings : null);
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
  const location = model.navigation.nav.pageId + "/" + (route ? routeHash(route) : "") + "/" + current.key + "/" + c.activeId;
  const returnLabel = route?.view === "worker" ? "Back to Worker" : route?.view === "files" ? "Back to files" :
    route?.view === "profile" || (!c.routerActive && (mobile ? drawerOpen : c.railOpen)) ? "Back to work panel" : null;
  const panelPreview = useWorkPanelPreview(location, returnLabel);
  const sideChat = useSideChatNavigation(model, c, mobile ? drawerOpen : c.railOpen, panelPreview);
  const { draft: sideDraft, discard, draftPreview: reader, backToPreview } = sideChat;
  const draftPreview = useMemo(() => sideDraft || !reader.activePreview ? reader : {
    ...reader, activePreview: { ...reader.activePreview, returnLabel: backToPreview ? "Back to preview" : returnLabel },
  }, [reader, sideDraft, backToPreview, returnLabel]);
  const host = sideDraft || draftPreview.activePreview ? draftPreview : panelPreview;
  const { activePreview, closePreview } = host;
  const { open, files, remember, work } = usePanelVisits(model, c, panelPreview, mobile ? { drawerOpen, showMobileList } : null);
  const activePmId = c.active?.pm?.archivedAt == null ? c.active?.pm?.id : undefined;
  const openFiles = useCallback((folderId?: number) => {
    if (activePmId === undefined) return;
    guard(() => {
      discard();
      open(activePmId, folderId);
    });
  }, [activePmId, guard, discard, open]);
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
  const showingFiles = files !== null && route?.view === "files";
  const showPanel = mobile ? mobilePanel : desktopPanel;
  const panel = c.unresolvedProject ? null : activePreview ? "preview" : sideDraft ? "draft" : showingFiles ? "files" : showPanel ? (panelContent?.kind === "worker" ? "worker" : "panel") : null;
  const workerReturnPanelRef = useRef<number | null>(null);
  useEffect(() => {
    workerReturnPanelRef.current = null;
  }, [current.key, c.activeId]);
  useEffect(() => {
    if (route?.view !== "worker") workerReturnPanelRef.current = null;
  }, [route?.view]);
  const { openWorkerConversation } = c;
  const openGraphWorker = useCallback((id: number) => {
    guard(() => {
      if (mobile) workerReturnPanelRef.current = id;
      openWorkerConversation(id);
    });
  }, [guard, mobile, openWorkerConversation]);

  const { remPx } = useDesktopShellFloor("chat-panel");
  const fit = useDesktopViewportFit(remPx);
  const panes = desktopPanePresentationOf(fit, panel !== null);
  useNativeWindowMinSizeSync(nativeWindowMinSizePx(remPx), { enabled: !mobile });
  const panelLayout = mobile ? "page" : panes.workPanelLayout;
  const [listOpen, setListOpen] = useState(false);
  const listButton = useRef<HTMLButtonElement>(null);
  const canOpenList = !mobile && panes.showListToggle && panes.showChatColumn;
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

  const toggleWorkPanel = useCallback(() => {
    if (activePreview) { closePreview(); return; }
    if (sideDraft) {
      guard(() => {
        panelPreview.closePreview();
        discard();
        c.toggleRail(false);
        setDrawerOpen(false);
        if (c.activeId !== null && route?.view !== "conversation") c.select({ device: current.key, id: c.activeId });
      });
      return;
    }
    if (route?.view === "files" && (mobile || c.activeId === null)) closeFiles();
    else if (mobile) {
      guard(() => setDrawerOpen((open) => !open));
    } else if (c.activeId !== null && (route?.view === "files" || (desktopPanel && (route?.view === "worker" || route?.view === "profile")))) {
      // Files, a Worker, or the profile sits over the work panel; the toggle brings the work list back instead of closing.
      guard(() => {
        c.toggleRail(true);
        c.select({ device: current.key, id: c.activeId! });
      });
    } else {
      guard(() => { work?.reset(); c.toggleRail(); });
    }
  }, [work, sideDraft, discard, panelPreview.closePreview, activePreview, closePreview, closeFiles, mobile, guard, c.activeId, c.toggleRail, c.select, desktopPanel, route?.view, current.key]);

  const leading = useMemo(() => mobile ? (
    <Button variant="slot" size="icon" className="touch-slot shrink-0" aria-label="Back" onClick={back}>
      <ArrowLeft aria-hidden="true" />
    </Button>
  ) : canOpenList ? (
    <Button ref={listButton} variant="slot" size="icon" className={HEADER_TOOL_CLASS} aria-label="Show project list" aria-haspopup="dialog" onClick={() => setListOpen(true)}>
      <PanelLeftOpen />
    </Button>
  ) : null, [mobile, back, canOpenList]);
  const closeMobilePanel = useCallback(() => setDrawerOpen(false), []);
  const panelOpen = sideDraft !== null || (mobile ? drawerOpen : !!activePreview || (desktopPanel && panelContent?.kind === "tab"));
  const hasFolders = activePmId !== undefined && !!c.active?.folders.length;
  const toolbar = useMemo(() => c.activeId === null || !hasFolders ? null : (
    <Button variant="ghost" size="icon" className={HEADER_TOOL_CLASS} aria-expanded={route?.view === "files"} title="Browse project files" aria-label="Browse project files" onClick={() => openFiles()}><Folder {...HEADER_ICON} /></Button>
  ), [openFiles, hasFolders, c.activeId, route?.view]);
  const panelToggle = useMemo(() => c.activeId === null ? null : (
    <WorkPanelToggle open={panelOpen} attention={c.railAttention} onToggle={toggleWorkPanel} />
  ), [c.activeId, panelOpen, c.railAttention, toggleWorkPanel]);

  const { setCreating, created } = c;
  const handleCreatedPm = useCallback((device: string, conversationId: number) => {
    setCreating(false);
    guard(() => created(device, conversationId));
  }, [setCreating, created, guard]);

  return (
    <FilePreviewHostProvider value={host}><SurfaceScope>
      <Surface id="preview">
        {[panelPreview, draftPreview].map(({ activePreview: preview, closePreview: close }, index) => preview && (
          <Activity key={index} mode={preview === activePreview ? "visible" : "hidden"}>
            <WorkPanelFilePreview preview={preview} layout={panelLayout} onBack={preview.returnLabel ? close : undefined} onClose={close} />
          </Activity>
        ))}
      </Surface>
      {files && <Surface id="files"><ProjectFilesPanel key={files.key} layout={panelLayout} deviceKey={current.key}
        pmId={files.pmId} folders={files.folders} initial={files.initial} onLocationChange={remember} onClose={closeFiles} /></Surface>}
      {mobile
        ? <MobileWorkbench model={model} content={c} panel={panel} />
        : <DesktopWorkbench model={model} content={c} quota={quota} panel={panel} rename={rename} panes={panes} />}
      {!mobile && !(canOpenList && listOpen) && <PinNotice {...c.pins} />}
      {!mobile && <Surface id="list">
        <Sidebar model={model} content={c} onSelect={selectFromList} onClose={listOpen ? closeList : undefined}
          onRouter={() => guard(() => { closeList(); c.routerSummary.onSelect(); })}>
          {canOpenList && listOpen && <PinNotice {...c.pins} inline />}
          <SidebarFooter meter={quotaMeterOf(quota)} quota={quota}
            quotaFetchable={model.state.server.currentQuota === true || c.quotaFetchable}
            quotaReady={model.state.phase === "ready"} settingsOpen={settings !== null}
            onOpenAccount={() => { closeList(); c.openSettingsSection(c.accountTarget); }}
            onOpenSettings={() => { closeList(); c.openSettingsSection("scale"); }}
            onOpenUpdates={() => { closeList(); c.openSettingsSection("updates"); }} />
        </Sidebar>
      </Surface>}
      <NewPmDialog
        open={c.creating}
        devices={c.newPmDevices}
        defaultDevice={c.creationDevice}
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
            quota={mobile ? sessionQuotaOf(model.local.state) : undefined}
            quotaReady={model.local.state.phase === "ready"}
            device={c.settingsDevice}
            capabilityScope={c.settingsCapabilityScope}
            routerHost={c.routerHost}
            clientForDevice={c.clientForDevice}
            computers={c.settingsComputers}
            computerPms={c.computerPms}
            localServer={model.local.state.server}
            relayDraft={relayDraft}
            onOpen={c.openSettingsSection}
            onBack={model.navigation.settingsBack}
            onClose={model.navigation.closeSettings}
            rename={rename}
          />
        </FleetLooks>
      )}
      <WorkContext.Provider value={work}><WorkbenchSurfaces
        model={model}
        content={c}
        mobile={mobile}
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
          onBack: back,
          onWorkerBack,
          onCloseMobile: closeMobilePanel,
          onOpenGraphWorker: openGraphWorker,
          onSwitchMobileTab: (tab) => {
            c.setWorkTab(tab);
            keepPanelOpen.current = true;
            setDrawerOpen(true);
            if (c.active !== null) navigate({ view: "conversation", id: c.active.id, ...routeDeviceOf(current.key) });
          },
        }}
      />
    </WorkContext.Provider>
    </SurfaceScope></FilePreviewHostProvider>
  );
}

function FirstRunProviderCheck({ client, onDone }: { client: HubClient; onDone: (openProviders: boolean) => void }) {
  const catalogs = useServerModelCatalogs({ enabled: true, client });
  useEffect(() => {
    if (catalogs === undefined || catalogs.length === 0) return;
    if (catalogs.some((c) => c.probing === true) && pickableVendorCatalogs(catalogs).length === 0) return;
    onDone(pickableVendorCatalogs(catalogs).length === 0);
  }, [catalogs, onDone]);
  return null;
}

const LeaveNext = () => <Button size="sm" onClick={leaveNewDesktop}>Back to current desktop</Button>;

function NextLoading() {
  return <div data-window-drag className="min-h-0 flex-1"><FullPage busy title="Loading…" action={useLongWait() && <LeaveNext />} /></div>;
}

function NextFailed() {
  const { problem, switchTo } = useDesktopSwitch();
  return (
    <div data-window-drag className="min-h-0 flex-1">
      <FullPage
        title="The new desktop could not open"
        lines={problem === null ? [] : [problem]}
        action={<div className="flex gap-2">
          <LeaveNext />
          <Button size="sm" variant="ghost" onClick={() => switchTo("new")}>Try again</Button>
        </div>}
      />
    </div>
  );
}

/** Clears the choice as soon as it breaks, so a page that is loaded again by hand opens the current desktop. */
const forgetNext = () => void saveDesktopLook("legacy");

interface NewDesktopProps {
  model: ShellModel;
  gate: ShellGate | null;
}

function NextViews({ model, gate, load }: NewDesktopProps & { load: NonNullable<typeof loadNext> }) {
  const { DesktopDiscard, DesktopGate, DesktopHost } = use(load());
  return (
    <UnsavedGuardProvider confirm={({ open, onKeep, onDiscard }) => <DesktopDiscard open={open} onKeep={onKeep} onDiscard={onDiscard} />}>
      {gate ? <div data-window-drag data-testid={gate.kind === "signed-out" ? SIGNED_OUT_TEST_ID : undefined} className="flex min-h-0 flex-1 flex-col"><DesktopGate gate={gate} /></div> : model.content && <DesktopHost model={model} content={model.content} />}
    </UnsavedGuardProvider>
  );
}

function NewDesktop({ model, gate }: NewDesktopProps) {
  return loadNext && (
    <div className="shell-surface flex h-full w-full min-w-0 flex-col overflow-hidden">
      <ErrorBoundary onError={forgetNext} fallback={() => <UnsavedGuardProvider><NextFailed /></UnsavedGuardProvider>}>
        <Suspense fallback={<NextLoading />}>
          <NextViews model={model} gate={gate} load={loadNext} />
        </Suspense>
      </ErrorBoundary>
    </div>
  );
}

export function App() {
  useAutoHideScrollbars();
  useInputKind();
  const mobile = useMobileShell();
  useLayoutEffect(() => {
    if (mobile) return;
    const root = document.documentElement;
    const previous = root.lang;
    root.lang = "en";
    return () => { root.lang = previous; };
  }, [mobile]);
  const model = useShellModel({ mobile });
  const { qc, current, hub, state, content } = model;
  const openManageProvidersRef = content?.openManageProviders;
  const openCurrentProviders = useCallback(() => openManageProvidersRef?.(current.key), [openManageProvidersRef, current.key]);
  const openLocalProviders = useCallback(() => openManageProvidersRef?.(LOCAL_DEVICE), [openManageProvidersRef]);
  const isNew = useDesktopStart((start) => start.look === "new") && !mobile && loadNext !== null;
  useUnsentCheck(model.fleet.devices);
  const gate = shellGateOf(model, mobile);
  if (gate !== null) {
    return isNew ? <NewDesktop model={model} gate={gate} /> : (
      <div data-window-drag className="shell-surface flex h-full w-full">
        <div role={model.local.state.phase === "loading" ? "status" : "main"} className="shell-sheet flex min-h-0 min-w-0 flex-1 flex-col">{gatePage(gate)}</div>
      </div>
    );
  }
  if (content === null) return null;

  const quota = sessionQuotaOf(state);

  return (
    <QueryClientProvider client={qc}>
      <DeviceReadsProvider value={model.fleet.reads}><WaitingProvider value={model.fleet.waitingSource}>
        <DeviceScope client={hub.client} server={state.server}>
          <ModelCatalogProvider>
            <div className="relative flex h-full">
              {isNew ? <NewDesktop model={model} gate={null} /> : <UnsavedGuardProvider>
                <Workbench
                  model={model}
                  content={content}
                  mobile={mobile}
                  quota={quota}
                  openLocalProviders={openLocalProviders}
                  openCurrentProviders={openCurrentProviders}
                />
              </UnsavedGuardProvider>}
              {content.firstRunCheck !== null && (
                <FirstRunProviderCheck client={content.firstRunCheck.client} onDone={content.firstRunCheck.onDone} />
              )}
            </div>
          </ModelCatalogProvider>
        </DeviceScope>
      </WaitingProvider></DeviceReadsProvider>
    </QueryClientProvider>
  );
}
