import { useMemo, useReducer, useState } from "react";
import { createRoot } from "react-dom/client";
import { createStore } from "zustand";
import { serverInfoFor, type SessionState } from "../../shared/index.ts";
import type { GroupEvent, GroupMember, WorkQuery } from "../../shared/task-groups.ts";
import { createClient } from "../client.ts";
import { DeviceScope } from "../device-scope.tsx";
import type { DeviceView } from "../devices.ts";
import { WorkPage } from "../next/workbench/work/WorkPage.tsx";
import { queryClient } from "../query-client.ts";
import { manageReads } from "../read-cache.ts";
import { DeviceReadsProvider } from "../read-view.ts";
import type { WorkerEntry } from "../selectors.ts";
import { initialState, type ConversationView } from "../state.ts";
import { conversationOf, crowd, liveOf, memberOf, PM_CONVERSATION, refused, reportOf, WorkWindowServer } from "../test-work-window.ts";
import { AreaRoot } from "../ui/area.tsx";
import { Empty } from "../ui/empty.tsx";
import { TargetPanel } from "../ui/panel.tsx";
import { rereadWork } from "../work-refresh.ts";
import { WorkContext, WorkVisit, type WorkAccess, type WorkTarget } from "../work-visit.ts";
import "../styles.css";

const asked = new URLSearchParams(location.search);
const { dataset } = document.documentElement;
dataset.uiTheme = asked.get("theme") ?? "light";
dataset.uiScale = asked.get("scale") ?? "md";

const at = (hour: number, minute: number, daysAgo = 0) => {
  const time = new Date();
  time.setHours(hour, minute, 0, 0);
  time.setDate(time.getDate() - daysAgo);
  return time.getTime();
};

const REPORT = [
  "## Cause", "The gateway sends a callback again when we answer late. Nothing checked whether that refund was already settled.", "",
  "## Fix", "- Use the refund id as the retry key", "- Skip a callback whose key is already settled", "- Keep each key for 24 hours", "",
  "## Tests", "The same callback sent twice, a retry after a gateway timeout, and two callbacks at the same moment. All 3 pass.", "",
  "Status: Done", "", "Summary: Each refund is now charged once, even when its callback arrives twice.", "",
  "PR: [Pull request #418](https://example.com/pull/418)", "", "![Local chart](charts/one.png)",
].join("\n");

/** The group of the approved screens. */
function approved(): WorkWindowServer {
  const server = new WorkWindowServer();
  const { group } = server;
  const own = { kind: "group", group } as const;
  const ended = (workerId: number, title: string, endedAt: number, status: "done" | "gave_up" = "done"): GroupMember =>
    memberOf(workerId, { title, status: "ended", activity: null, endedAt, latestReport: reportOf(workerId, 1600 + workerId, { status, createdAt: endedAt, source: own }) });
  server.active = [
    memberOf(24, { title: "Replay old callbacks", sandboxApprovalPending: true }),
    memberOf(23, { title: "Add failover tests", activity: "working" }),
    memberOf(22, { title: "Compare retry delays" }),
    memberOf(21, { title: "Split quota windows", activity: "working" }),
    memberOf(20, { title: "Trace the timeout", failure: "turn_failed" }),
  ];
  server.ended = [
    ended(19, "Fix the double charge", at(14, 32)), ended(16, "Cache in the database", at(13, 31), "gave_up"), ended(18, "Reproduce the charge", at(13, 26)),
    ended(17, "Log each webhook", at(18, 12, 1)), ended(14, "Map payment calls", at(15, 48, 1)),
  ];
  server.reports = [
    reportOf(19, 1632, { createdAt: at(14, 32), source: own, reportedCommit: "7c1e0f4a5b6c7d8e9f00" }),
    reportOf(19, 1590, { createdAt: at(13, 12), source: own, status: "problem" }),
    reportOf(19, 1501, { createdAt: at(17, 20, 1), beforeJoin: true }),
  ];
  for (const { messageId } of server.reports) server.texts.set(messageId, REPORT);
  let eventId = 100;
  const event = (kind: GroupEvent["kind"], workerId: number | null, time: number, over: Partial<GroupEvent> = {}): GroupEvent =>
    ({ eventId: eventId--, groupId: group.id, kind, at: time, workerId, otherGroupId: null, previousName: null, name: null, legacyLabel: null, messageId: null, ...over });
  const reported = (workerId: number, time: number, status: "done" | "problem" | "gave_up" = "done") =>
    event("report", workerId, time, { report: reportOf(workerId, 1632, { status, createdAt: time, source: own }) });
  server.events = [
    event("joined", 23, at(14, 37)), event("ended", 19, at(14, 33)), reported(19, at(14, 32)), event("joined", 24, at(14, 5)), reported(22, at(13, 58)),
    event("renamed", null, at(13, 40), { name: "Payment fixes" }), reported(16, at(13, 31), "gave_up"), reported(18, at(13, 26)), event("joined", 20, at(13, 20)),
    reported(19, at(13, 12), "problem"), event("joined", 19, at(12, 40)), reported(17, at(18, 12, 1)), event("left", 15, at(17, 40, 1), { otherGroupId: 9 }),
    event("joined", 17, at(16, 5, 1)), reported(14, at(15, 48, 1)), event("joined", 14, at(15, 2, 1)),
  ];
  return server;
}

/** Many Workers, many events, and a report of more parts than a page keeps. */
function large(): WorkWindowServer {
  const server = crowd(Number(asked.get("count") ?? 60), 45);
  server.reports = [reportOf(19, 1632, { createdAt: at(14, 32) })];
  server.texts.set(1632, Array.from({ length: 400 }, (_, i) => `Paragraph ${i}. ${"The ledger is read again before a new command is taken. ".repeat(2)}`.trim()).join("\n\n"));
  server.events = Array.from({ length: 90 }, (_, i): GroupEvent => ({
    eventId: 90 - i, groupId: 12, kind: "joined", at: at(14, 0) - i * 60_000, workerId: 1 + (i % 60), otherGroupId: null, previousName: null, name: null, legacyLabel: null, messageId: null,
  }));
  return server;
}

const server = asked.get("scene") === "large" ? large() : approved();

/** Who else is at work in the project: two Workers without a group, or more groups with `scene=groups`. */
function others(): readonly WorkerEntry[] {
  const group = (id: number, name: string, from: number, working: number, over: Partial<WorkerEntry> = {}) =>
    Array.from({ length: Math.max(working, 1) + (over.tone ? 1 : 0) }, (_, i) =>
      liveOf(memberOf(from + i, { activity: i < working ? "working" : "idle" }), { id, name }, i < working ? {} : over));
  if (asked.get("scene") === "groups") {
    return [...group(11, "Retry storm review", 40, 0), ...group(14, "Checkout copy", 50, 3), ...group(13, "Move every gateway to the new retry rules", 60, 4), ...group(15, "Refund report", 70, 1, { tone: "danger" })];
  }
  return [memberOf(26, { title: "Check the probe timeout", activity: "working" }), memberOf(25, { title: "Update the SDK" })]
    .map((member) => ({ ...liveOf(member, server.group), taskGroup: undefined }));
}
const besides = others();

/** When each working Worker began, as the live content of the computer would say. */
function liveReads() {
  const startedAt: Record<number, number> = { 21: at(14, 26), 23: at(14, 35), 26: at(14, 34) };
  const working = [...server.active, ...besides].flatMap(({ workerId, title, activity }) => (workerId !== undefined && activity === "working" ? [{ workerId, title }] : []));
  const conversations = Object.fromEntries(working.map(({ workerId, title }) => {
    const id = conversationOf(workerId);
    const turns = [{ id: workerId, conversationId: id, status: "running", startedAt: startedAt[workerId] ?? at(14, 0), endedAt: null, outcome: null }];
    return [id, { conversation: { id, kind: "worker", pmId: 1, projectId: null, title, createdAt: 0 }, messages: [], hasMore: false, workerId, turns } as unknown as ConversationView];
  }));
  const sessions = working.map(({ workerId }): SessionState => ({
    sessionId: workerId, conversationId: conversationOf(workerId), pmId: 1, generation: 1, status: "running", activity: "working", currentTool: null, rateLimit: null, lastEventAt: null,
  }));
  const devices = [{ key: "", state: { ...initialState, phase: "ready", conversations, sessions } }] as unknown as DeviceView[];
  return { ...createStore(() => new Map()), live: { ...createStore(() => ({ devices })), ensureConversation: () => {} } };
}

const client = Object.assign(createClient(null), { fetchWorkPage: (_pmId: number, query: WorkQuery) => server.answer(query) });
const reads = liveReads();
const switches = { online: asked.get("online") !== "no", denied: false };
let redraw = () => {};

interface Place {
  readonly id: string;
  readonly visit: WorkVisit | null;
  readonly title?: string;
}

const START: WorkTarget = (() => {
  switch (asked.get("view")) {
    case "activity": return { view: "activity", groupId: 12 };
    case "reports": return { view: "reports", groupId: 12, workerId: 19 };
    case "original": return { view: "original", groupId: 12, messageId: 1632, workerId: 19 };
    case "home": return { view: "overview" };
    default: return { view: "group", groupId: 12 };
  }
})();

/** Stands in for the shell: a column, a history of pages, and a blank page for whatever leaves Work. */
function Column() {
  const [places, setPlaces] = useState<readonly Place[]>([{ id: "1", visit: new WorkVisit(START, "0") }]);
  const [drawn, draw] = useReducer((count: number) => count + 1, 0);
  redraw = draw;
  const { id, visit, title } = places.at(-1)!;
  const { revision } = server;
  const { online, denied } = switches;
  const goBack = () => setPlaces((all) => (all.length > 1 ? all.slice(0, -1) : all));
  const go = (place: Omit<Place, "id">) => setPlaces((all) => [...all, { ...place, id: String(all.length + 1) + "/" + String(Date.now()) }]);
  const access = useMemo<WorkAccess | null>(() => visit && {
    visit, pageId: id, pmId: 1, pmConversationId: PM_CONVERSATION, revision: String(revision), online, denied, visible: true,
    open: (target) => go({ visit: new WorkVisit(target, id) }), back: goBack, reset: () => visit.reset(),
    revoke: () => { switches.denied = true; redraw(); },
  }, [visit, id, revision, online, denied]);
  const workers = useMemo(() => [...server.live(), ...besides], [drawn, revision]);
  const leave = (name: string) => go({ visit: null, title: name });
  if (access === null) return <TargetPanel title={title ?? ""} onBack={goBack}><Empty>Another page</Empty></TargetPanel>;
  return (
    <WorkContext value={access}>
      <WorkPage workers={workers} deviceName="Tokyo Mini" onBack={goBack} onClose={() => leave("Closed")}
        onOpenWorker={(conversationId) => leave(`Conversation ${conversationId}`)} onOpenMessage={(messageId) => leave(`Message ${messageId}`)} />
    </WorkContext>
  );
}

const again = () => {
  redraw();
  rereadWork(queryClient, "", 1);
};
let release = () => {};

const controls = {
  log: () => [...server.log],
  clearLog: () => { server.log.length = 0; },
  add(workerId: number, needsYou = false) {
    server.change(() => server.active.unshift(memberOf(workerId, { sandboxApprovalPending: needsYou })));
    again();
  },
  /** Finishes one Worker, which takes its row to History. */
  end(workerId: number) {
    server.change(() => {
      const member = server.active.find((item) => item.workerId === workerId)!;
      server.active = server.active.filter((item) => item !== member);
      server.ended.unshift({ ...member, status: "ended", activity: null, endedAt: Date.now() });
    });
    again();
  },
  /** Refuses every page that is not the first one, or all of them. */
  refuse(which: "pages" | "all" | "none") {
    server.before = which === "none" ? undefined : ({ cursor, window }) => {
      if (which === "all" || (cursor && window !== undefined)) throw refused(503);
    };
  },
  /** Leaves every answer open until `release`. */
  hold() {
    const open = new Promise<void>((resolve) => { release = resolve; });
    server.before = () => open;
  },
  release() {
    server.before = undefined;
    release();
  },
  check: again,
  online(value: boolean) {
    switches.online = value;
    redraw();
  },
  isReading: () => queryClient.isFetching() > 0,
};
Object.assign(window, { __work: controls });

if (asked.get("held") === "yes") controls.hold();
if (asked.get("refuse")) controls.refuse(asked.get("refuse") as "pages" | "all");
queryClient.mount();
manageReads(queryClient);
createRoot(document.getElementById("root")!).render(
  <DeviceReadsProvider value={reads}>
    <DeviceScope client={client} server={serverInfoFor("darwin")}>
      <AreaRoot area="workbench">
        <div style={{ width: asked.get("width") ?? "23rem", height: "100vh", marginLeft: "auto", display: "flex", background: "var(--t-base)" }}><Column /></div>
      </AreaRoot>
    </DeviceScope>
  </DeviceReadsProvider>,
);
