import { replaceEqualDeep, type InfiniteData, type Query, type QueryClient, type QueryKey } from "@tanstack/react-query";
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

/** How closely these pages hold the reader's place: 0 for its own row, more for a neighbour, Infinity for neither. */
function distance(anchor: WorkAnchor, pages: readonly WorkPage[]): number {
  const rows = new Set(pages.flatMap(rowsOf));
  const found = keysOf(anchor).findIndex((key) => rows.has(key));
  return found < 0 ? Infinity : found;
}

/** True when the reader's place is a row of this list that none of these pages holds. */
export function misses(filter: WorkQuery, anchor: WorkAnchor | undefined, pages: readonly WorkPage[]): boolean {
  const rows = filter.window && ANCHOR_ROWS[filter.window];
  return !!anchor && !!rows?.test(anchor.key) && distance(anchor, pages) === Infinity;
}

const revisionOf = (pages: readonly WorkPage[] | undefined) => pages?.[0]?.revision;

function siblingOf(qc: QueryClient, queryKey: QueryKey): WorkWindow | undefined {
  const filter = queryKey[3] as WorkQuery;
  if (filter.window !== "members") return;
  const section = filter.section === "active" ? "history" : "active";
  return qc.getQueryData<WorkWindow>([...queryKey.slice(0, 3), { ...filter, section }]);
}

function pairedWith(sibling: WorkWindow | undefined, before: WorkWindow | undefined, next: Pages): readonly WorkPage[] | undefined {
  if (!sibling || !before || revisionOf(sibling.pages) === revisionOf(next.pages)) return;
  const held = [revisionOf(sibling.pages), revisionOf(sibling.paired)];
  const pages = [before.pages, before.paired].find((kept) => kept && held.includes(revisionOf(kept)));
  return revisionOf(pages) === revisionOf(next.pages) ? undefined : pages;
}

/** Runs in the step that stores the pages, so the other half cannot move on between the choice of a pair and its use. */
export function storeWork(qc: QueryClient, queryKey: QueryKey, before: WorkWindow | undefined, next: WorkWindow): WorkWindow {
  const { paired: _replaced, ...own } = next;
  const paired = pairedWith(siblingOf(qc, queryKey), before, next);
  const kept: WorkWindow = replaceEqualDeep(before, own);
  return paired ? { ...kept, paired } : kept;
}

/** Runs every read of one list, so that whatever it answers replaces the kept pages in a single step. */
export function workReader(filter: WorkQuery, access: WorkAccess, read: ReadWorkPage) {
  const { visit } = access;
  const place = () => {
    const { anchor } = visit;
    const rows = filter.window && ANCHOR_ROWS[filter.window];
    return anchor && rows?.test(anchor.key) ? anchor : undefined;
  };

  /** The page around the reader's place, or the top. Without a page address it cannot expire. */
  async function fresh(signal: AbortSignal, again = true): Promise<Pages> {
    const anchor = place();
    const start = anchor ? { around: keysOf(anchor).join(",") } : null;
    const pages = [await pageAt(start, signal)];
    // Rows on show stay scrollable meanwhile, so the reader may have left this page before it arrived.
    const moved = place()?.key !== anchor?.key && misses(filter, place(), pages);
    return moved && again ? fresh(signal, false) : { pages, pageParams: [start] };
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

  /** True when new rows pushed the reader's row out of a window that did hold it, while the list goes on beyond. */
  function pushedOut(kept: WorkWindow, next: Pages, sibling: WorkWindow | undefined): boolean {
    const anchor = place();
    const whole = next.pages[0]?.previous == null && next.pages.at(-1)?.next == null;
    if (!anchor || whole) return false;
    const others = sibling?.pages ?? [];
    return distance(anchor, [...next.pages, ...others]) > distance(anchor, [...kept.pages, ...others]);
  }

  async function load(kept: WorkWindow, paging: boolean, sibling: () => WorkWindow | undefined, signal: AbortSignal, run: () => Promise<Pages>): Promise<Pages> {
    if (!paging && filter.window && elsewhere(kept, sibling())) return fresh(signal);
    const next = await run();
    if (filter.window && next.pages.some((page) => page.revision !== revisionOf(next.pages))) throw new WindowExpired();
    if (paging || !pushedOut(kept, next, sibling())) return next;
    const { pages, pageParams } = await fresh(signal);
    const at = pages[0]!.next;
    // One page around a row ends too soon below it to fill a tall panel, and the reader would see their row move.
    return at === null || misses(filter, place(), pages) ? { pages, pageParams } : { pages: [...pages, await pageAt(at, signal)], pageParams: [...pageParams, at] };
  }

  async function persister(run: (context: never) => Promise<Pages>, { client, signal }: { client: QueryClient; signal: AbortSignal }, query: Query): Promise<WorkWindow> {
    const kept = query.state.data as WorkWindow | undefined;
    const direction = (query.state.fetchMeta as { fetchMore?: { direction?: string } } | null)?.fetchMore?.direction;
    let paging = kept !== undefined && direction !== undefined;
    let next: Pages;
    try {
      if (kept) next = await load(kept, paging, () => siblingOf(client, query.queryKey), signal, () => run(undefined as never));
      else next = await (filter.messageId && visit.original ? reopen(visit.original, signal) : fresh(signal));
    } catch (error) {
      if (!(error instanceof WindowExpired)) throw error;
      paging = false;
      next = await fresh(signal);
    }
    if (paging) return { ...kept!, ...next };
    const same = kept !== undefined && replaceEqualDeep(kept.pages, next.pages) === kept.pages;
    return { ...next, checkedAt: Date.now(), version: same ? kept.version : newClientId() };
  }

  return { pageAt, persister };
}
