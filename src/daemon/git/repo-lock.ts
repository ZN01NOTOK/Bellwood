// Invariant: serializes background git operations targeting the same normalized repository path without blocking distinct repositories, and retains zero map entries for idle repositories.

import { normalizePathForComparison } from "../platform/index.ts";
import { realpathLoose } from "./git.ts";

export function normalizedRepo(folder: string): string {
  return normalizePathForComparison(realpathLoose(folder));
}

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
  const queues = new Map<string, Set<() => void>>();
  return {
    async run(folder, fn, signal) {
      signal?.throwIfAborted();
      const key = normalizedRepo(folder);
      let queue = queues.get(key);
      if (queue) {
        const waiting = queue;
        await new Promise<void>((resolve, reject) => {
          const resume = () => {
            signal?.removeEventListener("abort", cancel);
            resolve();
          };
          const cancel = () => {
            waiting.delete(resume);
            reject(new DOMException("Repository operation aborted", "AbortError"));
          };
          waiting.add(resume);
          signal?.addEventListener("abort", cancel, { once: true });
        });
      } else {
        queue = new Set();
        queues.set(key, queue);
      }
      try {
        signal?.throwIfAborted();
        return await fn();
      } finally {
        const next = queue.values().next().value;
        if (next) {
          queue.delete(next);
          next();
        } else {
          queues.delete(key);
        }
      }
    },
  };
}
