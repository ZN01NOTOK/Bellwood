import { pathToFileURL } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { WORKER_RETENTION_MAX_ENDED } from "../../shared/limits.ts";
import { sentFilesOf } from "../../shared/sent-files.ts";
import { resolveUpload } from "../uploads.ts";
import { workerOpsFixture } from "./test-helpers.ts";
import { currentWorkerResult } from "./worker-result.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(() => f.close());

async function save() {
  const { id } = f.hub("worker.start", { title: "Files", task: "Read", noWorktree: true }).data.worker;
  const path = join(f.folder, "a.txt").replaceAll("\\", "/");
  writeFileSync(path, "A");
  writeFileSync(path + ".txt", "B");
  f.emit(id, { type: "session.started", at: f.now(), resumed: false, model: null, tools: [] });
  const input = f.begin(id);
  const text = `Evidence [missing](<${path}.missing>) [a](<${path}>) [b](<${path}.txt>)`;
  f.emit(id, { type: "agent.text", at: f.now(), uuid: "first", text });
  f.end(id);
  await f.ledger.settleDriverEvents();
  const result = currentWorkerResult(f.db, id);
  const show = (report: number | "latest") => f.hub("worker.show", { workerId: id, report }).data.deliverables;
  return { id, input, path, show, receipt: result.id!, source: result.report!.sourceMessageId! };
}

function addEndedWorker() {
  const at = f.now() + 1;
  const pm = f.pm.pm.id;
  const conv = f.db.run("INSERT INTO conversations(kind,pm_id,title,created_at) VALUES('worker',?,'Other',?)", pm, at);
  f.db.run(`INSERT INTO workers(project_id,pm_id,pm_conversation_id,worker_conversation_id,title,task,workspace,status,created_at,updated_at)
    VALUES(?,?,?,?,'Other','Read','main','ended',?,?)`, f.project.id, pm, f.pm.conversation.id, conv.lastInsertRowid, at, at);
}

it("keeps numbered and latest files at their receipt indexes across count-based cleanup", async () => {
  const { id, receipt, source, show } = await save();
  expect(sentFilesOf(f.ledger.getMessage(source)!).map(file => file.status)).toEqual(["missing", "saved", "saved"]);
  const check = () => {
    for (const report of [1, "latest"] as const) {
      const files = show(report);
      expect.soft(files?.map(file => file.origin)).toEqual([{ messageId: receipt, index: 0 }, { messageId: receipt, index: 1 }]);
      expect.soft(files?.map(({ origin }) => {
        const file = sentFilesOf(f.ledger.getMessage(origin!.messageId)!)[origin!.index]!;
        return readFileSync(resolveUpload(join(f.root, "state", "sent-files"), file.id!)!.path, "utf8");
      })).toEqual(["A", "B"]);
    }
  };
  f.hub("worker.end", { workerId: id });
  f.db.run("UPDATE agent_sessions SET status='ended',pid=NULL WHERE worker_id=?", id);
  f.db.run("UPDATE actions SET status='done' WHERE status IN ('pending','running')");
  for (let n = 1; n < WORKER_RETENTION_MAX_ENDED; n++) addEndedWorker();
  expect(f.ledger.purgeExpiredWorkerConversations(f.now()).purged).toEqual([]);
  check();
  addEndedWorker();
  expect(f.ledger.purgeExpiredWorkerConversations(f.now()).purged).toEqual([id]);
  expect(f.ledger.getMessage(source)).toBeNull();
  check();
});

it.each(["new", "repeated"])("rejects a different file version on a %s input, including for legacy reports", async (mode) => {
  const { id, input, receipt, source, path, show } = await save();
  const original = sentFilesOf(f.ledger.getMessage(receipt)!)[0]!.id;
  writeFileSync(path, "X");
  if (mode === "new") {
    f.hub("worker.send", { workerId: id, text: "Again" });
    f.begin(id);
  } else {
    f.db.run("UPDATE messages SET status='delivered' WHERE id=?", input);
    f.emit(id, { type: "message.processing", messageIds: [input], at: f.now() });
  }
  f.emit(id, { type: "agent.text", at: f.now(), uuid: "second", text: `[other](<${path}>)` });
  f.end(id);
  await f.ledger.settleDriverEvents();
  const second = currentWorkerResult(f.db, id);
  const other = second.report!.sourceMessageId!;
  const replacement = sentFilesOf(f.ledger.getMessage(other)!)[0]!.id;
  expect(replacement).not.toBe(original);
  f.db.run("UPDATE messages SET meta=json_set(meta,'$.sourceMessageId',?) WHERE id=?", source, second.id!);
  expect(show(2)?.[0]?.id).toBe(replacement);
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.files','$.resultTurn','$.answeredPmInput'),dedupe_key=? WHERE id=?",
    `worker:${id}:report:${second.report!.turnMessageId}`, second.id!);
  expect(show(2)).toBeUndefined();
  f.db.run("UPDATE messages SET meta=json_set(meta,'$.sourceMessageId',?) WHERE id=?", other, second.id!);
  expect(show(2)?.[0]?.id).toBe(replacement);
  if (mode === "repeated") return;
  const point = (message: number) => f.db.run("UPDATE messages SET meta=json_set(meta,'$.sourceMessageId',?) WHERE id=?", message, receipt);
  point(other);
  expect.soft(show(1)?.[0]?.id).toBe(original);
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.files') WHERE id=?", receipt);
  expect.soft(show(1)).toBeUndefined();
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.resultTurn','$.answeredPmInput'),dedupe_key=? WHERE id=?",
    `worker:${id}:report:${input}`, receipt);
  expect.soft(show(1)).toBeUndefined();
  point(source);
  expect(show(1)?.[0]).toMatchObject({ id: original, origin: { messageId: source, index: 1 } });
});

it("keeps only structured file-field links from a later wake, including after turns expire", async () => {
  const { id } = f.hub("worker.start", { title: "Check", task: "Read", noWorktree: true }).data.worker;
  const path = join(f.folder, "wake.txt").replaceAll("\\", "/");
  writeFileSync(path, "wake");
  writeFileSync(path + ".txt", "private");
  f.begin(id);
  f.emit(id, { type: "background.changed", count: 1, at: f.now() });
  f.emit(id, { type: "agent.text", uuid: "draft", text: "Waiting", at: f.now() });
  f.end(id);
  f.emit(id, { type: "background.changed", count: 0, at: f.now() });
  f.emit(id, { type: "turn.started", at: f.now() });
  const text = `[body](<${path}>) [private](<${path}.txt>)\n\n=== 汇报 ===\n状态: 做完了\n摘要: OK\n文件: [public](<${pathToFileURL(path).href}>)\n=== 汇报结束 ===`;
  f.emit(id, { type: "agent.text", uuid: "wake", text, at: f.now() });
  f.end(id, { messageIds: [] });
  await f.ledger.settleDriverEvents();
  const result = currentWorkerResult(f.db, id);
  const receipt = f.ledger.getMessage(result.id!)!;
  const source = f.ledger.getMessage(result.report!.sourceMessageId!)!;
  const files = sentFilesOf(source);
  const index = files.findIndex(file => file.href === pathToFileURL(path).href);
  expect(index).toBeGreaterThan(0);
  expect(sentFilesOf(receipt)).toEqual([files[index]]);
  const show = () => f.hub("worker.show", { workerId: id, report: 1 }).data.deliverables;
  expect(show()).toMatchObject([{ label: "public", id: files[index]!.id, origin: { messageId: receipt.id, index: 0 } }]);
  f.db.run("DELETE FROM turns");
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.files') WHERE id=?", receipt.id);
  expect(show()).toMatchObject([{ label: "public", id: files[index]!.id, origin: { messageId: source.id, index } }]);
});
