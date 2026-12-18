import { formatMemoryBytes, utf8Bytes, type PersonaView, type Pm, type ProjectFolder, type TriggerRecord } from "../shared/index.ts";
import { isSupportedMemoryFinding } from "./memory-model.ts";

// Invariant: the Info tab is a list of rows that each open one existing editor; values here are display text only.

/** Drill-down pages of the Info tab; route.ts parses `#/pm/<id>/<page>` against this list. */
export const INFO_PAGES = [
  "model",
  "folders",
  "triggers",
  "capabilities",
  "persona",
  "memory",
  "roles",
  "environment",
  "worktree",
  "history",
] as const;
export type InfoPage = (typeof INFO_PAGES)[number];

export function isInfoPage(value: string): value is InfoPage {
  return (INFO_PAGES as readonly string[]).includes(value);
}

export interface InfoRow {
  page: InfoPage;
  label: string;
  /** Right-aligned muted value, or null when the row shows only the chevron. */
  value: string | null;
}

export interface InfoRowsInput {
  pm: Pick<Pm, "archivedAt">;
  persona: Pick<PersonaView, "text" | "changes" | "findings" | "envKeyCount" | "workerRoleCount">;
  modelText: string;
  folders: readonly Pick<ProjectFolder, "path" | "isMain">[];
  triggers: readonly Pick<TriggerRecord, "status">[];
  /** Enabled and total capabilities, or null while loading. */
  capabilities: { enabled: number; total: number } | null;
  /** Memory file count, or null while loading. */
  memoryFiles: number | null;
  hasProject: boolean;
  setupCommand: string | null;
}

const INFO_PAGE_TITLES: Readonly<Record<InfoPage, string>> = {
  model: "Model",
  folders: "Folders",
  triggers: "Triggers",
  capabilities: "Capabilities",
  persona: "Memory",
  memory: "Memory",
  roles: "Worker roles",
  environment: "Environment",
  worktree: "Worktree setup",
  history: "History",
};

function memorySummary(
  persona: Pick<PersonaView, "text" | "findings">,
  memoryFiles: number | null,
): string {
  const hasText = persona.text.trim() !== "";
  const fileCount = memoryFiles ?? 0;
  const issueCount = persona.findings?.filter(isSupportedMemoryFinding).length ?? 0;
  if (!hasText && fileCount === 0 && issueCount === 0) return "Empty";
  const parts: string[] = [];
  if (hasText) parts.push(formatMemoryBytes(utf8Bytes(persona.text), "en"));
  if (issueCount > 0) parts.push(issueCount === 1 ? "1 issue" : `${issueCount} issues`);
  else if (fileCount > 0) parts.push(fileCount === 1 ? "1 file" : `${fileCount} files`);
  return parts.join(", ");
}

export function folderBaseName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

function foldersSummary(folders: readonly Pick<ProjectFolder, "path" | "isMain">[]): string {
  if (folders.length === 0) return "None";
  if (folders.length === 1) return folderBaseName(folders[0]!.path);
  return String(folders.length);
}

/**
 * Postcondition: returns two groups. The first holds Model (model and effort, such as `Opus 5.5 Max`) and
 * Folders (the main folder's name, or the count when there are several). The second holds Triggers (count of those not ended),
 * Capabilities (`enabled/total`, omitted for an archived PM), Memory (bytes and file or issue count, or `Empty`),
 * Worktree setup (`Configured` or `None`, only with a project), and History (change count). A value still loading is null.
 */
export function infoRowsOf(input: InfoRowsInput): readonly (readonly InfoRow[])[] {
  const first: InfoRow[] = [
    { page: "model", label: "Model", value: input.modelText },
    { page: "folders", label: "Folders", value: foldersSummary(input.folders) },
  ];
  const second: InfoRow[] = [{ page: "triggers", label: "Triggers", value: String(input.triggers.filter((t) => t.status === "active").length) }];
  if (input.pm.archivedAt == null) {
    second.push({
      page: "capabilities",
      label: "Capabilities",
      value: input.capabilities === null ? null : `${input.capabilities.enabled}/${input.capabilities.total}`,
    });
  }
  second.push({
    page: "memory",
    label: "Memory",
    value: memorySummary(input.persona, input.memoryFiles),
  });
  if (input.hasProject) {
    const roleCount = input.persona.workerRoleCount;
    second.push({
      page: "roles",
      label: "Worker roles",
      value: roleCount == null ? null : roleCount === 0 ? "None" : String(roleCount),
    });
  }
  const envCount = input.persona.envKeyCount;
  second.push({
    page: "environment",
    label: "Environment",
    value: envCount == null ? null : envCount === 0 ? "None" : envCount === 1 ? "1 var" : `${envCount} vars`,
  });
  if (input.hasProject) {
    second.push({
      page: "worktree",
      label: "Worktree setup",
      value: input.setupCommand && input.setupCommand.trim() !== "" ? "Configured" : "None",
    });
  }
  second.push({ page: "history", label: "History", value: String(input.persona.changes.length) });
  return [first, second];
}

/** Postcondition: the header title of an Info page, such as `Memory`. */
export function infoPageTitle(page: InfoPage): string {
  return INFO_PAGE_TITLES[page];
}
