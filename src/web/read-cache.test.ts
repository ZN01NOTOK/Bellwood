import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ApiError } from "./client.ts";
import { LOCAL_DEVICE } from "./devices.ts";
import { EMPTY_READ_RETRY_MS, OFFSCREEN_READS_MAX, OFFSCREEN_READS_MAX_BYTES, OFFSCREEN_READ_TTL_MS, READ_REMOVALS_MAX } from "./limits.ts";
import { memoryEnvQueryKey } from "./worker-roles-model.ts";
import { onReadScopeRemoved, retainedRead, scopeCovers, type ReadScope } from "./data-view.ts";
import { endsAccess, manageReads, rereadActiveWork } from "./read-cache.ts";
import { holdRead, revokeReadScope } from "./read-scope.ts";
import { OSAKA, TOKYO } from "./test-reads.ts";

/** lru-cache purges one millisecond after an entry's time is up. */
const PURGE_LAG_MS = 1;

const refusal = (status: number, code: string | null = null) => new ApiError(status, { code, text: "no", raw: "" } as never);

function managed() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const release = manageReads(qc);
  onTestFinished(() => {
    release();
    qc.clear();
  });
  const keyOf = (n: number, device: string = TOKYO) => ["completed-work", device, n] as const;
  const visit = (queryKey: readonly unknown[], read: () => unknown, retention: object = retainedRead()) => {
    const observer = new QueryObserver(qc, { queryKey, queryFn: async () => read(), ...retention });
    return { observer, leave: observer.subscribe(() => {}) };
  };
  const settle = () => vi.advanceTimersByTimeAsync(0);
  /** Opens a page, waits for its content and leaves it. */
  const pass = async (queryKey: readonly unknown[], read: () => unknown, retention?: object) => {
    const { leave } = visit(queryKey, read, retention);
    await settle();
    leave();
  };
  return { qc, keyOf, visit, settle, pass };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("content kept after its screen closes", () => {
  it("keeps the most recent windows and never drops one that is on screen", async () => {
    const { qc, keyOf, visit, settle, pass } = managed();
    visit(keyOf(0), () => ["on screen"]);
    await settle();
    for (let n = 1; n <= OFFSCREEN_READS_MAX + 2; n++) await pass(keyOf(n), () => [n]);
    expect(qc.getQueryData(keyOf(0))).toEqual(["on screen"]);
    expect([1, 2, 3].map((n) => qc.getQueryData(keyOf(n)))).toEqual([undefined, undefined, [3]]);
    expect(qc.getQueryCache().getAll()).toHaveLength(OFFSCREEN_READS_MAX + 1);
  });

  it("stays inside the byte budget, and drops a window that alone exceeds it as soon as it closes", async () => {
    const { qc, keyOf, visit, settle, pass } = managed();
    const text = (bytes: number) => ["x".repeat(bytes)];
    await pass(keyOf(1), () => text(OFFSCREEN_READS_MAX_BYTES * 0.6));
    await pass(keyOf(2), () => text(OFFSCREEN_READS_MAX_BYTES * 0.6));
    expect([1, 2].map((n) => qc.getQueryData(keyOf(n)) !== undefined)).toEqual([false, true]);

    const big = visit(keyOf(3), () => text(OFFSCREEN_READS_MAX_BYTES + 1));
    await settle();
    expect(big.observer.getCurrentResult().data).toBeDefined();
    big.leave();
    expect([2, 3].map((n) => qc.getQueryData(keyOf(n)) !== undefined)).toEqual([true, false]);
  });

  it("keeps a list for half an hour, and an empty or failed read only for the short retry pause", async () => {
    const { qc, keyOf, pass } = managed();
    await pass(keyOf(1), () => ["work"]);
    await pass(keyOf(2), () => []);
    await pass(keyOf(3), () => null);
    await pass(keyOf(4), () => { throw refusal(503); });
    const kept = () => [1, 2, 3, 4].map((n) => qc.getQueryCache().find({ queryKey: keyOf(n) }) !== undefined);
    await vi.advanceTimersByTimeAsync(EMPTY_READ_RETRY_MS - 1);
    expect(kept()).toEqual([true, true, true, true]);
    await vi.advanceTimersByTimeAsync(1 + PURGE_LAG_MS);
    expect(kept()).toEqual([true, false, false, false]);
    await vi.advanceTimersByTimeAsync(OFFSCREEN_READ_TTL_MS - EMPTY_READ_RETRY_MS - PURGE_LAG_MS - 1);
    expect(kept()[0]).toBe(true);
    await vi.advanceTimersByTimeAsync(1 + PURGE_LAG_MS);
    expect(kept()[0]).toBe(false);
  });

  it("does not extend a list's life when a background check fails", async () => {
    const { qc, keyOf, pass } = managed();
    await pass(keyOf(1), () => ["work"]);
    await vi.advanceTimersByTimeAsync(OFFSCREEN_READ_TTL_MS / 2);
    await qc.fetchQuery({ queryKey: keyOf(1), queryFn: () => Promise.reject(refusal(503)), ...retainedRead() }).catch(() => {});
    expect(qc.getQueryData(keyOf(1))).toEqual(["work"]);
    await vi.advanceTimersByTimeAsync(OFFSCREEN_READ_TTL_MS / 2 + PURGE_LAG_MS);
    expect(qc.getQueryData(keyOf(1))).toBeUndefined();
  });

  it("forgets keys and passwords as soon as their editor closes", async () => {
    const { qc, visit, settle } = managed();
    const key = memoryEnvQueryKey(TOKYO, { kind: "pm", pmId: 1 });
    const editor = visit(key, () => ({ env: "TOKEN=secret" }), {});
    const second = visit(key, () => ({ env: "TOKEN=secret" }), {});
    await settle();
    editor.leave();
    expect(qc.getQueryData(key)).toEqual({ env: "TOKEN=secret" });
    second.leave();
    expect(qc.getQueryData(key)).toBeUndefined();
  });
});

describe("what counts as losing access", () => {
  it.each([
    [refusal(401, "unauthorized"), true],
    [refusal(403, "forbidden"), true],
    [refusal(0, "access_revoked"), true],
    [refusal(403, "forbidden_peer"), false],
    [refusal(404), false],
    [refusal(501), false],
    [refusal(429), false],
    [refusal(502, "device_offline"), false],
    [refusal(0, "timeout"), false],
    [new DOMException("Aborted", "AbortError"), false],
  ])("%s -> %s", (error, expected) => {
    expect(endsAccess(error)).toBe(expected);
  });

  it.each([404, 501])("clears only the resource that answered %i", async (status) => {
    const { qc, keyOf, visit, settle } = managed();
    const removed = vi.fn();
    onTestFinished(onReadScopeRemoved(removed));
    let answer: () => unknown = () => ["work"];
    const page = visit(keyOf(1), () => answer());
    visit(keyOf(2), () => ["other"]);
    await settle();
    const other = qc.getQueryData(keyOf(2));
    answer = () => { throw refusal(status); };
    await page.observer.refetch();
    expect(page.observer.getCurrentResult().data).toBeUndefined();
    expect(qc.getQueryData(keyOf(2))).toBe(other);
    expect(removed).not.toHaveBeenCalled();
  });
});

describe("project and account scopes", () => {
  const project = (pmId: number): ReadScope => ({ kind: "project", device: TOKYO, pmId, projectIds: [pmId], conversationIds: [pmId * 10] });

  it("empties a removed project on screen in the same tick, without asking for it again", async () => {
    const { qc, keyOf, visit, settle } = managed();
    const read = vi.fn(() => ["work"]);
    const page = visit(keyOf(1), read);
    const asked = visit(["ask-history", TOKYO, 10], () => ["question"]);
    visit(keyOf(2), () => ["other"]);
    visit(keyOf(1, OSAKA), () => ["osaka"]);
    await settle();
    const untouched = [keyOf(2), keyOf(1, OSAKA)].map((key) => qc.getQueryData(key));
    revokeReadScope(project(1));
    expect(page.observer.getCurrentResult().data).toBeUndefined();
    expect(asked.observer.getCurrentResult().data).toBeUndefined();
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    [keyOf(2), keyOf(1, OSAKA)].forEach((key, i) => expect(qc.getQueryData(key)).toBe(untouched[i]));
  });

  it("empties a list that mixes projects and reads it again without the removed one", async () => {
    const { visit, settle } = managed();
    let projects = ["one", "two"];
    const page = visit(["resources", TOKYO], () => projects, {});
    await settle();
    projects = ["two"];
    revokeReadScope(project(1));
    expect(page.observer.getCurrentResult().data).toBeUndefined();
    await settle();
    expect(page.observer.getCurrentResult().data).toEqual(["two"]);
  });

  it("clears every remote and the Feishu groups when the account changes, and keeps local projects", async () => {
    const { qc, keyOf, pass } = managed();
    for (const key of [keyOf(1), keyOf(1, LOCAL_DEVICE), ["feishu-status", LOCAL_DEVICE]]) await pass(key, () => ["kept"]);
    revokeReadScope({ kind: "account" });
    expect([keyOf(1), keyOf(1, LOCAL_DEVICE), ["feishu-status", LOCAL_DEVICE]].map((key) => qc.getQueryData(key))).toEqual([undefined, ["kept"], undefined]);
  });

  it("reads active work again after a project is archived, and keeps its finished work", async () => {
    const { qc, keyOf, visit, settle } = managed();
    let work = ["running"];
    const active = visit(["work", TOKYO, 1], () => work);
    visit(["work", TOKYO, 2], () => ["other"]);
    visit(keyOf(1), () => ["finished"]);
    await settle();
    const [other, finished] = [qc.getQueryData(["work", TOKYO, 2]), qc.getQueryData(keyOf(1))];
    work = [];
    rereadActiveWork(qc, TOKYO, 1);
    expect(active.observer.getCurrentResult().data).toBeUndefined();
    await settle();
    expect(active.observer.getCurrentResult().data).toEqual([]);
    expect(qc.getQueryData(["work", TOKYO, 2])).toBe(other);
    expect(qc.getQueryData(keyOf(1))).toBe(finished);
  });
});

it("tells a screen whether what it holds itself is covered by a lost scope", () => {
  const mine = { device: TOKYO, pmId: 1, conversationId: 10 };
  const lost: ReadScope[] = [
    { kind: "session" },
    { kind: "account" },
    { kind: "device", device: TOKYO },
    { kind: "device", device: OSAKA },
    { kind: "project", device: TOKYO, pmId: 1, projectIds: [], conversationIds: [] },
    { kind: "project", device: TOKYO, pmId: 2, projectIds: [], conversationIds: [] },
    { kind: "conversation", device: TOKYO, pmId: 1, conversationId: 10 },
    { kind: "conversation", device: TOKYO, pmId: 1, conversationId: 11 },
  ];
  expect(lost.map((scope) => scopeCovers(scope, mine))).toEqual([true, true, true, false, true, false, true, false]);
  expect(lost.map((scope) => scopeCovers(scope, { device: LOCAL_DEVICE, pmId: 1 }))).toEqual([true, false, false, false, false, false, false, false]);
});

it("ends a request with its conversation, also when more were cleaned up since than are remembered", () => {
  const purge = (conversationId: number) => revokeReadScope({ kind: "conversation", device: TOKYO, pmId: 1, conversationId });
  const inConversation = (conversationId: number) => holdRead({ device: TOKYO, conversationId });
  const [first, other, wholeComputer] = [inConversation(1), inConversation(2), holdRead({ device: TOKYO })];
  purge(1);
  expect([first(), other(), wholeComputer()]).toEqual([false, true, true]);
  for (let id = 10; id < 10 + READ_REMOVALS_MAX; id++) purge(id);
  expect(first()).toBe(false);
  expect(wholeComputer()).toBe(true);
  const [again, unrelated] = [inConversation(1), inConversation(3)];
  purge(5);
  expect([again(), unrelated()]).toEqual([true, true]);
});

it("drops the empty record of a refused read as soon as its page closes", async () => {
  const { qc, keyOf, visit, settle } = managed();
  const page = visit(keyOf(1), () => { throw refusal(403, "forbidden"); }, {});
  await settle();
  expect(page.observer.getCurrentResult().status).toBe("error");
  page.leave();
  expect(qc.getQueryCache().find({ queryKey: keyOf(1) })).toBeUndefined();
});
