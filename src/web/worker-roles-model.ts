import type { QueryClient } from "@tanstack/react-query";
import {
  ROLE_SCORECARD_LONG_WINDOW_DAYS,
  ROLE_SCORECARD_SHORT_WINDOW_DAYS,
  checkMemoryEnvEntries,
  checkMemoryEnvKey,
  memoryOwnerKey,
  type MemoryEnvEntry,
  type MemoryEnvResponse,
  type MemoryOwner,
  type PmId,
  type ProjectId,
  type WorkerRoleDetail,
  type WorkerRoleId,
  type WorkerRoleRecentWorker,
  type WorkerRoleView,
} from "../shared/index.ts";
import { ApiError } from "./client.ts";
import { errorText, type ErrorLike } from "./format.ts";
import { queryGenerationOf, type QueryGeneration } from "./query-client.ts";
import type { WorkStatus } from "./work-status.ts";

export interface PartitionedWorkerRoles {
  readonly active: readonly WorkerRoleView[];
  readonly archived: readonly WorkerRoleView[];
}

export interface RoleMetaSummary {
  readonly revisionText: string;
  readonly fileText: string | null;
  readonly findingText: string | null;
}

export interface RoleScorecardInlineSummary {
  readonly usageText: string;
  readonly passText: string | null;
  readonly tooltip: string;
}

export interface RecentWorkerStatusView {
  readonly iconStatus: WorkStatus;
  readonly stateText: string | null;
  readonly stateTone: "neutral" | "warn" | "danger" | "success";
}

export interface EnvDraftRow {
  readonly id: string;
  readonly key: string;
  readonly value: string;
}

export interface EnvDraftValidation {
  readonly rowErrors: Readonly<Record<string, string>>;
  readonly formError: string | null;
  readonly valid: boolean;
}

export interface ProjectTarget {
  readonly device: string | null;
  readonly projectId: ProjectId;
  readonly pmId: PmId;
}

export interface RoleTarget extends ProjectTarget {
  readonly roleId: WorkerRoleId;
}

export interface EnvTarget {
  readonly device: string | null;
  readonly ownerKey: string;
}

export function sameProjectTarget(a: ProjectTarget, b: ProjectTarget): boolean {
  return a.device === b.device && a.projectId === b.projectId && a.pmId === b.pmId;
}

export function sameRoleTarget(a: RoleTarget, b: RoleTarget): boolean {
  return sameProjectTarget(a, b) && a.roleId === b.roleId;
}

export function sameEnvTarget(a: EnvTarget, b: EnvTarget): boolean {
  return a.device === b.device && a.ownerKey === b.ownerKey;
}

const partitionCache = new WeakMap<readonly WorkerRoleView[], PartitionedWorkerRoles>();
const metaCache = new WeakMap<WorkerRoleView, RoleMetaSummary>();
const scorecardInlineCache = new WeakMap<WorkerRoleView, RoleScorecardInlineSummary | null>();
const workerStatusCache = new WeakMap<WorkerRoleRecentWorker, RecentWorkerStatusView>();

function advanceGeneration(state: QueryGeneration): void {
  const next = Math.max(state.gen, state.latest) + 1;
  state.gen = next;
  state.latest = next;
}

export const workerRolesQueryKey = (device: string | null, projectId: ProjectId) =>
  ["worker-roles", device ?? "", projectId] as const;

export const workerRolesGenId = (device: string | null, projectId: ProjectId) =>
  `worker-roles:${device ?? ""}:${projectId}`;

export const workerRoleDetailQueryKey = (device: string | null, projectId: ProjectId, roleId: WorkerRoleId) =>
  ["worker-role", device ?? "", projectId, roleId] as const;

export const roleKeyOf = (role: RoleTarget) => workerRoleDetailQueryKey(role.device, role.projectId, role.roleId);

export const workerRoleDetailGenId = (device: string | null, projectId: ProjectId, roleId: WorkerRoleId) =>
  `worker-role:${device ?? ""}:${projectId}:${roleId}`;

export const memoryEnvQueryKey = (device: string | null, owner: MemoryOwner) =>
  ["memory-env", device ?? "", memoryOwnerKey(owner)] as const;

export const memoryEnvGenId = (device: string | null, owner: MemoryOwner) =>
  `memory-env:${device ?? ""}:${memoryOwnerKey(owner)}`;

export function invalidateWorkerRoles(qc: QueryClient, device: string | null, projectId: ProjectId): Promise<void> {
  advanceGeneration(queryGenerationOf(qc, workerRolesGenId(device, projectId)));
  return qc.invalidateQueries({ queryKey: workerRolesQueryKey(device, projectId) });
}

export function invalidateWorkerRoleDetail(
  qc: QueryClient,
  device: string | null,
  projectId: ProjectId,
  roleId: WorkerRoleId,
): Promise<void> {
  advanceGeneration(queryGenerationOf(qc, workerRoleDetailGenId(device, projectId, roleId)));
  return qc.invalidateQueries({ queryKey: workerRoleDetailQueryKey(device, projectId, roleId) });
}

export function invalidateMemoryEnv(qc: QueryClient, device: string | null, owner: MemoryOwner): Promise<void> {
  advanceGeneration(queryGenerationOf(qc, memoryEnvGenId(device, owner)));
  return qc.invalidateQueries({ queryKey: memoryEnvQueryKey(device, owner) });
}

export function commitWorkerRoleDetail(
  qc: QueryClient,
  device: string | null,
  projectId: ProjectId,
  role: WorkerRoleDetail,
): void {
  advanceGeneration(queryGenerationOf(qc, workerRoleDetailGenId(device, projectId, role.id)));
  qc.setQueryData<WorkerRoleDetail>(workerRoleDetailQueryKey(device, projectId, role.id), role);
}

export function commitMemoryEnv(
  qc: QueryClient,
  device: string | null,
  owner: MemoryOwner,
  entries: readonly MemoryEnvEntry[],
): void {
  advanceGeneration(queryGenerationOf(qc, memoryEnvGenId(device, owner)));
  qc.setQueryData<MemoryEnvResponse>(memoryEnvQueryKey(device, owner), { entries: [...entries] });
}

export function partitionWorkerRoles(roles: readonly WorkerRoleView[]): PartitionedWorkerRoles {
  const cached = partitionCache.get(roles);
  if (cached !== undefined) return cached;
  const active: WorkerRoleView[] = [];
  const archived: WorkerRoleView[] = [];
  for (const role of roles) {
    if (role.archivedAt === null) active.push(role);
    else archived.push(role);
  }
  const result: PartitionedWorkerRoles = { active, archived };
  partitionCache.set(roles, result);
  return result;
}

export function roleMetaSummary(role: WorkerRoleView): RoleMetaSummary {
  const cached = metaCache.get(role);
  if (cached !== undefined) return cached;
  const fileText =
    role.fileCount === null || role.fileCount === 0
      ? null
      : role.fileCount === 1
        ? "1 file"
        : `${role.fileCount} files`;
  const findingText =
    role.findingCount === 0 ? null : role.findingCount === 1 ? "1 issue" : `${role.findingCount} issues`;
  const result: RoleMetaSummary = {
    revisionText: `r${role.revision}`,
    fileText,
    findingText,
  };
  metaCache.set(role, result);
  return result;
}

export function roleScorecardInlineSummary(role: WorkerRoleView): RoleScorecardInlineSummary | null {
  if (scorecardInlineCache.has(role)) return scorecardInlineCache.get(role) ?? null;
  const s = role.scorecard;
  if (s.uses14d === 0) {
    scorecardInlineCache.set(role, null);
    return null;
  }
  const usageText = `${s.uses7d}/${s.uses14d} runs`;
  const passText = s.settled14d > 0 ? `${Math.round((s.firstPass14d / s.settled14d) * 100)}% pass` : null;
  const tooltipParts = [`${ROLE_SCORECARD_SHORT_WINDOW_DAYS}d: ${s.uses7d}, ${ROLE_SCORECARD_LONG_WINDOW_DAYS}d: ${s.uses14d}`];
  if (s.settled14d > 0) tooltipParts.push(`first-pass ${s.firstPass14d}/${s.settled14d}`);
  if (s.deliveredReviewFail.total > 0) {
    tooltipParts.push(`review FAIL ${s.deliveredReviewFail.count}/${s.deliveredReviewFail.total}`);
  }
  const result: RoleScorecardInlineSummary = {
    usageText,
    passText,
    tooltip: tooltipParts.join(", "),
  };
  scorecardInlineCache.set(role, result);
  return result;
}

export function recentWorkerStatusView(worker: WorkerRoleRecentWorker): RecentWorkerStatusView {
  const cached = workerStatusCache.get(worker);
  if (cached !== undefined) return cached;
  let result: RecentWorkerStatusView;
  if (worker.reportStatus === "gave_up") {
    result = { iconStatus: "failed", stateText: "Gave up", stateTone: "danger" };
  } else if (worker.reportStatus === "problem") {
    result = { iconStatus: "waiting_pm", stateText: "Problem", stateTone: "warn" };
  } else if (worker.status === "open") {
    result =
      worker.reportStatus === "done"
        ? { iconStatus: "done", stateText: "Reported", stateTone: "success" }
        : { iconStatus: "running", stateText: "Working", stateTone: "neutral" };
  } else if (worker.reportStatus === "done") {
    result = { iconStatus: "done", stateText: "Done", stateTone: "success" };
  } else {
    result = {
      iconStatus: "done",
      stateText: worker.reportStatus === "unformatted" ? "Reported" : "Ended",
      stateTone: "neutral",
    };
  }
  workerStatusCache.set(worker, result);
  return result;
}

export function roleApiError(err: unknown): ErrorLike {
  if (err instanceof ApiError && err.code === "invalid" && err.raw.trim() !== "") return err.raw;
  return errorText(err);
}

export function toEnvEntries(rows: readonly EnvDraftRow[]): MemoryEnvEntry[] {
  return rows.map((row) => ({ key: row.key.trim(), value: row.value }));
}

export function sameEnvEntries(a: readonly MemoryEnvEntry[], b: readonly MemoryEnvEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.key !== b[i]!.key || a[i]!.value !== b[i]!.value) return false;
  }
  return true;
}

export function validateEnvDraft(rows: readonly EnvDraftRow[]): EnvDraftValidation {
  const rowErrors: Record<string, string> = {};
  const seen = new Map<string, string>();
  for (const row of rows) {
    const trimmed = row.key.trim();
    const keyErr = checkMemoryEnvKey(trimmed);
    if (keyErr !== null) {
      rowErrors[row.id] = keyErr;
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) {
      rowErrors[row.id] = `Duplicate environment variable name "${trimmed}"`;
      continue;
    }
    seen.set(lower, row.id);
    if (row.value.includes("\0")) {
      rowErrors[row.id] = `Value for "${trimmed}" can't contain NUL bytes`;
    }
  }
  const hasRowError = Object.keys(rowErrors).length > 0;
  const entries = toEnvEntries(rows);
  const overall = hasRowError ? null : checkMemoryEnvEntries(entries);
  return {
    rowErrors,
    formError: overall,
    valid: !hasRowError && overall === null,
  };
}
