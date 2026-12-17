import { StatusShimmer } from "./StatusShimmer.tsx";
import { useMutation, useQuery } from "@tanstack/react-query";
import { memo, useEffect, useMemo, useState } from "react";
import type * as React from "react";
import {
  MEMORY_FILE_MAX_BYTES,
  PM_MEMORY_SOFT_WARN_RATIO,
  checkMemoryFilePath,
  formatMemoryBytes,
  utf8Bytes,
  type MemoryOwner,
} from "../../shared/index.ts";
import { ApiError } from "../client.ts";
import { useClient } from "../device-scope.tsx";
import { errorText } from "../format.ts";
import { cn } from "../lib/utils.ts";
import {
  commitMemoryFileDelete,
  commitMemoryFileWrite,
  memoryFileGenId,
  memoryFilePathCollision,
  memoryFileQueryKey,
  type MemoryTreeRow,
  type RoleSharedRefRow,
} from "../memory-model.ts";
import { guardedQueryFn, useHubQueryClient } from "../query-client.ts";
import { Button } from "../ui/button.tsx";
import { FileText, Folder, Loader2, Trash2 } from "../ui/icons.ts";
import { Input, Textarea } from "../ui/input.tsx";
import { INFO_ROW, InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";

const DEPTH_INDENT = ["", "pl-4", "pl-8"] as const;
const SOFT_FILE_BYTES = Math.ceil(MEMORY_FILE_MAX_BYTES * PM_MEMORY_SOFT_WARN_RATIO);

function isSaveShortcut(event: React.KeyboardEvent): boolean {
  return (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s";
}

function EditMemoryFileRow({
  owner,
  path,
  readOnly,
  onRequestClose,
  onCloseImmediate,
  onDirtyChange,
  onSaved,
  onChanged,
}: {
  owner: MemoryOwner;
  path: string;
  readOnly: boolean;
  onRequestClose: () => void;
  onCloseImmediate: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onSaved: (path: string) => void;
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

  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);

  const save = useMutation(
    {
      mutationFn: (nextContent: string) => client.putMemoryFile(owner, path, { content: nextContent }),
      onSuccess: (res) => {
        commitMemoryFileWrite(qc, client.device, owner, res.file, res.totalBytes);
        setDraft(null);
        onDirtyChange(false);
        onSaved(path);
        onChanged?.();
        onCloseImmediate();
      },
    },
    qc,
  );

  if (isPending) {
    return (
      <div className="type-meta flex items-center gap-2 py-2 pl-4 text-muted-foreground">
        <StatusShimmer text="Loading…" />
      </div>
    );
  }
  if (error && data === undefined) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 py-2 pl-4">
        <RowError error={errorText(error)} />
        <InfoAction className="info-action-meta shrink-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-end" onClick={() => void refetch()}>Retry</InfoAction>
      </div>
    );
  }
  return (
    <div className="grid grid-cols-1 gap-2 py-2 pl-4">
      <Textarea
        aria-label={`${path} content`}
        rows={6}
        disabled={readOnly || save.isPending}
        className="type-code min-h-32 max-h-72 rounded-panel placeholder:font-sans"
        value={content}
        onChange={(e) => {
          if (!readOnly) setDraft(e.target.value);
        }}
        onKeyDown={(e) => {
          if (!isSaveShortcut(e)) return;
          e.preventDefault();
          if (!readOnly && dirty && contentProblem === null && !save.isPending) save.mutate(content);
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
        <Button type="button" variant="ghost" size="sm" disabled={save.isPending} onClick={onRequestClose}>
          {readOnly ? "Close" : "Cancel"}
        </Button>
        {!readOnly && (
          <Button
            type="button"
            size="sm"
            disabled={!dirty || contentProblem !== null || save.isPending}
            onClick={() => save.mutate(content)}
          >
            {save.isPending && <Loader2 aria-hidden="true" />}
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
  confirmingDelete,
  onToggleEdit,
  onRequestCloseEdit,
  onCloseEditImmediate,
  onToggleConfirmDelete,
  onCancelDelete,
  onInsertIndex,
  onDirtyChange,
  onSaved,
  onDeleted,
  onChanged,
}: {
  owner: MemoryOwner;
  row: MemoryTreeRow;
  readOnly: boolean;
  editing: boolean;
  confirmingDelete: boolean;
  onToggleEdit: () => void;
  onRequestCloseEdit: () => void;
  onCloseEditImmediate: () => void;
  onToggleConfirmDelete: () => void;
  onCancelDelete: () => void;
  onInsertIndex?: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onSaved: (path: string) => void;
  onDeleted: (path: string) => void;
  onChanged?: () => void;
}) {
  const client = useClient();
  const qc = useHubQueryClient();

  const remove = useMutation(
    {
      mutationFn: () => client.deleteMemoryFile(owner, row.path),
      onSuccess: () => {
        commitMemoryFileDelete(qc, client.device, owner, row.path);
        onDeleted(row.path);
        onChanged?.();
      },
    },
    qc,
  );

  const indent = DEPTH_INDENT[Math.min(row.depth, DEPTH_INDENT.length - 1)]!;
  return (
    <li className="py-0.5">
      <div className={cn("flex items-start gap-2", indent)}>
        <button
          type="button"
          aria-label={readOnly ? `View ${row.path}` : `Edit ${row.path}`}
          aria-expanded={editing}
          onClick={onToggleEdit}
          className={cn(
            "-ml-2 flex min-h-8 min-w-0 flex-1 items-start gap-2 rounded-sm px-2 py-1 text-left transition-colors hover:bg-hover active:bg-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus pointer-coarse:min-h-11",
            editing && "bg-open",
          )}
        >
          <FileText className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <span className="type-row block truncate font-mono text-foreground" title={row.path}>
              {row.name}
            </span>
            {!row.indexed && (
              <span className="mt-0.5 block">
                <span className="tool-badge type-meta inline-block px-2 py-0.5 font-medium">not indexed</span>
              </span>
            )}
            {row.sharedRoleRefCount > 0 && (
              <span className="mt-0.5 block">
                <span className="tool-badge type-meta inline-block px-2 py-0.5 font-medium tabular-nums">
                  {row.sharedRoleRefCount === 1 ? "1 role" : `${row.sharedRoleRefCount} roles`}
                </span>
              </span>
            )}
          </span>
          <span className="info-val type-meta mt-0.5 shrink-0 tabular-nums">{formatMemoryBytes(row.bytes, "en")}</span>
        </button>
        {!readOnly && !row.indexed && onInsertIndex !== undefined && (
          <InfoAction
            className="info-action-meta h-8 shrink-0"
            aria-label={`Add index entry for ${row.path}`}
            title={`Add [index] entry for ${row.path}`}
            onClick={onInsertIndex}
          >
            + Index
          </InfoAction>
        )}
        {!readOnly && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Delete ${row.path}`}
            title={`Delete ${row.path}`}
            aria-expanded={confirmingDelete}
            disabled={remove.isPending}
            onClick={onToggleConfirmDelete}
            className={cn(
              "shrink-0 pointer-coarse:size-11",
              confirmingDelete ? "text-danger" : "text-muted-foreground hover:text-danger",
            )}
          >
            <Trash2 className="size-4" aria-hidden="true" />
          </Button>
        )}
      </div>
      {confirmingDelete && (
        <div className="mt-1 mb-2 grid grid-cols-1 gap-2 py-1 pl-4">
          <p
            className={cn(
              "type-meta-wrap min-w-0 break-words [overflow-wrap:anywhere]",
              row.indexed || row.sharedRoleRefCount > 0 ? "text-danger" : "text-muted-foreground",
            )}
          >
            {row.sharedRoleRefCount > 0 ? (
              `Referenced by ${row.sharedRoleRefCount === 1 ? "1 role" : `${row.sharedRoleRefCount} roles`}. Deleting breaks those shared: links.`
            ) : row.indexed ? (
              "Referenced by Memory. Deleting breaks that [index] link."
            ) : (
              <>
                Delete <span className="font-mono text-foreground">{row.name}</span>?
              </>
            )}
          </p>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={remove.isPending} onClick={onCancelDelete}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              {remove.isPending && <Loader2 aria-hidden="true" />}
              Delete file
            </Button>
          </div>
        </div>
      )}
      {remove.error && <RowError error={errorText(remove.error)} />}
      {editing && (
        <EditMemoryFileRow
          owner={owner}
          path={row.path}
          readOnly={readOnly}
          onRequestClose={onRequestCloseEdit}
          onCloseImmediate={onCloseEditImmediate}
          onDirtyChange={onDirtyChange}
          onSaved={onSaved}
          {...(onChanged !== undefined ? { onChanged } : {})}
        />
      )}
    </li>
  );
}

export const MemoryFileTree = memo(function MemoryFileTree({
  owner,
  rows,
  readOnly,
  editingPath,
  confirmDeletePath,
  onSelectEdit,
  onRequestCloseEdit,
  onCloseEditImmediate,
  onConfirmDeleteChange,
  onInsertIndex,
  onDirtyChange,
  onSaved,
  onDeleted,
  onChanged,
}: {
  owner: MemoryOwner;
  rows: readonly MemoryTreeRow[];
  readOnly: boolean;
  editingPath: string | null;
  confirmDeletePath: string | null;
  onSelectEdit: (path: string) => void;
  onRequestCloseEdit: () => void;
  onCloseEditImmediate: () => void;
  onConfirmDeleteChange: (path: string | null) => void;
  onInsertIndex?: (path: string) => void;
  onDirtyChange: (dirty: boolean) => void;
  onSaved: (path: string) => void;
  onDeleted: (path: string) => void;
  onChanged?: () => void;
}): React.ReactElement {
  return (
    <ul aria-label="Memory files">
      {rows.map((row) => {
        if (row.isDir) {
          const indent = DEPTH_INDENT[Math.min(row.depth, DEPTH_INDENT.length - 1)]!;
          return (
            <li key={row.path} className={cn(INFO_ROW, "h-8 type-row text-muted-foreground")}>
              <div className={cn("flex min-w-0 flex-1 items-center gap-2", indent)}>
                <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="type-meta min-w-0 truncate font-mono" title={row.path}>
                  {row.name}
                </span>
              </div>
            </li>
          );
        }
        const editing = editingPath === row.path;
        const confirmingDelete = confirmDeletePath === row.path;
        return (
          <FileTreeItemRow
            key={row.path}
            owner={owner}
            row={row}
            readOnly={readOnly}
            editing={editing}
            confirmingDelete={confirmingDelete}
            onToggleEdit={() => onSelectEdit(row.path)}
            onRequestCloseEdit={onRequestCloseEdit}
            onCloseEditImmediate={onCloseEditImmediate}
            onToggleConfirmDelete={() => onConfirmDeleteChange(confirmingDelete ? null : row.path)}
            onCancelDelete={() => onConfirmDeleteChange(null)}
            {...(onInsertIndex !== undefined ? { onInsertIndex: () => onInsertIndex(row.path) } : {})}
            onDirtyChange={onDirtyChange}
            onSaved={onSaved}
            onDeleted={onDeleted}
            {...(onChanged !== undefined ? { onChanged } : {})}
          />
        );
      })}
    </ul>
  );
});

export function NewMemoryFileForm({
  owner,
  existingRows,
  onRequestClose,
  onCloseImmediate,
  onOpenExisting,
  onDirtyChange,
  onSaved,
  onConflict,
  onChanged,
}: {
  owner: MemoryOwner;
  existingRows: readonly MemoryTreeRow[];
  onRequestClose: () => void;
  onCloseImmediate: () => void;
  onOpenExisting: (path: string, hasContent: boolean) => void;
  onDirtyChange: (dirty: boolean) => void;
  onSaved: (path: string) => void;
  onConflict: () => void;
  onChanged?: () => void;
}): React.ReactElement {
  const client = useClient();
  const qc = useHubQueryClient();
  const [path, setPath] = useState("");
  const [content, setContent] = useState("");
  const dirty = path !== "" || content !== "";

  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);

  const pathSyntaxError = path === "" ? null : checkMemoryFilePath(path, { ownerKind: owner.kind });
  const collision = pathSyntaxError === null ? memoryFilePathCollision(path, existingRows) : null;
  const collisionError =
    collision === null
      ? null
      : collision.kind === "file"
        ? "File already exists"
        : collision.kind === "folder"
          ? "A folder already exists at this path"
          : `A file already exists at ${collision.path}`;
  const pathError = pathSyntaxError ?? collisionError;
  const bytes = utf8Bytes(content);
  const contentProblem = bytes > MEMORY_FILE_MAX_BYTES ? "File can be at most 64 KB" : null;
  const canSave = path !== "" && pathError === null && contentProblem === null;

  const create = useMutation(
    {
      mutationFn: () => client.putMemoryFile(owner, path, { content, createOnly: true }),
      onSuccess: (res) => {
        commitMemoryFileWrite(qc, client.device, owner, res.file, res.totalBytes);
        onDirtyChange(false);
        onSaved(res.file.path);
        onChanged?.();
        onCloseImmediate();
      },
      onError: (err) => {
        if (err instanceof ApiError && err.status === 409) onConflict();
      },
    },
    qc,
  );

  const submitShortcut = (e: React.KeyboardEvent) => {
    if (!isSaveShortcut(e)) return;
    e.preventDefault();
    if (canSave && !create.isPending) create.mutate();
  };

  return (
    <form
      className="grid grid-cols-1 gap-2 py-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSave && !create.isPending) create.mutate();
      }}
    >
      <SettingsRow label="File path" error={collision?.kind === "file" ? null : pathError} wide>
        {(id) => (
          <Input
            id={id}
            placeholder="notes/topic.md"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-invalid={pathError !== null}
            disabled={create.isPending}
            className="h-8 w-full font-mono type-row pointer-coarse:h-11"
            value={path}
            onChange={(e) => {
              setPath(e.target.value);
              if (create.error) create.reset();
            }}
            onKeyDown={submitShortcut}
          />
        )}
      </SettingsRow>
      {collision?.kind === "file" && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <RowError>File already exists</RowError>
          <InfoAction
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-end"
            onClick={() => onOpenExisting(collision.path, content !== "")}
          >
            Open file
          </InfoAction>
        </div>
      )}
      <Textarea
        aria-label="Content"
        placeholder="Markdown content"
        rows={5}
        disabled={create.isPending}
        className="type-code min-h-28 max-h-60 rounded-panel placeholder:font-sans"
        value={content}
        onChange={(e) => setContent(e.target.value)}
        onKeyDown={submitShortcut}
      />
      {contentProblem !== null && <RowError>{contentProblem}</RowError>}
      {create.error && <RowError error={errorText(create.error)} />}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={create.isPending} onClick={onRequestClose}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={!canSave || create.isPending}>
          {create.isPending && <Loader2 aria-hidden="true" />}
          Save
        </Button>
      </div>
    </form>
  );
}

export const RoleSharedFilesSection = memo(function RoleSharedFilesSection({
  items,
}: {
  items: readonly RoleSharedRefRow[];
}): React.ReactElement | null {
  if (items.length === 0) return null;
  return (
    <SettingsGroup
      title="Shared files"
      action={<span className="info-val type-meta tabular-nums">{items.length}</span>}
    >
      <ul aria-label="Shared files">
        {items.map((item) => (
          <li key={item.path} className={cn(INFO_ROW, "gap-2")}>
            <FileText
              className={cn("size-4 shrink-0", item.status === "missing" ? "text-danger" : "text-muted-foreground")}
              aria-hidden="true"
            />
            <span className="type-row min-w-0 flex-1 truncate font-mono text-foreground" title={item.ref}>
              {item.ref}
            </span>
            {item.status === "valid" ? (
              <>
                <span className="type-meta shrink-0 font-medium text-success">valid</span>
                {item.bytes !== null && (
                  <span className="info-val type-meta shrink-0 tabular-nums">{formatMemoryBytes(item.bytes, "en")}</span>
                )}
              </>
            ) : item.status === "missing" ? (
              <span className="type-meta shrink-0 font-medium text-danger">missing</span>
            ) : (
              <span className="info-val type-meta shrink-0">Loading…</span>
            )}
          </li>
        ))}
      </ul>
    </SettingsGroup>
  );
});
