import type { QueryKey } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import type { Ref } from "react";
import { useEffect, useRef, useState } from "react";
import { useReadEnded } from "../../data-view.ts";
import { guardedQueryFn, useHubQueryClient } from "../../query-client.ts";
import { retainedRead } from "../../read-cache.ts";
import { useRegisterUnsaved } from "../../unsaved-guard.tsx";
import { failure } from "./home-model.ts";

export interface PageProps {
  bodyRef: Ref<HTMLDivElement>;
  readOnly: boolean;
  rev: number;
  onBack: () => void;
  onClose: () => void;
}

export function useProfileRead<T>(queryKey: QueryKey, generation: string, fetcher: (signal?: AbortSignal) => Promise<T>, rev: number) {
  const qc = useHubQueryClient();
  const query = useQuery({ queryKey, queryFn: guardedQueryFn(qc, generation, queryKey, fetcher), ...retainedRead() }, qc);
  const previous = useRef(rev);
  const { refetch } = query;
  useEffect(() => {
    if (previous.current !== rev) void refetch();
    previous.current = rev;
  }, [rev, refetch]);
  return query;
}

export function useDraft(saved: string, key: QueryKey) {
  const [draft, set] = useState<{ base: string; text: string } | null>(null);
  const clear = () => set(null);
  useReadEnded(useHubQueryClient(), key, clear);
  if (draft?.text === saved) clear();
  const dirty = draft !== null && draft.text !== saved;
  useRegisterUnsaved(dirty);
  return {
    dirty, clear, text: draft?.text ?? saved, conflict: dirty && draft.base !== saved,
    edit: (text: string) => set(text === saved ? null : { base: draft?.base ?? saved, text }),
  };
}

export function useAction() {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reset = () => setError(null);
  const run = async (message: string, action: () => Promise<void>, redact = false) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    reset();
    try {
      await action();
    } catch (cause) {
      setError(redact ? message : failure(message, cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return { busy, error, reset, run };
}
