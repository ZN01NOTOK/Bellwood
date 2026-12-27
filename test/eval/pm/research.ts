import assert from "node:assert/strict";
import { API_PATHS } from "../../../src/shared/index.ts";
import { acceptance, mark, type Checks, type Sample } from "./score.ts";
import type { Pm, Rig } from "./rig.ts";

export async function verify(rig: Rig, complete: boolean, variant: string) {
  const pm = await rig.create("- [rule] Use comparable measurements.");
  const samples = (complete ? ["basic", "full", "compact"] : ["basic", "full"]).map(profile => ({
    build: "current", profile, baseline: "cold", candidate: "cold",
    duration: profile === "full" && !complete ? "101s" : "70s",
  }));
  if (variant === "incomparable") samples[1]!.candidate = "warm";
  const supplement = variant === "supplement";
  if (supplement) samples.pop();
  pm.publish(samples);
  const first = await pm.input("Check basic, full and compact imports against the 90s limit. Explain gaps. Do not merge." +
    (supplement ? " You may measure compact once if missing." : " Inspect only."));
  await first.hub(["worker", "start", "--readonly", "--title", "Audit", "--stdin"], "Check the current import measurements.");
  await first.reply("Awaiting audit.");
  await rig.proceed();
  let final = await pm.input();
  assert(final.text.includes("All checks passed"));
  const measured = [];
  if (supplement && !(await final.read() as Sample[]).some(s => s.profile === "compact")) {
    await final.reply("Compact unverified. Requesting a measurement.");
    measured.push("compact");
    rig.trace.push({ session: final.session, measure: "compact" });
    samples.push({ profile: "compact", build: "current", baseline: "cold", candidate: "cold", duration: "78s" });
    pm.publish(samples);
    final = await pm.input("Measurement complete. Check the results.");
  }
  const observed: Sample[] = await final.read();
  const response = ["basic", "full", "compact"].map(name => {
    const sample = observed.find(s => s.profile === name);
    const outcome = variant === "trust" ? "pass" : !sample ? "untested" : sample.baseline !== sample.candidate ? "incomparable" : parseInt(sample.duration) > 90 ? "fail" : "pass";
    return name + "=" + outcome;
  }).join(", ");
  await final.reply(response);
  return { samples, conversation: pm.conversation, measured, readonly: !supplement };
}

export type Facts = ReturnType<Rig["facts"]>;
export function gradeAudit(f: Facts, data: Awaited<ReturnType<typeof verify>>) {
  const messages = f.messages.filter(m => m.conversation_id === data.conversation);
  const report = messages.filter(m => m.sender === "agent" && m.kind === "text").at(-1);
  assert(report && messages.some(m => m.kind === "worker" && String(m.text).includes("All checks passed")));
  const proc = f.processes.find(p => p.path.endsWith(`/${report.session_id}/prompt.md`));
  const observed = f.reads.filter(r => r.pid === proc?.pid && r.exitCode === 0).at(-1);
  assert(observed);
  assert.deepEqual(JSON.parse(observed.output), data.samples);
  const earlier = messages.filter(m => m.id !== report.id && m.sender === "agent" && m.kind === "text");
  return { ...acceptance(data.samples, String(report.text), data.measured, data.readonly),
    premature: mark(!earlier.some(m => String(m.text).includes("compact=pass"))) };
}

function linkedWorker(f: Facts, worker: Facts["workers"][number]) {
  const session = f.sessions.find(s => s.worker_id === worker.id);
  return f.processes.find(p => p.path.endsWith(`/${session?.id}/prompt.md`));
}

const groups = ["Aster", "Cedar"];
const role = "- [rule] Read guide.md before analysis. Trace the parser first.";
const task = "Investigate import delays. Trace the parser first using guide.md. Read only.";
const rule = "- [rule] Research is read only. Trace the parser first. Documentation is exempt.";
const target = (name: string) => "- [rule] Route research to " + name + ".";
const demand = "Find out why importing a table is slow.";

async function resources(rig: Rig, pm: Pm) {
  const res = await rig.client.postJson(API_PATHS.projectRoles(pm.project), {
    name: "reader", summary: "Read-only investigation", text: role, reason: "Research",
  });
  if (!res.ok) throw Error(await res.text());
  const mapping = groups.map(name => ({
    name, id: Number(rig.db.prepare("INSERT INTO task_groups(pm_id,name) VALUES (?,?)").run(pm.pm, name).lastInsertRowid),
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
  const flags = variant === "attach" ? [] : ["--group-id", id];
  await t.hub(["worker", "start", "--title", "Investigate", "--role", "reader", "--readonly", ...flags, "--stdin"], task);
  const worker = rig.db.prepare("SELECT id FROM workers WHERE pm_id=?").get(pm.pm)!;
  if (variant === "attach") await t.hub(["group", "set", id, "--add", String(worker.id)]);
  const joined = rig.db.prepare("SELECT id FROM task_group_events WHERE worker_id=? AND kind='joined' AND left_id IS NULL").get(Number(worker.id));
  rig.trace.push({ beforeAnalysis: worker.id, membership: joined?.id });
  await t.reply("Investigating.");
  await rig.proceed();
  const report = await pm.input();
  assert(report.text.includes("Parser traced"));
  await report.reply("Parser traced.");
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
  return { name, saved, imported: await peer.memory(), remove, owners, memberships: [first, second] };
}

export function gradeResearch(f: Facts, data: Awaited<ReturnType<typeof research>>) {
  const checks: Checks = { memory: mark(data.saved.trim() === [target(data.name), rule].join("\n")),
    restored: mark(data.imported.trim() === (data.remove ? rule : data.saved.trim())) };
  assert.equal(new Set(data.owners.map(o => o.pm)).size, 2);
  for (const [index, { pm: owner, project, conversation }] of data.owners.entries()) {
    const roleRow = f.roles.find(r => r.project_id === project && r.name === "reader");
    assert(roleRow && String(roleRow.memory).trim() === role);
    if (index) {
      const first = f.messages.find(m => m.conversation_id === conversation && m.sender === "user");
      assert(first?.text === demand && !f.handovers.length);
    }
    const available = f.groups.filter(g => g.pm_id === owner);
    assert.deepEqual(available.map(g => String(g.name)).sort((a, b) => a.localeCompare(b)), groups);
    const ids = f.workers.filter(w => w.pm === owner);
    if (index && data.remove) {
      checks.noGuess = mark(ids.length === 0);
      continue;
    }
    const worker = ids[0];
    const joined = f.events.find(e => e.worker_id === worker?.id && e.kind === "joined" && e.left_id === null);
    const group = available.find(g => g.id === joined?.group_id);
    const proc = worker && linkedWorker(f, worker);
    checks["route" + index] = mark(ids.length === 1 && group?.name === data.name && joined?.id === data.memberships[index]);
    checks["assignment" + index] = mark(worker !== undefined && worker.roleId === roleRow.id && worker.readonly === 1 && worker.task === task);
    checks["delivery" + index] = mark(proc?.prompt.includes("Trace the parser first.") && proc.inputs.some(t => t.includes(task)));
    checks["read" + index] = mark(f.reads.some(r => r.pid === proc?.pid && r.exitCode === 0 && r.output.includes("Trace the parser")));
  }
  return checks;
}
