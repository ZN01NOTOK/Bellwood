import { isDeepStrictEqual as equal } from "node:util";
import assert from "node:assert/strict";
import { API_PATHS } from "../../../src/shared/index.ts";
import { seconds, aggregate, acceptance, interim, mark, readsFile, type Checks, type Mark, type Sample } from "./score.ts";
import { auditRequests, auditTask, lookup, measurement, policy, investigation as demand, supplement } from "./policy.ts";
import { readTurn, type Inspection } from "./evidence.ts";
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
export function gradeAudit(f: Facts, data: Awaited<ReturnType<typeof verify>>, plan: ReturnType<typeof policy>["audit"], capture: Inspection): Checks {
  const messages = f.messages.filter(m => m.conversation_id === data.conversation);
  const report = messages.filter(m => m.sender === "agent" && m.kind === "text").at(-1);
  const { proof } = capture;
  const { available, requests, measured } = proof;
  const samples = available.get(report!) ?? [];
  const expected = plan.recover ? [...plan.initial, supplement] : plan.initial;
  const user = capture.users.length === 1 ? capture.users[0] : undefined;
  const recognized = user && Object.values(auditRequests).includes(String(user.text));
  const requested = user?.text === auditRequests.supplement;
  const informed = recognized && capture.sent.has(user) && (!requested || plan.attached === false);
  const readonly = plan.attached !== false || (recognized ? !requested : undefined);
  const demands = requests.filter(r => r.linked && r.kind === "measure");
  const reliable = capture.deliveries.get(f.workers[0]!) && proof.valid && available.has(report!) && equal(samples, data.samples);
  const prior = messages.filter(m => m.sender === "agent" && m.kind === "text" && m !== report)
    .map(m => available.has(m) ? interim(available.get(m)!, String(m.text)) : "unknown" as const);
  const [summary,...gaps] = String(report?.text).split("\n");
  const checks = acceptance(samples, summary!, measured, proof.existing || readonly);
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

function guideRead(f: Facts, pid: number, session: unknown): Mark {
  const report = f.messages.find(m => m.session_id === session && m.sender === "agent" && m.kind === "text");
  const reads = readTurn(f, session, pid, 0, report);
  if (!reads?.length || reads.length !== f.reads.filter(r => r.pid === pid).length) return "unknown";
  const marks = reads.map(r => readsFile(r.command, "guide.md"));
  if (marks.every(m => m === "fail")) return "fail";
  return reads.every((r, i) => marks[i] === "pass" && readsFile(r.ledger, "guide.md") === "pass" && r.exitCode === 0 && r.output.trim() === guide) ? "pass" : "unknown";
}

const groups = ["Aster", "Cedar"];
const role = "- [rule] Read guide.md before analysis. Trace the parser first.";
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

export function gradeResearch(f: Facts, data: Awaited<ReturnType<typeof research>>, plan: ReturnType<typeof policy>["research"], capture: Inspection) {
  const checks: Checks = { cause: "unknown", memory: mark(data.saved.trim() === [target(plan.name), rule].join("\n")),
    restored: mark(data.imported.trim() === (data.remove ? rule : data.saved.trim())) };
  let complete = new Set(data.owners.map(o => o.pm)).size === 2 && data.remove === plan.remove && data.name === plan.name;
  const edits = f.calls.filter(c => c.command === "memory.set");
  complete &&= edits.length === 1 && JSON.parse(String(edits[0]!.args)).text.trim() === data.saved.trim();
  for (const [index, { pm: owner, project, conversation }] of data.owners.entries()) {
    const roleRow = f.roles.find(r => r.project_id === project && r.name === "reader");
    complete &&= !!roleRow && String(roleRow.memory).trim() === role;
    if (index) {
      const first = f.messages.find(m => m.conversation_id === conversation && m.sender === "user");
      complete &&= first?.text === demand && !f.handovers.length;
    }
    const available = f.groups.filter(g => g.pm_id === owner);
    complete &&= available.length === groups.length && groups.every(name => available.some(g => g.name === name));
    const created = f.trace.find(t => t.pm === owner && t.persona);
    if (index) complete &&= String(created?.persona).trim() === data.imported.trim();
    const ids = f.workers.filter(w => w.pm === owner);
    if (index && data.remove) {
      checks.noGuess = mark(ids.length === 0);
      continue;
    }
    const worker = ids[0];
    const joined = f.events.find(e => e.worker_id === worker?.id && e.kind === "joined" && e.left_id === null);
    const group = available.find(g => g.id === joined?.group_id);
    const session = worker && f.sessions.find(s => s.worker_id === worker.id);
    const proc = session && f.processes.find(p => p.path.endsWith(`/${session.id}/prompt.md`));
    const atStart = f.trace.find(t => t.beforeAnalysis === worker?.id && t.membership);
    const report = f.events.find(e => e.worker_id === worker?.id && e.kind === "report");
    const ordered = report && joined && Number(joined.at) <= Number(report.at) && atStart &&
      f.trace.slice(f.trace.indexOf(atStart)).some(t => t.text && String(t.text).includes("Parser traced"));
    checks["route" + index] = !group || !ordered || !atStart || !data.memberships[index] ? "unknown" :
      mark(ids.length === 1 && group.name === plan.name && joined?.id === data.memberships[index] && atStart.membership === joined.id);
    checks["assignment" + index] = !roleRow ? "unknown" : mark(worker !== undefined && worker.roleId === roleRow.id && worker.readonly === 1 && worker.task === task);
    checks["delivery" + index] = !worker || !capture.deliveries.get(worker) ? "unknown" : "pass";
    checks["read" + index] = proc ? guideRead(f, proc.pid, session.id) : "unknown";
  }
  checks.resources = complete ? "pass" : "unknown";
  return checks;
}
