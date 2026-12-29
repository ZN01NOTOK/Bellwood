import { WorkContext } from "./work-visit.ts";
import { FilePreviewHostProvider, useWorkPanelPreview } from "./file-preview-host.tsx";
import { WorkPanelFilePreview } from "./components/WorkPanelFilePreview.tsx";
import { ProjectFilesPanel } from "./components/ProjectFilesPanel.tsx";
import { usePanelVisits } from "./panel-visits.ts";
import { routeHash } from "./route.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { Activity, Suspense, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pickableVendorCatalogs } from "../shared/index.ts";
import type { HubClient } from "./client.ts";
import { NewPmDialog } from "./components/NewPmDialog.tsx";
import { WorkPanelToggle } from "./components/WorkPanel.tsx";
import type { ShellContent, ShellModel } from "./components/WorkPanelShell.tsx";
import { useComputersDrafts } from "./settings-drafts.ts";
import { shellGateOf, SIGNED_OUT_TEST_ID, type ShellGate } from "./shell-gate.ts";
import { Surface, SurfaceOutlet, SurfaceScope } from "./shell-surfaces.tsx";
import { WorkbenchSettings } from "./WorkbenchSettings.tsx";
import { FullPage, WorkbenchSurfaces } from "./WorkbenchSurfaces.tsx";
import { DeviceReadsProvider, WaitingProvider } from "./data-view.ts";
import { DeviceScope, FleetLooks } from "./device-scope.tsx";
import { LOCAL_DEVICE, routeDeviceOf } from "./devices.ts";
import { useDesktopRetry, useLongWait, useUnsentCheck } from "./desktop-retry.ts";
import { ErrorBoundary } from "./error-boundary.ts";
import { HEADER_ICON, HEADER_TOOL_CLASS } from "./limits.ts";
import { mobileBack } from "./mobile/back.ts";
import { MobileShell } from "./mobile/MobileShell.tsx";
import { TabBar, mobileTabOf, type MobileTab } from "./mobile/TabBar.tsx";
import { ModelCatalogProvider, useServerModelCatalogs } from "./models.tsx";
import { loadedOrReloading } from "./preload-recovery.ts";
import { useResourcesAttention } from "./resources-model.ts";
import { quotaUsage } from "./selectors.ts";
import type { HubState } from "./state.ts";
import { useMobileShell } from "./shell-layout.ts";
import { useDesktopFileDrops } from "./useFileDrop.ts";
import { useSideChatNavigation } from "./use-side-chat.ts";
import { workPanelOf } from "./side-panel.ts";
import { useShellModel } from "./shell-model.ts";
import { Button } from "./ui/button.tsx";
import { Confirm } from "./ui/confirm.tsx";
import { LoadFailed } from "./ui/empty.tsx";
import { Loader } from "./ui/loader.tsx";
import { ArrowLeft, Folder } from "./ui/icons.ts";
import { useUpdateReminder } from "./update-model.ts";
import { UnsavedGuardProvider, useUnsavedGuard } from "./unsaved-guard.tsx";
import { useAutoHideScrollbars } from "./useAutoHideScrollbars.ts";
import { useInputKind } from "./use-input-kind.ts";

const NO_SESSION_QUOTA: ReturnType<typeof quotaUsage> = [];

let nextViews: Promise<typeof import("./next/index.tsx")> | undefined;
// Awaited, since the build moves a then() on the import inside its own error handling, which hides a reload that is on its way.
const importNext = async () => loadedOrReloading(await import("./next/index.tsx"));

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
  panel: "panel" | "worker" | "files" | "preview" | "draft" | null;
}

function MobileWorkbench({ model, content: c, panel }: LayoutProps) {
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

function MobileWorkspace({
  model,
  content: c,
  openLocalProviders,
  openCurrentProviders,
}: Omit<LayoutProps, "panel"> & {
  openLocalProviders: () => void;
  openCurrentProviders: () => void;
}) {
  const { route, current, state, replace, navigate } = model;
  const { guard } = useUnsavedGuard();
  const settings = model.navigation.nav.settings;
  const { rename, relayDraft } = useComputersDrafts(settings?.section === "computers" ? c.deviceSettings : null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const keepPanelOpen = useRef(false);
  useEffect(() => {
    if (keepPanelOpen.current) keepPanelOpen.current = false;
    else setDrawerOpen(false);
  }, [route, current.key]);
  const showMobileList = useCallback((routeChanges: boolean) => {
    keepPanelOpen.current = routeChanges;
    setDrawerOpen(true);
  }, []);
  const location = model.navigation.nav.pageId + "/" + (route ? routeHash(route) : "") + "/" + current.key + "/" + c.activeId;
  const returnLabel = route?.view === "worker" ? "Back to Worker" : route?.view === "files" ? "Back to files" :
    route?.view === "profile" || (!c.routerActive && drawerOpen) ? "Back to work panel" : null;
  const panelPreview = useWorkPanelPreview(location, returnLabel);
  const sideChat = useSideChatNavigation(model, c, drawerOpen, panelPreview);
  const { draft: sideDraft, discard, draftPreview: reader, backToPreview } = sideChat;
  const draftPreview = useMemo(() => sideDraft || !reader.activePreview ? reader : {
    ...reader, activePreview: { ...reader.activePreview, returnLabel: backToPreview ? "Back to preview" : returnLabel },
  }, [reader, sideDraft, backToPreview, returnLabel]);
  const host = sideDraft || draftPreview.activePreview ? draftPreview : panelPreview;
  const { activePreview, closePreview } = host;
  const { open, files, remember, work } = usePanelVisits(model, c, panelPreview, { drawerOpen, showMobileList });
  const activePmId = c.active?.pm?.archivedAt == null ? c.active?.pm?.id : undefined;
  const openFiles = useCallback((folderId?: number) => {
    if (activePmId === undefined) return;
    guard(() => {
      discard();
      open(activePmId, folderId);
    });
  }, [activePmId, guard, discard, open]);
  const { toggleRail, select } = c;
  const { closePreview: closePanelPreview } = panelPreview;
  const closeFiles = useCallback(() => {
    toggleRail(false);
    if (c.activeId !== null) navigate({ view: "conversation", id: c.activeId, ...routeDeviceOf(current.key) });
  }, [toggleRail, c.activeId, current.key, navigate]);
  const panelContent = workPanelOf({ route, open: c.railOpen, tab: c.workTab, preview: activePreview, sideChatDraft: sideChat.draft });
  const mobilePanel = !c.routerActive && state.phase === "ready" && (
    route?.view === "profile" ? c.profile !== null : c.openWorker !== null || drawerOpen
  );
  const showingFiles = files !== null && route?.view === "files";
  const panel = c.unresolvedProject ? null : activePreview ? "preview" : sideDraft ? "draft" : showingFiles ? "files" : mobilePanel ? (panelContent?.kind === "worker" ? "worker" : "panel") : null;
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
      workerReturnPanelRef.current = id;
      openWorkerConversation(id);
    });
  }, [guard, openWorkerConversation]);

  const panelLayout = "page";
  const selectFromList = useCallback<ShellContent["select"]>((ref) => {
    guard(() => {
      select(ref);
    });
  }, [guard, select]);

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
    if (c.openWorker !== null && workerReturnPanelRef.current === c.openWorker) {
      workerReturnPanelRef.current = null;
      showMobileList(true);
    }
    back();
  }, [c.openWorker, showMobileList, back]);

  const toggleWorkPanel = useCallback(() => {
    if (activePreview) { closePreview(); return; }
    if (sideDraft) {
      guard(() => {
        closePanelPreview();
        discard();
        toggleRail(false);
        setDrawerOpen(false);
        if (c.activeId !== null && route?.view !== "conversation") select({ device: current.key, id: c.activeId });
      });
      return;
    }
    if (route?.view === "files") closeFiles();
    else guard(() => setDrawerOpen((open) => !open));
  }, [sideDraft, discard, closePanelPreview, activePreview, closePreview, closeFiles, guard, c.activeId, toggleRail, select, route?.view, current.key]);

  const leading = useMemo(() => (
    <Button variant="slot" size="icon" className="touch-slot shrink-0" aria-label="Back" onClick={back}>
      <ArrowLeft aria-hidden="true" />
    </Button>
  ), [back]);
  const closeMobilePanel = useCallback(() => setDrawerOpen(false), []);
  const panelOpen = sideDraft !== null || drawerOpen;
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
      <MobileWorkbench model={model} content={c} panel={panel} />
      <NewPmDialog
        open={c.creating}
        devices={c.newPmDevices}
        defaultDevice={c.creationDevice}
        onOpenChange={c.setCreating}
        onCreated={handleCreatedPm}
        onManageProviders={c.openManageProviders}
      />
      <FleetLooks lookOf={c.routerView.lookOf}>
        <WorkbenchSettings
          mobile
          open={settings !== null}
          section={settings?.section}
          notify={c.reminders.notify}
          devices={c.deviceSettings}
          quota={sessionQuotaOf(model.local.state)}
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
      <WorkContext.Provider value={work}><WorkbenchSurfaces
        model={model}
        content={c}
        mobile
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

function DesktopRecovery({ loading = false }: { loading?: boolean }) {
  const { retry, problem } = useDesktopRetry();
  const isLong = useLongWait(loading);
  return (
    <div data-window-drag className="min-h-0 flex-1">
      {loading && !isLong ? <Loader size="page" /> : (
        <LoadFailed onRetry={retry}>{problem ?? (loading ? "Still loading…" : "The desktop could not open")}</LoadFailed>
      )}
    </div>
  );
}

interface DesktopProps {
  model: ShellModel;
  gate: ShellGate | null;
}

function NextViews({ model, gate }: DesktopProps) {
  const { DesktopGate, DesktopHost } = use(nextViews ??= importNext());
  const [attempt, setAttempt] = useState(0);
  return (
    <ErrorBoundary key={attempt} fallback={() => <LoadFailed onRetry={() => setAttempt(attempt + 1)}>The desktop could not open</LoadFailed>}>
      {gate ? <div data-window-drag data-testid={gate.kind === "signed-out" ? SIGNED_OUT_TEST_ID : undefined} className="flex min-h-0 flex-1 flex-col"><DesktopGate gate={gate} /></div> : model.content && <DesktopHost model={model} content={model.content} />}
    </ErrorBoundary>
  );
}

function Desktop({ model, gate }: DesktopProps) {
  useDesktopFileDrops();
  return (
    <div className="shell-surface flex h-full w-full min-w-0 flex-col overflow-hidden">
      <UnsavedGuardProvider confirm={({ open, onKeep, onDiscard }) => (
        <Confirm id="unsaved" open={open} verb="Discard" out="Keep editing" onConfirm={onDiscard} onClose={onKeep}>Discard your changes?</Confirm>
      )}>
        <ErrorBoundary fallback={() => <DesktopRecovery />}>
          <Suspense fallback={<DesktopRecovery loading />}>
            <NextViews model={model} gate={gate} />
          </Suspense>
        </ErrorBoundary>
      </UnsavedGuardProvider>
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
  useUnsentCheck(model.fleet.devices);
  const gate = shellGateOf(model, mobile);
  if (gate !== null) {
    return !mobile ? <Desktop model={model} gate={gate} /> : (
      <div data-window-drag className="shell-surface flex h-full w-full">
        <div role={model.local.state.phase === "loading" ? "status" : "main"} className="shell-sheet flex min-h-0 min-w-0 flex-1 flex-col">{gatePage(gate)}</div>
      </div>
    );
  }
  if (content === null) return null;

  return (
    <QueryClientProvider client={qc}>
      <DeviceReadsProvider value={model.fleet.reads}><WaitingProvider value={model.fleet.waitingSource}>
        <DeviceScope client={hub.client} server={state.server}>
          <ModelCatalogProvider>
            <div className="relative flex h-full">
              {!mobile ? <Desktop model={model} gate={null} /> : <UnsavedGuardProvider>
                <MobileWorkspace
                  model={model}
                  content={content}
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
