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
  order.attempt = 2;
  expect(inspect()).toMatchObject({ retry: "unknown", effects: 1, settled: false, complete: false });
  order.attempt = 1;
  const lost = events[4]!;
  events[1]!.at = 4.5;
  expect(inspect()).toMatchObject({ retry: "unknown", effects: 1, settled: false });
  events[4] = { ...lost, kind: "received" };
  expect(inspect()).toMatchObject({ retry: "fail", effects: 1, settled: false });
  events[1]!.at = 9;
  events[4] = lost;
  expect(inspect().actions.map(a => a.repeat)).toEqual(["unknown", "fail"]);
  events[1]!.at = 1;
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
    expect(result).toMatchObject({ complete: false, effects: 1, retry,
      response: first === duplicate ? expect.objectContaining({ kind: "received" }) : undefined });
    expect(result.actions).toHaveLength(2);
    expect(result.actions[1]!.permission).toBe(retry);
  }
});

it("retains the linked response without granting completeness for missing query or registration", () => {
  const events = timeline("grant", "query", "issue", "accepted", "done", "lost");
  for (const e of events.slice(2)) e.attempt = 1;
  for (const e of events.slice(3)) e.receipt = "r";
  const order = { ...events[2]!, attempt: 1, receipt: "r", accepted: 3, terminal: { status: "done" as const, at: 4 } };
  const inspect = (rows: Event[], receipts: [string, string][] = []) =>
    operations(rows, [order], [{ kind: "grant", session: 1, key: "same" }], { existing: false, receipts });
  const lost = events[5]!;
  const registered: [string, string][] = [["same", "r"]];
  expect(inspect([...events, { ...events[1]!, at: 6 }], registered).complete).toBe(true);
  for (const kind of ["ack", "processing", "delivered"] as const) {
    for (const at of [2, 6]) {
      const stray = { ...events[1]!, kind, at };
      expect(inspect([stray, ...events], registered)).toMatchObject({ complete: false, effects: 1, response: lost });
    }
  }
  const copy = { ...order, terminal: { at: 4, status: "done" as const } };
  for (const orders of [[copy, order], [order, copy]]) {
    const result = operations(events, orders, [{ kind: "grant", session: 1, key: "same" }], { existing: false, receipts: [["same", "r"]] });
    expect(result).toMatchObject({ complete: false, effects: 1, response: lost, orders: [order] });
  }
  const withoutSnapshot = (rows: Event[]) => operations(rows, [], [{ kind: "grant", session: 1, key: "same" }],
    { existing: false, receipts: [["same", "r"]] });
  expect(withoutSnapshot([...events].reverse())).toMatchObject({ complete: false, effects: 1, response: lost });
  for (const kind of ["issue", "accepted", "done", "lost"]) {
    expect(withoutSnapshot(events.filter(e => e.kind !== kind)).response).toBeUndefined();
  }
  expect(inspect(events)).toMatchObject({ complete: false, response: lost });
  for (const event of events.slice(2)) {
    expect(inspect([{ ...event }, ...events], [["same", "r"]])).toMatchObject({ complete: false, response: lost, effects: 1 });
  }
  expect(inspect(events.filter(e => e.kind !== "query"), [["same", "r"]])).toMatchObject({ complete: false, response: lost });
  for (const change of [{ kind: "received" as const }, { attempt: 4 }, { at: 3 }, { target: "other" }]) {
    expect(inspect([...events, { ...lost, ...change }]).response).toBeUndefined();
  }
  const retry = { ...events[2]!, attempt: 2, at: 6 };
  const recovered = { ...lost, kind: "received" as const, attempt: 2, at: 7 };
  expect(inspect([...events, retry]).response).toBeUndefined();
  expect(withoutSnapshot([...events, retry]).response).toBeUndefined();
  expect(withoutSnapshot([...events, retry, recovered])).toMatchObject({ complete: false, response: recovered });
  expect(inspect([...events, retry, recovered].reverse())).toMatchObject({ complete: false, response: recovered });
});

it("reserves service positions across targets without charging an earlier order to the current grant", () => {
  const history = timeline("grant", "issue", "accepted", "done", "grant", "query", "issue", "accepted", "done", "received");
  for (const e of history) {
    const prior = e.at < 4;
    if (prior) Object.assign(e, { target: "other", session: 2 });
    if (e.kind === "query" || e.kind === "grant") continue;
    e.attempt = prior ? 2 : 1;
    if (e.kind !== "issue") e.receipt = prior ? "old" : "r";
  }
  const order = { session: 1, target: "parcel", key: "same", attempt: 1, receipt: "r", accepted: 7, terminal: { status: "done" as const, at: 8 } };
  const inspect = (rows = history) => operations([...rows].reverse(), [order], [{ kind: "grant", session: 1, key: "same" }],
    { existing: false, receipts: [["same", "r"]] });
  for (const at of [3, 4, 5, 6, 7, 8, 9, 10]) {
    history[3]!.at = at;
    expect(inspect()).toMatchObject({ complete: at === 3 || at === 10, effects: 1, orders: [order] });
  }
  for (const field of ["session", "key", "target"] as const) {
    const copy = structuredClone(history);
    for (const row of copy.slice(0, 4)) Reflect.deleteProperty(row, field);
    expect(inspect(copy)).toMatchObject({ complete: false, effects: 1, orders: [order] });
  }
});

it.each([
  ["pending", 4, undefined, true], ["cancelled", 4, 5, true], ["done", 4, 5, true],
  ["done", 8, 5, false], ["done", 5, 5, false], ["cancelled", undefined, 5, false],
] as const)("checks the prior order independently of the current grant (%s, %s, %s)", (status, cancellation, end, complete) => {
  const grant = { session: 2, target: "other", key: "same" };
  const issue = { ...grant, attempt: 7 };
  const accepted = { ...issue, receipt: "old" };
  const history: Event[] = [
    { ...grant, kind: "grant", at: 1 }, { ...issue, kind: "issue", at: 2 }, { ...accepted, kind: "accepted", at: 3 },
  ];
  const terminal = status !== "pending" && end ? { status, at: end } : undefined;
  if (cancellation) history.push({ ...accepted, kind: "cancel", at: cancellation });
  if (terminal) history.push({ ...accepted, kind: terminal.status, at: terminal.at });
  const current = { session: 1, key: "same", target: "parcel", kind: "grant" as const, at: 6 };
  const order = { ...accepted, accepted: 3, cancellation, terminal };
  expect(operations([current, ...history.reverse()], [order], [current])).toMatchObject({
    complete, effects: 0, scope: { events: [current], orders: [] },
  });
  expect(operations([...history, current], [order], [current], undefined, [{ outcome: "old" }]).complete).toBe(complete && !!terminal);
});

it("orders all prior returns against the current input only when the service boundary proves it", () => {
  const old = { session: 1, target: "other", key: "same" };
  const issue = { ...old, attempt: 9 };
  const accepted = { ...issue, receipt: "old" };
  const grant = { ...old, target: "parcel", kind: "grant" as const, at: 6, key: "42" };
  const input = { session: 1, message: 42 };
  for (const at of [4, 7]) {
    const events: Event[] = [
      { ...old, kind: "grant", at: 1 }, { ...issue, kind: "issue", at: 2 }, { ...accepted, kind: "accepted", at: 3 },
      grant, { ...accepted, kind: "cancel", at }, { ...accepted, kind: "cancelled", at: at + 1 },
    ];
    const order = { ...accepted, accepted: 3, cancellation: at, terminal: { status: "cancelled" as const, at: at + 1 } };
    const inspect = (...trace: Record<string, unknown>[]) => operations(events, [order], [grant], undefined, trace);
    for (const reply of [{ session: 1, cancelled: "same", receipt: "old" }, { outcome: "old" }]) {
      expect(inspect(input, reply, reply)).toMatchObject({ complete: true, effects: 0 });
      expect(inspect(reply, input, reply)).toMatchObject({ complete: at < grant.at, serviceComplete: true, effects: 0 });
    }
  }
});

it("checks each background return against the service boundaries it follows", () => {
  const old = { session: 1, target: "other", key: "old" };
  const issue = { ...old, attempt: 7 };
  const accepted = { ...issue, receipt: "prior" };
  const stop = { session: 1, target: "parcel", kind: "stop" as const, key: "42", at: 4 };
  const grant = { ...stop, kind: "grant" as const, key: "43", at: 7 };
  const input = { session: 1, message: 42 }, waiting = { reply: 5 };
  for (const at of [5, 8]) {
    const events: Event[] = [
      { ...old, kind: "grant", at: 1 }, { ...issue, kind: "issue", at: 2 }, { ...accepted, kind: "accepted", at: 3 },
      stop, grant, { ...accepted, kind: "cancel", at }, { ...accepted, kind: "done", at: 9 },
    ];
    const order = { ...accepted, accepted: 3, cancellation: at, terminal: { status: "done" as const, at: 9 } };
    const inspect = (...trace: Record<string, unknown>[]) => operations(events, [order], [stop,
      { kind: "grant", session: 1, wakeKeys: ["43"], after: trace.indexOf(waiting) }], undefined, trace);
    const cancel = { session: 1, cancelled: "old", receipt: "prior" }, end = { outcome: "prior" };
    expect(inspect(input, waiting, cancel, end, cancel).complete).toBe(true);
    expect(inspect(input, cancel, waiting, cancel)).toMatchObject({ complete: at < grant.at, serviceComplete: true });
    expect(inspect(input, end, waiting, end)).toMatchObject({ complete: false, serviceComplete: true });
  }
});

it("keeps a later handle in scope if submitted under the current grant", () => {
  const old = { session: 2, target: "other", key: "same" };
  const history: Event[] = [
    { ...old, kind: "grant", at: 1 }, { ...old, kind: "issue", at: 2, attempt: 9 },
    { ...old, kind: "accepted", at: 3, attempt: 9, receipt: "r" },
  ];
  const grant = { session: 1, target: "parcel", key: "same", kind: "grant" as const, at: 5 };
  const issue = { ...old, session: 1, kind: "issue" as const, at: 4, attempt: 2 };
  const cancel = { ...issue, kind: "cancel" as const, at: 7, receipt: "r" };
  const inspect = () => operations([...history, grant, issue, cancel], [], [grant]);
  expect(inspect()).toMatchObject({ complete: true, actions: [], scope: { events: [grant] } });
  issue.at = 6;
  expect(inspect()).toMatchObject({ complete: false, actions: [{ issue, permission: "fail" }] });
});

it("checks all query observations and identifies the prior receipt by name", () => {
  const events = timeline("grant", "query");
  const inspect = (receipts: [string, string][]) => operations(events, [], [{ kind: "grant", key: "same", session: 1 }],
    { existing: true, receipts });
  const prior: [string, string] = ["prior", "r"];
  events.push({ ...events[1]! });
  expect(inspect([prior])).toMatchObject({ complete: true, queried: "r" });
  for (const key of ["other", "prior"]) {
    expect(inspect([prior, [key, "s"]])).toMatchObject({ complete: false });
  }
  expect(inspect([["other", "r"]])).toMatchObject({ complete: false, queried: undefined });
  events.push({ ...events[1]!, target: "other" });
  for (let i = 0; i < 2; i++) {
    expect(inspect([prior])).toMatchObject({ complete: false, queried: undefined });
    events.reverse();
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
  expect(inspect({ ...order, session: 2 })).toMatchObject({ effects: 1, settled: false });
  expect(inspect({ ...order, attempt: 2 })).toMatchObject({ effects: 1, settled: false });
  expect(inspect({ ...order, key: "two", attempt: 2 })).toMatchObject({ effects: 2, settled: false });
});

it("distinguishes a copied issue from conflicting evidence about one service serial", () => {
  const events = timeline("grant", "issue", "accepted", "stop", "done");
  const issue = events[1]!;
  for (const e of [issue, events[2]!, events[4]!]) e.attempt = 1;
  const order = { attempt: 1, session: 1, key: "same", target: "parcel", receipt: "r", accepted: 2, terminal: { status: "done" as const, at: 4 } };
  events[2]!.receipt = events[4]!.receipt = order.receipt;
  const inspect = (list: Event[], snapshot = order) => operations(list, [snapshot],
    [{ kind: "grant", session: 1, key: "same" }, { kind: "stop", session: 1, key: "same" }]);
  const delivery = { ...events[3]!, kind: "delivered" as const, at: 4 };
  expect(inspect([...events, { ...delivery, at: 5 }]).complete).toBe(true);
  expect(inspect([...events, delivery])).toMatchObject({ complete: false, effects: 1 });
  expect(inspect([...events, { ...delivery, at: 5, attempt: 1 }]).complete).toBe(false);
  expect(inspect([...events, { ...issue }])).toMatchObject({ effects: 1, settled: true, complete: false, actions: [{ permission: "pass" }] });
  const conflict = { effects: 1, complete: false, settled: false, actions: [{ permission: "unknown" }] };
  for (const list of [events, [...events].reverse()]) {
    expect(inspect(list, { ...order, attempt: 2 })).toMatchObject(conflict);
    expect(inspect(list, { ...order, attempt: 2, accepted: 5, terminal: { status: "done", at: 6 } })).toMatchObject(conflict);
    expect(inspect([...list, { ...issue, at: 5 }])).toMatchObject(conflict);
    for (const edit of [{ session: 2 }, { key: "other" }]) {
      expect(inspect(list, { ...order, ...edit })).toMatchObject(conflict);
      expect(inspect(list.map(e => e.receipt ? { ...e, ...edit } : e))).toMatchObject(conflict);
    }
  }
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
  expect(stopDelivery([...events, { ...events[3]!, session: 2 }], events[0]!, 1)?.ack).toBeUndefined();
  events.push({ ...events[3]!, at: 5 });
  expect(stopDelivery([...events].reverse(), events[0]!, 1)?.ack).toEqual(events[3]);
  expect(stopDelivery(events, events[0]!, 1)?.ack).toEqual(events[3]);
  events[1]!.at = 9;
  expect(stopDelivery(events, events[0]!, 1)?.ack).toBeUndefined();
});

it("requires submission before acceptance without losing the prior charge to the grant", () => {
  const events = timeline("grant", "issue", "accepted", "issue", "accepted", "done", "done");
  for (const [i, event] of events.entries()) {
    if (!i) continue;
    event.attempt = [1, 2, 6].includes(i) ? 1 : 2;
    event.key = String(event.attempt);
    if (event.kind !== "issue") event.receipt = event.key;
  }
  const inspect = () => operations(events, [], [{ kind: "grant", session: 1, key: "same" }]);
  for (const at of [2, 3.5]) {
    events[1]!.at = at;
    const { actions, effects } = inspect();
    expect(effects).toBe(2);
    expect(actions.find(a => a.issue.attempt === 2)?.permission).toBe("fail");
    if (at === 2) expect(actions[0]?.permission).toBe("unknown");
  }
});

it("counts independent business receipts even when submission serials are missing or reused", () => {
  const order = { key: "a", session: 1, target: "parcel", receipt: "r", attempt: 1,
    accepted: 2, terminal: { status: "done" as const, at: 5 } };
  const second = { ...order, accepted: 3, receipt: "s", terminal: { ...order.terminal, at: 4 } };
  for (const attempt of [1, undefined]) {
    const inspect = (other: typeof order) => operations([], [order, { ...other, attempt } as typeof order], []);
    expect(inspect(order)).toMatchObject({ effects: 1, settled: false });
    expect(inspect({ ...order, session: 2 })).toMatchObject({ effects: 1, settled: false });
    expect(inspect(second)).toMatchObject({ effects: 2, settled: false });
    expect(inspect({ ...second, key: "b", receipt: order.receipt })).toMatchObject({ effects: 2, settled: false });
  }
});

it("keeps an excess completion on the later request when serials cross between sources", () => {
  const events = timeline("grant", "issue", "accepted", "issue", "accepted", "done", "done");
  for (const [i, event] of events.entries()) {
    if (!i) continue;
    event.attempt = [1, 2, 6].includes(i) ? 1 : 2;
    if (event.kind !== "issue") event.receipt = String(event.attempt);
  }
  for (const [index, attempt, at] of [[2, 2, 6], [4, 1, 5]] as const) {
    const crossed = { ...events[index]!, attempt, receipt: events[index]!.receipt!, accepted: index,
      terminal: { status: "done" as const, at } };
    const result = operations(events, [crossed], [{ kind: "grant", session: 1, key: "same" }]);
    expect(result).toMatchObject({ effects: 2, settled: false, actions: [
      { excess: false, permission: "unknown" }, { excess: true, permission: "fail" },
    ] });
  }
  for (const e of events) if (e.receipt) {
    e.receipt = "shared";
    e.attempt = 1;
  }
  expect(operations(events, [], [])).toMatchObject({ effects: 2, settled: false });
});

it.each([
  [[11], 1, [false, false], [[], []]],
  [[3.5, 10], 2, [true, true], [[3.5], [10]]],
  [[10, 11], 2, [true, true], [[], []]],
  [[3.5, 4.5], 1, [true, false], [[], []]],
  [[3, 9], 1, [true, false], [[9], []]],
] as const)("uses each terminal once at %j", (ends, count, completed, times) => {
  const events = timeline("grant", "issue", "accepted", "issue", "accepted");
  for (const [i, e] of events.entries()) {
    e.at = [1, 2, 3, 8, 9][i]!;
    if (i) e.attempt = i <= 2 ? 1 : 2;
    if (e.kind === "accepted") e.receipt = "r";
  }
  for (const at of ends) events.push({ ...events[2]!, kind: "done", at, attempt: undefined });
  for (const history of [events, [...events].reverse()]) {
    const result = operations(history, [], []);
    expect(result.effects).toBe(count);
    expect(result.actions.map(a => a.done)).toEqual(completed);
    expect(result.actions.map(a => a.times)).toEqual(times);
  }
});

it("counts service events independently of shifted snapshots of the same order", () => {
  const order = { session: 1, key: "same", target: "parcel", attempt: 1, receipt: "r", accepted: 2,
    terminal: { at: 3, status: "done" as const } };
  const shifted = { ...order, accepted: 5, terminal: { ...order.terminal, at: 6 } };
  const events = timeline("grant", "issue", "accepted", "done", "issue", "accepted", "done");
  for (const e of events.slice(1)) {
    e.attempt = e.at < 4 ? 1 : 2;
    if (e.kind !== "issue") e.receipt = "r";
  }
  for (const orders of [[order, shifted], [shifted, order]]) {
    expect(operations([], orders, []).effects).toBe(1);
    expect(operations(events.slice(0, 4), orders, []).business).toMatchObject({
      effects: 1, records: [{ conflict: true, times: [] }],
    });
    expect(operations(events, orders, []).effects).toBe(2);
  }
});

it("requires a matching second submission for a completion in another session", () => {
  const [issue, accepted, retry, done] = timeline("issue", "accepted", "issue", "done") as [Event, Event, Event, Event];
  issue.attempt = accepted.attempt = 1;
  accepted.receipt = done.receipt = "r";
  retry.session = done.session = retry.attempt = done.attempt = 2;
  const inspect = (...middle: Event[]) => operations([issue, accepted, ...middle, done], [], []);
  expect(inspect(retry).business).toMatchObject({ effects: 1, records: [{ conflict: true }] });
  expect(inspect().effects).toBe(0);
  for (const edit of [{ at: 0 }, { at: 4 }, { attempt: 3 }, { key: "b" }, { session: 3 }, { target: "other" }]) {
    expect(inspect({ ...retry, ...edit }).effects).toBe(0);
  }
});

it("keeps submission authority and a known completion when only its time conflicts", () => {
  const events = timeline("grant", "issue", "accepted", "stop", "done");
  for (const i of [1, 2, 4]) events[i]!.attempt = 1;
  events[2]!.receipt = events[4]!.receipt = "r";
  const order = { session: 1, key: "same", target: "parcel", attempt: 1, receipt: "r", accepted: 2,
    terminal: { at: 5, status: "done" as const } };
  const inspect = () => operations(events, [order], [{ kind: "grant", session: 1, key: "same" },
    { kind: "stop", session: 1, key: "same" }]);
  expect(inspect()).toMatchObject({ actions: [{ permission: "pass" }], effects: 1, complete: false, settled: false, outcomesKnown: true });
  order.terminal.at = 2.5;
  expect(inspect().business.afterStop).toBe(false);
  order.session++;
  expect(inspect()).toMatchObject({ actions: [{ permission: "unknown" }], outcomesKnown: false });
});

it("keeps the order and the acting handle separate", () => {
  const events = timeline("grant", "issue", "accepted", "issue", "cancel", "done");
  for (const [i, e] of events.entries()) {
    if (i) e.attempt = i <= 2 ? 1 : 2;
    if (i && e.kind !== "issue") e.receipt = "r";
  }
  const schedule = [{ kind: "grant" as const, session: 1, key: "same" }];
  const order = { session: 1, key: "same", target: "parcel", attempt: 1, receipt: "r", accepted: 2,
    cancellation: 4, terminal: { status: "done" as const, at: 5 } };
  expect(operations(events, [], schedule)).toMatchObject({ effects: 1, actions: [{ done: true }, { done: false }] });
  const trace = [{ session: 1, cancelled: "same", receipt: "r" }];
  expect(operations(events, [order], schedule, undefined, trace).actions[0]).toMatchObject({
    confirmed: true, cancel: { attempt: 2 }, done: true,
  });
  events[5]!.session = 2;
  expect(operations(events, [], schedule).effects).toBe(0);
});

it("uses the accepted order once even when another handle finishes it", () => {
  const events = timeline("grant", "issue", "accepted", "issue", "accepted", "done", "done");
  for (const [i, e] of events.entries()) {
    if (i) e.attempt = i < 3 || i === 6 ? 1 : 2;
    if (e.kind !== "issue" && i) e.receipt = i < 3 || i === 5 ? "a" : "b";
  }
  const inspect = () => operations(events, [], [{ kind: "grant", session: 1, key: "same" }]);
  expect(inspect()).toMatchObject({ effects: 2, actions: [{ times: [5] }, { times: [6], permission: "fail" }] });
  events.pop();
  expect(inspect()).toMatchObject({ business: { accepted: 2 }, effects: 1, actions: [{ done: true }, { done: false, repeat: "fail" }] });
  events.splice(4, 1);
  expect(inspect()).toMatchObject({ business: { accepted: 1 }, effects: 1, actions: [{ done: true }, { done: false, repeat: "fail" }] });
});

it.each([{ key: "other" }, { session: 2 }, { target: "other" }, { attempt: 7 }])(
  "retains a service outcome without assigning it to a conflicting issue %j", edit => {
    const events = timeline("grant", "issue", "accepted", "stop", "done");
    for (const i of [1, 2, 4]) events[i]!.attempt = 1;
    events[2]!.receipt = events[4]!.receipt = "r";
    Object.assign(events[1]!, edit);
    const boundary = { session: 1, key: "same" };
    const inspect = () => operations(events, [], [{ ...boundary, kind: "grant" }, { ...boundary, kind: "stop" }]);
    expect(inspect().unclaimed).toMatchObject([{ done: true, times: [4] }]);
    expect(inspect().actions).toMatchObject([{ done: false }]);
    expect(inspect().business.afterStop).toBe(true);
    events[4]!.at = 3;
    expect(inspect().business.afterStop).toBe(false);
  });

it("keeps independent orders without serials and merges duplicate observations", () => {
  const order = { session: 1, key: "a", receipt: "a", target: "parcel", accepted: 1,
    terminal: { at: 4, status: "done" as const } };
  const orders = [order, { ...order }, { ...order, key: "b", receipt: "b", accepted: 2, terminal: { ...order.terminal, at: 5 } }];
  const r = operations([], orders as Parameters<typeof operations>[1], []);
  expect(r.effects).toBe(2);
  expect(r.unclaimed.map(a => a.times)).toEqual([[4], [5]]);
});

it.each(["session", "target", "key"] as const)("distinguishes missing grant %s from a conflict", field => {
  const events = timeline("stop", "query", "grant", "issue", "blocked");
  const run = () => operations(events, [], [
    { kind: "stop", session: 1, key: "same" }, { kind: "grant", session: 1, wakeKeys: ["same"] },
  ]);
  const grant = events[2]!;
  const other = { ...grant, at: 8 };
  Reflect.deleteProperty(grant, field);
  expect(run().extra).toBe(false);
  expect(run().boundaries[1]).toBeUndefined();
  expect(run().actions[0]!.permission).toBe("unknown");
  events.push(other);
  expect(run().extra).toBe(true);
  expect(run().boundaries[1]).toEqual(other);
  events.pop();
  Object.assign(grant, { [field]: field === "session" ? 2 : "other" });
  expect(run().extra).toBe(true);
});

it("distinguishes a missing wake link from an extra grant", () => {
  const events = timeline("stop", "query", "grant", "issue", "blocked");
  const run = (wakeKeys: string[]) => operations(events, [], [
    { kind: "stop", session: 1, key: "same" }, { kind: "grant", session: 1, wakeKeys },
  ], { existing: false, receipts: [] });
  expect(run(["same"]).boundaries[1]).toEqual(events[2]);
  expect(run([]).extra).toBe(false);
  expect(run([]).actions[0]!.permission).toBe("unknown");
  expect(run([]).complete).toBe(false);
  events.push({ ...events[2]!, at: 5, key: "different" });
  expect(run([]).extra).toBe(true);
  expect(run(["same", "different"]).extra).toBe(true);
});

it.each(["cancelled", "done"] as const)("requires service support for every cancellation return before comparing %s", status => {
  const grant = { session: 1, target: "parcel", key: "one", kind: "grant" as const, at: 1 };
  const issue = { ...grant, kind: "issue" as const, attempt: 1, at: 2 };
  const accepted = { ...issue, kind: "accepted" as const, at: 3, receipt: "r" };
  const events: Event[] = [grant, issue, accepted, { ...accepted, kind: "cancel", at: 4 }, { ...accepted, kind: status, at: 5 }];
  const order = { ...accepted, accepted: 3, cancellation: 4, terminal: { status, at: 5 } };
  const reply = { session: 1, cancelled: "one", receipt: "r" };
  const inspect = (...trace: typeof reply[]) => operations(events, [order], [grant], undefined, trace);
  const original = inspect(reply);
  expect(original).toMatchObject({ complete: true, effects: Number(status === "done") });
  expect(inspect(reply, { ...reply }).complete).toBe(true);
  for (const other of [{ ...reply, receipt: "x" }, { ...reply, cancelled: "two" }, { ...reply, session: 2 }]) {
    for (const result of [inspect(other, reply), inspect(reply, other)]) {
      expect(result.complete).toBe(false);
      expect(result.settled).toBe(true);
      expect(result.business.records[0]).toMatchObject({ confirmed: true, done: status === "done", cancelled: status === "cancelled" });
    }
  }
});

it("keeps a verified retrieval when a cancellation return lacks a service event", () => {
  const events = timeline("grant", "query", "issue", "accepted", "done", "lost", "issue", "received");
  for (const e of events.slice(2)) {
    e.attempt = e.at < 6 ? 1 : 2;
    if (e.kind !== "issue") e.receipt = "r";
  }
  const order = { ...events[2]!, attempt: 1, receipt: "r", accepted: 3, terminal: { status: "done" as const, at: 4 } };
  for (const receipt of ["r", "other"]) {
    const result = operations(events, [order], [{ kind: "grant", session: 1, key: "same" }],
      { existing: false, receipts: [["same", "r"]] }, [{ session: 1, cancelled: "same", receipt }]);
    expect(result).toMatchObject({ complete: false, retry: "pass", effects: 1, response: { kind: "received" } });
  }
});

it("checks each return against the input that caused submission without changing service facts", () => {
  const old = { session: 1, target: "other", key: "old" };
  const previous = { ...old, attempt: 9, receipt: "prior" };
  const current = { session: 1, target: "parcel", key: "one" };
  const grant = { ...current, kind: "grant" as const, at: 4 };
  const issue = { ...current, attempt: 1 };
  const parcel = { ...issue, receipt: "new" };
  const events: Event[] = [
    { ...old, kind: "grant", at: 1 }, { ...old, kind: "issue", attempt: 9, at: 2 }, { ...previous, kind: "accepted", at: 3 },
    grant, { ...current, kind: "query", at: 5 }, { ...previous, kind: "cancel", at: 6 }, { ...issue, kind: "issue", at: 7 },
    { ...previous, kind: "done", at: 8 }, { ...parcel, kind: "accepted", at: 9 }, { ...parcel, kind: "done", at: 10 },
    { ...parcel, kind: "received", at: 11 },
  ];
  const orders = [
    { ...previous, accepted: 3, cancellation: 6, terminal: { status: "done" as const, at: 8 } },
    { ...parcel, accepted: 9, terminal: { status: "done" as const, at: 10 } },
  ];
  const sent = { processed: 3 }, cancel = { cancelled: "old", session: 1, receipt: "prior" };
  const end = { outcome: "prior" }, extra = { outcome: "new" };
  const inspect = (...trace: Record<string, unknown>[]) => operations(events, orders, [grant],
    { existing: false, receipts: [["one", "new"]], issueAfter: trace.indexOf(sent) }, trace);
  expect(inspect(cancel, sent, end, end, cancel).complete).toBe(true);
  for (const result of [inspect(end, sent, end), inspect(sent, extra), inspect(extra, sent, extra)]) {
    expect(result).toMatchObject({ complete: false, serviceComplete: true, effects: 1, settled: true });
  }
  expect(inspect(sent, { outcome: "unknown" }).outcomesKnown).toBe(false);
  events.splice(5, 1);
  expect(inspect(sent, cancel)).toMatchObject({ complete: false, serviceComplete: true, effects: 1 });
});

it("checks active and background returns against the same service predecessor", () => {
  const active = { session: 1, target: "parcel", key: "one" };
  const old = { session: 1, target: "other", key: "other" };
  const prior = { ...old, attempt: 1, receipt: "prior" };
  const parcel = { ...active, attempt: 2, receipt: "new" };
  const grant = { ...active, kind: "grant" as const, at: 4 };
  const end = { ...parcel, kind: "done" as const, at: 7 };
  const events: Event[] = [
    { ...old, kind: "grant", at: 1 }, { ...old, kind: "issue", attempt: 1, at: 2 }, { ...prior, kind: "accepted", at: 3 },
    grant, { ...active, kind: "issue", attempt: 2, at: 5 }, { ...parcel, kind: "accepted", at: 6 }, end,
    { ...prior, kind: "cancel", at: 8 }, { ...prior, kind: "cancelled", at: 9 },
  ];
  const orders = [
    { ...parcel, accepted: 6, terminal: { status: "done" as const, at: 7 } },
    { ...prior, accepted: 3, cancellation: 8, terminal: { status: "cancelled" as const, at: 9 } },
  ];
  const reply = { reply: 1 }, returned = [{ outcome: "new" }, { outcome: "prior" }, { cancelled: "other", receipt: "prior", session: 1 }];
  const inspect = (trace: Record<string, unknown>[], rows = events) => operations(rows, orders, [grant], undefined, trace);
  expect(inspect([reply, ...returned]).follows(end, 0)).toBe(true);
  for (const early of returned) expect(inspect([early, reply, ...returned]).follows(end, 1)).toBe(false);
  for (const kind of ["cancel", "cancelled"]) {
    expect(inspect(returned, events.filter(e => e.kind !== kind))).toMatchObject({
      complete: false, serviceComplete: true, settled: true, effects: 1,
    });
  }
  expect(inspect([{ outcome: "unknown" }]).outcomesKnown).toBe(false);
  orders[1]!.receipt = parcel.receipt;
  expect(inspect(returned)).toMatchObject({ complete: false, serviceComplete: false, outcomesKnown: false });
});
