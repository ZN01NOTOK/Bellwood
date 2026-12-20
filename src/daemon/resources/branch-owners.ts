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
  const groups = new Map<string, ManagedBranchProject[]>();
  const uncertain = new Set<ManagedBranchProject>();
  for (const project of projects) {
    const path = project.repoFolder;
    let key = normalizedRepo(path);
    if (projects.length > 1) {
      try {
        const common = await lock.run(path, () => gitCommonDir(path, git), git.signal);
        key = normalizedRepo(common);
      } catch {
        git.signal?.throwIfAborted();
        uncertain.add(project);
      }
    }
    const group = groups.get(key);
    if (group) group.push(project);
    else groups.set(key, [project]);
  }

  git.signal?.throwIfAborted();
  const known = new Map(projects.map(p => [p.projectId, p.repoFolder]));
  const unknownOwners = [...uncertain].filter(p => ledger.listManagedBranchWorkers(p.projectId, target?.branch).length > 0);
  return [...groups.values()].map((members) => {
    // An unreadable entry point cannot rule out a shared ref. Only conflicting names need protection.
    const owners = members.some(p => uncertain.has(p)) ? projects : [...members, ...unknownOwners];
    const refs = () => owners.flatMap(p => {
      const rows = ledger.listManagedBranchWorkers(p.projectId);
      return p.inactive || !members.includes(p) ? rows.filter(protectsBranch) : rows;
    });
    return {
      members,
      refs,
      canDelete(branch: string) {
        // New project paths lack a verified repository identity until the next scan.
        const added = ledger.listBranchProjects(target ?? "active").filter(p => known.get(p.projectId) !== p.repoFolder);
        return ![...owners, ...added].some(p => ledger.listManagedBranchWorkers(p.projectId, branch)
          .some(ref => ref.branch === branch && protectsBranch(ref)));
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
