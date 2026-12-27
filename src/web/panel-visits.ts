import { WorkVisit, type WorkAccess } from "./work-visit.ts";
import type { Destination } from "./work-reference.ts";
import { LRUCache } from "lru-cache";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { attachmentsOf } from "../shared/index.ts";
import type { FilesLocation } from "./components/ProjectFilesPanel.tsx";
import type { ShellContent, ShellModel } from "./components/WorkPanelShell.tsx";
import { listConversations } from "./conversation-list.ts";
import { routeDeviceOf } from "./devices.ts";
import type { FilePreviewHostApi, WorkPanelPreview } from "./file-preview-host.tsx";
import { newClientId } from "./format.ts";
import { PROJECT_FILES_VISITS_MAX } from "./limits.ts";
import { onReadScopeRemoved, scopeCovers } from "./read-scope.ts";

interface PanelVisit {
  work?: WorkVisit;
  terminal?: boolean;
  device: string;
  pmId: number;
  files?: FilesLocation;
  display?: {
    open: boolean;
    drawer: boolean;
    tab: ShellContent["workTab"];
    preview: WorkPanelPreview | null;
  };
}

function canRestore(preview: WorkPanelPreview, c: ShellContent, model: ShellModel) {
  if (preview.scope?.client !== model.hub.client) return false;
  const target = preview.file.target;
  return [c.view, c.workerView].some(view => view?.messages.some(message =>
    target?.kind === "sent" ? message.id === target.messageId :
      target?.kind === "upload" && attachmentsOf(message).some(file => file.id === target.id)));
}

type MobilePanel = { drawerOpen: boolean; showMobileList: (routeChanges: boolean) => void } | null;

function usePanelDisplay(visits: LRUCache<string, PanelVisit>, model: ShellModel, c: ShellContent, host: FilePreviewHostApi, mobile: MobilePanel) {
  const { pageId } = model.navigation.nav;
  const device = model.current.key;
  const pm = c.active?.pm;
  const previous = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (!pageId || !pm || pm.archivedAt != null || model.current.status !== "online") {
      previous.current = undefined;
      return;
    }
    const changed = previous.current !== pageId;
    previous.current = pageId;
    const saved = visits.get(pageId);
    if (saved && (saved.device !== device || saved.pmId !== pm.id)) return;
    if (changed && saved?.display) {
      const { open, tab, preview, drawer } = saved.display;
      if (model.route?.view === "conversation") {
        if (mobile && drawer) mobile.showMobileList(true);
        if (!mobile && open !== c.railOpen) c.toggleRail(open);
      }
      if (tab !== c.workTab) c.setWorkTab(tab);
      if (preview && canRestore(preview, c, model)) host.openPreview(preview);
      return;
    }
    const display = { open: c.railOpen, tab: c.workTab, preview: host.activePreview, drawer: !!mobile?.drawerOpen };
    visits.set(pageId, { ...saved, device, pmId: pm.id, display });
  }, [pageId, pm, device, visits, model, c, host, mobile]);
}

function filesOwner(device: ShellModel["routedDevice"], pmId: number | null) {
  if (device?.state.phase !== "ready" || pmId === null) return;
  return listConversations(device.state).find(entry =>
    entry.pm?.id === pmId && entry.pm.archivedAt == null && entry.project !== null);
}

export function usePanelVisits(model: ShellModel, c: ShellContent, host: FilePreviewHostApi, mobile: MobilePanel, withTerminal = false) {
  const { route, current, routedDevice, navigation, fleet, navigate } = model;
  const [visits] = useState(() => new LRUCache<string, PanelVisit>({ max: PROJECT_FILES_VISITS_MAX }));
  usePanelDisplay(visits, model, c, host, mobile);
  const device = current.key;
  const key = navigation.nav.filesVisit;
  const saved = key ? visits.peek(key) : undefined;
  const pmId = route?.view === "files" ? route.pmId :
    route?.view === "worker" && saved?.device === device ? saved.pmId : null;
  const owner = filesOwner(routedDevice, pmId);
  const open = useCallback((pmId: number, folderId?: number) => {
    const here = key ? visits.peek(key) : undefined;
    const location = here?.files;
    const root = owner?.folders.find(f => f.isMain)?.id;
    if (route?.view === "files" && here?.device === device && here.pmId === pmId && !host.activePreview &&
        location && location.folderId === (folderId ?? root) && !location.opened && !location.query && !location.relPath) return;
    const id = newClientId();
    visits.set(id, { device, pmId, files: { folderId: folderId ?? null, relPath: "", query: "", opened: null } });
    navigate({ view: "files", pmId, ...routeDeviceOf(device) }, false, id);
  }, [key, owner, route, device, visits, navigate, host.activePreview]);
  const remember = useCallback((files: FilesLocation) => {
    if (key && pmId !== null) visits.set(key, { ...visits.peek(key), device, pmId, files });
  }, [visits, device, key, pmId]);
  useEffect(() => {
    for (const [id, item] of visits) {
      const computer = fleet.devices.find(d => d.key === item.device);
      if (item.terminal !== undefined && !item.files && computer && (computer.state.phase !== "ready" ||
        computer.state.pms.some(pm => pm.id === item.pmId && pm.archivedAt == null))) continue;
      const entry = filesOwner(computer, item.pmId);
      const folder = item.files?.folderId;
      if (!entry || (folder != null && !entry.folders.some(f => f.id === folder && f.removedAt === null))) visits.delete(id);
    }
  }, [visits, fleet.devices]);
  useEffect(() => onReadScopeRemoved((scope) => {
    for (const [id, { device, pmId, display }] of visits) {
      if (scopeCovers(scope, { device, pmId })) visits.delete(id);
      else if (display?.preview?.held() === false) display.preview = null;
    }
  }), [visits]);
  const initial = saved?.device === device && saved.pmId === pmId ? saved.files : undefined;
  const folders = useMemo(() => owner?.folders.filter(f => f.removedAt == null) ?? [], [owner?.folders]);
  const files = owner && key && pmId !== null
    ? { key: [device, pmId, owner.pm?.createdAt, key].join("/"), pmId, initial, folders } : null;
  const work = useWorkVisits(visits, model, c, mobile !== null);
  const terminal = useTerminalVisit(visits, model, c, withTerminal);
  function openGroup({ device, pmId, conversationId, first }: Extract<Destination, { kind: "group" }>) {
    const id = newClientId();
    const visit = new WorkVisit({ view: "group", groupId: first.group.id }, navigation.nav.pageId);
    visit.firstMembers = first;
    visit.fromRouter = route?.view === "router" || route === null;
    visits.set(id, { device, pmId, work: visit, display: { open: true, tab: c.workTab, preview: null, drawer: false } });
    navigate({ view: "conversation", id: conversationId, ...routeDeviceOf(device) }, false, undefined, id);
  }
  return { open, files, remember, work, terminal, openGroup };
}

function useTerminalVisit(visits: LRUCache<string, PanelVisit>, model: ShellModel, c: ShellContent, enabled: boolean) {
  const { navigation, navigate, current, route } = model;
  const { pageId } = navigation.nav;
  const device = current.key;
  const pmId = c.active?.pm?.archivedAt == null ? c.active?.pm?.id : undefined;
  const conversationId = c.active?.id;
  const { workTab, toggleRail } = c;
  const [, redraw] = useState(0);
  const here = pageId && visits.peek(pageId);
  const eligible = enabled && route?.view === "conversation" && route.id === conversationId && pmId !== undefined;
  const shown = eligible &&
    (here ? here.device === device && here.pmId === pmId && here.terminal === true
      : Array.from(visits.values()).find((item) => item.device === device && item.pmId === pmId)?.terminal === true);
  useLayoutEffect(() => {
    if (eligible && pageId && pmId !== undefined) visits.set(pageId, { ...visits.peek(pageId), device, pmId, terminal: shown });
  }, [eligible, shown, pageId, pmId, device, visits]);
  const open = useCallback(() => {
    if (pmId === undefined || conversationId === undefined) return;
    const id = newClientId();
    visits.set(id, { device, pmId, terminal: true, display: { open: true, tab: workTab, preview: null, drawer: false } });
    toggleRail(true);
    navigate({ view: "conversation", id: conversationId, ...routeDeviceOf(device) }, false, undefined, id);
  }, [pmId, conversationId, visits, device, workTab, toggleRail, navigate]);
  const clear = useCallback(() => {
    if (!shown || !pageId || pmId === undefined) return;
    visits.set(pageId, { ...visits.peek(pageId), device, pmId, terminal: false });
    redraw((n) => n + 1);
  }, [shown, pageId, pmId, device, visits]);
  return { shown, open, clear };
}

function useWorkVisits(visits: LRUCache<string, PanelVisit>, model: ShellModel, c: ShellContent, mobile: boolean): WorkAccess | null {
  const { current, navigation, navigate } = model;
  const { state } = current;
  const { pageId, settings } = navigation.nav;
  const pmId = c.active?.pm?.id;
  const pmConversationId = c.active?.id;
  const device = current.key;
  const reachable = current.status === "online" && state.connection === "open";
  const revision = state.snapshotRev + "/" + (pmId && state.workRevision?.[pmId] || 0);
  const { toggleRail } = c;
  const { backToPreviousPage } = navigation;
  const [unsupported, setUnsupported] = useState<string | null>(null);
  const [deniedScope, setDenied] = useState<string | null>(null);
  const scope = JSON.stringify([device, pmId, state.snapshotRev]);
  const denied = deniedScope === scope;
  const online = reachable && !denied;
  const enabled = !mobile;
  const completedOnly = !state.groupsEnabled || unsupported === scope;
  const visit = useMemo<WorkVisit>(() => {
    const item = pageId ? visits.peek(pageId) : undefined;
    const saved = enabled && !denied && item?.device === device && item.pmId === pmId ? item.work : undefined;
    if (saved && (!completedOnly || ["overview", "history", "graph", "running", "step"].includes(saved.target.view))) return saved;
    return new WorkVisit({ view: "overview" });
  }, [device, pmId, pageId, visits, enabled, denied, completedOnly]);
  useLayoutEffect(() => {
    if (!enabled || !pageId || !pmId || denied) return;
    visits.set(pageId, { ...visits.peek(pageId), device, pmId, work: visit });
  }, [enabled, pageId, pmId, device, visit, visits, denied]);
  return useMemo(() => {
    if (!enabled || !pageId || !pmId || !pmConversationId) return null;
    const parent = { view: "conversation", id: pmConversationId, ...routeDeviceOf(device) } as const;
    const reset = () => visit.reset();
    return {
      pageId, visit, pmId, pmConversationId, revision, online, denied, completedOnly, visible: !settings,
      reset,
      reveal() {
        const id = newClientId();
        visits.set(id, { device, pmId, display: { open: false, tab: c.workTab, preview: null, drawer: false } });
        navigate(parent, false, undefined, id);
      },
      revoke(status) {
        if (status === 501) return setUnsupported(scope);
        for (const item of visits.values()) if (item.device === device && item.pmId === pmId) delete item.work;
        reset();
        setDenied(scope);
      },
      open(target) {
        if (denied) return;
        const id = newClientId();
        visits.set(id, { device, pmId, work: new WorkVisit(target, pageId),
          display: { open: true, tab: c.workTab, preview: null, drawer: false } });
        toggleRail(true);
        navigate(parent, false, undefined, id);
      },
      back() {
        if (visit.fromRouter && navigation.previousPage?.view === "router" && backToPreviousPage()) return;
        const prior = visit.from && visits.peek(visit.from);
        if (prior && prior.device === device && prior.pmId === pmId && backToPreviousPage()) return;
        navigate(parent, false, undefined, newClientId());
      },
    };
  }, [device, enabled, completedOnly, online, pmId, pmConversationId, pageId, revision, settings, visit, visits, denied, scope, c.workTab, toggleRail, navigate, backToPreviousPage, navigation.previousPage?.view]);
}
