import { useInfiniteQuery, type InfiniteData } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MESSAGE_PAGE_SIZE, type MessagesPage, type MessageId } from "../shared/index.ts";
import { ASK_HISTORY_MAX_PAGES } from "./limits.ts";
import { useClient } from "./device-scope.tsx";
import { useHubQueryClient } from "./query-client.ts";
import type { ConversationView, OlderState } from "./state.ts";

type Cursor = { before: number } | { after: number };
type Focus = { id: MessageId; n: number };

// IDs span conversations. Advance only when a page overlaps the previous end, even across large holes.
export async function followingPage(after: number, head: number, read: (before: number) => Promise<MessagesPage>): Promise<MessagesPage> {
  let low = after + 2;
  let high = head + 1;
  let before = Math.min(high, after + MESSAGE_PAGE_SIZE);
  while (low <= high) {
    const page = await read(before);
    const first = page.messages[0]?.id;
    const last = page.messages.at(-1)?.id;
    if (first === undefined || last === undefined) break;
    if (first > after) {
      high = before - 1;
    } else if (last <= after) {
      low = before + 1;
    } else {
      return { ...page, hasMore: true, messages: page.messages.filter(message => message.id > after) };
    }
    before = high === head + 1 ? Math.min(high, after + 2 * (before - after)) : low + Math.floor((high - low) / 2);
  }
  throw new Error("Conversation history changed");
}

function historyOf(pages: MessagesPage[], view: ConversationView) {
  const head = view.messages[0]!.id;
  const joined = pages.at(-1)!.messages.at(-1)!.id >= head - 1;
  const messages = pages.flatMap(page => page.messages).filter(message => message.id < head);
  if (joined) messages.push(...view.messages);
  const turns = new Map(pages.flatMap(page => page.turns ?? []).map(turn => [turn.id, turn]));
  if (joined) for (const turn of view.turns ?? []) turns.set(turn.id, turn);
  return { messages, turns: [...turns.values()], hasMore: pages[0]!.hasMore, joined };
}

export function useAskHistory(view: ConversationView, focus: Focus | null, enabled: boolean, onFocusDone: () => void, snapshotRev = 0) {
  const client = useClient();
  const qc = useHubQueryClient();
  const id = view.conversation.id;
  const head = view.messages[0]?.id;
  const [anchor, setAnchor] = useState<number | null>(null);
  const [pending, setPending] = useState<Focus | null>(null);
  const key = (at: number | null) => ["ask-history", client.device, id, at] as const;
  let target = enabled && view.hasMore && head !== undefined ? anchor : null;
  if (enabled && focus && head !== undefined && view.hasMore) {
    const current = anchor === null ? undefined : qc.getQueryData<InfiniteData<MessagesPage>>(key(anchor));
    if (!current?.pages.some(page => page.messages.some(m => m.id === focus.id))) {
      target = head - focus.id >= MESSAGE_PAGE_SIZE ? focus.id : null;
    }
  }
  const queryKey = key(target);
  const query = useInfiniteQuery({
    queryKey,
    enabled: target !== null,
    gcTime: 0,
    maxPages: ASK_HISTORY_MAX_PAGES,
    initialPageParam: { before: (target ?? 0) + Math.floor(MESSAGE_PAGE_SIZE / 2) } as Cursor,
    queryFn: async ({ pageParam, signal }) => {
      const read = (before: number) => client.fetchOlderMessages(id, before, signal);
      const page = "before" in pageParam ? await read(pageParam.before) : await followingPage(pageParam.after, head!, read);
      if (page.messages.length === 0) throw new Error("Conversation history changed");
      return page;
    },
    getPreviousPageParam: page => page.hasMore ? { before: page.messages[0]!.id } : undefined,
    getNextPageParam: page => {
      const after = page.messages.at(-1)!.id;
      return head !== undefined && after < head - 1 ? { after } : undefined;
    },
  }, qc);
  const history = useMemo(() => query.data && head !== undefined ? historyOf(query.data.pages, view) : null, [query.data, view, head]);
  const waiting = target !== null && !history;
  useLayoutEffect(() => {
    if (anchor !== target) setAnchor(target);
    if (waiting && focus) {
      // Consume the shell request before a project switch can replay it in a different conversation.
      if (pending?.id !== focus.id) setPending(focus);
      onFocusDone();
    } else if (!waiting && pending) setPending(null);
  }, [anchor, target, waiting, focus, pending, onFocusDone]);
  const { fetchPreviousPage, fetchNextPage, isFetching, isFetchingPreviousPage, isFetchPreviousPageError } = query;
  const loadOlder = useCallback(() => {
    if (!isFetching) void fetchPreviousPage();
  }, [isFetching, fetchPreviousPage]);
  const loadNewer = useCallback(() => {
    if (!isFetching) void fetchNextPage();
  }, [isFetching, fetchNextPage]);
  const reset = useCallback(() => {
    setAnchor(null);
    setPending(null);
    onFocusDone();
  }, [onFocusDone]);
  useEffect(() => {
    if (target !== null && query.isLoadingError) reset();
  }, [target, query.isLoadingError, reset]);
  const rev = `${snapshotRev}:${view.outsideRev ?? 0}`;
  const previous = useRef({ target, rev });
  const { refetch } = query;
  useEffect(() => {
    if (target !== null && previous.current.target === target && previous.current.rev !== rev) {
      if (isFetching) return;
      void refetch();
    }
    previous.current = { target, rev };
  }, [rev, isFetching, refetch, target]);
  const older: OlderState | undefined = isFetchingPreviousPage ? "loading" : isFetchPreviousPageError ? "error" : undefined;
  return { history, older, loadOlder, loadNewer, reset, waiting, focus: waiting ? null : focus ?? pending, anchor: history ? target : null };
}
