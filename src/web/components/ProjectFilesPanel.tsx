import { useVirtualizer } from "@tanstack/react-virtual";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PmId, ProjectFileEntry, ProjectFolder, ProjectFolderId } from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { HEADER_ICON } from "../limits.ts";
import type { DeviceKey } from "../devices.ts";
import { folderBaseName } from "../info-rows.ts";
import { breadcrumbSegmentsOf, projectFilePreviewOf, projectFileRowsOf, type ProjectFileRow } from "../project-files-model.ts";
import { useHubQueryClient } from "../query-client.ts";
import { Button } from "../ui/button.tsx";
import { ChevronRight, FileText, Folder, RefreshCw } from "../ui/icons.ts";
import { PanelBody, PanelState } from "../ui/panel.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { invalidateProjectFiles, useProjectDir, useProjectFileSearch } from "../useProjectFiles.ts";
import { formatBytes } from "../upload.ts";
import type { FileReading } from "../use-kept-scroll.ts";
import { previewKindOfFile } from "./FileActions.tsx";
import type { PreviewFile } from "./FilePreview.tsx";
import { ImageLightbox } from "./ImageLightbox.tsx";
import { SearchField } from "./SearchField.tsx";
import { WorkPanel, WorkPanelDetailHeader } from "./WorkPanel.tsx";
import { WorkPanelReader } from "./WorkPanelFilePreview.tsx";

interface Reading extends FileReading {
  entry: ProjectFileEntry;
}

export interface FilesLocation {
  folderId: ProjectFolderId | null;
  relPath: string;
  query: string;
  opened: Reading | null;
  /** The folders open in the tree of the new desktop, from the one opened first. */
  expanded?: readonly string[];
  /** How far that tree is scrolled. The tree keeps it up to date in place. */
  treePosition?: Reading["position"];
}

interface ProjectFilesPanelProps {
  layout: "side" | "sheet" | "page";
  deviceKey: DeviceKey;
  pmId: PmId;
  folders: readonly ProjectFolder[];
  initial?: FilesLocation | undefined;
  onLocationChange?: (value: FilesLocation) => void;
  onClose: () => void;
  onBack?: () => void;
}

function DirectoryRows({ rows, showPath, onSelect }: {
  rows: readonly ProjectFileRow[]; showPath: boolean; onSelect: (entry: ProjectFileEntry) => void;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({ count: rows.length, getScrollElement: () => scroll.current, estimateSize: () => 36,
    getItemKey: i => rows[i]!.key, overscan: 5 });
  return <PanelBody mode="virtual" ref={scroll}>
    <ul className="relative" style={{ height: virtual.getTotalSize() }}>
      {virtual.getVirtualItems().map(v => {
        const row = rows[v.index]!;
        const Icon = row.entry.kind === "dir" ? Folder : FileText;
        const label = showPath ? row.entry.relPath : row.entry.name;
        return <li key={row.key} ref={virtual.measureElement} data-index={v.index} className="absolute inset-x-0 top-0" style={{ transform: `translateY(${v.start}px)` }}>
          <button type="button" title={label} onClick={() => onSelect(row.entry)}
            data-panel-row="standard"
            className="touch-target type-row flex h-8 w-full cursor-pointer items-center gap-2 rounded-sm px-[var(--row-bleed-x)] text-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-[-2px] pointer-coarse:min-h-11">
            <Icon className="size-4 shrink-0 text-muted-foreground" /><span title={label} className="min-w-0 flex-1 truncate text-left">{label}</span>
            {row.sizeLabel ? <span className="type-meta shrink-0 text-muted-foreground tabular-nums">{row.sizeLabel}</span> : <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
          </button>
        </li>;
      })}
    </ul>
  </PanelBody>;
}

export const ProjectFilesPanel = memo(function ProjectFilesPanel(props: ProjectFilesPanelProps) {
  const { folders, initial } = props;
  const [chosen, setChosen] = useState<ProjectFolderId>();
  const folder = folders.find(f => f.id === (chosen ?? initial?.folderId)) ?? folders.find(f => f.isMain) ?? folders[0];
  return <FolderContents key={folder?.id ?? "empty"} {...props} initial={chosen === undefined ? initial : undefined} folder={folder} chooseFolder={setChosen} />;
});

function FolderContents({ layout, deviceKey, pmId, folders, folder, chooseFolder, onClose, onBack, initial, onLocationChange }: ProjectFilesPanelProps & {
  folder: ProjectFolder | undefined; chooseFolder: (id: ProjectFolderId) => void;
}) {
  const saved = initial?.folderId === folder?.id ? initial : undefined;
  const [relPath, navigate] = useState(saved?.relPath ?? "");
  const [query, setQuery] = useState(saved?.query ?? "");
  const [opened, select] = useState<Reading | null>(saved?.opened ?? null);
  useLayoutEffect(() => {
    onLocationChange?.({ folderId: folder?.id ?? null, relPath, query, opened });
  }, [onLocationChange, folder?.id, relPath, query, opened]);
  const [image, setImage] = useState<PreviewFile | null>(null);
  const qc = useHubQueryClient();
  const client = useClient();
  const refresh = () => { void invalidateProjectFiles(qc, deviceKey, pmId); };
  const location = { deviceKey, pmId, folderId: folder?.id ?? null, enabled: !!folder };
  const dir = useProjectDir({ ...location, relPath });
  const term = query.trim();
  const search = useProjectFileSearch({ ...location, query: term });
  const rows = useMemo(() => {
    if (!term) return dir.data ? projectFileRowsOf(dir.data) : [];
    if (search.data?.query !== term) return [];
    return search.data.hits.map(hit => ({ key: hit.relPath, entry: { ...hit, kind: "file" as const }, sizeLabel: formatBytes(hit.size) }));
  }, [dir.data, term, search.data]);
  const selected = opened === null ? null : rows.find(row => row.entry.relPath === opened.entry.relPath && row.entry.kind === "file")?.entry;
  const listing = term ? search : dir;
  useEffect(() => {
    if (opened && !listing.isFetching && (listing.isError || (listing.isSuccess && !selected && !listing.data.truncated))) select(null);
  }, [opened, selected, listing.isSuccess, listing.isFetching, listing.isError, listing.data?.truncated]);
  const file = selected ?? (listing.data?.truncated ? opened?.entry : null);
  if (folder && opened && file && !listing.isError) return <WorkPanelReader layout={layout} position={opened.position} file={projectFilePreviewOf(pmId, folder.id, file, client.url)}
    onBack={() => select(null)} backLabel="Back to files" onClose={onClose} />;
  const pending = term ? search.isPending || search.data?.query !== term : dir.isPending;
  const failed = term ? search.isError : dir.isError;
  return <WorkPanel label="Files" layout={layout} header={<WorkPanelDetailHeader onBack={onBack ?? (layout === "page" ? onClose : undefined)} backLabel="Back to conversation"
    onClose={layout !== "page" ? onClose : undefined} title={<h1 className="type-panel-title truncate text-foreground">Files</h1>}
    actions={<Button variant="ghost" size="icon" title="Refresh" aria-label="Refresh" disabled={!folder} onClick={refresh}><RefreshCw {...HEADER_ICON} /></Button>} />}>
    {folder && <>
      <div className="panel-col-pad space-y-2 py-3">
        {folders.length > 1 && <Select value={String(folder.id)} onValueChange={id => chooseFolder(Number(id))}>
          <SelectTrigger variant="plain" className="max-w-full pl-0" aria-label="Project folder"><SelectValue /></SelectTrigger><SelectContent>
            {folders.map(f => <SelectItem key={f.id} value={String(f.id)}>{folderBaseName(f.path)}</SelectItem>)}
          </SelectContent></Select>}
        {(folders.length === 1 || relPath !== "") && <nav aria-label="Folder path" className="type-meta flex flex-wrap items-center gap-1 text-muted-foreground">
          {breadcrumbSegmentsOf(folders.length > 1 ? "Root" : folderBaseName(folder.path), relPath).map((s, i) =>
            <span key={s.relPath} className="inline-flex min-w-0 items-center gap-1">{i > 0 && <ChevronRight className="size-3" />}
              <button type="button" disabled={s.isCurrent} className="touch-target truncate hover:text-foreground" title={s.label}
                onClick={() => { navigate(s.relPath); setQuery(""); }}>{s.label}</button></span>)}
        </nav>}
        <SearchField label="Search files" value={query} onChange={setQuery} />
      </div>
      {dir.isFetching && dir.data && !term && <span role="status" className="panel-col-pad type-meta py-1 text-muted-foreground">Refreshing…</span>}
    </>}
    {failed ? <PanelState variant="error" message="Can't read this folder" onRetry={refresh} /> :
      !folder ? <PanelState variant="empty" message="No folders" /> :
      pending ? <PanelState variant="loading" /> :
      !rows.length ? <PanelState variant="empty" message={term ? "No matching files" : "Empty folder"} /> :
      <DirectoryRows key={relPath + "/" + term} rows={rows} showPath={!!term} onSelect={entry => {
        if (entry.kind === "dir") return navigate(entry.relPath);
        const file = projectFilePreviewOf(pmId, folder.id, entry, client.url);
        if (previewKindOfFile(file) === "image") setImage(file);
        else select({ entry, position: { top: 0, left: 0 } });
      }} />}
    {image && <ImageLightbox file={image} open onOpenChange={open => { if (!open) setImage(null); }} />}
    {(term ? search.data?.truncated : dir.data?.truncated) && <p className="panel-col-pad type-meta py-2 text-muted-foreground">Showing a limited list. Search to narrow the results.</p>}
  </WorkPanel>;
}
