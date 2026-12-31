import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GroupEvent, HistoryItem, WorkQuery } from "../../../../shared/task-groups.ts";
import { createClient } from "../../../client.ts";
import * as reads from "../../../data-view.ts";
import { useWorkPage } from "../../../data-view.ts";
import { DeviceScope } from "../../../device-scope.tsx";
import { updateIdleWindows } from "../../../idle-window.ts";
import { COMPLETED_WORK_MAX_PAGES, SETTLE_MS, WORK_REREAD_DELAY_MS, WORK_SEARCH_DELAY_MS, WORK_WHOLE_READS_MAX } from "../../../limits.ts";
import { queryClient } from "../../../query-client.ts";
import { manageReads } from "../../../read-cache.ts";
import { revokeReadScope } from "../../../read-scope.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { initialState } from "../../../state.ts";
import { makeSnapshot } from "../../../test-utils.ts";
import { conversationOf, crowd, liveOf, memberOf, PM_CONVERSATION, refused, reportOf, WorkWindowServer } from "../../../test-work-window.ts";
import { rereadWork } from "../../../work-refresh.ts";
import { WorkContext, WorkVisit, type WorkAccess, type WorkTarget } from "../../../work-visit.ts";
import type { OpenCard } from "./needs-you.ts";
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
  const page = (access: WorkAccess | null, workers: readonly WorkerEntry[] = server.live(), onOpenCard?: OpenCard) =>
    scope(<WorkContext value={access}><WorkPage onOpenCard={onOpenCard} workers={workers} deviceName="Tokyo Mini" {...actions} /></WorkContext>);
  return { actions, scope, page };
}

const linesIn = (name: string) => [...document.querySelectorAll(`section[aria-label="${name}"] li`)];
const numbersIn = (name: string) => linesIn(name).map((line) => Number(/#(\d+)/.exec(line.textContent)![1]));
const settled = () => waitFor(() => expect(queryClient.isFetching()).toBe(0));
const reread = async () => {
  act(() => rereadWork(queryClient, "", 1));
  // The reads begin a moment later, so that several changes at once are read once.
  await act(() => new Promise((resolve) => setTimeout(resolve, WORK_REREAD_DELAY_MS + 5)));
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
  expect(screen.getByRole("region", { name: "Payment fixes G12" })).toBeVisible();
});

it("never shows a part of the group: a page that fails is a failed read, and Try again starts from the top", async () => {
  const server = crowd(60);
  server.before = ({ section, cursor }) => {
    if (section === "active" && cursor?.split("/")[1] === "40") throw refused(503);
  };
  render(computer(server).page(accessOf(visitAt("worker:30")), []));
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
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Group activity" }));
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
  expect(screen.getByRole("region", { name: "Elsewhere G12" })).toBeVisible();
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
  let answer = () => {};
  server.before = () => new Promise<void>((done) => { answer = done; });
  tryAgain();
  await waitFor(() => expect(server.asked("activity")).toHaveLength(3));
  expect(screen.getByRole("button", { name: /Try again/ })).toHaveAttribute("aria-busy", "true");
  expect(screen.getByText("Couldn’t load more")).toBeInTheDocument();
  await act(async () => answer());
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
  expect(screen.getByRole("heading").textContent).toBe("Reports");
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

it("still lists the first page for an older computer and for one that is away", async () => {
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
  waiting([], []);
  render(page(accessOf(new WorkVisit({ view: "overview" })), []));
  expect(await screen.findByText("Nothing running")).toBeInTheDocument();
});

function waiting(cards: reads.WaitingCard[], steps: reads.StepForYou[], complete = true) {
  const live = { status: "online", updatedAt: 1, firstRead: false, error: null, retry: vi.fn() } as const;
  const view: reads.ReadList<reads.WaitingCard> = { ...live, data: cards, complete };
  const asks = vi.spyOn(reads, "useWaiting").mockReturnValue(view);
  vi.spyOn(reads, "useStepsForYou").mockReturnValue({ ...live, data: steps });
  return { asks, view, retry: live.retry };
}

function ask(key: string, askMessageId: number | null): reads.WaitingCard {
  return {
    key, askMessageId, kind: "question", device: REMOTE, conversationId: PM_CONVERSATION, pmId: 1, question: key,
    createdAt: 1, expiresAt: null, options: [], recommended: null, context: null, files: [], deliverables: [],
    decision: null, sandbox: null, app: null, ready: true, arrived: false,
  };
}

it("counts only questions and keeps all three rows passive until they have somewhere to open", async () => {
  const { asks, view } = waiting([ask("Refund?", 7), ask("Allow?", null)], [{ key: "step", text: "Sign in", askMessageId: 8, blockerId: 2 }]);
  const { page } = computer(crowd(0, 0), REMOTE);
  const access = accessOf(new WorkVisit({ view: "overview" }));
  const links = vi.fn<OpenCard>();
  const { rerender } = render(page(access));
  const section = screen.getByRole("region", { name: "Needs you" });
  expect(asks).toHaveBeenCalledWith(REMOTE, 1);
  expect(section.textContent).toBe("Needs you2Refund?Allow?Sign in");
  expect(within(section).queryByRole("button")).toBeNull();
  rerender(page(access, [], links));
  fireEvent.click(screen.getByText("Refund?"));
  fireEvent.click(screen.getByText("Sign in"));
  fireEvent.click(screen.getByText("Allow?"));
  expect(links.mock.calls).toEqual([["Refund?", 7], ["step", 8], ["Allow?", null]]);
  asks.mockReturnValue({ ...view, complete: false });
  rerender(page({ ...access, online: false }, [], links));
  expect(section.textContent).toBe("Needs youRefund?Allow?Sign in");
  expect(within(section).queryByRole("button")).toBeNull();
  await settled();
});

it("keeps the question during a failed refresh, retries only the failed read and clears everything on refusal", async () => {
  const { asks, view, retry } = waiting([ask("Refund?", 7)], []);
  const { page } = computer(crowd(2));
  const access = accessOf(new WorkVisit({ view: "overview" }));
  const { rerender } = render(page(access));
  const error = (status: number) => ({ cause: refused(status), target: { device: "", pmId: 1 } });
  asks.mockReturnValue({ ...view, complete: false, error: error(503) });
  rerender(page(access));
  expect(screen.getByText("Couldn’t refresh Work")).toBeInTheDocument();
  expect(screen.getByText("Refund?")).toBeInTheDocument();
  await pastTheGuard();
  tryAgain();
  expect(retry).toHaveBeenCalledTimes(1);
  asks.mockReturnValue(view);
  rerender(page(access));
  expect(screen.queryByText("Couldn’t refresh Work")).toBeNull();
  asks.mockReturnValue({ ...view, data: undefined, error: error(403) });
  rerender(page(access));
  expect(screen.getByText("Work isn’t available")).toBeInTheDocument();
  expect(screen.queryAllByRole("listitem")).toHaveLength(0);
});

const finished = (id: number): Extract<HistoryItem, { kind: "worker" }> => ({
  kind: "worker", workerId: id, conversationId: conversationOf(id), title: `Job ${id}`, finishedAt: Date.now(), outcome: "done", endState: "done", prUrl: "https://example.org/pr",
});

it("fills three recent rows across short pages, then opens Done and shows results by day without PR links", async () => {
  const server = crowd(0, 0);
  server.completed = [finished(1), { ...finished(2), endState: "cancelled" }, { ...finished(3), endState: "failed", failure: "turn_failed" },
    { ...finished(4), finishedAt: new Date().setHours(-1) }];
  server.rowBytes = 40000;
  const { page, actions } = computer(server);
  const access = accessOf(new WorkVisit({ view: "overview" }));
  const { rerender } = render(page(access));
  await waitFor(() => expect(linesIn("Done")).toHaveLength(3));
  expect(screen.queryByText("#4 Job 4")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(access.open).toHaveBeenCalledWith({ view: "history" });
  expect(access.visit.anchor?.key).toBe("history");
  server.rowBytes = 900;
  rerender(page(accessOf(new WorkVisit({ view: "history" }), { pageId: "done" })));
  await screen.findByText("Yesterday");
  expect(linesIn("Today")).toHaveLength(3);
  expect(linesIn("Yesterday")).toHaveLength(1);
  expect(screen.getByText("Cancelled")).toBeInTheDocument();
  expect(screen.getByText("Turn failed")).toBeInTheDocument();
  expect(screen.queryByRole("link")).toBeNull();
  fireEvent.click(screen.getByText("#4 Job 4"));
  expect(actions.onOpenWorker).toHaveBeenCalledWith(conversationOf(4));
});

it("searches both sections after composition, keeps a renamed match on return and clears with Escape", async () => {
  const server = crowd(2);
  server.groups = [{ ...server.group, matchedName: "Refund bugs" }];
  const { page } = computer(server);
  const access = accessOf(new WorkVisit({ view: "history" }));
  const field = () => screen.getByRole("textbox", { name: "Search work history" });
  const { unmount } = render(page(access));
  fireEvent.compositionStart(field());
  fireEvent.change(field(), { target: { value: "#2" } });
  await act(() => new Promise((resolve) => setTimeout(resolve, WORK_SEARCH_DELAY_MS + 50)));
  expect(server.asked("workers")).toHaveLength(0);
  fireEvent.compositionEnd(field());
  await screen.findByText("Was Refund bugs");
  await screen.findByText("#2 Task 2");
  expect(server.asked("workers")).toHaveLength(1);
  fireEvent.click(screen.getByText("Payment fixes G12"));
  expect(access.open).toHaveBeenCalledWith(GROUP);
  expect(access.visit.anchor?.key).toBe("group:12");
  unmount();
  render(page(access));
  expect(field()).toHaveValue("#2");
  await waitFor(() => expect(screen.getByRole("button", { name: /Was Refund bugs/ })).toHaveFocus());
  fireEvent.keyDown(field(), { key: "Escape" });
  expect(field()).toHaveValue("");
  expect(await screen.findByText("Nothing finished yet")).toBeInTheDocument();
});

it("shows only recorded step outcomes, and opens the last bound Worker by conversation", async () => {
  const server = crowd(2);
  const graph: Extract<HistoryItem, { kind: "graph" }> = {
    kind: "graph", graphId: 9, title: "Migration", finishedAt: Date.now(), outcome: "cancelled", prUrl: null, edges: [],
    steps: [
      { key: "a", title: "List", skipped: false, done: true, workerIds: [1, 2] },
      { key: "b", title: "Update", skipped: true, done: true },
      { key: "c", title: "Publish", skipped: false, done: false },
    ],
  };
  server.completed = [graph];
  const { page, actions } = computer(server);
  const access = accessOf(new WorkVisit({ view: "history" }));
  const { rerender } = render(page(access));
  fireEvent.click(await screen.findByText("Migration"));
  expect(access.open).toHaveBeenCalledWith({ view: "graph", item: graph });
  rerender(page(accessOf(new WorkVisit({ view: "graph", item: graph }), { pageId: "graph" })));
  expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(["#2 List", "UpdateSkipped", "PublishCancelled"]);
  expect(screen.getAllByRole("button")).toHaveLength(2);
  fireEvent.click(screen.getByText("#2 List"));
  expect(actions.onOpenWorker).toHaveBeenCalledWith(conversationOf(2));
  act(() => revokeReadScope({ kind: "project", device: "", pmId: 1, projectIds: [], conversationIds: [] }));
  expect(screen.queryByText("Migration")).toBeNull();
  expect(screen.getByText("Work isn’t available")).toBeInTheDocument();
});

it("keeps the previous twenty rows after a failed next page and retries at the same cursor", async () => {
  const server = crowd(0, 0);
  server.completed = upTo(24).map(finished);
  server.before = ({ cursor }) => { if (cursor) throw refused(503); };
  render(computer(server).page(accessOf(new WorkVisit({ view: "history" }))));
  await screen.findByText("#20 Job 20");
  const day = screen.getByRole("region", { name: "Today" });
  fireEvent.scroll(day.parentElement!);
  await screen.findByText("Couldn’t load more");
  expect(within(day).getAllByRole("listitem")).toHaveLength(20);
  server.before = undefined;
  tryAgain();
  await screen.findByText("#24 Job 24");
  expect(server.asked("completed")).toEqual(["completed top", "completed 20", "completed 20"]);
});

it("shows a retry for the first read and a dismissible notice over retained recent rows", async () => {
  const server = crowd(0, 0);
  server.completed = [finished(8)];
  server.before = () => { throw refused(503); };
  const { page } = computer(server);
  const access = accessOf(new WorkVisit({ view: "overview" }));
  const { rerender } = render(page(access));
  await screen.findByText("Can’t load work");
  server.before = undefined;
  tryAgain();
  await screen.findByText("#8 Job 8");
  server.before = () => { throw refused(503); };
  await reread();
  expect(screen.getByText("Couldn’t refresh Work")).toBeInTheDocument();
  await pastTheGuard();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByText("Couldn’t refresh Work")).toBeNull();
  rerender(page({ ...access, online: false }));
  expect(screen.getByText("#8 Job 8")).toBeInTheDocument();
  rerender(page({ ...access, denied: true }));
  expect(screen.queryByText("#8 Job 8")).toBeNull();
  expect(screen.getByText("Work isn’t available")).toBeInTheDocument();
});

it("does not report an empty search while one section is unread, and can recover that section alone", async () => {
  const server = crowd(0, 0);
  server.before = ({ window }) => { if (window === "groups") throw refused(503); };
  render(computer(server).page(accessOf(new WorkVisit({ view: "history", search: "old" }))));
  await screen.findByText("Can’t load work");
  await settled();
  expect(screen.queryByText("No matches")).toBeNull();
  server.before = undefined;
  tryAgain();
  await screen.findByText("No matches");
  expect(server.asked("workers")).toHaveLength(1);
  expect(server.asked("groups")).toHaveLength(2);
});

it("does not use the idle message when an empty waiting list is partial", async () => {
  waiting([], [], false);
  render(computer(crowd(0, 0)).page(accessOf(new WorkVisit({ view: "overview" }))));
  await screen.findByText("Nothing finished yet");
  expect(screen.queryByText("Nothing running")).toBeNull();
});

it("uses only the current computer's live activity for an open search result and keeps an ended result final", async () => {
  const local = crowd(1, 0);
  const remote = crowd(1, 0);
  const failed = memberOf(1, { latestReport: reportOf(1, 8, { reportedVerdict: "FAIL" }) });
  local.active = [failed];
  remote.active = [failed];
  const search = (pageId: string) => accessOf(new WorkVisit({ view: "history", search: "#1" }), { pageId });
  const working = liveOf(failed, local.group, { activity: "working" });
  const { rerender } = render(computer(local).page(search("local"), [working]));
  await screen.findByRole("button", { name: /Working.*#1 Task 1/ });
  const other = computer(remote, REMOTE);
  const access = search("remote");
  rerender(other.page(access, []));
  const result = await screen.findByRole("button", { name: /#1 Task 1.*Review failed/ });
  rerender(other.page(access, [{ ...working, taskGroup: { id: 90, name: "Another group" } }]));
  expect(result).toHaveAccessibleName(/Working/);
  remote.change(() => {
    remote.active = [];
    remote.ended = [{ ...failed, status: "ended", endState: "done", endedAt: Date.now() }];
  });
  act(() => rereadWork(queryClient, REMOTE, 1));
  await waitFor(() => expect(result).toHaveAccessibleName(/^Done/));
  expect(result).not.toHaveTextContent("Review failed");
  expect(local.asked("workers")).toHaveLength(1);
  expect(remote.asked("workers")).toHaveLength(2);
});

it.each(["pointer", "keyboard"])("keeps the exact return target through inline retry by %s", async input => {
  const user = userEvent.setup();
  const server = crowd(0, 0);
  server.groups = upTo(42).map(n => ({ id: 54 - n, name: "Task", status: "open" }));
  const visit = visitAt("group:12", { view: "overview" });
  const access = accessOf(visit, { hasOpenGroups: true, idleRevision: 1 });
  server.before = q => { if (q.window === "idle") throw refused(503); };
  render(computer(server).page(access));
  const retry = await screen.findByRole("button", { name: "Try again" });
  server.before = undefined;
  if (input === "pointer") await user.click(retry);
  else {
    retry.focus();
    await user.keyboard("{Enter}");
  }
  await settled();
  expect(server.asked("idle")).toEqual(["idle around group:12", "idle around group:12"]);
  expect(await screen.findByRole("button", { name: /Task G12/ })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(access.open).toHaveBeenCalledWith(GROUP);
});

it.each(["active", "closed"])("waits for membership before moving focus when the idle response omits a group (%s)", async status => {
  const server = crowd(0, 0);
  const other = { id: 13, name: "Other", status: "open" as const };
  server.groups = [{ ...server.group, status: "open" }, other];
  const visit = visitAt("group:12", { view: "overview" });
  visit.anchor!.next = "group:13";
  const access = accessOf(visit, { hasOpenGroups: true, idleRevision: 1 });
  const { page } = computer(server);
  const { rerender } = render(page(access));
  const target = /Payment fixes G12/;
  await waitFor(() => expect(screen.getByRole("button", { name: target })).toHaveFocus());
  server.change(() => { server.groups = [other]; });
  await reread();
  expect(screen.queryByRole("button", { name: target })).toBeNull();
  expect(screen.getByRole("button", { name: /Other G13/ })).not.toHaveFocus();
  expect(visit.anchor?.key).toBe("group:12");
  act(() => updateIdleWindows(queryClient, "", 1, [{
    ...server.group, revision: server.revision, status: status === "active" ? "open" : "closed",
  }], initialState));
  const current = { ...access, idleRevision: server.revision };
  rerender(page(current));
  if (status === "active") {
    expect(screen.getByRole("button", { name: /Other G13/ })).not.toHaveFocus();
    server.active.push(memberOf(3));
    rerender(page(current));
  }
  await waitFor(() => expect(screen.getByRole("button", { name: status === "active" ? target : /Other G13/ })).toHaveFocus());
});
