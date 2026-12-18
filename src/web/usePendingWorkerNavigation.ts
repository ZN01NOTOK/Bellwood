import { useCallback, useEffect, useRef, useState } from "react";
import type { ConversationId, WorkerId } from "../shared/index.ts";
import type { WorkerEntry } from "./selectors.ts";

export type NeedWorkersFn = (ids: WorkerId[]) => void | Promise<void>;

interface PendingRequest {
  readonly workerId: WorkerId;
  readonly token: number;
  readonly originHash: string;
  readonly settled: boolean;
}

function currentHash(): string {
  return typeof window === "undefined" ? "" : window.location.hash;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<unknown>).then === "function"
  );
}

export function usePendingWorkerNavigation({
  workerByKey,
  onOpenWorker,
  onNeedWorkers,
  scopeKey,
}: {
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  onOpenWorker: (id: ConversationId) => void;
  onNeedWorkers?: NeedWorkersFn | undefined;
  scopeKey?: string | undefined;
}): {
  requestWorker: (workerId: WorkerId) => boolean;
  cancelPending: () => void;
} {
  const [pending, setPending] = useState<PendingRequest | null>(null);
  const pendingRef = useRef<PendingRequest | null>(null);
  const tokenRef = useRef(0);
  const scopeRef = useRef(scopeKey);

  const cancelPending = useCallback(() => {
    tokenRef.current += 1;
    pendingRef.current = null;
    setPending((prev) => (prev === null ? prev : null));
  }, []);

  // React <Activity mode="hidden"> runs effect cleanups immediately on hide, cancelling in-flight navigation before reopen.
  useEffect(() => {
    const onRouteChange = () => cancelPending();
    window.addEventListener("hashchange", onRouteChange);
    window.addEventListener("popstate", onRouteChange);
    return () => {
      window.removeEventListener("hashchange", onRouteChange);
      window.removeEventListener("popstate", onRouteChange);
      cancelPending();
    };
  }, [cancelPending]);

  const waiting = pending !== null;
  // Any later press or key is a newer choice; a late lookup must never take the screen from it.
  useEffect(() => {
    if (!waiting) return;
    document.addEventListener("pointerdown", cancelPending, true);
    document.addEventListener("keydown", cancelPending, true);
    return () => {
      document.removeEventListener("pointerdown", cancelPending, true);
      document.removeEventListener("keydown", cancelPending, true);
    };
  }, [waiting, cancelPending]);

  useEffect(() => {
    if (scopeRef.current === scopeKey) return;
    scopeRef.current = scopeKey;
    cancelPending();
  }, [scopeKey, cancelPending]);

  useEffect(() => {
    if (pending === null) return;
    const active = pendingRef.current;
    if (active === null || active.token !== pending.token) {
      setPending(null);
      return;
    }
    if (currentHash() !== active.originHash) {
      cancelPending();
      return;
    }
    const loaded = workerByKey.get(active.workerId);
    if (loaded !== undefined) {
      cancelPending();
      onOpenWorker(loaded.conversationId);
      return;
    }
    if (pending.settled) {
      cancelPending();
    }
  }, [pending, workerByKey, onOpenWorker, cancelPending]);

  const requestWorker = useCallback(
    (workerId: WorkerId): boolean => {
      const loaded = workerByKey.get(workerId);
      if (loaded !== undefined) {
        cancelPending();
        onOpenWorker(loaded.conversationId);
        return true;
      }
      if (onNeedWorkers === undefined) {
        cancelPending();
        return false;
      }
      const token = ++tokenRef.current;
      const next: PendingRequest = {
        workerId,
        token,
        originHash: currentHash(),
        settled: false,
      };
      pendingRef.current = next;
      setPending(next);
      const result = onNeedWorkers([workerId]);
      if (isPromiseLike(result)) {
        void Promise.resolve(result).then(
          () => {
            if (pendingRef.current?.token !== token) return;
            const settled: PendingRequest = { ...next, settled: true };
            pendingRef.current = settled;
            setPending((prev) => (prev?.token === token ? settled : prev));
          },
          () => {
            if (pendingRef.current?.token === token) cancelPending();
          },
        );
      }
      return true;
    },
    [workerByKey, onOpenWorker, onNeedWorkers, cancelPending],
  );

  return { requestWorker, cancelPending };
}
