import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { serverInfoFor } from "../shared/index.ts";
import { WORK_CAPABILITIES } from "../shared/task-groups.ts";
import { localClient } from "./client.ts";
import type { ShellContent, ShellModel } from "./components/WorkPanelShell.tsx";
import type { WorkPanelPreview } from "./file-preview-host.tsx";
import { PROJECT_FILES_VISITS_MAX } from "./limits.ts";
import { usePanelVisits } from "./panel-visits.ts";
import { holdRead, revokeReadScope } from "./read-scope.ts";
import { initialState, reducer } from "./state.ts";
import { makeFolder, makePm, makeProject, makeSnapshot } from "./test-utils.ts";

const host = { activePreview: null, openPreview: vi.fn(), closePreview: vi.fn() };
const location = { folderId: 2, relPath: "docs", query: "plan", opened: null };

function fixture(key = "local", removed = false, archived = false) {
  const pm = makePm({ archivedAt: archived ? 123 : null });
  const state = reducer(initialState, { type: "loaded", snapshot: makeSnapshot({
    pms: [pm], projects: [makeProject({ conversationId: 1 })],
    folders: [makeFolder(), makeFolder({ id: 2, isMain: false, removedAt: removed ? 456 : null })],
  }) });
  return { state, key, status: "online" };
}

function useVisit({ id, current, preview = null }: { id: string; current: ReturnType<typeof fixture>; preview?: WorkPanelPreview | null }) {
  const model = {
    current, routedDevice: current, fleet: { devices: [current] }, hub: { client: localClient },
    navigation: { nav: { filesVisit: id, pageId: id } }, route: { view: "files", pmId: 1 },
  } as unknown as ShellModel;
  const content = { active: { pm: current.state.pms[0] }, workTab: "active", view: { messages: [{ id: 7 }] } } as unknown as ShellContent;
  return usePanelVisits(model, content, { ...host, activePreview: preview }, null);
}

it("evicts old visits without reusing a different search", () => {
  const current = fixture();
  const { result, rerender } = renderHook(useVisit, { initialProps: { id: "0", current } });
  for (let i = 0; i <= PROJECT_FILES_VISITS_MAX; i++) {
    rerender({ id: String(i), current });
    result.current.remember({ ...location, query: String(i) });
  }
  rerender({ id: "1", current });
  expect(result.current.files?.initial?.query).toBe("1");
  rerender({ id: "0", current });
  expect(result.current.files?.initial).toBeUndefined();
});

it.each([fixture("remote"), fixture("local", true), fixture("local", false, true)])(
  "invalidates the saved directory on device loss, folder removal or archive %#", current => {
    const local = fixture();
    const { result, rerender } = renderHook(useVisit, { initialProps: { id: "source", current: local } });
    result.current.remember(location);
    rerender({ id: "away", current });
    rerender({ id: "source", current: local });
    expect(result.current.files?.initial).toBeUndefined();
  },
);

it.each([[1, undefined], [2, location]])("forgets the folder, search and file left open in a project only with that project %#", (pmId, kept) => {
  const current = fixture();
  const { result, rerender } = renderHook(useVisit, { initialProps: { id: "source", current } });
  result.current.remember(location);
  rerender({ id: "away", current });
  // The next project already has the number, so the list of projects alone does not tell.
  revokeReadScope({ kind: "project", device: "local", pmId, projectIds: [pmId], conversationIds: [] });
  rerender({ id: "source", current });
  expect(result.current.files?.initial).toEqual(kept);
});

const cleanedUp = (conversationId: number) => ({ kind: "conversation", device: "local", pmId: 1, conversationId }) as const;

it.each([[cleanedUp(5), false], [cleanedUp(6), true]] as const)("brings back a file left open only if its own conversation is still there %#", (ended, back) => {
  const current = fixture();
  const preview: WorkPanelPreview = {
    origin: "conversation", returnLabel: null, held: holdRead({ device: "local", pmId: 1, conversationId: 5 }), scope: { client: localClient, server: serverInfoFor("linux") },
    file: { name: "note.md", mime: "text/markdown", size: 1, url: "/note.md", target: { kind: "sent", messageId: 7, index: 0 } },
  };
  const { rerender } = renderHook(useVisit, { initialProps: { id: "read", current, preview } as Parameters<typeof useVisit>[0] });
  rerender({ id: "away", current });
  host.openPreview.mockClear();
  revokeReadScope(ended);
  rerender({ id: "read", current });
  expect(host.openPreview.mock.calls).toEqual(back ? [[preview]] : []);
});

it("keeps a project's place while its computer is away, and shows none of it once refused", () => {
  const pm = makePm();
  const state = { ...reducer(initialState, { type: "loaded", snapshot: makeSnapshot({
    pms: [pm], projects: [makeProject({ conversationId: 1 })], workCapabilities: { ...WORK_CAPABILITIES, windows: true },
  }) }), connection: "open" as const };
  const navigate = vi.fn();
  const usePage = ({ id, status }: { id: string; status: string }) => {
    const current = { state, key: "local", status };
    const model = {
      current, routedDevice: current, fleet: { devices: [current] }, hub: { client: localClient }, navigate,
      navigation: { nav: { pageId: id }, backToPreviousPage: () => false }, route: { view: "conversation", id: 1 },
    } as unknown as ShellModel;
    const content = { active: { id: 1, pm }, workTab: "active", toggleRail: vi.fn() } as unknown as ShellContent;
    return usePanelVisits(model, content, host, null).work!;
  };
  const { result, rerender } = renderHook(usePage, { initialProps: { id: "a", status: "online" } });
  rerender({ id: "a", status: "offline" });
  expect(result.current).toMatchObject({ online: false, denied: false });
  act(() => result.current.open({ view: "history" }));
  const opened = navigate.mock.lastCall![3] as string;
  rerender({ id: opened, status: "offline" });
  expect(result.current.visit.target).toEqual({ view: "history" });
  rerender({ id: opened, status: "online" });
  expect(result.current).toMatchObject({ online: true, denied: false });
  expect(result.current.visit.target).toEqual({ view: "history" });
  act(() => result.current.revoke(403));
  expect(result.current).toMatchObject({ online: false, denied: true });
  expect(result.current.visit.target).toEqual({ view: "overview" });
  navigate.mockClear();
  act(() => result.current.open({ view: "history" }));
  expect(navigate).not.toHaveBeenCalled();
});

it("restores a terminal by page and project until close or archive, including a PM with no folder", () => {
  const navigate = vi.fn();
  const usePage = ({ pageId, id, archived = false }: { pageId: string; id: number; archived?: boolean }) => {
    const pms = [makePm({ id: 1, archivedAt: archived ? 100 : null }), makePm({ id: 2 })];
    const state = { ...initialState, phase: "ready", pms };
    const current = { state, key: "", status: "online" };
    const model = {
      current, routedDevice: current, fleet: { devices: [current] }, navigate,
      navigation: { nav: { pageId } }, route: { view: "conversation", id },
    } as unknown as ShellModel;
    const content = { active: { id, pm: pms[id - 1] }, railOpen: true, workTab: "active", toggleRail: vi.fn() } as unknown as ShellContent;
    return usePanelVisits(model, content, host, null, true).terminal;
  };
  const { result, rerender } = renderHook(usePage, { initialProps: { pageId: "origin", id: 1, archived: false } });
  act(() => result.current.open());
  const pageId = navigate.mock.lastCall![3] as string;
  rerender({ pageId, id: 1, archived: false });
  expect(result.current.shown).toBe(true);
  rerender({ pageId: "origin", id: 1, archived: false });
  expect(result.current.shown).toBe(false);
  rerender({ pageId, id: 1, archived: false });
  rerender({ pageId: "other", id: 2, archived: false });
  expect(result.current.shown).toBe(false);
  rerender({ pageId: "back", id: 1, archived: false });
  expect(result.current.shown).toBe(true);
  act(() => result.current.clear());
  expect(result.current.shown).toBe(false);
  rerender({ pageId, id: 1, archived: true });
  expect(result.current.shown).toBe(false);
  rerender({ pageId, id: 1, archived: false });
  expect(result.current.shown).toBe(false);
});

it("opens a remote group in one visit, reuses its checked page and returns directly to Router", () => {
  const navigate = vi.fn();
  const backToPreviousPage = vi.fn(() => true);
  const remote = fixture("remote");
  remote.state.groupsEnabled = true;
  const local = fixture("");
  function useVisitAt(pageId: string) {
    const router = pageId === "router";
    const current = router ? local : remote;
    const model = {
      current, routedDevice: current, fleet: { devices: [local, remote] }, hub: { client: localClient }, navigate,
      navigation: { nav: { pageId }, previousPage: { view: "router" }, backToPreviousPage },
      route: router ? { view: "router" } : { view: "conversation", id: 1, device: "remote" },
    } as unknown as ShellModel;
    const content = { active: router ? null : { id: 1, pm: remote.state.pms[0] }, workTab: "active", toggleRail: vi.fn() } as unknown as ShellContent;
    return usePanelVisits(model, content, host, null);
  }
  const { result, rerender } = renderHook(useVisitAt, { initialProps: "router" });
  const first = { kind: "members" as const, pmId: 1, group: { id: 12, name: "Review" }, section: "active" as const, revision: 3, next: null, items: [] };
  act(() => result.current.openGroup({ kind: "group", device: "remote", conversationId: 1, pmId: 1, first }));
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ view: "conversation", id: 1, device: "remote" }, false, undefined, expect.any(String));
  rerender(navigate.mock.lastCall![3]);
  expect(result.current.work?.visit.target).toEqual({ view: "group", groupId: 12 });
  expect(result.current.work?.visit.firstMembers).toBe(first);
  act(() => result.current.work!.back());
  expect(backToPreviousPage).toHaveBeenCalledTimes(1);
  expect(navigate).toHaveBeenCalledTimes(1);
});
