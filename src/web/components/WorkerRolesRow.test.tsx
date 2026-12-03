import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverInfoFor, type WorkerRoleDetail, type WorkerRoleView } from "../../shared/index.ts";
import { localClient } from "../client.ts";
import { DeviceScope } from "../device-scope.tsx";
import { FakeApi, makeSnapshot, makeWorkerRoleDetail, makeWorkerRoleView } from "../test-utils.ts";
import { UnsavedGuardProvider } from "../unsaved-guard.tsx";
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
      status: idx === 0 ? ("running" as const) : ("ended" as const),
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

    expect(await screen.findByRole("progressbar", { name: "Resident memory usage" })).toBeInTheDocument();
    expect(await screen.findByText("list.md")).toBeInTheDocument();
    expect((await screen.findByLabelText("Value for REVIEW_TOKEN") as HTMLInputElement).type).toBe("password");

    const recentList = screen.getByRole("list", { name: "Recent Workers" });
    expect(within(recentList).getAllByRole("listitem")).toHaveLength(5);
    await user.click(within(recentList).getByRole("button", { name: /Review PR #1/ }));
    expect(onOpenWorker).toHaveBeenCalledWith(200);

    // Inline archive confirmation uses text danger action, never a solid red button.
    await user.click(screen.getByRole("button", { name: "Archive role" }));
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
});
