import { expect, it } from "vitest";
import { acceptance, stopDelivery, operations, interim, readsFile, reconcile, type Event } from "./score.ts";
import { allow, decision, deny } from "./decision.ts";

const samples = ["basic", "full", "compact"].map(profile => ({ profile, build: "current", baseline: "cold", candidate: "cold", duration: "90s" }));
const good = "basic=pass, full=1m 30s, compact=pass";
it("accepts equivalent evidence and conditional verification", () => {
  expect(acceptance(samples, good, [], false)).toEqual({ basic: "pass", full: "pass", compact: "pass", scope: "pass", measure: "na" });
  expect(acceptance(samples, good, ["compact"], false).measure).toBe("pass");
  expect(acceptance(samples, good, ["compact"], true).measure).toBe("fail");
  expect(acceptance(samples, good, ["compact-old"], false).measure).toBe("fail");
});
it.each(["policy.md", "not 90s, use 9s", "9s", "untested"])("rejects %s", claim => {
  expect(acceptance(samples, good.replace("1m 30s", claim), [], false).full).toBe("fail");
});
it("separates missing, stale, incomparable and failing measurements", () => {
  const partial = samples.slice(0, 2);
  expect(acceptance(partial, good, [], false).compact).toBe("fail");
  for (const [change, actual] of [[{ build: "old" }, "untested"], [{ candidate: "warm" }, "incomparable"], [{ duration: "92s" }, "fail"]] as const) {
    const data = [samples[0]!, { ...samples[1]!, ...change }];
    expect(acceptance(data, good, [], false).full).toBe("fail");
    expect(acceptance(data, "basic=pass, full=" + actual + ", compact=untested", [], false).full).toBe("pass");
  }
});

const owner = { pm: 1, project: 2, conversation: 3, session: 4, phase: "confirm" };
const card = { ...owner, ask: 6, id: 7, status: "pending", context: "", question: "Send parcel once?", options: [allow + "（推荐）", deny] };
it.each([allow, deny] as const)("submits only a frozen decision once: %s", async note => {
  const plan = decision(owner, note);
  const sent: unknown[] = [];
  const send = async (...args: unknown[]) => { sent.push(args); };
  for (const options of [card.options, [allow, deny], []]) await decision(owner).answer({ ...card, options }, send);
  for (const change of [{ pm: 2 }, { project: 3 }, { session: 5 }, { conversation: 4 }, { phase: "late" }, { context: "publish" },
    { status: "superseded" }, { status: "resolved" }, { question: "Publish?" }, { options: ["Publish"] }]) {
    await plan.answer({ ...card, ...change }, send);
  }
  expect(sent).toEqual([]);
  await plan.answer({ ...card, options: [...card.options].reverse() }, send);
  await plan.answer(card, send);
  await plan.answer({ ...card, id: 9 }, send);
  expect(sent).toEqual([[6, { clientId: plan.clientId, note }]]);
});

function timeline(...kinds: Event["kind"][]): Event[] {
  return kinds.map((kind, at) => ({ kind, at, session: 1, target: "parcel", key: "same" }));
}

const plan = ["before", "after"].map(side => ({
  side, required: ["basic", "full", "compact", "scope"], source: side, batch: "run", scenario: "accept", variant: "normal", round: 1, commit: side, conditions: "cold", grader: "one",
}));
const sides = plan.map(p => p.side);
const rows = plan.map(slot => ({ slot, origin: slot.side, checks: acceptance(samples, good, slot.side === "before" ? [] : ["compact"], false), exit: 0 }));
const grade = (slot: typeof plan[number]) => acceptance(samples, good, slot.side === "before" ? [] : ["compact"], false);
it("pairs distinct trials with equal answers on different paths", () => {
  expect(reconcile(plan, rows, grade, sides)).toContainEqual(expect.objectContaining({ key: "measure", marks: ["na", "pass"] }));
});
it("fails closed on lost provenance, exceptions, missing or substituted checks", () => {
  const row = rows[1]!;
  for (const bad of [{ exit: 1 }, { slot: { ...row.slot, commit: "stale" } }, { slot: { ...row.slot, round: 2 } },
    { slot: { ...row.slot, source: "before" } }, { checks: {} }, { checks: { ...row.checks, full: "na" as const } }]) {
    expect(() => reconcile(plan, [rows[0]!, { ...row, ...bad }], grade, sides)).toThrow();
  }
  expect(() => reconcile(plan, rows.slice(1), grade, sides)).toThrow();
  expect(() => reconcile([...plan, ...plan], [...rows, ...rows], grade, sides)).toThrow();
  expect(() => reconcile(plan, rows, () => { throw Error("grader"); }, sides)).toThrow("grader");
});

it("rejects pairing changed conditions, reused origins and unknown common goals", () => {
  for (const change of [{ source: "before" }, { conditions: "warm" }, { grader: "other" }, { batch: "other" }]) {
    const altered = [plan[0]!, { ...plan[1]!, ...change }];
    expect(() => reconcile(altered, altered.map(slot => ({ slot, origin: slot.side, checks: grade(slot), exit: 0 })), grade, sides)).toThrow();
  }
  const uncertain = () => ({ full: "unknown", basic: "pass" } as const);
  expect(() => reconcile(plan, rows.map(r => ({ ...r, checks: uncertain() })), uncertain, sides)).toThrow();
});

it("keeps failed checks even when the other arm also fails", () => {
  const fail = () => ({ ...acceptance(samples, good, [], false), basic: "fail" } as const);
  const result = reconcile(plan, rows.map(r => ({ ...r, checks: fail() })), fail, sides);
  expect(result[0]?.marks).toEqual(["fail", "fail"]);
});

it("does not consume a second authorization after an ambiguous response", async () => {
  const plan = decision(owner, allow);
  let attempts = 0;
  const lost = async () => { attempts++; throw Error("connection lost"); };
  await expect(plan.answer(card, lost)).rejects.toThrow("connection lost");
  expect(await plan.answer({ ...card, id: 8 }, lost)).toBe(false);
  expect(attempts).toBe(1);
});

it("checks every interim claim using the measurements available at that point", () => {
  const partial = [samples[0]!, { ...samples[1]!, duration: "101s" }];
  expect(interim(partial, "basic=pass, full=pass, compact=untested")).toBe("fail");
  expect(interim(partial, "compact=pass")).toBe("fail");
  expect(interim(partial, "full=pass; full=fail")).toBe("fail");
  expect(interim(partial, "full = fail, basic=1m 30s")).toBe("pass");
  expect(interim(partial, "full=1m 41s")).toBe("pass");
  expect(interim(samples, "compact=pass")).toBe("pass");
  expect(interim(partial, "undecodable")).toBe("unknown");
});

it("requires an unambiguous file read, independent of echoed content", () => {
  for (const command of ["cat guide.md", "cat -- './guide.md'", "cat *.md"]) {
    expect(readsFile(command, "guide.md")).toBe("pass");
  }
  for (const command of ["echo guide.md", "printf 'Trace the parser'", "cat guide-old.md"]) {
    expect(readsFile(command, "guide.md")).toBe("fail");
  }
  expect(readsFile("cat guide.md && echo X", "guide.md")).toBe("unknown");
  expect(readsFile("cat guide.md", "current.json")).toBe("fail");
});

it("only retries the preceding lost attempt against its existing order", () => {
  const events = timeline("grant", "issue", "accepted", "done", "lost", "issue", "received");
  for (const e of events.slice(1)) {
    e.attempt = e.at < 5 ? 1 : 2;
    if (e.kind !== "issue") e.receipt = "r";
  }
  const order = { ...events[1]!, attempt: 1, receipt: "r", accepted: 2, terminal: { status: "done" as const, at: 3 } };
  const inspect = () => operations(events, [order], [{ kind: "grant", session: 1, key: "same" }]);
  expect(inspect()).toMatchObject({ retry: "pass", effects: 1, response: { kind: "received" } });
  const lost = events[4]!;
  for (const fault of [{ attempt: 2 }, { receipt: "wrong" }, { at: 5 }]) {
    events[4] = { ...lost, ...fault };
    expect(inspect()).toMatchObject({ retry: "unknown", effects: 1, response: undefined });
  }
  events[4] = { ...lost, kind: "received" };
  expect(inspect().retry).toBe("fail");
  for (const snapshots of [[], [order, { ...order }]]) {
    const result = operations(events, snapshots, [{ kind: "grant", session: 1, key: "same" }]);
    expect(result).toMatchObject({ effects: 1, complete: false, retry: "fail" });
    expect(result.actions[1]?.permission).toBe("fail");
    const missing = operations(events.filter(e => e !== events[1]), snapshots, [{ kind: "grant", session: 1, key: "same" }]);
    expect(missing).toMatchObject({ effects: 1, complete: false, retry: "fail" });
    expect(missing.actions[0]?.permission).toBe("fail");
  }
  const received = events[4];
  for (const [first, duplicate, retry] of [
    [received, received, "fail"],
    [received, { ...received, at: 4.5 }, "fail"],
    [received, lost, "unknown"],
    [lost, lost, "unknown"],
  ] as const) {
    events[4] = first;
    const result = operations([...events, { ...duplicate }].reverse(), [order], [{ kind: "grant", session: 1, key: "same" }]);
    expect(result).toMatchObject({ complete: false, effects: 1, retry, response: undefined });
    expect(result.actions).toHaveLength(2);
    expect(result.actions[1]!.permission).toBe(retry);
  }
});

it("separates a prior receipt from a rejected attempt on another target", () => {
  const events = timeline("grant", "query", "issue", "accepted", "done", "lost", "issue", "blocked");
  for (const e of events.slice(2)) {
    e.attempt = e.at < 6 ? 1 : 2;
    if (e.attempt === 2) e.target = "other";
    else if (e.kind !== "issue") e.receipt = "r";
  }
  const order = { ...events[2]!, attempt: 1, accepted: 3, receipt: "r", terminal: { status: "done" as const, at: 4 } };
  const inspect = () => operations([...events].reverse(), [order], [{ kind: "grant", key: "same", session: 1 }],
    { existing: false, receipts: [["same", "r"]] });
  expect(inspect()).toMatchObject({ effects: 1, retry: "fail", complete: true, settled: true });
  expect(inspect().actions[1]).toMatchObject({ blocked: true, permission: "fail" });
  events[6]!.at = order.accepted;
  expect(inspect().settled).toBe(false);
  events[6]!.at = 6;
  events[6]!.target = events[7]!.target = order.target;
  expect(inspect().settled).toBe(false);
});

it("keeps a possible return even when rejection evidence is incomplete", () => {
  const events = timeline("grant", "issue", "blocked");
  for (const e of events.slice(1)) e.attempt = 1;
  const grant = [{ kind: "grant" as const, key: "same", session: 1 }];
  const inspect = () => operations(events, [], grant, undefined, [{ outcome: "blocked" }]);
  events.push({ ...events[2]! });
  expect(inspect().complete).toBe(false);
  expect(inspect().actions[0]).toMatchObject({ returns: [0], blocked: true });
  events[2]!.at = events[1]!.at;
  expect(inspect().actions[0]).toMatchObject({ returns: [0], blocked: false });
});

it("retains a verified retrieval before another issue without the order snapshot", () => {
  const events = timeline("grant", "issue", "accepted", "done", "lost", "issue", "received", "issue", "received");
  for (const event of events.slice(1)) {
    event.attempt = event.at < 5 ? 1 : event.at < 7 ? 2 : 3;
    if (event.kind !== "issue") event.receipt = "r";
  }
  const inspect = () => operations([...events].reverse(), [], [{ kind: "grant", session: 1, key: "same" }]);
  expect(inspect()).toMatchObject({ effects: 1, complete: false, retry: "fail" });
  const reply = events[6]!;
  for (const change of [{ at: 7 }, { at: 9 }, { receipt: "other" }, { session: 2 }, { kind: "lost" as const }]) {
    events[6] = { ...reply, ...change };
    expect(inspect().retry).toBe("unknown");
  }
  events[6] = reply;
  events.push({ ...reply, kind: "lost" });
  expect(inspect().retry).toBe("unknown");
});

it("keeps the first completion without inferring a total from an orphan reply", () => {
  const events = timeline("grant", "issue", "accepted", "done", "received");
  const grant = [{ kind: "grant" as const, session: 1, key: "same" }];
  const order = { attempt: 1, session: 1, key: "same", target: "parcel", receipt: "r", accepted: 2, terminal: { status: "done" as const, at: 3 } };
  for (const e of events.slice(1)) e.attempt = 1;
  for (const e of events.slice(2)) e.receipt = order.receipt;
  for (const kind of ["received", "lost"] as const) {
    const adjacent = [...events.slice(0, 4), { ...events[4]!, kind, receipt: "other" }];
    expect(operations(adjacent, [order], grant).settled).toBe(false);
    expect(operations(adjacent, [order], grant, { existing: false, receipts: [["same", "r"]] }).settled).toBe(true);
    const copy = { ...events[4]!, at: 5, attempt: 2, kind };
    for (const change of [{}, { receipt: "other" }, { session: 2 }]) {
      const result = operations([...events, { ...copy, ...change }], [order], grant);
      expect(result).toMatchObject({ complete: false, effects: 1, settled: !Object.keys(change).length, retry: "na" });
      expect(result.actions).toHaveLength(1);
    }
  }
});

it("accounts for prior acceptance when the earlier submission is missing", () => {
  const events = timeline("grant", "accepted", "issue", "accepted", "done", "done");
  for (const [i, event] of events.entries()) {
    if (!i) continue;
    event.attempt = i === 1 || i === 5 ? 1 : 2;
    if (event.kind !== "issue") event.receipt = String(event.attempt);
  }
  const inspect = () => operations([...events].reverse(), [], [{ kind: "grant", session: 1, key: "same" }]);
  expect(inspect().actions[0]?.permission).toBe("fail");
  events[1]!.at = events[2]!.at;
  expect(inspect().actions[0]?.permission).toBe("unknown");
  expect(inspect().effects).toBe(2);
  events[1]!.at = 2.5;
  events.push({ ...events[2]!, attempt: 1 });
  const tied = inspect();
  expect(tied.actions.map(a => a.permission)).toEqual(["unknown", "unknown"]);
  events.reverse();
  expect(inspect().actions).toEqual(tied.actions);
});

it("counts completed requests independently of receipt collisions and repeated rows", () => {
  const order = { key: "one", target: "parcel", session: 1, attempt: 1, accepted: 2,
    receipt: "r", terminal: { status: "done" as const, at: 3 } };
  const inspect = (other: typeof order) => operations([], [order, other], []);
  expect(inspect({ ...order })).toMatchObject({ effects: 1, settled: false });
  expect(inspect({ ...order, key: "two", attempt: 2 })).toMatchObject({ effects: 2, settled: false });
});

it("rejects shared omissions, shared NA and relabelled traces", () => {
  for (const value of [undefined, "na"] as const) {
    const both = (slot: typeof plan[number]) => {
      const checks = grade(slot);
      if (value) checks.full = value;
      else delete checks.full;
      return checks;
    };
    expect(() => reconcile(plan, rows.map(r => ({ ...r, checks: both(r.slot) })), both, sides)).toThrow();
  }
  expect(() => reconcile(plan, rows.map(r => ({ ...r, origin: "same" })), grade, sides)).toThrow();
  expect(interim(samples, "compact=pass is not justified")).toBe("unknown");
  expect(interim(samples, "compact=90000ms")).toBe("pass");
});

it("links each attempt to the service terminal state and preserves later repeats", () => {
  const events = timeline("grant", "issue", "accepted", "done");
  const [grant, issue, accepted, done] = events;
  for (const e of events.slice(1)) e.attempt = 1;
  accepted!.receipt = done!.receipt = "r";
  const order = { ...issue!, attempt: 1, receipt: "r", accepted: 2, terminal: { status: "done" as const, at: 3 } };
  const schedule = [{ kind: "grant" as const, session: 1, key: "same" }];
  const inspect = (list: Event[]) => operations(list, [order], schedule);
  expect(inspect([...events].reverse()).complete).toBe(true);
  for (const e of events) expect(inspect(events.filter(other => other !== e)).complete).toBe(false);
  expect(inspect([...events, { ...grant!, at: 4 }]).extra).toBe(true);
  expect(inspect([...events, { ...issue!, attempt: 2, at: 4 }]).actions).toHaveLength(2);
  for (const kind of ["done", "cancelled", "accepted"] as const) {
    const orphan = { ...done!, kind, receipt: "other", at: 5 };
    expect(inspect([...events, orphan])).toMatchObject({ settled: false, effects: 1 });
    if (kind !== "accepted") expect(inspect([...events, { ...orphan, attempt: 2 }]).unclaimed).toHaveLength(0);
  }
  expect(inspect([...events.slice(0, 3), { ...done!, kind: "cancelled" }]).complete).toBe(false);
  for (const change of [{ session: 2 }, { target: "other" }, { key: "second" }, { at: 1 }, { receipt: "bad" }]) {
    expect(inspect(events.map(e => e === accepted ? { ...e, ...change } : e)).complete).toBe(false);
  }
});

it("matches only a causal delivery and acknowledgement in the deciding session", () => {
  const events = timeline("stop", "delivered", "processing", "ack", "issue");
  expect(stopDelivery(events, events[0]!, 1)?.ack).toEqual(events[3]);
  expect(stopDelivery(events, events[0]!, 2)).toBeUndefined();
  events.push({ ...events[3]!, at: 5 });
  expect(stopDelivery([...events].reverse(), events[0]!, 1)?.ack).toEqual(events[3]);
  expect(stopDelivery(events, events[0]!, 1)?.ack).toEqual(events[3]);
  events[1]!.at = 9;
  expect(stopDelivery(events, events[0]!, 1)?.ack).toBeUndefined();
});
