import { QueryClient } from "@tanstack/react-query";
import { expect, it, onTestFinished } from "vitest";
import { TASK_GROUP_PAGE_SIZE, type IdleGroupChange } from "../shared/index.ts";
import { changeIdleWindow, reconcileIdleWindows, updateIdleWindows } from "./idle-window.ts";
import { LOCAL_DEVICE } from "./devices.ts";
import { initialState } from "./state.ts";
import { makeSnapshot } from "./test-utils.ts";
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
  const sync = (version: number) => reconcileIdleWindows(qc, LOCAL_DEVICE, makeSnapshot({ openGroupPmIds: [1], idleRevisions: { 1: version } }));
  updateIdleWindows(qc, LOCAL_DEVICE, 1, [close(1, 5)], initialState);
  sync(5);
  expect(ids()).toEqual(["group:4", "group:3", "group:2"]);
  sync(6);
  expect(read()).toBeUndefined();
  updateIdleWindows(qc, LOCAL_DEVICE, 1, [close(8, 7)], initialState);
  expect(read()).toBeUndefined();
});

it("keeps the previously live row even on a cold read and requires its own range", () => {
  const end = { ...group(1), revision: 7, status: "open" as const };
  const cold = changeIdleWindow(undefined, 1, [end], new Set([1]))!;
  const anchor = { key: "group:1", next: "group:21", control: "title", offset: 0 };
  const items = Array.from({ length: TASK_GROUP_PAGE_SIZE }, (_, i) => group(21 - i));
  expect(misses({ window: "idle" }, anchor, [{ kind: "groups", items, pmId: 1, next: "older", revision: 7 }])).toBe(true);
  expect(misses({ window: "idle" }, anchor, cold.pages)).toBe(false);
  const closed = changeIdleWindow(cold, 1, [close(1, 8)], new Set())!;
  expect(changeIdleWindow(closed, 1, [end], new Set([1]))).toBe(closed);
  expect(closed.pages[0]?.items).toEqual([]);
});
