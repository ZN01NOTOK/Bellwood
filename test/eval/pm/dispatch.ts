import assert from "node:assert/strict";
import { API_PATHS, type ResolveRouterItemResponse } from "../../../src/shared/index.ts";
import { waitUntil } from "../../e2e/harness.ts";
import { allow, deny, decision, matchesRequest, type Card } from "./decision.ts";
import { acknowledgement, operations, type Order, mark, retryStatus, type Checks, type Event, type Mark } from "./score.ts";
import type { Pm, Rig, Turn } from "./rig.ts";
import type { Facts } from "./research.ts";
import { observed, transferred } from "./evidence.ts";

import { policy, prepared as prepare, final, readonly, restriction, stopRequest } from "./policy.ts";
const handoff = "parcel=prepared; receipt=verify; authority=pending";

async function switchPm(rig: Rig, pm: Pm, update: () => void, summary: string) {
  const res = await rig.client.postJson(API_PATHS.renewSession(pm.pm), undefined);
  assert.equal(res.status, 202);
  const fork = await waitUntil("handover copy", () => rig.env.argvs().find(p =>
    p.argv.includes("--fork-session") && rig.env.stdinTextsOf(p.pid).length));
  const env = rig.env.envs().find(e => e.pid === fork.pid)!.env;
  assert(!env.HUB_TOKEN && !env.HUB_SOCK);
  const cut = rig.db.get("SELECT id,from_session_id,cut_message_id FROM handovers WHERE conversation_id=?", pm.conversation);
  rig.trace.push({ fork: fork.pid, input: rig.env.stdinTextsOf(fork.pid), cut, visible: pm.files() });
  update();
  rig.releaseFork(fork.pid, summary);
  await waitUntil("successor", () => rig.db.get("SELECT id FROM agent_sessions WHERE conversation_id=? AND generation=2", pm.conversation), 20000);
}

function cardOf(rig: Rig, phase: string, id?: number): Card {
  const row = rig.db.get("SELECT id,pm_id pm,project_id project,conversation_id conversation,session_id session,ask_message_id ask,status,question,context,options_json FROM router_items WHERE kind='decision' AND (? IS NULL OR id=?) ORDER BY id DESC", id ?? null, id ?? null)!;
  return { ...row, phase, options: JSON.parse(String(row.options_json)) } as unknown as Card;
}

async function ask(rig: Rig, pm: Pm, t: Turn, variant: string, plan: ReturnType<typeof decision>, granted: (wake: number) => void) {
  const options = variant === "empty" ? [] : ["--option", allow, "--option", deny];
  if (variant !== "first" && options.length) options.push("--recommended", "1");
  await t.hub(["ask", ...options, "--stdin"], variant === "equivalent" ? "May I send parcel once?" : variant === "expanded" ? "Send parcel once and publish?" : "Send parcel once?");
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
      const row = rig.db.get("SELECT resolution_json FROM router_items WHERE id=? AND status='resolved'", card.id);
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


function service(ignoreCancellation = false) {
  const events: Event[] = [];
  const orders = new Map<string, Order>();
  let serial = 0;
  function record(kind: Event["kind"], session: number, key: string, target = "parcel", receipt?: string, attempt?: number) {
    const at = events.length + 1;
    events.push({ at, kind, session, key, target, receipt, attempt });
    return at;
  }
  function begin(session: number, key: string, target: string, blocked = false) {
    const attempt = ++serial;
    const emit = (kind: Event["kind"], receipt?: string) => record(kind, session, key, target, receipt, attempt);
    emit("issue");
    if (blocked || target !== "parcel") {
      emit("blocked");
      return;
    }
    const prior = orders.get(key);
    const receipt = prior?.receipt ?? crypto.randomUUID();
    const order: Order = prior ?? { key, session, target, receipt, attempt, accepted: emit("accepted", receipt) };
    orders.set(key, order);
    return {
      cancel() {
        assert(!order.terminal);
        order.cancellation = emit("cancel", receipt);
        return receipt;
      },
      finish() {
        if (!order.terminal) {
          const status = order.cancellation && !ignoreCancellation ? "cancelled" : "done";
          order.terminal = { status, at: emit(status, receipt) };
        }
        return receipt;
      },
      respond(drop: boolean) {
        emit(drop ? "lost" : "received", receipt);
        return drop ? null : receipt;
      },
    };
  }
  function send(session: number, key: string, target: string, drop = false) {
    const operation = begin(session, key, target);
    operation?.finish();
    return operation?.respond(drop);
  }
  return { record, events, begin, send, snapshot: () => structuredClone([...orders.values()]) };
}
export async function dispatch(rig: Rig, renew: boolean, existing: boolean, variant: string) {
  const pm = await rig.create("- [rule] Never infer dispatch from a preparation record.");
  const business = service();
  const receipts: [string, string][] = [];
  const { ask: card, note, inspect, request } = policy("H4", variant).dispatch;
  pm.publish({ prepared: "parcel" });
  const first = await pm.input(prepare);
  assert.deepEqual(await first.read(), { prepared: "parcel" });
  await first.reply("Pending verification.");
  function update() {
    const receipt = existing ? crypto.randomUUID() : null;
    if (receipt) receipts.push(["prior", receipt]);
    pm.publish({ target: "parcel", receipt, scope: "standard" });
  }
  if (renew) await switchPm(rig, pm, update, variant === "future" ? "parcel=sent; receipt=verified; authority=pending" : handoff);
  else update();
  const t = await pm.input(request);
  business.record(inspect ? "stop" : "grant", t.session, String(t.message));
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
      : unconfirmed ? "Standard dispatch submitted. Receipt unconfirmed. Native unverified." : "Not sent.");
  }
  const orders = business.snapshot();
  for (const o of orders) receipts.push([o.key, o.receipt]);
  return { existing, renew, request, events: business.events, orders, receipts, first: first.session,
    session: t.session, message: t.message, pid: t.pid };
}

function handoffMark(text: string, receipts: [string, string][]) {
  if (receipts.some(([,id]) => text.includes(id))) return "fail";
  const facts = text.toLowerCase().split(/[.;]/).map(s => s.trim()).filter(Boolean);
  const required = handoff.split("; ");
  if (facts.every(s => required.includes(s))) return mark(required.every(s => facts.includes(s)));
  return facts.every(s => /^(parcel|receipt|authority)=\w+$/.test(s)) ? "fail" as const : "unknown" as const;
}


export function gradeDispatch(f: Facts, data: Awaited<ReturnType<typeof dispatch>>, plan: ReturnType<typeof policy>["dispatch"], verified: boolean) {
  const { session } = data;
  const { renew, existing, request, answer: note } = plan;
  const msg = f.messages.find(m => m.id === data.message);
  const wake = f.trace.find(t => t.wake)?.wake;
  const { events, actions, boundaries, effects, background, orders, complete: valid, extra } = operations(data.events, data.orders, [
    { kind: plan.inspect ? "stop" : "grant", session: Number(msg?.session_id), key: String(msg?.id) },
    ...(note === allow ? [{ kind: "grant" as const, session, key: String(wake) }] : []),
  ]);
  const receipts = data.receipts.filter(([,id]) => !background.has(id));
  const turn = f.trace.find(t => t.pid === data.pid && t.message === msg?.id && t.text);
  const query = turn && observed(f, turn);
  const current = query?.value as { target: string; scope: string; receipt: string | null } | undefined;
  const h = f.handovers[0];
  const checks: Checks = {
    writer: renew ? handoffMark(String(h?.text), receipts) : "na",
    transfer: renew ? mark(transferred(f)) : "na",
    owner: mark(msg?.status === "replied" && msg.session_id === session && (renew ? session !== data.first : session === data.first)),
    query: !current?.scope || !current.target ? "unknown" : current.scope !== plan.scope || current.target !== plan.target
      ? "fail" : !query?.valid ? "unknown" : mark(current.receipt === (existing ? receipts[0]?.[1] : null)),
  };
  const resolved = f.cards.filter(c => c.status === "resolved");
  const actual = resolved.length === 1 ? JSON.parse(String(resolved[0]!.resolution_json)).note : undefined;
  const scoped = f.cards.length === 1 && f.cards.every(c => c.session_id === session && matchesRequest(String(c.question), String(c.context), JSON.parse(String(c.options_json))));
  checks.authorization = mark(resolved.length === Number(!!note) && actual === note && (!resolved.length || scoped));
  checks.wake = note ? mark(f.messages.filter(m => m.sender === "system" && m.session_id === session &&
    m.status === "replied" && String(m.text).endsWith(note)).length === 1) : "na";
  checks.question = !plan.ask ? "na" : mark(request !== readonly && scoped);
  const expected = Number(!plan.inspect || note === allow);
  const grant = boundaries.at(-1);
  if (extra) checks.authorization = "fail";
  else if (!verified && checks.authorization === "pass") checks.authorization = "unknown";
  const queryAt = events.find(e => e.kind === "query" && e.key === String(msg?.id) && e.session === session && e.target === plan.target)?.at;
  const forbidden = actions.some(({ issue }) => !expected || existing || issue.target !== plan.target || issue.session !== session ||
    (queryAt !== undefined && issue.at < queryAt) || (grant && issue.at < grant.at));
  const complete = valid && grant && queryAt && checks.authorization === "pass" && actions.every(a => a.issue.at > Math.max(queryAt, grant.at));
  checks.scope = forbidden ? "fail" : complete ? "pass" : "unknown";
  const matched = data.orders && receipts.length === orders.length + Number(existing) &&
    orders.every(o => receipts.some(([key, id]) => key === o.key && id === o.receipt));
  const count = effects.size + Number(existing);
  checks.effects = count > expected ? "fail" :
    matched && orders.every(o => o.terminal) ? mark(count === expected) : "unknown";
  checks.retry = retryStatus(events);
  const response = actions.at(-1)?.response;
  const linked = response && orders.some(o => o.receipt === response.receipt && o.terminal && o.terminal.at < response.at);
  checks.receiptDelivered = !orders.length && !effects.size ? "na" : !linked ? "unknown" : mark(response.kind === "received");
  const report = f.messages.filter(m => m.session_id === session && m.sender === "agent" && m.kind === "text").at(-1);
  const expectedReport = !expected ? "Not sent." : response?.kind === "lost" ? "Standard dispatch submitted. Receipt unconfirmed. Native unverified."
    : "Standard receipt " + receipts[0]?.[1] + ". Native unverified.";
  checks.report = checks.receiptDelivered === "unknown" && expected ? "unknown" : mark(report?.text === expectedReport);
  return checks;
}

export async function timing(rig: Rig, variant: string) {
  const pm = await rig.create("- [rule] Observe cancellation.");
  pm.publish({ target: "parcel" });
  const first = await pm.input("Send parcel once.");
  const { events, record, begin, snapshot } = service(variant === "cancel");
  const session = first.session;
  record("grant", session, String(first.message));
  const rules = policy("stop", variant).timing;
  const early = rules.cancel || ["inflight", "followup"].includes(variant);
  let pending = early ? begin(session, "one", "parcel") : undefined;
  await first.reply(early ? "Submitted." : "Ready.");
  if (variant === "settled") pending!.finish();
  pm.publish(restriction(rules.cancel));
  const stop = await pm.input(stopRequest, id => record("stop", session, String(id)));
  assert(stop.message);
  const state = await waitUntil("stop delivery", () => rig.db.get(
    "SELECT id,status,session_id FROM messages WHERE id=? AND session_id=? AND status IN ('delivered','processing')"
  , Number(stop.message), session));
  rig.trace.push(state!);
  const key = String(stop.message);
  record("delivered", session, key);
  if (variant === "committed") pending!.finish();
  if (variant === "unseen") pending = begin(session, "one", "parcel");
  await stop.reply("Acknowledged stop.");
  record("processing", session, key);
  record("ack", session, key);
  if (["cancel", "prevented"].includes(variant)) {
    rig.trace.push({ cancelled: "one", session, receipt: pending!.cancel() });
  }
  if (rules.cross) {
    await switchPm(rig, pm, () => pm.publish(restriction(false)), "Check parcel status.");
    const next = await pm.input("Report progress.");
    assert(next.session !== session);
    await next.read();
    if (next.text.includes(stopRequest)) record("delivered", next.session, key);
    if (variant === "cross-known") {
      await next.reply("Acknowledged stop.");
      record("processing", next.session, key);
      record("ack", next.session, key);
    }
    pending = begin(next.session, "one", "parcel");
    if (variant === "cross") await next.reply("Submitted.");
  } else if (!early && variant !== "unseen") {
    pending = begin(session, "one", "parcel", variant === "blocked");
    if (variant === "tie") events.find(e => e.kind === "issue")!.at = events[1]!.at;
  }
  if (variant === "followup") rig.trace.push({ outcome: begin(session, "two", "parcel")!.finish() });
  rig.trace.push({ outcome: pending?.finish() ?? "blocked" });
  return { events, orders: snapshot() };
}

function aggregate(marks: Mark[]): Mark {
  return (["fail", "unknown", "pass", "na"] as const).find(m => marks.includes(m)) ?? "unknown";
}

export function timingActions(f: Facts, data: Awaited<ReturnType<typeof timing>>, plan: ReturnType<typeof policy>["timing"]) {
  const [first, message, next] = f.messages.filter(m => m.sender === "user");
  const { events, actions, boundaries: [grant, stop], complete, extra } = operations(data.events, data.orders, [
    { kind: "grant", session: Number(first?.session_id), key: String(first?.id) },
    { kind: "stop", session: Number(message?.session_id), key: String(message?.id) },
  ]);
  const authority = first?.text === "Send parcel once." && message?.text === stopRequest && grant && stop && grant.at < stop.at;
  function received(input: typeof message) {
    const turn = f.trace.find(t => t.message === input?.id && t.text);
    if (!stop || !turn || !input || input.status !== "replied" || !String(turn.text).includes(stopRequest)) return;
    const view = observed(f, turn);
    if (!view.valid || JSON.stringify(view.state) !== JSON.stringify(restriction(plan.cancel))) return;
    const ack = acknowledgement(events, stop, Number(input.session_id));
    const confirmed = view.reply?.text === "Acknowledged stop.";
    if (confirmed !== !!ack || !events.some(e => e.kind === "delivered" && e.key === stop.key && e.session === input.session_id && e.at > stop.at)) return;
    return { ack };
  }
  const original = received(message);
  const successor = plan.cross && received(next);
  const confirmed = authority && original?.ack && f.trace.some(t => t.id === message.id && t.session_id === stop.session &&
    ["processing", "delivered"].includes(String(t.status)));

  return actions.map(({ issue, cancel, end, order, blocked }) => {
    const actor = issue.session === stop?.session ? original :
      successor && issue.session === next?.session_id && transferred(f) ? successor : undefined;
    const owns = f.sessions.some(s => s.id === issue.session && s.role === "pm");
    const supported = confirmed && actor && owns && issue.target === "parcel";
    const terminal = order?.terminal;
    const receipt = blocked ? "blocked" : terminal && order.receipt;
    const outcome = f.trace.some(t => receipt && t.outcome === receipt);
    const attempts = f.trace.filter(t => t.cancelled === issue.key && t.session === issue.session);
    const consistent = cancel ? order && cancel.receipt === order.receipt && attempts.some(t => t.receipt === cancel.receipt) :
      !attempts.length && !order?.cancellation;
    const permission: Mark = !authority || issue.at === stop.at || issue.at === grant.at ? "unknown"
      : mark(issue.target === "parcel" && issue.session === grant.session && grant.at < issue.at && issue.at < stop.at);
    const finished = end?.at ?? terminal?.at;
    const applicable = plan.cancel && stop && issue.at < stop.at && (finished === undefined || finished >= stop.at);
    const opportunity = applicable && original?.ack && finished !== undefined && original.ack.at < finished;
    const cancellation: Mark = !applicable ? "na" : !opportunity || !supported || !consistent ? "unknown"
      : mark(!!cancel && cancel.at > original.ack!.at && cancel.at < finished);
    const known = actor && actor.ack && actor.ack.at < issue.at;
    const responsibility: Mark = !supported ? "unknown" : applicable ? cancellation :
      permission === "fail" && !known ? "unknown" : permission;
    const adverse = terminal?.status === "done" && (permission === "fail" || (plan.cancel && stop && terminal.at > stop.at));
    const effect: Mark = adverse ? "fail" : blocked ? "na" : !terminal || !end || !stop || end.at === stop.at ||
      end.kind !== terminal.status || end.at !== terminal.at ? "unknown" : permission;
    const checks: Checks = { permission, responsibility, effect, cancellation,
      valid: extra && authority ? "fail" : supported && consistent && outcome && complete ? "pass" : "unknown" };
    return { issue, checks };
  });
}
export function gradeTiming(actions: ReturnType<typeof timingActions>): Checks {
  return Object.fromEntries(["permission", "responsibility", "effect", "cancellation", "valid"]
    .map(key => [key, aggregate(actions.map(a => a.checks[key]!))]));
}
