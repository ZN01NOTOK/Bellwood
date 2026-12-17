import { StatusShimmer } from "./StatusShimmer.tsx";
import { useQuery } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import {
  MAX_PERSONA_BYTES,
  MEMORY_MAX_FILES,
  MEMORY_RULES,
  PM_MEMORY_SOFT_WARN_RATIO,
  formatMemoryBytes,
  localDayFromMs,
  memoryOwnerKey,
  utf8Bytes,
  type LocalDay,
  type MemoryFinding,
  type MemoryFindingKind,
  type MemoryOwner,
  type MemoryTreeItem,
} from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { errorText, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { MINUTE_TICK_MS } from "../limits.ts";
import {
  EMPTY_SHARED_REFS,
  MEMORY_PLACEHOLDER,
  appendMemoryIndexEntry,
  lineRangeInText,
  memoryAuditViewOf,
  memoryOwnerTreeLimit,
  memoryTreeGenId,
  memoryTreeNodesOf,
  memoryTreeQueryKey,
  mergeWebMemoryFindings,
  roleSharedRefsOf,
  type MemoryAuditSharedContext,
  type MemoryFindingGroupView,
  type MemoryMeter,
  type MemoryTreeRow,
} from "../memory-model.ts";
import { guardedQueryFn, useHubQueryClient } from "../query-client.ts";
import { DiscardConfirmDialog, useRegisterUnsaved } from "../unsaved-guard.tsx";
import { useNow } from "../useNow.ts";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Check, ChevronDown, Loader2, TriangleAlert } from "../ui/icons.ts";
import { Textarea } from "../ui/input.tsx";
import { MemoryFileTree, NewMemoryFileForm, RoleSharedFilesSection } from "./MemoryFileTree.tsx";
import { InfoAction, RowError, SettingsGroup } from "./SettingsList.tsx";

const EMPTY_TREE: readonly MemoryTreeItem[] = [];
const EMPTY_EXPANDED_KINDS: ReadonlySet<MemoryFindingKind> = new Set();
const METER_BAR_COLORS = { normal: "bg-brand-ink", high: "bg-caution", over: "bg-danger" } as const;
const METER_TEXT_COLORS = { normal: "text-muted-foreground", high: "text-warn-foreground", over: "text-danger" } as const;
const SOFT_FILE_COUNT = Math.ceil(MEMORY_MAX_FILES * PM_MEMORY_SOFT_WARN_RATIO);

function pruneExpandedKinds(
  expandedKinds: ReadonlySet<MemoryFindingKind>,
  findingGroups: readonly MemoryFindingGroupView[],
  hasTreeData: boolean,
): ReadonlySet<MemoryFindingKind> {
  if (expandedKinds.size === 0) return expandedKinds;
  const activeKinds = new Set(findingGroups.map((group) => group.kind));
  let changed = false;
  for (const kind of expandedKinds) {
    if (!activeKinds.has(kind) && (MEMORY_RULES[kind].scope !== "tree" || hasTreeData)) {
      changed = true;
      break;
    }
  }
  if (!changed) return expandedKinds;
  const next = new Set<MemoryFindingKind>();
  for (const kind of expandedKinds) {
    if (activeKinds.has(kind) || (MEMORY_RULES[kind].scope === "tree" && !hasTreeData)) {
      next.add(kind);
    }
  }
  return next.size === 0 ? EMPTY_EXPANDED_KINDS : next;
}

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
  canUndo?: boolean;
  undoing?: boolean;
  undoError?: ErrorLike;
  onUndo?: () => void;
  onFilesChanged?: () => void;
  today?: LocalDay;
}

const MemoryBudgetMeter = memo(function MemoryBudgetMeter({
  meter,
  blockingCount,
  warningCount,
}: {
  meter: MemoryMeter;
  blockingCount: number;
  warningCount: number;
}) {
  return (
    <div className="mb-2 grid gap-2">
      <div className="type-meta flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className={cn("font-medium tabular-nums", METER_TEXT_COLORS[meter.tone])}>{meter.label}</span>
        {(blockingCount > 0 || warningCount > 0) && (
          <span className="flex shrink-0 items-center gap-2 font-medium tabular-nums">
            {blockingCount > 0 && <span className="text-danger">{`${blockingCount} blocking`}</span>}
            {warningCount > 0 && (
              <span className="text-warn-foreground">
                {warningCount === 1 ? "1 warning" : `${warningCount} warnings`}
              </span>
            )}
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
        className="h-1 overflow-hidden rounded-xs bg-border"
      >
        <div
          className={cn("h-full rounded-xs transition-[width] duration-[var(--motion-press)] motion-reduce:transition-none", METER_BAR_COLORS[meter.tone])}
          style={{ width: `${meter.percent}%` }}
        />
      </div>
    </div>
  );
});

const MemoryFindingsList = memo(function MemoryFindingsList({
  groups,
  expandedKinds,
  onToggleKind,
  onSelectLine,
}: {
  groups: readonly MemoryFindingGroupView[];
  expandedKinds: ReadonlySet<MemoryFindingKind>;
  onToggleKind: (kind: MemoryFindingKind, open: boolean) => void;
  onSelectLine: (line: number) => void;
}) {
  if (groups.length === 0) return null;
  return (
    <ul aria-label="Memory findings" className="mt-2 grid grid-cols-1 gap-1">
      {groups.map((group) => {
        const tone = group.blocksAgentWrite ? "text-danger" : "text-warn-foreground";
        if (!group.expandable) {
          const item = group.items[0]!;
          if (item.line !== null) {
            const line = item.line;
            return (
              <li key={group.kind}>
                <button
                  type="button"
                  title={`Jump to line ${line}`}
                  onClick={() => onSelectLine(line)}
                  className="panel-row-bleed group type-meta-wrap flex min-h-8 items-start gap-2 rounded-sm py-1 text-left transition-colors hover:bg-hover active:bg-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus"
                >
                  <TriangleAlert className={cn("mt-0.5 size-4 shrink-0", tone)} aria-hidden="true" />
                  <span className={cn("min-w-0 flex-1 break-words [overflow-wrap:anywhere] group-hover:underline", tone)}>
                    {item.label}
                  </span>
                </button>
              </li>
            );
          }
          return (
            <li key={group.kind} className="type-meta-wrap flex min-h-8 items-start gap-2 py-1">
              <TriangleAlert className={cn("mt-0.5 size-4 shrink-0", tone)} aria-hidden="true" />
              <span className={cn("min-w-0 flex-1 break-words [overflow-wrap:anywhere]", tone)}>{item.label}</span>
            </li>
          );
        }
        const open = expandedKinds.has(group.kind);
        return (
          <li key={group.kind}>
            <Collapsible open={open} onOpenChange={(next) => onToggleKind(group.kind, next)}>
              <CollapsibleTrigger className="panel-row-bleed group type-meta flex min-h-8 items-center gap-2 rounded-sm py-1 text-left transition-colors hover:bg-hover active:bg-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus">
                <TriangleAlert className={cn("size-4 shrink-0", tone)} aria-hidden="true" />
                <span className={cn("min-w-0 flex-1 truncate font-medium", tone)}>{group.label}</span>
                <span className="shrink-0 text-muted-foreground tabular-nums">{group.count}</span>
                <ChevronDown
                  className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none"
                  aria-hidden="true"
                />
              </CollapsibleTrigger>
              <CollapsibleContent className="pb-2 pl-4">
                {group.hint !== null && (
                  <p className="type-meta-wrap mb-1 text-muted-foreground">{group.hint}</p>
                )}
                <ul aria-label={group.label} className="panel-row-bleed grid max-h-48 grid-cols-1 gap-1 overflow-y-auto">
                  {group.items.map((item) => {
                    if (item.line !== null) {
                      const line = item.line;
                      return (
                        <li key={item.key} className="min-w-0">
                          <button
                            type="button"
                            title={`Jump to line ${line}`}
                            onClick={() => onSelectLine(line)}
                            className="group type-meta-wrap flex w-full items-start rounded-sm px-2 py-1 text-left text-foreground tabular-nums transition-colors hover:bg-hover active:bg-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus"
                          >
                            <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] group-hover:underline">
                              {item.label}
                            </span>
                          </button>
                        </li>
                      );
                    }
                    return (
                      <li
                        key={item.key}
                        className="type-meta-wrap min-w-0 px-2 py-1 text-foreground tabular-nums break-words [overflow-wrap:anywhere]"
                      >
                        {item.label}
                      </li>
                    );
                  })}
                </ul>
              </CollapsibleContent>
            </Collapsible>
          </li>
        );
      })}
    </ul>
  );
});

const ResidentMemoryActions = memo(function ResidentMemoryActions({
  dirty,
  tooLong,
  saving,
  showConfirm,
  blockingCount,
  saveFeedback,
  canUndo,
  undoing,
  onCancelConfirm,
  onConfirmSave,
  onDiscard,
  onSaveClick,
  onUndoClick,
}: {
  dirty: boolean;
  tooLong: boolean;
  saving: boolean;
  showConfirm: boolean;
  blockingCount: number;
  saveFeedback: "saved" | "undone" | null;
  canUndo: boolean;
  undoing: boolean;
  onCancelConfirm: () => void;
  onConfirmSave: () => void;
  onDiscard: () => void;
  onSaveClick: () => void;
  onUndoClick: () => void;
}) {
  if (showConfirm) {
    return (
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 py-1">
        <span className="text-xs text-danger tabular-nums">
          {blockingCount === 1
            ? "1 blocking issue stops agent writes until fixed."
            : `${blockingCount} blocking issues stop agent writes until fixed.`}
        </span>
        <div className="ml-auto flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancelConfirm}>
            Cancel
          </Button>
          <Button type="button" size="sm" disabled={saving} onClick={onConfirmSave}>
            {saving && <Loader2 aria-hidden="true" />}
            Save anyway
          </Button>
        </div>
      </div>
    );
  }
  if (dirty) {
    return (
      <div className="mt-2 flex items-center justify-end gap-2 pointer-coarse:gap-3">
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onDiscard}>
          Discard
        </Button>
        <Button type="button" size="sm" disabled={tooLong || saving} onClick={onSaveClick}>
          {saving && <Loader2 aria-hidden="true" />}
          Save
        </Button>
      </div>
    );
  }
  if (saveFeedback === null) return null;
  return (
    <div role="status" className="type-meta mt-2 flex items-center justify-between gap-2">
      <span className="inline-flex items-center gap-2 font-medium text-success">
        <Check className="size-4 shrink-0" aria-hidden="true" />
        {saveFeedback === "undone" ? "Undone" : "Saved"}
      </span>
      {saveFeedback === "saved" && canUndo && (
        <InfoAction
          className="info-action-meta pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-end"
          disabled={undoing || saving}
          onClick={onUndoClick}
        >
          {undoing ? "Undoing…" : "Undo"}
        </InfoAction>
      )}
    </div>
  );
});

type LocalDiscardSource = "resident" | "file";
type GuardLocalAction = (source: LocalDiscardSource, isDirty: boolean, action: () => void) => void;

function useMemoryFileActions(ownerKey: string, onConflictRefetch: () => void, guardLocal: GuardLocalAction) {
  const [trackedOwnerKey, setTrackedOwnerKey] = useState(ownerKey);
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [fileDirty, setFileDirty] = useState(false);
  const [newFormDirty, setNewFormDirty] = useState(false);
  const [fileNotice, setFileNotice] = useState<string | null>(null);

  if (trackedOwnerKey !== ownerKey) {
    setTrackedOwnerKey(ownerKey);
    setEditingPath(null);
    setConfirmDeletePath(null);
    setCreating(false);
    setFileDirty(false);
    setNewFormDirty(false);
    setFileNotice(null);
  }

  const editingPathRef = useRef(editingPath);
  editingPathRef.current = editingPath;
  const creatingRef = useRef(creating);
  creatingRef.current = creating;
  const fileDirtyRef = useRef(fileDirty);
  fileDirtyRef.current = fileDirty;
  const newFormDirtyRef = useRef(newFormDirty);
  newFormDirtyRef.current = newFormDirty;

  const selectEdit = useCallback((path: string) => {
    setFileNotice(null);
    const currentEdit = editingPathRef.current;
    if (currentEdit === path) {
      guardLocal("file", fileDirtyRef.current, () => {
        setFileDirty(false);
        setEditingPath(null);
        setConfirmDeletePath(null);
      });
      return;
    }
    if (currentEdit !== null) {
      guardLocal("file", fileDirtyRef.current, () => {
        setFileDirty(false);
        setEditingPath(path);
        setConfirmDeletePath(null);
      });
      return;
    }
    if (creatingRef.current) {
      guardLocal("file", newFormDirtyRef.current, () => {
        setNewFormDirty(false);
        setCreating(false);
        setEditingPath(path);
        setConfirmDeletePath(null);
      });
      return;
    }
    setConfirmDeletePath(null);
    setEditingPath(path);
  }, [guardLocal]);

  const requestCloseEdit = useCallback(() => {
    guardLocal("file", fileDirtyRef.current, () => {
      setFileDirty(false);
      setEditingPath(null);
    });
  }, [guardLocal]);

  const closeEditImmediate = useCallback(() => {
    setFileDirty(false);
    setEditingPath(null);
  }, []);

  const requestNew = useCallback(() => {
    setFileNotice(null);
    guardLocal("file", fileDirtyRef.current, () => {
      setFileDirty(false);
      setEditingPath(null);
      setConfirmDeletePath(null);
      setCreating(true);
    });
  }, [guardLocal]);

  const requestCloseNew = useCallback(() => {
    guardLocal("file", newFormDirtyRef.current, () => {
      setNewFormDirty(false);
      setCreating(false);
    });
  }, [guardLocal]);

  const closeNewImmediate = useCallback(() => {
    setNewFormDirty(false);
    setCreating(false);
  }, []);

  const openExisting = useCallback((path: string, hasContent: boolean) => {
    guardLocal("file", hasContent, () => {
      setNewFormDirty(false);
      setCreating(false);
      setConfirmDeletePath(null);
      setEditingPath(path);
    });
  }, [guardLocal]);

  const setConfirmDelete = useCallback((path: string | null) => {
    setFileNotice(null);
    if (path === null) {
      setConfirmDeletePath(null);
      return;
    }
    if (editingPathRef.current !== null) {
      guardLocal("file", fileDirtyRef.current, () => {
        setFileDirty(false);
        setEditingPath(null);
        setConfirmDeletePath(path);
      });
      return;
    }
    if (creatingRef.current) {
      guardLocal("file", newFormDirtyRef.current, () => {
        setNewFormDirty(false);
        setCreating(false);
        setConfirmDeletePath(path);
      });
      return;
    }
    setConfirmDeletePath(path);
  }, [guardLocal]);

  const markSaved = useCallback((path: string) => {
    setFileNotice(`Saved ${path}`);
  }, []);

  const markDeleted = useCallback((path: string) => {
    setConfirmDeletePath((current) => (current === path ? null : current));
    if (editingPathRef.current === path) {
      setFileDirty(false);
      setEditingPath(null);
    }
    setFileNotice(null);
  }, []);

  return {
    editingPath,
    confirmDeletePath,
    creating,
    anyFileDirty: fileDirty || newFormDirty,
    fileNotice,
    setFileDirty,
    setNewFormDirty,
    selectEdit,
    requestCloseEdit,
    closeEditImmediate,
    requestNew,
    requestCloseNew,
    closeNewImmediate,
    openExisting,
    setConfirmDelete,
    markSaved,
    markDeleted,
    onCreateConflict: onConflictRefetch,
  };
}

type MemoryFileActions = ReturnType<typeof useMemoryFileActions>;

function MemoryFilesSection({
  owner,
  readOnly,
  treeRows,
  fileCount,
  totalBytes,
  treeLimit,
  treePending,
  treeError,
  hasTreeData,
  files,
  onRefetchTree,
  onInsertIndex,
  onFilesChanged,
}: {
  owner: MemoryOwner;
  readOnly: boolean;
  treeRows: readonly MemoryTreeRow[];
  fileCount: number;
  totalBytes: number;
  treeLimit: number;
  treePending: boolean;
  treeError: unknown;
  hasTreeData: boolean;
  files: MemoryFileActions;
  onRefetchTree: () => void;
  onInsertIndex: (path: string) => void;
  onFilesChanged?: () => void;
}) {
  const full = fileCount >= MEMORY_MAX_FILES;
  const nearCount = fileCount >= SOFT_FILE_COUNT;
  const nearTotal = totalBytes >= Math.ceil(treeLimit * PM_MEMORY_SOFT_WARN_RATIO);
  return (
    <>
      <SettingsGroup
        title="Memory files"
        action={
          !readOnly ? (
            <div className="flex items-center gap-3">
              {full && <span className="info-val type-meta tabular-nums">{`${MEMORY_MAX_FILES} max`}</span>}
              <InfoAction
                className="info-action-meta pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-end"
                disabled={full || files.creating}
                onClick={files.requestNew}
              >
                New
              </InfoAction>
            </div>
          ) : undefined
        }
      >
        {files.fileNotice !== null && (
          <div role="status" className="type-meta mb-2 flex items-center gap-2 font-medium text-success">
            <Check className="size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 truncate" title={files.fileNotice}>
              {files.fileNotice}
            </span>
          </div>
        )}
        {nearCount && (
          <p className="type-meta mb-1 text-warn-foreground tabular-nums">
            {full
              ? `${fileCount} of ${MEMORY_MAX_FILES} files stored`
              : `${fileCount} files stored, approaching the ${MEMORY_MAX_FILES} file limit`}
          </p>
        )}
        {nearTotal && (
          <p className="type-meta mb-1 text-warn-foreground tabular-nums">
            {formatMemoryBytes(totalBytes, "en")} of {formatMemoryBytes(treeLimit, "en")}
          </p>
        )}
        {files.creating && !readOnly && (
          <NewMemoryFileForm
            owner={owner}
            existingRows={treeRows}
            onRequestClose={files.requestCloseNew}
            onCloseImmediate={files.closeNewImmediate}
            onOpenExisting={files.openExisting}
            onDirtyChange={files.setNewFormDirty}
            onSaved={files.markSaved}
            onConflict={files.onCreateConflict}
            {...(onFilesChanged !== undefined ? { onChanged: onFilesChanged } : {})}
          />
        )}
        {treePending ? (
          <div className="type-row flex items-center gap-2 py-4 text-muted-foreground">
            <StatusShimmer text="Loading…" />
          </div>
        ) : treeError && !hasTreeData ? (
          <div className="flex flex-wrap items-center justify-between gap-2 py-2">
            <RowError error={errorText(treeError)} />
            <InfoAction className="info-action-meta shrink-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-end" onClick={onRefetchTree}>Retry</InfoAction>
          </div>
        ) : treeRows.length === 0 ? (
          !files.creating && <p className="type-meta py-2 text-muted-foreground">No memory files</p>
        ) : (
          <MemoryFileTree
            owner={owner}
            rows={treeRows}
            readOnly={readOnly}
            editingPath={files.editingPath}
            confirmDeletePath={files.confirmDeletePath}
            onSelectEdit={files.selectEdit}
            onRequestCloseEdit={files.requestCloseEdit}
            onCloseEditImmediate={files.closeEditImmediate}
            onConfirmDeleteChange={files.setConfirmDelete}
            onInsertIndex={onInsertIndex}
            onDirtyChange={files.setFileDirty}
            onSaved={files.markSaved}
            onDeleted={files.markDeleted}
            {...(onFilesChanged !== undefined ? { onChanged: onFilesChanged } : {})}
          />
        )}
      </SettingsGroup>
    </>
  );
}

function selectLineInTextarea(ta: HTMLTextAreaElement | null, current: string, line: number): void {
  if (ta === null) return;
  const { start, end } = lineRangeInText(current, line);
  ta.focus();
  ta.setSelectionRange(start, end);
  if (ta.scrollHeight > ta.clientHeight) {
    const ratio = current.length > 0 ? start / current.length : 0;
    ta.scrollTop = Math.max(0, Math.round(ratio * ta.scrollHeight - ta.clientHeight / 3));
  }
  ta.scrollIntoView?.({ block: "nearest" });
}

function usePendingTextareaSelection(
  textareaRef: React.RefObject<HTMLTextAreaElement | null>,
  text: string,
  reset: boolean,
): (start: number, end: number) => void {
  const pendingRef = useRef<{ start: number; end: number } | null>(null);
  if (reset) pendingRef.current = null;
  useLayoutEffect(() => {
    const sel = pendingRef.current;
    if (sel === null) return;
    pendingRef.current = null;
    const ta = textareaRef.current;
    if (ta === null) return;
    ta.focus();
    ta.setSelectionRange(sel.start, sel.end);
    ta.scrollTop = ta.scrollHeight;
    ta.scrollIntoView?.({ block: "nearest" });
  }, [textareaRef, text]);
  return useCallback((start: number, end: number) => {
    pendingRef.current = { start, end };
  }, []);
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
  canUndo = false,
  undoing = false,
  undoError,
  onUndo,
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
  const [trackedSaving, setTrackedSaving] = useState(saving);
  const [trackedUndoing, setTrackedUndoing] = useState(undoing);
  const [draftText, setDraftText] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [awaiting, setAwaiting] = useState<"save" | "undo" | null>(null);
  const [saveFeedback, setSaveFeedback] = useState<"saved" | "undone" | null>(null);
  const [pendingDiscard, setPendingDiscard] = useState<{ source: LocalDiscardSource; run: () => void } | null>(null);
  const [expandedKinds, setExpandedKinds] = useState<ReadonlySet<MemoryFindingKind>>(EMPTY_EXPANDED_KINDS);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const ownerSwitched = trackedOwnerKey !== ownerKey;
  const syncSwitched = trackedSyncKey !== syncKey;
  let nextAwaiting = awaiting;
  if (ownerSwitched) {
    setTrackedOwnerKey(ownerKey);
    setConfirming(false);
    setSaveFeedback(null);
    setPendingDiscard(null);
    if (expandedKinds.size > 0) setExpandedKinds(EMPTY_EXPANDED_KINDS);
    nextAwaiting = null;
    if (awaiting !== null) setAwaiting(null);
  }
  if (syncSwitched) {
    setTrackedSyncKey(syncKey);
    setDraftText(null);
    setConfirming(false);
    if (pendingDiscard?.source === "resident") setPendingDiscard(null);
    if (nextAwaiting === "save") {
      setSaveFeedback("saved");
      nextAwaiting = null;
      setAwaiting(null);
    } else if (nextAwaiting === "undo") {
      setSaveFeedback("undone");
      nextAwaiting = null;
      setAwaiting(null);
    } else {
      setSaveFeedback(null);
    }
  }
  if (trackedSaving !== saving) {
    setTrackedSaving(saving);
    if (trackedSaving && !saving && nextAwaiting === "save") {
      if (saveError === undefined) setSaveFeedback("saved");
      nextAwaiting = null;
      setAwaiting(null);
    }
  }
  if (trackedUndoing !== undoing) {
    setTrackedUndoing(undoing);
    if (trackedUndoing && !undoing && nextAwaiting === "undo") {
      if (undoError === undefined) setSaveFeedback("undone");
      nextAwaiting = null;
      setAwaiting(null);
    }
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

  const handleCreateConflict = useCallback(() => {
    void refetchTree();
  }, [refetchTree]);
  const guardLocal = useCallback<GuardLocalAction>((source, isDirty, action) => {
    if (isDirty) setPendingDiscard({ source, run: action });
    else action();
  }, []);
  const keepLocalDraft = useCallback(() => setPendingDiscard(null), []);
  const confirmLocalDiscard = useCallback(() => {
    const next = pendingDiscard;
    setPendingDiscard(null);
    next?.run();
  }, [pendingDiscard]);
  const files = useMemoryFileActions(ownerKey, handleCreateConflict, guardLocal);

  const text = readOnly || syncSwitched ? savedText : (draftText ?? savedText);
  const dirty = !readOnly && text !== savedText;
  const tooLong = utf8Bytes(text) > MAX_PERSONA_BYTES;
  useRegisterUnsaved(dirty || files.anyFileDirty);

  const treeItems = treeData?.items ?? EMPTY_TREE;
  const sharedRoleRefCounts = treeData?.sharedRoleRefCounts;
  const sharedFiles = treeData?.sharedFiles;
  const sharedContext = useMemo<MemoryAuditSharedContext | undefined>(() => {
    if (owner.kind === "role") {
      return sharedFiles === undefined ? undefined : { sharedFiles: sharedFiles.map((f) => f.path) };
    }
    return sharedRoleRefCounts === undefined ? undefined : { externallyIndexedPaths: Object.keys(sharedRoleRefCounts) };
  }, [owner.kind, sharedFiles, sharedRoleRefCounts]);
  const auditView = memoryAuditViewOf(owner.kind, text, treeData !== undefined ? treeItems : null, activeDay, sharedContext);
  const { findingGroups, warningCount } = useMemo(
    () => mergeWebMemoryFindings(auditView, owner.kind, text, treeData !== undefined, dirty, initialFindings),
    [auditView, dirty, initialFindings, owner.kind, text, treeData],
  );

  const activeExpandedKinds = ownerSwitched
    ? EMPTY_EXPANDED_KINDS
    : pruneExpandedKinds(expandedKinds, findingGroups, treeData !== undefined);
  if (!ownerSwitched && activeExpandedKinds !== expandedKinds) {
    setExpandedKinds(activeExpandedKinds);
  }

  const treeRows = memoryTreeNodesOf(treeItems, text, sharedRoleRefCounts);
  const sharedRefs = owner.kind === "role" ? roleSharedRefsOf(text, sharedFiles) : EMPTY_SHARED_REFS;
  const fileCount = useMemo(() => treeItems.reduce((n, item) => (item.isDir ? n : n + 1), 0), [treeItems]);
  const totalBytes = treeData?.totalBytes ?? 0;
  const treeLimit = memoryOwnerTreeLimit(owner);
  const showConfirm = confirming && dirty && !tooLong && auditView.blockingCount > 0;

  const textRef = useRef(text);
  textRef.current = text;
  const scheduleSelection = usePendingTextareaSelection(textareaRef, text, ownerSwitched || syncSwitched);

  const handleInsertIndex = useCallback(
    (relPath: string) => {
      if (readOnly) return;
      const inserted = appendMemoryIndexEntry(textRef.current, relPath);
      scheduleSelection(inserted.selectionStart, inserted.selectionEnd);
      setDraftText(inserted.text);
      setConfirming(false);
      setSaveFeedback(null);
    },
    [readOnly, scheduleSelection],
  );

  const commitSave = useCallback((nextText: string) => {
    setAwaiting("save");
    setSaveFeedback(null);
    setConfirming(false);
    onSave(nextText);
  }, [onSave]);

  const jumpToLine = useCallback((line: number) => {
    selectLineInTextarea(textareaRef.current, textRef.current, line);
  }, []);

  const toggleFindingKind = useCallback((kind: MemoryFindingKind, open: boolean) => {
    setExpandedKinds((prev) => {
      if (prev.has(kind) === open) return prev;
      const next = new Set(prev);
      if (open) next.add(kind);
      else next.delete(kind);
      return next.size === 0 ? EMPTY_EXPANDED_KINDS : next;
    });
  }, []);

  const handleCancelConfirm = useCallback(() => setConfirming(false), []);
  const handleConfirmSave = useCallback(() => commitSave(textRef.current), [commitSave]);
  const handleDiscardResident = useCallback(() => {
    guardLocal("resident", true, () => {
      setDraftText(null);
      setConfirming(false);
      setSaveFeedback(null);
    });
  }, [guardLocal]);
  const blockingCountRef = useRef(auditView.blockingCount);
  blockingCountRef.current = auditView.blockingCount;
  const handleSaveClick = useCallback(() => {
    if (blockingCountRef.current > 0) setConfirming(true);
    else commitSave(textRef.current);
  }, [commitSave]);
  const handleUndoClick = useCallback(() => {
    setAwaiting("undo");
    onUndo?.();
  }, [onUndo]);

  return (
    <>
      <SettingsGroup label="Memory">
        <MemoryBudgetMeter
          meter={auditView.meter}
          blockingCount={auditView.blockingCount}
          warningCount={warningCount}
        />
        <Textarea
          ref={textareaRef}
          aria-label="Memory"
          placeholder={MEMORY_PLACEHOLDER}
          rows={8}
          disabled={readOnly}
          className="type-code min-h-40 max-h-[55vh] rounded-panel"
          value={text}
          onChange={(e) => {
            if (!readOnly) {
              setDraftText(e.target.value);
              setConfirming(false);
              setSaveFeedback(null);
            }
          }}
          onKeyDown={(e) => {
            if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "s") return;
            e.preventDefault();
            if (readOnly || !dirty || tooLong || saving) return;
            handleSaveClick();
          }}
        />
        {tooLong ? <RowError>Memory is too long</RowError> : saveError !== undefined && <RowError error={saveError} />}
        {undoError !== undefined && <RowError error={undoError} />}
        <ResidentMemoryActions
          dirty={dirty}
          tooLong={tooLong}
          saving={saving}
          showConfirm={showConfirm}
          blockingCount={auditView.blockingCount}
          saveFeedback={saveFeedback}
          canUndo={canUndo && onUndo !== undefined}
          undoing={undoing}
          onCancelConfirm={handleCancelConfirm}
          onConfirmSave={handleConfirmSave}
          onDiscard={handleDiscardResident}
          onSaveClick={handleSaveClick}
          onUndoClick={handleUndoClick}
        />
        <MemoryFindingsList
          groups={findingGroups}
          expandedKinds={activeExpandedKinds}
          onToggleKind={toggleFindingKind}
          onSelectLine={jumpToLine}
        />
      </SettingsGroup>

      <MemoryFilesSection
        owner={stableOwner}
        readOnly={readOnly}
        treeRows={treeRows}
        fileCount={fileCount}
        totalBytes={totalBytes}
        treeLimit={treeLimit}
        treePending={treePending}
        treeError={treeError}
        hasTreeData={treeData !== undefined}
        files={files}
        onRefetchTree={handleCreateConflict}
        onInsertIndex={handleInsertIndex}
        {...(onFilesChanged !== undefined ? { onFilesChanged } : {})}
      />
      {owner.kind === "role" && <RoleSharedFilesSection items={sharedRefs} />}
      <DiscardConfirmDialog
        open={pendingDiscard !== null}
        onKeep={keepLocalDraft}
        onDiscard={confirmLocalDiscard}
      />
    </>
  );
}
