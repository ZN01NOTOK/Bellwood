import { useMutation, useQuery } from "@tanstack/react-query";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import {
  MAX_PERSONA_BYTES,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_MAX_FILES,
  MEMORY_RULES,
  PM_MEMORY_SOFT_WARN_RATIO,
  checkMemoryFilePath,
  formatMemoryBytes,
  localDayFromMs,
  memoryOwnerKey,
  utf8Bytes,
  type LocalDay,
  type MemoryFinding,
  type MemoryOwner,
  type MemoryTreeItem,
} from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { errorText, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { MINUTE_TICK_MS } from "../limits.ts";
import {
  commitMemoryFileDelete,
  commitMemoryFileWrite,
  findingItemOf,
  memoryAuditViewOf,
  memoryFileGenId,
  memoryFileQueryKey,
  memoryOwnerTreeLimit,
  memoryTreeGenId,
  memoryTreeNodesOf,
  memoryTreeQueryKey,
  type MemoryFindingItem,
  type MemoryMeter,
  type MemoryTreeRow,
} from "../memory-model.ts";
import { guardedQueryFn, useHubQueryClient } from "../query-client.ts";
import { useNow } from "../useNow.ts";
import { Button } from "../ui/button.tsx";
import { FileText, Folder, Loader2, TriangleAlert } from "../ui/icons.ts";
import { Input, Textarea } from "../ui/input.tsx";
import { INFO_ROW, InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";

const EMPTY_TREE: readonly MemoryTreeItem[] = [];
const METER_BAR_COLORS = { normal: "bg-brand-ink", high: "bg-caution", over: "bg-danger" } as const;
const METER_TEXT_COLORS = { normal: "text-muted-foreground", high: "text-warn-foreground", over: "text-danger" } as const;
const DEPTH_INDENT = ["", "pl-4", "pl-8"] as const;
const SOFT_FILE_COUNT = Math.ceil(MEMORY_MAX_FILES * PM_MEMORY_SOFT_WARN_RATIO);
const SOFT_FILE_BYTES = Math.ceil(MEMORY_FILE_MAX_BYTES * PM_MEMORY_SOFT_WARN_RATIO);

export interface MemoryEditorProps {
  owner: MemoryOwner;
  savedText: string;
  syncKey: string;
  rev?: number;
  initialFindings?: readonly MemoryFinding[];
  readOnly: boolean;
  saving: boolean;
  saveError?: ErrorLike;
  onSave: (text: string) => void;
  onFilesChanged?: () => void;
  today?: LocalDay;
}

const MemoryBudgetMeter = memo(function MemoryBudgetMeter({
  meter,
  findingCount,
  blockingCount,
}: {
  meter: MemoryMeter;
  findingCount: number;
  blockingCount: number;
}) {
  return (
    <div className="mb-2 grid gap-1.5">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className={cn("font-medium tabular-nums", METER_TEXT_COLORS[meter.tone])}>{meter.label}</span>
        {findingCount > 0 && (
          <span className={cn("shrink-0 font-medium tabular-nums", blockingCount > 0 ? "text-danger" : "text-warn-foreground")}>
            {findingCount === 1 ? "1 issue" : `${findingCount} issues`}
          </span>
        )}
      </div>
      <div
        role="progressbar"
        aria-label="Resident memory usage"
        aria-valuemin={0}
        aria-valuemax={meter.limit}
        aria-valuenow={meter.bytes}
        aria-valuetext={meter.label}
        className="h-1.5 overflow-hidden rounded-xs bg-border"
      >
        <div
          className={cn("h-full rounded-xs transition-[width] duration-150 motion-reduce:transition-none", METER_BAR_COLORS[meter.tone])}
          style={{ width: `${meter.percent}%` }}
        />
      </div>
    </div>
  );
});

const MemoryFindingsList = memo(function MemoryFindingsList({
  items,
}: {
  items: readonly MemoryFindingItem[];
}) {
  if (items.length === 0) return null;
  return (
    <ul aria-label="Memory findings" className="mt-2 grid grid-cols-1 gap-1.5">
      {items.map((item) => (
        <li key={item.key} className="flex items-start gap-2 text-xs leading-5">
          <TriangleAlert
            className={cn("mt-0.5 size-3.5 shrink-0", item.blocksAgentWrite ? "text-danger" : "text-warn-foreground")}
          />
          <span
            className={cn(
              "min-w-0 flex-1 break-words [overflow-wrap:anywhere]",
              item.blocksAgentWrite ? "text-danger" : "text-warn-foreground",
            )}
          >
            {item.text}
          </span>
        </li>
      ))}
    </ul>
  );
});

function EditMemoryFileRow({
  owner,
  path,
  readOnly,
  onClose,
  onChanged,
}: {
  owner: MemoryOwner;
  path: string;
  readOnly: boolean;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const client = useClient();
  const qc = useHubQueryClient();
  const detailKey = useMemo(() => memoryFileQueryKey(client.device, owner, path), [client.device, owner, path]);
  const detailGenId = useMemo(() => memoryFileGenId(client.device, owner, path), [client.device, owner, path]);
  const { data, isPending, error, refetch } = useQuery(
    {
      queryKey: detailKey,
      queryFn: guardedQueryFn(qc, detailGenId, detailKey, () => client.fetchMemoryFile(owner, path)),
      staleTime: 0,
    },
    qc,
  );
  const [draft, setDraft] = useState<string | null>(null);
  const content = draft ?? data?.content ?? "";
  const dirty = !readOnly && data !== undefined && content !== data.content;
  const bytes = utf8Bytes(content);
  const contentProblem = bytes > MEMORY_FILE_MAX_BYTES ? "File can be at most 64 KB" : null;
  const nearLimit = contentProblem === null && bytes >= SOFT_FILE_BYTES;

  const save = useMutation(
    {
      mutationFn: (nextContent: string) => client.putMemoryFile(owner, path, { content: nextContent }),
      onSuccess: (res) => {
        commitMemoryFileWrite(qc, client.device, owner, res.file, res.totalBytes);
        setDraft(null);
        onChanged?.();
        onClose();
      },
    },
    qc,
  );

  if (isPending) {
    return (
      <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
        <Loader2 className="size-3.5" />
        Loading…
      </div>
    );
  }
  if (error && data === undefined) {
    return (
      <div className="flex items-center justify-between gap-2 py-1.5">
        <RowError error={errorText(error)} />
        <InfoAction onClick={() => void refetch()}>Retry</InfoAction>
      </div>
    );
  }
  return (
    <div className="grid grid-cols-1 gap-2 py-2 pl-4">
      <Textarea
        aria-label={`${path} content`}
        rows={6}
        disabled={readOnly || save.isPending}
        variant="bare"
        className="max-h-72 font-mono"
        value={content}
        onChange={(e) => {
          if (!readOnly) setDraft(e.target.value);
        }}
      />
      {contentProblem !== null ? (
        <RowError>{contentProblem}</RowError>
      ) : nearLimit ? (
        <p className="text-xs text-warn-foreground tabular-nums">
          {formatMemoryBytes(bytes, "en")} of {formatMemoryBytes(MEMORY_FILE_MAX_BYTES, "en")}
        </p>
      ) : null}
      {save.error && <RowError error={errorText(save.error)} />}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={save.isPending} onClick={onClose}>
          {readOnly ? "Close" : "Cancel"}
        </Button>
        {!readOnly && (
          <Button
            type="button"
            size="sm"
            disabled={!dirty || contentProblem !== null || save.isPending}
            onClick={() => save.mutate(content)}
          >
            {save.isPending && <Loader2 />}
            Save
          </Button>
        )}
      </div>
    </div>
  );
}

function FileTreeItemRow({
  owner,
  row,
  readOnly,
  editing,
  onToggleEdit,
  onCloseEdit,
  onChanged,
}: {
  owner: MemoryOwner;
  row: MemoryTreeRow;
  readOnly: boolean;
  editing: boolean;
  onToggleEdit: () => void;
  onCloseEdit: () => void;
  onChanged?: () => void;
}) {
  const client = useClient();
  const qc = useHubQueryClient();
  const [confirmDelete, setConfirmDelete] = useState(false);

  const remove = useMutation(
    {
      mutationFn: () => client.deleteMemoryFile(owner, row.path),
      onSuccess: () => {
        commitMemoryFileDelete(qc, client.device, owner, row.path);
        setConfirmDelete(false);
        onCloseEdit();
        onChanged?.();
      },
    },
    qc,
  );

  const indent = DEPTH_INDENT[Math.min(row.depth, DEPTH_INDENT.length - 1)]!;
  return (
    <li className="py-0.5">
      <div className={cn(INFO_ROW, "flex-wrap justify-between gap-x-3 gap-y-1")}>
        <div className={cn("flex min-w-0 flex-1 items-center gap-2", indent)}>
          <FileText className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate font-mono text-minor text-foreground" title={row.path}>
            {row.name}
          </span>
          {row.indexed ? (
            <span className="shrink-0 rounded-xs bg-panel px-2 text-xs leading-5 font-medium text-muted-foreground">
              indexed
            </span>
          ) : (
            <span className="tool-badge shrink-0 px-2 text-xs leading-5 font-medium">not indexed</span>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-3">
          <span className="info-val text-xs tabular-nums">{formatMemoryBytes(row.bytes, "en")}</span>
          {confirmDelete ? (
            <>
              <InfoAction disabled={remove.isPending} onClick={() => setConfirmDelete(false)}>
                Cancel
              </InfoAction>
              <InfoAction danger disabled={remove.isPending} onClick={() => remove.mutate()}>
                {remove.isPending && <Loader2 className="size-3.5" />}
                Delete
              </InfoAction>
            </>
          ) : (
            <>
              <InfoAction
                aria-label={readOnly ? `View ${row.path}` : `Edit ${row.path}`}
                aria-expanded={editing}
                onClick={onToggleEdit}
              >
                {editing ? "Close" : readOnly ? "View" : "Edit"}
              </InfoAction>
              {!readOnly && (
                <InfoAction
                  danger
                  aria-label={`Delete ${row.path}`}
                  onClick={() => setConfirmDelete(true)}
                >
                  Delete
                </InfoAction>
              )}
            </>
          )}
        </div>
      </div>
      {remove.error && <RowError error={errorText(remove.error)} />}
      {editing && (
        <EditMemoryFileRow
          owner={owner}
          path={row.path}
          readOnly={readOnly}
          onClose={onCloseEdit}
          {...(onChanged !== undefined ? { onChanged } : {})}
        />
      )}
    </li>
  );
}

const MemoryFileTreeList = memo(function MemoryFileTreeList({
  owner,
  rows,
  readOnly,
  editingPath,
  onSelectEdit,
  onChanged,
}: {
  owner: MemoryOwner;
  rows: readonly MemoryTreeRow[];
  readOnly: boolean;
  editingPath: string | null;
  onSelectEdit: (path: string | null) => void;
  onChanged?: () => void;
}) {
  return (
    <ul aria-label="Memory files">
      {rows.map((row) => {
        if (row.isDir) {
          const indent = DEPTH_INDENT[Math.min(row.depth, DEPTH_INDENT.length - 1)]!;
          return (
            <li key={row.path} className={cn(INFO_ROW, "h-7.5 text-minor text-muted-foreground")}>
              <div className={cn("flex min-w-0 flex-1 items-center gap-2", indent)}>
                <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate font-mono text-xs" title={row.path}>
                  {row.name}
                </span>
              </div>
            </li>
          );
        }
        const editing = editingPath === row.path;
        return (
          <FileTreeItemRow
            key={row.path}
            owner={owner}
            row={row}
            readOnly={readOnly}
            editing={editing}
            onToggleEdit={() => onSelectEdit(editing ? null : row.path)}
            onCloseEdit={() => onSelectEdit(null)}
            {...(onChanged !== undefined ? { onChanged } : {})}
          />
        );
      })}
    </ul>
  );
});

function NewMemoryFileForm({
  owner,
  onClose,
  onChanged,
}: {
  owner: MemoryOwner;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const client = useClient();
  const qc = useHubQueryClient();
  const [path, setPath] = useState("");
  const [content, setContent] = useState("");
  const pathProblem = path === "" ? null : checkMemoryFilePath(path);
  const bytes = utf8Bytes(content);
  const contentProblem = bytes > MEMORY_FILE_MAX_BYTES ? "File can be at most 64 KB" : null;
  const canSave = path !== "" && pathProblem === null && contentProblem === null;

  const create = useMutation(
    {
      mutationFn: () => client.putMemoryFile(owner, path, { content }),
      onSuccess: (res) => {
        commitMemoryFileWrite(qc, client.device, owner, res.file, res.totalBytes);
        onChanged?.();
        onClose();
      },
    },
    qc,
  );

  return (
    <form
      className="grid grid-cols-1 gap-2 py-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSave && !create.isPending) create.mutate();
      }}
    >
      <SettingsRow label="File path" error={pathProblem} wide>
        {(id) => (
          <Input
            id={id}
            placeholder="notes/topic.md"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-invalid={pathProblem !== null}
            disabled={create.isPending}
            className="h-7.5 w-full font-mono text-minor"
            value={path}
            onChange={(e) => setPath(e.target.value)}
          />
        )}
      </SettingsRow>
      <Textarea
        aria-label="Content"
        placeholder="Markdown content"
        rows={5}
        disabled={create.isPending}
        variant="bare"
        className="max-h-60 font-mono"
        value={content}
        onChange={(e) => setContent(e.target.value)}
      />
      {contentProblem !== null && <RowError>{contentProblem}</RowError>}
      {create.error && <RowError error={errorText(create.error)} />}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={create.isPending} onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={!canSave || create.isPending}>
          {create.isPending && <Loader2 />}
          Save
        </Button>
      </div>
    </form>
  );
}

export function MemoryEditor({
  owner,
  savedText,
  syncKey,
  rev,
  initialFindings,
  readOnly,
  saving,
  saveError,
  onSave,
  onFilesChanged,
  today,
}: MemoryEditorProps): React.ReactElement {
  const client = useClient();
  const qc = useHubQueryClient();
  const now = useNow(MINUTE_TICK_MS, today === undefined ? Infinity : null);
  const activeDay = today ?? localDayFromMs(now);

  const ownerKey = memoryOwnerKey(owner);
  const [trackedOwnerKey, setTrackedOwnerKey] = useState(ownerKey);
  const [trackedSyncKey, setTrackedSyncKey] = useState(syncKey);
  const [draftText, setDraftText] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  if (trackedOwnerKey !== ownerKey) {
    setTrackedOwnerKey(ownerKey);
    setEditingPath(null);
    setCreating(false);
    setConfirming(false);
  }
  if (trackedSyncKey !== syncKey) {
    setTrackedSyncKey(syncKey);
    setDraftText(null);
    setConfirming(false);
  }

  const ownerKind = owner.kind;
  const ownerId = owner.kind === "pm" ? owner.pmId : owner.roleId;
  const stableOwner = useMemo<MemoryOwner>(
    () => (ownerKind === "pm" ? { kind: "pm", pmId: ownerId } : { kind: "role", roleId: ownerId }),
    [ownerKind, ownerId],
  );
  const treeKey = useMemo(() => memoryTreeQueryKey(client.device, stableOwner), [client.device, stableOwner]);
  const treeGenId = useMemo(() => memoryTreeGenId(client.device, stableOwner), [client.device, stableOwner]);
  const { data: treeData, isPending: treePending, error: treeError, refetch: refetchTree } = useQuery(
    {
      queryKey: treeKey,
      queryFn: guardedQueryFn(qc, treeGenId, treeKey, () => client.fetchMemoryTree(stableOwner)),
      staleTime: 0,
    },
    qc,
  );

  const prevRev = useRef(rev);
  useEffect(() => {
    if (rev !== undefined && prevRev.current !== rev) {
      prevRev.current = rev;
      void refetchTree();
    }
  }, [rev, refetchTree]);

  const text = readOnly ? savedText : (draftText ?? savedText);
  const dirty = !readOnly && text !== savedText;
  const tooLong = utf8Bytes(text) > MAX_PERSONA_BYTES;

  const treeItems = treeData?.items ?? EMPTY_TREE;
  const auditView = memoryAuditViewOf(owner.kind, text, treeData !== undefined ? treeItems : null, activeDay);
  const findings = useMemo(() => {
    if (treeData !== undefined || dirty || !initialFindings || initialFindings.length === 0) return auditView.items;
    const initialTreeFindings = initialFindings.filter((f) => MEMORY_RULES[f.kind].scope === "tree");
    if (initialTreeFindings.length === 0) return auditView.items;
    return [
      ...auditView.items,
      ...initialTreeFindings.map((f, idx) => findingItemOf(f, auditView.items.length + idx)),
    ];
  }, [auditView.items, dirty, initialFindings, treeData]);

  const treeRows = memoryTreeNodesOf(treeItems, text);
  const fileCount = useMemo(() => treeItems.reduce((n, item) => (item.isDir ? n : n + 1), 0), [treeItems]);
  const totalBytes = treeData?.totalBytes ?? 0;
  const treeLimit = memoryOwnerTreeLimit(owner);
  const softTotalBytes = Math.ceil(treeLimit * PM_MEMORY_SOFT_WARN_RATIO);
  const full = fileCount >= MEMORY_MAX_FILES;
  const nearCount = fileCount >= SOFT_FILE_COUNT;
  const nearTotal = totalBytes >= softTotalBytes;
  const showConfirm = confirming && dirty && !tooLong && auditView.blockingCount > 0;

  return (
    <>
      <SettingsGroup label="Memory">
        <MemoryBudgetMeter
          meter={auditView.meter}
          findingCount={findings.length}
          blockingCount={auditView.blockingCount}
        />
        <Textarea
          aria-label="Memory"
          placeholder="No memory yet"
          rows={1}
          disabled={readOnly}
          variant="bare"
          className={cn("max-h-[60vh] min-h-0", text !== "" && "font-mono")}
          value={text}
          onChange={(e) => {
            if (!readOnly) {
              setDraftText(e.target.value);
              setConfirming(false);
            }
          }}
        />
        {tooLong ? <RowError>Memory is too long</RowError> : saveError !== undefined && <RowError error={saveError} />}
        {showConfirm ? (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 py-1">
            <span className="text-xs text-danger tabular-nums">
              {auditView.blockingCount === 1
                ? "1 issue will block agent writes until fixed."
                : `${auditView.blockingCount} issues will block agent writes until fixed.`}
            </span>
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => setConfirming(false)}>
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={saving}
                onClick={() => {
                  setConfirming(false);
                  onSave(text);
                }}
              >
                {saving && <Loader2 />}
                Save anyway
              </Button>
            </div>
          </div>
        ) : dirty ? (
          <div className="mt-2 flex items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              disabled={tooLong || saving}
              onClick={() => {
                if (auditView.blockingCount > 0) setConfirming(true);
                else onSave(text);
              }}
            >
              {saving && <Loader2 />}
              Save
            </Button>
          </div>
        ) : null}
        <MemoryFindingsList items={findings} />
      </SettingsGroup>

      <SettingsGroup
        title="Memory files"
        action={
          !readOnly ? (
            <div className="flex items-center gap-3">
              {full && <span className="info-val text-minor tabular-nums">{`${MEMORY_MAX_FILES} max`}</span>}
              <InfoAction
                disabled={full || creating}
                onClick={() => {
                  setEditingPath(null);
                  setCreating(true);
                }}
              >
                New
              </InfoAction>
            </div>
          ) : undefined
        }
      >
        {nearCount && (
          <p className="mb-1 text-xs text-warn-foreground tabular-nums">
            {full
              ? `${fileCount} of ${MEMORY_MAX_FILES} files stored`
              : `${fileCount} files stored, approaching the ${MEMORY_MAX_FILES} file limit`}
          </p>
        )}
        {nearTotal && (
          <p className="mb-1 text-xs text-warn-foreground tabular-nums">
            {formatMemoryBytes(totalBytes, "en")} of {formatMemoryBytes(treeLimit, "en")}
          </p>
        )}
        {creating && !readOnly && (
          <NewMemoryFileForm
            owner={stableOwner}
            onClose={() => setCreating(false)}
            {...(onFilesChanged !== undefined ? { onChanged: onFilesChanged } : {})}
          />
        )}
        {treePending ? (
          <div className="flex items-center gap-2 py-4 text-minor text-muted-foreground">
            <Loader2 className="size-3.5" />
            Loading…
          </div>
        ) : treeError && treeData === undefined ? (
          <div className="flex items-center justify-between gap-2 py-2">
            <RowError error={errorText(treeError)} />
            <InfoAction onClick={() => void refetchTree()}>Retry</InfoAction>
          </div>
        ) : treeRows.length === 0 ? (
          !creating && <p className="py-4 text-center text-minor text-muted-foreground">No memory files</p>
        ) : (
          <MemoryFileTreeList
            owner={stableOwner}
            rows={treeRows}
            readOnly={readOnly}
            editingPath={editingPath}
            onSelectEdit={(next) => {
              setCreating(false);
              setEditingPath(next);
            }}
            {...(onFilesChanged !== undefined ? { onChanged: onFilesChanged } : {})}
          />
        )}
      </SettingsGroup>
    </>
  );
}
