import { hashKey, type Mutation, type MutationObserver, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { ProjectId } from "../shared/index.ts";
import { readFamilyOf } from "./read-families.ts";
import { coverageOf, type Coverage, type ReadScope, type ReadTarget } from "./read-scope.ts";

/** The cached content a write, a draft or an open form belongs to. */
export interface ReadRef {
  readonly queryKey: QueryKey;
  /** The project it belongs to, for keys that do not name one. */
  readonly projectId?: ProjectId | undefined;
}

/** "mixed": a part of the content stopped being readable, so the rest has to be read again. */
export type ReadEnd = Exclude<Coverage, "none">;

interface Follower {
  readonly ref: ReadRef;
  readonly ended: (end: ReadEnd) => void;
}

interface TrackedMutation {
  ref: ReadRef | null;
  readonly observers: Set<MutationObserver<unknown, unknown, unknown, unknown>>;
  /** Its answer holds content that is gone, so it is forgotten as soon as it has reported how it ended. */
  stale: boolean;
  /** Left the cache, where a form can outlast it. */
  removed: boolean;
}

type AnyMutation = Mutation<unknown, unknown, unknown, unknown>;

const followers = new WeakMap<QueryClient, Set<Follower>>();
const tracked = new WeakMap<QueryClient, Map<AnyMutation, TrackedMutation>>();

/** Calls `ended` whenever what `ref` names stops being readable, also when nothing is cached for it, until the returned function runs. */
export function followRead(qc: QueryClient, ref: ReadRef, ended: (end: ReadEnd) => void): () => void {
  let all = followers.get(qc);
  if (all === undefined) followers.set(qc, (all = new Set()));
  const follower = { ref, ended };
  all.add(follower);
  return () => all.delete(follower);
}

function targetOf({ queryKey, projectId }: ReadRef, variables?: unknown): ReadTarget | null {
  const target = readFamilyOf(queryKey)?.target(queryKey, variables) ?? null;
  if (target === null || projectId === undefined) return target;
  const { mixed: _named, ...rest } = target;
  return { ...rest, projectId };
}

const isKeptUnsent = ({ state }: AnyMutation, ref: ReadRef | null) =>
  state.status === "error" && ref !== null && readFamilyOf(ref.queryKey)?.keepsUnsent === true;

function forget(qc: QueryClient, mutation: AnyMutation, observers: Iterable<{ reset: () => void }>): void {
  // The form's own observer keeps the variables too, and only it can let go of them.
  for (const observer of [...observers]) observer.reset();
  qc.getMutationCache().remove(mutation);
}

function endWrites(qc: QueryClient, coverage: (ref: ReadRef, variables?: unknown) => Coverage, all = false): void {
  for (const { ref, ended } of [...(followers.get(qc) ?? [])]) {
    const end = coverage(ref);
    if (end !== "none") ended(end);
  }
  for (const [mutation, entry] of [...(tracked.get(qc) ?? [])]) {
    const end = all ? "owned" : entry.ref === null ? "none" : coverage(entry.ref, mutation.state.variables);
    if (end === "none") continue;
    if (end === "mixed" && mutation.state.status === "pending") entry.stale = true;
    else if (end === "owned" || !isKeptUnsent(mutation, entry.ref)) forget(qc, mutation, entry.observers);
  }
}

export function endWritesIn(qc: QueryClient, scope: ReadScope): void {
  endWrites(
    qc,
    (ref, variables) => {
      const target = targetOf(ref, variables);
      return target === null ? "none" : coverageOf(scope, target);
    },
    scope.kind === "session",
  );
}

export function endWritesTo(qc: QueryClient, queryKey: QueryKey): void {
  const hash = hashKey(queryKey);
  endWrites(qc, (ref) => (hashKey(ref.queryKey) === hash ? "owned" : "none"));
}

const refOf = ({ options, state }: AnyMutation): ReadRef | null => {
  const named = options.meta?.reads as ((variables: unknown) => ReadRef) | undefined;
  if (named !== undefined) return named(state.variables);
  return options.mutationKey === undefined ? null : { queryKey: options.mutationKey };
};

/** Remembers what every mutation writes to and which forms observe it, neither of which the library can be asked for later. */
export function trackMutations(qc: QueryClient): () => void {
  const cache = qc.getMutationCache();
  const entries = new Map<AnyMutation, TrackedMutation>();
  tracked.set(qc, entries);
  const add = (mutation: AnyMutation, ref: ReadRef | null) => entries.set(mutation, { ref, observers: new Set(), stale: false, removed: false });
  for (const mutation of cache.getAll() as AnyMutation[]) add(mutation, refOf(mutation));
  const off = cache.subscribe((event) => {
    const mutation = event.mutation as AnyMutation | undefined;
    if (mutation === undefined) return;
    if (event.type === "added") add(mutation, null);
    const entry = entries.get(mutation);
    if (entry === undefined) return;
    if (event.type === "observerAdded") entry.observers.add(event.observer);
    else if (event.type === "observerRemoved") entry.observers.delete(event.observer);
    else if (event.type === "removed") entry.removed = true;
    else if (event.type === "updated") {
      // Read when it is sent: a form that moves on to another target swaps the options of a write still out.
      if (event.action.type === "pending") entry.ref ??= refOf(mutation);
      else if (entry.stale && (event.action.type === "success" || (event.action.type === "error" && !isKeptUnsent(mutation, entry.ref)))) forget(qc, mutation, entry.observers);
    }
    if (entry.removed && entry.observers.size === 0) entries.delete(mutation);
  });
  return () => {
    off();
    if (tracked.get(qc) === entries) tracked.delete(qc);
  };
}
