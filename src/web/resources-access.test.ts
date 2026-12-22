import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { HeldResourceItem, ResourcesSnapshot } from "../shared/index.ts";
import { LOCAL_DEVICE } from "./devices.ts";
import { manageReads } from "./read-cache.ts";
import { revokeReadScope } from "./read-scope.ts";
import { RESOURCES_QUERY_KEY, useResourcesModel } from "./resources-model.ts";
import { TOKYO } from "./test-reads.ts";
import { FakeApi, makeSnapshot } from "./test-utils.ts";

const worktree = (projectId: number, keptAt: number | null = null) =>
  ({ kind: "worktree", targetKey: `w${projectId}`, reason: "uncommitted_changes", label: `#${projectId}`, projectId, projectName: `project ${projectId}`, bytes: 1, detectedAt: 1, samplePaths: [], keptAt, workerId: projectId, branch: "b", worktreePath: `/work/${projectId}`, dirtyCount: 1 }) as unknown as HeldResourceItem;
const snapshot = (scannedAt: number, held: HeldResourceItem[]): ResourcesSnapshot =>
  ({ scannedAt, database: { fileBytes: 1, walBytes: 0, freelistBytes: 0, dbstatAvailable: true, tables: [] }, directories: [], branches: [], processes: { trackedCount: 0, leakedCount: 0 }, held, heldTruncated: false, totalDiskBytes: 1, attentionCount: held.length }) as unknown as ResourcesSnapshot;
const cleaned = (next: ResourcesSnapshot) => ({ snapshot: next, purgedDbRows: 0, reclaimedDbPages: 0, removedFiles: 4, removedWorktrees: 0, removedBranches: 0, removedTempDirs: 0, reapedProcesses: 0 });
const removed = (projectId: number, device = LOCAL_DEVICE) => ({ kind: "project", device, pmId: projectId, projectIds: [projectId], conversationIds: [] }) as const;

afterEach(() => vi.unstubAllGlobals());

/** The real Resources hook with the cache manager attached. Each started action waits until the test answers it. */
async function opened() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const stop = manageReads(qc);
  onTestFinished(() => {
    stop();
    qc.clear();
  });
  const api = new FakeApi(makeSnapshot({}));
  api.install();
  let current = snapshot(1, [worktree(1), worktree(2)]);
  let finish: ((reply: { status: number; body: unknown }) => void) | undefined;
  const late = () => new Promise<{ status: number; body: unknown }>((resolve) => (finish = resolve));
  let refresh: (() => ReturnType<typeof late>) | undefined;
  api.resources = (query) => (query.get("refresh") === "1" && refresh ? refresh() : { status: 200, body: current });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
  const page = renderHook(() => useResourcesModel({ deviceKey: LOCAL_DEVICE }), { wrapper }).result;
  await waitFor(() => expect(page.current.snapshot?.scannedAt).toBe(1));
  const start = async (action: "refresh" | "cleanup" | "decision") => {
    finish = undefined;
    refresh = late;
    api.resourceCleanup = late;
    api.resourceDecision = late;
    let decision: Promise<unknown> | undefined;
    act(() => {
      if (action === "refresh") page.current.refresh();
      else if (action === "cleanup") page.current.runCleanup();
      else decision = page.current.decide({ kind: "worktree", targetKey: "w2", action: "keep" });
    });
    await waitFor(() => expect(finish).toBeDefined());
    const reply = finish!;
    const answer = (body: unknown, status = 200) => act(async () => {
      reply({ status, body });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    return { answer, decision: () => decision };
  };
  const paths = () => JSON.stringify([qc.getQueryCache().getAll().map((q) => q.state.data), qc.getMutationCache().getAll().map((m) => m.state), page.current]);
  return { qc, api, page, start, paths, serve: (next: ResourcesSnapshot) => (current = next) };
}

const answers = {
  refresh: (late: ResourcesSnapshot) => late,
  cleanup: cleaned,
  decision: (late: ResourcesSnapshot) => ({ snapshot: late, removedBytes: 0 }),
};

it.each(["refresh", "cleanup", "decision"] as const)("reads again instead of storing a %s that was sent before a project was removed", async (action) => {
  const { page, start, paths, serve } = await opened();
  const { answer, decision } = await start(action);
  serve(snapshot(3, [worktree(2)]));
  act(() => revokeReadScope(removed(1)));
  await waitFor(() => expect(page.current.snapshot?.scannedAt).toBe(3));

  // The list read meanwhile may predate what the action did, so its result has to come from one more read.
  serve(snapshot(4, [worktree(2, 4)]));
  await answer(answers[action](snapshot(2, [worktree(1), worktree(2)])));
  await waitFor(() => expect(page.current.snapshot?.scannedAt).toBe(4));
  expect(page.current).toMatchObject({ actionError: null, refreshing: false, cleaning: false, decidingKey: null });
  if (action === "cleanup") expect(page.current.lastCleanup).toMatchObject({ removedFiles: 4 });
  if (action === "decision") expect(await decision()).not.toBeNull();
  expect(paths()).not.toContain("/work/1");
});

const DENIED = { code: "denied", error: "no" };

it.each([
  ["refresh", 403],
  ["refresh", 503],
  ["cleanup", 403],
  ["cleanup", 503],
  ["decision", 403],
  ["decision", 503],
] as const)("keeps the list read since a project was removed when a %s sent before that answers %i", async (action, status) => {
  const { page, start, paths, serve } = await opened();
  const { answer } = await start(action);
  serve(snapshot(3, [worktree(2)]));
  act(() => revokeReadScope(removed(1)));
  await waitFor(() => expect(page.current.snapshot?.scannedAt).toBe(3));
  await answer(status === 503 ? { error: "busy" } : DENIED, status);
  expect(page.current.snapshot).toMatchObject({ scannedAt: 3, held: [{ projectId: 2 }] });
  expect(page.current).toMatchObject({ loadError: null, refreshing: false, cleaning: false, decidingKey: null });
  expect(page.current.actionError).not.toBeNull();
  expect(paths()).not.toContain("/work/1");
});

it("still empties the page when the rest turns out to be refused too, after a project was removed", async () => {
  const { api, page, start, serve } = await opened();
  const { answer } = await start("refresh");
  serve(snapshot(3, [worktree(2)]));
  act(() => revokeReadScope(removed(1)));
  await waitFor(() => expect(page.current.snapshot?.scannedAt).toBe(3));
  api.resources = () => ({ status: 403, body: DENIED });
  await answer(DENIED, 403);
  await waitFor(() => expect(page.current.loadError).not.toBeNull());
  expect(page.current.snapshot).toBeNull();
});

it("empties the page when a refresh sent after a project was removed is refused", async () => {
  const { page, start, serve } = await opened();
  serve(snapshot(3, [worktree(2)]));
  act(() => revokeReadScope(removed(1)));
  await waitFor(() => expect(page.current.snapshot?.scannedAt).toBe(3));
  const { answer } = await start("refresh");
  await answer(DENIED, 403);
  expect(page.current.snapshot).toBeNull();
  expect(page.current.loadError).not.toBeNull();
});

it("lets a decision sent since a project was removed finish when an earlier refresh is refused", async () => {
  const { page, start, serve } = await opened();
  const refresh = await start("refresh");
  serve(snapshot(3, [worktree(2)]));
  act(() => revokeReadScope(removed(1)));
  await waitFor(() => expect(page.current.snapshot?.scannedAt).toBe(3));
  const { answer, decision } = await start("decision");
  await refresh.answer(DENIED, 403);
  expect(page.current.refreshing).toBe(false);
  expect(page.current.decidingKey).toBe("worktree:w2");
  await answer({ snapshot: snapshot(4, [worktree(2, 4)]), removedBytes: 0 });
  expect(await decision()).not.toBeNull();
  expect(page.current.snapshot).toMatchObject({ scannedAt: 4, held: [{ keptAt: 4 }] });
});

it("stores an action's answer as before when what was removed is on another computer", async () => {
  const { page, start } = await opened();
  const { answer } = await start("cleanup");
  act(() => revokeReadScope(removed(1, TOKYO)));
  await answer(cleaned(snapshot(2, [worktree(1)])));
  expect(page.current.snapshot).toMatchObject({ scannedAt: 2, held: [{ projectId: 1 }] });
  expect(page.current.lastCleanup).toMatchObject({ removedFiles: 4 });
});

it("lets only the newest of two actions store its answer", async () => {
  const { page, start } = await opened();
  const older = await start("refresh");
  const newer = await start("cleanup");
  await older.answer(snapshot(4, []));
  expect(page.current.snapshot?.scannedAt).toBe(1);
  await newer.answer(cleaned(snapshot(5, [])));
  expect(page.current.snapshot?.scannedAt).toBe(5);
});

it("empties the page when a manual refresh is refused, and keeps it when the refresh only fails", async () => {
  const { qc, page, start, serve } = await opened();
  await (await start("refresh")).answer({ error: "busy" }, 503);
  expect(page.current.snapshot?.scannedAt).toBe(1);
  await (await start("refresh")).answer(DENIED, 403);
  expect(page.current.snapshot).toBeNull();
  expect(page.current.loadError).not.toBeNull();
  serve(snapshot(6, []));
  await act(() => qc.refetchQueries({ queryKey: RESOURCES_QUERY_KEY(LOCAL_DEVICE) }));
  expect(page.current.snapshot?.scannedAt).toBe(6);
});
