import { FilePreviewHostProvider, useWorkPanelPreview } from "./file-preview-host.tsx";
import { WorkPanelFilePreview } from "./components/WorkPanelFilePreview.tsx";
import { ProjectFilesPanel, type FilesLocation } from "./components/ProjectFilesPanel.tsx";
import { LRUCache } from "lru-cache";
import { listConversations } from "./conversation-list.ts";
import { cn } from "./lib/utils.ts";
import { routeHash } from "./route.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { pickableVendorCatalogs } from "../shared/index.ts";
import { localClient, type HubClient } from "./client.ts";
import { AppRail } from "./components/AppRail.tsx";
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
import { errorTitle, newClientId } from "./format.ts";
import { HEADER_ICON, HEADER_TOOL_CLASS, PROJECT_FILES_VISITS_MAX, SHELL_CHAT_MIN_REM, SHELL_LIST_REM, SHELL_PANEL_REM } from "./limits.ts";
import { mobileBack } from "./mobile/back.ts";
import { MobileShell } from "./mobile/MobileShell.tsx";
import { TabBar, mobileTabOf, type MobileTab } from "./mobile/TabBar.tsx";
import { ModelCatalogProvider, useServerModelCatalogs } from "./models.tsx";
import { usePaneWidths } from "./pane-widths.ts";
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

const SIGN_IN_ON_COMPUTER = "On a computer, open the sign-in link printed in the terminal at startup";
const SIGN_IN_ON_PHONE = "On a phone, scan the code under Settings → Security & Access → Sign in on another device on a signed-in computer";
const NO_SESSION_QUOTA: ReturnType<typeof quotaUsage> = [];

function sessionQuotaOf(state: HubState): ReturnType<typeof quotaUsage> {
  return state.server.currentQuota === true ? NO_SESSION_QUOTA : quotaUsage(state);
}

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
  model: { current, local, state, navigation },
  content: c,
  quota,
  panel,
  rename,
  panes,
}: LayoutProps & { panes: DesktopPanePresentation }) {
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
    <div data-shell="desktop" className="wood relative flex h-full w-full min-w-0 flex-col overflow-hidden">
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
                  minRem={panes.workPanelLayout === "sheet" ? 0 : SHELL_CHAT_MIN_REM}
                  className="shell-sheet shell-sheet-joined"
                >
                  <SurfaceOutlet id={c.routerActive ? "router" : "conversation"} />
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

function filesOwner(device: ShellModel["routedDevice"], pmId: number | null) {
  if (device?.state.phase !== "ready" || pmId === null) return;
  return listConversations(device.state).find(entry =>
    entry.pm?.id === pmId && entry.pm.archivedAt == null && entry.project !== null);
}

function useFilesVisit({ route, current, routedDevice, navigation, fleet, navigate }: ShellModel) {
  const [visits] = useState(() => new LRUCache<string, FilesLocation & { device: string; pmId: number }>({ max: PROJECT_FILES_VISITS_MAX }));
  const device = current.key;
  const key = navigation.nav.filesVisit;
  const saved = key ? visits.peek(key) : undefined;
  const pmId = route?.view === "files" ? route.pmId :
    route?.view === "worker" && saved?.device === device ? saved.pmId : null;
  const owner = filesOwner(routedDevice, pmId);
  const open = useCallback((pmId: number, folderId?: number) => {
    const id = newClientId();
    visits.set(id, { device, pmId, folderId: folderId ?? null, relPath: "", query: "", opened: null });
    navigate({ view: "files", pmId, ...routeDeviceOf(device) }, false, id);
  }, [device, visits, navigate]);
  const remember = useCallback((location: FilesLocation) => {
    if (key && pmId !== null) visits.set(key, { device, pmId, ...location });
  }, [visits, device, key, pmId]);
  useEffect(() => {
    for (const [id, item] of visits) {
      const entry = filesOwner(fleet.devices.find(d => d.key === item.device), item.pmId);
      if (!entry || (item.folderId !== null && !entry.folders.some(f => f.id === item.folderId && f.removedAt === null))) visits.delete(id);
    }
  }, [visits, fleet.devices]);
  const initial = saved?.device === device && saved.pmId === pmId ? saved : undefined;
  const files = owner && key && pmId !== null ? { key: device + "/" + pmId + "/" + key, pmId, initial, folders: owner.folders } : null;
  return { open, files, remember };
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
  const panelPreview = useWorkPanelPreview(location, returnLabel);
  const sideChat = useSideChatNavigation(model, c, mobile ? drawerOpen : c.railOpen, showMobileList, panelPreview.restorePreview);
  const draftPreview = useWorkPanelPreview(sideChat.draft, "Back to side chat");
  const host = sideChat.draft ? draftPreview : panelPreview;
  const { activePreview, closePreview } = host;
  const { open, files, remember } = useFilesVisit(model);
  const activePmId = c.active?.pm?.archivedAt == null ? c.active?.pm?.id : undefined;
  const openFiles = useCallback((folderId?: number) => {
    if (activePmId === undefined) return;
    guard(() => {
      closePreview();
      open(activePmId, folderId);
    });
  }, [activePmId, guard, closePreview, open]);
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
  const showPanel = sideChat.draft !== null || (mobile ? mobilePanel : desktopPanel);
  const panel = activePreview ? "preview" : showingFiles && !sideChat.draft ? "files" : showPanel ? (panelContent?.kind === "worker" ? "worker" : "panel") : null;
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
      guard(() => c.toggleRail());
    }
  }, [sideDraft, discard, panelPreview.closePreview, activePreview, closePreview, closeFiles, mobile, guard, c.activeId, c.toggleRail, c.select, desktopPanel, route?.view, current.key]);

  const leading = useMemo(() => mobile ? (
    <Button variant="slot" size="icon" className="shrink-0" aria-label="Back" onClick={back}>
      <ArrowLeft aria-hidden="true" />
    </Button>
  ) : canOpenList ? (
    <Button ref={listButton} variant="slot" size="icon" className={cn(HEADER_TOOL_CLASS, "w-7 pointer-coarse:w-8")} aria-label="Show project list" aria-haspopup="dialog" onClick={() => setListOpen(true)}>
      <PanelLeftOpen />
    </Button>
  ) : null, [mobile, back, canOpenList]);
  const closeMobilePanel = useCallback(() => setDrawerOpen(false), []);
  const panelOpen = sideDraft !== null || (mobile ? drawerOpen : !!activePreview || (desktopPanel && panelContent?.kind === "tab"));
  const hasFolders = activePmId !== undefined && !!c.active?.folders.length;
  const toolbar = useMemo(() => c.activeId === null || !hasFolders ? null : (
    <Button variant="ghost" size="icon" className={cn(HEADER_TOOL_CLASS, "w-7 pointer-coarse:w-8")} title="Browse project files" aria-label="Browse project files" onClick={() => openFiles()}><Folder {...HEADER_ICON} /></Button>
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
      {files && <Surface id="files"><ProjectFilesPanel key={files.key} layout={panelLayout} deviceKey={current.key}
        pmId={files.pmId} folders={files.folders} initial={files.initial} onLocationChange={remember} onClose={closeFiles} /></Surface>}
      {mobile
        ? <MobileWorkbench model={model} content={c} panel={panel} />
        : <DesktopWorkbench model={model} content={c} quota={quota} panel={panel} rename={rename} panes={panes} />}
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
      <WorkbenchSurfaces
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
          onCloseList: listOpen && canOpenList ? closeList : undefined,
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

  const quota = sessionQuotaOf(state);

  return (
    <QueryClientProvider client={qc}>
      <DeviceScope client={hub.client} server={state.server}>
        <ModelCatalogProvider>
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
        </ModelCatalogProvider>
      </DeviceScope>
    </QueryClientProvider>
  );
}
