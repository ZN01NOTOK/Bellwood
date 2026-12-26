import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverInfoFor, type WorkerRoleDetail, type WorkerRoleView } from "../../shared/index.ts";
import { localClient } from "../client.ts";
import { DeviceScope } from "../device-scope.tsx";
import { MEMORY_PLACEHOLDER } from "../memory-model.ts";
import { FakeApi, makeSnapshot, makeWorkerRoleDetail, makeWorkerRoleView } from "../test-utils.ts";
import { UnsavedGuardProvider } from "../unsaved-guard.tsx";
import { workerRoleDetailQueryKey } from "../worker-roles-model.ts";
import { WorkerRolesRow } from "./WorkerRolesRow.tsx";

let api: FakeApi;
let qc: QueryClient;

beforeEach(() => {
  api = new FakeApi(makeSnapshot({}));
  api.install();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  qc.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderRoles(props: { projectId?: number; pmId?: number; rev?: number; readOnly?: boolean; onOpenWorker?: (id: number) => void } = {}) {
  return render(
    <QueryClientProvider client={qc}>
      <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
        <UnsavedGuardProvider>
          <WorkerRolesRow
            projectId={props.projectId ?? 1}
            pmId={props.pmId ?? 1}
            rev={props.rev ?? 0}
            readOnly={props.readOnly ?? false}
            {...(props.onOpenWorker !== undefined ? { onOpenWorker: props.onOpenWorker } : {})}
          />
        </UnsavedGuardProvider>
      </DeviceScope>
    </QueryClientProvider>,
  );
}

describe("WorkerRolesRow", () => {
  it("lists active and archived roles, validates inline creation with shared rules, and creates a role", async () => {
    const user = userEvent.setup();
    const active = makeWorkerRoleView({ id: 1, name: "reviewer", summary: "Reviews PR diffs", revision: 2, fileCount: 1, findingCount: 1 });
    const archived = makeWorkerRoleView({ id: 2, name: "old-role", summary: "Legacy checklist", archivedAt: 10_000 });
    const details = new Map<number, WorkerRoleDetail>([
      [1, makeWorkerRoleDetail({ ...active, memory: "- [rule] Check diffs.\n" })],
      [2, makeWorkerRoleDetail({ ...archived, memory: "- [rule] Old.\n" })],
    ]);
    let list: WorkerRoleView[] = [active, archived];

    api.getWorkerRoles = () => ({ status: 200, body: { roles: list } });
    api.getWorkerRole = (_projectId, roleId) => ({ status: 200, body: details.get(roleId)! });
    api.postWorkerRole = (projectId, body) => {
      const created = makeWorkerRoleDetail({
        id: 3,
        projectId,
        name: body.name,
        summary: body.summary,
        memory: body.text ?? "",
      });
      details.set(3, created);
      list = [active, created, archived];
      return { status: 201, body: { created: true, changed: true, role: created } };
    };

    const { container } = renderRoles();

    expect(await screen.findByText("reviewer")).toBeInTheDocument();
    expect(screen.getByText("1 issue")).toBeInTheDocument();
    expect(screen.getByText("1 file")).toBeInTheDocument();
    expect(screen.getByText("r2")).toBeInTheDocument();
    expect(container.textContent).not.toContain("\u00b7");

    await user.click(screen.getByRole("button", { name: "New role" }));
    const form = screen.getByRole("form", { name: "Create Worker role" });
    const nameInput = within(form).getByLabelText("Name");
    const summaryInput = within(form).getByLabelText("Summary");
    const memoryInput = within(form).getByLabelText("Memory");
    expect(summaryInput).toHaveAttribute("placeholder", "Use when reviewing PRs");
    expect(memoryInput).toHaveAttribute("placeholder", MEMORY_PLACEHOLDER);

    await user.type(nameInput, "bad（name）");
    expect(within(form).getByText("Role name can't contain parentheses or brackets")).toBeInTheDocument();
    expect(within(form).getByRole("button", { name: "Create role" })).toBeDisabled();

    await user.clear(nameInput);
    await user.type(nameInput, "-leading");
    expect(within(form).getByText("Role name can't start with -")).toBeInTheDocument();

    await user.clear(nameInput);
    await user.type(nameInput, "tester");
    await user.type(summaryInput, "Runs smoke checks");
    await user.click(within(form).getByRole("button", { name: "Create role" }));

    expect(await screen.findByRole("button", { name: "All roles" })).toBeInTheDocument();
    expect(api.callsTo("POST", /^\/api\/projects\/1\/roles$/)).toHaveLength(1);
  });

  it("opens role detail with MemoryEditor, masked Environment, recent 5 Workers, and inline non-solid Archive confirm", async () => {
    const user = userEvent.setup();
    const recentWorkers = Array.from({ length: 5 }, (_, idx) => ({
      workerId: 100 + idx,
      conversationId: 200 + idx,
      title: `Review PR #${idx + 1}`,
      status: idx === 0 ? ("open" as const) : ("ended" as const),
      reportStatus: idx === 0 ? null : idx === 1 ? ("problem" as const) : ("done" as const),
      roleRevision: 2,
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now() - 30_000,
    }));
    const roleDetail = makeWorkerRoleDetail({
      id: 7,
      name: "reviewer",
      summary: "Reviews PR diffs",
      revision: 2,
      memory: "- [rule] Check diffs.\n- [index] checks/list.md: checklist\n",
      recentWorkers,
      changes: [
        {
          id: 1,
          roleId: 7,
          revision: 2,
          actor: "user",
          sessionId: null,
          textBefore: "",
          textAfter: "- [rule] Check diffs.\n",
          summaryBefore: "",
          summaryAfter: "Reviews PR diffs",
          reason: "Added checklist index",
          createdAt: Date.now() - 120_000,
        },
      ],
    });
    let archived = false;
    api.getWorkerRoles = () => ({ status: 200, body: { roles: archived ? [{ ...roleDetail, archivedAt: Date.now() }] : [roleDetail] } });
    api.getWorkerRole = () => ({ status: 200, body: archived ? { ...roleDetail, archivedAt: Date.now() } : roleDetail });
    api.getMemoryTree = () => ({
      status: 200,
      body: {
        items: [
          { path: "checks", bytes: 0, isDir: true, updatedAt: 10 },
          { path: "checks/list.md", bytes: 42, isDir: false, updatedAt: 10 },
        ],
        totalBytes: 42,
      },
    });
    api.getMemoryEnv = () => ({ status: 200, body: { entries: [{ key: "REVIEW_TOKEN", value: "sec_987654" }] } });
    api.deleteWorkerRole = () => {
      archived = true;
      return { status: 200, body: { roleId: 7, name: "reviewer", alreadyArchived: false } };
    };

    const onOpenWorker = vi.fn();
    const { container } = renderRoles({ onOpenWorker });

    await user.click(await screen.findByRole("button", { name: /reviewer/ }));

    expect(await screen.findByLabelText("Summary")).toHaveAttribute("placeholder", "Use when reviewing PRs");
    expect(await screen.findByRole("progressbar", { name: "Resident memory usage" })).toBeInTheDocument();
    expect(await screen.findByText("list.md")).toBeInTheDocument();
    expect((await screen.findByLabelText("Value for REVIEW_TOKEN") as HTMLInputElement).type).toBe("password");

    const recentList = screen.getByRole("list", { name: "Recent Workers" });
    expect(within(recentList).getAllByRole("listitem")).toHaveLength(5);
    expect(recentList.querySelector("svg.loading-ring")).not.toBeNull();
    expect([...recentList.querySelectorAll("svg.work-status-icon")].map(icon => icon.getAttribute("data-work-status")))
      .toEqual(["running", "waiting_pm", "done", "done", "done"]);
    expect(within(recentList).getByText("Working")).toBeVisible();
    expect(within(recentList).getByText("Problem")).toBeVisible();
    expect(within(recentList).getAllByText("Done")).toHaveLength(3);
    await user.click(within(recentList).getByRole("button", { name: /Review PR #1/ }));
    expect(onOpenWorker).toHaveBeenCalledWith(200);

    await user.click(screen.getByRole("button", { name: "Archive role" }));
    expect(screen.getByText(/Archive "reviewer"\?/)).toBeVisible();
    expect(api.callsTo("DELETE", /^\/api\/projects\/1\/roles\/7$/)).toHaveLength(0);
    const confirmArchiveBtn = screen.getByRole("button", { name: "Archive role" });
    expect(confirmArchiveBtn).toHaveClass("info-action-danger");
    expect(container.querySelector(".btn-solid")).toBeNull();
    expect(container.innerHTML).not.toMatch(/#d92d20/i);
    expect(container.textContent).not.toContain("\u00b7");

    await user.click(confirmArchiveBtn);
    await waitFor(() => {
      expect(api.callsTo("DELETE", /^\/api\/projects\/1\/roles\/7$/)).toHaveLength(1);
    });
    expect(await screen.findByText("No Worker roles yet")).toBeInTheDocument();
  });

  it("keeps newly saved role detail when an overlapping slow GET resolves with an older revision", async () => {
    const user = userEvent.setup();
    const initialDetail = makeWorkerRoleDetail({
      id: 7,
      projectId: 1,
      name: "reviewer",
      summary: "OLD_SUMMARY",
      revision: 1,
      memory: "- [rule] old.\n",
    });
    const updatedDetail = makeWorkerRoleDetail({
      ...initialDetail,
      summary: "NEW_SUMMARY",
      revision: 2,
    });
    let detailGetCount = 0;
    let resolveSlowDetailGet!: (reply: { status: number; body: WorkerRoleDetail }) => void;

    api.getWorkerRoles = () => ({ status: 200, body: { roles: [initialDetail] } });
    api.getWorkerRole = () => {
      detailGetCount += 1;
      if (detailGetCount === 1) return { status: 200, body: initialDetail };
      return new Promise((resolve) => {
        resolveSlowDetailGet = resolve;
      });
    };
    api.putWorkerRole = () => ({ status: 200, body: { created: false, changed: true, role: updatedDetail } });

    const { rerender } = renderRoles({ projectId: 1, pmId: 1, rev: 0 });
    await user.click(await screen.findByRole("button", { name: /reviewer/ }));
    const summaryInput = (await screen.findByLabelText("Summary")) as HTMLInputElement;
    expect(summaryInput.value).toBe("OLD_SUMMARY");
    expect(screen.getByText("r1")).toBeInTheDocument();

    rerender(
      <QueryClientProvider client={qc}>
        <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
          <UnsavedGuardProvider>
            <WorkerRolesRow projectId={1} pmId={1} rev={1} readOnly={false} />
          </UnsavedGuardProvider>
        </DeviceScope>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(detailGetCount).toBe(2));

    await user.clear(summaryInput);
    await user.type(summaryInput, "NEW_SUMMARY");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("r2")).toBeInTheDocument();

    resolveSlowDetailGet({ status: 200, body: initialDetail });
    await waitFor(() => expect(qc.isFetching({ queryKey: workerRoleDetailQueryKey(null, 1, 7) })).toBe(0));

    expect(screen.getByText("r2")).toBeInTheDocument();
    expect((screen.getByLabelText("Summary") as HTMLInputElement).value).toBe("NEW_SUMMARY");
    expect(qc.getQueryData<WorkerRoleDetail>(workerRoleDetailQueryKey(null, 1, 7))?.revision).toBe(2);

    const memoryUpdatedDetail = makeWorkerRoleDetail({
      ...updatedDetail,
      revision: 3,
      memory: "- [rule] updated.\n",
    });
    api.putWorkerRole = () => ({ status: 200, body: { created: false, changed: true, role: memoryUpdatedDetail } });

    rerender(
      <QueryClientProvider client={qc}>
        <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
          <UnsavedGuardProvider>
            <WorkerRolesRow projectId={1} pmId={1} rev={2} readOnly={false} />
          </UnsavedGuardProvider>
        </DeviceScope>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(detailGetCount).toBe(3));

    const memoryInput = screen.getByRole("textbox", { name: /memory/i }) as HTMLTextAreaElement;
    await user.clear(memoryInput);
    await user.paste("- [rule] updated.\n");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("r3")).toBeInTheDocument();

    resolveSlowDetailGet({ status: 200, body: updatedDetail });
    await waitFor(() => expect(qc.isFetching({ queryKey: workerRoleDetailQueryKey(null, 1, 7) })).toBe(0));

    expect(screen.getByText("r3")).toBeInTheDocument();
    expect((screen.getByRole("textbox", { name: /memory/i }) as HTMLTextAreaElement).value).toBe("- [rule] updated.\n");
    expect(qc.getQueryData<WorkerRoleDetail>(workerRoleDetailQueryKey(null, 1, 7))?.revision).toBe(3);
  });

  it("does not navigate or mutate the new project when in-flight create or archive settles after switching projects", async () => {
    const user = userEvent.setup();
    const p1Role = makeWorkerRoleDetail({ id: 7, projectId: 1, name: "p1-reviewer", summary: "Project 1 reviewer" });
    const p2Role = makeWorkerRoleDetail({ id: 88, projectId: 2, name: "p2-tester", summary: "Project 2 tester" });
    const createdP1Role = makeWorkerRoleDetail({ id: 99, projectId: 1, name: "p1-new", summary: "Created on P1" });
    let resolveCreate!: (reply: { status: number; body: { created: boolean; changed: boolean; role: WorkerRoleDetail } }) => void;
    let resolveArchive!: (reply: { status: number; body: { roleId: number; name: string; alreadyArchived: boolean } }) => void;

    api.getWorkerRoles = (projectId) => ({
      status: 200,
      body: { roles: projectId === 1 ? [p1Role] : [p2Role] },
    });
    api.getWorkerRole = (projectId, roleId) => {
      if (projectId === 1 && roleId === 7) return { status: 200, body: p1Role };
      if (projectId === 2 && roleId === 88) return { status: 200, body: p2Role };
      return { status: 404, body: { error: "not_found", message: "Role not found" } };
    };
    api.postWorkerRole = () =>
      new Promise((resolve) => {
        resolveCreate = resolve;
      });
    api.deleteWorkerRole = () =>
      new Promise((resolve) => {
        resolveArchive = resolve;
      });

    const onRolesChanged = vi.fn();
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
          <UnsavedGuardProvider>
            <WorkerRolesRow projectId={1} pmId={1} rev={0} readOnly={false} onRolesChanged={onRolesChanged} />
          </UnsavedGuardProvider>
        </DeviceScope>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("p1-reviewer")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "New role" }));
    const form = screen.getByRole("form", { name: "Create Worker role" });
    await user.type(within(form).getByLabelText("Name"), "p1-new");
    await user.type(within(form).getByLabelText("Summary"), "Created on P1");
    await user.click(within(form).getByRole("button", { name: "Create role" }));
    await waitFor(() => expect(api.callsTo("POST", /^\/api\/projects\/1\/roles$/)).toHaveLength(1));

    rerender(
      <QueryClientProvider client={qc}>
        <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
          <UnsavedGuardProvider>
            <WorkerRolesRow projectId={2} pmId={2} rev={0} readOnly={false} onRolesChanged={onRolesChanged} />
          </UnsavedGuardProvider>
        </DeviceScope>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("p2-tester")).toBeInTheDocument();

    resolveCreate({ status: 201, body: { created: true, changed: true, role: createdP1Role } });
    await waitFor(() => expect(qc.isMutating()).toBe(0));

    expect(screen.queryByRole("button", { name: "All roles" })).not.toBeInTheDocument();
    expect(screen.getByText("p2-tester")).toBeInTheDocument();
    expect(api.callsTo("GET", /^\/api\/projects\/2\/roles\/99$/)).toHaveLength(0);
    expect(onRolesChanged).not.toHaveBeenCalled();

    rerender(
      <QueryClientProvider client={qc}>
        <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
          <UnsavedGuardProvider>
            <WorkerRolesRow projectId={1} pmId={1} rev={0} readOnly={false} onRolesChanged={onRolesChanged} />
          </UnsavedGuardProvider>
        </DeviceScope>
      </QueryClientProvider>,
    );
    await user.click(await screen.findByRole("button", { name: /p1-reviewer/ }));
    await screen.findByLabelText("Summary");
    await user.click(screen.getByRole("button", { name: "Archive role" }));
    await user.click(screen.getByRole("button", { name: "Archive role" }));
    await waitFor(() => expect(api.callsTo("DELETE", /^\/api\/projects\/1\/roles\/7$/)).toHaveLength(1));

    rerender(
      <QueryClientProvider client={qc}>
        <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
          <UnsavedGuardProvider>
            <WorkerRolesRow projectId={2} pmId={2} rev={0} readOnly={false} onRolesChanged={onRolesChanged} />
          </UnsavedGuardProvider>
        </DeviceScope>
      </QueryClientProvider>,
    );
    await user.click(await screen.findByRole("button", { name: /p2-tester/ }));
    expect(await screen.findByDisplayValue("Project 2 tester")).toBeInTheDocument();

    resolveArchive({ status: 200, body: { roleId: 7, name: "p1-reviewer", alreadyArchived: false } });
    await waitFor(() => expect(qc.isMutating()).toBe(0));

    expect(screen.getByRole("button", { name: "All roles" })).toBeInTheDocument();
    expect(screen.getByDisplayValue("Project 2 tester")).toBeInTheDocument();
    expect(onRolesChanged).not.toHaveBeenCalled();
  });

  it("renders objective scorecard metrics, revision delta, and project no-role baseline without middle dots", async () => {
    const user = userEvent.setup();
    const nowMs = Date.now();
    const bareBaseline = {
      uses7d: 2,
      uses14d: 4,
      lastUsedAt: nowMs - 3_600_000,
      settled14d: 0,
      firstPass14d: 0,
      deliveredReviewFail: { count: 0, total: 0 },
      asReviewerFail: { count: 0, total: 0 },
      rework: { count: 1, total: 4 },
      timeout: { count: 0, total: 4 },
      problem: { count: 1, total: 4 },
    };
    const roleDetail = makeWorkerRoleDetail({
      id: 11,
      name: "builder",
      summary: "Implements features",
      revision: 2,
      scorecard: {
        uses7d: 3,
        uses14d: 5,
        lastUsedAt: nowMs - 1_800_000,
        settled14d: 4,
        firstPass14d: 3,
        deliveredReviewFail: { count: 1, total: 3 },
        asReviewerFail: { count: 0, total: 0 },
        rework: { count: 1, total: 5 },
        timeout: { count: 0, total: 5 },
        problem: { count: 0, total: 5 },
        revisionCount: 1,
        byRevision: [
          { revision: 2, uses: 3, settled: 2, firstPass: 2, rework: 0, deliveredReviewFail: 0, deliveredReviewTotal: 2 },
          { revision: 1, uses: 2, settled: 2, firstPass: 1, rework: 1, deliveredReviewFail: 1, deliveredReviewTotal: 1 },
        ],
        revisionComparison: {
          beforeRevisionMax: 1,
          currentRevision: 2,
          before: { count: 1, total: 2 },
          after: { count: 2, total: 2 },
        },
      },
      bareBaseline,
    });
    api.getWorkerRoles = () => ({ status: 200, body: { roles: [roleDetail], bareBaseline } });
    api.getWorkerRole = () => ({ status: 200, body: roleDetail });

    const { container } = renderRoles();

    expect(await screen.findByText("builder")).toBeInTheDocument();
    expect(screen.getByText("3/5 runs, 75% pass")).toBeInTheDocument();
    const baselineRegion = screen.getByRole("region", { name: "No-role baseline (14d)" });
    expect(within(baselineRegion).getByText("—")).toBeInTheDocument();
    expect(container.textContent).not.toContain("\u00b7");

    await user.click(screen.getByRole("button", { name: /builder/ }));
    const scorecardRegion = await screen.findByRole("region", { name: "Scorecard (14d)" });
    expect(within(scorecardRegion).getByText("3 / 5")).toBeInTheDocument();
    expect(within(scorecardRegion).getByText("r2 (1 edit)")).toBeInTheDocument();
    expect(within(scorecardRegion).getByText("75% (3/4)")).toBeInTheDocument();
    expect(within(scorecardRegion).getByText("33% (1/3)")).toBeInTheDocument();
    expect(within(scorecardRegion).getByText("50% to 100%")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /By revision/ }));
    expect(screen.getByText("3 runs, 100% pass (2/2), FAIL 0/2")).toBeInTheDocument();
    expect(screen.getByText("2 runs, 50% pass (1/2), FAIL 1/1")).toBeInTheDocument();
    expect(container.textContent).not.toContain("\u00b7");
  });

  it("hides no-role baseline section when project has zero bare workers in 14d", async () => {
    const role = makeWorkerRoleView({ id: 1, name: "reviewer", summary: "Reviews PR diffs" });
    api.getWorkerRoles = () => ({ status: 200, body: { roles: [role] } });
    renderRoles();
    expect(await screen.findByText("reviewer")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "No-role baseline (14d)" })).not.toBeInTheDocument();
  });
});
