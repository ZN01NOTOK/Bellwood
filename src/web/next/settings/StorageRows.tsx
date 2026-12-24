import { useState } from "react";
import type { ResourcesSnapshot } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { humanDirectoryLabel, humanTableName, summarizeCleanup } from "../../resource-labels.ts";
import type { UseResourcesModelResult } from "../../resources-model.ts";
import { TargetButton } from "../../ui/button.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { formatBytes } from "../../upload.ts";

export function StorageRows({ snapshot, model, locked }: { snapshot: ResourcesSnapshot; model: UseResourcesModelResult; locked: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const { database, directories, processes, branches } = snapshot;
  const { cleaning, lastCleanup } = model;
  const summary = lastCleanup && summarizeCleanup(lastCleanup);
  return (
    <div>
      <GroupTitle name="Storage" end={formatBytes(snapshot.totalDiskBytes)} />
      <TargetSettingsRow label="Can be freed" value={summary === "Nothing to clean" ? "Nothing left" : formatBytes(database.freelistBytes) + " in database"}
        control={<TargetButton off={locked} busy={cleaning} onClick={model.runCleanup}>Clean up</TargetButton>} />
      {summary && summary !== "Nothing to clean" && <TargetSettingsRow label={summary} />}
      {[...directories].sort((a, b) => b.bytes - a.bytes).map(dir => (
        <TargetSettingsRow key={dir.id} label={humanDirectoryLabel(dir)}
          value={formatBytes(dir.bytes) + (dir.truncated ? "+" : "")}
          error={dir.warning ? dir.maxBytes === null ? dir.fileCount + " of " + dir.maxFiles + " files" : "Limit " + formatBytes(dir.maxBytes) : null} />
      ))}
      <TargetSettingsRow label="Database" value={formatBytes(database.fileBytes + database.walBytes)} expanded={expanded} onOpen={() => setExpanded(!expanded)} />
      {expanded && database.tables.map(table => <TargetSettingsRow key={table.table} label={humanTableName(table.table)}
        value={table.rows + " records" + (table.bytes === null ? "" : ", " + formatBytes(table.bytes))}
        error={table.warning ? "Limit " + table.rowLimit + " records" : null} />)}
      <TargetSettingsRow label="Background processes" value={String(processes.trackedCount)} error={processes.leakedCount ? processes.leakedCount + " leftover" : null} />
      <TargetSettingsRow label="Branches" value={branches.reduce((n, b) => n + b.activeCount, 0) + " active, " + branches.reduce((n, b) => n + b.mergedCleanableCount, 0) + " ready to clean"} />
    </div>
  );
}
