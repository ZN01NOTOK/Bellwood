import { describe, expect, it } from "vitest";
import { PM_ARCHIVE_RETENTION_MS, type WorkerMessageMeta } from "../../../../shared/index.ts";
import type { WorkerNow } from "../../../data-view.ts";
import { formatTime } from "../../../format.ts";
import { makeWorkerLine } from "../../../test-utils.ts";
import { closedOf } from "./closed.ts";
import type { ClosedFacts } from "./closed.ts";

const NOW = new Date(2027, 0, 15, 15, 0).getTime();
const AT = NOW - 28 * 60_000;
const TIME = formatTime(AT, new Date(NOW));

const closed = (over: Partial<ClosedFacts> = {}) => closedOf({ computer: "Tokyo", device: { status: "online", lastOnlineAt: AT }, project: "Billing", archivedAt: null, worker: null, now: NOW, ...over });
const outcomeOf = (event: WorkerMessageMeta["event"]) => ({ at: AT, line: makeWorkerLine({ id: 5, line: { event } }).meta as unknown as WorkerMessageMeta });
const ended = (state: WorkerNow["state"], event?: WorkerMessageMeta["event"], at: number | null = AT) => closed({ worker: { now: { state, at }, phase: "ended", outcome: event ? outcomeOf(event) : null } });

describe("a project", () => {
  it("is open while its computer is there or comes back", () => {
    for (const status of ["online", "connecting", "reconnecting"] as const) expect(closed({ device: { status, lastOnlineAt: AT } })).toBeNull();
  });

  it("says since when its computer is gone, before anything else", () => {
    expect(closed({ device: { status: "offline", lastOnlineAt: AT }, archivedAt: AT })).toEqual({ kind: "offline", text: "Tokyo is offline, last seen 28m ago" });
    expect(closed({ device: { status: "unreachable", lastOnlineAt: null } })).toEqual({ kind: "offline", text: "Tokyo is offline" });
  });

  it("keeps retained projects closed without promising deletion or counting past zero", () => {
    const archivedAt = NOW - PM_ARCHIVE_RETENTION_MS;
    expect(closed({ archivedAt: AT })?.text).toBe("Archived, 7 days left");
    expect(closed({ archivedAt: archivedAt + 1 })?.text).toBe("Archived, 1 day left");
    expect(closed({ archivedAt })).toEqual({ kind: "archived", text: "Archived" });
    expect(closed({ archivedAt: archivedAt - 1 })?.text).toBe("Archived");
  });
});

describe("a Worker", () => {
  it("takes messages while it works, and not while its project manager has to answer", () => {
    const at = (now: WorkerNow) => closed({ worker: { now, phase: "open", outcome: null } });
    expect(at({ state: "working", at: AT })).toBeNull();
    expect(at({ state: "waiting", at: AT, waitingFor: "you" })).toBeNull();
    expect(at({ state: "waiting", at: AT, waitingFor: "pm" })).toEqual({ kind: "waiting", text: "Waiting for Billing" });
  });

  it("says how it ended", () => {
    expect(ended("done", "report")).toEqual({ kind: "reported", text: `Reported ${TIME}` });
    expect(ended("failed", "worktree_failed")).toEqual({ kind: "no-worktree", text: "Couldn’t create its worktree" });
    expect(ended("failed", "turn_failed")).toEqual({ kind: "ended", text: `Ended ${TIME}` });
    expect(ended("cancelled")).toEqual({ kind: "ended", text: `Ended ${TIME}` });
    expect(ended("cancelled", undefined, null)).toEqual({ kind: "ended", text: "Ended" });
  });

  it("does not call an earlier report its end", () => expect(ended("cancelled", "report")).toEqual({ kind: "ended", text: `Ended ${TIME}` }));
});
