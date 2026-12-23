import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import type { PmId, ProjectFolder, ProjectFolderId } from "../../../../shared/index.ts";
import type { FilesLocation } from "../../../components/ProjectFilesPanel.tsx";
import { useClient } from "../../../device-scope.tsx";
import type { DeviceKey } from "../../../devices.ts";
import { projectFilePreviewOf } from "../../../project-files-model.ts";
import { useProjectFileSearch, useProjectLayers } from "../../../useProjectFiles.ts";
import { hitRows, openPlaces, placeKey, toggleFolder, treeRoots, treeRows } from "./tree.ts";
import type { TreeRow } from "./tree.ts";

/** One visit to the files of a project, as usePanelVisits hands it out. */
export interface FilesVisit {
  readonly pmId: PmId;
  /** Where the reader was on this page before. */
  readonly initial: FilesLocation | undefined;
  readonly folders: readonly ProjectFolder[];
}

type FilesBody =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly text: string; readonly isBusy: boolean; readonly onRetry: () => void }
  | { readonly kind: "nothing"; readonly reason: "noFolders" | "emptyFolder" | "noMatches" }
  | { readonly kind: "rows"; readonly rows: readonly TreeRow[] };

interface Opened {
  readonly folderId: ProjectFolderId;
  readonly at: NonNullable<FilesLocation["opened"]>;
}

function useTree(deviceKey: DeviceKey, { pmId, initial, folders }: FilesVisit) {
  const roots = useMemo(() => treeRoots(folders), [folders]);
  const [home] = useState(() => initial?.folderId ?? roots[0]?.id ?? null);
  const [expanded, setExpanded] = useState<readonly string[]>(() => initial?.expanded ?? (home === null ? [] : [placeKey(home, "")]));
  const places = useMemo(() => openPlaces(roots, expanded), [roots, expanded]);
  const { layers, refresh, retry } = useProjectLayers({ deviceKey, pmId, places });
  const rows = useMemo(() => treeRows(roots, new Map(places.map(({ key }, i) => [key, layers[i]!]))), [roots, places, layers]);
  const toggle = useCallback((key: string) => setExpanded((now) => toggleFolder(now, key)), []);

  const only = roots.length === 1 ? roots[0]! : null;
  const root = only && layers[places.findIndex(({ key }) => key === placeKey(only.id, ""))];
  let body: FilesBody = { kind: "rows", rows };
  if (roots.length === 0) body = { kind: "nothing", reason: "noFolders" };
  else if (only && root?.failed) body = { kind: "failed", text: `Can’t open ${only.name}`, isBusy: root.reading, onRetry: () => retry({ folderId: only.id, relPath: "" }) };
  else if (only && !root?.page) body = { kind: "loading" };
  else if (root?.page?.entries.length === 0 && !root.page.truncated) body = { kind: "nothing", reason: "emptyFolder" };
  return { roots, home, expanded, toggle, refresh, retry, body };
}

function useSearch(deviceKey: DeviceKey, pmId: PmId, roots: ReturnType<typeof treeRoots>, term: string): FilesBody | null {
  const folderId = roots.length === 1 ? roots[0]!.id : null;
  const { data, errorUpdateCount, isFetching, refetch } = useProjectFileSearch({ deviceKey, pmId, folderId, query: term, enabled: term !== "" && roots.length > 0 });
  const found = data?.query === term ? data : undefined;
  const rows = useMemo(() => (found ? hitRows(roots, found.hits, found.truncated) : []), [roots, found]);
  if (term === "" || roots.length === 0) return null;
  if (found) return rows.length > 0 ? { kind: "rows", rows } : { kind: "nothing", reason: "noMatches" };
  // A failure stays while the same search runs again, so its button stays where it was pressed.
  if (errorUpdateCount > 0) return { kind: "failed", text: "Can’t search files", isBusy: isFetching, onRetry: () => void refetch() };
  return { kind: "loading" };
}

/** The tree, the search and the file that is open. The tree stays read while a file covers it. */
export function useFilesPage(deviceKey: DeviceKey, files: FilesVisit, onLocationChange: (location: FilesLocation) => void) {
  const { pmId, initial } = files;
  const client = useClient();
  const { roots, home, expanded, toggle, refresh, retry, body: tree } = useTree(deviceKey, files);
  const [query, setQuery] = useState(initial?.query ?? "");
  const term = query.trim();
  const found = useSearch(deviceKey, pmId, roots, term);
  const [treePosition] = useState(() => initial?.treePosition ?? { top: 0, left: 0 });
  const position = useMemo(() => (term === "" ? treePosition : { top: 0, left: 0 }), [term, treePosition]);

  const [opened, setOpened] = useState<Opened | null>(() => (initial?.opened && initial.folderId !== null ? { folderId: initial.folderId, at: initial.opened } : null));
  const [selectedKey, setSelectedKey] = useState(() => opened && placeKey(opened.folderId, opened.at.entry.relPath));
  // A folder that leaves the project takes its open file along.
  const shown = opened !== null && roots.some(({ id }) => id === opened.folderId) ? opened : null;
  if (shown !== opened) setOpened(null);
  useLayoutEffect(() => {
    onLocationChange({ folderId: shown?.folderId ?? home, relPath: "", query, opened: shown?.at ?? null, expanded, treePosition });
  }, [onLocationChange, shown, home, query, expanded, treePosition]);

  const select = useCallback((row: TreeRow) => {
    if (row.kind === "folder") toggle(row.key);
    else if (row.kind === "failed") retry(row.place);
    else if (row.kind === "file") {
      setOpened({ folderId: row.folderId, at: { entry: row.entry, position: { top: 0, left: 0 } } });
      setSelectedKey(row.key);
    }
  }, [toggle, retry]);
  const closeFile = useCallback(() => {
    setOpened(null);
    refresh();
  }, [refresh]);
  return {
    query, setQuery, select, closeFile, selectedKey, position,
    /** Changes when another list takes the place of this one. */
    listKey: term,
    body: found ?? tree,
    canSearch: query !== "" || tree.kind === "rows" || tree.kind === "loading",
    file: shown && { preview: projectFilePreviewOf(pmId, shown.folderId, shown.at.entry, client.url), position: shown.at.position },
  };
}
