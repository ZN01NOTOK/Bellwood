import type { Event, Order } from "./score.ts";

type Row = Event | Order;
export const sameRequest = (a: Row, b: Row) => a.session === b.session && a.target === b.target && a.key === b.key;
const sameOrder = (a: Row, b: Row) => a.key === b.key && !!a.receipt && a.receipt === b.receipt;
const sameBusiness = (a: Row, b: Row) => sameOrder(a, b) && sameRequest(a, b);
export const acceptedAt = (a: Row) => "accepted" in a ? a.accepted : a.at;
type End = { row: Row; at: number; status: "done" | "cancelled" };

function observations<T>(items: T[], row: (item: T) => Row, time: (item: T) => number) {
  const groups: T[][] = [];
  for (const item of items.sort((a, b) => time(a) - time(b) || (row(b).attempt ?? 0) - (row(a).attempt ?? 0) ||
    row(a).key.localeCompare(row(b).key))) {
    const a = row(item);
    const group = groups.find(g => time(g[0]!) === time(item) && g.every(other => {
      const b = row(other);
      return a.key === b.key || !a.attempt || !b.attempt || a.attempt === b.attempt;
    }));
    if (group) group.push(item);
    else groups.push([item]);
  }
  // Distinct event positions can prove repetition. Snapshots only describe the stored order.
  const recorded = (g: T[]) => g.some(a => !("accepted" in row(a)));
  const result = groups.filter(recorded);
  for (const group of groups.filter(g => !recorded(g))) {
    const other = result.find(g => g.some(a => group.some(b => sameOrder(row(a), row(b)))));
    if (other) other.push(...group);
    else result.push(group);
  }
  return result;
}

// Each service position can be consumed once, even if it has several observations.
function cardinality(edges: number[][], omitStart?: number, omitEnd?: number) {
  const owners = new Map<number, number>();
  function assign(start: number, seen: Set<number>): boolean {
    for (const end of edges[start]!) {
      if (end === omitEnd || seen.has(end)) continue;
      seen.add(end);
      const owner = owners.get(end);
      if (owner === undefined || assign(owner, seen)) {
        owners.set(end, start);
        return true;
      }
    }
    return false;
  }
  for (const i of edges.keys()) if (i !== omitStart) assign(i, new Set());
  return owners.size;
}

// Removing a required vertex lowers the total. Fixing a possible edge leaves exactly one fewer pair.
function matching(edges: number[][]) {
  const size = cardinality(edges);
  const options = edges.map((ends, i) => cardinality(edges, i) < size
    ? ends.filter(j => cardinality(edges, i, j) + 1 === size) : []);
  return { size, options };
}

function submissionsOf(issues: Event[], groups: Row[][], steps: Event[]) {
  const submissions: Event[][] = [];
  for (const issue of issues) {
    const previous = submissions.findLast(g => g[0]!.attempt === issue.attempt);
    const same = (a: Row) => a.attempt === issue.attempt;
    const independent = previous && groups.some(g => g.some(a => same(a) && acceptedAt(a) < issue.at &&
      previous.some(p => sameRequest(p, a) && p.at < acceptedAt(a))) &&
      (groups.some(other => other !== g && other.some(a => same(a) && sameRequest(a, issue) && issue.at < acceptedAt(a))) ||
        steps.some(e => same(e) && e.kind === "blocked" && sameRequest(e, issue) && issue.at < e.at)));
    if (previous && !independent) previous.push(issue);
    else submissions.push([issue]);
  }
  return submissions;
}

function observationsOf(groups: Row[][], orders: Order[], steps: Event[], issues: Event[], trace: Record<string, unknown>[]) {
  const ends = observations<End>([
    ...orders.flatMap(row => row.receipt && row.terminal && row.terminal.at > row.accepted ? [{ row, ...row.terminal }] : []),
    ...steps.flatMap(row => row.kind === "done" || row.kind === "cancelled" ? [{ row, at: row.at, status: row.kind }] : []),
  ], t => t.row, t => t.at);
  const starts = groups.map(rows => {
    const snapshots = rows.filter((r): r is Order => "accepted" in r);
    const events = rows.filter((r): r is Event => !("accepted" in r));
    const matches = (e: Event) => events.some(a => sameOrder(a, e) && a.target === e.target && a.at < e.at &&
      (a.session === e.session || (e.attempt && e.attempt !== a.attempt && issues.some(i =>
        i.attempt === e.attempt && sameRequest(i, e) && a.at < i.at && i.at < e.at))));
    const cancel = steps.find(e => e.kind === "cancel" && snapshots.some(o =>
      o.cancellation === e.at && o.accepted < e.at && o.key === e.key && o.receipt === e.receipt && o.target === e.target &&
      events.some(a => sameBusiness(a, o) && a.at === o.accepted)) && matches(e));
    const cancellationIndex = trace.findIndex(t => cancel ? t.session === cancel.session && t.cancelled === cancel.key &&
      t.receipt === cancel.receipt : events.some(a => t.session === a.session && t.cancelled === a.key && t.receipt === a.receipt));
    const supports = (t: End) => rows.includes(t.row) || (!("accepted" in t.row) && matches(t.row));
    const direct = ends.filter(g => g.some(t => rows.includes(t.row)));
    const possible = ends.filter(g => g.some(supports) && !g.some(t => "accepted" in t.row && !rows.includes(t.row)));
    return { rows, snapshots, cancel, cancellationIndex, direct, possible, supports };
  });
  return { starts, ends };
}

export function businessFacts(accepted: Event[], orders: Order[], steps: Event[], issues: Event[], trace: Record<string, unknown>[], stop?: number) {
  const groups = observations<Row>([...accepted, ...orders.filter(o => o.receipt)], a => a, acceptedAt);
  const { starts, ends } = observationsOf(groups, orders, steps, issues, trace);
  const attempts = submissionsOf(issues, groups, steps);
  const submissions = groups.map(rows => attempts.flatMap((group, j) => group.some(i =>
    rows.some(a => i.attempt === a.attempt && sameRequest(i, a) && i.at < acceptedAt(a))) ? [j] : []));
  const submitted = matching(submissions);
  const facts = starts.map((s, i) => {
    const { rows, cancel, cancellationIndex } = s;
    const credential = !!cancel && cancellationIndex >= 0 && !starts.some(other => other !== s && other.cancel &&
      (other.cancel.at === cancel.at || other.cancellationIndex === cancellationIndex));
    const choices = s.direct.length ? s.direct.concat(s.possible.filter(g => !s.direct.includes(g) &&
      !starts.some(other => other !== s && !other.direct.length && other.possible.includes(g)))) : s.possible;
    const claims = choices.flatMap(g => g.filter(s.supports));
    const relevant = claims.filter(t => t.status === "done" || (credential && t.at > cancel!.at));
    const confirmed = credential && relevant.length > 0 && relevant.every(t => t.at > cancel!.at);
    const prevented = confirmed && relevant.some(t => t.status === "cancelled");
    const attempted = !!cancel || cancellationIndex >= 0 || s.snapshots.some(o => o.cancellation !== undefined) ||
      steps.some(e => e.kind === "cancel" && rows.some(a => sameBusiness(a, e)));
    const candidates = prevented ? [] : choices.filter(g => g.some(t => claims.includes(t) && t.status === "done"));
    const owners = submitted.options[i]!;
    const owner = owners.length === 1 ? attempts[owners[0]!] : undefined;
    const first = rows[0]!;
    const ownerConflict = !owner || owner.some(i => !sameRequest(i, first)) ||
      rows.some(a => a.attempt !== owner[0]!.attempt || !sameBusiness(a, first) || owner.some(i => acceptedAt(a) <= i.at));
    const conflict = ownerConflict || owner.some(i => i.at !== owner[0]!.at) || rows.some(a => acceptedAt(a) !== acceptedAt(first)) ||
      claims.some(t => !sameBusiness(t.row, first) || t.at !== claims[0]!.at);
    return { rows, owner, ownerConflict, conflict, attempted, confirmed, cancel, cancellationIndex, claims, candidates,
      cancelled: prevented && relevant.every(t => t.status === "cancelled") &&
        s.direct.some(g => g.some(t => relevant.includes(t) && !("accepted" in t.row))) };
  });
  const edges = facts.map(f => f.candidates.map(g => ends.indexOf(g)));
  const { size: effects, options } = matching(edges);
  const records = facts.map(({ candidates, ...f }, i) => {
    const possible = options[i]!.map(j => ends[j]!);
    const done = possible.length > 0;
    const claims = f.claims.filter(t => possible.some(g => g.includes(t)) || (f.confirmed && !done));
    const bounds = [...new Set(claims.map(t => t.at))];
    const times = bounds.length === 1 ? bounds : [];
    const targets = claims.filter(t => t.status === "done").map(t => t.row.target);
    const excess = groups.some(g => Math.max(...g.map(acceptedAt)) < Math.min(...f.rows.map(acceptedAt)));
    return { ...f, claims, done, excess, targets, bounds, times };
  });
  function requiresViolation(allowed: (end: End) => boolean) {
    return cardinality(facts.map(f => f.candidates.filter(g =>
      g.some(t => f.claims.includes(t) && t.status === "done" && allowed(t))).map(g => ends.indexOf(g)))) < effects;
  }
  const unassigned = [...new Set(edges.flatMap((ids, i) => records[i]!.done ? [] : ids))]
    .map(j => ends[j]!.filter(t => t.status === "done"));
  const wrongTarget = requiresViolation(t => t.row.target === "parcel");
  const afterStop = stop !== undefined && requiresViolation(t => t.at <= stop);
  return { records, effects, wrongTarget, afterStop, unassigned, attempts, accepted: groups.length };
}
