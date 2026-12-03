import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import {
  WORKER_ROLES_MAX_PER_PROJECT,
  checkWorkerRoleName,
  checkWorkerRoleSummary,
  normalizeWorkerRoleName,
  normalizeWorkerRoleSummary,
  type ConversationId,
  type MemoryOwner,
  type PmId,
  type ProjectId,
  type WorkerRoleChange,
  type WorkerRoleDetail,
  type WorkerRoleId,
  type WorkerRoleRecentWorker,
  type WorkerRoleView,
} from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { ACTOR_LABELS, errorLine, formatTime, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { invalidatePersona } from "../pm-persona.ts";
import { guardedQueryFn, useHubQueryClient } from "../query-client.ts";
import { useRegisterUnsaved, useUnsavedGuard } from "../unsaved-guard.tsx";
import {
  invalidateWorkerRoleDetail,
  invalidateWorkerRoles,
  partitionWorkerRoles,
  recentWorkerStatusView,
  roleApiError,
  roleMetaSummary,
  workerRoleDetailGenId,
  workerRoleDetailQueryKey,
  workerRolesGenId,
  workerRolesQueryKey,
} from "../worker-roles-model.ts";
import { Button } from "../ui/button.tsx";
import { ArrowLeft, Check, ChevronRight, Loader2 } from "../ui/icons.ts";
import { Input, Textarea } from "../ui/input.tsx";
import { MemoryEditor } from "./MemoryEditor.tsx";
import { MemoryEnvEditor } from "./MemoryEnvEditor.tsx";
import { CollapsibleGroup, INFO_ROW, InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";
import { TimeAgo } from "./TimeAgo.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

const EMPTY_ROLES: readonly WorkerRoleView[] = [];
const WORKER_STATE_COLORS = {
  neutral: "text-muted-foreground",
  warn: "text-warn-foreground",
  danger: "text-danger",
  success: "text-success",
} as const;

export interface WorkerRolesRowProps {
  projectId: ProjectId;
  pmId: PmId;
  rev: number;
  readOnly: boolean;
  onOpenWorker?: (conversationId: ConversationId) => void;
  onRolesChanged?: () => void;
}

function CreateRoleForm({
  projectId,
  pmId,
  onCreated,
  onCancel,
  onRolesChanged,
}: {
  projectId: ProjectId;
  pmId: PmId;
  onCreated: (role: WorkerRoleDetail) => void;
  onCancel: () => void;
  onRolesChanged?: () => void;
}) {
  const client = useClient();
  const qc = useHubQueryClient();
  const [name, setName] = useState("");
  const [summary, setSummary] = useState("");
  const [memory, setMemory] = useState("");
  const [submitError, setSubmitError] = useState<ErrorLike | null>(null);

  const nameErr = name.length > 0 ? checkWorkerRoleName(name) : null;
  const summaryErr = summary.length > 0 ? checkWorkerRoleSummary(summary) : null;
  const dirty = name !== "" || summary !== "" || memory !== "";
  const canCreate =
    name.trim() !== "" &&
    summary.trim() !== "" &&
    checkWorkerRoleName(name) === null &&
    checkWorkerRoleSummary(summary) === null;

  useRegisterUnsaved(dirty);

  const createMutation = useMutation(
    {
      mutationFn: async () =>
        client.postWorkerRole(projectId, {
          name: normalizeWorkerRoleName(name),
          summary: normalizeWorkerRoleSummary(summary),
          ...(memory !== "" ? { text: memory } : {}),
        }),
      onSuccess: (res) => {
        qc.setQueryData(workerRoleDetailQueryKey(client.device, projectId, res.role.id), res.role);
        void invalidateWorkerRoles(qc, client.device, projectId);
        void invalidatePersona(qc, client.device, pmId);
        onRolesChanged?.();
        onCreated(res.role);
      },
      onError: (err) => {
        setSubmitError(roleApiError(err));
      },
    },
    qc,
  );

  return (
    <form
      aria-label="Create Worker role"
      className="mb-3 grid grid-cols-1 gap-1 py-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canCreate || createMutation.isPending) return;
        setSubmitError(null);
        createMutation.mutate();
      }}
    >
      <SettingsRow label="Name" stacked error={nameErr}>
        {(id) => (
          <Input
            id={id}
            type="text"
            value={name}
            disabled={createMutation.isPending}
            aria-invalid={nameErr !== null}
            placeholder="reviewer"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => {
              setName(e.target.value);
              setSubmitError(null);
            }}
            className="h-8 font-mono text-minor"
          />
        )}
      </SettingsRow>
      <SettingsRow label="Summary" stacked error={summaryErr}>
        {(id) => (
          <Input
            id={id}
            type="text"
            value={summary}
            disabled={createMutation.isPending}
            aria-invalid={summaryErr !== null}
            placeholder="Reviews PRs and checks diffs"
            onChange={(e) => {
              setSummary(e.target.value);
              setSubmitError(null);
            }}
            className="h-8 text-minor"
          />
        )}
      </SettingsRow>
      <SettingsRow label="Memory" stacked>
        {(id) => (
          <Textarea
            id={id}
            value={memory}
            disabled={createMutation.isPending}
            placeholder="- [rule] Focus on regressions and edge cases."
            rows={4}
            onChange={(e) => {
              setMemory(e.target.value);
              setSubmitError(null);
            }}
            className="min-h-20 font-mono text-minor"
          />
        )}
      </SettingsRow>
      {submitError !== null && (
        <div className="mt-1">
          <RowError error={submitError} />
        </div>
      )}
      <div className="mt-2 flex items-center justify-end gap-2 pointer-coarse:gap-3">
        <Button type="button" variant="ghost" size="sm" disabled={createMutation.isPending} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={!canCreate || createMutation.isPending}>
          {createMutation.isPending && <Loader2 aria-hidden="true" />}
          Create role
        </Button>
      </div>
    </form>
  );
}

function RecentWorkersSection({
  workers,
  onOpenWorker,
}: {
  workers: readonly WorkerRoleRecentWorker[];
  onOpenWorker?: (conversationId: ConversationId) => void;
}) {
  return (
    <SettingsGroup
      title="Recent Workers"
      label="Recent Workers"
      action={workers.length > 0 ? <span className="text-xs text-muted-foreground tabular-nums">{workers.length}</span> : undefined}
    >
      {workers.length === 0 ? (
        <p className="py-3 text-minor text-muted-foreground">No Workers yet</p>
      ) : (
        <ul aria-label="Recent Workers">
          {workers.map((worker) => {
            const view = recentWorkerStatusView(worker);
            const openId = worker.conversationId ?? null;
            const content = (
              <>
                <WorkStatusIcon status={view.iconStatus} className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate text-minor text-foreground" title={worker.title}>
                  {worker.title}
                </span>
                <span className="ml-auto flex shrink-0 items-center gap-2.5 text-xs tabular-nums">
                  {view.stateText !== null && (
                    <span className={cn("font-medium", WORKER_STATE_COLORS[view.stateTone])}>{view.stateText}</span>
                  )}
                  {worker.roleRevision !== null && (
                    <span className="text-muted-foreground">{`r${worker.roleRevision}`}</span>
                  )}
                  <span className="text-muted-foreground">
                    <TimeAgo at={worker.updatedAt} />
                  </span>
                </span>
              </>
            );
            return (
              <li key={worker.workerId}>
                {openId !== null && onOpenWorker !== undefined ? (
                  <button
                    type="button"
                    onClick={() => onOpenWorker(openId)}
                    className={cn(INFO_ROW, "w-full gap-2 text-left")}
                  >
                    {content}
                  </button>
                ) : (
                  <div className={cn(INFO_ROW, "gap-2")}>{content}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </SettingsGroup>
  );
}

function RoleHistorySection({ changes }: { changes: readonly WorkerRoleChange[] }) {
  return (
    <div className="info-sec">
      <CollapsibleGroup title="History" summary={String(changes.length)}>
        {changes.length === 0 ? (
          <p className="py-3 text-minor text-muted-foreground">No changes yet</p>
        ) : (
          <ul aria-label="Role history">
            {changes.map((change) => (
              <li key={change.id} className="py-1.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-minor">
                  <span className="min-w-0 break-words">
                    <span className="font-medium">{ACTOR_LABELS[change.actor] ?? "You"}</span>
                    <span>{` updated to r${change.revision}`}</span>
                    {change.reason && <span>{`: ${change.reason}`}</span>}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {formatTime(change.createdAt)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </CollapsibleGroup>
    </div>
  );
}

function RoleIdentitySection({
  projectId,
  pmId,
  detail,
  readOnly,
  onUpdated,
  onRolesChanged,
}: {
  projectId: ProjectId;
  pmId: PmId;
  detail: WorkerRoleDetail;
  readOnly: boolean;
  onUpdated: (role: WorkerRoleDetail) => void;
  onRolesChanged?: () => void;
}) {
  const client = useClient();
  const qc = useHubQueryClient();
  const [trackedKey, setTrackedKey] = useState(`${detail.id}:${detail.revision}:${detail.name}:${detail.summary}`);
  const [draftName, setDraftName] = useState(detail.name);
  const [draftSummary, setDraftSummary] = useState(detail.summary);
  const [savedFlash, setSavedFlash] = useState(false);
  const [saveError, setSaveError] = useState<ErrorLike | null>(null);

  const syncKey = `${detail.id}:${detail.revision}:${detail.name}:${detail.summary}`;
  if (trackedKey !== syncKey) {
    setTrackedKey(syncKey);
    setDraftName(detail.name);
    setDraftSummary(detail.summary);
    setSaveError(null);
  }

  const nameErr = draftName !== detail.name || draftName.length === 0 ? checkWorkerRoleName(draftName) : null;
  const summaryErr =
    draftSummary !== detail.summary || draftSummary.length === 0 ? checkWorkerRoleSummary(draftSummary) : null;
  const normName = normalizeWorkerRoleName(draftName);
  const normSummary = normalizeWorkerRoleSummary(draftSummary);
  const dirty = normName !== detail.name || normSummary !== detail.summary;
  const canSave = dirty && checkWorkerRoleName(draftName) === null && checkWorkerRoleSummary(draftSummary) === null;

  useRegisterUnsaved(dirty);

  const saveMutation = useMutation(
    {
      mutationFn: async () =>
        client.putWorkerRole(projectId, detail.id, {
          ...(normName !== detail.name ? { name: normName } : {}),
          ...(normSummary !== detail.summary ? { summary: normSummary } : {}),
        }),
      onSuccess: (res) => {
        onUpdated(res.role);
        setSaveError(null);
        setSavedFlash(true);
        void invalidateWorkerRoles(qc, client.device, projectId);
        void invalidatePersona(qc, client.device, pmId);
        onRolesChanged?.();
      },
      onError: (err) => {
        setSaveError(roleApiError(err));
      },
    },
    qc,
  );

  return (
    <SettingsGroup
      title="Role"
      label="Role"
      action={<span className="text-xs text-muted-foreground tabular-nums">{`r${detail.revision}`}</span>}
    >
      <SettingsRow label="Name" stacked error={nameErr}>
        {(id) => (
          <Input
            id={id}
            type="text"
            value={draftName}
            disabled={readOnly || saveMutation.isPending}
            aria-invalid={nameErr !== null}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => {
              setDraftName(e.target.value);
              setSavedFlash(false);
              setSaveError(null);
            }}
            className="h-8 font-mono text-minor"
          />
        )}
      </SettingsRow>
      <SettingsRow label="Summary" stacked error={summaryErr}>
        {(id) => (
          <Input
            id={id}
            type="text"
            value={draftSummary}
            disabled={readOnly || saveMutation.isPending}
            aria-invalid={summaryErr !== null}
            onChange={(e) => {
              setDraftSummary(e.target.value);
              setSavedFlash(false);
              setSaveError(null);
            }}
            className="h-8 text-minor"
          />
        )}
      </SettingsRow>
      {saveError !== null && (
        <div className="mt-1">
          <RowError error={saveError} />
        </div>
      )}
      {dirty && !readOnly && (
        <div className="mt-2 flex items-center justify-end gap-2 pointer-coarse:gap-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saveMutation.isPending}
            onClick={() => {
              setDraftName(detail.name);
              setDraftSummary(detail.summary);
              setSaveError(null);
              setSavedFlash(false);
            }}
          >
            Discard
          </Button>
          <Button type="button" size="sm" disabled={!canSave || saveMutation.isPending} onClick={() => saveMutation.mutate()}>
            {saveMutation.isPending && <Loader2 aria-hidden="true" />}
            Save
          </Button>
        </div>
      )}
      {!dirty && savedFlash && (
        <div role="status" className="mt-2 flex items-center gap-1.5 text-xs font-medium text-success">
          <Check className="size-3.5 shrink-0" aria-hidden="true" />
          Saved
        </div>
      )}
    </SettingsGroup>
  );
}

function RoleDetailView({
  projectId,
  pmId,
  roleId,
  rev,
  readOnly,
  onBack,
  onOpenWorker,
  onRolesChanged,
}: {
  projectId: ProjectId;
  pmId: PmId;
  roleId: WorkerRoleId;
  rev: number;
  readOnly: boolean;
  onBack: () => void;
  onOpenWorker?: (conversationId: ConversationId) => void;
  onRolesChanged?: () => void;
}) {
  const client = useClient();
  const qc = useHubQueryClient();
  const queryKey = useMemo(() => workerRoleDetailQueryKey(client.device, projectId, roleId), [client.device, projectId, roleId]);
  const genId = workerRoleDetailGenId(client.device, projectId, roleId);
  const roleOwner = useMemo<MemoryOwner>(() => ({ kind: "role", roleId }), [roleId]);

  const { data: detail, error, isFetching, refetch } = useQuery(
    {
      queryKey,
      queryFn: guardedQueryFn(qc, genId, queryKey, (signal) => client.fetchWorkerRole(projectId, roleId, signal)),
      staleTime: 0,
    },
    qc,
  );

  const prevRev = useRef(rev);
  useEffect(() => {
    if (prevRev.current !== rev) {
      prevRev.current = rev;
      void refetch();
    }
  }, [rev, refetch]);

  const [memorySyncSeq, setMemorySyncSeq] = useState(0);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [lifecycleError, setLifecycleError] = useState<ErrorLike | null>(null);

  const setDetail = useCallback(
    (next: WorkerRoleDetail) => {
      qc.setQueryData(queryKey, next);
    },
    [qc, queryKey],
  );

  const memoryMutation = useMutation(
    {
      mutationFn: async (text: string) => client.putWorkerRole(projectId, roleId, { text }),
      onSuccess: (res) => {
        setMemorySyncSeq((n) => n + 1);
        setDetail(res.role);
        void invalidateWorkerRoles(qc, client.device, projectId);
        void invalidatePersona(qc, client.device, pmId);
        onRolesChanged?.();
      },
    },
    qc,
  );

  const archiveMutation = useMutation(
    {
      mutationFn: async () => client.deleteWorkerRole(projectId, roleId),
      onSuccess: () => {
        setConfirmArchive(false);
        setLifecycleError(null);
        void invalidateWorkerRoles(qc, client.device, projectId);
        void invalidateWorkerRoleDetail(qc, client.device, projectId, roleId);
        void invalidatePersona(qc, client.device, pmId);
        onRolesChanged?.();
        onBack();
      },
      onError: (err) => setLifecycleError(roleApiError(err)),
    },
    qc,
  );

  const restoreMutation = useMutation(
    {
      mutationFn: async () => client.postRestoreWorkerRole(projectId, roleId),
      onSuccess: (restored) => {
        setLifecycleError(null);
        setDetail(restored);
        void invalidateWorkerRoles(qc, client.device, projectId);
        void invalidatePersona(qc, client.device, pmId);
        onRolesChanged?.();
      },
      onError: (err) => setLifecycleError(roleApiError(err)),
    },
    qc,
  );

  const handleFilesChanged = useCallback(() => {
    void invalidateWorkerRoleDetail(qc, client.device, projectId, roleId);
    void invalidateWorkerRoles(qc, client.device, projectId);
  }, [qc, client.device, projectId, roleId]);

  const handleEnvSaved = useCallback(() => {
    void invalidateWorkerRoleDetail(qc, client.device, projectId, roleId);
  }, [qc, client.device, projectId, roleId]);

  const roleLocked = readOnly || detail?.archivedAt !== null;

  return (
    <div className="info-list grid grid-cols-1">
      <div className="mb-2 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onBack}
          className="info-action touch-target gap-1.5 pointer-coarse:min-h-11"
        >
          <ArrowLeft className="size-3.5 shrink-0" aria-hidden="true" />
          All roles
        </button>
      </div>

      {detail === undefined && isFetching && (
        <div className="flex items-center justify-center gap-2 py-8 text-minor text-muted-foreground">
          <Loader2 className="size-pixel" aria-hidden="true" />
          Loading…
        </div>
      )}

      {detail === undefined && error && !isFetching && (
        <div className="flex items-center justify-center gap-3 py-8">
          <p role="alert" className="text-minor text-danger">
            {errorLine(roleApiError(error))}
          </p>
          <InfoAction onClick={() => void refetch()}>Retry</InfoAction>
        </div>
      )}

      {detail !== undefined && (
        <>
          {detail.archivedAt !== null && (
            <SettingsGroup label="Archive status">
              <SettingsRow label="Archived" error={lifecycleError}>
                {() => (
                  <Button
                    type="button"
                    size="sm"
                    disabled={readOnly || restoreMutation.isPending}
                    onClick={() => restoreMutation.mutate()}
                  >
                    {restoreMutation.isPending && <Loader2 aria-hidden="true" />}
                    Restore role
                  </Button>
                )}
              </SettingsRow>
            </SettingsGroup>
          )}

          <RoleIdentitySection
            projectId={projectId}
            pmId={pmId}
            detail={detail}
            readOnly={roleLocked}
            onUpdated={setDetail}
            {...(onRolesChanged !== undefined ? { onRolesChanged } : {})}
          />

          <MemoryEditor
            key={`role-mem-${detail.id}`}
            owner={roleOwner}
            savedText={detail.memory}
            syncKey={`role:${detail.id}:${detail.revision}:${memorySyncSeq}`}
            rev={rev}
            initialFindings={detail.findings}
            readOnly={roleLocked}
            saving={memoryMutation.isPending}
            onSave={(nextText) => memoryMutation.mutate(nextText)}
            onFilesChanged={handleFilesChanged}
            {...(memoryMutation.error ? { saveError: roleApiError(memoryMutation.error) } : {})}
          />

          <MemoryEnvEditor
            key={`role-env-${detail.id}`}
            owner={roleOwner}
            readOnly={roleLocked}
            rev={rev}
            onSaved={handleEnvSaved}
          />

          <RecentWorkersSection
            workers={detail.recentWorkers}
            {...(onOpenWorker !== undefined ? { onOpenWorker } : {})}
          />

          <RoleHistorySection changes={detail.changes} />

          {!roleLocked && (
            <div className="info-sec pt-3">
              {confirmArchive ? (
                <div className="grid grid-cols-1 gap-2 py-1">
                  <p className="text-xs text-muted-foreground break-words [overflow-wrap:anywhere]">
                    {`Archive "${detail.name}"? Running Workers finish normally, and you can restore the role later.`}
                  </p>
                  {lifecycleError !== null && <RowError error={lifecycleError} />}
                  <div className="flex items-center justify-end gap-4">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={archiveMutation.isPending}
                      onClick={() => {
                        setConfirmArchive(false);
                        setLifecycleError(null);
                      }}
                    >
                      Cancel
                    </Button>
                    <InfoAction
                      danger
                      disabled={archiveMutation.isPending}
                      onClick={() => archiveMutation.mutate()}
                      className="pointer-coarse:min-h-11"
                    >
                      {archiveMutation.isPending ? "Archiving…" : "Archive role"}
                    </InfoAction>
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-4">
                  <InfoAction
                    danger
                    onClick={() => {
                      setConfirmArchive(true);
                      setLifecycleError(null);
                    }}
                    className="pointer-coarse:min-h-11"
                  >
                    Archive role
                  </InfoAction>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function WorkerRolesRow({
  projectId,
  pmId,
  rev,
  readOnly,
  onOpenWorker,
  onRolesChanged,
}: WorkerRolesRowProps): React.ReactElement {
  const client = useClient();
  const qc = useHubQueryClient();
  const { guard } = useUnsavedGuard();
  const queryKey = useMemo(() => workerRolesQueryKey(client.device, projectId), [client.device, projectId]);
  const genId = workerRolesGenId(client.device, projectId);

  const [trackedProjectId, setTrackedProjectId] = useState(projectId);
  const [selectedRoleId, setSelectedRoleId] = useState<WorkerRoleId | null>(null);
  const [creating, setCreating] = useState(false);
  const [restoreError, setRestoreError] = useState<ErrorLike | null>(null);

  if (trackedProjectId !== projectId) {
    setTrackedProjectId(projectId);
    setSelectedRoleId(null);
    setCreating(false);
    setRestoreError(null);
  }

  const { data, error, isFetching, refetch } = useQuery(
    {
      queryKey,
      queryFn: guardedQueryFn(qc, genId, queryKey, (signal) =>
        client.fetchWorkerRoles(projectId, { includeArchived: true }, signal),
      ),
      staleTime: 0,
    },
    qc,
  );

  const prevRev = useRef(rev);
  useEffect(() => {
    if (prevRev.current !== rev) {
      prevRev.current = rev;
      void refetch();
    }
  }, [rev, refetch]);

  const restoreMutation = useMutation(
    {
      mutationFn: async (roleId: WorkerRoleId) => client.postRestoreWorkerRole(projectId, roleId),
      onSuccess: () => {
        setRestoreError(null);
        void invalidateWorkerRoles(qc, client.device, projectId);
        void invalidatePersona(qc, client.device, pmId);
        onRolesChanged?.();
      },
      onError: (err) => setRestoreError(roleApiError(err)),
    },
    qc,
  );

  if (selectedRoleId !== null) {
    return (
      <RoleDetailView
        projectId={projectId}
        pmId={pmId}
        roleId={selectedRoleId}
        rev={rev}
        readOnly={readOnly}
        onBack={() => guard(() => setSelectedRoleId(null))}
        {...(onOpenWorker !== undefined ? { onOpenWorker } : {})}
        {...(onRolesChanged !== undefined ? { onRolesChanged } : {})}
      />
    );
  }

  const roles = data?.roles ?? EMPTY_ROLES;
  const { active, archived } = partitionWorkerRoles(roles);
  const canCreate = !readOnly && !creating && active.length < WORKER_ROLES_MAX_PER_PROJECT;

  return (
    <div className="info-list grid grid-cols-1">
      {data === undefined && isFetching && (
        <div className="flex items-center justify-center gap-2 py-8 text-minor text-muted-foreground">
          <Loader2 className="size-pixel" aria-hidden="true" />
          Loading…
        </div>
      )}

      {data === undefined && error && !isFetching && (
        <div className="flex items-center justify-center gap-3 py-8">
          <p role="alert" className="text-minor text-danger">
            {errorLine(roleApiError(error))}
          </p>
          <InfoAction onClick={() => void refetch()}>Retry</InfoAction>
        </div>
      )}

      {data !== undefined && (
        <>
          <SettingsGroup
            title="Active"
            label="Active Worker roles"
            action={
              canCreate ? (
                <InfoAction
                  onClick={() => setCreating(true)}
                  className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-end"
                >
                  New role
                </InfoAction>
              ) : undefined
            }
          >
            {creating && (
              <CreateRoleForm
                projectId={projectId}
                pmId={pmId}
                onCancel={() => guard(() => setCreating(false))}
                onCreated={(role) => {
                  setCreating(false);
                  setSelectedRoleId(role.id);
                }}
                {...(onRolesChanged !== undefined ? { onRolesChanged } : {})}
              />
            )}

            {active.length === 0 && !creating ? (
              <p className="py-6 text-center text-minor text-muted-foreground">No Worker roles yet</p>
            ) : (
              <ul aria-label="Active roles">
                {active.map((role) => {
                  const meta = roleMetaSummary(role);
                  return (
                    <li key={role.id}>
                      <button
                        type="button"
                        onClick={() => guard(() => setSelectedRoleId(role.id))}
                        className={cn(INFO_ROW, "w-full gap-3 py-1.5 text-left")}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-minor font-medium text-foreground" title={role.name}>
                            {role.name}
                          </span>
                          <span className="block truncate text-xs text-muted-foreground" title={role.summary}>
                            {role.summary}
                          </span>
                        </span>
                        <span className="ml-auto flex shrink-0 items-center gap-2.5 text-xs tabular-nums">
                          {meta.findingText !== null && (
                            <span className="font-medium text-warn-foreground">{meta.findingText}</span>
                          )}
                          {meta.fileText !== null && (
                            <span className="text-muted-foreground">{meta.fileText}</span>
                          )}
                          <span className="text-muted-foreground">{meta.revisionText}</span>
                          <ChevronRight className="work-row-chevron size-3.5 shrink-0" aria-hidden="true" />
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </SettingsGroup>

          {archived.length > 0 && (
            <div className="info-sec">
              <CollapsibleGroup title="Archived" summary={String(archived.length)}>
                {restoreError !== null && (
                  <div className="mb-1">
                    <RowError error={restoreError} />
                  </div>
                )}
                <ul aria-label="Archived roles">
                  {archived.map((role) => (
                    <li key={role.id} className="flex items-center justify-between gap-3 py-1">
                      <button
                        type="button"
                        onClick={() => guard(() => setSelectedRoleId(role.id))}
                        className={cn(INFO_ROW, "min-w-0 flex-1 text-left")}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-minor text-muted-foreground" title={role.name}>
                            {role.name}
                          </span>
                          <span className="block truncate text-xs text-muted-foreground" title={role.summary}>
                            {role.summary}
                          </span>
                        </span>
                      </button>
                      {!readOnly && (
                        <InfoAction
                          disabled={restoreMutation.isPending}
                          onClick={() => restoreMutation.mutate(role.id)}
                          className="shrink-0 pointer-coarse:min-h-11"
                        >
                          Restore
                        </InfoAction>
                      )}
                    </li>
                  ))}
                </ul>
              </CollapsibleGroup>
            </div>
          )}
        </>
      )}
    </div>
  );
}
