import { historyGuard } from "./history-guard.ts";
import type { UnsavedGuardValue } from "./unsaved-guard.tsx";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CapabilityScopeChoice } from "./components/CapabilityScopeSwitch.tsx";
import { LOCAL_DEVICE, type DeviceKey } from "./devices.ts";
import { newClientId } from "./format.ts";
import { parseRoute, routeHash, type Route, type SettingsSection } from "./route.ts";
import { isDeviceId } from "../shared/index.ts";

export type PageRoute = Exclude<Route, { view: "settings" }>;

export interface SettingsOverlay {
  section?: SettingsSection;
  device?: DeviceKey;
  capabilityScope?: CapabilityScopeChoice;
}

export interface WorkbenchNav {
  page: PageRoute | null;
  settings: SettingsOverlay | null;
  filesVisit?: string;
  pageId?: string;
  repaired?: boolean;
}

interface SettingsHistory {
  behind?: string;
  device?: DeviceKey;
  capabilityScope?: CapabilityScopeChoice;
  settingsDepth?: 1 | 2;
}

function isCapabilityScopeChoice(value: unknown): value is CapabilityScopeChoice {
  return value === "router" || value === "default" || value === "pm";
}

function settingsHistory(value: unknown): SettingsHistory {
  if (value === null || typeof value !== "object") return {};
  const { behind, device, capabilityScope, settingsDepth } = value as Record<string, unknown>;
  return {
    ...(typeof behind === "string" ? { behind } : {}),
    ...(device === LOCAL_DEVICE || (typeof device === "string" && isDeviceId(device)) ? { device } : {}),
    ...(isCapabilityScopeChoice(capabilityScope) ? { capabilityScope } : {}),
    ...(settingsDepth === 1 || settingsDepth === 2 ? { settingsDepth } : {}),
  };
}

export function parseNav(hash: string, historyState: unknown): WorkbenchNav {
  const route = parseRoute(hash);
  if (route?.view !== "settings") return { page: route, settings: null };
  const { behind, device, capabilityScope } = settingsHistory(historyState);
  const page = parseRoute(behind ?? "");
  return {
    page: page?.view === "settings" ? null : page,
    settings: {
      ...(route.section === undefined ? {} : { section: route.section }),
      ...(device === undefined ? {} : { device }),
      ...(capabilityScope === undefined ? {} : { capabilityScope }),
    },
  };
}

export function navHash({ page, settings }: WorkbenchNav): string {
  if (settings !== null) return routeHash({ view: "settings", ...(settings.section === undefined ? {} : { section: settings.section }) });
  return page === null ? "" : routeHash(page);
}

const DIALOG_SECTIONS = {
  general: "scale",
  providers: "providers",
  channels: "channels",
  capabilities: "capabilities",
  resources: "resources",
  computers: "computers",
  security: "browsers",
} as const satisfies Record<string, SettingsSection>;

export type SettingsDialogSection = keyof typeof DIALOG_SECTIONS;

export function dialogTabOf(section: SettingsSection | undefined, managed: boolean): SettingsDialogSection | undefined {
  switch (section) {
    case "scale": case "notifications": case "updates": return "general";
    case "providers": case "vendor-sync": return "providers";
    case "sign-in": case "browsers": return "security";
    case "computers": return managed ? "computers" : "general";
    default: return section;
  }
}

export function sectionForDialogTab(tab: SettingsDialogSection, current: SettingsSection | undefined, managed: boolean): SettingsSection {
  return current !== undefined && dialogTabOf(current, managed) === tab ? current : DIALOG_SECTIONS[tab];
}

export interface WorkbenchNavApi {
  panelGuard?: { current: UnsavedGuardValue | null };
  nav: WorkbenchNav;
  previousPage: PageRoute | null;
  backToPreviousPage: () => boolean;
  openPage: (page: PageRoute, sibling?: boolean, filesVisit?: string, workVisit?: string) => void;
  replacePage: (page: PageRoute | null) => void;
  repairPage: (page: PageRoute | null) => void;
  openSettings: (overlay?: SettingsOverlay) => void;
  showSettingsSection: (section: SettingsSection) => void;
  closeSettings: () => void;
  /** While it is set, going back in the browser stays in Settings and calls it instead. */
  holdSettings: (ask: (() => void) | null) => void;
  settingsBack: () => void;
}

function writeHistory(hash: string, state: unknown, replace: boolean) {
  const url = `${window.location.pathname}${window.location.search}${hash}`;
  const index = window.history.state?.panelIndex;
  state = { ...(state as object), panelIndex: (Number.isSafeInteger(index) ? index : 0) + (replace ? 0 : 1) };
  if (replace) window.history.replaceState(state, "", url);
  else window.history.pushState(state, "", url);
}

// Only pushes made by this document can establish a safe Back destination.
const visit = crypto.getRandomValues(new Uint32Array(4)).join("-");

function currentEntry() {
  const entry = window.history.state;
  return entry?.visit === visit && entry.destination === window.location.hash ? entry : null;
}

function previousPage(): PageRoute | null {
  const entry = currentEntry();
  if (typeof entry?.previous !== "string" || (!entry.workVisit && parseRoute(entry.destination)?.view !== "worker")) return null;
  const page = entry.previous === "" ? { view: "router" } as const : parseRoute(entry.previous);
  return page?.view === "settings" ? null : page;
}

function readNav() {
  const nav = parseNav(window.location.hash, window.history.state);
  const entry = currentEntry();
  if (typeof entry?.pageId === "string") nav.pageId = entry.pageId;
  const id = entry?.filesVisit;
  if (typeof id === "string") nav.filesVisit = id;
  return nav;
}

function writeSettings(overlay: SettingsOverlay) {
  const now = readNav();
  const entry = settingsHistory(window.history.state);
  const behind = now.page === null ? "" : routeHash(now.page);
  const fromHome = now.settings !== null && now.settings.section === undefined && overlay.section !== undefined;
  const settingsDepth = now.settings === null ? 1 : fromHome && entry.settingsDepth === 1 ? 2 : entry.settingsDepth;
  const replace = now.settings !== null && !fromHome;
  const destination = navHash({ page: now.page, settings: overlay });
  writeHistory(
    destination,
    { behind, device: overlay.device, capabilityScope: overlay.capabilityScope, settingsDepth,
      visit, destination, pageId: now.pageId, filesVisit: now.filesVisit },
    replace,
  );
}

export function useWorkbenchNav(): WorkbenchNavApi {
  const [nav, setNav] = useState(readNav);
  const panelGuard = useRef<UnsavedGuardValue | null>(null);
  const [travel] = useState(() => historyGuard((hash, state) => writeHistory(hash, state, false)));
  const pendingBack = useRef(false);
  const latest = useRef(nav);
  latest.current = nav;
  const hold = useRef<(() => void) | null>(null);
  const holdSettings = useCallback((ask: (() => void) | null) => { hold.current = ask; }, []);
  const sync = useCallback((source?: Event | "repair") => {
    pendingBack.current = false;
    const { settings } = latest.current;
    const ask = source instanceof Event && settings !== null && readNav().settings === null ? hold.current : null;
    if (!ask && source instanceof Event && travel.intercept(panelGuard.current, latest.current.pageId !== readNav().pageId)) return;
    if (source instanceof Event) travel.numberEntry();
    if (ask) writeSettings(settings!);
    const next = readNav();
    if (source === "repair") next.repaired = true;
    if (next.settings !== null && navHash(next) !== window.location.hash) {
      writeHistory(navHash(next), window.history.state, true);
    }
    if (next.page && !next.pageId) {
      next.pageId = newClientId();
      if (next.page.view === "files") next.filesVisit = next.pageId;
      writeHistory(window.location.hash, { ...settingsHistory(window.history.state), visit, destination: window.location.hash,
        pageId: next.pageId, filesVisit: next.filesVisit }, true);
    }
    travel.accept();
    setNav((prev) => prev.pageId === next.pageId && navHash(prev) === navHash(next) &&
      navHash({ page: prev.page, settings: null }) === navHash({ page: next.page, settings: null }) &&
      prev.settings?.device === next.settings?.device &&
      prev.settings?.capabilityScope === next.settings?.capabilityScope ? prev : next);
    ask?.();
  }, [travel]);
  useEffect(() => {
    window.addEventListener("popstate", sync);
    window.addEventListener("hashchange", sync);
    sync();
    return () => {
      travel.cancel();
      window.removeEventListener("popstate", sync);
      window.removeEventListener("hashchange", sync);
    };
  }, [sync, travel]);

  const openPage = useCallback((page: PageRoute, sibling = false, filesVisit?: string, workVisit?: string) => {
    const hash = routeHash(page);
    const same = hash === window.location.hash;
    if (same && !filesVisit && !workVisit) return;
    const entry = sibling ? currentEntry() : { hub: true, previous: window.location.hash };
    const pageId = workVisit ?? filesVisit ?? newClientId();
    const source = page.view === "worker" ? currentEntry()?.filesVisit : page.view === "files" ? pageId : undefined;
    writeHistory(hash, { ...entry, visit, destination: hash, pageId, workVisit, filesVisit: source }, sibling);
    sync();
  }, [sync]);

  const replacePage = useCallback((page: PageRoute | null) => {
    writeHistory(page === null ? "" : routeHash(page), null, true);
    sync();
  }, [sync]);

  const repairPage = useCallback((page: PageRoute | null) => {
    const now = readNav();
    const behind = page === null ? "" : routeHash(page);
    if (now.settings === null) writeHistory(behind, null, true);
    else writeHistory(window.location.hash, { behind, device: now.settings.device, capabilityScope: now.settings.capabilityScope }, true);
    sync("repair");
  }, [sync]);

  const setSettings = useCallback((overlay: SettingsOverlay) => {
    writeSettings(overlay);
    sync();
  }, [sync]);

  const openSettings = useCallback((overlay: SettingsOverlay = {}) => setSettings(overlay), [setSettings]);
  const showSettingsSection = useCallback((section: SettingsSection) => {
    const { settings } = readNav();
    if (settings !== null && settings.section !== section) setSettings({ ...settings, section });
  }, [setSettings]);

  const closeSettings = useCallback(() => {
    const { page, settings } = readNav();
    if (settings === null) return;
    hold.current = null;
    const { settingsDepth } = settingsHistory(window.history.state);
    if (settingsDepth === 1) window.history.back();
    else if (settingsDepth === 2) window.history.go(-2);
    else {
      writeHistory(page === null ? "" : routeHash(page), null, true);
      sync();
    }
  }, [sync]);

  const settingsBack = useCallback(() => {
    const { settings } = readNav();
    if (settings?.section === undefined) closeSettings();
    else if (settingsHistory(window.history.state).settingsDepth === 2) window.history.back();
    else setSettings(settings.device === undefined ? {} : { device: settings.device });
  }, [closeSettings, setSettings]);

  const backToPreviousPage = useCallback(() => {
    if (pendingBack.current || latest.current !== nav) return true;
    if (currentEntry()?.pageId !== nav.pageId || previousPage() === null) return false;
    pendingBack.current = true;
    window.history.back();
    return true;
  }, [nav]);
  return { panelGuard, nav, previousPage: previousPage(), backToPreviousPage, openPage, replacePage, repairPage, openSettings, showSettingsSection, closeSettings, holdSettings, settingsBack };
}
