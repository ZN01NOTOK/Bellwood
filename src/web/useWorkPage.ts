import { useInfiniteQuery } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useState } from "react";
import type { WorkQuery } from "../shared/task-groups.ts";
import { ApiError } from "./client.ts";
import { useClient } from "./device-scope.tsx";
import { newClientId } from "./format.ts";
import { COMPLETED_WORK_MAX_PAGES } from "./limits.ts";
import { useHubQueryClient } from "./query-client.ts";
import type { WorkAccess } from "./work-visit.ts";

export function useWorkPage(access: WorkAccess | null, filter: WorkQuery | null) {
  const qc = useHubQueryClient();
  const client = useClient();
  const [generation, bump] = useState(0);
  const enabled = !!access?.online && !!filter;
  const epoch = useMemo(newClientId, [client, enabled, access?.pageId]);
  const visit = filter?.messageId ? access?.visit : undefined;
  const saved = visit?.original;
  const query = useInfiniteQuery({
    queryKey: ["work", client.device, access?.pmId, epoch, access?.revision, filter, generation],
    queryFn: async ({ signal, pageParam }) => {
      const { pmId, pmConversationId, visit: { anchor, target } } = access!;
      const around = !pageParam && filter!.window && filter!.window !== "recent" && anchor
        ? [anchor.key, anchor.next, anchor.prev].filter(Boolean).join(",") : undefined;
      const page = await client.fetchWorkPage(pmId, { ...filter, around, cursor: pageParam ?? undefined }, signal);
      if (page.pmId !== pmId || (filter?.groupId && (!("group" in page) || page.group.id !== filter.groupId)) ||
          (filter?.section && (page.kind !== "members" || page.section !== filter.section)) ||
          (filter?.workerId && (page.kind !== "reports" || page.workerId !== filter.workerId)) ||
          (filter?.messageId && (page.kind !== "original" || page.items[0]?.messageId !== filter.messageId ||
            target.view !== "original" || page.items[0].workerId !== target.workerId ||
            page.items[0].pmConversationId !== pmConversationId))) {
        throw new Error("Unexpected work page");
      }
      return page;
    },
    initialPageParam: saved?.cursor ?? null,
    getNextPageParam: last => last.next,
    getPreviousPageParam: first => first.previous,
    gcTime: 0, staleTime: Infinity, enabled, retry: false, maxPages: COMPLETED_WORK_MAX_PAGES,
  }, qc);
  const status = query.error instanceof ApiError ? query.error.status : null;
  const revoked = status === 401 || status === 403 || status === 501;
  const expired = (status === 400 || status === 409) && (!!query.data || !!saved?.cursor);
  const { data, isSuccess, isFetching, fetchNextPage, hasNextPage } = query;
  const restoring = !!saved && hasNextPage && (data?.pages.length ?? 0) < saved.count;
  useLayoutEffect(() => {
    if (!enabled) return;
    if (revoked) access!.revoke(status);
    else if (expired) {
      visit?.rememberOriginal();
      bump(n => n + 1);
    } else if (visit && isSuccess && !isFetching) {
      // Re-read only the saved window so each chunk still passes the server's access checks.
      if (restoring) void fetchNextPage();
      else visit.rememberOriginal(data.pageParams);
    }
  }, [revoked, expired, enabled, access, status, visit, data, isSuccess, isFetching, fetchNextPage, restoring]);
  const pages = !enabled || revoked || expired || restoring || status === 404 ? [] : data?.pages ?? [];
  const next = () => { if (hasNextPage && !isFetching) void fetchNextPage(); };
  const previous = () => { if (query.hasPreviousPage && !isFetching) void query.fetchPreviousPage(); };
  const restart = () => bump(n => n + 1);
  const retry = status === 404 ? restart : query.isFetchPreviousPageError ? previous : query.isFetchNextPageError ? next : restart;
  return { pages, first: pages[0], next, previous, retry, restart,
    loading: enabled && (isFetching || expired || (restoring && !query.isError)), failed: query.isError && !expired, status,
    more: hasNextPage, newer: query.hasPreviousPage, version: epoch + "/" + generation + "/" + access?.revision };
}
export type WorkResult = ReturnType<typeof useWorkPage>;
