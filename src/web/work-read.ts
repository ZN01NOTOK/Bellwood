import { replaceEqualDeep, type InfiniteData, type Query, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { WorkPage, WorkQuery } from "../shared/task-groups.ts";
import { ApiError } from "./client.ts";
import { newClientId } from "./format.ts";
import { COMPLETED_WORK_MAX_PAGES, WORK_PLACE_READS_MAX, WORK_WHOLE_READS_MAX } from "./limits.ts";
import { heldGroupAt, type WorkAccess, type WorkAnchor } from "./work-visit.ts";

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

const isExpired = (error: unknown) => error instanceof ApiError && (error.status === 400 || error.status === 409);

/**
 * Answers every read with all pages from the top joined into one, so nobody is missing and no half of a change is shown.
 * Pages of two versions are never joined, and a page that fails fails the whole read.
 */
export function readWhole(read: ReadWorkPage): ReadWorkPage {
  return async (_at, signal) => {
    let pages: WorkPage[] = [];
    for (let reads = 0; reads < WORK_WHOLE_READS_MAX; reads++) {
      const cursor = pages.at(-1)?.next;
      let page: WorkPage;
      try {
        page = await read(cursor ? { cursor } : {}, signal);
      } catch (error) {
        if (!cursor || !isExpired(error)) throw error;
        pages = [];
        continue;
      }
      if (pages.length > 0 && page.revision !== pages[0]!.revision) {
        pages = [];
        continue;
      }
      pages.push(page);
      if (page.next === null || pages.length === COMPLETED_WORK_MAX_PAGES) {
        return { ...pages[0]!, items: pages.flatMap((part): unknown[] => part.items), next: null, previous: null } as WorkPage;
      }
    }
    throw new Error("The list kept changing while it was read");
  };
}

/** Only what changes the answer names a list; where its reader is or how it is reached does not. */
export function workFilterOf(filter: WorkQuery): WorkQuery {
  const search = filter.search?.trim();
  const known = Object.entries({ ...filter, search: search || undefined }).filter(([, value]) => value !== undefined);
  return Object.fromEntries(known) as WorkQuery;
}

const KINDS = { idle: "groups", completed: "completed", recent: "completed", workers: "workers", groups: "groups", members: "members", activity: "history", reports: "reports" } as const;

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
  idle: /^group:/, completed: /^(worker|graph):/, workers: /^worker:/, members: /^worker:/, groups: /^group:/, activity: /^event:/, reports: /^report:/,
};

const keysOf = (anchor: WorkAnchor) => [anchor.key, anchor.next, anchor.prev].filter((key) => key !== undefined);
const aroundOf = (anchor: WorkAnchor) => keysOf(anchor).filter(key => /^(worker|graph|group|event|report):/.test(key)).join(",");

/** How closely these pages hold the reader's place: 0 for its own row, more for a neighbour, Infinity for neither. */
function distance(anchor: WorkAnchor, pages: readonly WorkPage[]): number {
  const rows = new Set(pages.flatMap(rowsOf));
  const found = keysOf(anchor).findIndex((key) => rows.has(key));
  return found < 0 ? Infinity : found;
}

const revisionOf = (pages: readonly WorkPage[] | undefined) => pages?.[0]?.revision;
type Position = Pick<WorkAccess, "visit" | "idleRevision">;

function placeToRead(filter: WorkQuery, { visit: { anchor }, idleRevision }: Position, pages?: readonly WorkPage[]): WorkAnchor | undefined {
  const rows = filter.window && ANCHOR_ROWS[filter.window];
  if (!anchor || !rows?.test(anchor.key)) return;
  if (filter.window !== "idle") return anchor;
  if (heldGroupAt(anchor, idleRevision, revisionOf(pages))) return;
  return { key: anchor.key, offset: anchor.offset, control: anchor.control };
}

/** True when the reader's place is a row of this list that none of these pages holds. */
export function misses(filter: WorkQuery, access: Position, pages: readonly WorkPage[]): boolean {
  const target = placeToRead(filter, access, pages);
  return !!target && distance(target, pages) === Infinity;
}

/** The other half of a group's members. Both halves are shown together and share one reader's place. */
function otherHalf(qc: QueryClient, queryKey: QueryKey) {
  const filter = queryKey[3] as WorkQuery;
  const key = [...queryKey.slice(0, 3), { ...filter, section: filter.section === "active" ? "history" : "active" }];
  return {
    window: () => (filter.window === "members" ? qc.getQueryData<WorkWindow>(key) : undefined),
    isReading: () => qc.isFetching({ queryKey: key, exact: true }) > 0,
    readAgain: () => qc.refetchQueries({ queryKey: key, exact: true }, { throwOnError: true }),
  };
}
type OtherHalf = ReturnType<typeof otherHalf>;

/** Every row a list may have on show: its own pages, and those kept for the other half of a group. */
const shownBy = (window: WorkWindow | undefined) => [...(window?.pages ?? []), ...(window?.paired ?? [])];

/** True when reading around this place cannot bring its row: the pages are the whole list, or were read around it already. */
function isFinal({ pages, pageParams: [start] }: Pages, anchor: WorkAnchor): boolean {
  if (pages[0]?.previous == null && pages.at(-1)?.next == null) return true;
  return typeof start === "object" && start?.around === aroundOf(anchor);
}

function pairedWith(sibling: WorkWindow | undefined, before: WorkWindow | undefined, next: Pages): readonly WorkPage[] | undefined {
  if (!sibling || !before || revisionOf(sibling.pages) === revisionOf(next.pages)) return;
  const held = [revisionOf(sibling.pages), revisionOf(sibling.paired)];
  const pages = [before.pages, before.paired].find((kept) => kept && held.includes(revisionOf(kept)));
  return revisionOf(pages) === revisionOf(next.pages) ? undefined : pages;
}

/** Runs in the step that stores the pages, so the other half cannot move on between the choice of a pair and its use. */
export function storeWork(qc: QueryClient, queryKey: QueryKey, before: WorkWindow | undefined, next: WorkWindow): WorkWindow {
  if ((queryKey[3] as WorkQuery)?.window === "idle" && before && before.pages[0]!.revision > next.pages[0]!.revision) return before;
  const { paired: _replaced, ...own } = next;
  const paired = pairedWith(otherHalf(qc, queryKey).window(), before, next);
  const kept: WorkWindow = replaceEqualDeep(before, own);
  return paired ? { ...kept, paired } : kept;
}

/** Runs every read of one list, so that whatever it answers replaces the kept pages in a single step. */
export function workReader(filter: WorkQuery, access: WorkAccess, read: ReadWorkPage) {
  const { visit } = access;
  const place = (pages?: readonly WorkPage[]) => placeToRead(filter, access, pages);

  /** The page around the reader's place, or the top. Without a page address it cannot expire. */
  async function fresh(signal: AbortSignal, pages: readonly WorkPage[] | undefined): Promise<Pages> {
    const anchor = place(pages);
    const start = anchor ? { around: aroundOf(anchor) } : null;
    const page = await pageAt(start, signal);
    if (filter.window === "idle" && page.revision < (revisionOf(pages) ?? 0)) throw new Error("Stale group window");
    return { pages: [page], pageParams: [start] };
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
      if (isExpired(error)) throw new WindowExpired();
      throw error;
    }
  }

  /** Null when a page address stopped working, or the list changed between two pages. */
  async function unexpired(read: Promise<Pages>): Promise<Pages | null> {
    try {
      const next = await read;
      return filter.window && next.pages.some((page) => page.revision !== revisionOf(next.pages)) ? null : next;
    } catch (error) {
      if (error instanceof WindowExpired) return null;
      throw error;
    }
  }

  /** Whether the kept pages would leave the reader somewhere else: another part of the list, or not at its top. */
  function elsewhere(kept: WorkWindow, sibling: WorkWindow | undefined): boolean {
    if (!filter.window) return false;
    if (visit.anchor === undefined) return kept.pageParams[0] !== null;
    return misses(filter, access, [...kept.pages, ...shownBy(sibling)]);
  }

  /** The half to read around the reader's place, when these pages hold it less closely than the rows on show and it may still be found. */
  function losing(next: Pages, kept: WorkWindow | undefined, other: OtherHalf): "own" | "other" | null {
    const anchor = place(next.pages);
    if (!anchor) return null;
    if (filter.window === "idle") return distance(anchor, next.pages) !== 0 && !isFinal(next, anchor) ? "own" : null;
    if (!kept) return null;
    const sibling = other.window();
    const own = distance(anchor, shownBy(kept));
    const before = Math.min(own, distance(anchor, shownBy(sibling)));
    if (distance(anchor, [...next.pages, ...(sibling?.pages ?? [])]) <= before) return null;
    if (own === before) return isFinal(next, anchor) ? null : "own";
    // A half that is being read looks at the place itself, and two halves must never wait for each other.
    return isFinal(sibling!, anchor) || other.isReading() ? null : "other";
  }

  async function extend({ pages, pageParams }: Pages, at: string, signal: AbortSignal): Promise<Pages> {
    return { pages: [...pages, await pageAt(at, signal)], pageParams: [...pageParams, at] };
  }

  /** The address below the reader's row when it is in the last page, where too little follows to fill a tall panel at the same height. */
  function below({ pages }: Pages): string | null {
    const anchor = place(pages);
    const found = anchor ? distance(anchor, pages) : Infinity;
    return found < Infinity && distance(anchor!, pages.slice(-1)) === found ? pages.at(-1)!.next : null;
  }

  // An exact read can confirm a held row without replacing the reader's window with the far end of the list.
  function confirmed(next: Pages, found: Pages | null, signal: AbortSignal): Pages {
    const anchor = visit.anchor;
    const held = heldGroupAt(anchor, access.idleRevision);
    const revision = revisionOf(next.pages);
    if (filter.window !== "idle" || !anchor || !held || signal.aborted || revision === undefined || held.revision >= revision) return next;
    for (const page of next.pages) {
      if (page.kind !== "groups") continue;
      const group = page.items.find(item => item.id === held.id);
      if (group) {
        anchor.heldGroup = { ...held, ...group, revision };
        return found && revisionOf(found.pages) === revision ? found : next;
      }
    }
    delete anchor.heldGroup;
    return next;
  }

  /**
   * Rows on show stay scrollable while their replacement is read. So the reader's place is looked up again after every
   * answer, and pages replace those rows only in the step that finds it in them.
   */
  async function settle(found: Pages | null, kept: WorkWindow | undefined, other: OtherHalf, signal: AbortSignal): Promise<Pages> {
    let next = found;
    for (let reads = 0; ; reads++) {
      const lost = next && losing(next, kept, other);
      const more = next && !lost && reads > 0 ? below(next) : null;
      const last = reads === WORK_PLACE_READS_MAX;
      if (next && !lost && (more === null || last)) return confirmed(next, found, signal);
      if (last) throw new Error("The reader moved on faster than their place could be read");
      if (lost === "other") {
        await other.readAgain();
        if (signal.aborted) throw signal.reason;
      } else if (next && more !== null) next = await unexpired(extend(next, more, signal));
      else next = await fresh(signal, next?.pages ?? kept?.pages);
    }
  }

  async function persister(run: (context: never) => Promise<Pages>, { client, signal }: { client: QueryClient; signal: AbortSignal }, query: Query): Promise<WorkWindow> {
    const kept = query.state.data as WorkWindow | undefined;
    const direction = (query.state.fetchMeta as { fetchMore?: { direction?: string } } | null)?.fetchMore?.direction;
    const paging = kept !== undefined && direction !== undefined;
    const other = otherHalf(client, query.queryKey);
    const exact = filter.window === "idle" && !paging && place(kept?.pages);
    if (!kept || exact) {
      const first = (filter.messageId && visit.original && await unexpired(reopen(visit.original, signal))) || await fresh(signal, kept?.pages);
      const next = filter.window === "idle" ? await settle(first, kept, other, signal) : first;
      return { ...next, checkedAt: Date.now(), version: newClientId() };
    }
    const found = paging || !elsewhere(kept, other.window()) ? await unexpired(run(undefined as never)) : null;
    const next = await settle(found, kept, other, signal);
    if (paging && next === found) return { ...kept, ...next };
    const same = replaceEqualDeep(kept.pages, next.pages) === kept.pages;
    return { ...next, checkedAt: Date.now(), version: same ? kept.version : newClientId() };
  }

  return { pageAt, persister };
}
