import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { useEffect, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkPage, WorkQuery } from "../shared/task-groups.ts";
import type { CompletedCursor } from "../shared/index.ts";
import { ApiError, createClient } from "./client.ts";
import { samePair, useWorkPage, type WorkResult } from "./data-view.ts";
import { DeviceScope } from "./device-scope.tsx";
import { COMPLETED_WORK_MAX_PAGES, OFFSCREEN_READS_MAX } from "./limits.ts";
import { queryClient } from "./query-client.ts";
import { manageReads } from "./read-cache.ts";
import { makeSnapshot } from "./test-utils.ts";
import { rereadWork } from "./work-refresh.ts";
import { WorkVisit, type WorkAccess, type WorkTarget } from "./work-visit.ts";

const REMOTE = "0f0e0d0c-0b0a-4908-8706-050403020100";
const HISTORY: WorkQuery = { window: "completed" };
type Answer = (query: WorkQuery, pmId: number) => WorkPage | Promise<WorkPage>;

let stop: () => void;
beforeEach(() => {
  queryClient.mount();
  stop = manageReads(queryClient);
});
afterEach(() => {
  cleanup();
  stop();
  queryClient.unmount();
  queryClient.clear();
  vi.restoreAllMocks();
});

const refused = (status: number) => new ApiError(status, { code: null, text: "Refused", raw: "" });
const worker = (workerId: number) => ({ kind: "worker" as const, workerId, conversationId: 100 + workerId, title: `Worker ${workerId}`, finishedAt: workerId, outcome: "done" as const, prUrl: null });
const page = (ids: number[], over: object = {}) => ({ kind: "completed", pmId: 1, revision: 1, items: ids.map(worker), next: null, previous: null, total: 40, ...over }) as WorkPage;
const rows = (pages: WorkResult["pages"]) => pages.flatMap((p) => p.items.map((item) => (item as { workerId: number }).workerId));

/** Pages of two rows, addressed by the first row of the page. */
const paged: Answer = ({ cursor, around }) => {
  const from = around ? Number(around.split(",")[0]!.split(":")[1]) : Number(cursor ?? 1);
  return page([from, from + 1], { next: String(from + 2), previous: from === 1 ? null : String(from - 2) });
};

function accessOf(visit = new WorkVisit({ view: "history" }), over: Partial<WorkAccess> = {}): WorkAccess {
  return { pageId: "page", pmId: 1, pmConversationId: 3, online: true, denied: false, revision: "1", visible: true, visit,
    open: vi.fn(), back: vi.fn(), reset: vi.fn(), revoke: vi.fn(), ...over };
}

function computer(answer: Answer = paged, device: string | null = null) {
  const client = createClient(device);
  const read = vi.spyOn(client, "fetchWorkPage").mockImplementation(async (pmId, query) => answer(query, pmId));
  const wrapper = ({ children }: { children: ReactNode }) => <DeviceScope client={client} server={makeSnapshot().server}>{children}</DeviceScope>;
  const open = (access = accessOf(), filter: WorkQuery = HISTORY) =>
    renderHook((props: { access: WorkAccess; filter: WorkQuery }) => useWorkPage(props.access, props.filter), { wrapper, initialProps: { access, filter } });
  return { client, read, open };
}

it("retries the same completed cursor on an older computer and clears rows on refusal", async () => {
  const { client, read, open } = computer(paged, REMOTE);
  const cursor = "opaque/3" as CompletedCursor;
  const feed = vi.spyOn(client, "fetchCompletedWork")
    .mockRejectedValueOnce(refused(503))
    .mockResolvedValueOnce({ items: [worker(2)], next: cursor, total: 2 })
    .mockRejectedValueOnce(refused(503))
    .mockResolvedValueOnce({ items: [worker(1)], next: null, total: 2 })
    .mockRejectedValueOnce(refused(403));
  const access = accessOf(undefined, { completedOnly: true });
  const { result, rerender } = open(access);
  await waitFor(() => expect(result.current.failure).toBe("first"));
  act(() => result.current.retry());
  await waitFor(() => expect(rows(result.current.pages)).toEqual([2]));
  act(() => result.current.next());
  await waitFor(() => expect(result.current.failure).toBe("next"));
  expect(rows(result.current.pages)).toEqual([2]);
  act(() => result.current.retry());
  await waitFor(() => expect(rows(result.current.pages)).toEqual([2, 1]));
  expect(feed.mock.calls.map(call => call[1])).toEqual([null, null, cursor, cursor]);
  rerender({ access: { ...access, online: false }, filter: HISTORY });
  act(() => result.current.restart());
  expect(rows(result.current.pages)).toEqual([2, 1]);
  expect(feed).toHaveBeenCalledTimes(4);
  rerender({ access, filter: HISTORY });
  await waitFor(() => expect(access.revoke).toHaveBeenCalledWith(403));
  expect(result.current.pages).toHaveLength(0);
  expect(read).not.toHaveBeenCalled();
});

function held() {
  let resolve!: (page: WorkPage) => void;
  let reject!: (error: Error) => void;
  const answer = new Promise<WorkPage>((done, fail) => { resolve = done; reject = fail; });
  return { answer, resolve, reject };
}

it("shows a list again at once, checks it behind its rows, and only says loading the first time", async () => {
  const { read, open } = computer();
  const first = open();
  expect(first.result.current).toMatchObject({ pages: [], loading: true, failure: null });
  await waitFor(() => expect(rows(first.result.current.pages)).toEqual([1, 2]));
  const { version } = first.result.current;
  first.unmount();
  const next = held();
  read.mockImplementationOnce(() => next.answer);
  const again = open(accessOf(undefined, { pageId: "another visit", revision: "2" }), { window: "completed", search: "  " });
  expect(rows(again.result.current.pages)).toEqual([1, 2]);
  expect(again.result.current).toMatchObject({ loading: false, checking: true, version });
  expect(read).toHaveBeenCalledTimes(2);
  await act(async () => next.resolve(page([9, 1])));
  expect(rows(again.result.current.pages)).toEqual([9, 1]);
  expect(again.result.current.version).not.toBe(version);
});

it("keeps rows, version and page references when a check finds nothing new", async () => {
  const { read, open } = computer();
  const { result } = open();
  await waitFor(() => expect(result.current.checking).toBe(false));
  const { pages, version, view } = result.current;
  act(() => result.current.restart());
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(result.current.checking).toBe(false));
  expect(result.current.pages).toBe(pages);
  expect(result.current.version).toBe(version);
  expect(result.current.view.updatedAt).toBeGreaterThanOrEqual(view.updatedAt!);
});

it("tells an empty answer, a failed first read and an unread list on a computer that is away apart", async () => {
  const empty = computer(() => page([], { total: 0 })).open();
  await waitFor(() => expect(empty.result.current.first?.total).toBe(0));
  expect(empty.result.current).toMatchObject({ loading: false, failure: null });
  empty.unmount();
  const failing = computer(() => { throw refused(500); }).open(undefined, { window: "workers", search: "a" });
  await waitFor(() => expect(failing.result.current.failure).toBe("first"));
  expect(failing.result.current.view).toMatchObject({ data: undefined, updatedAt: null });
  const away = computer();
  const { result } = away.open(accessOf(undefined, { online: false }), { window: "groups", search: "a" });
  expect(result.current).toMatchObject({ first: undefined, loading: false, failed: false });
  expect(away.read).not.toHaveBeenCalled();
});

it("keeps rows through a failed check and a failed page, and retries what failed", async () => {
  const { read, open } = computer();
  const { result } = open();
  await waitFor(() => expect(result.current.first).toBeDefined());
  const { updatedAt } = result.current.view;
  read.mockRejectedValueOnce(refused(503));
  act(() => result.current.restart());
  await waitFor(() => expect(result.current.failure).toBe("check"));
  expect(rows(result.current.pages)).toEqual([1, 2]);
  expect(result.current.view.updatedAt).toBe(updatedAt);
  act(() => result.current.retry());
  await waitFor(() => expect(result.current.failure).toBeNull());
  read.mockRejectedValueOnce(refused(503));
  act(() => result.current.next());
  await waitFor(() => expect(result.current.failure).toBe("next"));
  expect(rows(result.current.pages)).toEqual([1, 2]);
  act(() => result.current.retry());
  await waitFor(() => expect(rows(result.current.pages)).toEqual([1, 2, 3, 4]));
  expect(read.mock.lastCall![1].cursor).toBe("3");
});

it("stays readable while its computer is away, asks for nothing, and is checked once when it returns", async () => {
  const { read, open } = computer();
  const visit = new WorkVisit({ view: "history" });
  const { result, rerender } = open(accessOf(visit));
  await waitFor(() => expect(result.current.first).toBeDefined());
  rerender({ access: accessOf(visit, { online: false }), filter: HISTORY });
  act(() => { result.current.next(); result.current.restart(); });
  expect(rows(result.current.pages)).toEqual([1, 2]);
  expect(result.current).toMatchObject({ canPage: false, loading: false });
  expect(read).toHaveBeenCalledTimes(1);
  act(() => rereadWork(queryClient, "", 1));
  rerender({ access: accessOf(visit, { revision: "2" }), filter: HISTORY });
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
  expect(read).toHaveBeenCalledTimes(2);
});

it("checks again when a hidden page is shown", async () => {
  const { read, open } = computer();
  const { result } = open();
  await waitFor(() => expect(result.current.checking).toBe(false));
  act(() => void window.dispatchEvent(new Event("visibilitychange")));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
});

it("rebuilds an expired window once, around the row being read", async () => {
  const { read, open } = computer();
  const visit = new WorkVisit({ view: "history" });
  const { result } = open(accessOf(visit));
  await waitFor(() => expect(result.current.first).toBeDefined());
  visit.remember({ key: "worker:2", next: "worker:3", control: "", offset: 0 });
  read.mockRejectedValueOnce(refused(409));
  act(() => result.current.next());
  await waitFor(() => expect(rows(result.current.pages)).toEqual([2, 3, 4, 5]));
  expect(read.mock.calls.slice(2).map(([, query]) => query)).toEqual([{ window: "completed", around: "worker:2,worker:3" }, { window: "completed", cursor: "4" }]);
  read.mockRejectedValue(refused(409));
  act(() => result.current.next());
  await waitFor(() => expect(result.current.failed).toBe(true));
  expect(read).toHaveBeenCalledTimes(6);
  expect(rows(result.current.pages)).toEqual([2, 3, 4, 5]);
});

it("reports a refused filter as it is instead of asking again without a page address", async () => {
  const { read, open } = computer(() => { throw refused(400); });
  const { result } = open();
  await waitFor(() => expect(result.current).toMatchObject({ failure: "first", status: 400 }));
  expect(read).toHaveBeenCalledTimes(1);
});

it("keeps the old rows until it has read around a place the kept window does not hold", async () => {
  const { read, open } = computer();
  open().unmount();
  const first = open();
  await waitFor(() => expect(first.result.current.checking).toBe(false));
  first.unmount();
  const visit = new WorkVisit({ view: "history" });
  visit.remember({ key: "worker:21", control: "title", offset: 5 });
  const { result } = open(accessOf(visit));
  expect(result.current).toMatchObject({ placed: false });
  expect(rows(result.current.pages)).toEqual([1, 2]);
  await waitFor(() => expect(rows(result.current.pages)).toEqual([21, 22, 23, 24]));
  expect(result.current.placed).toBe(true);
  expect(read.mock.calls.slice(-2).map(([, { around, cursor }]) => around ?? cursor)).toEqual(["worker:21", "23"]);
  const { version } = result.current;
  read.mockClear();
  act(() => result.current.restart());
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(result.current.checking).toBe(false));
  expect(rows(result.current.pages)).toEqual([21, 22, 23, 24]);
  expect(result.current.version).toBe(version);
});

/** Rows from newest to oldest, two to a page, answered the way the server does. */
function newestFirst(count: number) {
  const list = { count, revision: 1 };
  const answer = ({ cursor, around }: WorkQuery) => {
    const known = around?.split(",").map((key) => list.count - Number(key.split(":")[1])).find((i) => i >= 0 && i < list.count);
    const from = cursor === undefined ? Math.max(0, (known ?? 0) - 1) : Number(cursor);
    const ids = [0, 1].map((i) => list.count - from - i).filter((id) => id > 0);
    return page(ids, { revision: list.revision, next: from + 2 < list.count ? String(from + 2) : null, previous: from > 0 ? String(Math.max(0, from - 2)) : null });
  };
  return { answer, revision: () => list.revision, finish: (n: number) => { list.count += n; list.revision++; } };
}

async function showPages(result: { readonly current: WorkResult }, count: number) {
  for (let shown = 1; shown <= count; shown++) {
    await waitFor(() => expect(result.current).toMatchObject({ canPage: true, checking: false, pages: { length: shown } }));
    if (shown < count) act(() => result.current.next());
  }
}

it.each([
  ["on return", { key: "worker:10", next: "worker:9" }, 9],
  ["with only a neighbour left in the window", { key: "worker:9", prev: "worker:10" }, 1],
])("finds the reader's row again when new work pushed it out of a window that was read again, %s", async (_name, anchor, finished) => {
  const work = newestFirst(10);
  const { read, open } = computer(work.answer);
  const visit = new WorkVisit({ view: "history" });
  const first = open(accessOf(visit));
  await waitFor(() => expect(rows(first.result.current.pages)).toEqual([10, 9]));
  visit.remember({ ...anchor, control: "", offset: -4 });
  first.unmount();
  work.finish(finished);
  read.mockClear();
  const { result } = open(accessOf(visit, { revision: "2" }));
  expect(rows(result.current.pages)).toEqual([10, 9]);
  await waitFor(() => expect(result.current.checking).toBe(false));
  expect(rows(result.current.pages).map((id) => `worker:${id}`)).toContain(anchor.key);
  expect(result.current.newer).toBe(true);
  expect(read.mock.calls.map(([, query]) => query.around)).toEqual([undefined, Object.values(anchor).join(","), undefined]);
  expect(result.current.pages).toHaveLength(2);
});

it("does not look for a row that left a list it holds completely, nor twice for one that is gone", async () => {
  const { read, open } = computer(() => page([1, 2]));
  const visit = new WorkVisit({ view: "history" });
  const { result } = open(accessOf(visit));
  await waitFor(() => expect(result.current.first).toBeDefined());
  visit.remember({ key: "worker:1", control: "", offset: 0 });
  read.mockImplementation(async () => page([3, 4], { revision: 2 }));
  act(() => result.current.restart());
  await waitFor(() => expect(rows(result.current.pages)).toEqual([3, 4]));
  expect(read).toHaveBeenCalledTimes(2);
  visit.remember({ key: "worker:3", control: "", offset: 0 });
  read.mockImplementation(async () => page([5, 6], { revision: 3, next: "2" }));
  act(() => result.current.restart());
  await waitFor(() => expect(rows(result.current.pages)).toEqual([5, 6]));
  expect(read).toHaveBeenCalledTimes(4);
});

/** Rows 20 to 13 on show, then enough new work to push all of them out of what a check reads again. */
async function readingWhileWorkArrives(place: number) {
  const work = newestFirst(20);
  const { read, open } = computer(work.answer);
  const visit = new WorkVisit({ view: "history" });
  const access = accessOf(visit);
  const { result } = open(access);
  await showPages(result, 4);
  const moveTo = (row: number) => visit.remember({ key: `worker:${row}`, next: `worker:${row - 1}`, prev: `worker:${row + 1}`, control: "", offset: -4 });
  moveTo(place);
  work.finish(20);
  /** Runs before the answer to each read that looks for the reader's place, counted from 1. */
  const during = (step: (lookup: number) => void, answer: Answer = work.answer) => {
    let lookup = 0;
    read.mockImplementation(async (_, query) => {
      if (query.around) lookup = Math.max(1, lookup + 1);
      else if (lookup > 0) lookup++;
      if (lookup > 0) { await Promise.resolve(); step(lookup); }
      return answer(query, 1);
    });
  };
  return { read, result, access, moveTo, during, answer: work.answer };
}

it.each<[string, Record<number, number>]>([
  ["the page around it", { 1: 13 }],
  ["the page below it", { 2: 13 }],
  ["the page around it, and again during the page below the new place", { 1: 13, 3: 20 }],
])("holds the row the reader moved on to during the read of %s", async (_name, moves) => {
  const { read, result, moveTo, during } = await readingWhileWorkArrives(20);
  during((lookup) => { if (moves[lookup]) moveTo(moves[lookup]); });
  read.mockClear();
  act(() => result.current.restart());
  await waitFor(() => expect(result.current).toMatchObject({ checking: false, first: { revision: 2 } }));
  const place = Object.values(moves).at(-1)!;
  expect(rows(result.current.pages)).toEqual([place + 1, place, place - 1, place - 2]);
  expect(result.current.failure).toBeNull();
});

it("keeps the rows on show when the reader moves on faster than their place is read, and stops asking", async () => {
  const { read, result, moveTo, during } = await readingWhileWorkArrives(20);
  const { pages, view } = result.current;
  during((lookup) => moveTo(lookup % 2 ? 13 : 20));
  read.mockClear();
  act(() => result.current.restart());
  await waitFor(() => expect(result.current).toMatchObject({ checking: false, failure: "check" }));
  await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
  expect(read.mock.calls.filter(([, query]) => query.around)).toHaveLength(6);
  expect(result.current.pages).toBe(pages);
  expect(result.current.view.updatedAt).toBe(view.updatedAt);
  during(() => {});
  act(() => result.current.retry());
  await waitFor(() => expect(result.current).toMatchObject({ checking: false, failure: null, first: { revision: 2 } }));
  expect(rows(result.current.pages)).toContain(20);
});

it("holds the row the reader moved on to while an expired window was rebuilt", async () => {
  const { read, result, moveTo, during } = await readingWhileWorkArrives(13);
  during((lookup) => { if (lookup === 1) moveTo(20); });
  read.mockRejectedValueOnce(refused(409));
  act(() => result.current.next());
  await waitFor(() => expect(result.current).toMatchObject({ checking: false, first: { revision: 2 } }));
  expect(rows(result.current.pages)).toContain(20);
  expect(result.current.failure).toBeNull();
});

it("holds the row the reader went back to when one more page would push it out of a full window", async () => {
  const work = newestFirst(40);
  const { read, open } = computer(work.answer);
  const visit = new WorkVisit({ view: "history" });
  const { result } = open(accessOf(visit));
  await showPages(result, COMPLETED_WORK_MAX_PAGES);
  const ninth = held();
  read.mockImplementationOnce(() => ninth.answer);
  act(() => result.current.next());
  await waitFor(() => expect(read.mock.lastCall![1].cursor).toBe("16"));
  visit.remember({ key: "worker:40", next: "worker:39", control: "", offset: 0 });
  await act(async () => ninth.resolve(work.answer({ window: "completed", cursor: "16" })));
  await waitFor(() => expect(result.current).toMatchObject({ checking: false, loading: false }));
  expect(rows(result.current.pages)).toContain(40);
});

it("goes to the top without asking again when the row the reader moved on to is gone together with its neighbours", async () => {
  const { read, result, moveTo, during, answer } = await readingWhileWorkArrives(20);
  during((lookup) => { if (lookup === 2) moveTo(13); }, (query) => answer(query.around?.startsWith("worker:13") ? HISTORY : query));
  read.mockClear();
  act(() => result.current.restart());
  await waitFor(() => expect(result.current).toMatchObject({ checking: false, failure: null, first: { revision: 2 } }));
  expect(rows(result.current.pages)).toEqual([40, 39]);
  expect(read.mock.calls.flatMap(([, query]) => query.around ?? [])).toEqual(["worker:20,worker:19,worker:21", "worker:13,worker:12,worker:14"]);
});

it.each([1, 2])("clears the rows when read %i of a moving reader's place is refused", async (lookup) => {
  const { result, access, moveTo, during } = await readingWhileWorkArrives(20);
  during((now) => { if (now < lookup) return; moveTo(13); throw refused(403); });
  act(() => result.current.restart());
  await waitFor(() => expect(access.revoke).toHaveBeenCalledWith(403));
  expect(result.current).toMatchObject({ pages: [], checking: false });
});

it("runs a page asked for during a check after that check", async () => {
  const { read, open } = computer();
  const { result } = open();
  await waitFor(() => expect(result.current.checking).toBe(false));
  const check = held();
  read.mockImplementationOnce(() => check.answer);
  act(() => result.current.restart());
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  act(() => result.current.next());
  expect(result.current.loading).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  read.mockImplementation(async (_, query) => page([30, 31], { revision: 2, next: "32", previous: query.cursor }));
  await act(async () => check.resolve(page([1, 2], { revision: 2, next: "30" })));
  await waitFor(() => expect(read.mock.lastCall![1].cursor).toBe("30"));
  read.mockClear();
  await waitFor(() => expect(result.current.loading).toBe(false));
  await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
  expect(rows(result.current.pages)).toEqual([1, 2, 30, 31]);
  expect(read.mock.calls.filter(([, query]) => query.cursor)).toEqual([]);
});

it("stops loading in the same step that shows the new page, so the reader's place is kept in that step too", async () => {
  const client = createClient(null);
  vi.spyOn(client, "fetchWorkPage").mockImplementation(async (_, query) => paged(query, 1));
  const steps: [number, boolean][] = [];
  const access = accessOf();
  const { result } = renderHook(() => {
    const list = useWorkPage(access, HISTORY);
    steps.push([list.pages.length, list.loading]);
    return list;
  }, { wrapper: ({ children }: { children: ReactNode }) => <DeviceScope client={client} server={makeSnapshot().server}>{children}</DeviceScope> });
  await waitFor(() => expect(result.current.canPage).toBe(true));
  act(() => result.current.next());
  await waitFor(() => expect(result.current.pages).toHaveLength(2));
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(steps.filter(([pages]) => pages === 2).every(([, loading]) => !loading)).toBe(true);
});

it("loads on when each new page asks for the next one", async () => {
  const client = createClient(null);
  vi.spyOn(client, "fetchWorkPage").mockImplementation(async (_, query) => paged(query, 1));
  const wrapper = ({ children }: { children: ReactNode }) => <DeviceScope client={client} server={makeSnapshot().server}>{children}</DeviceScope>;
  function Filler({ list }: { list: WorkResult }) {
    useEffect(() => { if (list.canPage && list.pages.length < 4) list.next(); }, [list]);
    return <output>{list.pages.length}</output>;
  }
  const access = accessOf();
  function Screen() { return <Filler list={useWorkPage(access, HISTORY)} />; }
  const { container } = render(<Screen />, { wrapper });
  await waitFor(() => expect(container.textContent).toBe("4"));
});

it("drops an answer asked for before work changed, reads once for a burst, and leaves other owners alone", async () => {
  const mine = computer();
  const list = mine.open();
  const remote = computer(paged, REMOTE);
  const same = remote.open();
  const other = computer((_, pmId) => page([5], { pmId }));
  const neighbour = other.open(accessOf(undefined, { pmId: 2 }));
  await waitFor(() => expect([list, same, neighbour].every(({ result }) => result.current.first && !result.current.checking)).toBe(true));
  const late = held();
  mine.read.mockImplementationOnce(() => late.answer);
  act(() => list.result.current.restart());
  await waitFor(() => expect(mine.read).toHaveBeenCalledTimes(2));
  mine.read.mockImplementation(async () => page([7, 8], { revision: 3 }));
  act(() => { for (let i = 0; i < 5; i++) rereadWork(queryClient, "", 1); });
  await act(async () => late.resolve(page([3, 4], { revision: 2 })));
  expect(rows(list.result.current.pages)).not.toEqual([3, 4]);
  await waitFor(() => expect(rows(list.result.current.pages)).toEqual([7, 8]));
  expect(mine.read).toHaveBeenCalledTimes(3);
  expect(remote.read).toHaveBeenCalledTimes(1);
  expect(other.read).toHaveBeenCalledTimes(1);
});

it("still moves on while changes keep arriving faster than answers", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { read, open } = computer();
    const { result } = open();
    await act(() => vi.advanceTimersByTimeAsync(10));
    let revision = 1;
    read.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(page([50 + revision], { revision })), 400)));
    for (let i = 0; i < 20; i++) {
      revision++;
      act(() => rereadWork(queryClient, "", 1));
      await act(() => vi.advanceTimersByTimeAsync(200));
    }
    expect(rows(result.current.pages)[0]).toBeGreaterThan(50);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(rows(result.current.pages)).toEqual([50 + revision]);
  } finally {
    vi.useRealTimers();
  }
});

it.each([401, 403])("clears every list of the project after %i, and nothing of another", async (status) => {
  const { read, open } = computer((query, pmId) => query.window === "groups" ? { ...page([], { pmId }), kind: "groups", items: [{ id: 4, name: "G" }] } as WorkPage : page([1, 2], { pmId }));
  const others = open(undefined, { window: "groups", search: "a" });
  const neighbour = open(accessOf(undefined, { pmId: 2 }));
  const access = accessOf();
  const { result } = open(access);
  await waitFor(() => expect([others.result.current.first, neighbour.result.current.first, result.current.first].every(Boolean)).toBe(true));
  read.mockRejectedValueOnce(refused(status));
  act(() => result.current.restart());
  await waitFor(() => expect(access.revoke).toHaveBeenCalledWith(status));
  expect(result.current.pages).toEqual([]);
  expect(others.result.current.pages).toEqual([]);
  expect(rows(neighbour.result.current.pages)).toEqual([1, 2]);
});

it("keeps rows when a computer in between refuses, and falls back when lists are not supported", async () => {
  const { read, open } = computer();
  const access = accessOf();
  const { result } = open(access);
  await waitFor(() => expect(result.current.first).toBeDefined());
  read.mockRejectedValueOnce(new ApiError(403, { code: "forbidden_peer", text: "Refused", raw: "" }));
  act(() => result.current.restart());
  await waitFor(() => expect(result.current.failure).toBe("check"));
  expect(rows(result.current.pages)).toEqual([1, 2]);
  expect(access.revoke).not.toHaveBeenCalled();
  read.mockRejectedValueOnce(refused(501));
  act(() => result.current.restart());
  await waitFor(() => expect(access.revoke).toHaveBeenCalledWith(501));
  expect(result.current.pages).toEqual([]);
});

const MEMBERS = (section: "active" | "history"): WorkQuery => ({ window: "members", groupId: 6, section });
const members = (section: string, ids: number[], revision: number) => page(ids, { kind: "members", section, revision, group: { id: 6, name: "Export" } });

it("can still pair both halves of a group when one is behind or fails", async () => {
  let revision = 1;
  const { read, open } = computer(({ section }) => members(section!, section === "active" ? [revision] : [10], revision));
  const active = open(undefined, MEMBERS("active"));
  const past = open(undefined, MEMBERS("history"));
  await waitFor(() => expect([active, past].every(({ result }) => result.current.first && !result.current.checking)).toBe(true));
  for (revision = 2; revision < 4; revision++) {
    act(() => active.result.current.restart());
    await waitFor(() => expect(active.result.current.first?.revision).toBe(revision));
  }
  expect(rows(active.result.current.at(1)!.pages)).toEqual([1]);
  expect(active.result.current.at(1)).toMatchObject({ more: false, newer: false });
  expect(active.result.current.at(2)).toBeNull();
  active.unmount();
  read.mockImplementation(() => held().answer);
  expect(rows(open(undefined, MEMBERS("active")).result.current.at(1)!.pages)).toEqual([1]);
});

it("keeps showing the last common pair of a group while both halves moved on apart, until a newer pair is complete", async () => {
  const at = { active: 1, history: 1 };
  const { read, open } = computer(({ section }) => members(section!, [section === "active" ? at.active : 10 + at.history], at[section!]));
  const visit = new WorkVisit({ view: "group", groupId: 6 });
  const active = open(accessOf(visit), MEMBERS("active"));
  const past = open(accessOf(visit), MEMBERS("history"));
  const shown = () => { const pair = samePair(active.result.current, past.result.current); return pair && [rows(pair.active.pages), rows(pair.history.pages)]; };
  const move = async (half: typeof active, section: "active" | "history", revision: number) => {
    at[section] = revision;
    act(() => half.result.current.restart());
    await waitFor(() => expect(half.result.current.first?.revision).toBe(revision));
  };
  await waitFor(() => expect(shown()).toEqual([[1], [11]]));
  await move(active, "active", 2);
  await move(past, "history", 3);
  expect(shown()).toEqual([[1], [11]]);
  read.mockRejectedValueOnce(refused(503));
  act(() => active.result.current.restart());
  await waitFor(() => expect(active.result.current.failure).toBe("check"));
  expect(shown()).toEqual([[1], [11]]);
  for (const [half, section] of [[active, "active"], [past, "history"]] as const) half.rerender({ access: accessOf(visit, { online: false }), filter: MEMBERS(section) });
  expect(shown()).toEqual([[1], [11]]);
  for (const [half, section] of [[active, "active"], [past, "history"]] as const) half.rerender({ access: accessOf(visit), filter: MEMBERS(section) });
  await waitFor(() => expect([active, past].some(({ result }) => result.current.checking)).toBe(false));
  await move(active, "active", 3);
  expect(shown()).toEqual([[3], [13]]);
  await move(past, "history", 4);
  expect(shown()).toEqual([[3], [13]]);
  read.mockRejectedValueOnce(refused(403));
  act(() => active.result.current.restart());
  await waitFor(() => expect(active.result.current.revisions).toEqual([]));
  expect(past.result.current.revisions).toEqual([]);
  expect(shown()).toBeNull();
});

/** History has read newer rows, which wait for Active, while the reader moves within the older pair still on show. */
async function readingOneHalf() {
  const work = newestFirst(20);
  const answer = (query: WorkQuery) => ({ ...(query.section === "history" ? work.answer(query) : page([99], { revision: work.revision() })),
    kind: "members", section: query.section, group: { id: 6, name: "Export" } }) as WorkPage;
  const { read, open } = computer(answer);
  const visit = new WorkVisit({ view: "group", groupId: 6 });
  const access = accessOf(visit);
  const active = open(access, MEMBERS("active"));
  const past = open(access, MEMBERS("history"));
  await waitFor(() => expect(active.result.current.first).toBeDefined());
  await showPages(past.result, 4);
  visit.remember({ key: "worker:20", control: "", offset: 0 });
  work.finish(20);
  const late = held();
  read.mockImplementation(async (_, query) => (query.section === "active" ? late.answer : answer(query)));
  act(() => { active.result.current.restart(); past.result.current.restart(); });
  await waitFor(() => expect(past.result.current).toMatchObject({ checking: false, first: { revision: 2 } }));
  const shown = () => rows(samePair(active.result.current, past.result.current)!.history.pages);
  expect(shown()).toEqual([20, 19, 18, 17, 16, 15, 14, 13]);
  visit.remember({ key: "worker:13", control: "", offset: 0 });
  return { read, active, past, access, shown, answerActive: () => act(async () => late.resolve(answer({ section: "active" }))) };
}

it("holds the row the reader moved on to while one half of a group waited for the other", async () => {
  const { active, past: { result }, shown, answerActive } = await readingOneHalf();
  await answerActive();
  await waitFor(() => expect(samePair(active.result.current, result.current)!.active.first!.revision).toBe(2));
  expect(shown()).toContain(13);
});

it("clears both halves of a group when looking for the reader's row in the other one is refused", async () => {
  const { active, past, access, answerActive, read } = await readingOneHalf();
  read.mockRejectedValue(refused(403));
  await answerActive();
  await waitFor(() => expect(access.revoke).toHaveBeenCalledWith(403));
  expect([active, past].map(({ result }) => result.current.revisions)).toEqual([[], []]);
});

it("keeps a common pair when both halves of a group answer at the same moment", async () => {
  const { read, open } = computer(({ section }) => members(section!, [1], 1));
  const active = open(undefined, MEMBERS("active"));
  const past = open(undefined, MEMBERS("history"));
  await waitFor(() => expect([active, past].every(({ result }) => result.current.first && !result.current.checking)).toBe(true));
  for (const [a, h] of [[2, 3], [5, 4], [5, 6], [8, 7]] as const) {
    const first = held();
    const second = held();
    read.mockImplementation((_, { section }) => (section === "active" ? first.answer : second.answer));
    act(() => { active.result.current.restart(); past.result.current.restart(); });
    await act(async () => { first.resolve(members("active", [a], a)); second.resolve(members("history", [h], h)); });
    await waitFor(() => expect([active.result.current.first?.revision, past.result.current.first?.revision]).toEqual([a, h]));
    expect(samePair(active.result.current, past.result.current)).not.toBeNull();
  }
});

const REPORT: WorkTarget = { view: "original", groupId: 6, workerId: 8, messageId: 77 };
const original: Answer = ({ cursor }) => page([], { kind: "original", group: { id: 6, name: "Export" }, next: cursor === "3" ? null : String(Number(cursor ?? 0) + 1),
  items: [{ messageId: 77, workerId: 8, pmConversationId: 3, text: `part ${cursor ?? 0}` }] });

it("never shows a report from an earlier visit, and reads every open part again", async () => {
  const { read, open } = computer(original);
  const visit = new WorkVisit(REPORT);
  const filter: WorkQuery = { groupId: 6, messageId: 77 };
  const { result, unmount, rerender } = open(accessOf(visit), filter);
  await waitFor(() => expect(result.current.pages).toHaveLength(1));
  act(() => result.current.next());
  await waitFor(() => expect(result.current.pages).toHaveLength(2));
  rerender({ access: accessOf(visit, { online: false }), filter });
  act(() => result.current.next());
  expect(result.current.pages).toHaveLength(2);
  expect(read).toHaveBeenCalledTimes(2);
  unmount();
  read.mockClear();
  const again = open(accessOf(visit, { pageId: "back" }), filter);
  expect(again.result.current.pages).toEqual([]);
  await waitFor(() => expect(again.result.current.pages).toHaveLength(2));
  expect(read.mock.calls.map(([, query]) => query.cursor)).toEqual([undefined, "1"]);
  again.unmount();
  read.mockRejectedValueOnce(refused(403));
  const access = accessOf(visit, { pageId: "refused" });
  const gone = open(access, filter);
  await waitFor(() => expect(access.revoke).toHaveBeenCalledWith(403));
  expect(gone.result.current.pages).toEqual([]);
});

it("starts a report over when its saved place expired with the server", async () => {
  const { read, open } = computer(({ cursor }) => { if (cursor === "old") throw refused(400); return original({ cursor }, 1); });
  const visit = new WorkVisit(REPORT);
  visit.rememberOriginal(["old", "older"]);
  const { result } = open(accessOf(visit), { groupId: 6, messageId: 77 });
  await waitFor(() => expect(result.current.pages).toHaveLength(1));
  expect(read.mock.calls.map(([, query]) => query.cursor)).toEqual(["old", undefined]);
  expect(visit.original).toEqual({ cursor: null, count: 1 });
});

it("refuses an answer of another kind", async () => {
  const { open } = computer(() => page([], { kind: "groups" }));
  const { result } = open();
  await waitFor(() => expect(result.current.failure).toBe("first"));
});

const idle: WorkQuery = { window: "idle" };
function holding(revision: number) {
  const visit = new WorkVisit({ view: "overview" });
  visit.remember({ key: "group:1", next: "group:22", offset: 41, control: "title",
    heldGroup: { id: 1, name: "Old", index: 0, revision, status: "open" } });
  return visit;
}

function idlePage(revision: number, around?: string): WorkPage {
  const tail = around === "group:1";
  const items = Array.from({ length: 20 }, (_, i) => ({ id: (tail ? 20 : 22) - i, name: "Group " + i }));
  return { kind: "groups", pmId: 1, revision, items, previous: tail ? "newer" : null, next: tail ? null : "older" };
}

it("checks a newer HTTP page against the held group before replacing the visible window", async () => {
  const visit = holding(7);
  let revision = 7;
  const { open, read } = computer(({ around }) => idlePage(revision, around));
  const { result } = open(accessOf(visit, { idleRevision: 7 }), idle);
  await waitFor(() => expect(result.current.first?.revision).toBe(7));
  expect(read.mock.calls.map(([, q]) => q.around)).toEqual([undefined]);
  revision++;
  act(() => result.current.restart());
  await waitFor(() => expect(result.current.first?.revision).toBe(8));
  expect(read.mock.calls.map(([, q]) => q.around)).toEqual([undefined, undefined, "group:1"]);
  expect(result.current.first?.items[0]).toMatchObject({ id: 22 });
  expect(visit.anchor?.heldGroup).toMatchObject({ id: 1, name: "Group 19", revision: 8 });
});

it.each([false, true])("restores an older visit after another visit advanced the project (cache removed %s)", async removed => {
  const visit = holding(7);
  const { open, read } = computer(({ around }) => idlePage(8, around));
  const second = open(accessOf(new WorkVisit({ view: "overview" }), { idleRevision: 8 }), idle);
  await waitFor(() => expect(second.result.current.first?.revision).toBe(8));
  second.unmount();
  const key = ["work", "", 1, idle];
  expect(queryClient.getQueryData(key)).toBeDefined();
  if (removed) {
    for (let i = 0; i <= OFFSCREEN_READS_MAX; i++) queryClient.setQueryData(["work", "", 1, { window: "groups", search: String(i) }], [i]);
    expect(queryClient.getQueryData(key)).toBeUndefined();
  }
  const { result } = open(accessOf(visit, { idleRevision: 8 }), idle);
  expect(result.current.placed).toBe(false);
  await waitFor(() => expect(result.current.placed).toBe(true));
  expect(result.current.first?.items).toContainEqual(expect.objectContaining({ id: 1 }));
  expect(read.mock.calls.map(([, q]) => q.around)).toEqual([undefined, "group:1"]);
});

it("does not hand a returning group to a neighbor on a failed lookup, but accepts a confirmed removal", async () => {
  const visit = holding(7);
  const { open, read } = computer(() => idlePage(8));
  read.mockRejectedValueOnce(refused(503));
  const { result } = open(accessOf(visit, { idleRevision: 8 }), idle);
  await waitFor(() => expect(result.current.failed).toBe(true));
  expect(result.current.placed).toBe(false);
  act(() => result.current.retry());
  await waitFor(() => expect(result.current.placed).toBe(true));
  expect(read.mock.calls.map(([, q]) => q.around)).toEqual(["group:1", "group:1"]);
  expect(result.current.first?.items).not.toContainEqual(expect.objectContaining({ id: 1 }));
});
