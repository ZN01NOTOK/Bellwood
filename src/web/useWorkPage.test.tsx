import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WORK_CAPABILITIES, type GroupReport, type HistoryItem, type WorkPage } from "../shared/task-groups.ts";
import { createClient, type HubClient } from "./client.ts";
import { ThreadCard } from "./components/ThreadCard.tsx";
import { CompletedGroupRow } from "./components/CompletedTab.tsx";
import { workerEventOf } from "../shared/domain.ts";
import { DeviceScope } from "./device-scope.tsx";
import { workersOf } from "./selectors.ts";
import { applyChange, initialState, reducer } from "./state.ts";
import { changeOf, makeConvSnapshot, makeMessage, makePm, makeSession, makeSnapshot, makeWorkerLine } from "./test-utils.ts";
import { workItemsOf } from "./work-overview-model.ts";
import { useWorkPage } from "./useWorkPage.ts";
import { WorkVisit, type WorkAccess } from "./work-visit.ts";
import { groupSummary, reportLabel, reportStatus, sourceLabel } from "./worker-facts.ts";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("keeps an earlier failed review distinct from a successful turn in the original PM card", () => {
  const line = workerEventOf(makeWorkerLine({ id: 5, line: {
    event: "report", status: "done", taskGroupAtReport: null, reportedVerdict: "FAIL",
  } }))!;
  render(<ThreadCard line={line} open={false} onOpen={vi.fn()} />);
  expect(screen.getByRole("article").dataset.tone).toBe("danger");
  expect(screen.getByRole("button").getAttribute("aria-label")).toContain("Reported review failure");
});

it("distinguishes a pending user approval from an idle failed review and PM wait", () => {
  const taskGroup = { id: 12, name: "Review" };
  const report = makeWorkerLine({ id: 3, conversationId: 1, line: {
    event: "report", reportedVerdict: "FAIL", status: "done", taskGroupAtReport: taskGroup,
  } });
  const state = reducer(initialState, { type: "loaded", snapshot: makeSnapshot({
    pms: [makePm({ id: 1 })], workCapabilities: { ...WORK_CAPABILITIES, windows: true },
    conversations: [makeConvSnapshot([report], { conversation: { id: 1, pmId: 1 } }),
      ...[3, 4].map(workerId => ({ taskGroup, ...makeConvSnapshot([], { workerId, conversation: { kind: "worker", id: workerId * 10, pmId: 1 } }) }))],
    sessions: [3, 4].map(id => makeSession({ sessionId: id, conversationId: id * 10, pmId: 1, activity: "idle" })),
  }) });
  const ask = makeMessage({ id: 4, conversationId: 1, meta: { needsUser: true, sandboxApprovalRef: { approvalId: 11, workerId: 4 } } });
  const waiting = applyChange(state, changeOf(state.seq + 1, "message.created", { message: ask }));
  const workers = workersOf(waiting, 1);
  expect(groupSummary(workers)).toEqual(["1 waiting on you", "1 failed"]);
  expect(groupSummary([...workers, { ...workers[0]!, conversationId: 60, workerId: 6, activityUnknown: true, sandboxApprovalPending: false },
    { ...workers[0]!, conversationId: 70, workerId: 7, activity: "working", sandboxApprovalPending: false }]))
    .toEqual(["1 waiting on you", "1 failed", "1 working", "1 active"]);
  expect(workItemsOf([], workers)).toMatchObject([{ groupId: 12, status: "waiting" }]);
  const resolved = applyChange(waiting, changeOf(waiting.seq + 1, "message.updated", { message: { ...ask, meta: { ...ask.meta, answered: true } } }));
  expect(groupSummary(workersOf(resolved, 1))).toEqual(["1 failed", "1 waiting for PM"]);
  expect(resolved.workRevision?.[1]).toBe(resolved.seq);
});

it("keeps failures, unverified reviews and bare endings separate from reported success", () => {
  const report: GroupReport = { workerId: 2, pmConversationId: 1, messageId: 9, createdAt: 10,
    summary: null, status: "done", source: { kind: "ungrouped" } };
  expect(reportStatus(report, undefined, "done")).toBe("done");
  expect(reportStatus(report, undefined, "ended")).toBe("done");
  expect(reportStatus(report)).toBeNull();
  expect(reportStatus(null, undefined, "ended")).toBeNull();
  expect(reportStatus(null, undefined, "done")).toBeNull();
  expect(reportStatus(report, undefined, "cancelled")).toBe("cancelled");
  expect(reportStatus(report, "turn_failed", "done")).toBe("failed");
  expect(reportStatus(report, "worktree_failed", "cancelled")).toBe("failed");
  const withReport = (patch: Partial<GroupReport>) => reportStatus({ ...report, ...patch }, undefined, "done");
  expect(withReport({ reportedVerdict: "FAIL" })).toBe("failed");
  expect(withReport({ reportedVerdict: "PASS" })).toBeNull();
  expect(withReport({ reportedCommit: "a".repeat(40) })).toBeNull();
  expect(withReport({ status: "gave_up" })).toBe("failed");
  expect(withReport({ status: "problem" })).toBe("flagged");
  expect(withReport({ status: "unformatted" })).toBeNull();
});

it("qualifies partial legacy history counts and keeps the phone group unchanged", () => {
  const item: HistoryItem = { kind: "worker", conversationId: 3, workerId: 2, title: "Export", finishedAt: 10, outcome: "done", prUrl: null };
  const group = (desktop: boolean) => <CompletedGroupRow desktop={desktop} partial groupKey="checks" name="Checks"
    items={[item, { ...item, conversationId: 4, workerId: 3, outcome: "cancelled" }]} finishedAt={10} isExpanded={false} onToggle={vi.fn()} />;
  const { rerender } = render(group(false));
  expect(screen.getByRole("button", { name: "Checks, 2 Workers" }).querySelector('[data-status="done"]')).not.toBeNull();
  rerender(group(true));
  const row = screen.getByRole("button", { name: "Checks, 2 Workers shown" });
  expect(row.querySelector(".work-group-icon")).not.toBeNull();
  expect(row.querySelector("[data-status]")).toBeNull();
});

function access(pmId: number, online = true): WorkAccess {
  return { pageId: "same", pmId, pmConversationId: 3, online, revision: "1", visible: true,
    visit: new WorkVisit({ view: "history" }), open: vi.fn(), back: vi.fn(), reset: vi.fn(), revoke: vi.fn() };
}

function List({ scope }: { scope: WorkAccess }) {
  const list = useWorkPage(scope, { window: "groups", search: "Export" });
  return <div>
    {list.pages.map(p => p.kind === "groups" && p.items.map(item => <span key={item.id}>{item.name}</span>))}
    <button onClick={list.next}>Next</button>
    <button onClick={list.previous}>Previous</button>
    {list.failed && <button onClick={list.retry}>Retry</button>}
  </div>;
}
function view(client: HubClient, scope: WorkAccess) {
  return <DeviceScope client={client} server={makeSnapshot().server}><List scope={scope} /></DeviceScope>;
}

const response = (name: string, pmId = 1, id = 12): WorkPage => ({
  kind: "groups", pmId, revision: 1, items: [{ id, name }], next: null,
});

it("discards a late read after changing devices, dropping offline and switching projects with identical group numbers", async () => {
  const remote = createClient("0f0e0d0c-0b0a-4908-8706-050403020100");
  const local = createClient(null);
  let release!: (page: WorkPage) => void;
  const held = vi.spyOn(local, "fetchWorkPage").mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const read = vi.spyOn(remote, "fetchWorkPage").mockResolvedValueOnce(response("Remote")).mockResolvedValueOnce(response("Other PM", 2));
  const { rerender } = render(view(local, access(1)));
  await waitFor(() => expect(held).toHaveBeenCalledOnce());
  rerender(view(remote, access(1)));
  await screen.findByText("Remote");
  expect(held.mock.calls[0]![2].aborted).toBe(true);
  await act(async () => release(response("Local")));
  expect(screen.queryByText("Local")).toBeNull();
  rerender(view(remote, access(1, false)));
  expect(screen.queryByText("Remote")).toBeNull();
  expect(read).toHaveBeenCalledTimes(1);
  rerender(view(remote, access(2)));
  await screen.findByText("Other PM");
  expect(read.mock.calls.map(c => c[0])).toEqual([1, 2]);
});

it("moves the eight-page window both ways and replaces a stale version at the saved entity", async () => {
  const client = createClient(null);
  const scope = access(1);
  const read = vi.spyOn(client, "fetchWorkPage").mockImplementation(async (_, q) => {
    const id = Number(q.cursor ?? 1);
    return { ...response("Match " + id, 1, id), next: String(id + 1), previous: id === 1 ? null : String(id - 1) };
  });
  render(view(client, scope));
  await screen.findByText("Match 1");
  for (let i = 2; i <= 9; i++) {
    act(() => screen.getByText("Next").click());
    await screen.findByText("Match " + i);
  }
  expect(screen.queryByText("Match 1")).toBeNull();
  act(() => screen.getByText("Previous").click());
  await screen.findByText("Match 1");
  expect(screen.queryByText("Match 9")).toBeNull();
  scope.visit.remember({ key: "group:7", offset: 0, control: "title" });
  read.mockRestore();
  const fetch = vi.fn().mockResolvedValueOnce(new Response("{}", { status: 409 }))
    .mockResolvedValueOnce(new Response(JSON.stringify(response("Refreshed"))));
  vi.stubGlobal("fetch", fetch);
  act(() => screen.getByText("Next").click());
  await screen.findByText("Refreshed");
  expect(screen.queryByText("Match 1")).toBeNull();
  expect(fetch.mock.calls[1]![0]).toContain("around=group%3A7");
});

it("never upgrades a self-reported result or rewrites absent provenance", () => {
  const r: GroupReport = { workerId: 8, pmConversationId: 5, messageId: 17, createdAt: 1, summary: null, status: "done",
    reportedVerdict: "FAIL", reportedCommit: "a".repeat(40), source: { kind: "unknown" } };
  expect(reportStatus(r)).toBe("failed");
  expect(reportLabel(r)).toBe("Reported review failure");
  expect(reportLabel({ ...r, reportedVerdict: "PASS" })).toBe("Review not verified");
  expect(reportLabel({ ...r, reportedVerdict: "PASS", status: "gave_up" })).toBe("Gave up");
  expect(reportLabel(null)).toBe("Worker ended");
  expect(sourceLabel(r)).toBe("Group unknown");
  expect(sourceLabel({ ...r, source: { kind: "ungrouped" } })).toBe("Ungrouped");
});

it("drops previously loaded rows when the object disappears during paging", async () => {
  const client = createClient(null);
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ ...response("Removed"), next: "next" })))
    .mockResolvedValueOnce(new Response("{}", { status: 404 }))
    .mockResolvedValueOnce(new Response(JSON.stringify(response("Fresh"))));
  vi.stubGlobal("fetch", fetch);
  render(view(client, access(1)));
  await screen.findByText("Removed");
  act(() => screen.getByText("Next").click());
  await waitFor(() => expect(screen.queryByText("Removed")).toBeNull());
  act(() => screen.getByText("Retry").click());
  await screen.findByText("Fresh");
  expect(fetch.mock.calls[2]![0]).not.toContain("cursor=");
});
