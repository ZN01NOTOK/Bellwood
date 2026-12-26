import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { DeviceInfo, HeldResourceItem, ResourceCleanupResponse, ResourceDecisionResponse, ResourcesSnapshot } from "../../shared/index.ts";
import type { SettingsComputer } from "../settings-device-target.ts";
import { LOCAL_DEVICE } from "../devices.ts";
import { initialState } from "../state.ts";
import { pointerClick } from "../test-pointer.ts";
import { SETTLE_MS } from "../limits.ts";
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

const notify = { permission: "granted" as const, enabled: false, setEnabled: async () => {} };
const panel = <SettingsDialogFixture open section="resources" onOpenChange={() => {}} notify={notify} />;
const renderPanel = () => render(panel);
const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));

async function reviewItem(name = HELD_WORKTREE.label) {
  const row = await screen.findByRole("group", { name });
  await userEvent.click(within(row).getByRole("button"));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog).toHaveTextContent(name);
  expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
  await settle();
  return dialog;
}

afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ResourcesSettings", () => {
  it("groups the phone storage breakdown into Folders then Database, each largest first, with sizes on the total's column", async () => {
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
    render(<ResourcesSettings mobile />);

    const breakdown = await screen.findByRole("region", { name: "Storage breakdown" });
    const summary = screen.getByRole("region", { name: "Summary" });
    for (const name of ["Chat & app data", "Files & workspaces", "Worker workspaces", "Background processes"]) {
      expect(within(summary).getByRole("group", { name })).toBeVisible();
    }
    expect(screen.queryByRole("region", { name: "Needs review" })).toBeNull();
    await user.click(within(breakdown).getByRole("button", { name: /Storage breakdown/ }));
    expect(within(breakdown).getByText("12,000 records")).toBeVisible();
    const order = [...breakdown.querySelectorAll("h3, [data-slot=settings-row] label")].map((el) => el.textContent);
    expect(order[0]).toBe("Folders");
    expect(order.indexOf("Worker workspaces")).toBeLessThan(order.indexOf("Delivered files"));
    expect(order.indexOf("Delivered files")).toBeLessThan(order.indexOf("Database"));
    expect(order.indexOf("Database")).toBeLessThan(order.indexOf("Chat messages"));
    const sizes = [...breakdown.querySelectorAll(".storage-size")].map((el) => el.textContent);
    expect(sizes).toEqual(["12 MB", "4.0 MB", "11 MB", "9.0 MB"]);
  });

  it("orders folders and the database by size and labels the empty review queue", async () => {
    const api = new FakeApi(makeSnapshot({}));
    const base = makeResources([]);
    api.resources = () => ({ status: 200, body: { ...base, directories: [...base.directories].reverse() } });
    api.install();
    renderPanel();
    const database = await screen.findByRole("group", { name: "Database" });
    const workspaces = screen.getByRole("group", { name: "Worker workspaces" });
    const delivered = screen.getByRole("group", { name: "Delivered files" });
    expect(database.compareDocumentPosition(workspaces) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(workspaces.compareDocumentPosition(delivered) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(database).toHaveTextContent("19 MB");
    expect(workspaces).toHaveTextContent("12 MB");
    expect(delivered).toHaveTextContent("4.0 MB");
    expect(screen.getByRole("group", { name: "Needs review" })).toHaveTextContent("None");
  });

  it("shows only the leftover count under the phone Background processes tile", async () => {
    const api = new FakeApi(makeSnapshot({}));
    const withLeaked: ResourcesSnapshot = {
      ...makeResources([]),
      processes: { trackedCount: 2, leakedCount: 1 },
    };
    api.resources = () => ({ status: 200, body: withLeaked });
    api.install();
    render(<ResourcesSettings mobile />);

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

    const dialog = await reviewItem();
    expect(dialog).toHaveTextContent("Unsaved file edits");
    expect(dialog).toHaveTextContent(HELD_WORKTREE.worktreePath);
    expect(dialog).toHaveTextContent("src/auth.ts, src/auth.test.ts");
    expect(within(dialog).getByRole("button", { name: "Keep" })).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Delete" })).toBeVisible();
  });

  it("leads with pending targets and counts kept branches separately", async () => {
    const kept: HeldResourceItem = {
      kind: "git_branch", targetKey: "1:topic", branch: "topic", label: "topic", reason: "unmerged_ended_branch", keptAt: 1,
      repoFolder: "/repo", projectId: 1, projectName: "bellwood", commitsAhead: 2, workerId: 31, bytes: null, detectedAt: 1, samplePaths: [],
    };
    const snapshot = makeResources([HELD_WORKTREE, kept]);
    const api = new FakeApi(makeSnapshot({}));
    api.resources = () => ({ status: 200, body: { ...snapshot, branches: [{ ...snapshot.branches[0]!, unmergedHeldCount: 1 }] } });
    api.install();
    renderPanel();

    const review = await screen.findByRole("group", { name: HELD_WORKTREE.label });
    const storage = screen.getByText("Storage");
    expect(review.compareDocumentPosition(storage) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText("topic")).toBeNull();
    expect(screen.getByRole("button", { name: /Kept/ })).toHaveTextContent("1");
  });

  it("distinguishes visible pending items from the uncapped count when a scan is truncated", async () => {
    const api = new FakeApi(makeSnapshot({}));
    api.resources = () => ({ status: 200, body: { ...makeResources([HELD_WORKTREE]), heldTruncated: true, attentionCount: 9 } });
    api.install();
    renderPanel();

    const review = await screen.findByRole("group", { name: "Pending items shown" });
    expect(review).toHaveTextContent("1 of 9");
    expect(screen.getAllByRole("group", { name: HELD_WORKTREE.label })).toHaveLength(1);
  });

  it("retains the summary-first tiles and standard confirmation surface on the phone", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    api.resources = () => ({ status: 200, body: makeResources([HELD_WORKTREE]) });
    api.install();
    render(<ResourcesSettings mobile />);

    const review = await screen.findByRole("region", { name: "Needs review" });
    const summary = screen.getByRole("region", { name: "Summary" });
    expect(summary.compareDocumentPosition(review) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(summary).getAllByRole("group")).toHaveLength(4);
    expect(within(summary).getByText("3 ready to clean")).toBeVisible();
    expect(summary.querySelector(".settings-grid")).toHaveAttribute("data-kind", "stats");
    expect(within(review).getByText("src/auth.ts, src/auth.test.ts")).toBeVisible();
    await user.click(within(review).getByRole("button", { name: "Delete…" }));
    expect(await screen.findByRole("dialog", { name: "Delete workspace?" })).not.toHaveClass("settings-subsurface");
  });

  it("opens a destructive confirmation dialog before executing Delete", async () => {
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

    const dialog = await reviewItem();
    expect(decisionBodies).toEqual([]);
    await pointerClick(within(dialog).getByRole("switch", { name: "Also delete branch hub/42-fix-auth" }));
    await pointerClick(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(decisionBodies).toEqual([{ kind: "worktree", targetKey: "42", action: "discard", deleteBranch: true }]));
    await waitFor(() => expect(screen.queryByText(HELD_WORKTREE.label)).toBeNull());
  });

  it("keeps branch and process confirmations on their own objects", async () => {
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

    for (const [item, title, target] of [
      [branch, "Delete branch?", "topic (/Users/dev/second repo)"],
      [process, "Stop process?", "PID 42 watch fixtures"],
    ] as const) {
      const dialog = await reviewItem(item.label);
      expect(dialog).toHaveTextContent(title);
      expect(dialog).toHaveTextContent(target);
      expect(within(dialog).queryByRole("switch")).toBeNull();
      await pointerClick(within(dialog).getByRole("button", { name: "Cancel" }));
    }
    expect(api.callsTo("POST", /resources\/decision/)).toHaveLength(0);
  });

  it("does not carry the branch-deletion opt-in from a completed confirmation to another workspace", async () => {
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
    const dialog = await reviewItem();
    expect(dialog).toHaveTextContent(HELD_WORKTREE.worktreePath);
    await pointerClick(within(dialog).getByRole("switch"));
    await pointerClick(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    const second = await reviewItem(next.label);
    expect(second).toHaveTextContent(next.worktreePath);
    expect(within(second).getByRole("switch")).not.toBeChecked();
    await pointerClick(within(second).getByRole("button", { name: "Cancel" }));
    expect(decisions).toEqual([{ kind: "worktree", targetKey: "42", action: "discard", deleteBranch: true }]);
  });

  it("closes the Delete confirmation when its project is removed, and keeps it through a failed refresh", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    onTestFinished(manageReads(qc));
    const api = new FakeApi(makeSnapshot({}));
    let held = [HELD_WORKTREE];
    let status = 200;
    api.resources = () => (status === 200 ? { status, body: makeResources(held) } : { status, body: { error: "busy" } });
    api.install();
    render(<QueryClientProvider client={qc}>{panel}</QueryClientProvider>);
    expect(await reviewItem()).toHaveTextContent("Fix auth flow");

    status = 503;
    await act(() => qc.refetchQueries({ queryKey: RESOURCES_QUERY_KEY(LOCAL_DEVICE) }));
    expect(screen.getByRole("alertdialog").textContent).toContain("Fix auth flow");

    status = 200;
    held = [];
    act(() => revokeReadScope({ kind: "project", device: LOCAL_DEVICE, pmId: 1, projectIds: [1], conversationIds: [] }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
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
        <SettingsDialogFixture open section="resources" device={tokyoId} onOpenChange={() => {}} notify={notify}
          devices={{ devices: [mac, tokyo(status)].map(d => ({ ...d, state: initialState, lastOnlineAt: null })), onChanged: vi.fn() }} />
      </QueryClientProvider>
    );
    const { rerender } = render(panel("online"));
    expect(await reviewItem()).toBeVisible();

    rerender(panel("offline"));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.queryByText("#7 Local task")).toBeNull();
    rerender(panel("online"));
    await user.click(screen.getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: "Mac" }));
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

    await pointerClick(within(await reviewItem()).getByRole("button", { name: "Keep" }));
    const trigger = await screen.findByRole("button", { name: /Kept/ });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(HELD_WORKTREE.label)).toBeNull();
    await user.click(trigger);
    expect(within(await reviewItem()).getByRole("button", { name: "Unkeep" })).toBeVisible();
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

    await screen.findByText("Database");
    const overview = screen.getByRole("region", { name: "Resources" });
    await user.click(within(overview).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/resources$/)).toHaveLength(2));
    expect(api.callsTo("GET", /^\/api\/resources$/)[1]?.query.get("refresh")).toBe("1");

    await user.click(within(overview).getByRole("button", { name: "Clean up" }));
    expect(await within(overview).findByText("Cleaned 25 old records, 2 files, 3 branches")).toBeVisible();

    failCleanup = true;
    await user.click(within(overview).getByRole("button", { name: "Clean up" }));
    expect(await screen.findByRole("alert")).toBeVisible();
  });

  it("keeps the pending count visible on the selected Resources row", () => {
    const api = new FakeApi(makeSnapshot({}));
    api.resources = () => ({ status: 200, body: makeResources([HELD_WORKTREE]) });
    api.install();
    queryClient.setQueryData(RESOURCES_QUERY_KEY(LOCAL_DEVICE), makeResources([HELD_WORKTREE]));

    const { rerender } = render(
      <SettingsDialogFixture open section="general" onOpenChange={() => {}} notify={notify} />,
    );
    const badge = () => screen.getByRole("button", { name: "Resources, 1 waiting for you" }).querySelector(".t-badge");
    expect(badge()).toHaveTextContent("1");

    rerender(
      <SettingsDialogFixture open section="resources" onOpenChange={() => {}} notify={notify} />,
    );
    expect(badge()).toHaveTextContent("1");
  });
});
