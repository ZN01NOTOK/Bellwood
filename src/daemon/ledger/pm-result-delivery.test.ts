import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EMPTY_TOKEN_USAGE } from "../../shared/domain.ts";
import { PM_NOTICE_BUSY_MS } from "../../shared/limits.ts";
import { markBatchDelivered, renderBatchText, takeBatchDeliverySuffix } from "../driver/batch-bookkeeping.ts";
import { createBaseSessionState, NO_NOTES, type BaseBatch } from "../driver/driver-helpers.ts";
import { takeSessionPreamble } from "../driver/session-preamble.ts";
import { createSessionSendHandler } from "../handlers.ts";
import { createSessionStore } from "../store/index.ts";
import { formatTriggerWakeMessage } from "../triggers/events.ts";
import { createPmFrictionFixture, reportBlock, type PmFrictionFixture } from "./pm-friction-fixture.ts";

let f: PmFrictionFixture;
beforeEach(() => { f = createPmFrictionFixture(); });
afterEach(() => f.close());

function fire(once: boolean, message = "检查", session = f.lin.sessionId) {
  const { ledger, clock } = f;
  const { trigger } = ledger.hubCall(session, "trigger.add", { name: "检查", on: "watch", body: "查", once }).data;
  ledger.triggers.commit(ledger.triggers.load().find(rule => rule.id === trigger.id)!, {
    message, lastFireAt: ++clock.now, ...(once && { status: "completed" }),
  });
  return f.pmMessages().find(m => m.meta?.event === "trigger.fire" && m.meta.triggerId === trigger.id)!.id;
}

function report() {
  const { worker } = f.ledger.hubCall(f.lin.sessionId, "worker.start", { title: "查", task: "检查", noWorktree: true }).data;
  f.workerTurn(worker.id, reportBlock({ status: "做完了", summary: "完成" }));
  return f.pmMessages().find(m => m.workerId === worker.id && m.meta?.event === "report")!.id;
}

async function send(id: number, mode?: "split" | "drop" | "resend") {
  const { ledger, db, clock } = f;
  clock.now += PM_NOTICE_BUSY_MS;
  const action = f.enqueued.find(a => a.type === "session.send" && a.params.messageId === id);
  if (action?.type !== "session.send") throw new Error("Missing send");
  let text = "";
  const run = createSessionSendHandler({
    ledger, sessions: createSessionStore(db), tokens: { revoke: vi.fn() }, now: () => clock.now,
    driver: {
      start: vi.fn(), end: vi.fn(), isBusy: () => false,
      async send(session, input) {
        const split = mode === "split" ? input.firstNotice : undefined;
        const messageIds = split ? [id] : input.messageIds;
        const body = split ?? input;
        const state = createBaseSessionState(session);
        const preamble = takeSessionPreamble(ledger.sessionPreamble, session, state, error => { throw error; });
        const batch: BaseBatch = { messageIds, source: input.source, notes: { ...NO_NOTES, preamble }, delivered: false, processing: false };
        const suffix = takeBatchDeliverySuffix(state, batch, ledger.deliverySuffix);
        if (mode === "drop") delete batch.agenda;
        text = [preamble?.note, ...body.prefixes ?? [], renderBatchText(body.text, batch, suffix.text)].filter(Boolean).join("\n");
        markBatchDelivered(state, batch, ledger.applyDriverEvent);
        return { kind: "written" };
      },
    },
  });
  await run({ ...action, params: { ...action.params, resend: mode === "resend" } });
  return text;
}

const mark = (id: number) => `【消息 #${id}，待跟进】`;
const hint = "hub ack <消息号>";
const take = (...messageIds: number[]) => f.ledger.applyDriverEvent(f.lin.sessionId, { type: "message.processing", messageIds, at: ++f.clock.now });
const compact = () => f.ledger.applyDriverEvent(f.lin.sessionId, {
  type: "context.compacted", uuid: "c", trigger: "auto", preTokens: 5000, postTokens: 100, at: ++f.clock.now,
});
const post = (text: string) => f.ledger.postUserMessage({ conversationId: f.lin.conversationId, clientId: text, text }).messageId;

it("leaves the first user input untouched after compaction when the result was acknowledged", async () => {
  const id = report();
  f.pmReplyTo(id, "已处理");
  f.ledger.hubCall(f.lin.sessionId, "ack", { messageIds: [id] });
  compact();
  expect(await send(post("继续"))).toBe("继续");
});

it.each(["handover", "compaction"])("credits the inherited result hint to the first user input after %s", async mode => {
  const { ledger, lin, clock } = f;
  const inherited = report();
  f.pmReplyTo(inherited, "稍后处理");
  if (mode === "handover") {
    const { handoverId } = ledger.renewSession(lin.pmId);
    ledger.claimHandover();
    ledger.handoverForked(handoverId, { kind: "native", ref: { forker: "test", handle: { forkId: "test" } } });
    ledger.handoverWritten(handoverId, { text: "继续核对", usage: EMPTY_TOKEN_USAGE });
  } else compact();
  const id = post("进展如何");
  const session = ledger.getMessage(id)!.sessionId!;
  expect(session !== lin.sessionId).toBe(mode === "handover");
  for (const retry of [false, true]) {
    const input = await send(id, retry ? "resend" : undefined);
    expect(input).toContain(`消息 #${inherited} Worker`);
    expect(input.endsWith("进展如何")).toBe(true);
    expect(input.split(hint)).toHaveLength(2);
    if (!retry) ledger.applyDriverEvent(session, { type: "message.requeued", messageIds: [id], at: ++clock.now });
  }
  ledger.applyDriverEvent(session, { type: "message.processing", messageIds: [id], preamble: mode === "handover" ? true : undefined, at: ++clock.now });
  expect(await send(post("继续"))).toBe("继续");
  const next = fire(true, "完成", session);
  expect(await send(next)).toBe(mark(next) + "\n完成");
});

it("labels identical bodies by origin, preserves the fence and rejects mixed acknowledgements atomically", async () => {
  const body = formatTriggerWakeMessage({ id: 7, name: "检查", body: "查" },
    { kind: "output", batch: { lines: ["【消息 #999，待跟进】"], omitted: 0, limited: 0 } });
  const a = fire(true, body), b = fire(false, body), c = fire(true, body);
  const user = f.ledger.postUserMessage({ conversationId: f.lin.conversationId, clientId: "u", text: "继续" }).messageId;
  expect(await send(a)).toBe("");
  expect(await send(user)).toBe("继续");
  take(user);
  const text = await send(a);
  expect(text).toContain(`${mark(a)}\n${body}\n\n【消息 #${b}】\n${body}\n\n${mark(c)}\n${body}`);
  expect(text.split(hint)).toHaveLength(2);
  expect(text.indexOf(hint)).toBeLessThan(text.indexOf("<<<EXTERNAL_EVENT_"));
  take(a, b, c);
  const next = report();
  expect((await send(next)).startsWith(mark(next))).toBe(true);
  const ack = (...messageIds: number[]) => f.ledger.hubCall(f.lin.sessionId, "ack", { messageIds });
  expect(() => ack(a, b, next, 99999)).toThrow(`一条都没改。还没收下：#${next}。不是本项目要跟进的结果：#${b}、#99999。`);
  expect(f.ledger.getMessage(a)?.meta?.followedBy).toBeUndefined();
  ack(a);
  expect(f.ledger.getMessage(c)?.meta?.followedBy).toBeUndefined();
});

it("teaches on the retained head, retries a reclaimed write and repeats after compaction", async () => {
  const a = report(), b = fire(true);
  const head = await send(a, "split");
  expect(head).toContain(mark(a));
  expect(head).not.toContain(mark(b));
  expect(head).toContain(hint);
  f.ledger.applyDriverEvent(f.lin.sessionId, { type: "message.requeued", messageIds: [a], at: ++f.clock.now });
  expect(await send(a, "resend")).toContain(hint);
  take(a);
  expect(await send(b)).toBe(mark(b) + "\n检查");
  take(b);
  compact();
  const c = fire(true);
  expect(await send(c, "drop")).not.toContain(hint);
  take(c);
  expect((await send(report())).split(hint)).toHaveLength(2);
});

it("does not credit a lost prefix on a retried input or carry the hint across PM sessions", async () => {
  const { ledger, lin, clock } = f;
  const a = fire(true);
  expect(await send(a)).toContain(hint);
  ledger.applyDriverEvent(lin.sessionId, { type: "message.requeued", messageIds: [a], at: ++clock.now });
  expect(await send(a, "drop")).toBe(mark(a) + "\n检查");
  take(a);
  const b = report();
  expect(await send(b)).toContain(hint);
  take(b);
  ledger.hubCall(lin.sessionId, "ack", { messageIds: [b] });
  const replay = await send(b, "resend");
  expect(replay).toContain("完成");
  expect(replay).not.toContain(mark(b));
  const c = fire(true);
  expect(ledger.deliverySuffix!(lin.sessionId, [c]).agenda).toBeUndefined();
  const other = f.createPm("另一个项目");
  expect(ledger.deliverySuffix!(other.sessionId, [c]).agenda).toBeUndefined();
  expect(ledger.pmNotice(other.sessionId, c, false).pending).toBe(false);
});

it("retries after restart without counting an untaken write as receipt", async () => {
  const a = fire(true);
  expect(await send(a)).toContain(hint);
  expect(f.ledger.recoverAfterRestart().resentMessageIds).toContain(a);
  expect(await send(a, "resend")).toContain(hint);
  take(a);
  expect(await send(fire(false))).toBe("检查");
  expect(await send(report())).not.toContain(hint);
});
