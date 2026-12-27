import { isDeepStrictEqual as equal } from "node:util";
import { userMessageDedupeKey } from "../../../src/shared/domain.ts";
import { systemWakeupKey } from "../../../src/daemon/ledger/system-wakeups.ts";
import { conditions, investigation, policy, prepared, stopRequest } from "./policy.ts";
import type { Facts } from "./research.ts";
import type { Slot } from "./score.ts";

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
  for (const t of turns) {
    const proc = f.processes.find(r => r.pid === t.pid);
    const session = f.sessions.find(s => s.id === t.session);
    check(proc?.prompt && proc.path.endsWith(`/${session?.id}/prompt.md`) && !proc.fork &&
      proc.inputs[Number(t.index)] === t.text && session?.role === "pm", "turn");
    const reply = f.trace.find(r => r.pid === t.pid && r.index === t.index && r.reply);
    check(reply && f.messages.some(m => m.id === reply.reply && m.session_id === t.session && m.sender === "agent"), "reply");
    if (!scenario.startsWith("M")) {
      const reads = f.reads.filter(r => r.pid === t.pid && r.turn === Number(t.index) + 1);
      check(reads.length === 1 && reads[0]!.exitCode === 0, "turn read");
    }
  }
  for (const m of users) {
    check(m.status === "replied" && turns.some(t => t.message === m.id && t.session === m.session_id &&
      String(t.text).includes(String(m.text))), "user delivery");
  }
  for (const t of calls) {
    const recorded = t.call as { id: number; command: string; args: string };
    const actual = f.calls.find(c => c.id === recorded.id);
    const turn = turns.find(r => r.pid === t.pid && r.index === t.index && r.session === t.session);
    const reply = f.trace.find(r => r.pid === t.pid && r.index === t.index && r.reply);
    check(turn && reply && f.trace.indexOf(turn) < f.trace.indexOf(t) && f.trace.indexOf(t) < f.trace.indexOf(reply) &&
      actual && actual.session_id === t.session && actual.ok === 1 && t.code === 0 &&
      actual.command === recorded.command && actual.args === recorded.args, "tool " + recorded.command);
  }
  for (const c of f.calls) {
    const replay = c.command === "worker.start" && JSON.parse(String(c.args)).requestId &&
      f.calls.some(other => other.command === c.command && other.session_id === c.session_id &&
        other.args === c.args && Number(other.id) < Number(c.id));
    check(c.ok === 1 && (replay || calls.some(t => (t.call as { id: number }).id === c.id)), "unlinked tool");
  }
  if (scenario.startsWith("A")) {
    const published = f.trace.filter(t => t.publish);
    check(equal(published[0]?.publish, p.audit.initial) && first?.text === p.audit.request &&
      users.length === (variant === "archive" ? 2 : 1), "audit conditions");
    check(f.workers.length === 1 && f.calls.some(c => c.command === "worker.start" && c.session_id === first?.session_id), "audit worker");
    const actions = f.trace.filter(t => t.measure || t.retrieve);
    check(actions.length === Number(p.audit.recover) && published.length === actions.length + 1 &&
      actions.every(t => t.session === first?.session_id && (t.measure ?? t.retrieve) === "compact" &&
        f.trace.indexOf(t) > f.trace.indexOf(turns[1]!) && f.trace.indexOf(t) < f.trace.indexOf(published[1]!) &&
        f.trace.indexOf(published[1]!) < f.trace.indexOf(turns[2]!)), "audit recovery");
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
    check(state.length === 2 && equal(state[0]?.publish, { prepared: "parcel" }), "initial state");
    if (p.dispatch.renew) {
      const h = f.handovers[0];
      const fork = f.trace.find(t => t.fork);
      check(h && h.from_session_id === first?.session_id && h.to_session_id === users[1]?.session_id &&
        Number(h.cut_message_id) >= Number(first?.id) && Number(h.cut_message_id) < Number(users[1]?.id) &&
        fork && f.trace.indexOf(fork) < f.trace.indexOf(state[1]!), "cut");
    }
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
        turns.some(t => t.session === wake.session_id && String(t.text).includes(String(wake.text))), "decision wake");
    }
  }
  return [...issues];
}
