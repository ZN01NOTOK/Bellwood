import { useInfiniteQuery, type InfiniteData } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { CompletedCursor, CompletedWorkPage } from "../shared/index.ts";
import type { WorkPage, WorkQuery } from "../shared/task-groups.ts";
import { ApiError } from "./client.ts";
import { useClient } from "./device-scope.tsx";
import { LOCAL_DEVICE } from "./devices.ts";
import { newClientId } from "./format.ts";
import { COMPLETED_WORK_MAX_PAGES } from "./limits.ts";
import { completedWorkKey, useHubQueryClient } from "./query-client.ts";
import { endsAccess, refuseRead, retainedRead } from "./read-cache.ts";
import { useReadView, type ReadView } from "./read-view.ts";
import { isAnswerTo, misses, readWhole, storeWork, workFilterOf, workReader, type PageStart, type ReadWorkPage, type WorkWindow } from "./work-read.ts";
import { refuseWork } from "./work-refresh.ts";
import type { WorkAccess } from "./work-visit.ts";

type Direction = "next" | "previous";
type Reader = ReturnType<typeof workReader>;

export interface WorkResult {
  readonly pages: readonly WorkPage[];
  readonly first: WorkPage | undefined;
  /** The same content with its age, computer status and last error. */
  readonly view: ReadView<readonly WorkPage[]>;
  /** What the last failure was about: nothing to show yet, rows that could not be confirmed, or one more page. */
  readonly failure: "first" | "check" | Direction | null;
  readonly failed: boolean;
  readonly status: number | null;
  /** The first answer or one more page is on its way. A check behind kept rows is not loading. */
  readonly loading: boolean;
  readonly checking: boolean;
  /** The rows are the ones the reader's place belongs to, or no better ones are coming. */
  readonly placed: boolean;
  readonly version: string | undefined;
  readonly more: boolean;
  readonly newer: boolean;
  readonly canPage: boolean;
  readonly next: () => void;
  readonly previous: () => void;
  readonly retry: () => void;
  readonly restart: () => void;
  /** The revisions this half of a group can be shown at. samePair chooses the one to show. */
  readonly revisions: readonly number[];
  readonly at: (revision: number) => WorkResult | null;
}

const NO_PAGES: readonly WorkPage[] = [];
const NOOP = () => {};
type FeedPage = WorkPage | CompletedWorkPage;
const isEmpty = (data: InfiniteData<FeedPage>) => data.pages[0]?.items.length === 0;

function useWorkQuery(access: WorkAccess | null, filter: WorkQuery | null, whole: boolean) {
  const qc = useHubQueryClient();
  const client = useClient();
  const device = client.device ?? LOCAL_DEVICE;
  const feed = access?.completedOnly && (filter?.window === "completed" || filter?.window === "recent");
  const hash = access?.completedOnly && !feed ? null : filter && JSON.stringify(workFilterOf(filter));
  const wanted = useMemo<WorkQuery | null>(() => (hash === null ? null : JSON.parse(hash)), [hash]);
  // A report's text is read again on every visit, so only its own page can find what it read.
  const opened = useMemo(newClientId, [client, access?.pageId]);
  const reader = useMemo<Reader | null>(() => {
    if (!access || !wanted || access.completedOnly) return null;
    const read: ReadWorkPage = async (at, signal) => {
      const page = await client.fetchWorkPage(access.pmId, { ...wanted, ...at }, signal);
      if (!isAnswerTo(page, wanted, access)) throw new Error("Unexpected work page");
      if (wanted.window === "idle" && page.revision < (access.idleRevision ?? 0)) throw new Error("Stale group window");
      return page;
    };
    return workReader(wanted, access, whole ? readWhole(read) : read);
  }, [access, wanted, client, whole]);
  const queryKey = feed ? completedWorkKey(device, access.pmId) : ["work", device, access?.pmId ?? null, wanted, ...(wanted?.messageId ? [opened] : [])];
  const { meta, ...retention } = retainedRead({ isEmpty });
  const query = useInfiniteQuery({
    queryKey,
    queryFn: ({ signal, pageParam }): Promise<FeedPage> => feed
      ? client.fetchCompletedWork(access.pmId, pageParam as CompletedCursor | null, signal)
      : reader!.pageAt(pageParam, signal),
    initialPageParam: null as PageStart,
    getNextPageParam: (last, pages) => feed && pages.length >= COMPLETED_WORK_MAX_PAGES ? undefined : last.next,
    getPreviousPageParam: (first) => "previous" in first ? first.previous : undefined,
    structuralSharing: feed ? true : (before, next) => storeWork(qc, queryKey, before as WorkWindow | undefined, next as WorkWindow),
    ...retention,
    meta: wanted?.window === "idle" ? { ...meta, visit: access?.visit } : meta,
    ...(wanted?.messageId && { gcTime: 0 }),
    ...(reader && { persister: reader.persister as never }),
    enabled: !!access?.online && !!wanted,
    refetchOnWindowFocus: true,
    maxPages: COMPLETED_WORK_MAX_PAGES,
  }, qc);
  return { qc, device, wanted, query };
}

/** A refusal ends every list of the project, and a computer without these lists goes back to the older ones. */
function useRefusal(access: WorkAccess | null, { qc, device, wanted, query: { error } }: ReturnType<typeof useWorkQuery>) {
  useLayoutEffect(() => {
    if (!access?.online || !wanted || !(error instanceof ApiError)) return;
    if (endsAccess(error) && error.status !== 0) {
      refuseWork(qc, device, access.pmId, error);
      if (!access.completedOnly) refuseRead(qc, completedWorkKey(device, access.pmId), error);
      access.revoke(error.status);
    } else if (error.status === 501 && !access.completedOnly) access.revoke(501);
  }, [access, qc, device, wanted, error]);
}

/** Pages one at a time: a page asked for during a check follows it, since the check may bring new page addresses. */
function usePaging({ query }: ReturnType<typeof useWorkQuery>, enabled: boolean) {
  const [asked, setAsked] = useState<{ direction: Direction; from?: InfiniteData<FeedPage> } | null>(null);
  const { isFetching, isError, hasNextPage, hasPreviousPage, fetchNextPage, fetchPreviousPage } = query;
  const data = query.data;
  const forward = asked?.direction === "next";
  const possible = enabled && (forward ? hasNextPage : hasPreviousPage);
  // Neither changed nor failed since it was sent means that a check took its place, so it is sent again.
  const settled = !isFetching && asked?.from !== undefined && (asked.from !== data || isError);
  useEffect(() => {
    if (!asked || isFetching) return;
    const { direction, from } = asked;
    if (!possible || settled) return setAsked((now) => (now === asked ? null : now));
    if (!from) setAsked({ direction, from: data! });
    void (forward ? fetchNextPage : fetchPreviousPage)({ cancelRefetch: false });
  }, [asked, isFetching, settled, possible, data, forward, fetchNextPage, fetchPreviousPage]);
  const ask = useCallback((direction: Direction) => setAsked((prev) => (prev === null || settled ? { direction } : prev)), [settled]);
  return [asked !== null && !settled, ask] as const;
}

/** `whole` reads every page in one go, for a list that is sorted here and so may not miss a row. It never pages by itself. */
export function useWorkPage(access: WorkAccess | null, filter: WorkQuery | null, { whole = false }: { whole?: boolean } = {}): WorkResult {
  const work = useWorkQuery(access, filter, whole);
  const { query, wanted, device } = work;
  const enabled = !!access?.online && !!wanted;
  const { isFetching, refetch, isFetchNextPageError, isFetchPreviousPageError } = query;
  useRefusal(access, work);
  const [asked, ask] = usePaging(work, enabled);
  const status = query.error instanceof ApiError ? query.error.status : null;
  const kept = wanted && !access?.denied && status !== 404 && status !== 501 ? query.data : undefined;
  const pmId = access?.pmId;
  const raw = kept?.pages;
  // Keep the cursor feed in its original cache shape so mobile can read the same pages.
  const pagesRead = useMemo(() => raw?.map((part): WorkPage => "kind" in part ? part :
    { ...part, kind: "completed", pmId: pmId!, revision: 0 }), [raw, pmId]);
  const { paired, version, checkedAt } = (kept as WorkWindow | undefined) ?? {};
  const recheck = useCallback(() => refetch({ cancelRefetch: false }), [refetch]);
  const view = useReadView<readonly WorkPage[]>({ device, pmId: access?.pmId ?? null }, {
    data: pagesRead, dataUpdatedAt: checkedAt ?? query.dataUpdatedAt, error: query.error, isFetching, refetch: recheck,
  });
  const pages = view.data ?? NO_PAGES;
  const first = pages[0];
  useLayoutEffect(() => {
    if (access && "groupId" in access.visit.target && first && "group" in first && first.group.id === access.visit.target.groupId) {
      access.nameGroup?.(first.group.name);
    }
  }, [access, first]);
  const { visit } = access ?? {};
  useLayoutEffect(() => {
    if (wanted?.messageId && query.data && enabled) visit?.rememberOriginal(query.data.pageParams);
  }, [wanted, visit, query.data, enabled]);

  const failure = !query.isError || isFetching ? null : pages.length === 0 ? "first"
    : isFetchNextPageError ? "next" : isFetchPreviousPageError ? "previous" : "check";
  const loading = enabled && (asked || (isFetching && (pages.length === 0 || query.isFetchingNextPage || query.isFetchingPreviousPage)));
  const more = pages.length > 0 && query.hasNextPage;
  const newer = pages.length > 0 && query.hasPreviousPage;
  const canPage = enabled && !loading;
  // An idle lookup cannot distinguish closure from reassignment until the live membership catches up.
  const settled = !isFetching && (wanted?.window !== "idle" ||
    (enabled && query.isSuccess && access?.idleRevision !== undefined && pages[0]?.revision === access.idleRevision &&
      visit?.anchor?.groupOpenAt !== access.idleRevision));
  const placed = settled || !wanted || !access || !misses(wanted, access, pages);
  const next = useCallback(() => { if (canPage && more) ask("next"); }, [canPage, more, ask]);
  const previous = useCallback(() => { if (canPage && newer) ask("previous"); }, [canPage, newer, ask]);
  const restart = useCallback(() => { if (enabled) void recheck(); }, [enabled, recheck]);
  const retry = failure === "next" ? next : failure === "previous" ? previous : restart;
  return useMemo(() => {
    const result: WorkResult = {
      pages, first: pages[0], view, failure, failed: enabled && failure !== null, status, loading, checking: enabled && isFetching,
      placed, version, more, newer, canPage, next, previous, retry, restart,
      revisions: [pages, paired].flatMap((kept) => kept?.[0]?.revision ?? []),
      at: (revision) => pages[0]?.revision === revision ? result
        : paired?.[0]?.revision !== revision ? null
        : { ...result, pages: paired, first: paired[0], more: false, newer: false, next: NOOP, previous: NOOP },
    };
    return result;
  }, [pages, view, failure, enabled, status, loading, isFetching, placed, version, more, newer, canPage, next, previous, retry, restart, paired]);
}

/** Members move between the two halves of a group, so they are only shown as they were at the newest moment both still have. */
export function samePair(active: WorkResult, history: WorkResult): { active: WorkResult; history: WorkResult } | null {
  const revisions = active.revisions.filter((revision) => history.revisions.includes(revision));
  if (revisions.length === 0) return null;
  const newest = Math.max(...revisions);
  return { active: active.at(newest)!, history: history.at(newest)! };
}
