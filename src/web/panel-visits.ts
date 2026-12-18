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

interface PanelVisit {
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

export function usePanelVisits(model: ShellModel, c: ShellContent, host: FilePreviewHostApi, mobile: MobilePanel) {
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
      const entry = filesOwner(fleet.devices.find(d => d.key === item.device), item.pmId);
      const folder = item.files?.folderId;
      if (!entry || (folder != null && !entry.folders.some(f => f.id === folder && f.removedAt === null))) visits.delete(id);
    }
  }, [visits, fleet.devices]);
  const initial = saved?.device === device && saved.pmId === pmId ? saved.files : undefined;
  const folders = useMemo(() => owner?.folders.filter(f => f.removedAt == null) ?? [], [owner?.folders]);
  const files = owner && key && pmId !== null
    ? { key: device + "/" + pmId + "/" + key, pmId, initial, folders } : null;
  return { open, files, remember };
}
