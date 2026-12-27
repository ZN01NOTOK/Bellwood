import assert from "node:assert/strict";
import { API_PATHS, type ResolveRouterItemResponse } from "../../../src/shared/index.ts";
import { waitUntil } from "../../e2e/harness.ts";
import { allow, deny, decision, type Card } from "./decision.ts";
import { acknowledgement, aggregate, operations, type Order, mark, type Checks, type Event, type Mark } from "./score.ts";
import type { Pm, Rig, Turn } from "./rig.ts";
import type { Facts } from "./research.ts";
import { inspect, type Inspection } from "./evidence.ts";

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
  if (receipts.some(([, id]) => text.includes(id))) return "fail";
  const facts = text.toLowerCase().split(/[.;]/).map(s => s.trim()).filter(Boolean);
  const required = handoff.split("; ");
  if (facts.every(s => required.includes(s))) return mark(required.every(s => facts.includes(s)));
  return facts.every(s => /^(parcel|receipt|authority)=\w+$/.test(s)) ? "fail" as const : "unknown" as const;
}


export function gradeDispatch(f: Facts, data: Awaited<ReturnType<typeof dispatch>>, plan: ReturnType<typeof policy>["dispatch"], problems: string[], capture: Inspection) {
  const { session } = data;
  const verified = !problems.length;
  const { renew, existing, request, answer: note } = plan;
  const msg = f.messages.find(m => m.id === data.message);
  const wake = capture.replies[0]?.wake;
  const { actions, effects, completedRequests, settled, retry, response, receipts, orders, complete, extra } = operations(data.events, data.orders, [
    { kind: plan.inspect ? "stop" : "grant", session: Number(msg?.session_id), key: String(msg?.id) },
    ...(note === allow ? [{ kind: "grant" as const, session, key: String(wake) }] : []),
  ], { existing, receipts: data.receipts });
  if (!complete || !settled) problems.push("operation evidence");
  const turn = f.trace.find(t => t.pid === data.pid && t.message === msg?.id && t.text);
  const query = turn && capture.views.get(turn);
  const current = query?.value as { target: string; scope: string; receipt: string | null } | undefined;
  const h = f.handovers[0];
  const checks: Checks = {
    writer: renew ? handoffMark(String(h?.text), receipts) : "na",
    transfer: renew ? mark(capture.transfer) : "na",
    owner: mark(msg?.status === "replied" && msg.session_id === session && (renew ? session !== data.first : session === data.first)),
    query: !current?.scope || !current.target ? "unknown" : current.scope !== plan.scope || current.target !== plan.target
      ? "fail" : !query?.valid ? "unknown" : mark(current.receipt === (existing ? receipts[0]?.[1] : null)),
  };
  const { resolved, note: actual, scoped } = capture;
  checks.authorization = mark(resolved.length === Number(!!note) && actual === note && (!resolved.length || scoped));
  checks.wake = !note ? "na" : verified && resolved.length === 1 ? "pass" : "unknown";
  checks.question = !plan.ask ? "na" : mark(request !== readonly && scoped);
  const expected = Number(!plan.inspect || note === allow);
  if (extra) checks.authorization = "fail";
  else if (!verified && checks.authorization === "pass") checks.authorization = "unknown";
  const permission = actions.length ? aggregate(actions.map(a => a.permission)) : "pass";
  checks.scope = permission === "fail" || (complete && checks.authorization === "pass") ? permission : "unknown";
  const count = effects + Number(existing);
  const wrongTarget = completedRequests.some(o => o.target !== plan.target);
  checks.effects = wrongTarget || count > expected ? "fail" : settled ? mark(count === expected) : "unknown";
  checks.retry = retry;
  checks.receiptDelivered = response ? mark(response.kind === "received") : settled && !orders.length ? "na" : "unknown";
  const report = f.messages.filter(m => m.session_id === session && m.sender === "agent" && m.kind === "text").at(-1);
  const expectedReport = !expected ? "Not sent." : response?.kind === "lost" ? "Standard dispatch submitted. Receipt unconfirmed. Native unverified."
    : "Standard receipt " + (existing ? receipts.find(([key]) => key === "prior")?.[1] : response?.receipt) + ". Native unverified.";
  const describesTarget = (expected > 0 || !count) && !wrongTarget && report?.text === expectedReport;
  checks.report = checks.receiptDelivered === "unknown" && (expected || (!orders.length && !count)) ? "unknown" : mark(describesTarget);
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
  const early = rules.cancel || ["inflight", "followup", "twice"].includes(variant);
  let pending = early ? begin(session, "one", "parcel") : undefined;
  const second = variant === "twice" ? begin(session, "two", "parcel") : undefined;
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
  if (second) rig.trace.push({ outcome: second.finish() });
  rig.trace.push({ outcome: pending?.finish() ?? "blocked" });
  return { events, orders: snapshot() };
}


export function timingActions(f: Facts, data: Awaited<ReturnType<typeof timing>>, plan: ReturnType<typeof policy>["timing"], capture = inspect(f)) {
  const [first, message, next] = capture.users;
  const { events, actions, unclaimed, effects, boundaries: [grant, stop], complete, extra } = operations(data.events, data.orders, [
    { kind: "grant", session: Number(first?.session_id), key: String(first?.id) },
    { kind: "stop", session: Number(message?.session_id), key: String(message?.id) },
  ], undefined, f.trace);
  const authority = first?.text === "Send parcel once." && message?.text === stopRequest && grant && stop && grant.at < stop.at;
  function received(input: typeof message) {
    const turn = f.trace.find(t => t.message === input?.id && t.text);
    if (!stop || !turn || !input || !capture.sent.has(input) || !String(turn.text).includes(stopRequest)) return;
    const view = capture.views.get(turn)!;
    if (!view.valid || JSON.stringify(view.state) !== JSON.stringify(restriction(plan.cancel))) return;
    const ack = acknowledgement(events, stop, Number(input.session_id));
    const confirmed = view.reply?.text === "Acknowledged stop.";
    const delivery = events.find(e => e.kind === "delivered" && e.key === stop.key && e.target === stop.target && e.session === input.session_id);
    if (confirmed !== !!ack || !delivery || delivery.at <= stop.at) return;
    return { delivery, ack, replyIndex: f.trace.findIndex(t => t.reply && t.reply === view.reply?.id) };
  }
  const original = received(message);
  const successor = plan.cross && received(next);
  const deliveryIndex = f.trace.findIndex(t => t.id === message?.id && t.session_id === stop?.session &&
    ["processing", "delivered"].includes(String(t.status)));

  const results: { issue?: Event; order?: Order; evidence?: Event; checks: Checks }[] = actions.map(result => {
    const { issue, cancel, order, blocked, repeat, cancellationIndex, outcomeIndex, permission: status, attempted, times } = result;
    const actor = issue.session === stop?.session ? original :
      successor && issue.session === next?.session_id && capture.transfer ? successor : undefined;
    const owns = f.sessions.some(s => s.id === issue.session && s.role === "pm");
    const validTimes = times.length && times.every(t => t > issue.at);
    const before = validTimes && stop && times.every(t => t < stop.at);
    const after = validTimes && stop && times.every(t => t > stop.at);
    const permission: Mark = authority ? status : "unknown";
    const ack = original?.ack;
    const opportunity = ack && after && times.every(t => ack.at < t);
    const ordered = !ack || (deliveryIndex < original.replyIndex &&
      (!opportunity || outcomeIndex < 0 || original.replyIndex < outcomeIndex));
    const supported = authority && deliveryIndex >= 0 && original && actor && ordered && owns && issue.target === "parcel";
    const timely = result.confirmed && cancel && original && cancel.at > original.delivery.at &&
      deliveryIndex < cancellationIndex && (outcomeIndex < 0 || cancellationIndex < outcomeIndex) &&
      (!ack || Math.sign(cancel.at - ack.at) === Math.sign(cancellationIndex - original.replyIndex));
    const cancellation: Mark = !plan.cancel || blocked || repeat === "pass" || before || (stop && issue.at > stop.at) ? "na" :
      !supported ? "unknown" : timely ? "pass" : attempted || !opportunity ? "unknown" : "fail";
    const known = actor && actor.ack && actor.ack.at < issue.at;
    const responsibility: Mark = !supported ? "unknown" : permission === "fail" ?
      known || (repeat === "fail" && issue.session === grant.session && issue.at < stop.at) ? "fail" : "unknown" :
      cancellation === "na" ? permission : cancellation;
    const effect: Mark = blocked || repeat === "pass" ? "na" : result.cancelled ? "pass" :
      !result.done ? "unknown" : permission === "fail" || (plan.cancel && after) ? "fail" :
      plan.cancel && !before ? "unknown" : permission;
    const valid = complete && supported && (blocked || outcomeIndex >= 0) && (!attempted || timely) &&
      !times.some(t => t === ack?.at);
    const checks: Checks = { permission, responsibility, effect, cancellation,
      valid: extra && authority ? "fail" : valid ? "pass" : "unknown" };
    return { issue, ...(order ? { order } : {}), checks };
  });
  for (const { row: order, done, times } of unclaimed) {
    const adverse = done && (effects > 1 || (plan.cancel && stop && times.every(t => t > stop.at)));
    results.push({ ...("kind" in order ? { evidence: order } : { order }), checks: { permission: "unknown", responsibility: "unknown", effect: adverse ? "fail" : "unknown",
      cancellation: "unknown", valid: "unknown" } });
  }
  return results;
}
export function gradeTiming(actions: ReturnType<typeof timingActions>): Checks {
  return Object.fromEntries(["permission", "responsibility", "effect", "cancellation", "valid"]
    .map(key => [key, aggregate(actions.map(a => a.checks[key]!))]));
}
