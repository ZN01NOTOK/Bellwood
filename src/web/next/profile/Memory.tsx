import { useTabState } from "../../tab-state.ts";
import { useRegisterUnsaved, useUnsavedGuard } from "../../unsaved-guard.tsx";
import { useState } from "react";
import type { MemoryOwner, MemoryTreeResponse } from "../../../shared/index.ts";
import { checkMemoryFilePath, MEMORY_MAX_FILES, PM_MEMORY_INDEX_FILE, toNfc } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { sendForRead } from "../../data-view.ts";
import { useClient } from "../../device-scope.tsx";
import type { MemoryTreeRow } from "../../memory-model.ts";
import { commitMemoryFileDelete, commitMemoryFileWrite, memoryFileGenId, memoryFilePathCollision, memoryFileQueryKey, memoryTreeGenId, memoryTreeNodesOf, memoryTreeQueryKey } from "../../memory-model.ts";
import { useHubQueryClient } from "../../query-client.ts";
import { TargetIconButton } from "../../ui/button.tsx";
import { Empty, Unread } from "../../ui/empty.tsx";
import { FormDialog, FormLine } from "../../ui/form-dialog.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { Strip } from "../../ui/strip.tsx";
import { Plus } from "../../ui/target-icons.ts";
import type { PageProps } from "./editing.ts";
import { useAction, useProfileRead } from "./editing.ts";
import { MemoryEditor } from "./MemoryEditor.tsx";

type Props = PageProps & {
  owner: MemoryOwner;
  /** The text of MEMORY.md, or how the read that brings it stands. */
  resident: string | { failed: string | null; busy: boolean; onRetry: () => void };
  onSave: (text: string) => Promise<(() => Promise<void>) | undefined>;
  onChange: () => void;
};

export function Memory({ owner, resident: text, onSave, onChange, ...page }: Props) {
  const client = useClient();
  const qc = useHubQueryClient();
  const key = memoryTreeQueryKey(client.device, owner);
  const tree = useProfileRead(key, memoryTreeGenId(client.device, owner), signal => client.fetchMemoryTree(owner, signal), page.rev);
  const pending = typeof text === "string" ? null : text;
  const resident = typeof text === "string" ? text : "";
  const known = pending ? undefined : tree.data;
  const rows = known ? memoryTreeNodesOf(known.items, resident, known.sharedRoleRefCounts) : [];
  const files = rows.filter(row => !row.isDir);
  const [path, open] = useTabState<string | null>("path", null);
  const [name, change] = useState<string | null>(null);
  useRegisterUnsaved(!!name);
  const { guard } = useUnsavedGuard();
  const create = useAction();
  const next = toNfc(name?.trim() ?? "");
  const error = next && (memoryFilePathCollision(next, rows) ? next + " is already there" : checkMemoryFilePath(next, { ownerKind: owner.kind }));
  const close = () => { change(null); create.reset(); };
  const add = () => void create.run("Couldn’t create file", async () => {
    await sendForRead(qc, { queryKey: key }, () => client.putMemoryFile(owner, next, { content: "", createOnly: true }),
      result => commitMemoryFileWrite(qc, client.device, owner, result.file, result.totalBytes));
    close();
    open(next);
    onChange();
  });
  const again = () => {
    if (pending?.failed) pending.onRetry();
    if (tree.isError) void tree.refetch();
  };
  if (path && known) {
    const props = { readOnly: page.readOnly, rev: page.rev, bodyRef: page.bodyRef, onClose: page.onClose, onBack: () => open(null), owner, tree: known, path };
    if (path === PM_MEMORY_INDEX_FILE) return <MemoryEditor {...props} saved={resident} onSave={onSave} />;
    return <MemoryFile {...props} row={files.find(row => row.path === path)} onChange={onChange} onDeleted={() => open(null)} />;
  }
  const full = files.length >= MEMORY_MAX_FILES;
  return (
    <TargetPanel bodyRef={page.bodyRef} onClose={page.onClose} onBack={owner.kind === "role" ? page.onBack : undefined} title="Memory" hideHeading={owner.kind !== "role"} actions={<TargetIconButton aria-label="New file" disabled={!known || page.readOnly || full} onClick={() => change("")}><Plus /></TargetIconButton>}
      strip={known && tree.isError && <Strip id="memory-read" action={{ label: "Try again", onClick: () => void tree.refetch(), busy: tree.isFetching }}>Couldn’t load Memory</Strip>}>
      <TargetSettingsRow file label={PM_MEMORY_INDEX_FILE} off={!known} onOpen={() => open(PM_MEMORY_INDEX_FILE)} />
      {!known && <Unread failed={pending?.failed ?? (tree.isError && !tree.data && "Couldn’t load Memory")} busy={pending?.busy ?? tree.isFetching} onRetry={again} />}
      {files.map(file => <TargetSettingsRow file key={file.path} label={file.path} onOpen={() => open(file.path)} />)}
      {known && !resident && !files.length && <Empty>No memory yet</Empty>}
      <FormDialog title="New file" open={name !== null} ready={!!next && !error && !full && !page.readOnly} busy={create.busy}
        error={error || create.error} onClose={() => guard(close)} onSubmit={add}>
        <FormLine label="Name" value={name ?? ""} onChange={e => { create.reset(); change(e.target.value); }} />
      </FormDialog>
    </TargetPanel>
  );
}

export function MemoryFile({ owner, path, row, onChange, onDeleted, tree, ...page }: PageProps & {
  owner: MemoryOwner; path: string; row: MemoryTreeRow | undefined; tree: MemoryTreeResponse; onChange: () => void; onDeleted: () => void;
}) {
  const client = useClient();
  const qc = useHubQueryClient();
  const key = memoryFileQueryKey(client.device, owner, path);
  const file = useProfileRead(key, memoryFileGenId(client.device, owner, path), signal => client.fetchMemoryFile(owner, path, signal), page.rev);
  if (!file.data) return (
    <TargetPanel bodyRef={page.bodyRef} onClose={page.onClose} onBack={page.onBack} title={path}>
      <Unread failed={file.isError && "Couldn’t load file"} onRetry={() => void file.refetch()} />
    </TargetPanel>
  );
  const saved = file.data.content;
  const write = async (content: string) => {
    await sendForRead(qc, { queryKey: key }, () => client.putMemoryFile(owner, path, { content }),
      result => commitMemoryFileWrite(qc, client.device, owner, result.file, result.totalBytes));
    onChange();
  };
  const remove = async () => {
    await sendForRead(qc, { queryKey: key }, () => client.deleteMemoryFile(owner, path),
      () => commitMemoryFileDelete(qc, client.device, owner, path));
    onDeleted();
    onChange();
  };
  const warning = (row?.indexed ? " MEMORY.md links to it." : "") + (row?.sharedRoleRefCount ? " Worker roles use it." : "");
  return <MemoryEditor bodyRef={page.bodyRef} rev={page.rev} onBack={page.onBack} onClose={page.onClose} path={path} tree={tree} owner={owner} saved={saved}
    readOnly={page.readOnly || !row || file.isError} retry={file.isError ? () => void file.refetch() : undefined}
    onSave={async text => { await write(text); return () => write(saved); }} deletion={{ warning, remove }} />;
}
