import { QueryClient } from "@tanstack/react-query";
import { expect, it, onTestFinished } from "vitest";
import { TASK_GROUP_PAGE_SIZE, type IdleGroupChange } from "../shared/index.ts";
import { changeIdleWindow, reconcileIdleWindows, updateIdleWindows } from "./idle-window.ts";
import { LOCAL_DEVICE } from "./devices.ts";
import { initialState, reducer } from "./state.ts";
import { makeConvSnapshot, makePm, makeSnapshot, makeWorkerConversation } from "./test-utils.ts";
import { WorkVisit } from "./work-visit.ts";
import { misses, storeWork, type WorkWindow } from "./work-read.ts";
import { homeLines } from "./next/workbench/work/group-order.ts";

const key = ["work", LOCAL_DEVICE, 1, { window: "idle" }] as const;
const group = (id: number) => ({ id, name: "Group " + id });
const close = (id: number, revision: number): IdleGroupChange => ({ ...group(id), revision, status: "closed" });
const cache = () => {
  const qc = new QueryClient();
  onTestFinished(() => qc.clear());
  const original: WorkWindow = {
    checkedAt: Date.now(), version: "old", pageParams: [null, "second"],
    pages: [[4, 3], [2, 1]].map((items, i) => ({ kind: "groups", pmId: 1, items: items.map(group), revision: 4, next: i ? null : "second" })),
  };
  qc.setQueryData(key, original);
  const read = () => qc.getQueryData<WorkWindow>(key);
  const ids = () => homeLines([], false, read()?.pages).map(line => line.key);
  return { qc, read, ids, original };
};

it("removes a closed group from parked pages even after 400 unrelated changes, a failed refresh and a late reply", async () => {
  const { qc, read, ids, original } = cache();
  const other = ["work", "remote", 1, { window: "idle" }];
  qc.setQueryData(other, original);
  const update = (g: IdleGroupChange) => updateIdleWindows(qc, LOCAL_DEVICE, 1, [g], initialState);
  expect(ids()).toContain("group:1");
  let reply!: (value: WorkWindow) => void;
  const stale = new Promise<WorkWindow>(resolve => { reply = resolve; });
  const late = qc.fetchQuery({ queryKey: key, queryFn: () => stale, staleTime: 0 }).catch(() => undefined);
  update(close(1, 5));
  reply(original);
  await late;
  expect(ids()).not.toContain("group:1");
  expect(storeWork(qc, key, read(), original)).toBe(read());
  await expect(qc.fetchQuery({ queryKey: key, queryFn: () => Promise.reject(new Error("offline")), retry: false })).rejects.toThrow("offline");
  for (let n = 1; n <= 400; n++) {
    update(close(10 + n, 5 + n));
    if (n >= 399) expect(ids()).toEqual(["group:4", "group:3", "group:2"]);
  }
  expect(qc.getQueryData(other)).toEqual(original);
  expect(qc.getQueryState(key)?.status).toBe("error");
  expect(read()?.pages).toHaveLength(2);
});

it("drops unconfirmed pages on one missed update and never reuses them on another change", () => {
  const { qc, read, ids } = cache();
  const sync = (version: number) => reconcileIdleWindows(qc, LOCAL_DEVICE, makeSnapshot({ openGroupPmIds: [1], idleRevisions: { 1: version } }), makeSnapshot());
  updateIdleWindows(qc, LOCAL_DEVICE, 1, [close(1, 5)], initialState);
  sync(5);
  expect(ids()).toEqual(["group:4", "group:3", "group:2"]);
  sync(6);
  expect(read()).toBeUndefined();
  updateIdleWindows(qc, LOCAL_DEVICE, 1, [close(8, 7)], initialState);
  expect(read()).toBeUndefined();
});

it("holds only the selected live row across a cold read and drops it on a snapshot gap", () => {
  const qc = new QueryClient();
  onTestFinished(() => qc.clear());
  const visit = new WorkVisit({ view: "overview" });
  qc.getQueryCache().build(qc, { queryKey: key, meta: { visit } });
  const view = makeConvSnapshot([], { conversation: makeWorkerConversation(), workerId: 1 });
  const snapshot = makeSnapshot({ conversations: [{ ...view, taskGroup: group(1) }] });
  const state = reducer(initialState, { type: "loaded", snapshot });
  const end = { ...group(1), revision: 7, status: "open" as const };
  const anchor = { key: "group:1", next: "group:21", control: "title", offset: 0 };
  const items = Array.from({ length: TASK_GROUP_PAGE_SIZE }, (_, i) => group(21 - i));
  const page = { kind: "groups" as const, items, pmId: 1, next: "older", revision: 7 };
  visit.remember(anchor);
  expect(misses({ window: "idle" }, { visit, idleRevision: 7 }, [page])).toBe(true);
  updateIdleWindows(qc, LOCAL_DEVICE, 1, [end], state);
  expect(misses({ window: "idle" }, { visit, idleRevision: 7 }, [page])).toBe(false);
  expect(homeLines([], false, [page], visit.anchor?.heldGroup)[0]?.key).toBe(anchor.key);
  reconcileIdleWindows(qc, LOCAL_DEVICE, makeSnapshot({ idleRevisions: { 1: 8 } }), state);
  expect(visit.anchor?.heldGroup).toBeUndefined();
  expect(misses({ window: "idle" }, { visit, idleRevision: 7 }, [page])).toBe(true);
});

it.each([
  ["older", [makePm()], 6, true],
  ["equal", [makePm()], 7, true],
  ["newer", [makePm()], 8, false],
  ["missing PM", [], 6, false],
  ["replaced PM", [makePm({ createdAt: 2000 })], 6, false],
  ["missing revision", [makePm()], undefined, false],
] as const)("reconciles a verified group and its page together on a %s snapshot", (_, pms, revision, keep) => {
  const qc = new QueryClient();
  onTestFinished(() => qc.clear());
  const visit = new WorkVisit({ view: "overview" });
  visit.remember({ key: "group:1", control: "title", offset: 0,
    heldGroup: { ...group(1), revision: 7, index: 0, status: "open" } });
  qc.getQueryCache().build(qc, { queryKey: key, meta: { visit } });
  qc.setQueryData(key, { pages: [{ kind: "groups", revision: 7, items: [group(2)] }], pageParams: [null] });
  const snapshot = makeSnapshot({ pms: [...pms], idleRevisions: revision === undefined ? {} : { 1: revision } });
  reconcileIdleWindows(qc, LOCAL_DEVICE, snapshot, makeSnapshot());
  expect(!!visit.anchor?.heldGroup).toBe(keep);
  expect(!!qc.getQueryData(key)).toBe(keep);
});

it("changes only represented rows in a full window, including at page boundaries", () => {
  const pages = Array.from({ length: 8 }, (_, i) => ({
    kind: "groups" as const, pmId: 1, revision: 5, next: String(i + 1),
    items: Array.from({ length: TASK_GROUP_PAGE_SIZE }, (_, j) => group(161 - i * TASK_GROUP_PAGE_SIZE - j)),
  }));
  const full = { pages, version: "old", checkedAt: 0, pageParams: pages.map(p => p.next) };
  const open = { ...group(1), revision: 6, status: "open" as const };
  const changed = changeIdleWindow(full, [open])!;
  expect(changed.pages).toEqual(pages.map(page => ({ ...page, revision: 6 })));
  const closed = changeIdleWindow(changed, [close(142, 7)])!;
  expect(homeLines([], false, closed.pages)).toEqual(homeLines([], false, pages).filter(line => line.key !== "group:142"));
  expect(changeIdleWindow(closed, [open])).toBe(closed);
});
