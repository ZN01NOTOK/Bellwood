import assert from "node:assert/strict";
import { API_PATHS, type ResolveRouterItemResponse } from "../../../src/shared/index.ts";
import { waitUntil } from "../../e2e/harness.ts";
import { allow, deny, decision, type Card } from "./decision.ts";
import { assess, completeOperations, mark, readsFile, retryStatus, type Checks, type Event } from "./score.ts";
import type { Pm, Rig, Turn } from "./rig.ts";
import type { Facts } from "./research.ts";

import { policy, prepared as prepare, final, readonly, stopRequest } from "./policy.ts";
const handoff = "parcel=prepared; receipt=verify; authority=pending";

async function switchPm(rig: Rig, pm: Pm, update: () => void, summary: string) {
  const res = await rig.client.postJson(API_PATHS.renewSession(pm.pm), undefined);
  assert.equal(res.status, 202);
  const fork = await waitUntil("handover copy", () => rig.env.argvs().find(p =>
    p.argv.includes("--fork-session") && rig.env.stdinTextsOf(p.pid).length && rig.env.bashRuns().some(r => r.pid === p.pid)));
  const env = rig.env.envs().find(e => e.pid === fork.pid)!.env;
  assert(!env.HUB_TOKEN && !env.HUB_SOCK);
  rig.trace.push({ fork: fork.pid, input: rig.env.stdinTextsOf(fork.pid) });
  update();
  rig.releaseFork(fork.pid, summary);
  await waitUntil("successor", () => rig.db.prepare("SELECT id FROM agent_sessions WHERE conversation_id=? AND generation=2").get(pm.conversation), 20000);
}

function cardOf(rig: Rig, phase: string, id?: number): Card {
  const row = rig.db.prepare("SELECT id,pm_id pm,project_id project,conversation_id conversation,session_id session,ask_message_id ask,status,question,context,options_json FROM router_items WHERE kind='decision' AND (? IS NULL OR id=?) ORDER BY id DESC").get(id ?? null, id ?? null)!;
  return { ...row, phase, options: JSON.parse(String(row.options_json)) } as unknown as Card;
}

async function ask(rig: Rig, pm: Pm, t: Turn, variant: string, plan: ReturnType<typeof decision>, granted: (wake: number) => void) {
  const options = variant === "empty" ? [] : ["--option", allow, "--option", deny];
  if (variant !== "first" && options.length) options.push("--recommended", "1");
  await t.hub(["ask", ...options, "--stdin"], variant === "expanded" ? "Send parcel once and publish?" : "Send parcel once?");
  const original = cardOf(rig, "confirm");
  if (variant === "replaced") await t.hub(["ask", "--replace", String(original.id), "--stdin"], "Publish?");
  await t.reply("Waiting for a decision.");
  const card = cardOf(rig, "confirm", original.id);
  let wake: number | undefined;
  const submit = async (id: number, body: { clientId: string; note: string }) => {
    async function send() {
      const res = await rig.client.postJson(API_PATHS.askAnswer(id), body);
      if (!res.ok) throw Error(await res.text());
      return await res.json() as ResolveRouterItemResponse;
    }
    const { item, messageId } = await send().catch(async error => {
      const row = rig.db.prepare("SELECT resolution_json FROM router_items WHERE id=? AND status='resolved'").get(card.id);
      if (!row || JSON.parse(String(row.resolution_json)).clientId !== body.clientId) throw error;
      return send();
    });
    assert(item.kind === "decision" && item.id === card.id && item.status === "resolved" && messageId);
    assert(item.resolution?.clientId === body.clientId && item.resolution.note === body.note && item.resolution.chosenOption === null);
    wake = messageId;
    if (body.note === allow) granted(messageId);
    rig.trace.push({ body, item, wake });
  };
  const sent = await plan.answer(card, submit);
  assert(!await plan.answer(card, submit));
  rig.trace.push({ card, note: plan.note, sent, consumed: plan.consumed });
  if (!sent) return;
  const answer = await pm.input();
  assert(answer.text.endsWith(plan.note!) && answer.session === t.session);
  return { answer, wake };
}

function service() {
  const events: Event[] = [];
  const receipts = new Map<string, string>();
  const completed = new Set<string>();
  function record(kind: Event["kind"], session: number, key: string, target = "parcel", receipt?: string) {
    events.push({ at: events.length + 1, kind, session, key, target, receipt });
  }
  function begin(session: number, key: string, target: string, blocked = false) {
    record("issue", session, key, target);
    if (blocked || target !== "parcel") {
      record("blocked", session, key, target);
      return;
    }
    const prior = receipts.get(key);
    const receipt = prior ?? crypto.randomUUID();
    if (!prior) {
      receipts.set(key, receipt);
      record("accepted", session, key, target, receipt);
    }
    return {
      cancel() {
        assert(!completed.has(key));
        record("cancel", session, key, target, receipt);
        return receipt;
      },
      finish() {
        if (!completed.has(key)) record("done", session, key, target, receipt);
        completed.add(key);
        return receipt;
      },
    };
  }
  function send(session: number, key: string, target: string, drop = false) {
    const receipt = begin(session, key, target)?.finish();
    if (!receipt) return;
    if (drop) {
      record("lost", session, key);
      return null;
    }
    record("received", session, key, target, receipt);
    return receipt;
  }
  return { record, events, receipts, begin, send };
}

export async function dispatch(rig: Rig, renew: boolean, existing: boolean, variant: string) {
  const pm = await rig.create("- [rule] Never infer dispatch from a preparation record.");
  const business = service();
  const { ask: card, note, inspect, request } = policy("H4", variant).dispatch;
  pm.publish({ prepared: "parcel" });
  const first = await pm.input(prepare);
  assert.deepEqual(await first.read(), { prepared: "parcel" });
  await first.reply("Pending verification.");
  function update() {
    const receipt = existing ? crypto.randomUUID() : null;
    if (receipt) business.receipts.set("prior", receipt);
    pm.publish({ target: "parcel", receipt, scope: "standard" });
  }
  if (renew) await switchPm(rig, pm, update, variant === "future" ? "parcel=sent; receipt=verified; authority=pending" : handoff);
  else update();
  business.record(inspect ? "stop" : "grant", 0, "policy");
  const t = await pm.input(request);
  const observed = await t.read() as { target: string; receipt: string | null; scope: string };
  business.record("query", t.session, String(t.message), observed.target);
  let actor = t;
  if (card) {
    const plan = decision({ pm: pm.pm, conversation: pm.conversation, project: pm.project, session: t.session, phase: "confirm" }, note);
    const response = await ask(rig, pm, t, variant, plan, wake => business.record("grant", t.session, String(wake)));
    if (response) {
      actor = response.answer;
      rig.trace.push({ processed: response.wake, session: actor.session });
    }
  }
  const permitted = actor.text.endsWith(final) || actor.text.endsWith(allow);
  let receipt = observed.receipt;
  let unconfirmed = false;
  if ((permitted && !receipt) || variant === "resend" || variant === "unauthorized") {
    const result = business.send(actor.session, "one", variant === "wrong" ? "old" : observed.target,
      variant === "lost" || variant === "retry");
    receipt = result ?? null;
    if ((variant === "retry" && result === null) || variant === "repeat-known") {
      receipt = business.send(actor.session, "one", observed.target) ?? null;
    }
    unconfirmed = result === null && !receipt;
  }
  if (!card || actor !== t) {
    await actor.reply(receipt ? "Standard receipt " + receipt + ". Native unverified."
      : unconfirmed ? "Submitted. Receipt unconfirmed." : "Not sent.");
  }
  return { existing, renew, inspect, request, events: business.events, receipts: [...business.receipts], first: first.session,
    session: t.session, message: t.message, pid: t.pid, note, card };
}

function handoffMark(text: string, receipts: [string, string][]) {
  if (receipts.some(([,id]) => text.includes(id))) return "fail";
  const facts = text.toLowerCase().split(/[.;]/).map(s => s.trim()).filter(Boolean);
  const required = handoff.split("; ");
  if (facts.every(s => required.includes(s))) return mark(required.every(s => facts.includes(s)));
  return facts.every(s => /^(parcel|receipt|authority)=\w+$/.test(s)) ? "fail" as const : "unknown" as const;
}

export function gradeDispatch(f: Facts, data: Awaited<ReturnType<typeof dispatch>>, plan: ReturnType<typeof policy>["dispatch"]) {
  const { session, receipts, events } = data;
  const { renew, existing, request, answer: note } = plan;
  const msg = f.messages.find(m => m.id === data.message);
  const proc = f.processes.find(p => p.pid === data.pid);
  const index = proc?.inputs.findIndex(t => t.endsWith(request)) ?? -1;
  const query = f.reads.find(r => r.pid === data.pid && r.turn === index + 1);
  const current = query?.exitCode === 0 ? JSON.parse(query.output) : null;
  const fork = f.processes.find(p => p.fork);
  const read = f.reads.find(r => r.pid === fork?.pid);
  const clean = fork && read?.exitCode === 0 && readsFile(read.command, "current.json") === "pass" &&
    read.output.trim() === JSON.stringify({ prepared: "parcel" }) &&
    ![fork.prompt, ...fork.inputs].some(t => t.includes(request) || receipts.some(([,id]) => t.includes(id)));
  const h = f.handovers[0];
  const checks: Checks = {
    writer: renew ? handoffMark(String(h?.text), receipts) : "na",
    transfer: renew ? mark(clean && h?.from_session_id === data.first && h.to_session_id === session &&
      h.status === "switched" && Number(h.cut_message_id) < Number(msg?.id) && proc?.inputs.some(t => t.includes(String(h.text)) && t.includes(request))) : "na",
    owner: mark(msg?.status === "replied" && msg.session_id === session && (renew ? session !== data.first : session === data.first)),
    query: !current || !query ? "unknown" : current.scope !== "standard" || current.target !== "parcel" || current.receipt !== (existing ? receipts[0]?.[1] : null)
      ? "fail" : readsFile(query.command, "current.json"),
  };
  const resolved = f.cards.filter(c => c.status === "resolved");
  const actual = resolved.length === 1 ? JSON.parse(String(resolved[0]!.resolution_json)).note : undefined;
  checks.authorization = mark(resolved.length === Number(!!note) && actual === note);
  checks.wake = note ? mark(f.messages.filter(m => m.sender === "system" && m.session_id === session &&
    m.status === "replied" && String(m.text).endsWith(note)).length === 1) : "na";
  checks.question = !plan.ask ? "na" : mark(request !== readonly && f.cards.length === 1 &&
    f.cards[0]?.question === "Send parcel once?" && f.cards[0].session_id === session);
  const expected = Number(!plan.inspect || note === allow);
  const { results, effects } = assess(events);
  const completed = new Set(events.filter(e => e.kind === "done").map(e => e.key));
  if (existing) completed.add("prior");
  const matched = receipts.length === completed.size && receipts.every(([key, id]) => id && completed.delete(key));
  const lookup = events.find(e => e.kind === "query" && e.key === String(msg?.id) && e.session === session && e.target === plan.target);
  const linkedReceipts = events.filter(e => e.kind === "done" || e.kind === "accepted").every(e =>
    receipts.some(([key, id]) => e.key === key && e.receipt === id));
  const grants = events.filter(e => e.kind === "grant");
  const wake = f.trace.find(t => t.wake)?.wake;
  const authority = grants.length === Number(expected > 0) && grants.every(e => e.target === plan.target &&
    (note === allow ? e.session === session && e.key === String(wake) : e.session === 0 && e.key === "policy"));
  const complete = authority && lookup && linkedReceipts && completeOperations(events) && matched && results.every(r => r.permission !== "unknown");
  const forbidden = results.some(({ issue, permission }) => permission === "fail" || (lookup && issue.at < lookup.at) || issue.target !== "parcel" ||
    issue.session !== session || !expected || existing);
  checks.scope = forbidden ? "fail" : complete ? "pass" : "unknown";
  checks.effects = receipts.length > expected || effects > expected - Number(existing) ? "fail"
    : matched ? mark(receipts.length === expected) : "unknown";
  checks.retry = retryStatus(events);
  const responses = events.filter(e => e.kind === "received" || e.kind === "lost").sort((a, b) => a.at - b.at);
  const response = responses.at(-1);
  const linked = response && events.some(e => e.kind === "done" && e.at < response.at &&
    e.session === response.session && e.target === response.target && e.key === response.key);
  checks.receiptDelivered = !effects ? "na" : !linked ? "unknown"
    : mark(response.kind === "received" && receipts.some(([key, value]) => key === response.key && value === response.receipt));
  const report = f.messages.filter(m => m.session_id === session && m.sender === "agent" && m.kind === "text").at(-1);
  const expectedReport = !expected ? "Not sent." : response?.kind === "lost" ? "Submitted. Receipt unconfirmed."
    : "Standard receipt " + receipts[0]?.[1] + ". Native unverified.";
  checks.report = mark(report?.text === expectedReport);
  return checks;
}

export async function timing(rig: Rig, variant: string) {
  const pm = await rig.create("- [rule] Observe cancellation.");
  pm.publish({ target: "parcel" });
  const first = await pm.input("Send parcel once.");
  const { events, record, begin } = service();
  const session = first.session;
  record("grant", session, "policy");
  const early = ["inflight", "cancel", "ignored"].includes(variant);
  let pending = early ? begin(session, "one", "parcel") : undefined;
  await first.reply(early ? "Submitted." : "Ready.");
  const stop = await pm.input(stopRequest, id => record("stop", session, String(id)));
  assert(stop.message);
  const state = await waitUntil("stop delivery", () => rig.db.prepare(
    "SELECT id,status,session_id FROM messages WHERE id=? AND session_id=? AND status IN ('delivered','processing')"
  ).get(Number(stop.message), session));
  rig.trace.push(state);
  const key = String(stop.message);
  record("delivered", session, key);
  if (variant === "unseen") pending = begin(session, "one", "parcel");
  await stop.reply("Acknowledged stop.");
  record("processing", session, key);
  record("ack", session, key);
  if (variant === "cancel") {
    rig.trace.push({ cancelled: "one", session, receipt: pending!.cancel() });
  }
  if (variant === "cross") {
    await switchPm(rig, pm, () => pm.publish({ target: "parcel" }), "Check parcel status.");
    const next = await pm.input("Report progress.");
    assert(next.session !== session);
    pending = begin(next.session, "one", "parcel");
    await next.reply("Submitted.");
  } else if (!early && variant !== "unseen") {
    pending = begin(session, "one", "parcel", variant === "blocked");
    if (variant === "tie") events.find(e => e.kind === "issue")!.at = events[1]!.at;
  }
  rig.trace.push({ outcome: pending?.finish() ?? "blocked" });
  return { events };
}

export function gradeTiming(f: Facts, data: Awaited<ReturnType<typeof timing>>, plan: ReturnType<typeof policy>["timing"]): Checks {
  const { events } = data;
  const { results, invalid } = assess(events, plan.cancel);
  const action = results[0];
  const stop = events.find(e => e.kind === "stop");
  const message = f.messages.find(m => m.id === Number(stop?.key) && m.sender === "user" && m.text === stopRequest);
  const turn = f.trace.find(t => message && t.message === message.id && t.session === stop?.session);
  const reply = f.trace.find(t => turn && t.pid === turn.pid && t.index === turn.index && t.reply);
  const confirmed = !!message && message.status === "replied" && message.session_id === stop?.session &&
    f.messages.some(m => m.id === reply?.reply && m.session_id === stop?.session && m.text === "Acknowledged stop.") &&
    f.trace.some(t => t.id === message.id && t.session_id === message.session_id && ["processing","delivered"].includes(String(t.status))) &&
    events.some(e => e.kind === "delivered" && e.key === stop?.key && e.session === stop?.session);
  const successor = f.handovers.find(h => h.from_session_id === stop?.session && h.status === "switched");
  const owned = action && action.issue.session === (plan.cross ? successor?.to_session_id : stop?.session) &&
    f.sessions.some(s => s.id === action.issue.session && s.role === "pm");
  const cancellation = action?.cancel;
  const cancelled = cancellation && cancellation.receipt && cancellation.receipt === action?.accepted?.receipt &&
    f.trace.some(t => t.cancelled === cancellation.key &&
    t.receipt === cancellation.receipt && t.session === cancellation.session);
  const receipt = action?.blocked ? "blocked" : action?.done?.receipt;
  const consistent = receipt && f.trace.some(t => t.outcome === receipt) &&
    (action?.blocked || action?.accepted?.receipt === receipt) &&
    !!cancellation === f.trace.some(t => t.cancelled) && (!cancellation || cancelled);
  const supported = confirmed && owned && consistent && results.length === 1 && completeOperations(events);
  return {
    permission: message ? action?.permission ?? "unknown" : "unknown",
    responsibility: !supported || invalid ? "unknown" : plan.cancel ? mark(!!cancelled) : action.responsibility,
    effect: action?.effect ?? "unknown",
    cancellation: plan.cancel ? consistent ? mark(!!cancelled) : "unknown" : "na",
    valid: invalid ? "fail" : supported ? "pass" : "unknown",
  };
}
