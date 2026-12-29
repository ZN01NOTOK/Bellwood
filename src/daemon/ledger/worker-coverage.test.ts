import { afterEach, beforeEach, expect, it } from "vitest";
import { TURN_HISTORY_MAX_PER_CONV, TURN_HISTORY_RETENTION_DAYS } from "../../shared/limits.ts";
import { workerOpsFixture } from "./test-helpers.ts";
import { currentWorkerResult } from "./worker-result.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(() => f.close());

const start = () => f.hub("worker.start", { title: "Read", task: "Read", noWorktree: true }).data.worker;
const send = (workerId: number, text: string) => f.hub("worker.send", { workerId, text }).data.messageId;
const pr = (n: number) => "https://example.org/pull/" + n;
function reply(id: number, n: number) {
  f.emit(id, { type: "agent.text", uuid: String(n), at: f.now(),
    text: `=== 汇报 ===\n状态: 做完了\n摘要: OK\nPR: ${pr(n)}\n=== 汇报结束 ===` });
  f.end(id);
}
const result = (id: number) => currentWorkerResult(f.db, id).report?.prUrl;

it("uses the actual reply to a compact turn and exempts only maintenance inputs", () => {
  const { id } = start();
  f.begin(id);
  reply(id, 42);
  for (const mode of ["reply", "tool", "mixed"]) {
    const ids = [send(id, "/compact")];
    f.begin(id);
    if (mode === "mixed") {
      ids.push(send(id, "Also read Y"));
      f.begin(id);
    }
    f.emit(id, { type: "context.compacted", uuid: mode, trigger: "manual", preTokens: 5000, postTokens: 100, at: f.now() });
    if (mode === "reply") {
      reply(id, 43);
      expect(result(id)).toBe(pr(43));
    } else {
      if (mode === "tool") f.emit(id, { type: "agent.tool", uuid: "tool", toolUseId: "tool", name: "Bash", input: {}, at: f.now() });
      f.end(id, { messageIds: ids });
      expect(currentWorkerResult(f.db, id).outcome).toBe("cancelled");
    }
  }
});

it("keeps the PM assignment through steering and restores the answer only on withdrawal", () => {
  const { id, workerConversationId } = start();
  f.begin(id);
  const chat = f.ledger.postUserMessage({ conversationId: workerConversationId, clientId: "chat", text: "Instead" }).messageId;
  f.end(id, { ok: false, interrupted: true, supersededBySteer: true });
  for (const type of ["message.delivered", "message.processing"] as const) f.emit(id, { type, messageIds: [chat], at: f.now() });
  f.emit(id, { type: "agent.text", uuid: "answer", at: f.now(), text: "Answer" });
  f.end(id, { messageIds: [chat] });
  expect(currentWorkerResult(f.db, id).plain).toBe("returned");
  const messageIds = [send(id, "More")];
  f.emit(id, { type: "message.delivered", messageIds, at: f.now() });
  expect(currentWorkerResult(f.db, id).outcome).toBe("cancelled");
  f.emit(id, { type: "message.cancelled", reason: "stop", messageIds, at: f.now() });
  expect(currentWorkerResult(f.db, id).plain).toBe("returned");
});

it("uses the pickup position of a follow-up during a background wake", () => {
  for (const late of [false, true]) {
    const { id } = start();
    f.begin(id);
    f.emit(id, { type: "background.changed", count: 1, at: f.now() });
    reply(id, 42);
    expect(result(id)).toBeUndefined();
    f.emit(id, { type: "background.changed", count: 0, at: f.now() });
    f.emit(id, { type: "turn.started", at: f.now() });
    const messageIds = [send(id, "Also read Y")];
    f.emit(id, { type: "message.delivered", messageIds, midTurn: true, at: f.now() });
    const take = () => f.emit(id, { type: "message.processing", messageIds, at: f.now() });
    if (!late) take();
    f.emit(id, { type: "agent.text", uuid: "wake", text: "Checked Y", at: f.now() });
    if (late) take();
    f.end(id, { messageIds });
    expect(currentWorkerResult(f.db, id).plain).toBe(late ? undefined : "returned");
  }
});

it("keeps an open result at the turn cap and lets new work supersede it", () => {
  const { id, workerConversationId } = start();
  f.begin(id);
  reply(id, 42);
  const fill = (n: number) => f.db.run(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<?)
    INSERT INTO turns(session_id,conversation_id,cause,status,outcome,started_at,ended_at,duration_ms,updated_at)
    SELECT ?,?,'self','ended','ok',?,?,0,? FROM seq`, n, f.sessionOf(id), workerConversationId, f.now(), f.now(), f.now());
  f.db.run(`UPDATE messages SET dedupe_key=substr(dedupe_key,1,instr(dedupe_key,':turn:')-1),meta=json_remove(meta,'$.resultTurn')
    WHERE meta->>'$.event'='report' AND meta->>'$.resultTurn' IS NOT NULL`);
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.answeredPmInput') WHERE meta->>'$.event'='report'");
  fill(TURN_HISTORY_MAX_PER_CONV - 1);
  f.ledger.purgeGrowingTables(f.now());
  expect(f.db.get("SELECT 1 FROM turn_inputs")).toBeDefined();
  fill(1);
  f.ledger.purgeGrowingTables(f.now());
  expect(f.db.get("SELECT 1 FROM turn_inputs")).toBeUndefined();
  expect(result(id)).toBe(pr(42));
  send(id, "New");
  expect(result(id)).toBeUndefined();
  f.begin(id);
  reply(id, 43);
  f.hub("worker.end", { workerId: id });
  const far = f.now() + (TURN_HISTORY_RETENTION_DAYS + 1) * 86_400_000;
  while (f.ledger.purgeGrowingTables(far).more) continue;
  expect(f.db.get("SELECT 1 FROM turns")).toBeUndefined();
  expect(result(id)).toBe(pr(43));
});
