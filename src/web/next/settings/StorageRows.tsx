import type { ResourcesSnapshot } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { humanDirectoryLabel, summarizeCleanup } from "../../resource-labels.ts";
import type { UseResourcesModelResult } from "../../resources-model.ts";
import { TargetButton } from "../../ui/button.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { storageSize } from "./storage-size.ts";

/** Where the disk space goes, the largest first. Which folders there are is known only from the answer. */
function entriesOf({ database, directories }: ResourcesSnapshot) {
  const entries = directories.map(dir => ({
    id: dir.id, label: humanDirectoryLabel(dir), bytes: dir.bytes, truncated: dir.truncated,
    warning: dir.warning ? dir.maxBytes === null ? dir.fileCount + " of " + dir.maxFiles + " files" : "Limit " + storageSize(dir.maxBytes) : null,
  }));
  entries.push({ id: "database", label: "Database", bytes: database.fileBytes + database.walBytes, truncated: false, warning: null });
  return entries.sort((a, b) => b.bytes - a.bytes);
}

export function StorageRows({ model, unknown, locked }: { model: UseResourcesModelResult; unknown: "loading" | "failed" | undefined; locked: boolean }) {
  const { snapshot, cleaning, lastCleanup } = model;
  const free = snapshot?.database.freelistBytes ?? 0;
  const summary = lastCleanup && summarizeCleanup(lastCleanup);
  return (
    <div>
      <GroupTitle name="Storage" {...(snapshot ? { end: storageSize(snapshot.totalDiskBytes) } : {})} />
      <TargetSettingsRow label="Can be freed" unknown={unknown} value={lastCleanup && !free ? "Nothing left" : storageSize(free) + " in database"}
        control={<TargetButton off={locked} busy={cleaning} onClick={model.runCleanup}>Clean up</TargetButton>} />
      {summary && summary !== "Nothing to clean" && <TargetSettingsRow label={summary} />}
      {snapshot && entriesOf(snapshot).map(entry => (
        <TargetSettingsRow key={entry.id} label={entry.label} value={storageSize(entry.bytes) + (entry.truncated ? "+" : "")} error={entry.warning} />
      ))}
    </div>
  );
}
