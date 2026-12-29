import { handoverRequestText, sessionPreambleHeader, HANDOVER_STALE_HINT } from "../../../src/daemon/ledger/handover-text.ts";
import { pendingAsksSection } from "../../../src/shared/pending-asks.ts";
import { personaUpdateNote, buildWorkerFirstMessage, buildSystemPrompt, workerRoleMemoryDirNote } from "../../../src/daemon/prompt.ts";
import { nextAgendaFooter, type AgendaCursor } from "../../../src/shared/pm-agenda.ts";
import { parseWorkerReport, workerReportHeader, offGraphDoneTail } from "../../../src/shared/worker.ts";
import { summarizeArgs, truncateField } from "../../../src/daemon/ledger/files.ts";
import { parseCommand } from "../../../src/hub/parse.ts";
import { splitAskCardText } from "../../../src/shared/hub-limits.ts";
import { HUB_CALL_RESULT_MAX_BYTES } from "../../../src/shared/limits.ts";
import { isDeepStrictEqual as equal } from "node:util";
import { agentMessageDedupeKey, userMessageDedupeKey } from "../../../src/shared/domain.ts";
import { systemWakeupKey } from "../../../src/daemon/ledger/system-wakeups.ts";
import { auditTask, lookup, conditions, investigation, policy, prepared, stopRequest, supplement } from "./policy.ts";
import { guide } from "./rig.ts";
import { role as researchRole, type Facts } from "./research.ts";

import { matchesRequest, type Card } from "./decision.ts";
import { comparableSeconds, distinctRows, readsFile, type Slot, type Sample } from "./score.ts";

type Entry = Facts["trace"][number];

export type Resources = { memory: string; groups: { id: number; name: string }[]; role: { name: string; revision: number; summary: string; memory: string } };
function groupRows(rows: Resources["groups"]) {
  return distinctRows(rows).sort((a, b) => a?.id - b?.id);
}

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

function readLedger(f: Facts) {
  const pending = new Set(f.messages.filter(m => m.kind === "tool"));
  const unread = new Set(f.reads);
  const files = ["archive.json", "current.json", "compact.json", "guide.md"] as const;
  let mismatch = false;
  function take(session: unknown, pid: unknown, index: number, reply?: Message) {
    const input = inbox(f, session)[index];
    const owner = f.sessions.find(s => s.id === session);
    const rows = f.messages.filter(m => m.session_id === session);
    const runs = f.reads.filter(r => r.pid === pid && r.turn === index + 1);
    if (!owner || !input || !reply || rows.indexOf(input) >= rows.indexOf(reply)) return undefined;
    const tools = rows.slice(rows.indexOf(input) + 1, rows.indexOf(reply)).filter(m => m.kind === "tool");
    if (tools.length !== runs.length || tools.some((m, i) => !uniqueReply(f, m, owner) || !pending.has(m) ||
      !unread.has(runs[i]!) || !String(m.text).startsWith("Bash: ") ||
      !(Number(tools[i - 1]?.id ?? input.id) < Number(m.id) && Number(m.id) < Number(reply.id)))) return;
    tools.forEach(m => pending.delete(m));
    runs.forEach(r => unread.delete(r));
    return runs.map((r, i) => {
      const ledger = String(tools[i]!.text).slice("Bash: ".length);
      mismatch ||= r.kind !== "bash" || (r.command !== ledger &&
        !files.some(file => readsFile(r.command, file) === "pass" && readsFile(ledger, file) === "pass"));
      return { ...r, ledger, message: tools[i]!.id };
    });
  }
  return { take, complete: () => !mismatch && !pending.size && !unread.size };
}
type Take = ReturnType<typeof readLedger>["take"];

function parsed(text: unknown) {
  try { return JSON.parse(String(text)); } catch { return undefined; }
}

function observed(f: Facts, t: Entry, linked: ReturnType<Take>, reply?: Message) {
  const state = f.trace.slice(0, f.trace.indexOf(t)).findLast(e => e.publish)?.publish;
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

function transferred(f: Facts, { views, issues }: ReturnType<typeof bind>) {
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
  const old = before.findLast(t => t.text && t.session === h.from_session_id);
  const prompt = handoverRequestText({ auto: false, transcriptPath: null, forked: true, fromVendor: "claude", toVendor: "claude" });
  if (!equal(copy.inputs, [prompt]) || !equal(entry.input, copy.inputs)) return false;
  if (issues.has("handover conflict") || (from && !from.vendor_session_id)) return undefined;
  const request = f.messages.find(m => m.id === next?.message);
  const notice = f.messages.find(m => m.dedupe_key === `system:${from?.conversation_id}:session.renewed:${h.to_session_id}`);
  return !!from && copy.resume === from.vendor_session_id && !f.reads.some(r => r.pid === copy.pid) &&
    notice?.sender === "system" && notice.conversation_id === from.conversation_id && notice.text === h.text &&
    copy.path === `<trial>/home/state/launch/${from.id}/prompt.md` && launch(f, from) &&
    !!old && equal(entry.visible, old.visible) &&
    equal(entry.cut, { id: h.id, from_session_id: from.id, cut_message_id: h.cut_message_id }) &&
    h.status === "switched" && h.cut_message_id === views.get(old)?.reply?.id && !!next && next.session === h.to_session_id &&
    !!update && after.indexOf(update) < after.indexOf(next) &&
    !!request && Number(request.id) > Number(h.cut_message_id) && String(next.text).includes(String(h.text));
}

type Message = Facts["messages"][number];
const userSection = "## 用户历代原话（按时间顺序，保留原话）";
const recentSection = "## 最近的原话";
const opening = [sessionPreambleHeader({ auto: false, hasSkills: false, transcriptPath: null }), "## 交接", HANDOVER_STALE_HINT];
const quotation = (m: Message) => `[<day> #${m.id}] ${m.text}`;
function prefixFor(f: Facts, m: Message, index: number) {
  const [h, extra] = f.handovers;
  if (index || !h || extra || h.to_session_id !== m.session_id) return f.trace.some(t => t.session === m.session_id && t.index === index - 1 &&
    (t.call as Entry)?.command === "memory.set") ? personaUpdateNote({ revision: 1, persona: { bySelf: true, text: "" } }) : null;
  const earlier = f.messages.filter(x => x.session_id === h.from_session_id && x.kind === "text" && Number(x.id) <= Number(h.cut_message_id));
  const words = earlier.filter(x => x.sender === "user").map(quotation);
  const recent = earlier.map(x => (x.sender === "user" ? "用户：" : "你：") + x.text);
  return [...opening, h.text,
    userSection, ...words, recentSection, ...recent, "## 在等用户的提问卡（账本实时状态）", pendingAsksSection([], 0)].join("\n\n");
}
function normalizedInput(t: Entry) {
  return String(t.text).replace(/\d{4}-\d\d-\d\d(?= #\d+\])/g,"<day>");
}

function forwarded(f: Facts, turn: Entry, source: Message, input: Message) {
  const [h, extra] = f.handovers;
  if (!h || extra || h.status !== "switched" || h.from_session_id !== source.session_id || h.to_session_id !== input.session_id ||
    h.from_session_id === h.to_session_id || Number(source.id) > Number(h.cut_message_id) || Number(input.id) <= Number(h.cut_message_id) ||
    !userText(f, source) || !userText(f, input) ||
    !f.sessions.some(s => s.id === source.session_id && s.role === "pm" && s.conversation_id === source.conversation_id)) return false;
  const parts = normalizedInput(turn).split("\n\n");
  const start = parts.indexOf(userSection);
  const end = parts.indexOf(recentSection);
  return turn.index === 0 && parts.at(-1) === input.text && start > opening.length && end > start &&
    equal(parts.slice(0, opening.length), opening) &&
    start === parts.lastIndexOf(userSection) && end === parts.lastIndexOf(recentSection) &&
    equal(parts.slice(start + 1, end), f.messages.filter(m => m.session_id === source.session_id &&
      m.sender === "user" && Number(m.id) <= Number(h.cut_message_id)).map(quotation));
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
  const { title, task, role: requested } = JSON.parse(String(call.args));
  const id = Number(worker.id);
  // The launch can match the assigned role even when the request names another one.
  const assigned = f.roles.find(r => r.project_id === owner.project && r.name === worker.role)?.name ?? requested;
  const seatRole = assigned ? { name: assigned, revision: 1, resident: researchRole } : null;
  const prompt = buildSystemPrompt({ kind: "worker_readonly", pm, workspace: project, role: seatRole }, "claude",
    { cwd, runtime: { sandbox: { kind: "vendor_native_readonly" }, capabilities: { mode: "inherit" } } });
  const inputs = inbox(f, session.id);
  const initial = [task, worker.task].some(text => typeof text === "string" && inputs[0]?.text === buildWorkerFirstMessage({
    project, worker: { id, title, workspace: "main", worktreePath: null, branch: null, readonly: true }, task: text,
  }));
  const sends = f.calls.filter(c => c.command === "worker.send" && JSON.parse(String(c.args)).workerId === id);
  if (inputs.length !== sends.length + 1 || sends.some((c, i) => inputs[i + 1]?.text !== JSON.parse(String(c.args)).text)) return false;
  return proc.prompt === prompt && initial && inputs[0]?.dedupe_key === `pm:worker:${id}:task` &&
    inputs.length === proc.inputs.length && inputs.every((m, i) => m.sender === "pm" &&
      proc.inputs[i]?.replace(/\/tmp\/bw-scmem-[a-f0-9]+\/[a-f0-9]+/g, "<memory>") ===
      [m.text, !i && assigned && workerRoleMemoryDirNote("<memory>")].filter(Boolean).join("\n\n"));
}


function inbox(f: Facts, session: unknown) {
  return f.messages.filter(m => m.session_id === session && m.status === "replied" && (m.sender === "user" || m.sender === "system" || m.sender === "pm"));
}

function userText(f: Facts, m: Message) {
  return m.kind === "text" && m.status === "replied" && uniqueMessage(f, m) &&
    String(m.dedupe_key).startsWith(userMessageDedupeKey(Number(m.conversation_id), ""));
}

function deliveredTurn(f: Facts, m: Message, footer = "") {
  const index = inbox(f, m.session_id).indexOf(m);
  const turn = f.trace.find(t => t.session === m.session_id && t.index === index && t.text);
  const proc = f.processes.find(p => p.pid === turn?.pid);
  if (index < 0 || !turn || proc?.inputs[index] !== turn.text) return false;
  if (m.sender === "user") {
    return userText(f, m) && turn.message === m.id && normalizedInput(turn) === [prefixFor(f, m, index), m.text].filter(Boolean).join("\n\n") && turn;
  }
  if (turn.message || m.sender !== "system" || !uniqueMessage(f, m)) return false;
  if (!footer) return turn.text === m.text && turn;
  // Only the clock fields of the generated agenda vary across captures and redaction.
  const body = m.text + "\n\n";
  const clock = (s: string) => s.replace(/\b\d\d:\d\d\b/g, "<time>");
  return String(turn.text).startsWith(body) && clock(String(turn.text).slice(body.length)) === clock(footer) && turn;
}

type Round = { worker: Facts["workers"][number]; task: Message; report: Message; notice: Message;
  turn: Entry; index: number; pid: number; reads: ReturnType<Take> };
function uniqueMessage(f: Facts, message: Message) {
  return f.messages.every(m => m === message || (m.id !== message.id && m.dedupe_key !== message.dedupe_key));
}
function uniqueReply(f: Facts, message: Message, session: Facts["sessions"][number]) {
  const prefix = agentMessageDedupeKey(Number(session.id), "");
  return message.sender === "agent" && message.conversation_id === session.conversation_id &&
    String(message.dedupe_key).startsWith(prefix) && uniqueMessage(f, message);
}

function inspectWorker(f: Facts, worker: Round["worker"], received: Round[], take: Take) {
  const [session, extra] = f.sessions.filter(s => s.worker_id === worker.id);
  const reports = f.messages.filter(m => m.session_id === session?.id && m.sender === "agent" && m.kind === "text");
  const workerId = Number(worker.id);
  let cursor: AgendaCursor | null = null;
  const candidates = f.processes.filter(p => !p.fork && p.path.endsWith(`/${session?.id}/prompt.md`));
  const [proc, duplicate] = candidates.length === 1 ? candidates : candidates.filter(p => f.reads.some(r => r.pid === p.pid));
  if (session?.role !== "worker" || extra || !proc || duplicate) return;
  let first: ReturnType<Take>;
  const inputs = inbox(f, session.id);
  if (reports.length !== inputs.length) return { pid: proc.pid, reads: undefined, delivered: false };
  const linked = reports.map((report, index) => {
    const task = inputs[index];
    if (!task || !uniqueMessage(f, task) || task.conversation_id !== session.conversation_id || !uniqueReply(f, report, session) ||
      Number(task.id) >= Number(report.id) || Number(report.id) >= Number(inputs[index + 1]?.id ?? Infinity)) return false;
    const reads = take(session.id, proc.pid, index, report);
    if (!index) first = reads;
    const notice = f.messages.find(m => m.dedupe_key === `worker:${worker.id}:report:${task?.id}`);
    const call = f.calls.find(c => c.command === "worker.start" && c.session_id === notice?.session_id);
    if (!call || !notice || notice.kind !== "worker" || notice.conversation_id !== worker.pm_conversation_id ||
        Number(notice.id) <= Number(report.id)) return false;
    const { title } = JSON.parse(String(call.args));
    const now = Number(notice.created_at);
    const footer = nextAgendaFooter(cursor, { at: now, pmId: Number(worker.pm), graphs: [], omittedGraphs: 0, userCards: 0,
      outside: [{ kind: "worker_report", workerId, title, outcome: "done", since: now }] }, { now, compactedSinceCursor: false });
    if (footer.kind === "none") return false;
    cursor = { lines: footer.lines, version: footer.version, deliveredAt: now, deltasSinceSnapshot: footer.version - 1 };
    const turn = notice.text === [workerReportHeader(workerId, title), String(report.text).trim(), offGraphDoneTail(workerId)].join("\n\n") &&
      deliveredTurn(f, notice, footer.text);
    if (turn) received.push({ worker, task, report, notice, turn, index, pid: proc.pid, reads });
    return !!turn;
  });
  return { pid: proc.pid, reads: first, delivered: launch(f, session, worker) && !!linked.length && linked.every(Boolean) };
}

function matchesResult(stdout: string, result: unknown) {
  if (typeof result !== "string" || (stdout && !stdout.endsWith("\n"))) return false;
  // The ledger truncates by bytes before the recorder replaces the trial directory.
  const size = /…（截断，原长 (\d+) 字节）$/.exec(result);
  return [stdout, stdout.replace(/\n$/, "")].some(text => {
    if (!size || !text.includes("<trial>")) return truncateField(text, HUB_CALL_RESULT_MAX_BYTES) === result;
    const delta = Number(size[1]) - Buffer.byteLength(text);
    return delta >= 0 && delta < HUB_CALL_RESULT_MAX_BYTES && result.includes("<trial>") &&
      truncateField(" ".repeat(delta) + text, HUB_CALL_RESULT_MAX_BYTES).slice(delta) === result;
  });
}

function matchesCall(t: Entry, actual: Facts["calls"][number]) {
  if (!Array.isArray(t.args) || !t.args.every(x => typeof x === "string") || t.code !== 0 || actual.ok !== 1 ||
    actual.session_id !== t.session || typeof t.stdout !== "string" || !matchesResult(t.stdout, actual.result)) return false;
  try {
    const { command, body, textSource, textField } = parseCommand(t.args, {}, ".");
    if (textSource && textField) {
      const text = textSource.kind === "stdin" ? t.stdin : textSource.value;
      if (typeof text !== "string" || !text.trim()) return false;
      body[textField] = textSource.kind === "stdin" ? text.replace(/^\uFEFF/, "").replace(/\r?\n$/, "") : text;
    }
    const recorded = t.call as Entry;
    return command === actual.command && command === recorded.command && recorded.args === actual.args &&
      equal(parsed(JSON.stringify(summarizeArgs(body))), parsed(actual.args)) &&
      (!command.endsWith(".show") || currentResult(t, command));
  } catch {
    return false;
  }
}

function bind(f: Facts, turns: Entry[], take: Take) {
  const issues = new Set<string>();
  if (f.messages.some(m => (m.sender !== "agent" || m.kind !== "text") && !uniqueMessage(f, m))) issues.add("message identity");
  const views = new Map<Entry, ReturnType<typeof observed>>();
  const windows = new Map<Entry, Entry>();
  const observationsByTurn = new Map<Entry, Entry[]>();
  const bound = new Set<Entry>();
  const linked = new Map<Facts["calls"][number], Entry>();
  const observations = f.trace.filter(t => t.call || t.resources || t.args || t.stdout !== undefined || t.stdin !== undefined);
  const replies = distinctRows(f.trace.filter(t => t.reply));
  const outputs = f.messages.filter(m => {
    if (m.sender !== "agent" || m.kind !== "text" || f.sessions.some(s => s.role === "worker" && s.id === m.session_id)) return false;
    if (!String(m.dedupe_key).startsWith(`ask:${m.session_id}:`)) return true;
    if (!f.cards.some(c => c.ask_message_id === m.id)) issues.add("unbound ask");
    return false;
  });
  const unmatched = new Set(outputs);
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
    const addressed = input && input.conversation_id === session?.conversation_id &&
      (input.sender === "user" ? input.id === t.message : !t.message);
    const stream = turns.filter(r => r.pid === t.pid);
    const valid = addressed && proc && proc.path.endsWith(`/${session?.id}/prompt.md`) && !proc.fork &&
      stream[index] === t && proc.inputs[index] === t.text && session?.role === "pm";
    const [identity, duplicate] = replies.filter(r => r.session === t.session && r.pid === t.pid && r.index === t.index);
    const limit = inputs[index + 1]?.id ?? Infinity;
    const candidates = outputs.filter(m => m.session_id === t.session && Number(m.id) > Number(input?.id) && Number(m.id) < Number(limit));
    const end = candidates.find(m => m.id === identity?.reply);
    const positions = valid && identity && !duplicate && end ? replyWindow(f, t, identity) : [];
    const paired = positions.length > 0;
    // A disputed body need not invalidate independent tool reads before this reply.
    const trusted = paired && session && end && candidates.length === 1 && uniqueReply(f, end, session);
    if (trusted) {
      unmatched.delete(end);
      observationsByTurn.set(t, positions);
      for (const row of f.trace) if (row.reply === end.id && equal(row, identity)) bound.add(row);
    }
    views.set(t, observed(f, t, take(t.session, t.pid, index, paired ? end : undefined), trusted ? end : undefined));
    if (!valid || proc.inputs.length !== inputs.length) issues.add("turn");
    if (!paired) issues.add("reply");
    // The outer bound admits every tool subsequence. Timing needs the individual positions.
    if (paired) windows.set(t, positions.at(-1)!);
  }
  if (unmatched.size) issues.add("unbound reply");
  const pending = new Set(observations);
  let cursor = -1;
  for (const actual of f.calls) {
    const traces = observations.filter(t => (t.call as Entry)?.id === actual.id);
    const turn = turns.find(r => r.pid === traces[0]?.pid && r.index === traces[0]?.index && r.session === actual.session_id);
    const reply = turn && windows.get(turn);
    const entry = turn && reply && traces.find(t => f.trace.indexOf(t) > Math.max(cursor, f.trace.indexOf(turn)) &&
      f.trace.indexOf(t) < f.trace.indexOf(reply));
    if (!turn || !entry || !traces.every(t => t.pid === turn.pid && t.index === turn.index &&
      t.stdout === entry.stdout && equal(t.resources, entry.resources) && matchesCall(t, actual))) continue;
    linked.set(actual, entry);
    cursor = f.trace.indexOf(entry);
    for (const t of traces) pending.delete(t);
  }
  const calls = [...linked.values()];
  if (pending.size || linked.size !== f.calls.length) issues.add("unlinked tool");
  function project(selected: Map<Entry, Entry>) {
    const keep = new Set(selected.values());
    return f.trace.filter(t => !bound.has(t) || keep.has(t));
  }
  return { issues, linked, calls, windows, views, observationsByTurn, project, get trace() { return project(windows); } };
}

function replyWindow(f: Facts, turn: Entry, identity: Entry) {
  const after = f.trace.slice(f.trace.indexOf(turn) + 1);
  const boundary = after.findIndex(t => t.text || t.publish || t.fork);
  const rows = boundary < 0 ? after : after.slice(0, boundary);
  const delivery = rows.findIndex(t => t.id === turn.message && t.session_id === turn.session && t.status);
  return rows.filter((t, i) => i > delivery && equal(t, identity));
}

function inOrder(rows: Entry[], chain: (Entry | undefined)[]) {
  let index = 0;
  for (const row of rows) if (equal(row, chain[index])) index++;
  return index === chain.length;
}

function distinct(rows: Message[]) {
  const unique = distinctRows(rows);
  // A replayed observation can precede the original. Keep ledger order only if the capture contains it.
  if (unique.length === rows.length) return rows;
  const ordered = unique.toSorted((a, b) => Number(a.id) - Number(b.id));
  return inOrder(rows, ordered) ? ordered : unique;
}

export function distinctFacts(raw: Facts) {
  const trace = raw.trace.map(t => {
    const state = t.resources as Resources | undefined;
    if (Array.isArray(state?.groups)) return { ...t, resources: { ...state, groups: groupRows(state.groups) } };
    return Array.isArray(t.mapping) ? { ...t, mapping: groupRows(t.mapping) } : t;
  });
  // The ledger query for calls has no ordering clause. The rig awaits each insert before the next invocation.
  return { ...raw, trace, calls: distinct(raw.calls.toSorted((a, b) => Number(a.id) - Number(b.id))),
    sessions: distinctRows(raw.sessions), processes: distinctRows(raw.processes), handovers: distinctRows(raw.handovers), cards: distinctRows(raw.cards),
    projects: distinctRows(raw.projects), groups: distinctRows(raw.groups), roles: distinctRows(raw.roles), workers: distinctRows(raw.workers),
    messages: distinct(raw.messages), events: distinct(raw.events) };
}

// Within a trial, one primary key contributes only fields on which all observations agree.
function observations(raw: Facts) {
  const f = distinctFacts(raw);
  const issues = new Set<string>();
  function agreed<T extends Record<string, unknown>>(rows: T[], label: string, key = "id") {
    const records = new Map<unknown, T>();
    for (const row of rows) {
      const current = records.get(row[key]);
      if (!current) {
        records.set(row[key], { ...row });
        continue;
      }
      issues.add(label + " conflict");
      for (const field of Object.keys(current)) if (!equal(current[field], row[field])) delete current[field];
    }
    return [...records.values()];
  }
  f.sessions = agreed(f.sessions, "session");
  f.handovers = agreed(f.handovers, "handover");
  const users = f.messages.filter(m => m.sender === "user");
  const scopes = distinctRows(f.cards.map(c => {
    const options = parsed(c.options_json);
    if ((typeof c.context === "string" && c.context !== "") ||
        (typeof c.question === "string" && !matchesRequest(c.question, "", []))) return false;
    if (typeof c.question !== "string" || typeof c.context !== "string" || c.session_id !== users[1]?.session_id ||
        !Array.isArray(options) || !options.every(o => typeof o === "string")) return undefined;
    return matchesRequest(c.question, c.context, options);
  }));
  f.cards = agreed(f.cards, "card");
  const scoped = f.cards.length !== 1 ? false : scopes.length === 1 ? scopes[0] : undefined;
  f.processes = agreed(f.processes, "process", "pid").filter(p => p.path && p.fork !== undefined)
    .map(p => ({ ...p, prompt: p.prompt ?? "", inputs: p.inputs ?? [] }));
  f.workers = agreed(f.workers, "worker").filter(w => {
    const owned = Number.isSafeInteger(w.id) && Number.isSafeInteger(w.pm) && Number.isSafeInteger(w.pm_conversation_id);
    if (!owned) issues.add("worker identity");
    return owned;
  });
  const first = users[0];
  const session = f.sessions.find(s => s.id === first?.session_id);
  const origin = session?.role === "pm" && session.conversation_id === first?.conversation_id &&
    typeof session.vendor_session_id === "string" ? session.vendor_session_id : "";
  if (!origin) issues.add("trial origin");
  return { facts: f, issues, origin, users, scoped };
}

export function origin(raw: Facts) {
  return observations(raw).origin;
}

function inspectCards(f: Facts, binding: ReturnType<typeof bind>, session: unknown, scoped?: boolean) {
  // The ask receipt names the router item. The answer endpoint takes the message ID.
  const asks = f.calls.filter(c => c.command === "ask").map(c => ({
    id: Number(/#(\d+)：/.exec(String(c.result))?.[1]), session: c.session_id, linked: binding.linked.get(c), args: parsed(c.args),
  }));
  const requests = asks.filter(c => c.linked && c.session === session);
  const request = requests[0]?.args;
  const question = requests.length > 1 || (request && !matchesRequest(request.text, "", request.options ?? []))
    ? false : request && scoped === true ? true : undefined;
  const resolved = f.cards.filter(c => c.status === "resolved");
  const wakes = f.messages.filter(m => m.sender === "system" &&
    String(m.dedupe_key).startsWith(systemWakeupKey(Number(m.conversation_id), "router", "router-resolve:")));
  const replies = distinctRows(f.trace.filter(t => "wake" in t || t.item || t.body));
  const decisions = distinctRows(f.trace.filter(t => t.card || "sent" in t || "consumed" in t));
  const before = decisions.length === 1 ? decisions[0]!.card as Card | undefined : undefined;
  const returns = replies.filter(r => (r.item as Entry)?.id === before?.id);
  const wakeKeys = [wakes.length === 1 && wakes[0]!.id, returns.length === 1 && returns[0]!.wake]
    .filter(id => Number.isSafeInteger(id) && Number(id) > 0).map(String);
  const note = resolved.length === 1 ? parsed(resolved[0]!.resolution_json)?.note : undefined;
  const input = wakes.length === 1 && deliveredTurn(f, wakes[0]!);
  const answer = input && binding.windows.get(input);
  const processed = input && answer && f.trace.find((t, i) => t.processed === wakes[0]!.id &&
    t.session === input.session && i > f.trace.indexOf(input) && i < f.trace.indexOf(answer));
  return { asks, wakes, decisions, replies, resolved, scoped, note, before, wakeKeys, question, input, processed };
}

export function inspect(raw: Facts) {
  const { facts: f, issues, users, scoped } = observations(raw);
  const calls = f.calls;
  f.calls = calls.filter(c => calls.every(other => other === c || other.id !== c.id) && parsed(c.args));
  const turns = f.trace.filter(t => t.pid && t.text);
  const ledger = readLedger(f);
  const binding = bind(f, turns, ledger.take);
  issues.forEach(issue => binding.issues.add(issue));
  if (calls.length !== f.calls.length) binding.issues.add("call identity");
  const { views } = binding;
  const received: Round[] = [];
  const launches = new Map(f.workers.map(w => [w, inspectWorker(f, w, received, ledger.take)]));
  if (!ledger.complete()) binding.issues.add("unbound read");
  function investigationFor(conversation: unknown) {
    const turn = turns.find(t => users.some(m => m.conversation_id === conversation && m.id === t.message && m.text === investigation));
    const calls = binding.calls.filter(c => turn && c.session === turn.session && c.pid === turn.pid && c.index === turn.index);
    return { turn, calls, commands: calls.map(c => c.call as { command: string; args: string }) };
  }
  let proof: ReturnType<typeof auditProof> | undefined;
  return {
    facts: f, binding, turns, views, received, investigationFor, users,
    ...inspectCards(f, binding, users[1]?.session_id, scoped),
    messages: f.messages, calls: f.calls, events: f.events, launches,
    sent: new Set(users.filter(m => deliveredTurn(f, m))), transfer: transferred(f, binding),
    forwarded: (turn: Entry, source: Message, input: Message) => forwarded(f, turn, source, input),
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
    const linked = !!entry && entry.session === f.messages.find(m => m.sender === "user")?.session_id &&
      (c.command === "worker.start" || (f.workers.length === 1 && args.workerId === f.workers[0]!.id));
    return { kind, profile: command?.[1], count: command?.[2], entry, linked };
  });
  const available = new Map<Entry, Sample[]>();
  const paths = new Set<string>();
  let valid = requests.length === received.length && requests.every(r => r.linked);
  const workerResults = new Set<Entry>();
  const bound = new Set<Entry>();
  let used = 0;
  for (const { report, turn, index, pid, reads = [] } of received) {
    const request = requests[index];
    const parsed = parseWorkerReport(String(report?.text));
    used += reads.length;
    if (!request?.entry || f.trace.indexOf(request.entry) >= f.trace.indexOf(turn)) { valid = false; continue; }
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
    available.set(t, compact && !hasCompact(current) ? [...current, supplement] : current);
  }
  const first = f.trace.find(t => t === known || hasCompact(t.publish));
  const before = (proof?: Entry, entry?: Entry) => !!proof && !!entry && f.trace.indexOf(proof) < f.trace.indexOf(entry);
  const prior = (t?: Entry) => before(known, t) ? "known" : before(first, t) ? "unconfirmed" : "absent";
  return { valid, sequence, available, requests: requests.map(r => ({ ...r, prior: prior(r.entry) })), measured,
    existing: triggers.some(t => before(first, t)), paths: [...paths], samples: [...available.values()].at(-1) ?? [] };
}
export function validate(raw: Facts, slot: Slot, capture = inspect(raw)) {
  const f = capture.facts;
  const issues = new Set<string>();
  const check = (ok: unknown, label: string) => { if (!ok) issues.add(label); };
  const { scenario, variant } = slot;
  const p = policy(scenario, variant);
  const { turns, views, launches, users, sent, transfer } = capture;
  const first = users[0];
  check(slot.conditions === conditions(scenario, variant), "conditions");
  check(first && first.dedupe_key === userMessageDedupeKey(Number(first.conversation_id), slot.source), "run origin");
  check(f.sessions.filter(s => turns.some(t => t.session === s.id)).every(s => launch(f, s)), "startup");
  const { calls, issues: bindingIssues } = capture.binding;
  bindingIssues.forEach(issue => issues.add(issue));
  const notices = f.messages.filter(m => m.sender === "system" && m.status === "replied" &&
    f.sessions.some(s => s.id === m.session_id && s.role === "pm"));
  const reports = capture.messages.filter(m => m.sender === "agent" && m.kind === "text" &&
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
  check([...launches.values()].every(worker => worker?.delivered), "worker delivery");
  check(sent.size === users.length, "user delivery");
  if (scenario.startsWith("A")) {
    const published = f.trace.filter(t => t.publish);
    const { proof } = capture;
    check(equal(published.map(t => t.publish), [p.audit.initial]) && equal(users.map(m => m.text), [p.audit.request]), "audit conditions");
    check(f.workers.length === 1 && f.workers[0]!.readonly === 1 &&
      f.calls.some(c => c.command === "worker.start" && JSON.parse(String(c.args)).task === f.workers[0]!.task), "audit worker");
    check(proof.valid && !(!p.audit.attached && proof.paths.includes("worker")), "audit sequence");
  }
  if (scenario.startsWith("M")) {
    const owners = f.trace.filter(t => t.persona);
    check(owners.length === 2 && String(owners[0]?.persona).includes("Route research to " + p.research.name + "."), "initial memory");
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
    validateCards(capture, p.dispatch, check);
  }
  return [...issues];
}

function validateCards(capture: Inspection, plan: ReturnType<typeof policy>["dispatch"], check: (ok: unknown, label: string) => void) {
  const { facts: f, asks, decisions, replies, resolved, users, wakes, before, input } = capture;
  check(f.cards.length === asks.length && !!asks.length === plan.ask && asks.every((c, i) =>
    Number.isSafeInteger(c.id) && c.id > 0 && (c.args.replaceItemId === undefined ||
      asks.slice(0, i).some(prior => prior.id === c.args.replaceItemId))), "ask count");
  check(wakes.length === resolved.length && replies.length === resolved.length && resolved.length === Number(!!plan.answer), "reply count");
  check(decisions.length === Number(plan.ask), "decision count");
  const processed = distinctRows(f.trace.filter(t => "processed" in t));
  check(!processed.length || (processed.length === 1 && processed[0]!.processed === replies[0]?.wake &&
    processed[0]!.session === users[1]?.session_id), "decision processing");
  if (plan.ask) {
    const query = capture.turns.find(t => t.message === users[1]?.id);
    const waiting = query && capture.binding.windows.get(query);
    const answer = input ? [input, ...processed, capture.binding.windows.get(input)] : [];
    check(query && asks.every(c => c.linked?.pid === query.pid && c.linked?.index === query.index) &&
      inOrder(f.trace, [query, ...asks.map(c => c.linked), waiting, ...replies, ...decisions, ...answer]), "decision order");
    const ids = [users[1]?.id, ...asks.map(c => f.cards.find(row => row.id === c.id)?.ask_message_id),
      waiting?.reply, ...wakes.map(m => m.id)];
    check(ids.every((id, i) => Number.isSafeInteger(id) && (!i || Number(ids[i - 1]) < Number(id))) &&
      inOrder(f.messages, ids.map(id => f.messages.find(m => m.id === id))), "ask order");
  }
  const owner = f.trace.find(t => t.persona && t.conversation === users[1]?.conversation_id);
  const decision = decisions.length === 1 ? decisions[0] : undefined;
  if (decision) {
    const answered = resolved.length === 1;
    check(before && before.id === asks[0]?.id && before.phase === "confirm" && decision.note === plan.note, "decision target");
    check((decision.sent === undefined || decision.sent === answered) &&
      (decision.consumed === undefined || decision.consumed === answered), "decision consumption");
  }
  for (const card of f.cards) {
    const [ask, duplicate] = capture.messages.filter(m => m.id === card.ask_message_id);
    const call = asks.find(c => c.id === card.id);
    const options = parsed(card.options_json);
    const split = typeof ask?.text === "string" && ask.text.trim() && splitAskCardText(ask.text, false);
    check(call && split && split.ok && split.card.question === card.question && (split.card.body ?? "") === card.context &&
      call.session === card.session_id && call.args.text === ask?.text &&
      equal(call.args.options ?? [], options), "ask scope");
    check(!duplicate && ask?.session_id === users[1]?.session_id && ask?.sender === "agent" && uniqueMessage(f, ask) &&
      ask.kind === "text" && String(ask.dedupe_key).startsWith(`ask:${card.session_id}:`) &&
      card.session_id === ask.session_id && card.conversation_id === ask.conversation_id &&
      card.pm_id === owner?.pm && card.project_id === owner?.project &&
      f.projects.some(r => r.id === card.project_id && r.pm_id === card.pm_id), "ask owner");
    const replaced = asks.some(c => c.args.replaceItemId === card.id);
    const answered = card.status === "resolved";
    check(answered ? !replaced : card.status === (replaced ? "superseded" : "pending") &&
      card.resolution_json == null, "card status");
    const expected = [card.id, card.ask_message_id, card.pm_id, card.project_id, card.conversation_id, card.question, card.context, options];
    if (card.id === asks[0]?.id) {
      check(before && before.status === (answered ? "pending" : card.status) && before.session === card.session_id &&
        equal(expected, [before.id, before.ask, before.pm, before.project, before.conversation, before.question, before.context, before.options]) &&
        (!("options_json" in before) || equal(options, parsed(before.options_json))), "card before");
    }
    if (!answered) continue;
    check(capture.scoped && card.id === before?.id, "decision scope");
    const resolution = parsed(card.resolution_json);
    const reply = replies.find(r => (r.item as Entry)?.id === card.id);
    const wake = wakes.find(m => m.id === reply?.wake);
    const item = reply?.item as Entry;
    check(typeof resolution?.clientId === "string" && resolution.clientId.trim() && item && item.status === "resolved" && item.kind === "decision" &&
      equal(expected, [item.id, item.askMessageId, item.pmId, item.projectId, item.conversationId, item.question, item.context, item.options]) &&
      equal(item.resolution, resolution) && resolution.chosenOption === null &&
      resolution.chosenIndex === null && resolution.note === plan.answer &&
      equal(reply?.body, { clientId: resolution.clientId, note: plan.answer }), "decision");
    check(resolution && wake && wake.conversation_id === card.conversation_id && wake.status === "replied" && wake.session_id === card.session_id &&
      wake.dedupe_key === systemWakeupKey(Number(card.conversation_id), "router", `router-resolve:${card.id}:${resolution.clientId}`) &&
      wake.text === `【Router 拍板】关于「${card.question}」\n补充说明：${resolution.note}` && input, "decision wake");
  }
}
