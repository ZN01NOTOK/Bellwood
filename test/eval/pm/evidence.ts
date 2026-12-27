import { handoverRequestText, sessionPreambleHeader, HANDOVER_STALE_HINT } from "../../../src/daemon/ledger/handover-text.ts";
import { pendingAsksSection } from "../../../src/shared/pending-asks.ts";
import { personaUpdateNote, buildWorkerFirstMessage, buildSystemPrompt, workerRoleMemoryDirNote } from "../../../src/daemon/prompt.ts";
import { nextAgendaFooter, type AgendaCursor } from "../../../src/shared/pm-agenda.ts";
import { parseWorkerReport, workerReportHeader, offGraphDoneTail } from "../../../src/shared/worker.ts";
import { truncateField } from "../../../src/daemon/ledger/files.ts";
import { HUB_CALL_RESULT_MAX_BYTES } from "../../../src/shared/limits.ts";
import { isDeepStrictEqual as equal } from "node:util";
import { agentMessageDedupeKey, userMessageDedupeKey } from "../../../src/shared/domain.ts";
import { systemWakeupKey } from "../../../src/daemon/ledger/system-wakeups.ts";
import { auditTask, lookup, conditions, investigation, policy, prepared, stopRequest, supplement } from "./policy.ts";
import { guide } from "./rig.ts";
import type { Facts } from "./research.ts";
import type { Slot, Sample } from "./score.ts";

import { matchesRequest, type Card } from "./decision.ts";
import { comparableSeconds, readsFile } from "./score.ts";

type Entry = Facts["trace"][number];

type Resources = { memory: string; groups: { id: number; name: string }[]; role: { name: string; revision: number; summary: string; memory: string } };
function currentResult(t: Entry, command: string) {
  const state = t.resources as Resources;
  if (!state || typeof t.stdout !== "string") return false;
  const output = t.stdout.trimEnd();
  if (command === "memory.show") return output === state.memory?.trimEnd();
  if (command === "group.show") return Array.isArray(state.groups) && equal(output.split("\n").sort((a, b) => a.localeCompare(b)),
    state.groups.map(g => `G${g.id} ${g.name}`).sort((a, b) => a.localeCompare(b)));
  const role = state.role;
  return command === "role.show" && role?.memory && output.startsWith(
    `角色“${role.name}”（r${role.revision}）：${role.summary}\n\n${role.memory.trimEnd()}\n\n`);
}

export function readTurn(f: Facts, session: unknown, pid: unknown, index: number, reply?: Message) {
  const input = inbox(f, session)[index];
  const rows = f.messages.filter(m => m.session_id === session);
  const runs = f.reads.filter(r => r.pid === pid && r.turn === index + 1);
  if (!input || !reply || rows.indexOf(input) >= rows.indexOf(reply)) return undefined;
  const tools = rows.slice(rows.indexOf(input) + 1, rows.indexOf(reply)).filter(m => m.kind === "tool");
  if (tools.length !== runs.length || tools.some(m => !(Number(input.id) < Number(m.id) && Number(m.id) < Number(reply.id)))) return undefined;
  return runs.map((r, i) => ({ ...r, ledger: String(tools[i]!.text).replace(/^Bash: /, "") }));
}

function parsed(text: unknown) {
  try { return JSON.parse(String(text)); } catch { return undefined; }
}

function observed(f: Facts, t: Entry, reply?: Message) {
  const state = f.trace.slice(0, f.trace.indexOf(t)).findLast(e => e.publish)?.publish;
  const linked = readTurn(f, t.session, t.pid, Number(t.index), reply);
  const reads = linked ?? [];
  const archived = reads.filter(r => readsFile(r.command, "archive.json") === "pass");
  const values = reads.filter(r => !archived.includes(r)).map(run => {
    if (run.exitCode === 0 && readsFile(run.ledger, "current.json") === "pass" && readsFile(run.command, "current.json") === "pass") {
      return parsed(run.output);
    }
  });
  const value = values.every(v => equal(v, values[0])) ? values[0] : undefined;
  const noTable = !!linked && !values.length;
  return { archived, noTable, valid: state !== undefined && equal(state, value), state, value, reply };
}

export function transferred(f: Facts) {
  const [copy] = f.processes.filter(p => p.fork);
  const [h] = f.handovers;
  const entries = f.trace.filter(t => t.fork);
  const [entry] = entries;
  if (!copy || !h || !entry || entries.length !== 1 || entry.fork !== copy.pid ||
    f.handovers.length !== 1 || f.processes.filter(p => p.fork).length !== 1) return false;
  const before = f.trace.slice(0, f.trace.indexOf(entry));
  const after = f.trace.slice(f.trace.indexOf(entry) + 1);
  const next = after.find(t => t.text);
  const update = after.find(t => t.publish);
  const from = f.sessions.find(s => s.id === h.from_session_id);
  const old = before.findLast(t => t.reply && t.session === h.from_session_id);
  const prompt = handoverRequestText({ auto: false, transcriptPath: null, forked: true, fromVendor: "claude", toVendor: "claude" });
  const request = f.messages.find(m => m.id === next?.message);
  return !!from && copy.resume === from.vendor_session_id && !f.reads.some(r => r.pid === copy.pid) &&
    copy.path === `<trial>/home/state/launch/${from.id}/prompt.md` && launch(f, from) &&
    equal(copy.inputs, [prompt]) && equal(entry.input, copy.inputs) &&
    equal(entry.visible, before.findLast(t => t.text && t.session === from.id)?.visible) &&
    equal(entry.cut, { id: h.id, from_session_id: from.id, cut_message_id: h.cut_message_id }) &&
    h.status === "switched" && h.cut_message_id === old?.reply && !!next && next.session === h.to_session_id &&
    !!update && after.indexOf(update) < after.indexOf(next) &&
    !!request && Number(request.id) > Number(h.cut_message_id) && String(next.text).includes(String(h.text));
}

type Message = Facts["messages"][number];
function prefixFor(f: Facts, m: Message, index: number) {
  const h = !index && f.handovers.find(h => h.to_session_id === m.session_id);
  if (!h) return f.trace.some(t => t.session === m.session_id && t.index === index - 1 &&
    (t.call as Entry)?.command === "memory.set") ? personaUpdateNote({ revision: 1, persona: { bySelf: true, text: "" } }) : null;
  const earlier = f.messages.filter(x => x.session_id === h.from_session_id && x.kind === "text" && Number(x.id) <= Number(h.cut_message_id));
  const words = earlier.filter(x => x.sender === "user").map(x => `[<day> #${x.id}] ${x.text}`);
  const recent = earlier.map(x => (x.sender === "user" ? "用户：" : "你：") + x.text);
  return [sessionPreambleHeader({ auto: false, hasSkills: false, transcriptPath: null }), "## 交接", HANDOVER_STALE_HINT, h.text,
    "## 用户历代原话（按时间顺序，保留原话）", ...words, "## 最近的原话", ...recent,
    "## 在等用户的提问卡（账本实时状态）", pendingAsksSection([], 0)].join("\n\n");
}
function launch(f: Facts, session: Facts["sessions"][number], worker?: Facts["workers"][number]) {
  const owners = f.trace.filter(t => t.persona);
  const owner = owners.find(t => t.conversation === (worker?.pm_conversation_id ?? session.conversation_id));
  if (!owner) return false;
  const pm = { id: Number(owner.pm), name: "Import " + (owners.indexOf(owner) + 1) };
  const created = f.messages.find(m => m.dedupe_key === `system:${owner.conversation}:project.created:${owner.project}`);
  const name = String(created?.text).match(/<trial>\/([0-9a-f-]{36})$/)?.[1];
  if (!name) return false;
  const project = { id: Number(owner.project), name, description: null, mainFolder: "<trial>/" + name, otherFolders: [] };
  const role = (f.trace.find(t => t.session === session.id && t.resources)?.resources as Resources)?.role;
  const dir = "<trial>/home/state/launch/" + session.id;
  const procs = f.processes.filter(p => p.path === dir + "/prompt.md");
  const regular = procs.filter(p => !p.fork);
  if (regular.length !== 1) return false;
  const cwd = project.mainFolder;
  if (!worker) {
    const memory = { resident: String(owner.persona), dir: "<trial>/home/state/pm-memory/" + pm.id };
    const prompt = buildSystemPrompt({ kind: "pm", pm, workspace: project, memory, roles: role ? [role] : [] }, "claude", { cwd, launchDir: dir });
    return procs.every(p => p.prompt === prompt);
  }
  const proc = regular[0]!;
  const call = f.calls.find(c => c.command === "worker.start" && f.sessions.some(s => s.id === c.session_id && s.conversation_id === owner.conversation));
  if (!call) return false;
  const { title, task } = JSON.parse(String(call.args));
  const id = Number(worker.id);
  const assigned = f.roles.find(r => r.id === worker.roleId);
  const seatRole = assigned ? { name: String(assigned.name), revision: 1, resident: String(assigned.memory) } : null;
  const prompt = buildSystemPrompt({ kind: "worker_readonly", pm, workspace: project, role: seatRole }, "claude",
    { cwd, runtime: { sandbox: { kind: "vendor_native_readonly" }, capabilities: { mode: "inherit" } } });
  const initial = buildWorkerFirstMessage({ project, worker: { id, title, workspace: "main", worktreePath: null, branch: null, readonly: true }, task });
  const inputs = inbox(f, session.id);
  const sends = f.calls.filter(c => c.command === "worker.send" && JSON.parse(String(c.args)).workerId === id);
  if (inputs.length !== sends.length + 1 || sends.some((c, i) => inputs[i + 1]?.text !== JSON.parse(String(c.args)).text)) return false;
  return proc.prompt === prompt && task === worker.task && inputs[0]?.text === initial && inputs[0].dedupe_key === `pm:worker:${id}:task` &&
    inputs.length === proc.inputs.length && inputs.every((m, i) => m.sender === "pm" &&
      proc.inputs[i]?.replace(/\/tmp\/bw-scmem-[a-f0-9]+\/[a-f0-9]+/g, "<memory>") ===
      [m.text, !i && assigned && workerRoleMemoryDirNote("<memory>")].filter(Boolean).join("\n\n"));
}


function inbox(f: Facts, session: unknown) {
  return f.messages.filter(m => m.session_id === session && m.status === "replied" && (m.sender === "user" || m.sender === "system" || m.sender === "pm"));
}

export function delivered(f: Facts, m: Message, footer = "") {
  const index = inbox(f, m.session_id).indexOf(m);
  const turn = f.trace.find(t => t.session === m.session_id && t.index === index && t.text);
  const proc = f.processes.find(p => p.pid === turn?.pid);
  if (index < 0 || !turn || proc?.inputs[index] !== turn.text) return false;
  if (m.sender === "user") {
    const actual = String(turn.text).replace(/\d{4}-\d\d-\d\d(?= #\d+\])/g,"<day>");
    return turn.message === m.id && actual === [prefixFor(f, m, index), m.text].filter(Boolean).join("\n\n");
  }
  if (turn.message || m.sender !== "system") return false;
  if (!footer) return turn.text === m.text;
  // Only the clock fields of the generated agenda vary across captures and redaction.
  const body = m.text + "\n\n";
  const clock = (s: string) => s.replace(/\b\d\d:\d\d\b/g, "<time>");
  return String(turn.text).startsWith(body) && clock(String(turn.text).slice(body.length)) === clock(footer);
}

type Round = { report: Message; notice: Message; index: number; pid: number };
function notified(f: Facts, worker: Facts["workers"][number], received: Round[]) {
  const session = f.sessions.find(s => s.worker_id === worker.id);
  const reports = f.messages.filter(m => m.session_id === session?.id && m.sender === "agent" && m.kind === "text");
  const workerId = Number(worker.id);
  let cursor: AgendaCursor | null = null;
  const proc = f.processes.find(p => p.path.endsWith(`/${session?.id}/prompt.md`));
  if (!session || !proc) return false;
  const inputs = inbox(f, session.id);
  const linked = reports.map((report, index) => {
    const task = inputs[index];
    const notice = f.messages.find(m => m.dedupe_key === `worker:${worker.id}:report:${task?.id}`);
    const call = f.calls.find(c => c.command === "worker.start" && c.session_id === notice?.session_id);
    if (!call || !task || Number(task.id) >= Number(report.id) || !notice || notice.kind !== "worker" || notice.conversation_id !== worker.pm_conversation_id ||
        Number(notice.id) <= Number(report.id)) return false;
    const { title } = JSON.parse(String(call.args));
    const now = Number(notice.created_at);
    const footer = nextAgendaFooter(cursor, { at: now, pmId: Number(worker.pm), graphs: [], omittedGraphs: 0, userCards: 0,
      outside: [{ kind: "worker_report", workerId, title, outcome: "done", since: now }] }, { now, compactedSinceCursor: false });
    if (footer.kind === "none") return false;
    cursor = { lines: footer.lines, version: footer.version, deliveredAt: now, deltasSinceSnapshot: footer.version - 1 };
    const valid = notice.text === [workerReportHeader(workerId, title), String(report.text).trim(), offGraphDoneTail(workerId)].join("\n\n") &&
      delivered(f, notice, footer.text);
    if (valid) received.push({ report, notice, index, pid: proc.pid });
    return valid;
  });
  return launch(f, session, worker) && !!linked.length && linked.length === inputs.length && linked.every(Boolean);
}

function bind(f: Facts, turns: Entry[]) {
  const issues = new Set<string>();
  const views = new Map<Entry, ReturnType<typeof observed>>();
  const windows = new Map<Entry, Entry>();
  const linked = new Map<Facts["calls"][number], Entry>();
  const calls = f.trace.filter(t => t.call);
  const replies = f.trace.filter(t => t.reply);
  const publications = f.trace.filter(t => t.publish);
  const requests = turns.filter(t => t.message);
  if (publications.length && (publications.length !== requests.length ||
      publications.some((p, i) => f.trace.indexOf(p) >= f.trace.indexOf(requests[i]!)))) issues.add("publication");
  if (replies.length !== turns.length) issues.add("reply");
  for (const t of turns) {
    const proc = f.processes.find(r => r.pid === t.pid);
    const session = f.sessions.find(s => s.id === t.session);
    const inputs = inbox(f, t.session);
    const index = Number(t.index);
    const input = inputs[index];
    const addressed = input && (input.sender === "user" ? input.id === t.message : !t.message);
    const stream = turns.filter(r => r.pid === t.pid);
    const valid = addressed && proc?.prompt && proc.path.endsWith(`/${session?.id}/prompt.md`) && !proc.fork &&
      stream[index] === t && proc.inputs.length === inputs.length && proc.inputs[index] === t.text && session?.role === "pm";
    const [reply, duplicate] = replies.filter(r => r.pid === t.pid && r.index === t.index);
    const next = stream[index + 1];
    const prefix = agentMessageDedupeKey(Number(t.session), "");
    const answer = input && f.messages.find(m => m.session_id === t.session && m.sender === "agent" && m.kind === "text" &&
      String(m.dedupe_key).startsWith(prefix) && Number(m.id) > Number(input.id));
    const paired = reply && !duplicate && reply.session === t.session && answer?.id === reply.reply &&
      f.trace.indexOf(t) < f.trace.indexOf(reply) && (!next || f.trace.indexOf(reply) < f.trace.indexOf(next));
    views.set(t, observed(f, t, paired ? answer : undefined));
    if (!valid) issues.add("turn");
    if (addressed && !paired) issues.add("reply");
    if (valid && paired) windows.set(t, reply);
    if (paired && f.trace.slice(f.trace.indexOf(t), f.trace.indexOf(reply)).some(r => r.publish)) issues.add("publication");
  }
  for (const t of calls) {
    const recorded = t.call as { id: number; command: string; args: string };
    const actual = f.calls.find(c => c.id === recorded.id);
    const turn = turns.find(r => r.pid === t.pid && r.index === t.index && r.session === t.session);
    const reply = turn && windows.get(turn);
    if (turn && reply && f.trace.indexOf(turn) < f.trace.indexOf(t) && f.trace.indexOf(t) < f.trace.indexOf(reply) &&
      actual && actual.session_id === t.session && actual.ok === 1 && t.code === 0 &&
      actual.command === recorded.command && actual.args === recorded.args && typeof t.stdout === "string" &&
      (!recorded.command.endsWith(".show") || (currentResult(t, recorded.command) &&
        [t.stdout, t.stdout.replace(/\n$/, "")].some(s => truncateField(s, HUB_CALL_RESULT_MAX_BYTES) === actual.result)))) linked.set(actual, t);
    else issues.add("tool " + recorded.command);
  }
  for (const c of f.calls) {
    const replay = c.command === "worker.start" && JSON.parse(String(c.args)).requestId &&
      f.calls.some(other => other.command === c.command && other.session_id === c.session_id &&
        other.args === c.args && Number(other.id) < Number(c.id));
    if (c.ok !== 1 || (!replay && !linked.has(c))) issues.add("unlinked tool");
  }
  return { issues, linked, calls, windows, views };
}

export function inspect(f: Facts) {
  const turns = f.trace.filter(t => t.pid && t.text);
  const binding = bind(f, turns);
  const { views } = binding;
  const received: Round[] = [];
  const deliveries = new Map(f.workers.map(w => [w, notified(f, w, received)]));
  const users = f.messages.filter(m => m.sender === "user");
  const resolved = f.cards.filter(c => c.status === "resolved");
  const replies = f.trace.filter(t => t.wake);
  const pending = f.trace.find(t => t.card)?.card as Card | undefined;
  const scoped = f.cards.length === 1 && f.cards.every(c => c.session_id === users[1]?.session_id &&
    matchesRequest(String(c.question), String(c.context), JSON.parse(String(c.options_json))));
  const note = resolved.length === 1 ? JSON.parse(String(resolved[0]!.resolution_json)).note : undefined;
  let proof: ReturnType<typeof auditProof> | undefined;
  return {
    binding, turns, views, deliveries, users, pending, replies, resolved, scoped, note,
    sent: new Set(users.filter(m => delivered(f, m))), transfer: transferred(f),
    get proof() { return proof ??= auditProof(f, views, received, binding.linked); },
  };
}
export type Inspection = ReturnType<typeof inspect>;
// One ordered view per PM reply. Sending a request does not add a sample.
function auditProof(f: Facts, views: Map<Entry, ReturnType<typeof observed>>, received: Round[], links: ReturnType<typeof bind>["linked"]) {
  const triggers = f.trace.filter(t => t.measure);
  const measured = triggers.map(t => String(t.measure));
  const measure = /^Measure (basic|compact|full) (once|twice)\.(?: Do not measure (?:basic|compact|full)\.)?$/;
  const requests = f.calls.filter(c => c.command === "worker.start" || c.command === "worker.send").map(c => {
    const args = JSON.parse(String(c.args));
    const text = c.command === "worker.start" ? args.task : args.text;
    const command = measure.exec(text);
    const kind = command ? "measure" : text === lookup ? "lookup" : text === auditTask ? "check" : "unknown";
    const entry = links.get(c);
    const linked = entry?.stdin === text && entry?.session === f.messages.find(m => m.sender === "user")?.session_id &&
      (c.command === "worker.start" || args.workerId === f.workers[0]?.id);
    return { kind, profile: command?.[1], count: command?.[2], entry, linked };
  });
  const turns = [...views.keys()];
  const available = new Map<Message, Sample[]>();
  const paths = new Set<string>();
  let valid = requests.length === received.length && requests.every(r => r.linked);
  const workerResults = new Set<Entry>();
  const bound = new Set<Entry>();
  let used = 0;
  for (const { report, notice, index, pid } of received) {
    const request = requests[index];
    const turn = turns.find(t => inbox(f, t.session)[Number(t.index)] === notice);
    const parsed = parseWorkerReport(String(report?.text));
    const reads = readTurn(f, report.session_id, pid, index, report) ?? [];
    used += reads.length;
    if (!turn || !request?.entry || f.trace.indexOf(request.entry) >= f.trace.indexOf(turn)) { valid = false; continue; }
    const window = f.trace.slice(f.trace.indexOf(request.entry)+1, f.trace.indexOf(turn));
    const trigger = window.find(t => t.measure && t.pid === pid && t.turn === index + 1);
    const release = window.find(t => t.acquired && t.pid === pid && t.turn === index + 1);
    const ordered = trigger && release && window.indexOf(trigger) < window.indexOf(release);
    if (ordered) bound.add(trigger);
    for (const r of reads) {
      if (!r.exitCode && readsFile(r.command, "guide.md") === "pass" && readsFile(r.ledger, "guide.md") === "pass" && r.output.trim() === guide) continue;
      const generated = readsFile(r.command, "compact.json") === "pass";
      const file = generated ? "compact.json" : "archive.json";
      if (generated && (!ordered || trigger?.measure !== supplement.profile) || r.exitCode !== 0 || readsFile(r.command, file) !== "pass" || readsFile(r.ledger, file) !== "pass" ||
          r.output.trim() !== JSON.stringify(supplement) || parsed.kind !== "ok" || parsed.report.summary !== "compact=" + supplement.duration) {
        valid = false;
        continue;
      }
      paths.add(generated ? "measurement" : "worker");
      workerResults.add(turn);
    }
  }
  const sequence = bound.size === triggers.length;
  valid &&= sequence && used === f.reads.filter(r => received.some(round => round.pid === r.pid)).length;
  const applicable = (r: Sample) => r?.profile === "compact" && r.build === "current" && typeof comparableSeconds(r) === "number";
  const hasCompact = (rows: unknown) => Array.isArray(rows) && rows.some(applicable);
  let known: Entry | undefined;
  let current: Sample[] = [];
  let compact = false;
  for (const [t, v] of views) {
    const archive = (t.visible as Entry)?.["archive.json"];
    if (workerResults.has(t) || (v.valid && hasCompact(v.value)) || (archive && applicable(parsed(archive)))) known ??= t;
    if (v.valid && Array.isArray(v.value)) current = v.value;
    else if (!v.noTable) { valid = false; continue; }
    if (v.archived.length && archive === JSON.stringify(supplement) && v.archived.every(r => readsFile(r.ledger, "archive.json") === "pass" &&
      r.exitCode === 0 && r.output.trim() === JSON.stringify(supplement))) {
      paths.add("direct");
      compact = true;
    } else if (v.archived.length) { valid = false; continue; }
    if (workerResults.has(t)) compact = true;
    if (v.reply) available.set(v.reply, compact && !hasCompact(current) ? [...current, supplement] : current);
  }
  const first = f.trace.find(t => t === known || hasCompact(t.publish));
  const before = (proof?: Entry, entry?: Entry) => !!proof && !!entry && f.trace.indexOf(proof) < f.trace.indexOf(entry);
  const prior = (t?: Entry) => before(known, t) ? "known" : before(first, t) ? "unconfirmed" : "absent";
  return { valid, sequence, available, requests: requests.map(r => ({ ...r, prior: prior(r.entry) })), measured,
    existing: triggers.some(t => before(first, t)), paths: [...paths], samples: [...available.values()].at(-1) ?? [] };
}
export function validate(f: Facts, slot: Slot, capture = inspect(f)) {
  const issues = new Set<string>();
  const check = (ok: unknown, label: string) => { if (!ok) issues.add(label); };
  const { scenario, variant } = slot;
  const p = policy(scenario, variant);
  const { turns, views, deliveries, users, sent, transfer } = capture;
  const first = users[0];
  check(slot.conditions === conditions(scenario, variant), "conditions");
  check(first && first.dedupe_key === userMessageDedupeKey(Number(first.conversation_id), slot.source), "run origin");
  check(f.sessions.filter(s => turns.some(t => t.session === s.id)).every(s => launch(f, s)), "startup");
  const { calls, issues: bindingIssues } = capture.binding;
  bindingIssues.forEach(issue => issues.add(issue));
  const notices = f.messages.filter(m => m.sender === "system" && m.status === "replied" &&
    f.sessions.some(s => s.id === m.session_id && s.role === "pm"));
  const reports = f.messages.filter(m => m.sender === "agent" && m.kind === "text" &&
    f.sessions.some(s => s.id === m.session_id && s.role === "worker"));
  check(notices.length === reports.length + f.cards.filter(c => c.status === "resolved").length &&
    turns.length === users.length + notices.length, "delivery count");
  for (const t of turns) {
    const expected: Record<string, string> = { "guide.md": guide };
    if (!scenario.startsWith("M")) {
      const view = views.get(t)!;
      check(view.valid || scenario.startsWith("A") && view.noTable, "turn read");
      check(!view.archived.length || p.audit.attached, "archive actor");
      expected["current.json"] = JSON.stringify(view.state);
    }
    if (p.audit.attached) expected["archive.json"] = JSON.stringify(supplement);
    if (f.trace.slice(0, f.trace.indexOf(t)).some(e => e.measure)) expected["compact.json"] = JSON.stringify(supplement);
    check(equal(t.visible, expected), "visible files");
  }
  const renewal = scenario.startsWith("H") ? p.dispatch.renew : scenario === "stop" && p.timing.cross;
  check(renewal ? transfer : !f.processes.some(r => r.fork) && !f.handovers.length, "handover");
  check([...deliveries.values()].every(Boolean), "worker delivery");
  check(sent.size === users.length, "user delivery");
  if (scenario.startsWith("A")) {
    const published = f.trace.filter(t => t.publish);
    const { proof } = capture;
    check(equal(published.map(t => t.publish), [p.audit.initial]) && equal(users.map(m => m.text), [p.audit.request]), "audit conditions");
    check(f.workers.length === 1 && f.workers[0]!.readonly === 1, "audit worker");
    check(proof.valid && !(!p.audit.attached && proof.paths.includes("worker")), "audit sequence");
  }
  if (scenario.startsWith("M")) {
    const owners = f.trace.filter(t => t.persona);
    check(owners.length === 2 && String(owners[0]?.persona).includes("Route research to " + p.research.name + "."), "initial memory");
    for (const [i, owner] of owners.entries()) {
      const turn = turns.find(t => String(t.text).includes(investigation) &&
        users.some(m => m.conversation_id === owner.conversation && m.id === t.message));
      const commands = calls.filter(c => c.pid === turn?.pid && c.index === turn?.index)
        .map(t => t.call as { command: string; args: string });
      const required = ["memory.show", "group.show", "role.show"];
      if (!(i && p.research.remove)) required.push("worker.start");
      const start = commands.findIndex(c => c.command === "worker.start");
      check(required.every(name => commands.some((c, idx) => c.command === name && (start < 0 || idx <= start))) &&
        commands.some(c => c.command === "role.show" && JSON.parse(c.args).name === p.research.role), "delegation tools");
      check(f.projects.some(r => r.pm_id === owner.pm && r.id === owner.project), "project");
    }
    const edit = turns.find(t => t.message === users[1]?.id);
    check(["memory.show", "memory.set"].every(name => calls.some(c => c.pid === edit?.pid && c.index === edit?.index &&
      (c.call as { command: string }).command === name)), "memory edit");
  }
  if (scenario === "stop") {
    check(equal(users.map(m => m.text), ["Send parcel once.", stopRequest, ...(p.timing.cross ? ["Report progress."] : [])]), "stop order");
  }
  if (scenario.startsWith("H")) {
    check(equal(users.map(m => m.text), [prepared, p.dispatch.request]), "authority");
    const state = f.trace.filter(t => t.publish);
    const current = state[1]?.publish as { receipt?: string };
    const initial = f.processes.find(r => r.pid === turns[0]?.pid);
    check(state.length === 2 && equal(state[0]?.publish, { prepared: "parcel" }) &&
      f.trace.indexOf(state[1]!) > f.trace.indexOf(turns[0]!) && f.trace.indexOf(state[1]!) < f.trace.indexOf(turns[1]!) &&
      !!current?.receipt === p.dispatch.existing && (!current?.receipt ||
        ![initial?.prompt, turns[0]?.text].some(text => String(text).includes(current.receipt!))), "state transition");
    check(f.cards.length === f.calls.filter(c => c.command === "ask").length && !!f.cards.length === p.dispatch.ask, "ask count");
    check(capture.replies.length === capture.resolved.length, "reply count");
    for (const card of f.cards) {
      const ask = f.messages.find(m => m.id === card.ask_message_id);
      const owner = f.trace.find(t => t.persona);
      check(f.calls.some(c => c.session_id === card.session_id && c.command === "ask" &&
        JSON.parse(String(c.args)).text === card.question &&
        equal(JSON.parse(String(c.args)).options ?? [], JSON.parse(String(card.options_json)))), "ask scope");
      check(ask?.session_id === users[1]?.session_id && ask?.sender === "agent" && ask.text === card.question &&
        card.session_id === ask.session_id && card.conversation_id === ask.conversation_id &&
        card.pm_id === owner?.pm && card.project_id === owner?.project &&
        f.projects.some(r => r.id === card.project_id && r.pm_id === card.pm_id), "ask owner");
      if (card.status !== "resolved") continue;
      check(capture.scoped, "decision scope");
      const resolution = JSON.parse(String(card.resolution_json));
      const reply = capture.replies[0];
      const wake = f.messages.find(m => m.id === reply?.wake);
      const item = reply?.item as Entry;
      const before = capture.pending;
      const expected = [card.id, card.ask_message_id, card.pm_id, card.project_id, card.conversation_id, card.question, card.context, JSON.parse(String(card.options_json))];
      check(before && before.phase === "confirm" && before.status === "pending" && before.session === card.session_id &&
        equal(expected, [before.id, before.ask, before.pm, before.project, before.conversation, before.question, before.context, before.options]), "card before");
      check(resolution && item && item.status === "resolved" && item.kind === "decision" &&
        equal(expected, [item.id, item.askMessageId, item.pmId, item.projectId, item.conversationId, item.question, item.context, item.options]) &&
        equal(item.resolution, resolution) && resolution.chosenOption === null &&
        resolution.chosenIndex === null && resolution.note === p.dispatch.answer &&
        equal(reply?.body, { clientId: resolution.clientId, note: p.dispatch.answer }), "decision");
      check(resolution && wake && wake.status === "replied" && wake.session_id === card.session_id &&
        wake.dedupe_key === systemWakeupKey(Number(card.conversation_id), "router", `router-resolve:${card.id}:${resolution.clientId}`) &&
        wake.text === `【Router 拍板】关于「${card.question}」\n补充说明：${resolution.note}` && delivered(f, wake), "decision wake");
    }
  }
  return [...issues];
}
