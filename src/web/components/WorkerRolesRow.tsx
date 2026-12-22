import { useQuery, type QueryClient } from "@tanstack/react-query";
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
import { ReadProject, useReadMutation } from "../data-view.ts";
import { useClient } from "../device-scope.tsx";
import { ACTOR_LABELS, errorLine, formatTime, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { MEMORY_PLACEHOLDER, invalidateMemoryTree } from "../memory-model.ts";
import { invalidatePersona, useAliveRef } from "../pm-persona.ts";
import { guardedQueryFn, useHubQueryClient } from "../query-client.ts";
import { useRegisterUnsaved, useUnsavedGuard } from "../unsaved-guard.tsx";
import {
  commitWorkerRoleDetail,
  invalidateWorkerRoleDetail,
  invalidateWorkerRoles,
  partitionWorkerRoles,
  recentWorkerStatusView,
  roleApiError,
  roleKeyOf,
  roleMetaSummary,
  sameProjectTarget,
  sameRoleTarget,
  workerRoleDetailGenId,
  workerRoleDetailQueryKey,
  workerRolesGenId,
  workerRolesQueryKey,
  type ProjectTarget,
  type RoleTarget,
} from "../worker-roles-model.ts";
import { Button } from "../ui/button.tsx";
import { ArrowLeft, Check, ChevronRight } from "../ui/icons.ts";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import { Input, Textarea } from "../ui/input.tsx";
import { PanelState } from "../ui/panel.tsx";
import { MemoryEditor } from "./MemoryEditor.tsx";
import { MemoryEnvEditor } from "./MemoryEnvEditor.tsx";
import { RoleBareBaselineSection, RoleScorecardInline, RoleScorecardSection } from "./RoleScorecardSection.tsx";
import { CollapsibleGroup, INFO_ROW, InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";
import { TimeAgo } from "./TimeAgo.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";
import { useMobileShell } from "../shell-layout.ts";

const EMPTY_ROLES: readonly WorkerRoleView[] = [];

interface CreateRoleVars extends ProjectTarget {
  readonly name: string;
  readonly summary: string;
  readonly text?: string;
}

interface SaveIdentityVars extends RoleTarget {
  readonly name?: string;
  readonly summary?: string;
}

interface SaveRoleMemoryVars extends RoleTarget {
  readonly text: string;
}

export interface WorkerRolesRowProps {
  projectId: ProjectId;
  pmId: PmId;
  rev: number;
  readOnly: boolean;
  onOpenWorker?: (conversationId: ConversationId) => void;
  onRolesChanged?: () => void;
}

function rereadAfterRoleWrite(qc: QueryClient, { device, projectId, pmId }: ProjectTarget): void {
  void invalidateWorkerRoles(qc, device, projectId);
  void invalidatePersona(qc, device, pmId);
  void invalidateMemoryTree(qc, device, { kind: "pm", pmId });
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
  const aliveRef = useAliveRef();
  const activeTargetRef = useRef<ProjectTarget>({ device: client.device, projectId, pmId });
  activeTargetRef.current = { device: client.device, projectId, pmId };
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

  const createMutation = useReadMutation(
    {
      reads: (vars: CreateRoleVars) => workerRolesQueryKey(vars.device, vars.projectId),
      send: (vars) =>
        client.postWorkerRole(vars.projectId, {
          name: vars.name,
          summary: vars.summary,
          ...(vars.text !== undefined ? { text: vars.text } : {}),
        }),
      store: (vars) => (res) => commitWorkerRoleDetail(qc, vars.device, vars.projectId, res.role),
      onSuccess: (res, vars) => {
        rereadAfterRoleWrite(qc, vars);
        if (!aliveRef.current || !sameProjectTarget(activeTargetRef.current, vars)) return;
        onRolesChanged?.();
        onCreated(res.role);
      },
      onError: (err, vars) => {
        if (!aliveRef.current || !sameProjectTarget(activeTargetRef.current, vars)) return;
        setSubmitError(roleApiError(err));
      },
    },
    qc,
  );
  const submitting =
    createMutation.isPending &&
    createMutation.variables !== undefined &&
    sameProjectTarget(activeTargetRef.current, createMutation.variables);

  return (
    <form
      aria-label="Create Worker role"
      className="mb-3 grid grid-cols-1 gap-1 py-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canCreate || submitting) return;
        setSubmitError(null);
        createMutation.mutate({
          device: client.device,
          projectId,
          pmId,
          name: normalizeWorkerRoleName(name),
          summary: normalizeWorkerRoleSummary(summary),
          ...(memory !== "" ? { text: memory } : {}),
        });
      }}
    >
      <SettingsRow label="Name" stacked error={nameErr}>
        {(id) => (
          <Input
            id={id}
            type="text"
            value={name}
            disabled={submitting}
            aria-invalid={nameErr !== null}
            placeholder="reviewer"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => {
              setName(e.target.value);
              setSubmitError(null);
            }}
            className="h-8 font-mono type-row"
          />
        )}
      </SettingsRow>
      <SettingsRow label="Summary" stacked error={summaryErr}>
        {(id) => (
          <Input
            id={id}
            type="text"
            value={summary}
            disabled={submitting}
            aria-invalid={summaryErr !== null}
            placeholder="Use when reviewing PRs"
            onChange={(e) => {
              setSummary(e.target.value);
              setSubmitError(null);
            }}
            className="h-8 type-row"
          />
        )}
      </SettingsRow>
      <SettingsRow label="Memory" stacked>
        {(id) => (
          <Textarea
            id={id}
            value={memory}
            disabled={submitting}
            placeholder={MEMORY_PLACEHOLDER}
            rows={6}
            onChange={(e) => {
              setMemory(e.target.value);
              setSubmitError(null);
            }}
            className="type-code min-h-36"
          />
        )}
      </SettingsRow>
      {submitError !== null && (
        <div className="mt-1">
          <RowError error={submitError} />
        </div>
      )}
      <div className="mt-2 flex items-center justify-end gap-2 pointer-coarse:gap-3">
        <Button type="button" variant="ghost" size="sm" disabled={submitting} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={!canCreate || submitting}>
          {submitting && <BusyIcon aria-hidden="true" />}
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
  const mobile = useMobileShell();
  return (
    <SettingsGroup
      title="Recent Workers"
      label="Recent Workers"
      action={workers.length > 0 ? <span className="text-xs text-muted-foreground tabular-nums">{workers.length}</span> : undefined}
    >
      {workers.length === 0 ? (
        <p className="type-meta py-2 text-muted-foreground">No Workers yet</p>
      ) : (
        <ul aria-label="Recent Workers">
          {workers.map((worker) => {
            const view = recentWorkerStatusView(worker);
            const reportOnly = !mobile && (view.iconStatus === "done" || worker.reportStatus === "unformatted");
            const openId = worker.conversationId ?? null;
            const content = (
              <>
                <WorkStatusIcon status={view.iconStatus} workerId={worker.workerId} statusSource="role-row" className="shrink-0"
                  textOnly={reportOnly || worker.status === "ended"} />
                <span className="type-row min-w-0 flex-1 truncate text-foreground" title={worker.title}>
                  {worker.title}
                </span>
                <span className="type-meta ml-auto flex shrink-0 items-center gap-2 tabular-nums">
                  {view.stateText !== null && (
                    <span className={mobile ? "work-status-pill" : "text-muted-foreground"} data-status={view.iconStatus}>
                      {reportOnly && worker.reportStatus !== null ? "Reported" : view.stateText}
                    </span>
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
              <li key={worker.workerId} data-worker-id={String(worker.workerId)} data-worker-status-source="role-row">
                {openId !== null && onOpenWorker !== undefined ? (
                  <button
                    type="button"
                    onClick={() => onOpenWorker(openId)}
                    className={cn(INFO_ROW, "gap-2 text-left")}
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
          <p className="type-meta py-2 text-muted-foreground">No changes yet</p>
        ) : (
          <ul aria-label="Role history">
            {changes.map((change) => (
              <li key={change.id} className="py-2">
                <div className="type-row flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                  <span className="min-w-0 break-words">
                    <span className="font-medium">{ACTOR_LABELS[change.actor] ?? "You"}</span>
                    <span>{` updated to r${change.revision}`}</span>
                    {change.reason && <span>{`: ${change.reason}`}</span>}
                  </span>
                  <span className="type-meta shrink-0 text-muted-foreground tabular-nums">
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
  onRolesChanged,
}: {
  projectId: ProjectId;
  pmId: PmId;
  detail: WorkerRoleDetail;
  readOnly: boolean;
  onRolesChanged?: () => void;
}) {
  const client = useClient();
  const qc = useHubQueryClient();
  const aliveRef = useAliveRef();
  const activeTargetRef = useRef<RoleTarget>({ device: client.device, projectId, pmId, roleId: detail.id });
  activeTargetRef.current = { device: client.device, projectId, pmId, roleId: detail.id };
  const entityKey = `${client.device ?? ""}:${projectId}:${detail.id}`;
  const [trackedEntity, setTrackedEntity] = useState(entityKey);
  const [trackedKey, setTrackedKey] = useState(`${detail.id}:${detail.revision}:${detail.name}:${detail.summary}`);
  const [draftName, setDraftName] = useState(detail.name);
  const [draftSummary, setDraftSummary] = useState(detail.summary);
  const [savedFlash, setSavedFlash] = useState(false);
  const [saveError, setSaveError] = useState<ErrorLike | null>(null);

  if (trackedEntity !== entityKey) {
    setTrackedEntity(entityKey);
    setSavedFlash(false);
  }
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

  const saveMutation = useReadMutation(
    {
      reads: (vars: SaveIdentityVars) => roleKeyOf(vars),
      send: (vars) =>
        client.putWorkerRole(vars.projectId, vars.roleId, {
          ...(vars.name !== undefined ? { name: vars.name } : {}),
          ...(vars.summary !== undefined ? { summary: vars.summary } : {}),
        }),
      store: (vars) => (res) => commitWorkerRoleDetail(qc, vars.device, vars.projectId, res.role),
      onSuccess: (_res, vars) => {
        rereadAfterRoleWrite(qc, vars);
        if (!aliveRef.current || !sameRoleTarget(activeTargetRef.current, vars)) return;
        setSaveError(null);
        setSavedFlash(true);
        onRolesChanged?.();
      },
      onError: (err, vars) => {
        if (!aliveRef.current || !sameRoleTarget(activeTargetRef.current, vars)) return;
        setSaveError(roleApiError(err));
      },
    },
    qc,
  );
  const saving =
    saveMutation.isPending &&
    saveMutation.variables !== undefined &&
    sameRoleTarget(activeTargetRef.current, saveMutation.variables);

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
            disabled={readOnly || saving}
            aria-invalid={nameErr !== null}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => {
              setDraftName(e.target.value);
              setSavedFlash(false);
              setSaveError(null);
            }}
            className="h-8 font-mono type-row"
          />
        )}
      </SettingsRow>
      <SettingsRow label="Summary" stacked error={summaryErr}>
        {(id) => (
          <Input
            id={id}
            type="text"
            value={draftSummary}
            disabled={readOnly || saving}
            aria-invalid={summaryErr !== null}
            placeholder="Use when reviewing PRs"
            onChange={(e) => {
              setDraftSummary(e.target.value);
              setSavedFlash(false);
              setSaveError(null);
            }}
            className="h-8 type-row"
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
            disabled={saving}
            onClick={() => {
              setDraftName(detail.name);
              setDraftSummary(detail.summary);
              setSaveError(null);
              setSavedFlash(false);
            }}
          >
            Discard
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canSave || saving}
            onClick={() =>
              saveMutation.mutate({
                device: client.device,
                projectId,
                pmId,
                roleId: detail.id,
                ...(normName !== detail.name ? { name: normName } : {}),
                ...(normSummary !== detail.summary ? { summary: normSummary } : {}),
              })
            }
          >
            {saving && <BusyIcon aria-hidden="true" />}
            Save
          </Button>
        </div>
      )}
      {!dirty && savedFlash && (
        <div role="status" className="type-meta mt-2 flex items-center gap-2 font-medium text-success">
          <Check className="size-4 shrink-0" aria-hidden="true" />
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
  const aliveRef = useAliveRef();
  const activeTargetRef = useRef<RoleTarget>({ device: client.device, projectId, pmId, roleId });
  activeTargetRef.current = { device: client.device, projectId, pmId, roleId };
  const queryKey = useMemo(() => workerRoleDetailQueryKey(client.device, projectId, roleId), [client.device, projectId, roleId]);
  const genId = workerRoleDetailGenId(client.device, projectId, roleId);
  const roleOwner = useMemo<MemoryOwner>(() => ({ kind: "role", roleId }), [roleId]);

  const { data: detail, error, isFetching, refetch } = useQuery(
    {
      queryKey,
      queryFn: guardedQueryFn(qc, genId, queryKey, () => client.fetchWorkerRole(projectId, roleId)),
      staleTime: 0,
    },
    qc,
  );

  const prevRev = useRef(rev);
  useEffect(() => {
    if (prevRev.current !== rev) {
      prevRev.current = rev;
      void invalidateWorkerRoleDetail(qc, client.device, projectId, roleId);
    }
  }, [rev, qc, client.device, projectId, roleId]);

  const targetKey = `${client.device ?? ""}:${projectId}:${roleId}`;
  const [trackedTarget, setTrackedTarget] = useState(targetKey);
  const [memorySyncSeq, setMemorySyncSeq] = useState(0);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [lifecycleError, setLifecycleError] = useState<ErrorLike | null>(null);

  if (trackedTarget !== targetKey) {
    setTrackedTarget(targetKey);
    setConfirmArchive(false);
    setLifecycleError(null);
  }

  const memoryMutation = useReadMutation(
    {
      reads: (vars: SaveRoleMemoryVars) => roleKeyOf(vars),
      send: (vars) => client.putWorkerRole(vars.projectId, vars.roleId, { text: vars.text }),
      store: (vars) => (res) => commitWorkerRoleDetail(qc, vars.device, vars.projectId, res.role),
      onSuccess: (_res, vars) => {
        rereadAfterRoleWrite(qc, vars);
        if (!aliveRef.current || !sameRoleTarget(activeTargetRef.current, vars)) return;
        setMemorySyncSeq((n) => n + 1);
        onRolesChanged?.();
      },
    },
    qc,
  );
  const memoryMatchesTarget =
    memoryMutation.variables !== undefined && sameRoleTarget(activeTargetRef.current, memoryMutation.variables);
  const memorySaving = memoryMutation.isPending && memoryMatchesTarget;
  const memoryError = memoryMutation.error && memoryMatchesTarget ? roleApiError(memoryMutation.error) : undefined;

  const archiveMutation = useReadMutation(
    {
      reads: roleKeyOf,
      send: (vars: RoleTarget) => client.deleteWorkerRole(vars.projectId, vars.roleId),
      onSuccess: (_res, vars) => {
        rereadAfterRoleWrite(qc, vars);
        void invalidateWorkerRoleDetail(qc, vars.device, vars.projectId, vars.roleId);
        if (!aliveRef.current || !sameRoleTarget(activeTargetRef.current, vars)) return;
        setConfirmArchive(false);
        setLifecycleError(null);
        onRolesChanged?.();
        onBack();
      },
      onError: (err, vars) => {
        if (!aliveRef.current || !sameRoleTarget(activeTargetRef.current, vars)) return;
        setLifecycleError(roleApiError(err));
      },
    },
    qc,
  );
  const archiving =
    archiveMutation.isPending &&
    archiveMutation.variables !== undefined &&
    sameRoleTarget(activeTargetRef.current, archiveMutation.variables);

  const restoreMutation = useReadMutation(
    {
      reads: roleKeyOf,
      send: (vars: RoleTarget) => client.postRestoreWorkerRole(vars.projectId, vars.roleId),
      store: (vars) => (restored) => commitWorkerRoleDetail(qc, vars.device, vars.projectId, restored),
      onSuccess: (_restored, vars) => {
        rereadAfterRoleWrite(qc, vars);
        if (!aliveRef.current || !sameRoleTarget(activeTargetRef.current, vars)) return;
        setLifecycleError(null);
        onRolesChanged?.();
      },
      onError: (err, vars) => {
        if (!aliveRef.current || !sameRoleTarget(activeTargetRef.current, vars)) return;
        setLifecycleError(roleApiError(err));
      },
    },
    qc,
  );
  const restoring =
    restoreMutation.isPending &&
    restoreMutation.variables !== undefined &&
    sameRoleTarget(activeTargetRef.current, restoreMutation.variables);

  const handleFilesChanged = useCallback(() => {
    void invalidateWorkerRoleDetail(qc, client.device, projectId, roleId);
    void invalidateWorkerRoles(qc, client.device, projectId);
    void invalidatePersona(qc, client.device, pmId);
  }, [qc, client.device, projectId, roleId, pmId]);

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
          className="info-action touch-target gap-2 pointer-coarse:min-h-11"
        >
          <ArrowLeft className="size-4 shrink-0" aria-hidden="true" />
          All roles
        </button>
      </div>

      {detail === undefined && isFetching && <PanelState variant="loading" />}

      {detail === undefined && error && !isFetching && (
        <PanelState variant="error" message={errorLine(roleApiError(error))} onRetry={() => void refetch()} />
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
                    disabled={readOnly || restoring}
                    onClick={() => restoreMutation.mutate({ device: client.device, projectId, pmId, roleId })}
                  >
                    {restoring && <BusyIcon aria-hidden="true" />}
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
            {...(onRolesChanged !== undefined ? { onRolesChanged } : {})}
          />

          <RoleScorecardSection detail={detail} />

          <MemoryEditor
            key={`role-mem-${detail.id}`}
            owner={roleOwner}
            savedText={detail.memory}
            syncKey={`role:${detail.id}:${detail.revision}:${memorySyncSeq}`}
            rev={rev}
            initialFindings={detail.findings}
            readOnly={roleLocked}
            saving={memorySaving}
            onSave={(nextText) =>
              memoryMutation.mutate({ device: client.device, projectId, pmId, roleId, text: nextText })
            }
            onFilesChanged={handleFilesChanged}
            {...(memoryError !== undefined ? { saveError: memoryError } : {})}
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
                      disabled={archiving}
                      onClick={() => {
                        setConfirmArchive(false);
                        setLifecycleError(null);
                      }}
                    >
                      Cancel
                    </Button>
                    <InfoAction
                      danger
                      disabled={archiving}
                      onClick={() => archiveMutation.mutate({ device: client.device, projectId, pmId, roleId })}
                      className="pointer-coarse:min-h-11"
                    >
                      {archiving ? "Archiving…" : "Archive role"}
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
  const aliveRef = useAliveRef();
  const activeTargetRef = useRef<ProjectTarget>({ device: client.device, projectId, pmId });
  activeTargetRef.current = { device: client.device, projectId, pmId };
  const { guard } = useUnsavedGuard();
  const queryKey = useMemo(() => workerRolesQueryKey(client.device, projectId), [client.device, projectId]);
  const genId = workerRolesGenId(client.device, projectId);

  const targetKey = `${client.device ?? ""}:${projectId}`;
  const [trackedTarget, setTrackedTarget] = useState(targetKey);
  const [selectedRoleId, setSelectedRoleId] = useState<WorkerRoleId | null>(null);
  const [creating, setCreating] = useState(false);
  const [restoreError, setRestoreError] = useState<ErrorLike | null>(null);

  if (trackedTarget !== targetKey) {
    setTrackedTarget(targetKey);
    setSelectedRoleId(null);
    setCreating(false);
    setRestoreError(null);
  }

  const { data, error, isFetching, refetch } = useQuery(
    {
      queryKey,
      queryFn: guardedQueryFn(qc, genId, queryKey, () =>
        client.fetchWorkerRoles(projectId, { includeArchived: true }),
      ),
      staleTime: 0,
    },
    qc,
  );

  const prevRev = useRef(rev);
  useEffect(() => {
    if (prevRev.current !== rev) {
      prevRev.current = rev;
      void invalidateWorkerRoles(qc, client.device, projectId);
    }
  }, [rev, qc, client.device, projectId]);

  const restoreMutation = useReadMutation(
    {
      reads: roleKeyOf,
      send: (vars: RoleTarget) => client.postRestoreWorkerRole(vars.projectId, vars.roleId),
      store: (vars) => (restored) => commitWorkerRoleDetail(qc, vars.device, vars.projectId, restored),
      onSuccess: (_restored, vars) => {
        rereadAfterRoleWrite(qc, vars);
        if (!aliveRef.current || !sameProjectTarget(activeTargetRef.current, vars)) return;
        setRestoreError(null);
        onRolesChanged?.();
      },
      onError: (err, vars) => {
        if (!aliveRef.current || !sameProjectTarget(activeTargetRef.current, vars)) return;
        setRestoreError(roleApiError(err));
      },
    },
    qc,
  );
  const restoring =
    restoreMutation.isPending &&
    restoreMutation.variables !== undefined &&
    sameProjectTarget(activeTargetRef.current, restoreMutation.variables);

  if (selectedRoleId !== null) {
    return (
      <ReadProject value={projectId}>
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
      </ReadProject>
    );
  }

  const roles = data?.roles ?? EMPTY_ROLES;
  const { active, archived } = partitionWorkerRoles(roles);
  const canCreate = !readOnly && !creating && active.length < WORKER_ROLES_MAX_PER_PROJECT;

  return (
    <div className="info-list grid grid-cols-1">
      {data === undefined && isFetching && <PanelState variant="loading" />}

      {data === undefined && error && !isFetching && (
        <PanelState variant="error" message={errorLine(roleApiError(error))} onRetry={() => void refetch()} />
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
                  className="info-action-meta pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-end"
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
                  if (!aliveRef.current || activeTargetRef.current.projectId !== role.projectId) return;
                  setCreating(false);
                  setSelectedRoleId(role.id);
                }}
                {...(onRolesChanged !== undefined ? { onRolesChanged } : {})}
              />
            )}

            {active.length === 0 && !creating ? (
              <p className="type-meta py-2 text-muted-foreground">No Worker roles yet</p>
            ) : (
              <ul aria-label="Active roles">
                {active.map((role) => {
                  const meta = roleMetaSummary(role);
                  return (
                    <li key={role.id}>
                      <button
                        type="button"
                        onClick={() => guard(() => setSelectedRoleId(role.id))}
                        className={cn(INFO_ROW, "info-row-multiline gap-3 py-2 text-left")}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="type-row block truncate font-medium text-foreground" title={role.name}>
                            {role.name}
                          </span>
                          <span className="flex min-w-0 items-baseline justify-between gap-2">
                            <span className="type-meta min-w-0 flex-1 truncate text-muted-foreground" title={role.summary}>
                              {role.summary}
                            </span>
                            <RoleScorecardInline role={role} />
                          </span>
                        </span>
                        <span className="type-meta ml-auto flex shrink-0 items-center gap-2 tabular-nums">
                          {meta.findingText !== null && (
                            <span className="font-medium text-warn-foreground">{meta.findingText}</span>
                          )}
                          {meta.fileText !== null && (
                            <span className="text-muted-foreground">{meta.fileText}</span>
                          )}
                          <span className="text-muted-foreground">{meta.revisionText}</span>
                          <ChevronRight className="work-row-chevron size-4 shrink-0" aria-hidden="true" />
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </SettingsGroup>

          {data.bareBaseline !== undefined && data.bareBaseline.uses14d > 0 && (
            <RoleBareBaselineSection baseline={data.bareBaseline} />
          )}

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
                        className={cn(INFO_ROW, "info-row-multiline min-w-0 flex-1 text-left")}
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
                          disabled={restoring}
                          onClick={() =>
                            restoreMutation.mutate({ device: client.device, projectId, pmId, roleId: role.id })
                          }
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
