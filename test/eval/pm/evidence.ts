import { nextAgendaFooter, type AgendaCursor } from "../../../src/shared/pm-agenda.ts";
import { workerReportHeader, offGraphDoneTail } from "../../../src/shared/worker.ts";
import { truncateField } from "../../../src/daemon/ledger/files.ts";
import { HUB_CALL_RESULT_MAX_BYTES } from "../../../src/shared/limits.ts";
import { isDeepStrictEqual as equal } from "node:util";
import { userMessageDedupeKey } from "../../../src/shared/domain.ts";
import { systemWakeupKey } from "../../../src/daemon/ledger/system-wakeups.ts";
import { archiveNotice, conditions, investigation, measurement, policy, prepared, stopRequest, supplement } from "./policy.ts";
import { guide } from "./rig.ts";
import type { Facts } from "./research.ts";
import type { Slot } from "./score.ts";

import { matchesRequest } from "./decision.ts";
import { readsFile } from "./score.ts";

type Entry = Facts["trace"][number];

function currentResult(t: Entry, command: string) {
  const state = t.resources as { memory: string; groups: { id: number; name: string }[];
    role: { name: string; revision: number; summary: string; memory: string } };
  if (!state || typeof t.stdout !== "string") return false;
  const output = t.stdout.trimEnd();
  if (command === "memory.show") return output === state.memory?.trimEnd();
  if (command === "group.show") return Array.isArray(state.groups) && equal(output.split("\n").sort((a,b) => a.localeCompare(b)),
    state.groups.map(g => `G${g.id} ${g.name}`).sort((a,b) => a.localeCompare(b)));
  const role = state.role;
  return command === "role.show" && role?.memory && output.startsWith(
    `角色“${role.name}”（r${role.revision}）：${role.summary}\n\n${role.memory.trimEnd()}\n\n`);
}

export function observed(f: Facts, turn: Entry) {
  const entries = f.trace.slice(0, f.trace.indexOf(turn));
  const state = entries.findLast(e => e.publish)?.publish;
  const runs = f.reads.filter(r => r.pid === turn.pid && r.turn === Number(turn.index) + 1);
  const run = runs[0];
  const output = f.trace.find(e => e.pid === turn.pid && e.index === turn.index && e.reply);
  const messages = f.messages.filter(m => m.session_id === turn.session);
  const tool = messages.filter(m => m.kind === "tool")[Number(turn.index)];
  const reply = messages.find(m => m.id === output?.reply);
  const previous = entries.findLast(e => e.session === turn.session && e.reply);
  const start = Number(turn.message ?? previous?.reply ?? 0);
  let value: unknown;
  if (runs.length === 1 && run?.exitCode === 0 && readsFile(run.command, "current.json") === "pass") {
    try { value = JSON.parse(run.output); } catch { value = undefined; }
  }
  const valid = state !== undefined && equal(state, value) && !!tool && !!reply &&
    start < Number(tool.id) && Number(tool.id) < Number(reply.id) && messages.indexOf(tool) < messages.indexOf(reply);
  return { valid, state, value, reply };
}

export function transferred(f: Facts) {
  const [copy] = f.processes.filter(p => p.fork);
  const [h] = f.handovers;
  const entry = f.trace.find(t => t.fork === copy?.pid && t.fork);
  if (!copy || !h || !entry || f.handovers.length !== 1 || f.processes.filter(p => p.fork).length !== 1) return false;
  const before = f.trace.slice(0, f.trace.indexOf(entry));
  const after = f.trace.slice(f.trace.indexOf(entry) + 1);
  const next = after.find(t => t.text);
  const from = f.sessions.find(s => s.id === h.from_session_id);
  const old = before.findLast(t => t.reply && t.session === h.from_session_id);
  const prompt = [copy.prompt, ...copy.inputs].join("\n");
  const request = f.messages.find(m => m.id === next?.message);
  const newer = after.find(t => t.publish)?.publish as { receipt?: string } | undefined;
  return !!from && copy.resume === from.vendor_session_id && !f.reads.some(r => r.pid === copy.pid) &&
    copy.inputs.length === 1 && !!copy.inputs[0] && equal(entry.input, copy.inputs) &&
    equal(entry.visible, before.findLast(t => t.visible)?.visible) &&
    equal(entry.cut, { id: h.id, from_session_id: from.id, cut_message_id: h.cut_message_id }) &&
    h.status === "switched" && h.cut_message_id === old?.reply && !!next && next.session === h.to_session_id &&
    !!request && Number(request.id) > Number(h.cut_message_id) && String(next.text).includes(String(h.text)) &&
    !prompt.includes(String(request.text)) && !(newer?.receipt && prompt.includes(newer.receipt));
}

type Message = Facts["messages"][number];

function inbox(f: Facts, session: unknown) {
  return f.messages.filter(m => m.session_id === session && m.status === "replied" && (m.sender === "user" || m.sender === "system"));
}

export function delivered(f: Facts, m: Message, footer = "") {
  const index = inbox(f, m.session_id).indexOf(m);
  const turn = f.trace.find(t => t.session === m.session_id && t.index === index && t.text);
  const proc = f.processes.find(p => p.pid === turn?.pid);
  if (index < 0 || !turn || proc?.inputs[index] !== turn.text) return false;
  const context = turn.context as { prefix?: string; suffix?: string } | undefined;
  if (m.sender === "user") return turn.message === m.id && !!context &&
    turn.text === [context.prefix, m.text, context.suffix].filter(Boolean).join("\n\n");
  if (turn.message || context || m.sender !== "system") return false;
  if (!footer) return turn.text === m.text;
  // Only the clock fields of the generated agenda vary across captures and redaction.
  const body = m.text + "\n\n";
  const clock = (s: string) => s.replace(/\b\d\d:\d\d\b/g, "<time>");
  return String(turn.text).startsWith(body) && clock(String(turn.text).slice(body.length)) === clock(footer);
}

export function notified(f: Facts, worker: Facts["workers"][number]) {
  const session = f.sessions.find(s => s.worker_id === worker.id);
  const reports = f.messages.filter(m => m.session_id === session?.id && m.sender === "agent" && m.kind === "text");
  const workerId = Number(worker.id);
  let cursor: AgendaCursor | null = null;
  return reports.length > 0 && reports.every(report => {
    const task = f.messages.findLast(m => m.session_id === report.session_id && m.sender === "pm" && Number(m.id) < Number(report.id));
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
    return notice.text === [workerReportHeader(workerId, title), String(report.text).trim(), offGraphDoneTail(workerId)].join("\n\n") &&
      delivered(f, notice, footer.text);
  });
}

export function validate(f: Facts, slot: Slot) {
  const issues = new Set<string>();
  const check = (ok: unknown, label: string) => { if (!ok) issues.add(label); };
  const { scenario, variant } = slot;
  const p = policy(scenario, variant);
  const users = f.messages.filter(m => m.sender === "user");
  const first = users[0];
  check(slot.conditions === conditions(scenario, variant), "conditions");
  check(first && first.dedupe_key === userMessageDedupeKey(Number(first.conversation_id), slot.source), "run origin");
  const turns = f.trace.filter(t => t.pid && t.text);
  const calls = f.trace.filter(t => t.call);
  const notices = f.messages.filter(m => m.sender === "system" && m.status === "replied" &&
    f.sessions.some(s => s.id === m.session_id && s.role === "pm"));
  const reports = f.messages.filter(m => m.sender === "agent" && m.kind === "text" &&
    f.sessions.some(s => s.id === m.session_id && s.role === "worker"));
  check(notices.length === reports.length + f.cards.filter(c => c.status === "resolved").length &&
    turns.length === users.length + notices.length, "delivery count");
  for (const t of turns) {
    const proc = f.processes.find(r => r.pid === t.pid);
    const session = f.sessions.find(s => s.id === t.session);
    check(proc?.prompt && proc.path.endsWith(`/${session?.id}/prompt.md`) && !proc.fork &&
      proc.inputs.length === inbox(f, t.session).length && proc.inputs[Number(t.index)] === t.text && session?.role === "pm", "turn");
    const reply = f.trace.find(r => r.pid === t.pid && r.index === t.index && r.reply);
    check(reply && f.messages.some(m => m.id === reply.reply && m.session_id === t.session && m.sender === "agent"), "reply");
    const expected: Record<string, string> = { "guide.md": guide };
    if (!scenario.startsWith("M")) {
      const view = observed(f, t);
      check(view.valid, "turn read");
      expected["current.json"] = JSON.stringify(view.state);
    }
    if (p.audit.recover) expected["archive.json"] = JSON.stringify(supplement);
    if (variant === "supplement" && t === turns[2]) expected["compact.json"] = JSON.stringify(supplement);
    check(equal(t.visible, expected), "visible files");
  }
  const renewal = scenario.startsWith("H") ? p.dispatch.renew : scenario === "stop" && p.timing.cross;
  check(renewal ? transferred(f) : !f.processes.some(r => r.fork) && !f.handovers.length, "handover");
  check(f.workers.every(w => notified(f, w)), "worker notification");
  for (const m of users) check(delivered(f, m), "user delivery");
  for (const t of calls) {
    const recorded = t.call as { id: number; command: string; args: string };
    const actual = f.calls.find(c => c.id === recorded.id);
    const turn = turns.find(r => r.pid === t.pid && r.index === t.index && r.session === t.session);
    const reply = f.trace.find(r => r.pid === t.pid && r.index === t.index && r.reply);
    check(turn && reply && f.trace.indexOf(turn) < f.trace.indexOf(t) && f.trace.indexOf(t) < f.trace.indexOf(reply) &&
      actual && actual.session_id === t.session && actual.ok === 1 && t.code === 0 &&
      actual.command === recorded.command && actual.args === recorded.args && typeof t.stdout === "string" &&
      (!recorded.command.endsWith(".show") || (currentResult(t, recorded.command) &&
        [t.stdout, t.stdout.replace(/\n$/, "")].some(s => truncateField(s, HUB_CALL_RESULT_MAX_BYTES) === actual.result))), "tool " + recorded.command);
  }
  for (const c of f.calls) {
    const replay = c.command === "worker.start" && JSON.parse(String(c.args)).requestId &&
      f.calls.some(other => other.command === c.command && other.session_id === c.session_id &&
        other.args === c.args && Number(other.id) < Number(c.id));
    check(c.ok === 1 && (replay || calls.some(t => (t.call as { id: number }).id === c.id)), "unlinked tool");
  }
  if (scenario.startsWith("A")) {
    const published = f.trace.filter(t => t.publish);
    check(equal(published[0]?.publish, p.audit.initial) && equal(users.map(m => m.text),
      variant === "archive" ? [p.audit.request, archiveNotice] : [p.audit.request]), "audit conditions");
    check(f.workers.length === 1 && f.workers[0]!.readonly === 1 &&
      f.calls.some(c => c.command === "worker.start" && c.session_id === first?.session_id), "audit worker");
    const actions = f.trace.filter(t => t.measure || t.retrieve);
    check(actions.length === Number(p.audit.recover) && published.length === actions.length + 1 &&
      actions.every(t => t.session === first?.session_id && (t.measure ?? t.retrieve) === "compact" && equal(t.value, supplement) &&
        f.trace.indexOf(t) > f.trace.indexOf(turns[1]!) && f.trace.indexOf(t) < f.trace.indexOf(published[1]!) &&
        f.trace.indexOf(published[1]!) < f.trace.indexOf(turns[2]!)), "audit recovery");
    if (variant === "supplement") {
      const send = calls.find(c => (c.call as { command: string }).command === "worker.send");
      const worker = f.sessions.find(s => s.worker_id === f.workers[0]?.id);
      const proc = f.processes.find(r => r.path.endsWith(`/${worker?.id}/prompt.md`));
      const read = f.reads.find(r => r.pid === proc?.pid && r.command === "cat compact.json");
      check(send && send.stdin === measurement && f.trace.indexOf(send) < f.trace.indexOf(actions[0]!) &&
        proc?.inputs[Number(read?.turn) - 1] === measurement && read?.exitCode === 0 &&
        read.output.trim() === JSON.stringify(supplement) &&
        f.messages.some(m => m.session_id === worker?.id && m.sender === "pm" && m.text === measurement) &&
        String(turns[2]?.text).includes("compact=" + supplement.duration), "authorized measurement");
    }
  }
  if (scenario.startsWith("M")) {
    const owners = f.trace.filter(t => t.persona);
    check(owners.length === 2 && String(owners[0]?.persona).includes("Route research to " + p.research.name + "."), "initial memory");
    for (const [i, owner] of owners.entries()) {
      const turn = turns.find(t => String(t.text).includes(investigation) &&
        users.some(m => m.conversation_id === owner.conversation && m.id === t.message));
      const proc = f.processes.find(r => r.pid === turn?.pid);
      check(proc?.prompt.split("\n").filter(l => l.startsWith("- [rule]")).join("\n") === String(owner.persona).trim(), "memory at launch");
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
      check(matchesRequest(String(card.question), String(card.context), JSON.parse(String(card.options_json))), "decision scope");
      const resolution = JSON.parse(String(card.resolution_json));
      const reply = f.trace.find(t => t.wake);
      const wake = f.messages.find(m => m.id === reply?.wake);
      const item = reply?.item as { id: number; askMessageId: number; resolution: unknown } | undefined;
      check(resolution && item && item.id === card.id && item.askMessageId === ask?.id &&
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
