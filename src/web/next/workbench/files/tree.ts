import type { ProjectFileEntry, ProjectFileSearchHit, ProjectFolder, ProjectFolderId } from "../../../../shared/index.ts";
import { folderBaseName } from "../../../info-rows.ts";
import { PROJECT_FILES_EXPANDED_MAX } from "../../../limits.ts";
import type { ProjectLayer } from "../../../useProjectFiles.ts";

interface TreeRoot {
  readonly id: ProjectFolderId;
  readonly name: string;
}

/** A folder in the tree. The key stays the same however often the tree is read again. */
interface TreePlace {
  readonly key: string;
  readonly folderId: ProjectFolderId;
  readonly relPath: string;
}

export type TreeRow =
  | { readonly kind: "folder"; readonly key: string; readonly depth: number; readonly name: string; readonly isOpen: boolean; readonly isReading: boolean }
  | { readonly kind: "file"; readonly key: string; readonly depth: number; readonly name: string; readonly folderId: ProjectFolderId; readonly entry: ProjectFileEntry }
  /** A folder that could not be read, under its own line. */
  | { readonly kind: "failed"; readonly key: string; readonly depth: number; readonly name: string; readonly place: TreePlace; readonly isBusy: boolean }
  /** Says that a folder is empty or not listed in full. */
  | { readonly kind: "note"; readonly key: string; readonly depth: number; readonly name: string };

const cutShort = (shown: number): string => `Only the first ${shown} are shown`;

export const placeKey = (folderId: ProjectFolderId, relPath: string): string => `${folderId}:${relPath}`;

function placeOf(key: string): TreePlace {
  const at = key.indexOf(":");
  return { key, folderId: Number(key.slice(0, at)), relPath: key.slice(at + 1) };
}

const holds = (outer: string, inner: string): boolean => inner !== outer && inner.startsWith(outer.endsWith(":") ? outer : `${outer}/`);

/** The project's folders, the main one first. Two with the same name are told apart by their paths. */
export function treeRoots(folders: readonly ProjectFolder[]): readonly TreeRoot[] {
  const names = folders.map(({ path }) => folderBaseName(path));
  const roots = folders.map(({ id, path, isMain }, i) => ({ id, isMain, name: names.filter((name) => name === names[i]).length > 1 ? path : names[i]! }));
  return [...roots.filter((root) => root.isMain), ...roots.filter((root) => !root.isMain)].map(({ id, name }) => ({ id, name }));
}

/** Opens or closes one folder. What was open inside a closed one is still open when it opens again. */
export function toggleFolder(expanded: readonly string[], key: string): readonly string[] {
  if (expanded.includes(key)) return expanded.filter((item) => item !== key);
  const next = [...expanded, key];
  if (next.length <= PROJECT_FILES_EXPANDED_MAX) return next;
  const oldest = next.findIndex((item) => item !== key && !holds(item, key));
  return next.filter((_, i) => i !== oldest);
}

/** The folders whose contents are on screen. The only folder of a project has no row of its own and is always open. */
export function openPlaces(roots: readonly TreeRoot[], expanded: readonly string[]): readonly TreePlace[] {
  const open = new Set(expanded);
  if (roots.length === 1) open.add(placeKey(roots[0]!.id, ""));
  const isShown = ({ key, folderId, relPath }: TreePlace): boolean => {
    if (!roots.some((root) => root.id === folderId)) return false;
    if (relPath === "") return true;
    const parts = relPath.split("/");
    return parts.every((_, i) => open.has(placeKey(folderId, parts.slice(0, i).join("/")))) && open.has(key);
  };
  return [...open].map(placeOf).filter(isShown);
}

/** Every line of the tree from top to bottom. */
export function treeRows(roots: readonly TreeRoot[], layers: ReadonlyMap<string, ProjectLayer>): readonly TreeRow[] {
  const rows: TreeRow[] = [];
  const addFolder = (key: string, name: string, depth: number) => {
    const layer = layers.get(key);
    rows.push({ kind: "folder", key, depth, name, isOpen: layer !== undefined, isReading: layer !== undefined && layer.reading && !layer.failed && layer.page === undefined });
    addContents(key, name, depth + 1);
  };
  const addContents = (key: string, folder: string, depth: number) => {
    const layer = layers.get(key);
    if (layer === undefined) return;
    const place = placeOf(key);
    const { folderId } = place;
    const note = (name: string) => rows.push({ kind: "note", key: `note:${key}`, depth, name });
    for (const entry of layer.page?.entries ?? []) {
      const own = placeKey(folderId, entry.relPath);
      if (entry.kind === "dir") addFolder(own, entry.name, depth);
      else rows.push({ kind: "file", key: own, depth, name: entry.name, folderId, entry });
    }
    if (layer.failed) rows.push({ kind: "failed", key: `failed:${key}`, depth, name: `Can’t open ${folder}`, place, isBusy: layer.reading });
    else if (layer.page?.truncated) note(cutShort(layer.page.entries.length));
    else if (layer.page?.entries.length === 0) note("This folder is empty");
  };
  if (roots.length === 1) addContents(placeKey(roots[0]!.id, ""), roots[0]!.name, 0);
  else for (const { id, name } of roots) addFolder(placeKey(id, ""), name, 0);
  return rows;
}

/** Files that were found, each with its path, and with its folder when the project has several. */
export function hitRows(roots: readonly TreeRoot[], hits: readonly ProjectFileSearchHit[], isTruncated: boolean): readonly TreeRow[] {
  const names = new Map(roots.map(({ id, name }) => [id, name]));
  const rows = hits.flatMap((hit): TreeRow[] => {
    const root = names.get(hit.folderId);
    if (root === undefined) return [];
    const { folderId, ...entry } = hit;
    return [{ kind: "file", key: placeKey(folderId, hit.relPath), depth: 0, name: roots.length > 1 ? `${root}/${hit.relPath}` : hit.relPath, folderId, entry: { ...entry, kind: "file" } }];
  });
  return isTruncated && rows.length > 0 ? [...rows, { kind: "note", key: "note:search", depth: 0, name: cutShort(rows.length) }] : rows;
}
