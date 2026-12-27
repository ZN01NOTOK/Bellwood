import type { HeldResourceItem, HeldResourceReason } from "../shared/index.ts";
import { shortPath } from "./format.ts";
import type { CleanupSummary } from "./resources-model.ts";

export const REASON_LABELS: Readonly<Record<HeldResourceReason, string>> = {
  uncommitted_changes: "Unsaved file edits",
  untracked_files: "Untracked files",
  orphaned_worktree: "No longer linked to Git",
  git_op_in_progress: "Git operation paused",
  unmerged_branch: "Unmerged branch",
  probe_failed: "Could not inspect",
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

export function humanTableName(table: string): string {
  const mapped = TABLE_LABELS[table];
  if (mapped !== undefined) return mapped;
  const spaced = table.replaceAll("_", " ");
  return spaced === "" ? table : spaced[0]!.toUpperCase() + spaced.slice(1);
}

export function humanDirectoryLabel(dir: { id: string; label: string }): string {
  return dir.id === "worktrees" ? "Worker workspaces" : dir.label;
}

export function discardDialogTitle(item: HeldResourceItem): string {
  if (item.kind === "worktree") return "Delete workspace?";
  if (item.kind === "git_branch") return "Delete branch?";
  if (item.kind === "temp_dir") return "Delete temp folder?";
  return "Stop process?";
}

export function resourceTarget(item: HeldResourceItem, compact: boolean): string {
  const path = (value: string) => compact ? shortPath(value) : value;
  if (item.kind === "worktree") return path(item.worktreePath);
  if (item.kind === "git_branch") return `${item.branch} (${path(item.repoFolder)})`;
  if (item.kind === "temp_dir") return path(item.tmpPath);
  return `PID ${item.pid} ${item.command}`.trim();
}

export function summarizeCleanup(res: CleanupSummary): string {
  const parts: string[] = [];
  if (res.purgedDbRows > 0) parts.push(`${res.purgedDbRows} old records`);
  if (res.removedFiles > 0) parts.push(`${res.removedFiles} files`);
  if (res.removedWorktrees > 0) parts.push(`${res.removedWorktrees} workspaces`);
  if (res.removedBranches > 0) parts.push(`${res.removedBranches} branches`);
  if (res.removedTempDirs > 0) parts.push(`${res.removedTempDirs} temp folders`);
  if (res.reapedProcesses > 0) parts.push(`${res.reapedProcesses} processes`);
  return parts.length === 0 ? "Nothing to clean" : `Cleaned ${parts.join(", ")}`;
}
