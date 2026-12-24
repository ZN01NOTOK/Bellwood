import { useState } from "react";
import type { UpdateWorkerRoleRequest, WorkerRoleView } from "../../../shared/index.ts";
import { checkWorkerRoleSummary, normalizeWorkerRoleSummary } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { sendForRead } from "../../data-view.ts";
import { useClient } from "../../device-scope.tsx";
import { useHubQueryClient } from "../../query-client.ts";
import { TargetButton, TargetIconButton } from "../../ui/button.tsx";
import { Confirm } from "../../ui/confirm.tsx";
import { Empty, Unread } from "../../ui/empty.tsx";
import { TargetField } from "../../ui/input.tsx";
import { Menu, MenuItem } from "../../ui/menu.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { Strip } from "../../ui/strip.tsx";
import { MoreHorizontal } from "../../ui/target-icons.ts";
import { useUnsavedGuard } from "../../unsaved-guard.tsx";
import { commitWorkerRoleDetail, invalidateWorkerRoleDetail, workerRoleDetailGenId, workerRoleDetailQueryKey } from "../../worker-roles-model.ts";
import { useAction, useDraft, useProfileRead } from "./editing.ts";
import { Environment } from "./Environment.tsx";
import { Memory } from "./Memory.tsx";
import type { RoleProps } from "./Roles.tsx";
import { RoleForm } from "./Roles.tsx";

export function RolePage({ projectId, roles, id, onChange, ...page }: RoleProps & { id: number; roles: readonly WorkerRoleView[] }) {
  const client = useClient();
  const qc = useHubQueryClient();
  const queryKey = workerRoleDetailQueryKey(client.device, projectId, id);
  const detail = useProfileRead(queryKey, workerRoleDetailGenId(client.device, projectId, id), signal => client.fetchWorkerRole(projectId, id, signal), page.rev);
  // The list already holds the name, the summary and the score. The memory comes with the detail.
  const role = detail.data ?? roles.find(known => known.id === id);
  const memory = detail.data?.memory;
  const [sub, show] = useState<"memory" | "environment" | null>(null);
  const [dialog, ask] = useState<"rename" | "archive" | "overwrite" | null>(null);
  const [editing, edit] = useState(false);
  const { guard } = useUnsavedGuard();
  const draft = useDraft(role?.summary ?? "", queryKey);
  const action = useAction();
  if (!role) return (
    <TargetPanel bodyRef={page.bodyRef} onClose={page.onClose} onBack={page.onBack} title="Worker role">
      <Unread failed={detail.isError && "Couldn’t load role"} onRetry={() => void detail.refetch()} />
    </TargetPanel>
  );
  const archived = role.archivedAt !== null;
  const locked = page.readOnly || action.busy || detail.isError || !detail.data;
  const update = async (body: UpdateWorkerRoleRequest) => {
    await sendForRead(qc, { queryKey }, () => client.putWorkerRole(projectId, id, body),
      answer => commitWorkerRoleDetail(qc, client.device, projectId, answer.role));
    onChange();
  };
  const refresh = () => { void invalidateWorkerRoleDetail(qc, client.device, projectId, id); onChange(); };
  const child = { rev: page.rev, bodyRef: page.bodyRef, onClose: page.onClose, readOnly: locked || archived, owner: { kind: "role", roleId: id } as const, onChange: refresh, onBack: () => show(null) };
  if (sub === "memory" && memory !== undefined) return <Memory {...child} resident={memory} onSave={async text => {
    await update({ text });
    return () => update({ text: memory });
  }} />;
  if (sub === "environment") return <Environment {...child} />;
  const problem = checkWorkerRoleSummary(draft.text);
  const close = () => { ask(null); action.reset(); };
  const cancel = () => { draft.clear(); edit(false); close(); };
  const save = () => void action.run("Not saved", async () => {
    await update({ summary: normalizeWorkerRoleSummary(draft.text) });
    cancel();
  });
  const archive = () => void action.run(archived ? "Couldn’t restore role" : "Couldn’t archive role", async () => {
    await sendForRead(qc, { queryKey }, async () => {
      if (archived) await client.postRestoreWorkerRole(projectId, id);
      else await client.deleteWorkerRole(projectId, id);
    });
    refresh();
    page.onBack();
  });
  const strip = detail.isError ? <Strip id="role-read" action={{ label: "Try again", onClick: () => void detail.refetch(), busy: detail.isFetching }}>Couldn’t refresh role</Strip>
    : action.error && !dialog ? <Strip id="role" onDismiss={action.reset}>{action.error}</Strip>
    : draft.conflict && <Strip id="summary" action={{ label: "Load it", onClick: cancel }}>Use when changed while you were editing</Strip>;
  return (
    <TargetPanel bodyRef={page.bodyRef} onClose={page.onClose} title={role.name} strip={strip} onBack={() => guard(page.onBack)}
      actions={<Menu align="end" trigger={<TargetIconButton aria-label="More"><MoreHorizontal /></TargetIconButton>}>
        {!archived && <MenuItem name="Rename" disabled={locked} onSelect={() => ask("rename")} />}
        <MenuItem name={archived ? "Restore" : "Archive"} disabled={locked || draft.dirty} onSelect={() => { action.reset(); ask("archive"); }} />
      </Menu>}>
      {editing ? (
        <div className="flex flex-col gap-2 p-3">
          <TargetField aria-label="Use when" disabled={locked || archived} value={draft.text} error={problem} onChange={e => draft.edit(e.target.value)} />
          <div className="flex justify-end gap-2">
            <TargetButton off={action.busy} onClick={cancel}>Cancel</TargetButton>
            <TargetButton off={locked || archived || !!problem || !draft.dirty} onClick={() => draft.conflict ? ask("overwrite") : save()}>Save</TargetButton>
          </div>
        </div>
      ) : <TargetSettingsRow acts label="Use when" value={role.summary} onOpen={locked || archived ? undefined : () => edit(true)} />}
      <TargetSettingsRow label="Memory" unknown={memory !== undefined ? undefined : detail.isError ? "failed" : "loading"} onOpen={() => show("memory")} />
      <TargetSettingsRow label="Environment" onOpen={() => show("environment")} />
      <Score workerRole={role} />
      {dialog === "rename" && <RoleForm roles={roles} current={role} locked={locked || archived} onClose={close}
        onSubmit={async ({ name }) => { await update({ name }); close(); }} />}
      <Confirm id={String(id)} open={!page.readOnly && (dialog === "archive" || dialog === "overwrite")} busy={action.busy} error={action.error}
        verb={dialog === "overwrite" ? "Save anyway" : archived ? "Restore" : "Archive"} onClose={close} onConfirm={dialog === "overwrite" ? save : archive}>
        {dialog === "overwrite" ? "Save over the newer version?" : (archived ? "Restore " : "Archive ") + role.name + "?"}
      </Confirm>
    </TargetPanel>
  );
}

export function Score({ workerRole: role }: { workerRole: WorkerRoleView }) {
  const score = role.scorecard;
  const rate = ({ count, total }: typeof score.rework) => total ? Math.round(count / total * 100) + "%" : "—";
  if (!score.uses14d) return <Empty>No runs yet</Empty>;
  return (
    <>
      <GroupTitle name="Last 14 days" />
      <TargetSettingsRow label="Runs" value={String(score.uses14d)} />
      <TargetSettingsRow label="Sent back" value={rate(score.rework)} />
      <TargetSettingsRow label="Timed out" value={rate(score.timeout)} />
      <TargetSettingsRow label="Had problems" value={rate(score.problem)} />
    </>
  );
}
