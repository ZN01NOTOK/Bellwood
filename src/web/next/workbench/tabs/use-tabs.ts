import { LRUCache } from "lru-cache";
import { useCallback, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ShellContent, ShellModel } from "../../../components/WorkPanelShell.tsx";
import { routeDeviceOf } from "../../../devices.ts";
import type { WorkPanelPreview } from "../../../file-preview-host.tsx";
import { newClientId } from "../../../format.ts";
import { isInfoPage } from "../../../info-rows.ts";
import { useLeaveCheck } from "../../../leave-checks.ts";
import { PROJECT_FILES_VISITS_MAX, PANEL_TABS_MAX } from "../../../limits.ts";
import type { PanelVisit } from "../../../panel-visits.ts";
import { onReadScopeRemoved, scopeCovers } from "../../../read-scope.ts";
import { listsPm } from "../../../state-removal.ts";
import { useUnsavedGuard } from "../../../unsaved-guard.tsx";
import { activate, Place, newList, ownerOf, readLists, remove, routeKey, saveLists } from "./list.ts";

export function useTabs(model: ShellModel, c: ShellContent, compact: boolean) {
  const { navigation, current, route, navigate } = model;
  const { pageId } = navigation.nav;
  const guard = useUnsavedGuard();
  useLayoutEffect(() => {
    const ref = navigation.panelGuard;
    if (!ref) return;
    ref.current = guard;
    return () => { ref.current = null; };
  }, [navigation.panelGuard, guard]);
  const [all] = useState(readLists);
  const [visits] = useState(() => new LRUCache<string, PanelVisit>({ max: PROJECT_FILES_VISITS_MAX }));
  const [, render] = useState(0);
  const [failed, setFailed] = useState(false);
  useLeaveCheck("unsaved", failed);
  const pm = c.active?.pm;
  const device = current.key;
  const pmId = pm?.id ?? 0;
  const created = pm?.createdAt ?? 0;
  const owner = ownerOf(device, pmId, created);
  const list = useMemo(() => all.get(owner) ?? newList(device, pmId, created), [all, owner, device, pmId, created]);
  const archived = pm?.archivedAt != null;
  const [blocked, block] = useState("");
  const scope = owner + current.state.snapshotRev;
  const visible = (k: string) => (!k.startsWith("g:") || (!!current.state.groupsEnabled && blocked !== scope)) && !(archived && (k === "terminal" || k === "files"));
  const [temporary] = useState(() => new Map<string, Place>());
  const here = pageId ? visits.peek(pageId) : undefined;
  const tab = here?.device === device && here.pmId === pmId && here.tab && (here.tab.startsWith("g:") || list.tabs.has(here.tab) || temporary.has(owner + here.tab)) && visible(here.tab) ? here.tab : undefined;
  const key = routeKey(route, tab) ?? "work";
  const position = list.tabs.get(key) ?? temporary.get(owner + key) ?? new Place();
  const preview = position.preview?.held() ? position.preview : null;
  const confirmed = c.routerActive || (!!pm && (route?.view !== "worker" || c.workerView?.conversation.pmId === pmId));
  const recent = () => list.recent.find(visible) ?? (pm ? "work" : null);
  const currentKey = useRef({ owner, key, settings: navigation.nav.settings });
  const opening = useRef(true);
  const pick = useRef(false);
  const restore = (opening.current || pick.current) && !compact && !c.railClosed && route?.view === "conversation" && !here && confirmed;
  const restored = restore ? recent() : null;

  const { toggleRail, workTab, activeId } = c;
  const { repairPage } = navigation;
  const show = useCallback((k: string | null, replace = false) => {
    const id = newClientId();
    const address = routeDeviceOf(device);
    if (k && !list.tabs.has(k) && !temporary.has(owner + k) && !activate(list, k)) temporary.set(owner + k, new Place());
    toggleRail(!!k);
    if (!k && activeId === null && route?.view === "worker") return repairPage({ view: "router" });
    if (k?.startsWith("w:")) return navigate({ view: "worker", id: Number(k.slice(2)), ...address }, replace);
    if (k === "files") return navigate({ view: "files", pmId, ...address }, replace, id);
    const page = k?.startsWith("p:") ? k.slice(2) : undefined;
    if (page && isInfoPage(page)) return navigate({ view: "profile", pmId, page, ...address }, replace);
    visits.set(id, { device, pmId, ...(k ? { tab: k } : {}), display: { open: !!k, tab: workTab, drawer: false, preview: null } });
    navigate(activeId === null ? { view: "router" } : { view: "conversation", id: activeId, ...address }, replace, undefined, id);
  }, [device, pmId, toggleRail, workTab, activeId, list, temporary, visits, navigate, owner, route?.view, repairPage]);
  const refresh = useCallback(() => {
    setFailed(!saveLists(all));
    render(n => n + 1);
  }, [all]);
  const open = (k: string) => guard.guard(() => show(k));
  function close(k: string) {
    if (k === "work") return;
    const run = () => {
      remove(list, k);
      temporary.delete(owner + k);
      if (currentKey.current.owner === owner && currentKey.current.key === k) show(recent());
      refresh();
    };
    if (k === key && currentKey.current.owner === owner && currentKey.current.key === k) guard.guard(run);
    else run();
  }
  const openPreview = useCallback((file: WorkPanelPreview) => {
    const k = "f:" + file.file.url;
    if (!list.tabs.has(k) && !activate(list, k, new Place(file))) temporary.set(owner + k, new Place(file));
    show(k);
  }, [list, owner, show, temporary]);
  const keys = [...list.tabs.keys()].filter(visible);
  const overflow = !list.tabs.has(key) && list.tabs.size >= PANEL_TABS_MAX + Number(!!pmId);
  if (!keys.includes(key)) keys.push(key);
  const shown = key !== "work" || !!c.railOpen || !!tab;
  const record = useEffectEvent(() => {
    currentKey.current = { owner, key, settings: navigation.nav.settings };
    if (!confirmed || !pageId) return;
    opening.current = pick.current = false;
    all.set(owner, list);
    if (restored && restored !== "work") return show(restored, true);
    for (const id of temporary.keys()) if (id !== owner + key) temporary.delete(id);
    if (!shown || !routeKey(route, tab)) return;
    if (!activate(list, key, position)) temporary.set(owner + key, position);
    setFailed(!saveLists(all));
  });
  useLayoutEffect(() => record(), [pageId, owner, key, confirmed, shown, overflow, navigation.nav.settings]);
  const { conversations, lookups } = current.state;
  useLayoutEffect(() => {
    let removed = false;
    for (const k of list.tabs.keys()) {
      if (!k.startsWith("w:") || (shown && k === key)) continue;
      const id = Number(k.slice(2));
      const conversation = conversations[id]?.conversation;
      if (lookups[id] === "missing" || conversation?.purgedAt != null || (conversation && conversation.pmId !== pmId)) {
        remove(list, k);
        removed = true;
      }
    }
    if (removed) refresh();
  }, [conversations, lookups, list, shown, key, pmId, refresh]);
  useLayoutEffect(() => {
    let removed = false;
    for (const [id, saved] of all) {
      if (!saved.pmId) continue;
      const computer = model.fleet.devices.find(d => d.key === saved.device);
      if (computer ? computer.state.phase !== "ready" || listsPm(computer.state.pms, saved.pmId, saved.createdAt) : !model.fleet.listed) continue;
      all.delete(id);
      removed = true;
    }
    if (removed) refresh();
  }, [model.fleet.devices, model.fleet.listed, all, refresh]);
  useLayoutEffect(() => onReadScopeRemoved(scope => {
    for (const [id, project] of all) {
      if (scopeCovers(scope, project)) all.delete(id);
      else for (const [k, place] of project.tabs) {
        if (place.preview?.held() === false || (k.startsWith("w:") && scopeCovers(scope, { ...project, conversationId: Number(k.slice(2)) }))) remove(project, k);
      }
    }
    for (const [id, place] of temporary) {
      if (place.preview?.held() === false || !Array.from(all.keys()).some(prefix => id.startsWith(prefix))) temporary.delete(id);
    }
    refresh();
  }), [all, temporary, refresh]);
  const revokeGroups = useCallback((status: number) => {
    block(scope);
    if (status === 501) return;
    list.tabs.get("work")?.work?.reset();
    for (const k of list.tabs.keys()) if (k.startsWith("g:")) remove(list, k);
    refresh();
  }, [scope, list, refresh]);
  return { revokeGroups, workers: c.railWorkers, key, keys, list, visits, position, overflow, show, open, close, recent, refresh, pick, owner, currentKey,
    host: { activePreview: preview, openPreview, closePreview: () => close(key) } };
}
