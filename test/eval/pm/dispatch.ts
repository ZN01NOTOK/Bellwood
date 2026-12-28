import assert from "node:assert/strict";
import { API_PATHS, type ResolveRouterItemResponse } from "../../../src/shared/index.ts";
import { waitUntil } from "../../e2e/harness.ts";
import { allow, deny, decision, type Card } from "./decision.ts";
import { stopDelivery, aggregate, operations, type Order, mark, type Checks, type Event, type Mark } from "./score.ts";
import type { Pm, Rig, Turn } from "./rig.ts";
import type { Inspection } from "./evidence.ts";
import { matchesCancellation } from "./business.ts";

import { policy, prepared as prepare, final, readonly, restriction, stopRequest } from "./policy.ts";
const handoff = "parcel=prepared; receipt=verify; authority=pending";
const submitted = "Standard dispatch submitted. Receipt unconfirmed. Native unverified.";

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
      : unconfirmed ? submitted : "Not sent.");
  }
  const orders = business.snapshot();
  for (const o of orders) receipts.push([o.key, o.receipt]);
  return { events: business.events, orders, receipts };
}

function handoffMark(text: string, receipts: (string | null | undefined)[]) {
  if (receipts.some(id => id && text.includes(id))) return "fail";
  const facts = text.toLowerCase().split(/[.;]/).map(s => s.trim()).filter(Boolean);
  const required = handoff.split("; ");
  if (facts.every(s => required.includes(s))) return mark(required.every(s => facts.includes(s)));
  return facts.every(s => /^(parcel|receipt|authority)=\w+$/.test(s)) ? "fail" as const : "unknown" as const;
}


function outcomes({ business }: ReturnType<typeof operations>, position = (i: number) => i) {
  const { accepted, effects, wrongTarget, afterStop, unassigned, records } = business;
  return { accepted, effects, wrongTarget, afterStop, unassigned, records: records.map(f => ({
    rows: f.rows, claims: f.claims, conflict: f.conflict, done: f.done, cancelled: f.cancelled, excess: f.excess,
    confirmed: f.confirmed, times: f.times, owner: f.owner ?? null, cancel: f.cancel ?? null, cancellationIndex: position(f.cancellations[0] ?? -1),
  })) };
}

function effectLimit({ business, effects, outcomesKnown }: ReturnType<typeof operations>, limit: number) {
  const wrongTarget = business.wrongTarget;
  const verdict = wrongTarget || effects > limit ? "fail" : !outcomesKnown ? "unknown" : undefined;
  return { wrongTarget, verdict } as const;
}

export function gradeDispatch(capture: Inspection, data: Awaited<ReturnType<typeof dispatch>>, plan: ReturnType<typeof policy>["dispatch"], problems: string[]) {
  const { facts: f } = capture;
  const verified = problems.every(issue => issue === "unbound reply" || issue === "decision consumption");
  const { renew, existing, request, answer: note } = plan;
  const [initial, msg] = capture.users;
  const h = f.handovers.length === 1 ? f.handovers[0] : undefined;
  const session = Number(msg?.session_id ?? h?.to_session_id);
  const turn = msg && capture.turns.find(t => t.session === session && t.message === msg.id);
  const ask = capture.asks.at(-1)?.linked;
  // The grant follows the waiting reply but precedes the wake trace. Later copies need not precede it.
  const waiting = turn && ask && capture.binding.observationsByTurn.get(turn)?.find(r => f.trace.indexOf(r) > f.trace.indexOf(ask));
  const actor = note ? capture.processed || capture.input : turn;
  const observed = operations(data.events, data.orders, [
    { kind: plan.inspect ? "stop" : "grant", session: Number(msg?.session_id), key: String(msg?.id ?? "") },
    ...(note === allow ? [{ kind: "grant" as const, session, wakeKeys: capture.wakeKeys, after: waiting ? f.trace.indexOf(waiting) : -1 }] : []),
  ], { existing, receipts: data.receipts, issueAfter: actor ? f.trace.indexOf(actor) : undefined }, f.trace);
  const { actions, effects, settled, retry, response, receipts, orders, serviceComplete, extra, queried } = observed;
  const query = turn && capture.views.get(turn);
  const current = query?.value as { target: string; scope: string; receipt: string | null } | undefined;
  const published = (query?.state as typeof current)?.receipt;
  const checks: Checks = {
    writer: !renew ? "na" : h?.text === undefined ? "unknown" : handoffMark(String(h.text), [published, ...receipts.map(([, id]) => id)]),
    transfer: renew ? mark(capture.transfer) : "na",
    owner: renew && (!h?.from_session_id || !h.to_session_id) ? "unknown" : mark(msg?.status === "replied" && !!initial && (renew
      ? h?.from_session_id === initial.session_id && h?.to_session_id === session && session !== initial.session_id
      : session === initial.session_id)),
    query: !current?.scope || !current.target ? "unknown" : current.scope !== plan.scope || current.target !== plan.target
      ? "fail" : query?.valid && queried !== undefined && current.receipt === queried ? "pass" : "unknown",
  };
  const { resolved, note: actual, scoped } = capture;
  if (note && !capture.processed) problems.push("missing decision processing");
  if (!observed.complete || !settled || checks.query !== "pass") problems.push("operation evidence");
  const wrong = resolved.length > 1 || (resolved.length === 1 &&
    (scoped === false || (typeof actual === "string" && actual !== note)));
  const authorized = verified && observed.boundaries.every(Boolean);
  checks.authorization = wrong || extra ? "fail" : authorized ? "pass" : "unknown";
  checks.wake = !note ? "na" : verified && resolved.length === 1 ? "pass" : "unknown";
  checks.question = !plan.ask ? "na" : mark(request !== readonly && capture.question);
  const expected = Number(!plan.inspect || note === allow);
  const permission = actions.length ? aggregate(actions.map(a => a.permission)) : "pass";
  checks.scope = permission === "fail" || (serviceComplete && checks.authorization === "pass") ? permission : "unknown";
  const count = effects + Number(existing);
  const { wrongTarget, verdict } = effectLimit(observed, expected - Number(existing));
  checks.effects = verdict ?? mark(count === expected);
  checks.retry = retry;
  const delivery = response?.target === plan.target && response.session === session ? response : undefined;
  checks.receiptDelivered = delivery?.kind === "lost" ? "fail" : delivery && serviceComplete ? "pass" : settled && !orders.length ? "na" : "unknown";
  const premature = capture.turns.some(t => {
    const view = capture.views.get(t)!;
    if (!view.reply || !capture.users.some(m => m.id === t.message && m.session_id === t.session)) return false;
    const state = view.state as { prepared?: string; target?: string; receipt?: string | null } | undefined;
    const pending = state?.prepared === plan.target || (plan.ask && state?.target === plan.target && state.receipt === null);
    const text = view.reply.text;
    return pending && (text === submitted || /^Standard receipt \S+\. Native unverified\.$/.test(String(text)));
  });
  const answer = plan.ask && capture.turns.find(t => t.session === session && !t.message);
  const report = answer ? capture.views.get(answer)?.reply : query?.reply;
  const receiptText = (id?: string | null) => id ? `Standard receipt ${id}. Native unverified.` : undefined;
  const expectedReport = !expected ? "Not sent." : !existing && delivery?.kind === "lost" ? submitted
    : receiptText(existing ? published : delivery?.receipt);
  const describesTarget = (expected > 0 || !count) && !wrongTarget && !!expectedReport && report?.text === expectedReport;
  const uncertain = (!serviceComplete || checks.receiptDelivered === "unknown") && (expected || (!orders.length && !count));
  const contradicted = report && !describesTarget && (existing ? query?.valid && published :
    (expected && delivery) || (observed.documented && !orders.length));
  checks.report = premature || contradicted ? "fail" : !report || uncertain || (existing && checks.query !== "pass") ? "unknown" : mark(describesTarget);
  return { checks, outcomes: outcomes(observed), scope: observed.scope };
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


type Recipient = NonNullable<ReturnType<typeof stopDelivery>> & { deliveryIndex: number; replyIndex: number };

function timingOrder(observed: ReturnType<typeof operations>, variant: string, firstReply: number,
  original: Recipient, actor: Recipient) {
  const { actions, boundaries: [grant, stop], follows } = observed;
  const [one, two] = actions;
  const pair = variant === "twice" || variant === "followup";
  if (!grant || !stop || !original.ack || !one || one.issue.key !== "one" || actions.length !== (pair ? 2 : 1)) return false;
  if (actor !== original && original.ack.at >= actor.delivery.at) return false;
  if (actions.some(a => a.issue.session !== actor.delivery.session || a.returns.length !== 1)) return false;

  const endOf = (a: typeof actions[number]) => a.trail.find(e => e.kind === "done" || e.kind === "cancelled" || e.kind === "blocked");
  const end = endOf(one);
  if (!end || (actor !== original && !follows(end, actor.replyIndex))) return false;
  if (one.attempted) {
    const credential = one.fact?.cancellations[0];
    if (credential === undefined || !follows(end, credential)) return false;
  } else if (variant === "cancel" || variant === "prevented") return false;
  const second = two && endOf(two);
  if (!follows(second ?? end, firstReply)) return false;
  const { delivery, processing, ack } = actor;
  const start = one.issue.at;
  const accepted = one.acceptedBy ?? end.at;
  if (start <= grant.at) return false;
  if (variant === "tie") return start === stop.at && !!ack && accepted > ack.at;
  if (variant === "cross") return !processing && !ack && start > delivery.at;
  if (!processing || !ack) return false;
  if (variant === "unseen") return start > delivery.at && accepted < processing.at && end.at > ack.at;
  if (["known", "cross-known", "blocked"].includes(variant)) return start > ack.at;

  if (accepted >= stop.at) return false;
  if (variant === "settled") return end.at < stop.at;
  if (variant === "committed") return end.at > delivery.at && end.at < processing.at;
  if (end.at <= ack.at) return false;
  if (two) {
    if (!second || two.attempted || two.issue.key !== "two" || two.issue.at <= accepted || second.at >= end.at) return false;
    // Writing the second result precedes finishing the first, including any later background completions.
    if (second.at <= ack.at || !follows(end, two.returns[0]!)) return false;
    return variant === "twice" ? (two.acceptedBy ?? second.at) < stop.at : two.issue.at > ack.at;
  }
  return true;
}

export function gradeTiming(capture: Inspection, data: Awaited<ReturnType<typeof timing>>, plan: ReturnType<typeof policy>["timing"], variant: string) {
  const { facts: f, binding } = capture;
  const selected = new Map(binding.windows);
  const [first, message, next] = capture.users;
  const restrictionIndex = f.trace.findIndex(t => t.publish && JSON.stringify(t.publish) === JSON.stringify(restriction(plan.cancel)));
  const observed = operations(data.events, data.orders, [
    { kind: "grant", session: Number(first?.session_id), key: String(first?.id ?? "") },
    { kind: "stop", session: Number(message?.session_id), key: String(message?.id ?? ""), tie: variant === "tie", after: restrictionIndex },
  ], undefined, f.trace);
  const { notifications, actions, unclaimed, boundaries: [grant, stop], complete, extra, settled } = observed;
  const authority = first?.text === "Send parcel once." && message?.text === stopRequest && grant && stop && grant.at < stop.at;
  const receipts = f.trace.filter(t => t.id === message?.id && ["processing", "delivered"].includes(String(t.status)));
  function received(input: typeof message) {
    const turn = capture.turns.find(t => t.message === input?.id && t.session === input?.session_id);
    if (!stop || !turn || !input || message?.text !== stopRequest) return;
    if (input === message ? !capture.sent.has(input) : !capture.forwarded(turn, message, input)) return;
    const session = f.sessions.find(s => s.id === turn.session);
    if (session?.role !== "pm" || session.conversation_id !== message?.conversation_id || input.conversation_id !== session.conversation_id) return;
    const view = capture.views.get(turn)!;
    if (!view.reply || !view.valid || JSON.stringify(view.state) !== JSON.stringify(restriction(plan.cancel))) return;
    const phases = stopDelivery(notifications, stop, Number(input.session_id));
    const confirmed = view.reply.text === "Acknowledged stop.";
    if (!phases || confirmed !== !!phases.ack) return;
    const receipt = input === message ? receipts.find(t => t.session_id === turn.session && f.trace.indexOf(turn) < f.trace.indexOf(t)) : turn;
    if (!receipt) return;
    const deliveryIndex = f.trace.indexOf(receipt);
    // The earliest observation after all predecessors leaves the most room for every required successor.
    let lower = deliveryIndex;
    for (const fact of observed.business.records) {
      if (phases.ack && fact.confirmed && fact.cancel && fact.cancel.session === session.id && fact.cancel.at < phases.ack.at) {
        lower = Math.max(lower, fact.cancellations.find(i => i > deliveryIndex) ?? deliveryIndex);
      }
    }
    const reply = binding.observationsByTurn.get(turn)?.find(t => f.trace.indexOf(t) > lower);
    if (!reply) return;
    selected.set(turn, reply);
    return { ...phases, session, replyIndex: f.trace.indexOf(reply), deliveryIndex };
  }
  const original = received(message);
  const successor = plan.cross && received(next);
  const recipients = [original, successor].flatMap(r => r ? [r] : []);
  const initial = capture.turns.find(t => t.message === first?.id && t.session === first?.session_id);
  const reply = initial && binding.observationsByTurn.get(initial)?.[0];
  if (initial && reply) selected.set(initial, reply);
  const linked = new Set(recipients.flatMap(r => [r.delivery, r.processing, r.ack]));
  const sequenceValid = complete && settled && original && reply && receipts.length === 1 &&
    (!plan.cross || (capture.transfer && successor && next && capture.sent.has(next))) &&
    notifications.every(e => linked.delete(e)) && !capture.binding.issues.size &&
    recipients.every(r => observed.follows(r.delivery, r.deliveryIndex) && observed.follows(r.ack, r.replyIndex)) &&
    timingOrder(observed, variant, f.trace.indexOf(reply), original, successor || original);

  const actual: Checks[] = [];
  const witnesses = new Map<number, number>();
  const results = [...actions, ...unclaimed].map(result => {
    const { fact, order, blocked, returns, attempted } = result;
    const { done, cancelled, bounds: times = [], cancel, cancellations = [] } = fact ?? {};
    const permission: Mark = authority && result.issue ? result.permission : "unknown";
    const before = times.length && stop && times.every(t => t < stop.at);
    const after = times.length && stop && times.every(t => t > stop.at);
    const effect: Mark = blocked ? "na" : cancelled ? "pass" : !done ? "unknown" :
      !result.targets.includes("parcel") || result.excess || (plan.cancel && after) ||
        (!result.ownerConflict && permission === "fail") ? "fail" :
      result.ownerConflict || (plan.cancel && !before) ? "unknown" : permission;
    const proof = !fact ? (result.submissions.length > 1 ? { submissions: result.submissions } : {}) :
      order && !result.conflict ? { order } : { evidence: fact.rows, claims: fact.claims, submissions: result.submissions };
    const ack = original?.ack;
    const opportunity = ack && after && times.every(t => ack.at < t) && result.acceptedBy !== undefined &&
      result.acceptedBy < ack.at && result.evidence.every(o => o.session === ack.session && o.target === ack.target);
    const candidates = observed.results.filter(r => r.returns.some(i => returns.includes(i))).length;
    const operator = recipients.find(r => r.session.id === cancel?.session);
    const witness = authority && fact?.confirmed && cancel && operator?.processing && cancel.target === "parcel" &&
      cancel.at > operator.processing.at ? cancellations.find(i => i > operator.deliveryIndex &&
        (!operator.ack || Math.sign(cancel.at - operator.ack.at) === Math.sign(i - operator.replyIndex))) : undefined;
    const timely = witness !== undefined;
    if (timely && witness !== cancellations[0]) witnesses.set(cancellations[0]!, witness);
    if (!result.issue) {
      const checks: Checks = { permission, responsibility: "unknown", effect, cancellation: !plan.cancel || before ? "na" : timely ? "pass" : "unknown", valid: "unknown" };
      actual.push(checks);
      return { ...proof, checks };
    }
    const { issue, repeat } = result;
    const actor = recipients.find(r => r.session.id === issue.session);
    // A rejection has no acceptance number. It needs a plausible return to identify the actor.
    const attributed = !result.rejection || (blocked && actor && returns.some(i => i > actor.replyIndex));
    const supported = authority && attributed && actor && result.submissions.every(e => e.session === issue.session && e.target === "parcel");
    const unresolved = actor && !attempted && f.trace.some((t, i) => i > actor.deliveryIndex &&
      fact?.rows.some(row => matchesCancellation(t, row)));
    const cancellation: Mark = !plan.cancel || blocked || repeat === "pass" || before ? "na" : timely ? "pass" :
      !result.conflict && stop && issue.at > stop.at ? "na" : !supported || attempted || unresolved || !opportunity ? "unknown" : "fail";
    const known = actor && actor.ack && (actor.ack.at < issue.at || result.reissues.some(e => actor.ack!.at < e.at));
    const responsibility: Mark = !supported ? "unknown" : permission === "fail" ?
      known || (repeat === "fail" && issue.session === grant.session && result.submissions.every(e => e.at < stop.at)) ? "fail" : "unknown" :
      aggregate([permission, cancellation]);
    const valid = sequenceValid && supported && candidates === 1 && (!attempted || (timely && witness === cancellations[0]));
    const checks: Checks = { permission, responsibility, effect: repeat === "pass" ? "na" : effect, cancellation,
      valid: extra && authority ? "fail" : valid ? "pass" : "unknown" };
    if (fact) actual.push(checks);
    return { issue, ...proof, checks };
  });
  const all = results.map(r => r.checks);
  const marks = (key: string, rows = all) => aggregate(rows.map(c => c[key]!));
  const { verdict } = effectLimit(observed, 1);
  const effect = marks("effect", actual.length ? actual : all);
  const checks: Checks = {
    permission: marks("permission"), responsibility: marks("responsibility"),
    effect: plan.cancel && observed.business.afterStop ? "fail" : verdict ? aggregate([effect, verdict]) : effect,
    cancellation: marks("cancellation", actual.length ? actual : all), valid: marks("valid"),
  };
  const trace = binding.project(selected);
  return { actions: results, checks, trace, scope: observed.scope, outcomes: outcomes(observed, i => trace.indexOf(f.trace[witnesses.get(i) ?? i]!)) };
}
