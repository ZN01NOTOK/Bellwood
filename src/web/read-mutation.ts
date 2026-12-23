import { useMutation, type QueryClient, type QueryKey, type UseMutationOptions } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useEffectEvent } from "react";
import type { ProjectId } from "../shared/index.ts";
import { accessRevoked } from "./client.ts";
import { endsAccess, refuseRead } from "./read-cache.ts";
import { followRead, type ReadEnd, type ReadRef } from "./read-writes.ts";

/** Names the project for content whose own key does not, such as a Worker role's files. */
export const ReadProject = createContext<ProjectId | undefined>(undefined);

/**
 * Sends a request whose answer belongs in the cache under `ref`.
 * Postcondition: `store` runs only while that content is still ours. If it stopped being readable meanwhile the promise
 * rejects with `access_revoked`; if only a part did, the answer is returned and the content is read again instead.
 */
export async function sendForRead<T>(
  qc: QueryClient,
  ref: ReadRef,
  send: () => Promise<T>,
  store?: (answer: T) => void,
  { rereads = false }: { /** The request reads this content, so a refusal applies to what is cached. */ rereads?: boolean } = {},
): Promise<T> {
  const ends = new Set<ReadEnd>();
  const unfollow = followRead(qc, ref, (end) => ends.add(end));
  try {
    const answer = await send();
    if (ends.has("owned")) throw accessRevoked();
    if (ends.has("mixed")) void qc.invalidateQueries({ queryKey: ref.queryKey });
    else store?.(answer);
    return answer;
  } catch (err) {
    if (rereads && !ends.has("owned") && endsAccess(err)) {
      // Sent before a part ended, it says nothing about the rest, which was read again since. Asking once more settles it.
      if (ends.has("mixed")) void qc.invalidateQueries({ queryKey: ref.queryKey });
      else refuseRead(qc, ref.queryKey, err as Error);
    }
    throw err;
  } finally {
    unfollow();
  }
}

interface ReadMutationOptions<TData, TVariables> extends Omit<UseMutationOptions<TData, Error, TVariables>, "mutationFn" | "meta"> {
  /** The content the variables and the answer belong to. */
  readonly reads: (variables: TVariables) => QueryKey;
  readonly send: (variables: TVariables) => Promise<TData>;
  /** Runs when the write is sent and returns what puts its answer in the cache. Screen state belongs in `onSuccess`. */
  readonly store?: (variables: TVariables) => (answer: TData) => void;
  readonly rereads?: boolean;
}

/** useMutation for writes that carry or change shared content: they lose their variables, and the right to store an answer, together with it. */
export function useReadMutation<TData, TVariables = void>({ reads, send, store, rereads, ...options }: ReadMutationOptions<TData, TVariables>, qc: QueryClient) {
  const projectId = useContext(ReadProject);
  const refOf = (variables: TVariables): ReadRef => ({ queryKey: reads(variables), projectId });
  return useMutation<TData, Error, TVariables>(
    {
      ...options,
      meta: { reads: refOf },
      mutationFn: (variables) => sendForRead(qc, refOf(variables), () => send(variables), store?.(variables), { ...(rereads !== undefined && { rereads }) }),
    },
    qc,
  );
}

/** Lets a form drop what it derived from `queryKey` when that stops being readable. Losing the connection is not such a moment. */
export function useReadEnded(
  qc: QueryClient,
  queryKey: QueryKey,
  onEnded: () => void,
  { partly = false }: { /** Also when only a part of it did, for a form that shows one entry of a list across projects. */ partly?: boolean } = {},
): void {
  const projectId = useContext(ReadProject);
  const ended = useEffectEvent(onEnded);
  useEffect(() => followRead(qc, { queryKey, projectId }, (end) => (partly || end === "owned") && ended()), [qc, queryKey, projectId, partly]);
}
