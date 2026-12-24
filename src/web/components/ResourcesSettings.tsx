import { StatusShimmer } from "./StatusShimmer.tsx";
// Invariant: discard actions always open a confirmation dialog before removing user-owned files, and routine quota denominators stay hidden below RESOURCES_WARN_RATIO.
import { useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  type HeldResourceItem,
  type HeldResourceReason,
  type ResourcesSnapshot,
} from "../../shared/index.ts";
import { useReadEnded } from "../data-view.ts";
import { LOCAL_DEVICE, type DeviceKey } from "../devices.ts";
import { shortPath } from "../format.ts";
import { useHubQueryClient } from "../query-client.ts";
import { RESOURCES_QUERY_KEY, useResourcesModel, type CleanupSummary } from "../resources-model.ts";
import { useSettingsDeviceTarget, type SettingsComputer } from "../settings-device-target.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent, DialogFooter } from "../ui/dialog.tsx";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import { Switch } from "../ui/switch.tsx";
import { formatBytes } from "../upload.ts";
import { SettingsComputerRow } from "./SettingsComputerRow.tsx";
import { CollapsibleGroup, InfoAction, ReadonlyValue, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";

export interface ResourcesSettingsProps {
  readonly active?: boolean;
  readonly mobile?: boolean;
  readonly devices?: readonly SettingsComputer[] | null;
  readonly defaultDeviceKey?: DeviceKey;
}

const REASON_LABELS: Readonly<Record<HeldResourceReason, string>> = {
  uncommitted_changes: "Unsaved file edits",
  untracked_files: "Untracked files",
  git_op_in_progress: "Git operation paused",
  unmerged_branch: "Unmerged branch",
  probe_failed: "Could not inspect",
  graph_history: "Kept for task graph history",
  unverified_path: "Folder changed. Check it yourself",
  unmerged_ended_branch: "Unmerged branch",
  orphaned_temp_dir: "Leftover temp folder",
  leaked_process: "Leftover background process",
  shared_process: "Possibly shared process",
};

const TABLE_LABELS: Readonly<Record<string, string>> = {
  messages: "Chat messages",
  step_logs: "Activity logs",
  router_items: "Router & decisions",
  router_commands: "Router commands",
  task_graphs: "Task graphs",
  task_nodes: "Task steps",
  workers: "Worker records",
  sessions: "Sessions",
  conversations: "Conversations",
  pms: "Project managers",
  projects: "Projects",
  triggers: "Triggers",
  persona_changes: "Edit history",
  user_blockers: "User blockers",
};

function humanTableName(table: string): string {
  const mapped = TABLE_LABELS[table];
  if (mapped !== undefined) return mapped;
  const spaced = table.replaceAll("_", " ");
  return spaced === "" ? table : spaced[0]!.toUpperCase() + spaced.slice(1);
}

function humanDirectoryLabel(dir: { id: string; label: string }): string {
  return dir.id === "worktrees" ? "Worker workspaces" : dir.label;
}

function discardDialogTitle(item: HeldResourceItem): string {
  if (item.kind === "worktree") return "Delete workspace?";
  if (item.kind === "git_branch") return "Delete branch?";
  if (item.kind === "temp_dir") return "Delete temp folder?";
  return "Stop process?";
}

function resourceTarget(item: HeldResourceItem, compact: boolean): string {
  const path = (value: string) => compact ? shortPath(value) : value;
  if (item.kind === "worktree") return path(item.worktreePath);
  if (item.kind === "git_branch") return `${item.branch} (${path(item.repoFolder)})`;
  if (item.kind === "temp_dir") return path(item.tmpPath);
  return `PID ${item.pid} ${item.command}`.trim();
}

function summarizeCleanup(res: CleanupSummary): string {
  const parts: string[] = [];
  if (res.purgedDbRows > 0) parts.push(`${res.purgedDbRows} old records`);
  if (res.removedFiles > 0) parts.push(`${res.removedFiles} files`);
  if (res.removedWorktrees > 0) parts.push(`${res.removedWorktrees} workspaces`);
  if (res.removedBranches > 0) parts.push(`${res.removedBranches} branches`);
  if (res.removedTempDirs > 0) parts.push(`${res.removedTempDirs} temp folders`);
  if (res.reapedProcesses > 0) parts.push(`${res.reapedProcesses} processes`);
  return parts.length === 0 ? "Nothing to clean" : `Cleaned ${parts.join(", ")}`;
}

function HeldItemRow({
  item,
  mobile,
  busy,
  onToggleKeep,
  onDiscardClick,
}: {
  item: HeldResourceItem;
  mobile: boolean;
  busy: boolean;
  onToggleKeep: () => void;
  onDiscardClick: () => void;
}) {
  const targetId = useId();
  const kept = item.keptAt !== null;
  const detail = (
    <div className="grid grid-cols-1 gap-1">
      {!mobile && <p id={targetId} className="font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{resourceTarget(item, false)}</p>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 tabular-nums">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          {mobile && !kept && <span aria-hidden="true" className="size-2 rounded-full shrink-0 bg-caution" />}
          <span>{REASON_LABELS[item.reason]}</span>
        </span>
        {item.projectName && <span>{item.projectName}</span>}
        {item.bytes !== null && <span>{formatBytes(item.bytes)}</span>}
        {item.kind === "git_branch" && item.commitsAhead !== null && (
          <span>{item.commitsAhead === 1 ? "1 commit ahead" : `${item.commitsAhead} commits ahead`}</span>
        )}
      </div>
      {item.samplePaths.length > 0 && (
        <div className={`font-mono text-xs text-muted-foreground ${mobile ? "truncate" : "whitespace-pre-wrap [overflow-wrap:anywhere]"}`} title={mobile ? item.samplePaths.join("\n") : undefined}>
          {item.samplePaths.join(mobile ? ", " : "\n")}
          {item.kind === "worktree" && item.dirtyCount > item.samplePaths.length
            ? ` +${item.dirtyCount - item.samplePaths.length} more`
            : ""}
        </div>
      )}
    </div>
  );

  const row = (
    <SettingsRow label={item.label} detail={detail}>
      {() => (
        <span className="info-actions">
          {item.reason !== "graph_history" && item.reason !== "unverified_path" && (
            <InfoAction disabled={busy} aria-describedby={mobile ? undefined : targetId} onClick={onToggleKeep}>
              {busy && <BusyIcon className="size-3.5" aria-hidden="true" />}
              {kept ? "Allow cleanup" : "Keep"}
            </InfoAction>
          )}
          {item.reason !== "unverified_path" && (
            <InfoAction danger disabled={busy} aria-describedby={mobile ? undefined : targetId} onClick={onDiscardClick}>
              {item.kind === "process" ? "Stop…" : "Delete…"}
            </InfoAction>
          )}
        </span>
      )}
    </SettingsRow>
  );
  return mobile ? row : <div className="resource-item" role="group" aria-label={item.label}>{row}</div>;
}

function Flagged({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-2 text-foreground">
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-caution" />
      <span>{children}</span>
    </span>
  );
}

function ResourceStat({ label, value, detail, mobile }: { label: string; value: string; detail?: ReactNode; mobile: boolean }) {
  return mobile ? (
    <div role="group" aria-label={label} className="settings-tile">
      <div className="settings-tile-body">
        <span className="settings-stat">{value}</span>
        <span className="settings-name">{label}</span>
        {detail !== undefined && <span className="settings-meta flex flex-wrap gap-x-3 tabular-nums">{detail}</span>}
      </div>
    </div>
  ) : (
    <div role="group" aria-label={label}>
      <dt>{label}</dt>
      <dd className="tabular-nums">{value}</dd>
      {detail !== undefined && <dd className="settings-meta flex flex-wrap gap-x-3 tabular-nums">{detail}</dd>}
    </div>
  );
}

function OverviewGroup({
  mobile,
  snapshot,
  refreshing,
  cleaning,
  lastCleanup,
  onRefresh,
  onRunCleanup,
}: {
  mobile: boolean;
  snapshot: ResourcesSnapshot;
  refreshing: boolean;
  cleaning: boolean;
  lastCleanup: CleanupSummary | null;
  onRefresh: () => void;
  onRunCleanup: () => void;
}) {
  const Facts = mobile ? "div" : "dl";
  const dbBytes = snapshot.database.fileBytes + snapshot.database.walBytes;
  const dbWarnTable = snapshot.database.tables.find((t) => t.warning);
  const storageBytes = snapshot.directories.reduce((sum, d) => sum + d.bytes, 0);
  const storageWarn = snapshot.directories.find((d) => d.warning);
  const activeBranches = snapshot.branches.reduce((sum, r) => sum + r.activeCount, 0);
  const cleanableBranches = snapshot.branches.reduce((sum, r) => sum + r.mergedCleanableCount, 0);
  const heldBranches = snapshot.branches.reduce((sum, r) => sum + r.unmergedHeldCount, 0);
  const heldWorktrees = snapshot.held.filter((h) => h.kind === "worktree" && !(mobile && h.keptAt !== null)).length;

  const workspaceParts: string[] = [];
  if (activeBranches > 0) workspaceParts.push(`${activeBranches} active`);
  if (cleanableBranches > 0) workspaceParts.push(`${cleanableBranches} ready to clean`);
  if (heldWorktrees + heldBranches > 0) workspaceParts.push(`${heldWorktrees + heldBranches} ${mobile ? "to review" : "pending or kept"}`);

  const dbDetail = dbWarnTable ? (
    <Flagged>{`${humanTableName(dbWarnTable.table)} ${dbWarnTable.rows.toLocaleString("en-US")} / ${dbWarnTable.rowLimit?.toLocaleString("en-US")}`}</Flagged>
  ) : snapshot.database.freelistBytes >= 1024 * 1024 ? (
    `${formatBytes(snapshot.database.freelistBytes)} freeable`
  ) : undefined;

  const storageDetail = storageWarn ? (
    <Flagged>
      {storageWarn.maxBytes !== null
        ? `${humanDirectoryLabel(storageWarn)} ${formatBytes(storageWarn.bytes)} / ${formatBytes(storageWarn.maxBytes)}`
        : `${humanDirectoryLabel(storageWarn)} ${storageWarn.fileCount} / ${storageWarn.maxFiles} files`}
    </Flagged>
  ) : undefined;

  const actionBar = (
    <span className="info-actions">
      <InfoAction disabled={refreshing || cleaning} onClick={onRefresh}>
        {refreshing && <BusyIcon className="size-3.5" aria-hidden="true" />}
        Refresh
      </InfoAction>
      <InfoAction disabled={cleaning || refreshing} onClick={onRunCleanup}>
        {cleaning && <BusyIcon className="size-3.5" aria-hidden="true" />}
        Clean up
      </InfoAction>
    </span>
  );

  return (
    <SettingsGroup title="Summary" action={actionBar} bare>
      <Facts className={mobile ? "settings-grid" : "resource-facts"} data-cols={mobile ? "4" : undefined} data-kind={mobile ? "stats" : undefined}>
        <ResourceStat mobile={mobile} label="Chat & app data" value={formatBytes(dbBytes)} detail={dbDetail} />
        <ResourceStat mobile={mobile} label="Files & workspaces" value={formatBytes(storageBytes)} detail={storageDetail} />
        <ResourceStat mobile={mobile}
          label="Worker workspaces"
          value={String(activeBranches + cleanableBranches + heldWorktrees + heldBranches)}
          detail={workspaceParts.length === 0 ? undefined : workspaceParts.map((part) => <span key={part}>{part}</span>)}
        />
        <ResourceStat mobile={mobile}
          label="Background processes"
          value={String(snapshot.processes.trackedCount)}
          detail={snapshot.processes.leakedCount > 0 ? <Flagged>{`${snapshot.processes.leakedCount} leftover`}</Flagged> : undefined}
        />
      </Facts>
      {lastCleanup !== null && <p className="settings-meta mt-3 tabular-nums">{summarizeCleanup(lastCleanup)}</p>}
    </SettingsGroup>
  );
}

function BreakdownHeading({ children }: { children: string }) {
  return <h3 className="type-section-label flex min-h-8 items-center pt-1 text-muted-foreground">{children}</h3>;
}

function StorageDetailsGroup({ snapshot }: { snapshot: ResourcesSnapshot }) {
  const directories = [...snapshot.directories].sort((a, b) => b.bytes - a.bytes);
  const topTables = snapshot.database.tables
    .filter((t) => t.rows > 0 || (t.bytes ?? 0) > 0)
    .sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1))
    .slice(0, 8);
  return (
    <CollapsibleGroup title="Storage breakdown" summary={formatBytes(snapshot.totalDiskBytes)}>
      {directories.length > 0 && <BreakdownHeading>Folders</BreakdownHeading>}
      {directories.map((dir) => (
        <SettingsRow
          key={dir.id}
          label={humanDirectoryLabel(dir)}
          detail={
            dir.warning ? (
              <span className="inline-flex items-center gap-1.5 tabular-nums">
                <span aria-hidden="true" className="size-2 rounded-full shrink-0 bg-caution" />
                <span>
                  {dir.maxBytes !== null
                    ? `${formatBytes(dir.bytes)} / ${formatBytes(dir.maxBytes)}`
                    : `${dir.fileCount} / ${dir.maxFiles} files`}
                </span>
              </span>
            ) : dir.fileCount > 0 ? (
              <span className="tabular-nums">{dir.fileCount === 1 ? "1 file" : `${dir.fileCount.toLocaleString("en-US")} files`}</span>
            ) : undefined
          }
        >
          {(id) => (
            <ReadonlyValue id={id}>
              <span className="storage-size tabular-nums">{dir.truncated ? `${formatBytes(dir.bytes)}+` : formatBytes(dir.bytes)}</span>
            </ReadonlyValue>
          )}
        </SettingsRow>
      ))}
      {topTables.length > 0 && <BreakdownHeading>Database</BreakdownHeading>}
      {topTables.map((table) => (
        <SettingsRow
          key={table.table}
          label={humanTableName(table.table)}
          detail={
            <span className="tabular-nums">
              {table.warning && table.rowLimit !== null
                ? `${table.rows.toLocaleString("en-US")} / ${table.rowLimit.toLocaleString("en-US")} records`
                : `${table.rows.toLocaleString("en-US")} records`}
            </span>
          }
        >
          {(id) => (
            <ReadonlyValue id={id}>
              <span className="storage-size tabular-nums">{table.bytes === null ? "—" : formatBytes(table.bytes)}</span>
            </ReadonlyValue>
          )}
        </SettingsRow>
      ))}
    </CollapsibleGroup>
  );
}

function DiscardContents({ item, busy, mobile, cancelRef, onCancel, onConfirm }: {
  item: HeldResourceItem;
  busy: boolean;
  mobile: boolean;
  cancelRef: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onConfirm: (deleteBranch: boolean) => void;
}) {
  const [deleteBranch, setDeleteBranch] = useState(false);
  return (
    <>
      <div className={mobile ? "grid grid-cols-1 gap-4" : "resource-confirm-details grid min-h-0 grid-cols-1 gap-4 overflow-y-auto"}>
        <div className="grid grid-cols-1 gap-1.5">
          <p className="text-minor font-medium [overflow-wrap:anywhere]">{item.label}</p>
          <p className="font-mono text-xs break-all text-muted-foreground">{resourceTarget(item, mobile)}</p>
          <div className="flex flex-wrap items-center gap-x-3 text-minor text-muted-foreground tabular-nums">
            <span>{REASON_LABELS[item.reason]}</span>
            {item.bytes !== null && <span>{formatBytes(item.bytes)}</span>}
          </div>
          {item.samplePaths.length > 0 && (
            <p className="rounded-sm bg-panel px-3 py-2 font-mono text-xs whitespace-pre-wrap break-all text-muted-foreground">
              {item.samplePaths.join("\n")}
            </p>
          )}
        </div>
        {item.kind === "worktree" && item.branch !== null && (
          <div>
            <SettingsRow label={`Also delete branch ${item.branch}`}>
              {(id) => (
                <Switch
                  id={id}
                  aria-label={`Also delete branch ${item.branch}`}
                  checked={deleteBranch}
                  disabled={busy}
                  onCheckedChange={setDeleteBranch}
                />
              )}
            </SettingsRow>
          </div>
        )}
      </div>
      <DialogFooter>
        <Button ref={cancelRef} variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          size="sm"
          className="settings-destructive"
          disabled={busy}
          onClick={() => onConfirm(item.kind === "worktree" && deleteBranch)}
        >
          {busy && <BusyIcon aria-hidden="true" />}
          {item.kind === "process" ? "Stop process" : "Delete"}
        </Button>
      </DialogFooter>
    </>
  );
}

function DiscardConfirmDialog({ item, busy, mobile, onClose, onConfirm }: {
  item: HeldResourceItem | null;
  busy: boolean;
  mobile: boolean;
  onClose: () => void;
  onConfirm: (deleteBranch: boolean) => void;
}) {
  const cancel = useRef<HTMLButtonElement | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLElement | null>(null);
  return (
    <Dialog open={item !== null} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent
        title={item ? discardDialogTitle(item) : "Delete item?"}
        className={mobile ? "max-w-110" : "settings-subsurface max-w-110"}
        onOpenAutoFocus={(event) => {
          if (mobile) return;
          trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          panel.current = trigger.current?.closest('[role="tabpanel"]') ?? null;
          if (cancel.current) {
            event.preventDefault();
            cancel.current.focus({ preventScroll: true });
          }
        }}
        onCloseAutoFocus={(event) => {
          const target = trigger.current?.isConnected ? trigger.current : panel.current;
          if (target?.isConnected && target !== document.body) {
            event.preventDefault();
            target.focus({ preventScroll: true });
          }
          trigger.current = null;
          panel.current = null;
        }}
      >
        {item && <DiscardContents item={item} busy={busy} mobile={mobile} cancelRef={cancel} onCancel={onClose} onConfirm={onConfirm} />}
      </DialogContent>
    </Dialog>
  );
}

export function ResourcesSettings({
  active = true,
  mobile = false,
  devices = null,
  defaultDeviceKey = LOCAL_DEVICE,
}: ResourcesSettingsProps): ReactNode {
  const target = useSettingsDeviceTarget(devices, defaultDeviceKey);
  const model = useResourcesModel({ deviceKey: target.deviceKey, enabled: active });
  const [pendingDiscard, setPendingDiscard] = useState<HeldResourceItem | null>(null);
  const resourcesKey = useMemo(() => RESOURCES_QUERY_KEY(target.deviceKey), [target.deviceKey]);
  useReadEnded(useHubQueryClient(), resourcesKey, () => setPendingDiscard(null), { partly: true });
  // A confirmation names an item on one computer, so it closes when the page falls back to another computer.
  const [discardDevice, setDiscardDevice] = useState(target.deviceKey);
  if (discardDevice !== target.deviceKey) {
    setDiscardDevice(target.deviceKey);
    setPendingDiscard(null);
  }

  const handleConfirmDiscard = async (deleteBranch: boolean) => {
    if (pendingDiscard === null) return;
    const res = await model.decide({
      kind: pendingDiscard.kind,
      targetKey: pendingDiscard.targetKey,
      action: "discard",
      ...(deleteBranch ? { deleteBranch: true } : {}),
    });
    if (res !== null) setPendingDiscard((current) => current === pendingDiscard ? null : current);
  };

  const heldRow = (item: HeldResourceItem) => {
    const key = `${item.kind}:${item.targetKey}`;
    return (
      <HeldItemRow
        key={key}
        item={item}
        busy={model.decidingKey === key}
        mobile={mobile}
        onToggleKeep={() => void model.decide({ kind: item.kind, targetKey: item.targetKey, action: item.keptAt === null ? "keep" : "unkeep" })}
        onDiscardClick={() => setPendingDiscard(item)}
      />
    );
  };
  const overview = model.snapshot !== null && (
    <OverviewGroup
      mobile={mobile}
      snapshot={model.snapshot}
      refreshing={model.refreshing}
      cleaning={model.cleaning}
      lastCleanup={model.lastCleanup}
      onRefresh={model.refresh}
      onRunCleanup={model.runCleanup}
    />
  );

  return (
    <>
      <SettingsComputerRow computers={target.selectableComputers} value={target.deviceKey} onChange={target.selectDevice} />

      {model.loading && (
        <div className="flex items-center justify-center gap-2 py-6 text-minor text-muted-foreground">
          <StatusShimmer text="Loading…" />
        </div>
      )}

      {model.loadError !== null && (
        <SettingsGroup label="Resources error">
          <div className="flex items-center justify-center gap-4.5 py-4">
            <RowError error={model.loadError} />
            <InfoAction onClick={model.refresh}>Retry</InfoAction>
          </div>
        </SettingsGroup>
      )}

      {model.actionError !== null && (
        <RowError error={model.actionError} />
      )}

      {model.snapshot !== null && (
        <>
          {mobile && overview}
          {model.partitioned.needsDecision.length > 0 ? (
            <SettingsGroup
              title="Needs review"
              className={mobile ? "" : "resource-review"}
              badge={mobile ? <span className="settings-count">{model.partitioned.needsDecision.length}</span> : <span className="settings-meta tabular-nums">({model.partitioned.needsDecision.length})</span>}
            >
              {!mobile && model.snapshot.heldTruncated && model.snapshot.attentionCount > model.partitioned.needsDecision.length && (
                <p className="settings-meta">Showing {model.partitioned.needsDecision.length} of {model.snapshot.attentionCount} pending items.</p>
              )}
              {model.partitioned.needsDecision.map(heldRow)}
            </SettingsGroup>
          ) : !mobile && model.snapshot.attentionCount === 0 ? (
            <p className="settings-meta mb-4">No resources need review.</p>
          ) : null}
          {!mobile && overview}

          <SettingsGroup>
            <StorageDetailsGroup snapshot={model.snapshot} />
            {model.partitioned.kept.length > 0 && (
              <CollapsibleGroup title="Kept" summary={String(model.partitioned.kept.length)}>
                {model.partitioned.kept.map(heldRow)}
              </CollapsibleGroup>
            )}
          </SettingsGroup>
        </>
      )}

      <DiscardConfirmDialog
        mobile={mobile}
        item={pendingDiscard}
        busy={pendingDiscard !== null && model.decidingKey === `${pendingDiscard.kind}:${pendingDiscard.targetKey}`}
        onClose={() => setPendingDiscard(null)}
        onConfirm={(deleteBranch) => void handleConfirmDiscard(deleteBranch)}
      />
    </>
  );
}
