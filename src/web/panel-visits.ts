import { WorkVisit, type WorkAccess } from "./work-visit.ts";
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

export interface PanelVisit {
  work?: WorkVisit;
  returnTo?: WorkVisit;
  workerId?: number;
  tab?: string;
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

type DesktopTabs = Pick<ReturnType<typeof import("./next/workbench/tabs/use-tabs.ts").useTabs>,
  "key" | "list" | "visits" | "position" | "refresh" | "revokeGroups">;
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
      if (mobile && preview && canRestore(preview, c, model)) host.openPreview(preview);
      return;
    }
    const display = { open: c.railOpen, tab: c.workTab, preview: mobile ? host.activePreview : null, drawer: !!mobile?.drawerOpen };
    visits.set(pageId, { ...saved, device, pmId: pm.id, display });
  }, [pageId, pm, device, visits, model, c, host, mobile]);
}

function filesOwner(device: ShellModel["routedDevice"], pmId: number | null) {
  if (device?.state.phase !== "ready" || pmId === null) return;
  return listConversations(device.state).find(entry =>
    entry.pm?.id === pmId && entry.pm.archivedAt == null && entry.project !== null);
}

export function usePanelVisits(model: ShellModel, c: ShellContent, host: FilePreviewHostApi, mobile: MobilePanel, tabs?: DesktopTabs) {
  const { route, current, routedDevice, navigation, fleet, navigate } = model;
  const [local] = useState(() => new LRUCache<string, PanelVisit>({ max: PROJECT_FILES_VISITS_MAX }));
  const { visits = local, position } = tabs ?? {};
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
    position?.rememberFiles(files);
    if (key && pmId !== null) visits.set(key, { ...visits.peek(key), device, pmId, files });
  }, [visits, device, key, pmId, position]);
  useEffect(() => {
    for (const [id, item] of visits) {
      const computer = fleet.devices.find(d => d.key === item.device);
      if (item.tab !== undefined && !item.files && computer && (item.pmId === 0 || computer.state.phase !== "ready" ||
        computer.state.pms.some(pm => pm.id === item.pmId))) continue;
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
  const initial = saved?.device === device && saved.pmId === pmId ? saved.files ?? position?.files : position?.files;
  const folders = useMemo(() => owner?.folders.filter(f => f.removedAt == null) ?? [], [owner?.folders]);
  const files = owner && key && pmId !== null
    ? { key: [device, pmId, owner.pm?.createdAt, key].join("/"), pmId, initial, folders } : null;
  const work = useWorkVisits(visits, model, c, mobile !== null, tabs);
  return { open, files, remember, work, visits };
}

function rootVisit(tab: string) {
  return new WorkVisit(tab === "work" ? { view: "overview" } : { view: "group", groupId: Number(tab.slice(2)) });
}

function useWorkVisits(visits: LRUCache<string, PanelVisit>, model: ShellModel, c: ShellContent, mobile: boolean, tabs?: DesktopTabs): WorkAccess | null {
  const { current, navigation, navigate } = model;
  const { state } = current;
  const { pageId, settings } = navigation.nav;
  const pmId = c.active?.pm?.id;
  const pmConversationId = c.active?.id;
  const device = current.key;
  const reachable = current.status === "online" && state.connection === "open";
  const revision = state.snapshotRev + "/" + (pmId && state.workRevision?.[pmId] || 0);
  const { toggleRail } = c;
  const [unsupported, setUnsupported] = useState<string | null>(null);
  const [deniedScope, setDenied] = useState<string | null>(null);
  const scope = JSON.stringify([device, pmId, state.snapshotRev]);
  const denied = deniedScope === scope;
  const online = reachable && !denied;
  const enabled = !mobile;
  const workerId = model.route?.view === "worker" ? model.route.id : undefined;
  const { list, refresh, revokeGroups } = tabs ?? {};
  const tab = tabs?.key.startsWith("g:") ? tabs.key : "work";
  const workPlace = tab === "work" ? list?.tabs.get(tab) : tabs?.position;
  const initial = workPlace?.work;
  const completedOnly = !state.groupsEnabled || unsupported === scope;
  const hasOpenGroups = !completedOnly && !!pmId && c.active?.pm?.archivedAt == null && !!state.openGroupPmIds?.includes(pmId);
  const idleRevision = hasOpenGroups ? state.idleRevisions?.[pmId!] : undefined;
  const visit = useMemo<WorkVisit>(() => {
    const item = pageId ? visits.peek(pageId) : undefined;
    const saved = enabled && !denied && item?.device === device && item.pmId === pmId && (item.tab ?? "work") === tab ? item.work ?? initial : denied ? undefined : initial;
    if (saved && (!completedOnly || ["overview", "history", "graph", "running", "step"].includes(saved.target.view))) return saved;
    return rootVisit(tab);
  }, [device, pmId, pageId, visits, enabled, denied, completedOnly, initial, tab]);
  useLayoutEffect(() => {
    if (!enabled || !pageId || !pmId || denied || (completedOnly && visits.peek(pageId)?.tab?.startsWith("g:"))) return;
    visits.set(pageId, { ...visits.peek(pageId), device, pmId, ...(workerId ? { workerId } : {}), work: visit });
  }, [enabled, pageId, pmId, device, visit, visits, denied, workerId, completedOnly]);
  return useMemo(() => {
    if (!enabled || !pageId || !pmId || !pmConversationId) return null;
    const parent = { view: "conversation", id: pmConversationId, ...routeDeviceOf(device) } as const;
    const reset = () => visit.reset();
    return {
      pageId, visit, pmId, pmConversationId, revision, online, denied, completedOnly, hasOpenGroups, idleRevision, visible: !settings,
      reset,
      nameGroup(name) {
        if (refresh && workPlace && tab !== "work" && workPlace.groupName !== name) {
          workPlace.nameGroup(name);
          refresh();
        }
      },
      reveal() {
        const id = newClientId();
        visits.set(id, { device, pmId, display: { open: false, tab: c.workTab, preview: null, drawer: false } });
        navigate(parent, false, undefined, id);
      },
      revoke(status) {
        revokeGroups?.(status);
        if (status === 501) return setUnsupported(scope);
        for (const item of visits.values()) if (item.device === device && item.pmId === pmId) {
          delete item.work;
          delete item.returnTo;
          if (item.tab?.startsWith("g:")) delete item.tab;
        }
        reset();
        setDenied(scope);
      },
      open(target) {
        if (denied) return;
        const id = newClientId();
        const key = "groupId" in target ? "g:" + target.groupId : "work";
        const next = new WorkVisit(target, pageId);
        if (workerId && target.view === "reports") {
          const prior = visits.get(pageId);
          if (prior) prior.returnTo = list?.tabs.get(key)?.work;
        }
        visits.set(id, { device, pmId, tab: key, work: next,
          display: { open: true, tab: c.workTab, preview: null, drawer: false } });
        toggleRail(true);
        navigate(parent, false, undefined, id);
      },
      back() {
        const prior = visit.from && visits.peek(visit.from);
        if (prior && prior.device === device && prior.pmId === pmId && prior.workerId) {
          workPlace?.rememberWork(prior.returnTo ?? rootVisit(tab));
          return navigate({ view: "worker", id: prior.workerId, ...routeDeviceOf(device) });
        }
        if (prior && prior.device === device && prior.pmId === pmId && (prior.tab ?? "work") === tab) return navigate(parent, false, undefined, visit.from);
        const id = newClientId();
        visits.set(id, { device, pmId, tab, work: rootVisit(tab) });
        navigate(parent, false, undefined, id);
      },
    };
  }, [device, enabled, completedOnly, hasOpenGroups, idleRevision, online, pmId, pmConversationId, pageId, revision, settings, visit, visits, denied, scope, c.workTab, toggleRail, navigate, workPlace, list, refresh, revokeGroups, workerId, tab]);
}
