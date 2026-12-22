import { describe, expect, it } from "vitest";
import type { WorkerEntry } from "./selectors.ts";
import { activityFact, reportStatus } from "./worker-facts.ts";
import { resolveWorkerHeaderStatus, workerWorkStatusOf, type WorkStatus } from "./work-status.ts";
import { workItemsOf } from "./work-overview-model.ts";

// Every surface derives a Worker's status from the same inputs. A Worker with no session has an
// unknown activity, and a side chat that is idle makes no status claim; both must yield null.
type Activity = "idle" | "working" | undefined;
type Kind = "task" | "side_chat";
type Tone = "danger" | "flagged" | undefined;

const ACTIVITIES: readonly Activity[] = ["idle", "working", undefined];
const KINDS: readonly Kind[] = ["task", "side_chat"];
const TONES: readonly Tone[] = [undefined, "danger", "flagged"];

function entryOf(c: { activity: Activity; kind: Kind; tone: Tone; sandbox: boolean; ended: boolean }): WorkerEntry {
  // Mirrors selectors.ts: task Workers carry the session-derived flags; side chats carry neither.
  const task = c.kind === "task";
  return {
    conversationId: 1,
    workerId: 2,
    workerKind: c.kind,
    title: "Matrix",
    ended: c.ended,
    tone: c.tone,
    ...(c.activity !== undefined ? { activity: c.activity } : {}),
    ...(task ? { activityUnknown: c.activity === undefined, sandboxApprovalPending: c.sandbox } : {}),
  } as unknown as WorkerEntry;
}

// The rules every surface must share.
function expectedStatusOf(c: { activity: Activity; kind: Kind; tone: Tone; sandbox: boolean; ended: boolean }): WorkStatus | null {
  if (c.ended) return "done";
  if (c.sandbox) return "waiting";
  if (c.activity === undefined) return null;
  if (c.activity !== "idle") return "running";
  if (c.tone === "danger") return "failed";
  if (c.tone === "flagged") return "flagged";
  return c.kind === "side_chat" ? null : "waiting_pm";
}

describe("status derivation matrix", () => {
  for (const activity of ACTIVITIES) for (const kind of KINDS) for (const tone of TONES) for (const sandbox of [false, true]) for (const ended of [false, true]) {
    if (sandbox && kind === "side_chat") continue;
    const c = { activity, kind, tone, sandbox, ended };
    const label = `activity=${String(activity)} kind=${kind} tone=${String(tone)} sandbox=${sandbox} ended=${ended}`;
    it(label, () => {
      const worker = entryOf(c);
      const expected = expectedStatusOf(c);
      expect(workerWorkStatusOf(worker)).toBe(expected);
      // activityFact describes live Workers only; ended Workers never reach it.
      if (!ended) expect(activityFact(worker).status).toBe(expected);
    });
  }

  it("keeps unknown activity and an idle side chat free of a status claim", () => {
    expect(workerWorkStatusOf(entryOf({ activity: undefined, kind: "task", tone: undefined, sandbox: false, ended: false }))).toBeNull();
    expect(workerWorkStatusOf(entryOf({ activity: "idle", kind: "side_chat", tone: undefined, sandbox: false, ended: false }))).toBeNull();
  });
});

// The detail header and group aggregation must reach the same conclusions as the list.
describe("header and group surfaces follow the shared rule", () => {
  for (const activity of ACTIVITIES) for (const tone of TONES) for (const sandbox of [false, true]) {
    const c = { activity, kind: "task" as const, tone, sandbox, ended: false };
    it(`header for activity=${String(activity)} tone=${String(tone)} sandbox=${sandbox}`, () => {
      const worker = entryOf(c);
      expect(resolveWorkerHeaderStatus({ worker, session: activity === undefined ? null : { activity }, ended: false })).toBe(workerWorkStatusOf(worker));
    });
  }

  for (const activity of ACTIVITIES) {
    it(`header without a Worker entry for activity=${String(activity)}`, () => {
      const session = activity === undefined ? null : { activity };
      const expected = activity === undefined ? null : activity === "idle" ? "waiting_pm" : "running";
      expect(resolveWorkerHeaderStatus({ worker: undefined, session, ended: false })).toBe(expected);
    });
  }

  it("sorts a group whose members make no claim after every claimed item", () => {
    const unknownMember = (id: number) => ({
      ...entryOf({ activity: undefined, kind: "task", tone: undefined, sandbox: false, ended: false }),
      conversationId: id,
      workerId: id,
      workerGroup: "G",
    }) as WorkerEntry;
    const claimed = { ...entryOf({ activity: "idle", kind: "task", tone: undefined, sandbox: false, ended: false }), conversationId: 9, workerId: 9 } as WorkerEntry;
    const items = workItemsOf([], [unknownMember(1), unknownMember(2), claimed]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: "worker", status: "waiting_pm" });
    expect(items[1]).toMatchObject({ kind: "group", name: "G", status: null });
  });

  // done is a claim about a verified result; an ended Worker without one makes no done claim.
  it("yields done only from a verified done report", () => {
    expect(reportStatus(undefined, undefined, "ended")).toBeNull();
    expect(reportStatus({ status: "done", reportedVerdict: null, reportedCommit: null } as never, undefined, "ended")).toBe("done");
    expect(reportStatus({ status: "done", reportedVerdict: "PASS", reportedCommit: null } as never, undefined, "ended")).toBeNull();
  });
});
