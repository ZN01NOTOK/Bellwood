import { afterEach, beforeEach, expect, it } from "vitest";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(async () => { await f.close(); });

const post = (text: string) => f.ledger.postUserMessage({ conversationId: f.pm.conversation.id, clientId: text, text }).messageId;
const receipt = (...ids: number[]) => f.ledger.deliverySuffix!(f.pm.sessionId, ids);
const write = (...ids: number[]) => {
  const result = receipt(...ids);
  const messageId = ids.at(-1)!;
  f.ledger.applyDriverEvent(f.pm.sessionId, {
    type: "message.delivered", messageIds: ids, at: f.now(),
    ...(result.agenda === undefined ? {} : { agenda: { messageId, footer: result.agenda } }),
  });
  return result;
};

function createGraph() {
  return f.hub("graph.create", {
    specJson: JSON.stringify({ title: "交付回执", steps: [{ key: "review", title: "确认" }] }),
  }).data.graph;
}

it("gives the next batch one snapshot after compaction and restores it on reclaim or interruption", () => {
  createGraph();
  const first = post("第一次");
  expect(write(first).agenda).toBeUndefined();
  const next = post("接着看");
  const emit = (type: "message.processing" | "message.requeued") =>
    f.ledger.applyDriverEvent(f.pm.sessionId, { type, messageIds: [next], at: f.now() });
  f.ledger.applyDriverEvent(f.pm.sessionId, {
    type: "context.compacted", uuid: "compact-once", at: f.now(), trigger: "manual", preTokens: 40_000, postTokens: 2_000,
  });
  expect(write(next).agenda?.text).toContain("交付回执");
  emit("message.requeued");
  expect(write(next).agenda?.text).toContain("交付回执");
  emit("message.processing");
  expect(receipt(first).agenda).toBeUndefined();
  f.ledger.applyDriverEvent(f.pm.sessionId, { type: "turn.ended", at: f.now(), messageIds: [next],
    ok: false, interrupted: true, durationMs: 1 });
  expect(write(first).agenda?.text).toContain("交付回执");
  expect(receipt(post("第三次")).agenda).toBeUndefined();
});
