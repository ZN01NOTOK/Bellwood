import { useRef } from "react";
import type { FilesLocation } from "../../../components/ProjectFilesPanel.tsx";
import type { DeviceKey } from "../../../devices.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Empty, LoadFailed } from "../../../ui/empty.tsx";
import { TargetField } from "../../../ui/input.tsx";
import { Loader } from "../../../ui/loader.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { Folder, Search, X } from "../../../ui/target-icons.ts";
import { FileRows } from "./FileRows.tsx";
import { OpenFile } from "./OpenFile.tsx";
import { useFilesPage } from "./use-files-page.ts";
import type { FilesVisit } from "./use-files-page.ts";

/** The files of a project: a tree that opens in place, a search, and the file that was opened from them. */
export function FilesPage({ deviceKey, files, onLocationChange, onBack, onClose }: {
  deviceKey: DeviceKey;
  files: FilesVisit;
  /** Remembers where the reader is, so that this page can come back to it. Keep the function itself between renders. */
  onLocationChange: (location: FilesLocation) => void;
  onBack?: (() => void) | undefined;
  onClose: () => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const { query, setQuery, select, closeFile, selectedKey, position, listKey, body, canSearch, file } = useFilesPage(deviceKey, files, onLocationChange);
  if (file) return <OpenFile file={file.preview} position={file.position} onBack={closeFile} backLabel="Back to files" onClose={onClose} />;
  const clear = () => {
    setQuery("");
    field.current?.focus();
  };
  return (
    <TargetPanel title="Files" mode="fill" onBack={onBack} onClose={onClose}>
      {canSearch && (
        <div className="px-3 pb-2">
          <TargetField
            ref={field}
            icon={<Search />}
            aria-label="Search files"
            placeholder="Search files"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            end={query === "" ? null : <TargetIconButton size="tiny" quiet aria-label="Clear" onClick={clear}><X /></TargetIconButton>}
          />
        </div>
      )}
      {body.kind === "loading" && <Loader size="page" />}
      {body.kind === "failed" && <LoadFailed busy={body.isBusy} onRetry={body.onRetry}>{body.text}</LoadFailed>}
      {body.kind === "nothing" && (
        body.reason === "noMatches" ? <Empty icon={Search}>No matches</Empty>
        : <Empty icon={Folder}>{body.reason === "noFolders" ? "No folders" : "This folder is empty"}</Empty>
      )}
      {body.kind === "rows" && <FileRows key={listKey} rows={body.rows} position={position} selectedKey={selectedKey} onSelect={select} />}
    </TargetPanel>
  );
}
