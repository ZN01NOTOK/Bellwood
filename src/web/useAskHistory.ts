import { replaceEqualDeep, useQuery } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { MESSAGE_PAGE_SIZE, TURN_HISTORY_MAX_PER_CONV, type MessagesPage, type MessageId } from "../shared/index.ts";
import { ASK_HISTORY_MAX_PAGES } from "./limits.ts";
import { useClient } from "./device-scope.tsx";
import { useHubQueryClient } from "./query-client.ts";
import type { ConversationView, OlderState } from "./state.ts";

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

type History = MessagesPage & { joined: boolean };
type Request =
  | { kind: "jump"; before: number }
  | { kind: "older"; before: number }
  | { kind: "newer"; after: number; head: number }
  | { kind: "refresh"; ranges: { first: number; last: number }[] };
type Reading = {
  target: number | null;
  history: History | null;
  request: Request | null;
  rev: string;
  failed?: boolean;
};

const limit = ASK_HISTORY_MAX_PAGES * MESSAGE_PAGE_SIZE;

function combine(pages: MessagesPage[]): MessagesPage {
  const rows = pages.flatMap(page => page.messages);
  const turns = new Map(pages.flatMap(page => page.turns ?? []).map(turn => [turn.id, turn]));
  return {
    messages: rows,
    hasMore: pages[0]!.hasMore,
    turns: [...turns.values()].sort((a, b) => a.id - b.id).slice(-TURN_HISTORY_MAX_PER_CONV),
  };
}

function append(history: History, page: MessagesPage): MessagesPage {
  const combined = combine([history, page]);
  return combined.messages.length <= limit ? combined : { ...combined, messages: combined.messages.slice(-limit), hasMore: true };
}

function withLive(page: MessagesPage, view: ConversationView, following: boolean): History {
  const head = view.messages[0]!.id;
  const last = page.messages.at(-1)!.id;
  const start = last < head - 1 ? -1 : view.messages.findIndex(m => m.id >= page.messages[0]!.id);
  if (start < 0) return { ...page, messages: page.messages.slice(0, limit), joined: false };
  // Ordinary pagination can make the live list larger than the window. While reading, only fill free space.
  const prefix = page.messages.filter(m => m.id < head).slice(0, limit);
  const end = following ? view.messages.length : Math.min(view.messages.length, start + limit - prefix.length);
  const live = view.messages.slice(Math.max(start, end - limit), end);
  const window = combine([{ ...page, messages: prefix }, { ...view, messages: live }]);
  const messages = window.messages.slice(-limit);
  return { ...window, messages, joined: end === view.messages.length, hasMore: page.hasMore || messages[0]?.id !== page.messages[0]?.id };
}

function refreshRequest(history: History, head: number): Request | null {
  const rows = history.messages.filter(m => m.id < head);
  const ranges = [];
  for (let i = 0; i < rows.length; i += MESSAGE_PAGE_SIZE) {
    ranges.push({ first: rows[i]!.id, last: rows[Math.min(i + MESSAGE_PAGE_SIZE, rows.length) - 1]!.id });
  }
  return ranges.length ? { kind: "refresh", ranges } : null;
}

async function readWindow(request: Request, read: (before: number) => Promise<MessagesPage>) {
  if (request.kind === "newer") return followingPage(request.after, request.head, read);
  if (request.kind !== "refresh") return read(request.before);
  // Each retained slice fits one backwards read, regardless of gaps in the global IDs.
  return combine(await Promise.all(request.ranges.map(async ({ first, last }) => {
    const page = await read(last + 1);
    const messages = page.messages.filter(m => m.id >= first);
    return { ...page, messages, hasMore: page.hasMore || messages.length < page.messages.length };
  })));
}

function integrate(history: History | null, request: Request, page: MessagesPage) {
  if (!history || request.kind === "jump") return page;
  if (request.kind === "older") return history.messages[0]?.id === request.before ? combine([page, history]) : history;
  if (request.kind === "newer") return history.messages.at(-1)?.id === request.after ? append(history, page) : history;
  const last = request.ranges.at(-1)!.last;
  const tail = history.messages.filter(m => m.id > last);
  return tail.length ? combine([page, { ...history, messages: tail }]) : page;
}

function jumpTo(target: number | null, rev: string): Reading {
  const before = (target ?? 0) + Math.floor(MESSAGE_PAGE_SIZE / 2);
  return { target, rev, history: null, request: target === null ? null : { kind: "jump", before } };
}

export function useAskHistory(view: ConversationView, focus: Focus | null, enabled: boolean, onFocusDone: () => void, snapshotRev = 0) {
  const client = useClient();
  const qc = useHubQueryClient();
  const { id, pmId } = view.conversation;
  const head = view.messages[0]?.id;
  const rev = `${snapshotRev}:${view.outsideRev ?? 0}`;
  const [reading, setReading] = useState(() => jumpTo(null, rev));
  const [pending, setPending] = useState<Focus | null>(null);
  const [following, setFollowing] = useState(false);
  let target = enabled && view.hasMore && head !== undefined ? reading.target : null;
  const missing = focus && !reading.history?.messages.some(m => m.id === focus.id);
  if (enabled && focus && head !== undefined && view.hasMore && missing) {
    target = head - focus.id >= MESSAGE_PAGE_SIZE ? focus.id : null;
  }
  const evicted = missing && reading.history !== null && target !== null;
  const current = useMemo(() => target === reading.target && !evicted ? reading : jumpTo(target, rev), [reading, target, rev, evicted]);
  const { request } = current;
  const query = useQuery({
    queryKey: ["ask-history", client.device, id, pmId, target, current.rev, request],
    enabled: !!request,
    retry: request?.kind === "refresh" ? 1 : false,
    gcTime: 0,
    queryFn: ({ signal }) => readWindow(request!, before => client.fetchOlderMessages(id, before, signal)),
  }, qc);
  const history = useMemo(() => {
    if (target === null) return null;
    const page = request && query.data ? integrate(current.history, request, query.data) : current.history;
    if (!page?.messages.length) return null;
    const follow = following && current.history?.joined === true && request?.kind !== "older";
    return replaceEqualDeep(current.history, withLive(page, view, follow));
  }, [target, request, query.data, current.history, following, view]);
  const waiting = target !== null && !history;
  const reset = useCallback(() => {
    setReading(jumpTo(null, rev));
    setPending(null);
    onFocusDone();
  }, [onFocusDone, rev]);
  useLayoutEffect(() => {
    if (request && (query.data || query.isError)) {
      if (!history) return reset();
      setReading({ target, history, rev: current.rev, request: null, failed: query.isError && request.kind === "older" });
    } else if (!request && history && current.rev !== rev) {
      setReading({ target, history, rev, request: refreshRequest(history, head!) });
    } else if (current !== reading || history !== reading.history) {
      setReading({ ...current, history });
    }
    if (waiting && focus) {
      // Consume the shell request before a project switch can replay it in a different conversation.
      if (pending?.id !== focus.id) setPending(focus);
      onFocusDone();
    } else if (!waiting && pending) setPending(null);
  }, [target, current, reading, request, history, rev, head, query.data, query.isError, reset, waiting, focus, pending, onFocusDone]);
  const loadOlder = useCallback(() => {
    setReading(prev => prev.request || !prev.history?.hasMore ? prev :
      { ...prev, request: { kind: "older", before: prev.history.messages[0]!.id } });
  }, []);
  const loadNewer = useCallback(() => {
    setReading(prev => {
      if (prev.request || !prev.history || prev.history.joined || head === undefined) return prev;
      const after = prev.history.messages.at(-1)!.id;
      if (after >= head - 1) {
        const start = view.messages.findIndex(m => m.id > after);
        if (start < 0) return prev;
        const messages = view.messages.slice(start, start + MESSAGE_PAGE_SIZE);
        const page = append(prev.history, { ...view, messages });
        return { ...prev, history: withLive(page, view, false) };
      }
      return { ...prev, request: { kind: "newer", after, head } };
    });
  }, [head, view]);
  const older: OlderState | undefined = request?.kind === "older" ? "loading" : current.failed ? "error" : undefined;
  return { history, older, loadOlder, loadNewer, setFollowing, reset, waiting, focus: waiting ? null : focus ?? pending, anchor: history ? target : null };
}
