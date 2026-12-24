import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { DeviceInfo, HeldResourceItem, ResourceCleanupResponse, ResourceDecisionResponse, ResourcesSnapshot } from "../../shared/index.ts";
import { LOCAL_DEVICE } from "../devices.ts";
import type { SettingsComputer } from "../settings-device-target.ts";
import { queryClient } from "../query-client.ts";
import { manageReads } from "../read-cache.ts";
import { revokeReadScope } from "../read-scope.ts";
import { RESOURCES_QUERY_KEY } from "../resources-model.ts";
import { FakeApi, makeSnapshot } from "../test-utils.ts";
import { ResourcesSettings } from "./ResourcesSettings.tsx";
import { SettingsDialogFixture } from "./settings-dialog-fixture.tsx";

const HELD_WORKTREE: HeldResourceItem = {
  kind: "worktree",
  targetKey: "42",
  reason: "uncommitted_changes",
  label: "#42 Fix auth flow",
  projectId: 1,
  projectName: "bellwood",
  bytes: 12 * 1024 * 1024,
  detectedAt: 1_760_000_000_000,
  samplePaths: ["src/auth.ts", "src/auth.test.ts"],
  keptAt: null,
  workerId: 42,
  branch: "hub/42-fix-auth",
  worktreePath: "/Users/dev/.agent-hub/worktrees/1/42",
  dirtyCount: 2,
};

function makeResources(held: HeldResourceItem[] = [HELD_WORKTREE]): ResourcesSnapshot {
  const attentionCount = held.filter((h) => h.keptAt === null).length;
  return {
    scannedAt: 1_760_000_000_000,
    database: {
      fileBytes: 18 * 1024 * 1024,
      walBytes: 512 * 1024,
      freelistBytes: 0,
      dbstatAvailable: true,
      tables: [{ table: "messages", bytes: 10 * 1024 * 1024, rows: 12_000, rowLimit: null, warning: false }],
    },
    directories: [
      { id: "worktrees", label: "Worktrees", bytes: 12 * 1024 * 1024, fileCount: 40, maxBytes: null, maxFiles: null, truncated: false, warning: false },
      { id: "sentFiles", label: "Delivered files", bytes: 4 * 1024 * 1024, fileCount: 15, maxBytes: 256 * 1024 * 1024, maxFiles: null, truncated: false, warning: false },
    ],
    branches: [{ projectId: 1, projectName: "bellwood", repoFolder: "/repo", activeCount: 1, mergedCleanableCount: 3, unmergedHeldCount: 0 }],
    processes: { trackedCount: 2, leakedCount: 0 },
    held,
    heldTruncated: false,
    totalDiskBytes: 34 * 1024 * 1024,
    attentionCount,
  };
}

function renderPanel(mobile = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ResourcesSettings active mobile={mobile} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ResourcesSettings", () => {
  it("renders plain-language storage overview rows and humanized storage breakdown", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    api.resources = () => ({ status: 200, body: makeResources([]) });
    api.install();
    renderPanel();

    const overview = await screen.findByRole("region", { name: "Summary" });
    expect(overview.querySelector("dl")).toBeInTheDocument();
    expect(within(overview).getAllByRole("term")).toHaveLength(4);
    expect(screen.getByText("No resources need review.")).toBeVisible();
    expect(within(overview).getByText("Chat & app data")).toBeVisible();
    expect(within(overview).getByText("Files & workspaces")).toBeVisible();
    expect(within(overview).getByText("Worker workspaces")).toBeVisible();
    expect(within(overview).getByText("Background processes")).toBeVisible();
    expect(within(overview).queryByText("2 running")).toBeNull();
    expect(within(overview).getByText("3 ready to clean")).toBeVisible();

    const breakdown = screen.getByRole("region", { name: "Storage breakdown" });
    await user.click(within(breakdown).getByRole("button", { name: /Storage breakdown/ }));
    expect(within(breakdown).getByText("Worker workspaces")).toBeVisible();
    expect(within(breakdown).getByText("Chat messages")).toBeVisible();
    expect(within(breakdown).getByText("12,000 records")).toBeVisible();
  });

  it("groups the storage breakdown into Folders then Database, each largest first, with sizes on the total's column", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const base = makeResources([]);
    api.resources = () => ({
      status: 200,
      body: {
        ...base,
        directories: [...base.directories].reverse(),
        database: {
          ...base.database,
          tables: [
            { table: "messages", bytes: 9 * 1024 * 1024, rows: 12_000, rowLimit: null, warning: false },
            { table: "step_logs", bytes: 11 * 1024 * 1024, rows: 40_000, rowLimit: null, warning: false },
          ],
        },
      },
    });
    api.install();
    renderPanel();

    const breakdown = await screen.findByRole("region", { name: "Storage breakdown" });
    await user.click(within(breakdown).getByRole("button", { name: /Storage breakdown/ }));
    const order = [...breakdown.querySelectorAll("h3, [data-slot=settings-row] label")].map((el) => el.textContent);
    expect(order[0]).toBe("Folders");
    expect(order.indexOf("Worker workspaces")).toBeLessThan(order.indexOf("Delivered files"));
    expect(order.indexOf("Delivered files")).toBeLessThan(order.indexOf("Database"));
    expect(order.indexOf("Database")).toBeLessThan(order.indexOf("Chat messages"));
    const sizes = [...breakdown.querySelectorAll(".storage-size")].map((el) => el.textContent);
    expect(sizes).toEqual(["12 MB", "4.0 MB", "11 MB", "9.0 MB"]);
  });

  it("shows only the leftover count under the Background processes stat tile", async () => {
    const api = new FakeApi(makeSnapshot({}));
    const withLeaked: ResourcesSnapshot = {
      ...makeResources([]),
      processes: { trackedCount: 2, leakedCount: 1 },
    };
    api.resources = () => ({ status: 200, body: withLeaked });
    api.install();
    renderPanel();

    const tile = await screen.findByRole("group", { name: "Background processes" });
    expect(within(tile).getByText("2")).toBeVisible();
    expect(within(tile).queryByText("2 running")).toBeNull();
    expect(within(tile).getByText("1 leftover")).toBeVisible();
  });

  it("renders unacknowledged held items in Needs review with Keep and Delete actions", async () => {
    const api = new FakeApi(makeSnapshot({}));
    api.resources = () => ({ status: 200, body: makeResources([HELD_WORKTREE]) });
    api.install();
    renderPanel();

    const review = await screen.findByRole("region", { name: "Needs review" });
    expect(within(review).getByText("#42 Fix auth flow")).toBeVisible();
    expect(within(review).getByText("Unsaved file edits")).toBeVisible();
    const item = within(review).getByRole("group", { name: HELD_WORKTREE.label });
    expect(within(item).getByText(HELD_WORKTREE.worktreePath)).toBeVisible();
    expect(within(item).getByText("src/auth.ts src/auth.test.ts")).toBeVisible();
    expect(within(item).getByRole("button", { name: "Delete…" })).toHaveAccessibleDescription(HELD_WORKTREE.worktreePath);
    expect(within(review).getByRole("button", { name: "Keep" })).toBeVisible();
    expect(within(review).getByRole("button", { name: "Delete…" })).toBeVisible();
  });

  it("leads with pending targets while the held workspace count still includes kept branches", async () => {
    const kept: HeldResourceItem = {
      kind: "git_branch", targetKey: "1:topic", branch: "topic", label: "topic", reason: "unmerged_ended_branch", keptAt: 1,
      repoFolder: "/repo", projectId: 1, projectName: "bellwood", commitsAhead: 2, workerId: 31, bytes: null, detectedAt: 1, samplePaths: [],
    };
    const snapshot = makeResources([HELD_WORKTREE, kept]);
    const api = new FakeApi(makeSnapshot({}));
    api.resources = () => ({ status: 200, body: { ...snapshot, branches: [{ ...snapshot.branches[0]!, unmergedHeldCount: 1 }] } });
    api.install();
    renderPanel();

    const review = await screen.findByRole("region", { name: "Needs review" });
    const summary = screen.getByRole("region", { name: "Summary" });
    expect(review.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(review).getByRole("heading")).toHaveTextContent("Needs review(1)");
    expect(within(review).queryByText("topic")).toBeNull();
    const workspaces = within(summary).getByRole("group", { name: "Worker workspaces" });
    expect(within(workspaces).getByText("6")).toBeVisible();
    expect(within(workspaces).getByText("2 pending or kept")).toBeVisible();
    expect(within(summary).queryByText(/to review/)).toBeNull();
  });

  it("distinguishes visible pending items from the uncapped count when a scan is truncated", async () => {
    const api = new FakeApi(makeSnapshot({}));
    api.resources = () => ({ status: 200, body: { ...makeResources([HELD_WORKTREE]), heldTruncated: true, attentionCount: 9 } });
    api.install();
    renderPanel();

    const review = await screen.findByRole("region", { name: "Needs review" });
    expect(within(review).getByText("Showing 1 of 9 pending items.")).toBeVisible();
    expect(within(review).getAllByRole("button", { name: "Delete…" })).toHaveLength(1);
  });

  it("retains the summary-first tiles and standard confirmation surface on the phone", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    api.resources = () => ({ status: 200, body: makeResources([HELD_WORKTREE]) });
    api.install();
    renderPanel(true);

    const review = await screen.findByRole("region", { name: "Needs review" });
    const summary = screen.getByRole("region", { name: "Summary" });
    expect(summary.compareDocumentPosition(review) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(summary.querySelector(".settings-grid")).toHaveAttribute("data-kind", "stats");
    expect(within(review).getByText("src/auth.ts, src/auth.test.ts")).toBeVisible();
    await user.click(within(review).getByRole("button", { name: "Delete…" }));
    expect(await screen.findByRole("dialog", { name: "Delete workspace?" })).not.toHaveClass("settings-subsurface");
  });

  it("opens a destructive confirmation dialog before executing Delete", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    let current = makeResources([HELD_WORKTREE]);
    const decisionBodies: unknown[] = [];
    api.resources = () => ({ status: 200, body: current });
    api.resourceDecision = (body) => {
      decisionBodies.push(body);
      current = makeResources([]);
      return { status: 200, body: { snapshot: current, removedBytes: 12 * 1024 * 1024 } satisfies ResourceDecisionResponse };
    };
    api.install();
    renderPanel();

    const review = await screen.findByRole("region", { name: "Needs review" });
    await user.click(within(review).getByRole("button", { name: "Delete…" }));
    expect(decisionBodies).toEqual([]);

    const dialog = await screen.findByRole("dialog", { name: "Delete workspace?" });
    expect(dialog).toHaveClass("settings-subsurface");
    await user.click(within(dialog).getByRole("switch", { name: "Also delete branch hub/42-fix-auth" }));
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(decisionBodies).toEqual([{ kind: "worktree", targetKey: "42", action: "discard", deleteBranch: true }]));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Needs review" })).toBeNull());
  });

  it("keeps branch and process confirmations on their own objects", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const branch: HeldResourceItem = {
      kind: "git_branch", targetKey: "1:topic", branch: "topic", label: "topic", reason: "unmerged_ended_branch", keptAt: null,
      repoFolder: "/Users/dev/second repo", projectId: 1, projectName: "bellwood", commitsAhead: 2, workerId: 31, bytes: null, detectedAt: 1, samplePaths: [],
    };
    const process: HeldResourceItem = {
      kind: "process", targetKey: "fixture-pid", label: "Watcher", command: "watch fixtures", reason: "leaked_process", keptAt: null,
      pid: 42, cwd: "/home/dev/fixtures", projectId: null, projectName: null, sessionId: null, bytes: null, detectedAt: 1, samplePaths: ["/home/dev/fixtures"],
    };
    api.resources = () => ({ status: 200, body: makeResources([branch, process]) });
    api.install();
    renderPanel();

    for (const [item, action, title, target] of [
      [branch, "Delete…", "Delete branch?", "topic (/Users/dev/second repo)"],
      [process, "Stop…", "Stop process?", "PID 42 watch fixtures"],
    ] as const) {
      const row = await screen.findByRole("group", { name: item.label });
      const button = within(row).getByRole("button", { name: action });
      expect(button).toHaveAccessibleDescription(target);
      await user.click(button);
      const dialog = await screen.findByRole("dialog", { name: title });
      expect(within(dialog).getByText(target)).toBeVisible();
      expect(within(dialog).queryByRole("switch")).toBeNull();
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    }
    expect(api.callsTo("POST", /resources\/decision/)).toHaveLength(0);
  });

  it("does not carry the branch-deletion opt-in from a completed confirmation to another workspace", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const next = { ...HELD_WORKTREE, targetKey: "43", label: "#43 Next", branch: "next", worktreePath: "/Users/dev/work/43" };
    let current = makeResources([HELD_WORKTREE, next]);
    const decisions: unknown[] = [];
    api.resources = () => ({ status: 200, body: current });
    api.resourceDecision = (body) => {
      decisions.push(body);
      current = makeResources([next]);
      return { status: 200, body: { snapshot: current, removedBytes: 0 } satisfies ResourceDecisionResponse };
    };
    api.install();
    renderPanel();

    const first = await screen.findByRole("group", { name: HELD_WORKTREE.label });
    await user.click(within(first).getByRole("button", { name: "Delete…" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete workspace?" });
    expect(within(dialog).getByText(HELD_WORKTREE.worktreePath)).toBeVisible();
    await user.click(within(dialog).getByRole("switch"));
    await user.click(within(dialog).getByRole("button", { name: /^Delete$/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await user.click(within(screen.getByRole("group", { name: next.label })).getByRole("button", { name: "Delete…" }));
    const second = await screen.findByRole("dialog", { name: "Delete workspace?" });
    expect(within(second).getByText(next.worktreePath)).toBeVisible();
    expect(within(second).getByRole("switch")).not.toBeChecked();
    await user.click(within(second).getByRole("button", { name: "Cancel" }));
    expect(decisions).toEqual([{ kind: "worktree", targetKey: "42", action: "discard", deleteBranch: true }]);
  });

  it("closes the Delete confirmation when its project is removed, and keeps it through a failed refresh", async () => {
    const user = userEvent.setup();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    onTestFinished(manageReads(qc));
    const api = new FakeApi(makeSnapshot({}));
    let held = [HELD_WORKTREE];
    let status = 200;
    api.resources = () => (status === 200 ? { status, body: makeResources(held) } : { status, body: { error: "busy" } });
    api.install();
    render(<QueryClientProvider client={qc}><ResourcesSettings active /></QueryClientProvider>);
    await user.click(await screen.findByRole("button", { name: /^Delete/u }));
    expect((await screen.findByRole("dialog")).textContent).toContain("Fix auth flow");

    status = 503;
    await act(() => qc.refetchQueries({ queryKey: RESOURCES_QUERY_KEY(LOCAL_DEVICE) }));
    expect(screen.getByRole("dialog").textContent).toContain("Fix auth flow");

    status = 200;
    held = [];
    act(() => revokeReadScope({ kind: "project", device: LOCAL_DEVICE, pmId: 1, projectIds: [1], conversationIds: [] }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.body.textContent).not.toContain("Fix auth flow");
  });

  it("closes a remote computer's Delete confirmation when that computer goes offline", async () => {
    const user = userEvent.setup();
    const tokyoId = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
    const info = (id: string, name: string, self: boolean): DeviceInfo => ({ id, name, platform: "linux", self, online: true, link: self ? "local" : "relay", fingerprint: null });
    const mac: SettingsComputer = { key: LOCAL_DEVICE, info: info("a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", "Mac", true), status: "online" };
    const tokyo = (status: SettingsComputer["status"]): SettingsComputer => ({ key: tokyoId, info: info(tokyoId, "Tokyo", false), status });
    const api = new FakeApi(makeSnapshot({}));
    api.resources = () => ({ status: 200, body: makeResources([{ ...HELD_WORKTREE, targetKey: "7", label: "#7 Local task", branch: "hub/7-local" }]) });
    api.install();
    const decisions: string[] = [];
    const delegate = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith("/api/resources/decision")) decisions.push(path);
      return path === `/d/${tokyoId}/api/resources` ? Promise.resolve(Response.json(makeResources([HELD_WORKTREE]))) : delegate(input, init);
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const panel = (status: SettingsComputer["status"]) => (
      <QueryClientProvider client={qc}>
        <ResourcesSettings active devices={[mac, tokyo(status)]} defaultDeviceKey={tokyoId} />
      </QueryClientProvider>
    );
    const { rerender } = render(panel("online"));
    await user.click(within(await screen.findByRole("region", { name: "Needs review" })).getByRole("button", { name: "Delete…" }));
    expect(await screen.findByRole("dialog", { name: "Delete workspace?" })).toBeVisible();

    rerender(panel("offline"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete workspace?" })).toBeNull());
    expect(await screen.findByText("#7 Local task")).toBeVisible();
    expect(decisions).toEqual([]);
  });

  it("moves kept items into the default-collapsed Kept group", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    let current = makeResources([HELD_WORKTREE]);
    api.resources = () => ({ status: 200, body: current });
    api.resourceDecision = () => {
      current = makeResources([{ ...HELD_WORKTREE, keptAt: 1_760_000_005_000 }]);
      return { status: 200, body: { snapshot: current, removedBytes: 0 } satisfies ResourceDecisionResponse };
    };
    api.install();
    renderPanel();

    const review = await screen.findByRole("region", { name: "Needs review" });
    await user.click(within(review).getByRole("button", { name: "Keep" }));

    await waitFor(() => expect(screen.queryByRole("region", { name: "Needs review" })).toBeNull());
    const keptRegion = await screen.findByRole("region", { name: "Kept" });
    const trigger = within(keptRegion).getByRole("button", { name: /Kept/ });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await user.click(trigger);
    expect(within(keptRegion).getByText("#42 Fix auth flow")).toBeVisible();
    expect(within(keptRegion).getByRole("button", { name: "Allow cleanup" })).toBeVisible();
  });

  it.each([false, true])("offers only what applies to folders kept for task graph history (mobile: %s)", async (mobile) => {
    const user = userEvent.setup();
    const kept = { ...HELD_WORKTREE, samplePaths: [], dirtyCount: 0, keptAt: 1_760_000_005_000 };
    const api = new FakeApi(makeSnapshot({}));
    api.resources = () => ({ status: 200, body: makeResources([
      { ...kept, reason: "graph_history" },
      { ...kept, targetKey: "43", label: "#43 Replaced", reason: "unverified_path" },
    ]) });
    api.install();
    renderPanel(mobile);

    const region = await screen.findByRole("region", { name: "Kept" });
    expect(screen.queryByRole("region", { name: "Needs review" })).toBeNull();
    await user.click(within(region).getByRole("button", { name: /Kept/ }));
    expect(within(region).getByText(/Kept for task graph history/)).toBeVisible();
    expect(within(region).getByText(/Folder changed\. Check it yourself/)).toBeVisible();
    expect(within(region).queryByRole("button", { name: "Allow cleanup" })).toBeNull();
    await user.click(within(region).getByRole("button", { name: "Delete…" }));
    expect(await screen.findByRole("dialog", { name: "Delete workspace?" })).toBeVisible();
  });

  it("triggers Refresh and Clean up and shows inline errors when a request fails", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    let failCleanup = false;
    api.resources = () => ({ status: 200, body: makeResources([]) });
    api.resourceCleanup = () => {
      if (failCleanup) return { status: 500, body: { error: "cleanup failed" } };
      return {
        status: 200,
        body: {
          snapshot: makeResources([]),
          purgedDbRows: 25,
          reclaimedDbPages: 4,
          removedFiles: 2,
          removedWorktrees: 0,
          removedBranches: 3,
          removedTempDirs: 0,
          reapedProcesses: 0,
        } satisfies ResourceCleanupResponse,
      };
    };
    api.install();
    renderPanel();

    const overview = await screen.findByRole("region", { name: "Summary" });
    await user.click(within(overview).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/resources$/)).toHaveLength(2));
    expect(api.callsTo("GET", /^\/api\/resources$/)[1]?.query.get("refresh")).toBe("1");

    await user.click(within(overview).getByRole("button", { name: "Clean up" }));
    expect(await within(overview).findByText("Cleaned 25 old records, 2 files, 3 branches")).toBeVisible();

    failCleanup = true;
    await user.click(within(overview).getByRole("button", { name: "Clean up" }));
    expect(await screen.findByRole("alert")).toBeVisible();
  });

  it("keeps the Resources attention color when the tab is selected", () => {
    const api = new FakeApi(makeSnapshot({}));
    api.resources = () => ({ status: 200, body: makeResources([HELD_WORKTREE]) });
    api.install();
    queryClient.setQueryData(RESOURCES_QUERY_KEY(LOCAL_DEVICE), makeResources([HELD_WORKTREE]));
    const notify = { permission: "granted" as const, enabled: false, setEnabled: async () => {} };

    const { rerender } = render(
      <SettingsDialogFixture open section="general" onOpenChange={() => {}} notify={notify} />,
    );
    const fills = () => [...screen.getByTestId("resources-tab-attention").classList].filter(c => c.includes("bg-"));
    expect(fills()).toEqual(["bg-attention"]);

    rerender(
      <SettingsDialogFixture open section="resources" onOpenChange={() => {}} notify={notify} />,
    );
    expect(fills()).toEqual(["bg-attention"]);
  });
});
