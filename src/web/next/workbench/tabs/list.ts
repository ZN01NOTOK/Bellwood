import { newClientId } from "../../../format.ts";
import type { WorkPanelPreview } from "../../../file-preview-host.tsx";
import type { FilesLocation } from "../../../components/ProjectFilesPanel.tsx";
import { isInfoPage } from "../../../info-rows.ts";
import { PANEL_TABS_MAX } from "../../../limits.ts";
import type { WorkVisit } from "../../../work-visit.ts";
import type { PageRoute } from "../../../workbench-nav.ts";

export class Place {
  readonly preview: WorkPanelPreview | undefined;
  constructor(preview?: WorkPanelPreview) { this.preview = preview; }
  readonly id = newClientId();
  groupName?: string;
  nameGroup(name: string) { this.groupName = name; }
  readonly values = new Map<string, unknown>();
  rememberWork(visit: WorkVisit) { this.work = visit; }
  rememberFiles(location: FilesLocation) { this.files = location; }
  work?: WorkVisit;
  files?: FilesLocation;
}

export interface TabList {
  device: string;
  pmId: number;
  createdAt: number;
  tabs: Map<string, Place>;
  recent: string[];
}

export function ownerOf(device: string, pmId: number, createdAt: number) {
  return JSON.stringify([device, pmId, createdAt]);
}

export function newList(device: string, pmId: number, createdAt: number): TabList {
  return { device, pmId, createdAt, tabs: new Map(pmId ? [["work", new Place()]] : []), recent: [] };
}

export function activate(list: TabList, key: string, place = new Place(), select = true, after?: string) {
  if (!list.tabs.has(key) && list.tabs.size >= PANEL_TABS_MAX + Number(!!list.pmId)) return false;
  if (!list.tabs.has(key)) {
    if (after && list.tabs.has(after)) {
      const entries = [...list.tabs];
      entries.splice(entries.findIndex(([k]) => k === after) + 1, 0, [key, place]);
      list.tabs = new Map(entries);
    } else list.tabs.set(key, place);
  }
  if (select && list.recent[0] !== key) list.recent = [key, ...list.recent.filter(k => k !== key)];
  return true;
}

export function remove(list: TabList, key: string) {
  list.tabs.delete(key);
  list.recent = list.recent.filter(k => k !== key);
}

export function routeKey(route: PageRoute | null, tab?: string) {
  if (route?.view === "worker") return "w:" + route.id;
  if (route?.view === "files") return "files";
  if (route?.view === "profile") return route.page && route.page !== "model" ? "p:" + (route.page === "persona" ? "memory" : route.page) : null;
  return tab ?? "work";
}

const STORAGE = "bellwood.panel-tabs";
const valid = (key: string) => typeof key === "string" && (["work", "files", "terminal", "draft"].includes(key) ||
  /^[wg]:[1-9]\d*$/.test(key) && Number.isSafeInteger(Number(key.slice(2))) ||
  key.startsWith("p:") && isInfoPage(key.slice(2)) && !["p:model", "p:persona"].includes(key));

export function readLists() {
  const all = new Map<string, TabList>();
  try {
    for (const { device, pmId, createdAt, keys, recent } of JSON.parse(sessionStorage.getItem(STORAGE) ?? "[]")) {
      if (typeof device !== "string" || !Number.isSafeInteger(pmId) || pmId < 1 || !Number.isSafeInteger(createdAt) ||
        !Array.isArray(keys) || !Array.isArray(recent)) continue;
      const list = newList(device, pmId, createdAt);
      for (const key of keys.filter(valid)) activate(list, key);
      list.recent = [...new Set<string>(recent)].filter(k => list.tabs.has(k));
      all.set(ownerOf(device, pmId, createdAt), list);
    }
  } catch { all.clear(); }
  return all;
}

export function saveLists(all: Map<string, TabList>) {
  try {
    const data = JSON.stringify(Array.from(all.values()).filter(l => l.pmId).map(({ device, pmId, createdAt, tabs, recent }) =>
      ({ device, pmId, createdAt, keys: [...tabs.keys()].filter(valid), recent: recent.filter(valid) })));
    sessionStorage.setItem(STORAGE, data);
    return sessionStorage.getItem(STORAGE) === data;
  } catch { return false; }
}

export function replaceDraft(list: TabList, id: number) {
  const next = "w:" + id;
  if (!list.tabs.has("draft")) return;
  list.tabs = new Map([...list.tabs].map(([key, place]) => [key === "draft" ? next : key, place]));
  list.recent = [...new Set(list.recent.map(k => k === "draft" ? next : k))];
}
