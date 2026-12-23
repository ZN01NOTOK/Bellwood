import { replaceEqualDeep, type InfiniteData, type Query, type QueryClient } from "@tanstack/react-query";
import type { WorkPage, WorkQuery } from "../shared/task-groups.ts";
import { ApiError } from "./client.ts";
import { newClientId } from "./format.ts";
import type { WorkAccess, WorkAnchor } from "./work-visit.ts";

/** Where a page starts: an address the server gave, the rows it is read around, or null for the top. */
export type PageStart = string | { readonly around: string } | null;
type Pages = InfiniteData<WorkPage, PageStart>;

/** One list as it is kept between visits. Its pages always belong to one revision, except for a report's text. */
export interface WorkWindow extends Pages {
  /** When the oldest part on show was last confirmed. Loading one more page leaves it alone. */
  readonly checkedAt: number;
  /** Changes when a check brought different rows, so a screen can put its reader back in place. */
  readonly version: string;
  /** For the two halves of a group: the rows that still match the other half, while that one is behind. */
  readonly paired?: readonly WorkPage[];
}

export type ReadWorkPage = (at: { cursor?: string; around?: string }, signal: AbortSignal) => Promise<WorkPage>;

/** A page address that no longer works, as opposed to a request the server refuses in any form. */
class WindowExpired extends Error {}

/** Only what changes the answer names a list; where its reader is or how it is reached does not. */
export function workFilterOf(filter: WorkQuery): WorkQuery {
  const search = filter.search?.trim();
  const known = Object.entries({ ...filter, search: search || undefined }).filter(([, value]) => value !== undefined);
  return Object.fromEntries(known) as WorkQuery;
}

const KINDS = { completed: "completed", recent: "completed", workers: "workers", groups: "groups", members: "members", activity: "history", reports: "reports" } as const;

export function isAnswerTo(page: WorkPage, filter: WorkQuery, { pmId, pmConversationId, visit: { target } }: WorkAccess): boolean {
  if (page.pmId !== pmId || (filter.window && page.kind !== KINDS[filter.window])) return false;
  if (filter.groupId && (!("group" in page) || page.group.id !== filter.groupId)) return false;
  if (filter.section && (page.kind !== "members" || page.section !== filter.section)) return false;
  if (filter.workerId && (page.kind !== "reports" || page.workerId !== filter.workerId)) return false;
  if (!filter.messageId) return true;
  const report = page.kind === "original" ? page.items[0] : undefined;
  return report?.messageId === filter.messageId && target.view === "original" && report.workerId === target.workerId && report.pmConversationId === pmConversationId;
}

function rowsOf(page: WorkPage): string[] {
  switch (page.kind) {
    case "completed": return page.items.map((item) => (item.kind === "graph" ? `graph:${item.graphId}` : `worker:${item.workerId}`));
    case "workers":
    case "members": return page.items.map((item) => `worker:${item.workerId}`);
    case "groups": return page.items.map((item) => `group:${item.id}`);
    case "history": return page.items.map((item) => `event:${item.eventId}`);
    case "reports": return page.items.map((item) => `report:${item.messageId}`);
    case "original": return [];
  }
}

const ANCHOR_ROWS: Partial<Record<NonNullable<WorkQuery["window"]>, RegExp>> = {
  completed: /^(worker|graph):/, workers: /^worker:/, members: /^worker:/, groups: /^group:/, activity: /^event:/, reports: /^report:/,
};

const keysOf = (anchor: WorkAnchor) => [anchor.key, anchor.next, anchor.prev].filter((key) => key !== undefined);

/** True when the reader's place is a row of this list that none of these pages holds. */
export function misses(filter: WorkQuery, anchor: WorkAnchor | undefined, pages: readonly WorkPage[]): boolean {
  const rows = filter.window && ANCHOR_ROWS[filter.window];
  if (!anchor || !rows?.test(anchor.key)) return false;
  const keys = new Set(keysOf(anchor));
  return !pages.some((page) => rowsOf(page).some((key) => keys.has(key)));
}

const revisionOf = (pages: readonly WorkPage[] | undefined) => pages?.[0]?.revision;

function siblingOf(qc: QueryClient, { queryKey }: Query): WorkWindow | undefined {
  const filter = queryKey[3] as WorkQuery;
  if (filter.window !== "members") return;
  const section = filter.section === "active" ? "history" : "active";
  return qc.getQueryData<WorkWindow>([...queryKey.slice(0, 3), { ...filter, section }]);
}

function pairedWith(sibling: WorkWindow | undefined, before: WorkWindow | undefined, next: Pages): readonly WorkPage[] | undefined {
  if (!sibling || !before || revisionOf(sibling.pages) === revisionOf(next.pages)) return;
  const held = [revisionOf(sibling.pages), revisionOf(sibling.paired)];
  return [before.pages, before.paired].find((pages) => pages && held.includes(revisionOf(pages)));
}

/** Runs every read of one list, so that whatever it answers replaces the kept pages in a single step. */
export function workReader(filter: WorkQuery, access: WorkAccess, read: ReadWorkPage) {
  const { visit } = access;
  const place = () => {
    const { anchor } = visit;
    const rows = filter.window && ANCHOR_ROWS[filter.window];
    return anchor && rows?.test(anchor.key) ? anchor : undefined;
  };

  /** The page around the reader's place, or the top. Without a page address it cannot expire, so it is asked once. */
  async function fresh(signal: AbortSignal): Promise<Pages> {
    const anchor = place();
    const start = anchor ? { around: keysOf(anchor).join(",") } : null;
    return { pages: [await pageAt(start, signal)], pageParams: [start] };
  }

  /** A report's text is never kept, so returning to it asks for each part that was open again. */
  async function reopen({ cursor, count }: { cursor: string | null; count: number }, signal: AbortSignal): Promise<Pages> {
    const pages: WorkPage[] = [];
    const pageParams: PageStart[] = [];
    let at = cursor;
    do {
      pages.push(await pageAt(at, signal));
      pageParams.push(at);
      at = pages.at(-1)!.next;
    } while (at !== null && pages.length < count);
    return { pages, pageParams };
  }

  async function pageAt(start: PageStart, signal: AbortSignal): Promise<WorkPage> {
    if (typeof start !== "string") return read(start ?? {}, signal);
    try {
      return await read({ cursor: start }, signal);
    } catch (error) {
      if (error instanceof ApiError && (error.status === 400 || error.status === 409)) throw new WindowExpired();
      throw error;
    }
  }

  /** Whether the kept pages would leave the reader somewhere else: another part of the list, or not at its top. */
  function elsewhere(kept: WorkWindow, sibling: WorkWindow | undefined): boolean {
    if (visit.anchor === undefined) return kept.pageParams[0] !== null;
    return misses(filter, visit.anchor, [...kept.pages, ...(sibling?.pages ?? [])]);
  }

  async function load(kept: WorkWindow, paging: boolean, sibling: WorkWindow | undefined, signal: AbortSignal, run: () => Promise<Pages>): Promise<Pages> {
    if (!paging && filter.window && elsewhere(kept, sibling)) return fresh(signal);
    const next = await run();
    if (filter.window && next.pages.some((page) => page.revision !== revisionOf(next.pages))) throw new WindowExpired();
    return next;
  }

  async function persister(run: (context: never) => Promise<Pages>, { client, signal }: { client: QueryClient; signal: AbortSignal }, query: Query): Promise<WorkWindow> {
    const kept = query.state.data as WorkWindow | undefined;
    const direction = (query.state.fetchMeta as { fetchMore?: { direction?: string } } | null)?.fetchMore?.direction;
    let paging = kept !== undefined && direction !== undefined;
    let next: Pages;
    try {
      if (kept) next = await load(kept, paging, siblingOf(client, query), signal, () => run(undefined as never));
      else next = await (filter.messageId && visit.original ? reopen(visit.original, signal) : fresh(signal));
    } catch (error) {
      if (!(error instanceof WindowExpired)) throw error;
      paging = false;
      next = await fresh(signal);
    }
    if (paging) return { ...kept!, ...next };
    const same = kept !== undefined && replaceEqualDeep(kept.pages, next.pages) === kept.pages;
    // Looked up only now, since the other half may have moved on while this one was read.
    const paired = pairedWith(siblingOf(client, query), kept, next);
    return { ...next, checkedAt: Date.now(), version: same ? kept.version : newClientId(), ...(paired && { paired }) };
  }

  return { pageAt, persister };
}
