import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ShellContent, ShellModel } from "./components/WorkPanelShell.tsx";
import { PROJECT_FILES_VISITS_MAX } from "./limits.ts";
import { usePanelVisits } from "./panel-visits.ts";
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

function useVisit({ id, current }: { id: string; current: ReturnType<typeof fixture> }) {
  const model = {
    current, routedDevice: current, fleet: { devices: [current] },
    navigation: { nav: { filesVisit: id, pageId: id } }, route: { view: "files", pmId: 1 },
  } as unknown as ShellModel;
  const content = { active: { pm: current.state.pms[0] }, workTab: "active" } as ShellContent;
  return usePanelVisits(model, content, host, null);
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
