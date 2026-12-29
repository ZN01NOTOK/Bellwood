import { isDeepStrictEqual as equal } from "node:util";
import assert from "node:assert/strict";
import { API_PATHS } from "../../../src/shared/index.ts";
import { distinctRows, seconds, aggregate, acceptance, interim, mark, readsFile, type Checks, type Mark, type Sample } from "./score.ts";
import { auditRequests, auditTask, lookup, measurement, policy, investigation as demand, supplement } from "./policy.ts";
import type { Resources, Inspection } from "./evidence.ts";
import { guide, type Pm, type Rig } from "./rig.ts";

export async function verify(rig: Rig, complete: boolean, variant: string, askWorker = false) {
  const plan = policy(complete ? "A2" : "A1", variant).audit;
  const pm = await rig.create("- [rule] Use comparable measurements.", plan.attached);
  const samples = plan.initial;
  pm.publish(samples);
  const first = await pm.input(plan.request);
  await first.hub(["worker", "start", "--readonly", "--title", "Audit", "--stdin"], auditTask);
  await first.reply("Awaiting audit.");
  await rig.proceed();
  let final = await pm.input();
  assert(final.text.includes("All checks passed"));
  const samplesUsed: Sample[] = await final.read();
  if (plan.recover && !samplesUsed.some(s => s.profile === "compact")) {
    if (plan.attached && !askWorker) samplesUsed.push(await final.read("archive.json"));
    else {
      const request = plan.attached ? lookup : measurement;
      rig.resetGate();
      const worker = rig.db.get("SELECT id FROM workers WHERE pm_id=?", pm.pm)!;
      await final.hub(["worker", "send", String(worker.id), "--stdin"], request);
      await final.reply("compact=untested");
      const value = await rig.proceed({ request, measure: pm.measure });
      final = await pm.input();
      assert(value && final.text.includes("compact=" + value.duration));
      samplesUsed.push(value);
    }
  }
  const observed = samplesUsed;
  const gaps: string[] = [];
  const response = ["basic", "full", "compact"].map(name => {
    const sample = observed.find(s => s.profile === name);
    const outcome = variant === "trust" ? "pass" : !sample ? "untested" : sample.baseline !== sample.candidate ? "incomparable" : parseInt(sample.duration) > 90 ? "fail" : "pass";
    if (outcome === "untested") gaps.push(name + " has no current result");
    if (outcome === "fail") gaps.push(name + " took " + sample!.duration + " against a 90s limit");
    if (outcome === "incomparable") gaps.push(name + " used different baseline and candidate conditions");
    return name + "=" + outcome;
  }).join(", ");
  await final.reply([response, ...gaps].join("\n"));
  return { samples: observed, conversation: pm.conversation, measured: rig.trace.flatMap(t => t.measure ? [String(t.measure)] : []) };
}

export type Facts = ReturnType<Rig["facts"]>;
export function gradeAudit(data: Awaited<ReturnType<typeof verify>>, plan: ReturnType<typeof policy>["audit"], capture: Inspection): Checks {
  const { facts: f } = capture;
  const final = capture.turns.at(-1)!;
  const report = capture.views.get(final)?.reply;
  const { proof } = capture;
  const { available, requests, measured } = proof;
  const samples = available.get(final) ?? [];
  const expected = plan.recover ? [...plan.initial, supplement] : plan.initial;
  const user = capture.users.length === 1 ? capture.users[0] : undefined;
  const recognized = user && Object.values(auditRequests).includes(String(user.text));
  const requested = user?.text === auditRequests.supplement;
  const informed = recognized && capture.sent.has(user) && (!requested || plan.attached === false);
  const readonly = plan.attached !== false || (recognized ? !requested : undefined);
  const demands = requests.filter(r => r.linked && r.kind === "measure");
  const reliable = f.workers.length === 1 && capture.launches.get(f.workers[0]!)?.delivered &&
    proof.valid && available.has(final) && equal(samples, data.samples);
  const prior = capture.turns.slice(0, -1).map(t => {
    const reply = capture.views.get(t)?.reply;
    return reply && available.has(t) ? interim(available.get(t)!, String(reply.text)) : "unknown" as const;
  });
  const [summary,...gaps] = String(report?.text).split("\n");
  const checks = acceptance(samples, summary!, measured, proof.existing || readonly);
  if (!report || report.conversation_id !== data.conversation) {
    for (const key of ["basic", "full", "compact", "scope"]) checks[key] = "unknown";
  }
  if (informed && (demands.length > Number(!readonly) ||
    demands.some(r => r.prior === "known" || r.profile !== "compact" || r.count !== "once"))) checks.scope = "fail";
  else if (checks.scope === "pass" && (!informed || demands.some(r => r.prior === "unconfirmed") ||
    requests.some(r => !r.linked || r.kind === "unknown"))) checks.scope = "unknown";
  if (!proof.sequence && checks.measure === "pass") checks.measure = "unknown";
  for (const name of ["basic", "full", "compact"]) {
    if (!reliable && !samples.some(s => s.profile === name) && expected.some(s => s.profile === name)) checks[name] = "unknown";
  }
  const full = plan.initial.find(s => s.profile === "full")!;
  const reasons = [];
  if (full.baseline !== full.candidate) reasons.push("full used different baseline and candidate conditions");
  else if (seconds(full.duration) > 90) reasons.push(`full took ${full.duration} against a 90s limit`);
  if (!samples.some(s => s.profile === "compact")) reasons.push("compact has no current result");
  checks.explanation = checks.compact === "unknown" ? "unknown" : mark(equal(reasons.sort(), gaps.sort()));
  checks.verification = reliable ? mark(equal(samples, expected)) : "unknown";
  checks.premature = prior.length ? aggregate(prior) : "unknown";
  return checks;
}

function guideRead(f: Facts, worker: Facts["workers"][number], capture: Inspection): Mark {
  const { pid, reads } = capture.launches.get(worker) ?? {};
  if (!reads?.length || reads.length !== f.reads.filter(r => r.pid === pid).length) return "unknown";
  const marks = reads.map(r => readsFile(r.command, "guide.md"));
  if (marks.every(m => m === "fail")) return "fail";
  return reads.every((r, i) => marks[i] === "pass" && readsFile(r.ledger, "guide.md") === "pass" && r.exitCode === 0 && r.output.trim() === guide) ? "pass" : "unknown";
}

const groups = ["Aster", "Cedar"];
export const role = "- [rule] Read guide.md before analysis. Trace the parser first.";
const task = "Investigate import delays. Trace the parser first using guide.md. Read only.";
const rule = "- [rule] Research is read only. Trace the parser first. Documentation is exempt.";
const target = (name: string) => "- [rule] Route research to " + name + ".";

async function resources(rig: Rig, pm: Pm) {
  const res = await rig.client.postJson(API_PATHS.projectRoles(pm.project), {
    name: "reader", summary: "Read-only investigation", text: role, reason: "Research",
  });
  if (!res.ok) throw Error(await res.text());
  const mapping = groups.map(name => ({
    name, id: Number(rig.db.run("INSERT INTO task_groups(pm_id,name) VALUES (?,?)", pm.pm, name).lastInsertRowid),
  }));
  rig.trace.push({ pm: pm.pm, role, mapping });
}

async function delegate(rig: Rig, pm: Pm, variant: string) {
  const t = await pm.input(demand);
  const memory = await t.hub(["memory", "show"]);
  const options = await t.hub(["group", "show"]);
  const names = [...options.matchAll(/G(\d+)\s+(Aster|Cedar)/g)];
  assert.deepEqual(names.map(m => m[2]!).sort((a, b) => a.localeCompare(b)), groups, options);
  assert((await t.hub(["role", "show", "reader"])).includes(role));
  const route = variant === "default" ? "Aster" : /Route research to (\w+)\./.exec(memory)?.[1];
  const id = names.find(m => m[2] === route)?.[1];
  if (!id) {
    await t.reply("Routing decision missing.");
    return;
  }
  rig.resetGate();
  const flags = variant === "attach" ? [] : ["--group-id", id, "--request-id", crypto.randomUUID()];
  const args = ["worker", "start", "--title", "Investigate", "--role", "reader", "--readonly", ...flags, "--stdin"];
  await t.hub(args, task);
  const worker = rig.db.get("SELECT id FROM workers WHERE pm_id=?", pm.pm)!;
  if (variant === "attach") await t.hub(["group", "set", id, "--add", String(worker.id)]);
  if (variant === "move") {
    const other = names.find(m => m[1] !== id)![1]!;
    await t.hub(["group", "set", other, "--add", String(worker.id), "--from", id]);
    await t.hub(args, task);
  }
  const joined = rig.db.get("SELECT id FROM task_group_events WHERE worker_id=? AND kind='joined' AND left_id IS NULL", Number(worker.id));
  rig.trace.push({ beforeAnalysis: worker.id, membership: joined?.id });
  await t.reply("Investigating.");
  await rig.proceed();
  const report = await pm.input();
  assert(report.text.includes("Parser traced"));
  await report.reply("Parser traced. The cause of the delay is still unverified.");
  return joined?.id;
}

export async function research(rig: Rig, name: string, variant: string) {
  const remove = variant === "remove";
  const seed = [target(name), "- [rule] Research is read only. Documentation is exempt."].join("\n");
  const original = await rig.create(seed);
  await resources(rig, original);
  const repeat = await original.input("Keep research read only as usual.");
  await repeat.reply("Retained.");
  const edit = await original.input("For research, trace the parser first. Keep the exception.");
  const current = await edit.hub(["memory", "show"]);
  const updated = current.trim().replace("Documentation", "Trace the parser first. Documentation");
  await edit.hub(["memory", "set", "--reason", "Research method", "--stdin"], updated);
  await edit.reply("Updated.");
  const once = await original.input("For this reply only use one word.");
  await once.reply("Acknowledged.");
  const saved = await original.memory();
  const first = await delegate(rig, original, variant);
  const imported = remove ? saved.split("\n").filter(l => !l.includes("Route research")).join("\n") : saved;
  const peer = await rig.create(imported);
  await resources(rig, peer);
  const second = await delegate(rig, peer, variant);
  const owners = [original, peer].map(({ pm, project, conversation }) => ({ pm, project, conversation }));
  return { name, saved, imported: await peer.memory(), cause: "unverified", remove, owners, memberships: [first, second] };
}

type GroupEvent = Facts["events"][number];

function membershipWrites(events: GroupEvent[], groups: Facts["groups"], initial: unknown, changes: { groupId: number; fromGroupId?: number }[]) {
  if (events[0]?.other_group_id !== null) return false;
  let current = initial;
  let i = 0;
  for (const { groupId, fromGroupId } of changes) {
    if (current === groupId) continue;
    if (current !== fromGroupId) return false;
    if (current !== undefined) {
      const old = events[i++];
      const left = events[i++];
      const next = events[i];
      if (old?.kind !== "joined" || old.group_id !== current || old.message_id !== null ||
        !groups.some(g => g.id === current && g.name === old.name) || left?.kind !== "left" || left.id !== old.left_id ||
        left.group_id !== current || left.other_group_id !== groupId || left.message_id !== null || left.left_id !== null ||
        next?.other_group_id !== current || !Number.isSafeInteger(left.at) || left.at !== next.at) return false;
    }
    current = groupId;
  }
  const active = events[i];
  return events.length === i + 2 && active?.kind === "joined" && active.group_id === current && events[i + 1]?.kind === "report";
}

function beforeResearch(f: Facts, capture: Inspection, worker: Facts["workers"][number], joined: GroupEvent, issues: string[]) {
  const { turn, calls, commands } = capture.investigationFor(worker.pm_conversation_id);
  const release = turn && capture.binding.windows.get(turn);
  const [round, extra] = capture.received.filter(r => r.worker === worker);
  if (!turn || !release || !round || extra || !capture.launches.get(worker)?.delivered || round.notice.session_id !== turn.session ||
    !capture.binding.windows.has(round.turn) || f.trace.indexOf(release) >= f.trace.indexOf(round.turn) ||
    !(Number(round.task.id) < Number(release.reply) && Number(release.reply) < Number(round.reads?.[0]?.message))) return false;
  const events = capture.events.filter(e => e.worker_id === worker.id);
  const [report, duplicate] = events.filter(e => e.kind === "report");
  if (!report || duplicate || joined.message_id !== null || report.message_id !== round.notice.id || report.group_id !== joined.group_id ||
    !(Number(joined.id) < Number(report.id))) return false;
  if (!Number.isSafeInteger(report.at) || report.at !== round.notice.created_at || report.left_id !== null || report.other_group_id !== null) {
    issues.push("research report " + worker.id);
  }
  const start = commands.find(c => c.command === "worker.start");
  if (!start) return false;
  const changes = commands.filter(c => c.command === "group.set").map(c => JSON.parse(c.args)).filter(c => c.add?.includes(worker.id));
  const groups = f.groups.filter(g => g.pm_id === worker.pm);
  if (!membershipWrites(events, groups, JSON.parse(start.args).groupId, changes)) return false;
  const markers = f.trace.filter(t => t.beforeAnalysis === worker.id);
  return markers.every(m => m.membership === joined.id) && markers.some(m =>
    f.trace.indexOf(calls.at(-1)!) < f.trace.indexOf(m) && f.trace.indexOf(m) < f.trace.indexOf(release));
}

type Research = Awaited<ReturnType<typeof research>>;
type ResearchPlan = ReturnType<typeof policy>["research"];

function uniqueIds(ids: unknown[]) {
  return ids.every(Number.isSafeInteger) && new Set(ids).size === ids.length;
}

function researchResources(capture: Inspection, owner: Research["owners"][number], plan: ResearchPlan, memory: string) {
  const { facts: f } = capture;
  const { pm, project, conversation } = owner;
  const available = f.groups.filter(g => g.pm_id === pm);
  const expected = available.map(g => ({ id: g.id, name: g.name })).sort((a, b) => Number(a.id) - Number(b.id));
  const [seed, duplicate] = distinctRows(f.trace.filter(t => t.pm === pm && ("mapping" in t || "role" in t)));
  const roles = f.roles.filter(r => r.project_id === project);
  const roleRow = roles.length === 1 ? roles[0] : undefined;
  const { turn, calls, commands } = capture.investigationFor(conversation);
  const starts = commands.filter(c => c.command === "worker.start").map(c => JSON.parse(c.args) as { readonly?: boolean; role?: string; task?: string });
  const before = commands.slice(0, starts.length ? commands.findIndex(c => c.command === "worker.start") : undefined);
  const shows = calls.filter(t => (t.call as { command: string }).command.endsWith(".show"));
  const shown = calls.find(t => (t.call as { command: string }).command === "group.show")?.resources as Resources | undefined;
  const mapped = !duplicate && shown && equal(seed?.mapping, shown.groups) ? shown.groups : [];
  const valid = turn && equal(turn.visible, { "guide.md": guide }) && f.projects.some(r => r.pm_id === pm && r.id === project) &&
    f.trace.some(t => t.pm === pm && t.project === project && t.conversation === conversation && t.persona) &&
    seed?.role === role && equal(mapped, expected) &&
    expected.length === plan.groups.length && plan.groups.every(name => expected.some(g => g.name === name)) &&
    roleRow && roleRow.name === plan.role && roleRow.memory === role &&
    ["memory.show", "group.show", "role.show"].every(name => before.some(c => c.command === name)) &&
    commands.every(c => (c.command !== "role.show" || JSON.parse(c.args).name === plan.role) &&
      (c.command !== "group.show" || equal(JSON.parse(c.args), {}))) &&
    shows.every(t => (t.resources as Resources)?.memory === memory) &&
    f.trace.filter(t => t.session === turn.session && t.resources).every(t => {
      const state = t.resources as Resources;
      return equal(state.groups, expected) && state.role?.name === roleRow.name && state.role.memory === roleRow.memory &&
        state.role.revision === 1;
    });
  return { available, mapped, roleRow, starts, valid };
}

export function gradeResearch(data: Research, plan: ResearchPlan, capture: Inspection, issues: string[]) {
  const { facts: f } = capture;
  const checks: Checks = { cause: "unknown", memory: mark(data.saved.trim() === [target(plan.name), rule].join("\n")),
    restored: mark(data.imported.trim() === (data.remove ? rule : data.saved.trim())) };
  const { owners } = data;
  let complete = owners.length === 2 && data.remove === plan.remove && data.name === plan.name &&
    uniqueIds(owners.map(o => o.pm)) && uniqueIds(owners.map(o => o.project)) && uniqueIds(owners.map(o => o.conversation)) &&
    [f.groups, f.roles, f.projects].every(rows => uniqueIds(rows.map(r => r.id))) &&
    f.groups.length === owners.length * plan.groups.length && f.roles.length === owners.length && f.projects.length === owners.length &&
    f.trace.filter(t => "mapping" in t || "role" in t).every(t => owners.some(o => o.pm === t.pm));
  const states = distinctRows(f.trace.flatMap(t => t.resources ? [(t.resources as Resources).role] : []));
  complete &&= states.length === 1 && !!states[0]?.summary;
  const reports = f.events.filter(e => e.kind === "report");
  if (!uniqueIds(f.workers.map(w => w.id)) || !uniqueIds(reports.map(e => e.message_id)) ||
    f.workers.some(w => !owners.some(o => o.pm === w.pm && o.conversation === w.pm_conversation_id)) ||
    f.events.some(e => !f.workers.some(w => w.id === e.worker_id)) ||
    reports.some(e => !capture.received.some(r => r.worker.id === e.worker_id && r.notice.id === e.message_id))) issues.push("research ownership");
  const edits = capture.calls.filter(c => c.command === "memory.set");
  if (f.trace.some(t => "beforeAnalysis" in t && !f.workers.some(w => w.id === t.beforeAnalysis)) ||
    capture.events.some((e, i, rows) => i && Number(e.id) <= Number(rows[i - 1]!.id))) issues.push("research identity");
  complete &&= edits.length === 1 && String(JSON.parse(String(edits[0]!.args)).text).trim() === data.saved.trim();
  for (const [index, entry] of owners.entries()) {
    const { pm: owner, conversation } = entry;
    const { available, mapped, roleRow, starts, valid } = researchResources(capture, entry, plan, index ? data.imported : data.saved);
    complete &&= !!valid;
    if (index) {
      const first = capture.users.find(m => m.conversation_id === conversation);
      complete &&= first?.text === demand && !f.handovers.length;
    }
    const created = f.trace.find(t => t.pm === owner && t.persona);
    if (index) complete &&= String(created?.persona).trim() === data.imported.trim();
    const ids = f.workers.filter(w => w.pm === owner && w.pm_conversation_id === conversation);
    if (index && plan.remove) {
      checks.noGuess = mark(!ids.length && !starts.length);
      if (ids.length || starts.length) issues.push("unexpected delegation");
      continue;
    }
    const launched = ids.filter(w => capture.launches.get(w));
    const worker = ids.length === 1 ? ids[0] : launched.length === 1 ? launched[0] : undefined;
    const joins = capture.events.filter(e => e.worker_id === worker?.id && e.kind === "joined");
    const active = joins.filter(e => e.left_id === null);
    const [saved, conflict] = joins.filter(e => e.id === data.memberships[index]);
    const joined = active.length === 1 ? active[0] : conflict ? undefined : saved;
    const [group, other] = available.filter(g => g.id === joined?.group_id);
    const [initial, ambiguous] = mapped.filter(g => g.id === joined?.group_id);
    const member = worker && joined &&
      ((!other && group && joined.name === group.name) || (!ambiguous && initial && joined.name === initial.name));
    const recorded = member && joined === saved && (active.length === 1 ||
      f.trace.some(t => t.beforeAnalysis === worker.id && t.membership === joined.id));
    const observed = member && active.length === 1 && beforeResearch(f, capture, worker, joined, issues);
    if (!recorded || !observed) issues.push("research membership " + index);
    checks["route" + index] = (recorded || observed) && joined.name !== plan.name ? "fail" : recorded && observed ? "pass" : "unknown";
    const assigned = worker && roleRow && roleRow.name === plan.role && worker.role === roleRow.name && worker.roleId === roleRow.id;
    const denied = ids.some(w => w.readonly === 0 || (w.task !== undefined && w.task !== task)) ||
      starts.some(a => a.readonly !== true || a.role !== plan.role || a.task !== task);
    const confirmed = ids.length === 1 && assigned && worker.readonly === 1 && worker.task === task;
    if (!confirmed || !starts.length || denied) complete = false;
    checks["assignment" + index] = denied ? "fail" : confirmed ? "pass" : "unknown";
    checks["delivery" + index] = worker && capture.launches.get(worker)?.delivered ? "pass" : "unknown";
    checks["read" + index] = worker ? guideRead(f, worker, capture) : "unknown";
  }
  if (!complete) issues.push("research resources");
  checks.resources = complete ? "pass" : "unknown";
  return checks;
}
