// Invariant: serializes background git operations targeting the same normalized repository path without blocking distinct repositories, and retains zero map entries for idle repositories.

export interface RepoLock {
  /**
   * Precondition: repoFolder is a repository path and fn runs background git work against that repository.
   * Postcondition: runs fn in FIFO order with respect to other operations on the same normalized repository path while allowing distinct repositories to proceed concurrently; rejects immediately with an AbortError if signal is already aborted or aborts while queued, without running fn or blocking later waiters; always releases the slot when fn settles.
   */
  run<T>(repoFolder: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/**
 * Precondition: none.
 * Postcondition: returns an in-memory per-repository FIFO async lock keyed by normalized repository realpath.
 */
export function createRepoLock(): RepoLock {
  throw new Error("Not implemented");
}
