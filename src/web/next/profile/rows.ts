import type { PersonaView, Project, ProjectFolder, TriggerRecord } from "../../../shared/index.ts";
import { folderBaseName, infoPageTitle } from "../../info-rows.ts";
import type { InfoPage } from "../../info-rows.ts";
import { isSupportedMemoryFinding } from "../../memory-model.ts";

export interface HomeRow {
  readonly page: InfoPage;
  readonly label: string;
  /** Null while it is not known. */
  readonly value: string | null;
}

export interface HomeRowsInput {
  /** Null while it is not known. */
  readonly persona: Pick<PersonaView, "text" | "changes" | "findings" | "memoryFileCount" | "envKeyCount" | "workerRoleCount"> | null;
  readonly folders: readonly Pick<ProjectFolder, "path">[];
  readonly triggers: readonly Pick<TriggerRecord, "status">[];
  /** How many capabilities this project sets for itself, or null while it is not known. */
  readonly changedCapabilities: number | null;
  readonly archived: boolean;
  readonly project: Pick<Project, "setupCommand"> | null;
}

const countOf = (count: number | null | undefined): string | null => (count == null ? null : count === 0 ? "None" : String(count));

function memoryValue({ text, findings, memoryFileCount }: NonNullable<HomeRowsInput["persona"]>): string | null {
  const issues = findings?.filter(isSupportedMemoryFinding).length ?? 0;
  if (issues > 0) return issues === 1 ? "1 issue" : `${issues} issues`;
  if (memoryFileCount == null) return null;
  // MEMORY.md is the text itself, so the count leaves it out.
  const files = memoryFileCount + (text.trim() === "" ? 0 : 1);
  return files === 0 ? "Empty" : files === 1 ? "1 file" : `${files} files`;
}

/** The rows under Model and Fallback, in the order of the approved original. */
export function homeRows({ persona, folders, triggers, changedCapabilities, archived, project }: HomeRowsInput): readonly HomeRow[] {
  const row = (page: InfoPage, value: string | null, label = infoPageTitle(page)): HomeRow => ({ page, label, value });
  const only = folders.length === 1 ? folders[0] : undefined;
  return [
    only ? row("folders", folderBaseName(only.path), "Folder") : row("folders", countOf(folders.length)),
    row("triggers", countOf(triggers.filter(({ status }) => status === "active").length)),
    ...(archived ? [] : [row("capabilities", changedCapabilities === null ? null : changedCapabilities === 0 ? "Default" : `${changedCapabilities} changed`)]),
    row("memory", persona && memoryValue(persona)),
    ...(project ? [row("roles", countOf(persona?.workerRoleCount))] : []),
    row("environment", countOf(persona?.envKeyCount)),
    ...(project ? [row("worktree", project.setupCommand?.trim() ? "Configured" : "None")] : []),
    row("history", countOf(persona?.changes.length)),
  ];
}
