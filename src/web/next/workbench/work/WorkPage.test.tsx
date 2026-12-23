import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GroupEvent, WorkQuery } from "../../../../shared/task-groups.ts";
import { createClient } from "../../../client.ts";
import { useWorkPage } from "../../../data-view.ts";
import { DeviceScope } from "../../../device-scope.tsx";
import { COMPLETED_WORK_MAX_PAGES, SETTLE_MS, WORK_WHOLE_READS_MAX } from "../../../limits.ts";
import { queryClient } from "../../../query-client.ts";
import { manageReads } from "../../../read-cache.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { makeSnapshot } from "../../../test-utils.ts";
import { conversationOf, crowd, liveOf, memberOf, PM_CONVERSATION, refused, reportOf, WorkWindowServer } from "../../../test-work-window.ts";
import { rereadWork } from "../../../work-refresh.ts";
import { WorkContext, WorkVisit, type WorkAccess, type WorkTarget } from "../../../work-visit.ts";
import { WorkPage } from "./WorkPage.tsx";

const REMOTE = "0f0e0d0c-0b0a-4908-8706-050403020100";
const GROUP: WorkTarget = { view: "group", groupId: 12 };
const ACTIVE: WorkQuery = { window: "members", groupId: 12, section: "active" };

let stop: () => void;
beforeEach(() => {
  queryClient.mount();
  stop = manageReads(queryClient);
});
afterEach(() => {
  cleanup();
  stop();
  queryClient.unmount();
  queryClient.clear();
  vi.restoreAllMocks();
});

/** A visit whose reader stood at one row. */
function visitAt(key?: string, target: WorkTarget = GROUP) {
  const visit = new WorkVisit(target, "the page before");
  if (key) visit.remember({ key, control: "title", offset: 0 });
  return visit;
}

function accessOf(visit: WorkVisit, over: Partial<WorkAccess> = {}): WorkAccess {
  return { pageId: "page", pmId: 1, pmConversationId: PM_CONVERSATION, online: true, denied: false, revision: "1", visible: true, visit,
    open: vi.fn(), back: vi.fn(), reset: vi.fn(), revoke: vi.fn(), ...over };
}

function computer(server: WorkWindowServer, device: string | null = null) {
  const client = createClient(device);
  vi.spyOn(client, "fetchWorkPage").mockImplementation((_pmId, query) => server.answer(query));
  const actions = { onBack: vi.fn(), onClose: vi.fn(), onOpenWorker: vi.fn(), onOpenMessage: vi.fn() };
  const scope = (children: ReactNode) => <DeviceScope client={client} server={makeSnapshot().server}>{children}</DeviceScope>;
  const page = (access: WorkAccess | null, workers: readonly WorkerEntry[] = server.live()) =>
    scope(<WorkContext value={access}><WorkPage workers={workers} deviceName="Tokyo Mini" {...actions} /></WorkContext>);
  return { actions, scope, page };
}

const linesIn = (name: string) => [...document.querySelectorAll(`section[aria-label="${name}"] li`)];
const numbersIn = (name: string) => linesIn(name).map((line) => Number(/#(\d+)/.exec(line.textContent)![1]));
const settled = () => waitFor(() => expect(queryClient.isFetching()).toBe(0));
const reread = async () => {
  act(() => rereadWork(queryClient, "", 1));
  await settled();
};
const tryAgain = () => fireEvent.click(screen.getByRole("button", { name: "Try again" }));
const upTo = (count: number) => Array.from({ length: count }, (_, i) => i + 1);
/** The one order, written out for a crowd: #60 needs you, every third one works, the others wait. */
const inOrder = (count: number) =>
  upTo(count).sort((a, b) => Number(b === 60) - Number(a === 60) || Number(b % 3 === 0) - Number(a % 3 === 0) || a - b);

it("shows all 60 again to a reader who comes back at #30, with #60 first and as many requests as the first time", async () => {
  const server = crowd(60);
  render(computer(server).page(accessOf(visitAt("worker:30")), []));
  await waitFor(() => expect(numbersIn("Active")).toEqual(inOrder(60)));
  expect(server.asked("active")).toEqual(["active top", "active 20", "active 40"]);
  expect(screen.getByRole("heading").textContent).toBe("Payment fixes G12");
});

it("never shows a part of the group: a page that fails is a failed read, and Try again starts from the top", async () => {
  const server = crowd(60);
  server.before = ({ section, cursor }) => {
    if (section === "active" && cursor?.split("/")[1] === "40") throw refused(503);
  };
  render(computer(server).page(accessOf(visitAt("worker:30"))));
  await screen.findByText("Can’t load this group");
  expect(linesIn("Active")).toHaveLength(0);
  server.before = undefined;
  tryAgain();
  await waitFor(() => expect(numbersIn("Active")).toHaveLength(60));
});

it("keeps every row through a check that fails", async () => {
  const server = crowd(60);
  render(computer(server).page(accessOf(visitAt())));
  await waitFor(() => expect(linesIn("Active")).toHaveLength(60));
  server.change();
  server.before = ({ section, cursor }) => {
    if (section === "active" && cursor) throw refused(503);
  };
  await reread();
  expect(numbersIn("Active")).toEqual(inOrder(60));
  expect(screen.queryByText("Can’t load this group")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("Couldn’t refresh this group");
});

/** A notice takes no press in its first half second. */
const pastTheGuard = () => act(() => new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 50)));
const notice = () => screen.queryByText("Couldn’t refresh this group");

it("says that the rows could not be refreshed, keeps them through another try, and takes the notice away once it worked", async () => {
  const server = crowd(5, 2);
  render(computer(server).page(accessOf(visitAt()), []));
  await waitFor(() => expect(linesIn("Active")).toHaveLength(5));
  expect(notice()).toBeNull();
  server.change(() => server.active.unshift(memberOf(6)));
  server.before = () => { throw refused(503); };
  await reread();
  expect(notice()).not.toBeNull();
  expect(linesIn("Active")).toHaveLength(5);
  expect(linesIn("History")).toHaveLength(2);

  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  server.before = () => held;
  await pastTheGuard();
  screen.getByRole("button", { name: "Try again" }).focus();
  const asked = server.log.length;
  tryAgain();
  await waitFor(() => expect(server.log.length).toBeGreaterThan(asked));
  // One half and the other, however often it is pressed.
  tryAgain();
  expect(server.log.slice(asked).sort()).toEqual(["active top", "history top"]);
  expect(notice()).not.toBeNull();
  expect(linesIn("Active")).toHaveLength(5);

  server.before = undefined;
  await act(async () => release());
  await waitFor(() => expect(linesIn("Active")).toHaveLength(6));
  expect(notice()).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Back" }));
});

it("asks again only for the half that failed, and shows neither half ahead of the other", async () => {
  const server = crowd(5, 2);
  render(computer(server).page(accessOf(visitAt()), []));
  await waitFor(() => expect(linesIn("Active")).toHaveLength(5));
  server.change(() => {
    server.active = server.active.filter(({ workerId }) => workerId !== 4);
    server.ended.unshift(memberOf(4, { status: "ended", activity: null, endedAt: Date.now() }));
  });
  server.before = ({ section }) => {
    if (section === "active") throw refused(503);
  };
  await reread();
  expect(notice()).not.toBeNull();
  expect([linesIn("Active").length, linesIn("History").length]).toEqual([5, 2]);
  server.before = undefined;
  server.log.length = 0;
  await pastTheGuard();
  tryAgain();
  await waitFor(() => expect([linesIn("Active").length, linesIn("History").length]).toEqual([4, 3]));
  expect(server.log).toEqual(["active top"]);
  expect(notice()).toBeNull();
});

it("leaves a dismissed notice away until another check fails", async () => {
  const server = crowd(5, 2);
  const { page } = computer(server);
  const access = accessOf(visitAt());
  const { rerender } = render(page(access, []));
  await waitFor(() => expect(linesIn("Active")).toHaveLength(5));
  server.change();
  server.before = () => { throw refused(503); };
  await reread();
  await pastTheGuard();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(notice()).toBeNull();
  rerender(page(access, []));
  expect(notice()).toBeNull();
  await reread();
  expect(notice()).not.toBeNull();
  expect(linesIn("Active")).toHaveLength(5);
});

it("says nothing about refreshing while the computer is away, or when only one more page did not come", async () => {
  const server = crowd(3, 45);
  const { page } = computer(server);
  const visit = visitAt();
  const { rerender } = render(page(accessOf(visit), []));
  await waitFor(() => expect(linesIn("History")).toHaveLength(20));
  server.before = ({ cursor }) => {
    if (cursor) throw refused(503);
  };
  fireEvent.scroll(document.querySelector("section > div")!);
  await screen.findByText("Couldn’t load more");
  expect(notice()).toBeNull();
  server.change();
  server.before = () => { throw refused(503); };
  await reread();
  expect(notice()).not.toBeNull();
  rerender(page(accessOf(visit, { online: false }), []));
  expect(notice()).toBeNull();
  expect(linesIn("History")).toHaveLength(20);
});

it.each([[60, 5000], [60, 9000], [160, 900], [161, 900], [200, 900]])("draws %i Workers of %i bytes as one sort of everybody", async (count, bytes) => {
  const server = crowd(count);
  server.rowBytes = bytes;
  render(computer(server).page(accessOf(visitAt("worker:30"))));
  await waitFor(() => expect(numbersIn("Active")).toEqual(inOrder(count)));
  expect(document.querySelector('section[aria-label="Active"]')!.textContent).toContain(`Active${count}`);
  expect(server.asked("active").length).toBeLessThanOrEqual(COMPLETED_WORK_MAX_PAGES);
});

it("moves only the Worker that came or went when the group grows past one page and shrinks again", async () => {
  const server = crowd(20);
  const { page } = computer(server);
  const access = accessOf(visitAt());
  const { rerender } = render(page(access));
  await waitFor(() => expect(numbersIn("Active")).toEqual(inOrder(20)));
  const [first] = linesIn("Active");
  server.change(() => server.active.unshift(memberOf(120, { sandboxApprovalPending: true })));
  rerender(page(access));
  await reread();
  expect(numbersIn("Active")).toEqual([120, ...inOrder(20)]);
  expect(linesIn("Active")[1]).toBe(first);
  server.change(() => server.active.shift());
  rerender(page(access));
  await reread();
  expect(numbersIn("Active")).toEqual(inOrder(20));
  expect(linesIn("Active")[0]).toBe(first);
});

it("starts over when the group changes between two pages, and shows the old rows until the new ones are whole", async () => {
  const server = crowd(60);
  render(computer(server).page(accessOf(visitAt()), []));
  await waitFor(() => expect(linesIn("Active")).toHaveLength(60));
  server.change();
  const counts = new Set<number>();
  let hasChanged = false;
  server.before = ({ section, cursor }) => {
    counts.add(linesIn("Active").length);
    if (hasChanged || section !== "active" || cursor?.split("/")[1] !== "20") return;
    hasChanged = true;
    server.change(() => server.active.unshift(memberOf(61)));
  };
  await reread();
  await waitFor(() => expect(linesIn("Active")).toHaveLength(61));
  expect([...counts].filter((count) => count !== 60 && count !== 61)).toEqual([]);
  expect(new Set(numbersIn("Active")).size).toBe(61);
});

it("gives up on a group that never holds still, asks no more by itself, and is well again after a calm check", async () => {
  const server = crowd(60);
  render(computer(server).page(accessOf(visitAt()), []));
  await waitFor(() => expect(linesIn("Active")).toHaveLength(60));
  const before = server.asked("active").length;
  server.change();
  server.before = ({ section }) => {
    if (section === "active") server.change();
  };
  await reread();
  const asked = server.asked("active").length;
  expect(asked - before).toBeLessThanOrEqual(WORK_WHOLE_READS_MAX);
  await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
  expect(server.asked("active")).toHaveLength(asked);
  expect(linesIn("Active")).toHaveLength(60);
  server.before = undefined;
  server.change(() => server.active.unshift(memberOf(61)));
  await reread();
  expect(linesIn("Active")).toHaveLength(61);
});

it("fills up a middle page that the outgoing desktop left, before anything is asked", async () => {
  const server = crowd(60);
  const { page, scope } = computer(server);
  const visit = visitAt("worker:30");
  const access = accessOf(visit);
  const old = renderHook(() => [useWorkPage(access, ACTIVE), useWorkPage(access, { ...ACTIVE, section: "history" })], { wrapper: ({ children }) => scope(children) });
  await waitFor(() => expect(old.result.current.every((half) => half.first)).toBe(true));
  // Without `whole` a list is still read around the reader and page by page.
  expect(server.asked("active")).toEqual(["active around worker:30"]);
  expect(old.result.current[0]).toMatchObject({ more: true, newer: true });
  old.unmount();
  server.before = () => new Promise(() => {});
  render(page(accessOf(visit, { pageId: "new" })));
  expect(numbersIn("Active")).toEqual(inOrder(60));
});

it("shows nothing of one computer on another, not even an answer that comes late", async () => {
  const server = crowd(3, 0);
  const other = new WorkWindowServer();
  other.group = { id: 12, name: "Elsewhere" };
  other.active = [memberOf(77)];
  let release = () => {};
  const late = new Promise<void>((resolve) => { release = resolve; });
  server.before = () => late;
  const { rerender } = render(computer(server).page(accessOf(visitAt())));
  rerender(computer(other, REMOTE).page(accessOf(visitAt(), { pageId: "other" })));
  await waitFor(() => expect(numbersIn("Active")).toEqual([77]));
  await act(async () => release());
  await settled();
  expect(numbersIn("Active")).toEqual([77]);
  expect(screen.getByRole("heading").textContent).toBe("Elsewhere G12");
});

it("takes a finished Worker to History together with the focus", async () => {
  const server = crowd(5, 2);
  const { page } = computer(server);
  const access = accessOf(visitAt());
  const { rerender } = render(page(access));
  await waitFor(() => expect(linesIn("Active")).toHaveLength(5));
  within(linesIn("Active").find((line) => line.textContent.includes("#4"))! as HTMLElement).getByRole("button").focus();
  server.change(() => {
    server.active = server.active.filter(({ workerId }) => workerId !== 4);
    server.ended.unshift(memberOf(4, { status: "ended", activity: null, endedAt: Date.now() }));
  });
  rerender(page(access));
  await reread();
  await waitFor(() => expect(numbersIn("History")).toEqual([4, 1002, 1001]));
  expect(numbersIn("Active")).toEqual([3, 1, 2, 5]);
  expect(document.activeElement?.closest("li")).toBe(linesIn("History")[0]);
});

it("names the computer when it is away and nothing was read, and reads once it is back", async () => {
  const server = crowd(3, 0);
  const { page } = computer(server);
  const visit = visitAt();
  const { rerender } = render(page(accessOf(visit, { online: false })));
  expect(screen.getByRole("alert").textContent).toBe("Can’t load work from Tokyo Mini");
  expect(server.log).toEqual([]);
  rerender(page(accessOf(visit)));
  await waitFor(() => expect(linesIn("Active")).toHaveLength(3));
  rerender(page(accessOf(visit, { online: false })));
  expect(linesIn("Active")).toHaveLength(3);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("shows nothing of a project that may no longer be read", () => {
  render(computer(crowd(3)).page(accessOf(visitAt(), { denied: true })));
  expect(screen.getByRole("status").textContent).toBe("Work isn’t available");
  expect(document.querySelectorAll("li")).toHaveLength(0);
});

it("says that a group has no members", async () => {
  render(computer(crowd(0, 0)).page(accessOf(visitAt())));
  await screen.findByText("No members");
});

it("opens a Worker from its row, and the activity from the header, and comes back to that button", async () => {
  const server = crowd(3, 0);
  const { page, actions } = computer(server);
  const access = accessOf(visitAt());
  render(page(access));
  await waitFor(() => expect(linesIn("Active")).toHaveLength(3));
  fireEvent.click(within(linesIn("Active")[0] as HTMLElement).getByRole("button"));
  expect(actions.onOpenWorker).toHaveBeenCalledWith(conversationOf(3));
  expect(access.visit.anchor).toMatchObject({ key: "worker:3", atTop: true });
  fireEvent.click(screen.getByRole("button", { name: "Group activity" }));
  expect(access.open).toHaveBeenCalledWith({ view: "activity", groupId: 12 });
  cleanup();
  render(page(accessOf(access.visit)));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Group activity" }));
});

const eventOf = (eventId: number, over: Partial<GroupEvent>): GroupEvent => ({
  eventId, groupId: 12, kind: "joined", at: Date.now(), workerId: 24, otherGroupId: null, previousName: null, name: null, legacyLabel: null, messageId: null, ...over,
});

it("lists what happened, with a number alone where no title is at hand, and opens the reports that are still there", async () => {
  const server = crowd(0, 0);
  const report = reportOf(19, 1632);
  server.events = [eventOf(4, {}), eventOf(3, { kind: "report", workerId: 19, messageId: 1632, report }), eventOf(2, { kind: "report", workerId: 18, messageId: 7, report: null }), eventOf(1, { kind: "renamed", workerId: null, name: "Payment fixes" })];
  const access = accessOf(visitAt(undefined, { view: "activity", groupId: 12 }));
  render(computer(server).page(access, [liveOf(memberOf(19, { title: "Fix the double charge" }), server.group)]));
  await waitFor(() => expect(linesIn("Today")).toHaveLength(4));
  const [joined, reported, gone, renamed] = linesIn("Today").map((line) => line.textContent);
  expect(joined).toMatch(/^#24Joined \d\d:\d\d$/);
  expect(reported).toMatch(/^#19 Fix the double chargeReported \d\d:\d\d$/);
  expect(gone).toBe("#18Report gone");
  expect(renamed).toMatch(/^Renamed to Payment fixes\d\d:\d\d$/);
  expect(document.querySelectorAll("li button")).toHaveLength(1);
  fireEvent.click(document.querySelector("li button")!);
  expect(access.open).toHaveBeenCalledWith({ view: "original", groupId: 12, messageId: 1632, workerId: 19 });
});

it("keeps the rows when the next page does not come, and reads it on Try again", async () => {
  const server = crowd(0, 0);
  server.events = Array.from({ length: 30 }, (_, i) => eventOf(30 - i, {}));
  render(computer(server).page(accessOf(visitAt(undefined, { view: "activity", groupId: 12 }))));
  await waitFor(() => expect(linesIn("Today")).toHaveLength(20));
  server.before = ({ cursor }) => {
    if (cursor) throw refused(503);
  };
  fireEvent.scroll(document.querySelector("section > div")!);
  await screen.findByText("Couldn’t load more");
  expect(linesIn("Today")).toHaveLength(20);
  server.before = undefined;
  tryAgain();
  await waitFor(() => expect(linesIn("Today")).toHaveLength(30));
  expect(screen.queryByText("Couldn’t load more")).toBeNull();
});

it("puts reports from before the group under where the Worker was", async () => {
  const server = crowd(0, 0);
  server.reports = [reportOf(19, 5, { source: { kind: "group", group: server.group } }), reportOf(19, 4, { status: "problem", source: { kind: "group", group: server.group } }),
    reportOf(19, 3, { beforeJoin: true }), reportOf(19, 2, { beforeJoin: true, source: { kind: "group", group: { id: 9, name: "Refunds" } } })];
  render(computer(server).page(accessOf(visitAt(undefined, { view: "reports", groupId: 12, workerId: 19 }))));
  await waitFor(() => expect(linesIn("Payment fixes G12")).toHaveLength(2));
  expect(linesIn("Payment fixes G12")[1]!.textContent).toContain("#19 Flagged for PM");
  expect(linesIn("Before joining G12, Ungrouped")).toHaveLength(1);
  expect(linesIn("Before joining G12, Refunds G9")).toHaveLength(1);
  expect(screen.getByRole("heading").textContent).toBe("#19 reports G12");
});

it("says that a Worker left the group, which another try cannot change", async () => {
  render(computer(crowd(1)).page(accessOf(visitAt(undefined, { view: "reports", groupId: 12, workerId: 19 }))));
  await screen.findByText("This Worker left the group");
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.getByRole("button", { name: "Back" })).toBeDefined();
});

const ORIGINAL: WorkTarget = { view: "original", groupId: 12, messageId: 1632, workerId: 19 };

it("joins the parts of a report before it reads them, so a table that was cut stays one table", async () => {
  const server = crowd(0, 0);
  const rows = Array.from({ length: 300 }, (_, i) => `| Row ${i} | Checked ${i} |`);
  const text = ["## Fix", "", "| Name | Result |", "| --- | --- |", ...rows, "", "[the plan](/home/me/plan.md) ![a chart](charts/one.png)"].join("\n");
  server.reports = [reportOf(19, 1632, { reportedCommit: "7c1e0f4aaaaaaaaaaaaa" })];
  server.texts.set(1632, text);
  const { page, actions } = computer(server);
  render(page(accessOf(visitAt(undefined, ORIGINAL)), [liveOf(memberOf(19, { title: "Fix the double charge" }), server.group)]));
  await screen.findByText("#19 Fix the double charge");
  await waitFor(() => {
    fireEvent.scroll(document.querySelector("section > div")!);
    expect(document.querySelectorAll("tbody tr")).toHaveLength(300);
  });
  expect(document.querySelectorAll("table")).toHaveLength(1);
  expect([...document.querySelectorAll("tbody tr")].map((row) => row.textContent)).toEqual(rows.map((_, i) => `Row ${i}Checked ${i}`));
  expect(screen.getByText("7c1e0f4, not verified")).toBeDefined();
  expect(document.querySelectorAll("img, a")).toHaveLength(0);
  fireEvent.click(screen.getByText("M1632"));
  expect(actions.onOpenMessage).toHaveBeenCalledWith(1632);
  fireEvent.click(screen.getByText("#19 Fix the double charge"));
  expect(actions.onOpenWorker).toHaveBeenCalledWith(conversationOf(19));
});

it("asks for the title of a Worker that is not at hand", async () => {
  const server = crowd(0, 0);
  server.ended = [memberOf(19, { title: "Fix the double charge", endedAt: 1 })];
  server.reports = [reportOf(19, 1632)];
  server.texts.set(1632, "Done.");
  render(computer(server).page(accessOf(visitAt(undefined, ORIGINAL)), []));
  await screen.findByText("#19 Fix the double charge");
  expect(screen.queryByText("Commit")).toBeNull();
});

it("says that a report is gone without another try", async () => {
  render(computer(crowd(1)).page(accessOf(visitAt(undefined, ORIGINAL))));
  await screen.findByText("This report is gone");
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

it("lists task groups and single Workers on the first page, and leaves side chats out", () => {
  const { page } = computer(crowd(0, 0));
  const single = (id: number, over: Partial<WorkerEntry>) => ({ ...liveOf(memberOf(id), { id: 12, name: "" }), taskGroup: undefined, ...over });
  const group = { id: 12, name: "Payment fixes" };
  const workers = [single(1, {}), single(2, { workerGroup: "Label" }), single(3, { workerGroup: "Label", activity: "working" }), single(4, { workerKind: "side_chat" }),
    liveOf(memberOf(5), group, { activity: "working" }), liveOf(memberOf(6), group, { sandboxApprovalPending: true })] as WorkerEntry[];
  const access = accessOf(new WorkVisit({ view: "overview" }));
  render(page(access, workers));
  const texts = linesIn("In progress").map((line) => line.textContent);
  expect(texts[0]).toBe("Payment fixes G121 working");
  expect(texts.slice(1).sort()).toEqual(["#1 Task 1Waiting for PM", "#2 Task 2Waiting for PM", "#3 Task 3"]);
  fireEvent.click(screen.getByRole("button", { name: /Payment fixes G12/ }));
  expect(access.open).toHaveBeenCalledWith({ view: "group", groupId: 12 });
  expect(access.visit.anchor).toMatchObject({ key: "group:12" });
  cleanup();
  render(page(accessOf(access.visit), workers));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /Payment fixes G12/ }));
});

it("still lists the first page for an older computer and for one that is away", () => {
  const { page, actions } = computer(crowd(0, 0));
  const group = liveOf(memberOf(5), { id: 12, name: "Payment fixes" });
  const single = { ...liveOf(memberOf(1), { id: 12, name: "" }), taskGroup: undefined };
  render(page(null, [group, single]));
  expect(linesIn("In progress")).toHaveLength(2);
  // An older computer has no page behind the group.
  expect(document.querySelectorAll("li button")).toHaveLength(1);
  fireEvent.click(document.querySelector("li button")!);
  expect(actions.onOpenWorker).toHaveBeenCalledWith(conversationOf(1));
  cleanup();
  const access = accessOf(new WorkVisit({ view: "overview" }), { online: false });
  render(page(access, [group]));
  fireEvent.click(document.querySelector("li button")!);
  expect(access.open).toHaveBeenCalledWith({ view: "group", groupId: 12 });
  cleanup();
  render(page(accessOf(new WorkVisit({ view: "overview" })), []));
  expect(screen.getByRole("status").textContent).toBe("Nothing running");
});
