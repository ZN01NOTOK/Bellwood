export {
  addWorktree,
  backgroundGitOptions,
  GIT_READONLY_ARGS,
  GIT_READONLY_ENV,
  GitError,
  hasUncommittedChanges,
  inspectWorktreeLink,
  isAncestorCommit,
  isBranchMergedToMain,
  isCommitMergedToMain,
  isPlainNonGitDirectory,
  isRepoWithCommit,
  moveWorktree,
  parseDiffNumstatZ,
  pinDetachedHead,
  probeDiffNumstat,
  probeOrphanContent,
  probeUncommittedCount,
  probeWorkspace,
  probeWorktreeForRemoval,
  pruneWorktrees,
  realpathLoose,
  resolveCommit,
  runGitBackground,
} from "./git.ts";
export { createRepoLock, type RepoLock } from "./repo-lock.ts";
export { createMergeVerdictCache, type MergeVerdictCache } from "./merge-verdict-cache.ts";
export {
  deleteLocalBranch,
  isBranchSquashMergedToMain,
  listLocalBranches,
} from "./branches.ts";
export { probePr, probePrByUrl } from "./pr.ts";
export { probeHandoffGitNav } from "./handoff-nav.ts";
export { remoteBranchHead, resolveBranchTip, syncWorktreeBranch } from "./branch-tip.ts";
export type { BranchTip, ResolveBranchTip, WorktreeSyncResult } from "./branch-tip.ts";
export type {
  AddWorktreeOptions,
  AddWorktreeResult,
  DiffFileStat,
  GitOptions,
} from "./git.ts";
