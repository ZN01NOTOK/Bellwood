import type { ResourcesSnapshot } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { humanDirectoryLabel, summarizeCleanup } from "../../resource-labels.ts";
import type { UseResourcesModelResult } from "../../resources-model.ts";
import { TargetButton } from "../../ui/button.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { storageSize } from "./storage-size.ts";

export function StorageRows({ snapshot, model, locked }: { snapshot: ResourcesSnapshot; model: UseResourcesModelResult; locked: boolean }) {
  const { database, directories } = snapshot;
  const { cleaning, lastCleanup } = model;
  const entries = directories.map(dir => ({
    id: dir.id, label: humanDirectoryLabel(dir), bytes: dir.bytes, truncated: dir.truncated,
    warning: dir.warning ? dir.maxBytes === null ? dir.fileCount + " of " + dir.maxFiles + " files" : "Limit " + storageSize(dir.maxBytes) : null,
  }));
  entries.push({ id: "database", label: "Database", bytes: database.fileBytes + database.walBytes, truncated: false, warning: null });
  const summary = lastCleanup && summarizeCleanup(lastCleanup);
  return (
    <div>
      <GroupTitle name="Storage" end={storageSize(snapshot.totalDiskBytes)} />
      <TargetSettingsRow label="Can be freed" value={lastCleanup && !database.freelistBytes ? "Nothing left" : storageSize(database.freelistBytes) + " in database"}
        control={<TargetButton off={locked} busy={cleaning} onClick={model.runCleanup}>Clean up</TargetButton>} />
      {summary && summary !== "Nothing to clean" && <TargetSettingsRow label={summary} />}
      {entries.sort((a, b) => b.bytes - a.bytes).map(entry => (
        <TargetSettingsRow key={entry.id} label={entry.label} value={storageSize(entry.bytes) + (entry.truncated ? "+" : "")} error={entry.warning} />
      ))}
    </div>
  );
}
