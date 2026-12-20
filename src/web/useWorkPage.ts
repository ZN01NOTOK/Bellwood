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
  const query = useInfiniteQuery({
    queryKey: ["work", client.device, access?.pmId, epoch, access?.revision, filter, generation],
    queryFn: async ({ signal, pageParam }) => {
      const { pmId, visit } = access!;
      const anchor = visit.anchor;
      const around = !pageParam && filter!.window && filter!.window !== "recent" && anchor
        ? [anchor.key, anchor.next, anchor.prev].filter(Boolean).join(",") : undefined;
      const page = await client.fetchWorkPage(pmId, { ...filter, around, cursor: pageParam ?? undefined }, signal);
      if (page.pmId !== pmId || (filter?.groupId && (!("group" in page) || page.group.id !== filter.groupId)) ||
          (filter?.section && (page.kind !== "members" || page.section !== filter.section)) ||
          (filter?.workerId && (page.kind !== "reports" || page.workerId !== filter.workerId)) ||
          (filter?.messageId && (page.kind !== "original" || page.items[0]?.messageId !== filter.messageId))) {
        throw new Error("Unexpected work page");
      }
      return page;
    },
    initialPageParam: null as string | null,
    getNextPageParam: last => last.next,
    getPreviousPageParam: first => first.previous,
    gcTime: 0, staleTime: Infinity, enabled, retry: false, maxPages: COMPLETED_WORK_MAX_PAGES,
  }, qc);
  const status = query.error instanceof ApiError ? query.error.status : null;
  // Early group servers reject even the fixed, cursor-free Recent request.
  const unsupported = status === 501 || (status === 400 && !query.data && filter?.window === "recent");
  const revoked = status === 401 || status === 403 || unsupported;
  const expired = (status === 400 || status === 409) && !!query.data;
  useLayoutEffect(() => {
    if (revoked && enabled) access!.revoke(unsupported ? 501 : status);
    else if (expired) bump(n => n + 1);
  }, [revoked, expired, enabled, access, status, unsupported]);
  const pages = !enabled || revoked || expired || status === 404 ? [] : query.data?.pages ?? [];
  const next = () => { if (query.hasNextPage && !query.isFetching) void query.fetchNextPage(); };
  const previous = () => { if (query.hasPreviousPage && !query.isFetching) void query.fetchPreviousPage(); };
  const restart = () => bump(n => n + 1);
  const retry = status === 404 ? restart : query.isFetchPreviousPageError ? previous : query.isFetchNextPageError ? next : restart;
  return { pages, first: pages[0], next, previous, retry, restart,
    loading: enabled && (query.isFetching || expired), failed: query.isError && !expired, status,
    more: query.hasNextPage, newer: query.hasPreviousPage, version: epoch + "/" + generation + "/" + access?.revision };
}
export type WorkResult = ReturnType<typeof useWorkPage>;
