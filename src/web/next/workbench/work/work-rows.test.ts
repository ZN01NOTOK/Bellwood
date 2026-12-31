import { expect, it } from "vitest";
import type { GroupEvent, GroupMember, GroupReport, WorkPage } from "../../../../shared/task-groups.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { liveOf, memberOf, reportOf } from "../../../test-work-window.ts";
import { activeLines, homeLines } from "./group-order.ts";
import { dayAndTime, timeOrDay } from "./times.ts";
import { activeFact, endedFact, eventFact } from "./work-rows.ts";

const GROUP = { id: 12, name: "Payment fixes" };
const NOW = new Date(2026, 10, 24, 15).getTime();
const at = (day: number, hour: number, minute: number) => new Date(2026, 10, day, hour, minute).getTime();
const page = (items: GroupMember[]): WorkPage => ({ kind: "members", pmId: 1, revision: 1, group: GROUP, items, next: null });
const report = reportOf(1, 9);

it.each<[string, Partial<GroupMember>, object]>([
  ["needs you", { sandboxApprovalPending: true }, { state: "needsYou", end: "", rank: 0 }],
  ["works", { activity: "working" }, { state: "working", end: "", timed: true, rank: 1 }],
  ["prepares", { activity: null, preparing: true }, { state: "working", end: "Preparing", timed: false, rank: 1 }],
  ["runs in the background", { activity: "background" }, { state: "working", end: "In background", rank: 1 }],
  ["stops", { activity: "stopping" }, { state: "working", end: "Stopping", rank: 1 }],
  ["is queued", { activity: null, preparing: true, queued: true }, { state: "waiting", end: "Queued", rank: 1 }],
  ["waits for the PM", {}, { state: "waiting", end: "Waiting for PM", rank: 2 }],
  ["is flagged", { latestReport: { ...report, status: "problem" } }, { state: "waiting", end: "Flagged for PM", rank: 2 }],
  ["failed its turn", { failure: "turn_failed" }, { state: "error", end: "Turn failed", rank: 3 }],
  ["was not set up", { failure: "worktree_failed" }, { state: "error", end: "Setup failed", rank: 3 }],
  ["did not pass review", { latestReport: { ...report, reportedVerdict: "FAIL" } }, { state: "error", end: "Review failed", rank: 3 }],
  ["gave up", { latestReport: { ...report, status: "gave_up" } }, { state: "error", end: "Gave up", rank: 3 }],
])("says when a Worker %s", (_, over, expected) => {
  expect(activeFact(memberOf(1, over))).toMatchObject(expected);
});

it("claims nothing for an activity that is not known", () => {
  expect(activeFact(memberOf(1, { activity: null }))).toEqual({ state: "notDone", end: "Active", rank: 4, timed: false });
});

it("follows the live list, unless that says the Worker is over before the group does", () => {
  const member = memberOf(1, { activity: "idle" });
  expect(activeFact(member, liveOf(member, GROUP, { activity: "working" }))).toMatchObject({ state: "working", timed: true });
  expect(activeFact(member, liveOf(member, GROUP, { ended: true }))).toMatchObject({ end: "Waiting for PM" });
  expect(activeFact(null, liveOf(member, GROUP, { tone: "danger" }))).toMatchObject({ state: "error", end: "Failed" });
});

it("tells a normal end from work that failed, was not verified or was cancelled", () => {
  const fact = { sha: "a".repeat(40), verification: "verified", reason: null, checkedAt: 1 } as const;
  const ended = (over: Partial<GroupMember>) => endedFact(memberOf(1, { status: "ended", endedAt: at(24, 14, 32), ...over }), NOW);
  const answered = (over: Partial<GroupReport>, outcome?: GroupMember["outcome"]) => ended({ latestReport: { ...report, ...over }, outcome });
  const done = { state: "done", end: "14:32" };
  const words = { status: "unformatted", summary: "Fixed" } as const;
  for (const outcome of ["done", "ended", undefined] as const) {
    for (const over of [{}, { status: "problem" }, words, { ...words, summary: " " }, { reportedCommit: "7c1e0f4" }, { reportedVerdict: "PASS", reviewFact: fact }] as const) {
      expect(answered(over, outcome)).toEqual(done);
    }
    expect(answered({ reportedVerdict: "PASS" }, outcome)).toEqual({ state: "error", end: "Review not verified" });
    expect(answered({ reportedVerdict: "PASS", reviewFact: { ...fact, verification: "pending" } }, outcome)).toEqual({ state: "error", end: "Verification pending" });
    expect(answered({ reportedVerdict: "FAIL", reviewFact: { ...fact, replaced: true } }, outcome)).toEqual({ state: "error", end: "Review superseded" });
    expect(answered({ reportedVerdict: "FAIL", reviewFact: fact }, outcome)).toEqual({ state: "error", end: "Review failed" });
    expect(answered({ status: "gave_up" }, outcome)).toEqual({ state: "error", end: "Gave up" });
  }
  expect(answered({ ...words, summary: "" }, "cancelled")).toEqual(done);
  for (const over of [{}, words]) expect(answered(over, "cancelled")).toEqual({ state: "cancelled", end: "Cancelled" });
  expect(ended({ outcome: "cancelled" })).toEqual({ state: "cancelled", end: "Cancelled" });
  expect(ended({})).toEqual({ state: "cancelled", end: "Cancelled" });
  expect(ended({ outcome: "ended" })).toEqual(done);
  expect(ended({ latestReport: report, failure: "turn_failed" })).toEqual({ state: "error", end: "Turn failed" });
  expect(ended({ outcome: "ended", endedAt: at(23, 9, 5) })).toEqual({ state: "done", end: "Yesterday" });
});

it("has a mark for every Worker, whatever its record says", () => {
  const facts = [undefined, ...(["pending", "verified", "invalid", "unavailable", "superseded"] as const).map((verification) => ({ sha: "a", verification, reason: null, checkedAt: null }))];
  const reports = [null, ...([null, "done", "problem", "gave_up", "unformatted"] as const).flatMap((status) => [null, "", "Fixed"].flatMap((summary) =>
    [null, "PASS", "FAIL"].flatMap((verdict) => facts.map((reviewFact): GroupReport => ({ ...report, status, summary, reportedVerdict: verdict as GroupReport["reportedVerdict"], reviewFact })))))];
  const marks = new Set<string | undefined>();
  for (const latestReport of reports) {
    for (const failure of [undefined, "turn_failed", "worktree_failed"] as const) {
      for (const outcome of [undefined, "done", "ended", "cancelled", "failed"] as const) marks.add(endedFact({ latestReport, failure, outcome, endedAt: null }, NOW).state);
      for (const activity of [null, "idle", "working", "preparing", "background", "stopping"] as const) marks.add(activeFact(memberOf(1, { latestReport, failure, activity })).state);
    }
  }
  expect(marks).toEqual(new Set(["done", "error", "cancelled", "waiting", "working", "notDone"]));
});

it("writes a time by how far back it is", () => {
  expect(timeOrDay(at(22, 9, 5), NOW)).toBe("Nov 22");
  expect(dayAndTime(at(24, 9, 5), NOW)).toBe("Today 09:05");
  expect(dayAndTime(at(23, 17, 20), NOW)).toBe("Yesterday 17:20");
});

it("names what happened, and leaves out a title that nobody at hand knows", () => {
  const event = (over: Partial<GroupEvent>): GroupEvent => ({
    eventId: 1, groupId: 12, kind: "joined", at: at(24, 14, 37), workerId: 24, otherGroupId: null, previousName: null, name: null, legacyLabel: null, messageId: null, ...over,
  });
  const titleOf = (id: number) => (id === 23 ? "Add failover tests" : undefined);
  expect(eventFact(event({ workerId: 23 }), titleOf)).toEqual({ name: "#23 Add failover tests", end: "Joined 14:37" });
  expect(eventFact(event({ otherGroupId: 9 }), titleOf)).toEqual({ name: "#24", end: "Moved from G9 14:37" });
  expect(eventFact(event({ kind: "left", otherGroupId: 9 }), titleOf).end).toBe("Moved to G9 14:37");
  expect(eventFact(event({ kind: "left" }), titleOf).end).toBe("Left 14:37");
  expect(eventFact(event({ kind: "ended" }), titleOf).end).toBe("Ended 14:37");
  expect(eventFact(event({ kind: "renamed", workerId: null, name: "Payment fixes" }), titleOf)).toEqual({ icon: "renamed", name: "Renamed to Payment fixes", end: "14:37" });
  expect(eventFact(event({ kind: "report", report }), titleOf)).toEqual({ icon: "report", name: "#24", end: "Reported 14:37", report });
  expect(eventFact(event({ kind: "report", report: { ...report, status: "problem" } }), titleOf).end).toBe("Flagged 14:37");
  expect(eventFact(event({ kind: "report", report: { ...report, status: "gave_up" } }), titleOf)).toMatchObject({ state: "error", end: "Gave up 14:37" });
  expect(eventFact(event({ kind: "report", report: null }), titleOf)).toEqual({ icon: "report", name: "#24", end: "Report gone" });
});

it("puts everybody in one order: needs you, at work or queued, waiting for the PM, failed, not known", () => {
  const members = [
    memberOf(9, { activity: null }), memberOf(8, { failure: "turn_failed" }), memberOf(7), memberOf(6, { activity: "working" }),
    memberOf(5, { activity: null, preparing: true, queued: true }), memberOf(4, { sandboxApprovalPending: true }), memberOf(3),
  ];
  expect(activeLines([page(members)], [], [], 12).map((line) => line.workerId)).toEqual([4, 5, 6, 3, 7, 8, 9]);
});

it("adds from the live list only who is in this group, still open, and in neither half", () => {
  const live = (id: number, over: Partial<WorkerEntry> = {}) => liveOf(memberOf(id), GROUP, over);
  const workers = [live(1), live(2), live(3), live(4, { ended: true }), live(5, { taskGroup: { id: 9, name: "Other" } })];
  expect(activeLines([page([memberOf(1)])], [page([memberOf(2)])], workers, 12).map((line) => line.workerId)).toEqual([1, 3]);
});

it("sums a task group up in one row: whoever needs attention first, and how many are at work", () => {
  const inGroup = (id: number, taskGroup: { id: number; name: string }, over: Partial<WorkerEntry> = {}) => liveOf(memberOf(id), taskGroup, over);
  const refunds = { id: 15, name: "Refund report" };
  const copy = { id: 14, name: "Checkout copy" };
  const storm = { id: 11, name: "Retry storm review" };
  const alone = (id: number, over: Partial<WorkerEntry> = {}) => liveOf(memberOf(id), GROUP, { taskGroup: undefined, ...over });
  const workers = [
    inGroup(1, storm), inGroup(2, copy, { activity: "working" }), inGroup(3, copy, { activity: "background" }), inGroup(4, refunds, { tone: "danger" }),
    inGroup(5, refunds, { activity: "working" }), inGroup(6, GROUP, { activity: "working" }), inGroup(7, GROUP, { sandboxApprovalPending: true }),
    inGroup(8, GROUP, { ended: true }), alone(26, { activity: "working" }), alone(25),
  ];
  const lines = homeLines(workers).map(({ name, fact: { state, end } }) => [name, state, end]);
  expect(lines).toHaveLength(6);
  expect(lines.slice(0, 2)).toEqual([["Payment fixes G12", "needsYou", "1 working"], ["Refund report G15", "error", "1 working"]]);
  expect(lines).toContainEqual(["Checkout copy G14", "working", "2 working"]);
  expect(lines).toContainEqual(["#26 Task 26", "working", ""]);
  expect(lines.slice(4)).toEqual(expect.arrayContaining([["Retry storm review G11", "waiting", "Waiting for PM"], ["#25 Task 25", "waiting", "Waiting for PM"]]));
});

it("writes what a group waits for when nobody in it is at work", () => {
  const facts = (over: Partial<WorkerEntry>) => homeLines([liveOf(memberOf(1), GROUP, over), liveOf(memberOf(2), GROUP)])[0]!.fact;
  expect(facts({ sandboxApprovalPending: true })).toEqual({ state: "needsYou", end: "" });
  expect(facts({ tone: "danger" })).toEqual({ state: "error", end: "Failed" });
  expect(facts({ activity: undefined, activityUnknown: true })).toEqual({ state: "waiting", end: "Waiting for PM" });
});

it("keeps an idle group actionable without inventing a Worker and gives live data priority during redispatch", () => {
  const idle: WorkPage = { kind: "groups", pmId: 1, items: [GROUP], next: null, revision: 2 };
  expect(homeLines([], false, [idle])).toEqual([
    { kind: "group", key: "group:12", groupId: 12, name: "Payment fixes G12", fact: { end: "0 active" } },
  ]);
  const live = liveOf(memberOf(2), GROUP, { activity: "working" });
  expect(homeLines([live], false, [idle])).toEqual(homeLines([live]));
});
