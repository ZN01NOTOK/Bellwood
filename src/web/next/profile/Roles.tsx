import { useTabState } from "../../tab-state.ts";
import { useState } from "react";
import type { CreateWorkerRoleRequest, WorkerRoleView } from "../../../shared/index.ts";
import { checkWorkerRoleName, checkWorkerRoleSummary, MAX_PERSONA_BYTES, normalizeWorkerRoleName, sameWorkerRoleName, utf8Bytes } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { sendForRead } from "../../data-view.ts";
import { useClient } from "../../device-scope.tsx";
import { useHubQueryClient } from "../../query-client.ts";
import { TargetIconButton } from "../../ui/button.tsx";
import { Empty, Unread } from "../../ui/empty.tsx";
import { Strip } from "../../ui/strip.tsx";
import { FormDialog, FormLine } from "../../ui/form-dialog.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { Plus } from "../../ui/target-icons.ts";
import { useRegisterUnsaved, useUnsavedGuard } from "../../unsaved-guard.tsx";
import { commitWorkerRoleDetail, invalidateWorkerRoles, partitionWorkerRoles, workerRolesGenId, workerRolesQueryKey } from "../../worker-roles-model.ts";
import type { PageProps } from "./editing.ts";
import { useAction, useProfileRead } from "./editing.ts";
import { RolePage } from "./RolePage.tsx";

export type RoleProps = PageProps & { projectId: number; onChange: () => void };

export function Roles({ projectId, onChange, ...page }: RoleProps) {
  const client = useClient();
  const qc = useHubQueryClient();
  const key = workerRolesQueryKey(client.device, projectId);
  const list = useProfileRead(key, workerRolesGenId(client.device, projectId), signal => client.fetchWorkerRoles(projectId, { includeArchived: true }, signal), page.rev);
  const [selected, open] = useTabState<number | null>("selected", null);
  const [adding, add] = useState(false);
  const [expanded, expand] = useTabState("expanded", false);
  const roles = list.data?.roles ?? [];
  const { active, archived } = partitionWorkerRoles(roles);
  const refresh = () => { void invalidateWorkerRoles(qc, client.device, projectId); onChange(); };
  const create = async (body: CreateWorkerRoleRequest) => {
    const { role } = await sendForRead(qc, { queryKey: key }, () => client.postWorkerRole(projectId, body),
      answer => commitWorkerRoleDetail(qc, client.device, projectId, answer.role));
    refresh();
    add(false);
    open(role.id);
  };
  if (selected !== null) return <RolePage bodyRef={page.bodyRef} rev={page.rev} readOnly={page.readOnly} onClose={page.onClose} projectId={projectId} roles={roles} id={selected} onChange={refresh} onBack={() => open(null)} />;
  return (
    <TargetPanel bodyRef={page.bodyRef} onClose={page.onClose} title="Worker roles" actions={<TargetIconButton aria-label="New role" disabled={page.readOnly || !list.data} onClick={() => add(true)}><Plus /></TargetIconButton>}
      strip={list.data && list.isError && <Strip id="roles-read" action={{ label: "Try again", onClick: () => void list.refetch(), busy: list.isFetching }}>Couldn’t load roles</Strip>}>
      {!list.data && <Unread failed={list.isError && "Couldn’t load roles"} onRetry={() => void list.refetch()} />}
      {list.data && roles.length === 0 && <Empty>No roles yet</Empty>}
      {active.map(role => <TargetSettingsRow key={role.id} label={role.name} onOpen={() => open(role.id)} />)}
      {!!archived.length && <GroupTitle name="Archived" open={expanded} onToggle={() => expand(!expanded)} />}
      {expanded && archived.map(role => <TargetSettingsRow key={role.id} label={role.name} onOpen={() => open(role.id)} />)}
      {adding && <RoleForm roles={roles} locked={page.readOnly} onSubmit={create} onClose={() => add(false)} />}
    </TargetPanel>
  );
}

export function RoleForm({ roles, current, locked, onSubmit, onClose }: {
  roles: readonly WorkerRoleView[]; current?: WorkerRoleView; locked: boolean;
  onSubmit: (body: CreateWorkerRoleRequest) => Promise<void>; onClose: () => void;
}) {
  const [name, setName] = useState(current?.name ?? "");
  const [summary, setSummary] = useState("");
  const [text, setText] = useState("");
  const action = useAction();
  const { guard } = useUnsavedGuard();
  useRegisterUnsaved(name !== (current?.name ?? "") || !!summary || !!text);
  const next = normalizeWorkerRoleName(name.trim());
  const duplicate = roles.some(r => r.id !== current?.id && sameWorkerRoleName(r.name, next));
  const problem = duplicate ? next + " is already there" : (next ? checkWorkerRoleName(next) : null) ??
    (summary ? checkWorkerRoleSummary(summary) : null) ?? (utf8Bytes(text) > MAX_PERSONA_BYTES ? "Memory exceeds 32 KB" : null);
  const ready = !locked && !!next && !problem && (current ? current.name !== next : !!summary.trim());
  return (
    <FormDialog title={current ? "Rename role" : "New role"} verb={current ? "Save" : "Create"} open ready={ready} busy={action.busy}
      onClose={() => guard(onClose)} error={problem ?? action.error}
      onSubmit={() => void action.run(current ? "Couldn’t rename role" : "Couldn’t create role", () => onSubmit({ name: next, summary: summary.trim(), text }))}>
      <FormLine label="Name" value={name} onChange={e => { action.reset(); setName(e.target.value); }} />
      {!current && <FormLine label="Use when" value={summary} onChange={e => setSummary(e.target.value)} />}
      {!current && <FormLine label="Memory" tall value={text} onChange={e => setText(e.target.value)} />}
    </FormDialog>
  );
}
