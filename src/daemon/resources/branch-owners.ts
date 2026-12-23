import type { ProjectId } from "../../shared/domain.ts";
import { gitCommonDir, type GitOptions } from "../git/git.ts";
import { normalizedRepo, type RepoLock } from "../git/repo-lock.ts";
import type { BranchCleanupLedger, ManagedBranchProject, ManagedBranchWorkerRef } from "./branch-cleanup.ts";

export function protectsBranch(ref: ManagedBranchWorkerRef): boolean {
  return ref.status === "open" || ref.inActiveGraph || !!ref.exitBlocked;
}

type Target = { folder: string; branch: string };

export async function branchGroups(ledger: BranchCleanupLedger, lock: RepoLock, git: GitOptions, target?: Target) {
  git.signal?.throwIfAborted();
  const projects = ledger.listBranchProjects(target);
  const groups = new Map<string | ProjectId, ManagedBranchProject[]>();
  const identities = new Map<ProjectId, { folder: string; common: string }>();
  for (const project of projects) {
    const { projectId, repoFolder } = project;
    if (projects.length > 1) {
      try {
        const common = await lock.run(repoFolder, () => gitCommonDir(repoFolder, git), git.signal);
        identities.set(projectId, { folder: repoFolder, common: normalizedRepo(common) });
      } catch {
        git.signal?.throwIfAborted();
      }
    }
    const key = identities.get(projectId)?.common ?? projectId;
    const group = groups.get(key);
    if (group) group.push(project);
    else groups.set(key, [project]);
  }

  git.signal?.throwIfAborted();
  return [...groups].map(([key, members]) => {
    const mayShare = ({ projectId, repoFolder }: { projectId: ProjectId; repoFolder: string | null }) => {
      const identity = identities.get(projectId);
      return typeof key !== "string" || !identity || identity.folder !== repoFolder || identity.common === key;
    };
    return {
      members,
      refs: () => projects.filter(mayShare).flatMap(p => {
        const rows = ledger.listManagedBranchWorkers(p.projectId);
        return p.inactive || !members.includes(p) ? rows.filter(ref => protectsBranch(ref) || ref.graphHistory) : rows;
      }),
      canDelete(branch: string, automatic = false) {
        // Ownership can change during Git checks. Reuse only confirmed identities at unchanged paths.
        return !ledger.listManagedBranchWorkers({ branch }).some(ref => (protectsBranch(ref) || (automatic && ref.graphHistory)) && mayShare(ref));
      },
    };
  });
}

export type BranchGroup = Awaited<ReturnType<typeof branchGroups>>[number];

export async function branchGroupFor(ledger: BranchCleanupLedger, lock: RepoLock, git: GitOptions, target: Target, allowInactive = false) {
  const path = normalizedRepo(target.folder);
  const groups = await branchGroups(ledger, lock, git, target);
  return groups.find(group => group.members.some(p => (allowInactive || !p.inactive) && normalizedRepo(p.repoFolder) === path));
}
