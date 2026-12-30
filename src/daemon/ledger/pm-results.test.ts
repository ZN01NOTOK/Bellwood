import { PM_RESULTS_PAGE_MAX, TRIGGERS_RETAIN_MS } from "../../shared/limits.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createPmFrictionFixture, reportBlock, type PmFrictionFixture } from "./pm-friction-fixture.ts";

let f: PmFrictionFixture;
beforeEach(() => { f = createPmFrictionFixture(); });
afterEach(() => f.close());

function report() {
  const workerId = f.ledger.hubCall(f.lin.sessionId, "worker.start", { title: "核对", task: "检查", noWorktree: true }).data.worker.id;
  f.workerTurn(workerId, reportBlock({ status: "有问题", summary: "风险" }));
  const id = f.pmMessages().find(m => m.workerId === workerId && m.meta?.event === "report")!.id;
  return { workerId, id };
}
const post = (text: string) => f.ledger.postUserMessage({ conversationId: f.lin.conversationId, clientId: text, text }).messageId;
const take = (...messageIds: number[]) => {
  f.ledger.applyDriverEvent(f.lin.sessionId, { type: "message.delivered", messageIds, at: ++f.clock.now });
  f.ledger.applyDriverEvent(f.lin.sessionId, { type: "message.processing", messageIds, at: ++f.clock.now });
  return f.db.get<{ id: number }>("SELECT id FROM turns WHERE session_id=? AND status='running'", f.lin.sessionId)!.id;
};
const status = () => f.ledger.hubCall(f.lin.sessionId, "status", {}).text;
const end = (workerId: number, turnId: number) => f.ledger.hubCall(f.lin.sessionId, "worker.end", { workerId, turnId });

it("shows just the pending card once and adds nothing to the next ten user messages", () => {
  report();
  const { messageId, item } = f.ledger.hubCall(f.lin.sessionId, "ask", { text: "选择方案", options: ["A", "B"] }).data;
  const first = post("Start");
  const suffix = f.ledger.deliverySuffix!(f.lin.sessionId, [first]);
  expect(suffix.agenda?.askHints).toEqual([messageId]);
  expect(suffix.agenda?.text).toBe(`【系统】Card #${item!.id} is still waiting ("选择方案"). If this message answers it, handle the answer and run hub ask close ${item!.id}. Otherwise leave it open.`);
  expect(suffix.text).toBe("");
  f.pmReplyTo(first, "收到");
  const added = Array.from({ length: 10 }, (_, i) => {
    const id = post(String(i));
    const { prefixes, text } = f.ledger.deliveryOf(f.ledger.getMessage(id)!);
    const suffix = f.ledger.deliverySuffix!(f.lin.sessionId, [id]);
    f.pmReplyTo(id, "收到");
    return prefixes.join("").length + text.length - 1 + suffix.text.length + (suffix.agenda?.text.length ?? 0);
  });
  expect(added).toEqual(Array(10).fill(0));
});

it("follows opening results only, preserves a late result across end retries and acknowledges only named inputs", () => {
  const a = report(), b = report(), late = report();
  const turn = take(a.id);
  take(b.id);
  for (const item of [a, b, late]) end(item.workerId, turn);
  expect(status()).not.toContain(`消息 #${a.id}`);
  expect(status()).toContain(`消息 #${b.id}`);
  const ack = (...messageIds: number[]) => f.ledger.hubCall(f.lin.sessionId, "ack", { messageIds });
  expect(() => ack(b.id, late.id)).toThrow();
  expect(status()).toContain(`消息 #${b.id}`);
  const receipt = ack(b.id);
  f.ledger.applyDriverEvent(f.lin.sessionId, { type: "turn.ended", messageIds: [a.id, b.id], ok: true, interrupted: false, durationMs: 1, at: ++f.clock.now });
  end(late.workerId, take(late.id));
  expect(ack(b.id)).toEqual(receipt);
  expect(status()).not.toContain(`消息 #${b.id}`);
  expect(status()).toContain(`消息 #${late.id}`);
  ack(late.id);
  expect(status()).not.toContain(`消息 #${late.id}`);
  expect(f.ledger.getMessage(late.id)?.text).toContain("风险");
});

it("requeues interrupted background input once and keeps it actionable after another failure", () => {
  const { id, workerId } = report();
  take(id);
  const interrupt = () => f.ledger.applyDriverEvent(f.lin.sessionId, { type: "turn.ended", messageIds: [id], ok: false,
    interrupted: true, supersededBySteer: true, durationMs: 1, at: ++f.clock.now });
  interrupt();
  expect(f.ledger.getMessage(id)?.status).toBe("queued");
  end(workerId, take(post("问题 #1234 做完了")));
  take(id);
  interrupt();
  expect(f.ledger.getMessage(id)?.status).toBe("stopped");
  expect(status()).toContain(`消息 #${id}`);
});

it("settles a failed batch once and ignores its late exit during the next user turn", () => {
  const { ledger, lin, clock } = f;
  const first = report().id, second = report().id, user = post("check"), pending = post("pending");
  take(first, second, user);
  const messageIds = [first, second, user, pending];
  const states = () => messageIds.map(id => ledger.getMessage(id)?.status);
  ledger.applyDriverEvent(lin.sessionId, { type: "driver.error", code: "internal_error", message: "failed", messageIds, at: ++clock.now });
  expect(states()).toEqual(["queued", "queued", "failed", "failed"]);
  const exit = { type: "session.exited", reason: "crash", exitCode: 7, signal: null, hadResult: false, messageIds, at: ++clock.now } as const;
  ledger.applyDriverEvent(lin.sessionId, exit);
  expect(ledger.snapshot().sessions.find(s => s.sessionId === lin.sessionId)?.activity).toBe("idle");
  const next = post("next");
  take(next);
  ledger.applyDriverEvent(lin.sessionId, exit);
  expect(ledger.getMessage(next)?.status).toBe("processing");
  expect(states()).toEqual(["queued", "queued", "failed", "failed"]);
  ledger.applyDriverEvent(lin.sessionId, { type: "turn.ended", ok: true, interrupted: false, durationMs: 1, messageIds: [next], at: ++clock.now });
  take(first, second);
  ledger.applyDriverEvent(lin.sessionId, { ...exit, messageIds: [first, second], at: ++clock.now });
  expect(states()).toEqual(["failed", "failed", "failed", "failed"]);
});

it("replays a send receipt without following newer results or accepting different text", () => {
  const { id, workerId } = report();
  const turnId = take(id);
  const send = (turn: number, text = "再查") =>
    f.ledger.hubCall(f.lin.sessionId, "worker.send", { workerId, turnId: turn, requestId: "retry", text });
  const first = send(turnId);
  expect(status()).not.toContain(`消息 #${id}`);
  f.ledger.applyDriverEvent(f.lin.sessionId, { type: "turn.ended", messageIds: [id], ok: true, interrupted: false, durationMs: 1, at: ++f.clock.now });
  f.workerTurn(workerId, reportBlock({ status: "有问题", summary: "迟到" }));
  const next = f.pmMessages().filter(m => m.meta?.event === "report").at(-1)!.id;
  const current = take(next);
  expect(send(current).data.messageId).toBe(first.data.messageId);
  expect(send(current).text).toBe(first.text);
  expect(() => send(current, "改内容")).toThrow(/request-id/);
  end(workerId, turnId);
  expect(status()).toContain(`消息 #${next}`);
});

it("retains a fired one-shot after ending its Worker and removing the rule", () => {
  const { workerId } = report();
  const add = (name: string) => f.ledger.hubCall(f.lin.sessionId, "trigger.add", { name, workerId, once: true, on: "watch", body: "查" }).data.trigger.id;
  const triggerId = add("已触发");
  add("未触发");
  f.ledger.triggers.commit(f.ledger.triggers.load().find(r => r.id === triggerId)!, {
    message: "需要核对", lastFireAt: f.clock.now, status: "completed",
  });
  const id = f.pmMessages().find(m => m.meta?.event === "trigger.fire")!.id;
  const receipt = f.ledger.hubCall(f.lin.sessionId, "worker.end", { workerId });
  expect(receipt.text).toContain("关联规则已关闭：未触发。");
  expect(receipt.text).not.toContain("已触发");
  expect(f.ledger.isSystemMessageCurrent!(id)).toBe(true);
  f.ledger.hubCall(f.lin.sessionId, "trigger.remove", { triggerId });
  expect(f.ledger.isSystemMessageCurrent!(id)).toBe(true);
  f.pmReplyTo(id, "收到");
  expect(status()).toContain(`消息 #${id}`);
  f.ledger.hubCall(f.lin.sessionId, "ack", { messageIds: [id] });
  expect(status()).not.toContain(`消息 #${id}`);
  expect(f.ledger.getMessage(id)?.text).toBe("需要核对");
});

it("pages results by message id without printing omitted ids", () => {
  const ids = Array.from({ length: PM_RESULTS_PAGE_MAX + 2 }, () => report().id).reverse();
  const first = status();
  const last = ids.at(-3)!;
  const pageIds = (text: string) => [...text.matchAll(/消息 #(\d+)/gu)].map(match => Number(match[1]));
  expect(first).toContain(`还有 2 条，用 hub status --after ${last} 看`);
  expect(pageIds(first)).toEqual(ids.slice(0, -2));
  f.pmReplyTo(last, "已收下");
  f.ledger.hubCall(f.lin.sessionId, "ack", { messageIds: [last] });
  report();
  const next = f.ledger.hubCall(f.lin.sessionId, "status", { after: last }).text;
  expect(pageIds(next)).toEqual(ids.slice(-2));
  expect(next).not.toContain("--after");
});

it("recovers the PM result and reports discarded background commands once on restart", () => {
  const { id } = report();
  take(id);
  f.db.run("INSERT INTO session_background_tasks VALUES(?,2)", f.lin.sessionId);
  f.ledger.recoverAfterRestart();
  expect(f.ledger.getMessage(id)?.status).toBe("queued");
  f.ledger.recoverAfterRestart();
  expect(f.pmMessages().filter(m => m.text.includes("重启时有 2 个后台命令中断了"))).toHaveLength(1);
});

it("follows prior successful turns and rejects acknowledgements from another PM", () => {
  const { id, workerId } = report();
  f.pmReplyTo(id, "知道了");
  const other = f.createPm("另一个项目");
  expect(() => f.ledger.hubCall(other.sessionId, "ack", { messageIds: [id] })).toThrow();
  expect(status()).toContain(`消息 #${id}`);
  end(workerId, take(post("继续")));
  expect(status()).not.toContain(`消息 #${id}`);
});

it("upgrades only outstanding legacy work, including results taken after closure", () => {
  const retired = report(), waiting = report(), late = report(), queued = report(), dropped = report();
  f.pmReplyTo(retired.id, "看过了");
  f.pmReplyTo(waiting.id, "稍后");
  for (const item of [retired, late, queued, dropped]) f.ledger.hubCall(f.lin.sessionId, "worker.end", { workerId: item.workerId });
  f.pmReplyTo(late.id, "收到");
  f.ledger.applyDriverEvent(f.lin.sessionId, { type: "message.delivered", messageIds: [dropped.id], at: ++f.clock.now });
  f.ledger.stopMessage(dropped.id, f.lin.sessionId);
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.trackedResult') WHERE kind='worker'");
  const ids = () => [...status().matchAll(/消息 #(\d+)/gu)].map(match => Number(match[1]));
  f.ledger.recoverAfterRestart();
  expect(ids()).toEqual([queued.id, late.id, waiting.id]);
  expect(f.ledger.getMessage(retired.id)?.text).toContain("风险");
  f.pmReplyTo(queued.id, "收下");
  f.ledger.hubCall(f.lin.sessionId, "ack", { messageIds: [waiting.id, late.id] });
  f.ledger.recoverAfterRestart();
  expect(ids()).toEqual([queued.id]);
});

it("does not offer a stopped result that cannot be acknowledged", () => {
  const { id } = report();
  expect(status()).toContain(`消息 #${id}`);
  f.ledger.applyDriverEvent(f.lin.sessionId, { type: "message.delivered", messageIds: [id], at: ++f.clock.now });
  f.ledger.stopMessage(id, f.lin.sessionId);
  expect(status()).not.toContain(`消息 #${id}`);
  expect(() => f.ledger.hubCall(f.lin.sessionId, "ack", { messageIds: [id] })).toThrow();
});

it("keeps a pending legacy one-shot through expiry and pruning without reviving old or cancelled fires", () => {
  const fire = (name: string) => {
    const triggerId = f.ledger.hubCall(f.lin.sessionId, "trigger.add", { name, once: true, on: "watch", body: "查" }).data.trigger.id;
    f.ledger.triggers.commit(f.ledger.triggers.load().find(r => r.id === triggerId)!, {
      message: name, lastFireAt: ++f.clock.now, status: "expired",
    });
    return f.pmMessages().find(m => m.meta?.event === "trigger.fire" && m.meta.triggerId === triggerId)!.id;
  };
  const old = fire("旧");
  f.pmReplyTo(old, "收到");
  const cancelled = fire("已撤销");
  f.db.run("UPDATE messages SET status='cancelled' WHERE id=?", cancelled);
  const pending = fire("待处理");
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.once') WHERE meta->>'$.event'='trigger.fire'");
  f.ledger.recoverAfterRestart();
  expect(status()).toContain(`消息 #${pending}`);
  f.pmReplyTo(pending, "收到");
  f.ledger.purgeGrowingTables(f.clock.now + TRIGGERS_RETAIN_MS + 1);
  expect(f.db.get("SELECT id FROM triggers")).toBeUndefined();
  expect(status()).not.toContain(`消息 #${old}`);
  expect(status()).not.toContain(`消息 #${cancelled}`);
  expect(status()).toContain(`消息 #${pending}`);
  f.ledger.hubCall(f.lin.sessionId, "ack", { messageIds: [pending] });
  expect(status()).not.toContain("没了结");
});
