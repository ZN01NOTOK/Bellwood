import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import { serverInfoFor, type ProjectDirPage } from "../shared/index.ts";
import { ApiError, createClient } from "./client.ts";
import { DeviceScope } from "./device-scope.tsx";
import type { DeviceRead } from "./devices.ts";
import { PROJECT_FILES_READS_MAX } from "./limits.ts";
import { manageReads } from "./read-cache.ts";
import { DeviceReadsProvider } from "./read-view.ts";
import { useProjectLayers, type ProjectLayerPlace } from "./useProjectFiles.ts";

const DEVICE = "local";
const link = (status: DeviceRead["status"]) => new Map<string, DeviceRead>([[DEVICE, { status, lastOnlineAt: 1, writable: status === "online" }]]);
const pageOf = (relPath: string, name = "a.md"): ProjectDirPage =>
  ({ pmId: 1, folderId: 7, relPath, entries: [{ kind: "file", name, relPath: name, size: 1, mtimeMs: 1, mime: null, previewKind: "markdown" }], truncated: false, nextCursor: null });
const refusal = (status: number, code: "not_found" | "access_revoked" | "internal") => new ApiError(status, { text: code, code, raw: "" });
const at = (...paths: string[]): ProjectLayerPlace[] => paths.map((relPath) => ({ folderId: 7, relPath }));

let qc: QueryClient;
let stop: () => void;
const client = createClient(null);
const read = vi.spyOn(client, "projectDir");
const reads = createStore(() => link("online"));

beforeEach(() => {
  qc = new QueryClient();
  stop = manageReads(qc);
  read.mockReset().mockImplementation((_pm, _folder, relPath) => Promise.resolve(pageOf(relPath)));
  reads.setState(link("online"), true);
});
afterEach(() => {
  stop();
  qc.clear();
});

function open(places: ProjectLayerPlace[]) {
  const wrapper = ({ children }: React.PropsWithChildren) => (
    <QueryClientProvider client={qc}>
      <DeviceReadsProvider value={reads}><DeviceScope client={client} server={serverInfoFor("darwin")}>{children}</DeviceScope></DeviceReadsProvider>
    </QueryClientProvider>
  );
  return renderHook((props: { places: ProjectLayerPlace[] }) => useProjectLayers({ deviceKey: DEVICE, pmId: 1, places: props.places }), { wrapper, initialProps: { places } });
}
const names = (view: ReturnType<typeof open>) => view.result.current.layers.map(({ page }) => page?.entries.map(({ name }) => name) ?? null);

describe("the open folders of a file tree", () => {
  it("reads a few at a time and all of them in the end", async () => {
    let now = 0;
    let most = 0;
    read.mockImplementation(async (_pm, _folder, relPath) => {
      most = Math.max(most, ++now);
      await new Promise((resolve) => setTimeout(resolve, 1));
      now--;
      return pageOf(relPath);
    });
    const view = open(at(...Array.from({ length: PROJECT_FILES_READS_MAX * 4 }, (_, i) => `d${i}`)));
    await waitFor(() => expect(view.result.current.layers.every(({ page }) => page)).toBe(true));
    expect(most).toBe(PROJECT_FILES_READS_MAX);
  });

  it("reads only the folder that was opened now, and reads it again when it is opened again", async () => {
    const view = open(at(""));
    await waitFor(() => expect(names(view)).toEqual([["a.md"]]));
    view.rerender({ places: at("", "src") });
    await waitFor(() => expect(names(view)).toEqual([["a.md"], ["a.md"]]));
    expect(read.mock.calls.map(([, , relPath]) => relPath)).toEqual(["", "src"]);
    view.rerender({ places: at("") });
    view.rerender({ places: at("", "src") });
    expect(names(view)).toEqual([["a.md"], ["a.md"]]);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  });

  it.each([
    ["when the window is used again", () => window.dispatchEvent(new Event("focus"))],
    ["when the page is shown again", () => document.dispatchEvent(new Event("visibilitychange"))],
    ["when the computer is back", () => { reads.setState(link("offline"), true); reads.setState(link("online"), true); }],
  ])("checks what is open %s", async (_when, back) => {
    if (_when.includes("computer")) reads.setState(link("offline"), true);
    const view = open(at(""));
    await waitFor(() => expect(names(view)).toEqual([["a.md"]]));
    read.mockResolvedValue(pageOf("", "b.md"));
    act(() => { back(); });
    await waitFor(() => expect(names(view)).toEqual([["b.md"]]));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("reads again when the reader comes back during a read, and keeps the newer answer", async () => {
    const view = open(at(""));
    await waitFor(() => expect(names(view)).toEqual([["a.md"]]));
    let answerOld!: () => void;
    read.mockImplementationOnce((_pm, _folder, relPath) => new Promise((resolve) => { answerOld = () => resolve(pageOf(relPath, "old.md")); }));
    act(() => view.result.current.refresh());
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    read.mockResolvedValue(pageOf("", "new.md"));
    act(() => view.result.current.refresh());
    await waitFor(() => expect(names(view)).toEqual([["new.md"]]));
    await act(async () => answerOld());
    expect(names(view)).toEqual([["new.md"]]);
  });

  it("keeps what it had when a check fails, and says so when there was nothing", async () => {
    const view = open(at(""));
    await waitFor(() => expect(names(view)).toEqual([["a.md"]]));
    read.mockRejectedValue(refusal(500, "internal"));
    act(() => view.result.current.refresh());
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.result.current.layers[0]).toMatchObject({ failed: false, reading: false }));
    expect(names(view)).toEqual([["a.md"]]);
    view.rerender({ places: at("", "src") });
    await waitFor(() => expect(view.result.current.layers[1]).toMatchObject({ failed: true, page: undefined }));
    const before = read.mock.calls.length;
    let release = () => {};
    read.mockImplementation((_pm, _folder, relPath) => new Promise((resolve) => { release = () => resolve(pageOf(relPath)); }));
    act(() => view.result.current.retry(at("src")[0]!));
    await waitFor(() => expect(view.result.current.layers[1]).toMatchObject({ failed: true, reading: true }));
    expect(read.mock.calls.slice(before).map(([, , relPath]) => relPath)).toEqual(["src"]);
    await act(async () => release());
    await waitFor(() => expect(view.result.current.layers[1]).toMatchObject({ failed: false, reading: false }));
    expect(names(view)).toEqual([["a.md"], ["a.md"]]);
  });

  it.each([[404, "not_found"], [403, "access_revoked"]] as const)("drops what it had after %i", async (status, code) => {
    const view = open(at(""));
    await waitFor(() => expect(names(view)).toEqual([["a.md"]]));
    read.mockRejectedValue(refusal(status, code));
    act(() => view.result.current.refresh());
    await waitFor(() => expect(view.result.current.layers[0]).toMatchObject({ failed: true, page: undefined }));
  });
});
