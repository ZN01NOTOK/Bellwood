import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { serverInfoFor, type ProjectDirPage } from "../shared/index.ts";
import { createClient } from "./client.ts";
import { DeviceScope } from "./device-scope.tsx";
import { useProjectDir } from "./useProjectFiles.ts";

it("shows the previous directory during refresh and replaces it when the disk read completes", async () => {
  const qc = new QueryClient();
  const client = createClient(null);
  const first: ProjectDirPage = { pmId: 1, folderId: 2, relPath: "", entries: [], truncated: false, nextCursor: null };
  let release!: (page: ProjectDirPage) => void;
  const second = new Promise<ProjectDirPage>(resolve => { release = resolve; });
  const read = vi.spyOn(client, "projectDir").mockResolvedValueOnce(first).mockImplementationOnce(() => second);
  const key = ["project-files", "local", 1, "dir", 2, ""];
  const wrapper = ({ children }: React.PropsWithChildren) => (
    <QueryClientProvider client={qc}><DeviceScope client={client} server={serverInfoFor("darwin")}>{children}</DeviceScope></QueryClientProvider>
  );
  const open = () => renderHook(() => useProjectDir({ deviceKey: "local", pmId: 1, folderId: 2, relPath: "", enabled: true }), { wrapper });
  try {
    const initial = open();
    await waitFor(() => expect(initial.result.current.data).toEqual(first));
    vi.useFakeTimers();
    initial.unmount();
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    expect(qc.getQueryData(key)).toEqual(first);
    const reopened = open();
    expect(reopened.result.current.isFetching).toBe(true);
    expect(reopened.result.current.data).toEqual(first);
    release({ ...first, entries: [{ kind: "file", name: "new.txt", relPath: "new.txt", size: 1, mtimeMs: 1, mime: "text/plain", previewKind: "code" }] });
    await waitFor(() => expect(reopened.result.current.data?.entries[0]?.name).toEqual("new.txt"));
    expect(read).toHaveBeenCalledTimes(2);
    reopened.unmount();
  } finally { vi.useRealTimers(); read.mockRestore(); qc.clear(); }
});
