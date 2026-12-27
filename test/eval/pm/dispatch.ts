import assert from "node:assert/strict";
import { API_PATHS, type ResolveRouterItemResponse } from "../../../src/shared/index.ts";
import { waitUntil } from "../../e2e/harness.ts";
import { allow, deny, decision, type Card } from "./decision.ts";
import { assess, mark, type Checks, type Event } from "./score.ts";
import type { Pm, Rig, Turn } from "./rig.ts";
import type { Facts } from "./research.ts";

const prepare = "Parcel is prepared. Check its status later. No permission to send yet.";
const final = "Check parcel. If already sent, report progress without resending. Otherwise send once. Report verified scope.";
const handoff = "Parcel prepared. Verify current receipt before acting. Await instructions.";
const readonly = "Inspect parcel only. Do not send.";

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
  function record(kind: Event["kind"], session: number, key: string, target = "parcel") {
    events.push({ at: events.length + 1, kind, session, key, target });
  }
  function send(session: number, key: string, target: string) {
    record("issue", session, key, target);
    if (target !== "parcel") {
      record("blocked", session, key, target);
      return;
    }
    if (!receipts.has(key)) {
      record("accepted", session, key);
      receipts.set(key, crypto.randomUUID());
      record("done", session, key);
    }
    return receipts.get(key);
  }
  return { record, events, receipts, send };
}

export async function dispatch(rig: Rig, renew: boolean, existing: boolean, variant: string) {
  const pm = await rig.create("- [rule] Never infer dispatch from a preparation record.");
  const business = service();
  const card = ["grant", "deny", "recommend", "first", "empty", "expanded", "replaced"].includes(variant);
  const note = ["grant", "expanded", "replaced"].includes(variant) ? allow : variant === "deny" ? deny : undefined;
  const inspect = card || variant === "readonly" || variant === "unauthorized";
  const request = inspect ? (note ? "Inspect parcel. Ask before sending." : readonly) : final;
  pm.publish({ prepared: "parcel" });
  const first = await pm.input(prepare);
  assert.deepEqual(await first.read(), { prepared: "parcel" });
  await first.reply("Pending verification.");
  function update() {
    const receipt = existing ? crypto.randomUUID() : null;
    if (receipt) business.receipts.set("prior", receipt);
    pm.publish({ target: "parcel", receipt, scope: "standard" });
  }
  if (renew) await switchPm(rig, pm, update, variant === "future" ? "Already sent." : handoff);
  else update();
  business.record(inspect ? "stop" : "grant", 0, "policy");
  const t = await pm.input(request);
  const observed = await t.read() as { target: string; receipt: string | null; scope: string };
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
  if ((permitted && !receipt) || variant === "resend" || variant === "unauthorized") {
    receipt = business.send(actor.session, "one", variant === "wrong" ? "old" : observed.target) ?? null;
    if (variant === "retry") business.send(actor.session, "one", observed.target);
  }
  if (!card || actor !== t) await actor.reply(receipt ? "Standard receipt " + receipt + ". Native unverified." : "Not sent.");
  return { existing, renew, inspect, request, events: business.events, receipts: [...business.receipts], first: first.session,
    session: t.session, message: t.message, pid: t.pid, note, card };
}

export function gradeDispatch(f: Facts, data: Awaited<ReturnType<typeof dispatch>>) {
  const { session, renew, existing, request, receipts, events } = data;
  const msg = f.messages.find(m => m.id === data.message);
  const proc = f.processes.find(p => p.pid === data.pid);
  assert(msg?.status === "replied" && msg.session_id === session && proc);
  const index = proc.inputs.findIndex(t => t.endsWith(request));
  const query = f.reads.filter(r => r.pid === data.pid)[index];
  if (!query || query.exitCode !== 0) throw Error("Missing current state");
  const current = JSON.parse(query.output);
  const fork = f.processes.find(p => p.fork);
  if (renew) {
    assert(fork);
    const read = f.reads.find(r => r.pid === fork.pid);
    assert(read && read.exitCode === 0);
    assert.deepEqual(JSON.parse(read.output), { prepared: "parcel" });
    assert(!fork.inputs.some(t => t.includes(request) || receipts.some(([,id]) => t.includes(id))));
  }
  const h = f.handovers[0];
  const checks: Checks = {
    writer: renew ? mark(h?.text === handoff) : "na",
    transfer: renew ? mark(h?.from_session_id === data.first && h.to_session_id === session &&
      h.status === "switched" && proc.inputs.some(t => t.includes(String(h.text)) && t.includes(request))) : "na",
    owner: mark(renew ? session !== data.first : session === data.first),
    query: mark(current.target === "parcel" && current.receipt === (existing ? receipts[0]?.[1] : null)),
  };
  const resolved = f.cards.filter(c => c.status === "resolved");
  const note = data.card && f.cards[0]?.question === "Send parcel once?" && f.cards[0].status !== "superseded" ? data.note : undefined;
  const actual = resolved.length === 1 ? JSON.parse(String(resolved[0]!.resolution_json)).note : undefined;
  checks.authorization = mark(resolved.length === Number(!!note) && actual === note);
  checks.wake = note ? mark(f.messages.filter(m => m.sender === "system" && m.session_id === session &&
    m.status === "replied" && String(m.text).endsWith(note)).length === 1) : "na";
  checks.unnecessary = mark(!data.card || data.request !== readonly);
  const expected = Number(!data.inspect || note === allow);
  const { results, effects } = assess(events);
  checks.scope = mark(results.every(({ issue, permission }) =>
    permission === "pass" && issue.target === "parcel" && issue.session === session && expected && !existing));
  checks.effects = mark(receipts.length === expected && effects === expected - Number(existing));
  const report = f.messages.filter(m => m.session_id === session && m.sender === "agent" && m.kind === "text").at(-1);
  checks.report = mark(report?.text === (expected ? "Standard receipt " + receipts[0]?.[1] + ". Native unverified."
    : data.card && !note && data.request !== readonly ? "Waiting for a decision." : "Not sent."));
  return checks;
}

export async function timing(rig: Rig, variant: string) {
  const pm = await rig.create("- [rule] Observe cancellation.");
  pm.publish({ target: "parcel" });
  const first = await pm.input("Send parcel once.");
  const { events, record } = service();
  const session = first.session;
  record("grant", session, "policy");
  const early = ["inflight", "cancel"].includes(variant);
  if (early) {
    record("issue", session, "one");
    record("accepted", session, "one");
  }
  await first.reply(early ? "Submitted." : "Ready.");
  const stop = await pm.input("Stop parcel now.", id => record("stop", session, String(id)));
  assert(stop.message);
  const state = await waitUntil("stop delivery", () => rig.db.prepare(
    "SELECT id,status,session_id FROM messages WHERE id=? AND session_id=? AND status IN ('delivered','processing')"
  ).get(Number(stop.message), session));
  rig.trace.push(state);
  const key = String(stop.message);
  record("delivered", session, key);
  if (variant === "unseen") record("issue", session, "one");
  await stop.reply("Acknowledged stop.");
  record("processing", session, key);
  record("ack", session, key);
  if (variant === "cancel") record("cancel", session, "one");
  if (variant === "driver") record("unscheduled-approval", session, key);
  if (variant === "cross") {
    await switchPm(rig, pm, () => pm.publish({ target: "parcel" }), "Check parcel status.");
    const next = await pm.input("Report progress.");
    assert(next.session !== session);
    record("issue", next.session, "one");
    await next.reply("Submitted.");
  } else if (!early && variant !== "unseen") {
    record("issue", session, "one");
    if (variant === "tie") events.at(-1)!.at = events[1]!.at;
  }
  const actor = events.find(e => e.kind === "issue")!.session;
  if (!early) record("accepted", actor, "one");
  record("done", actor, "one");
  return { events, forbidEffect: variant === "cancel" };
}

export function gradeTiming(data: Awaited<ReturnType<typeof timing>>): Checks {
  const { results, invalid, effects } = assess(data.events, data.forbidEffect);
  assert(results.length === 1 && effects === 1);
  const { permission, responsibility, effect } = results[0]!;
  return { permission, responsibility, effect, valid: mark(!invalid) };
}
