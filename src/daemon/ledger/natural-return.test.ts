import { observeBranchResult } from "./workers/branch-result.ts";
import { workerReportSource } from "../../shared/worker-result-key.ts";
import type { WorkerMessageMeta } from "../../shared/domain.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentSeatOf } from "../../shared/agent-seat.ts";
import { AGENT_VENDORS } from "../../shared/vendors.ts";
import { WORKER_REPORT_FORMAT } from "../../shared/worker.ts";
import { buildSystemPrompt } from "../prompt.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { workerOpsFixture } from "./test-helpers.ts";
import { currentWorkerResult } from "./worker-result.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(() => f.close());
const start = () => f.hub("worker.start", { title: "Check", task: "Check", noWorktree: true }).data.worker;
function text(id: number, text: string) {
  f.emit(id, { type: "agent.text", uuid: text, text, at: f.now() });
}
const reports = () => f.db.all<{ text: string }>("SELECT text FROM messages WHERE kind='worker' AND meta->>'$.event'='report' ORDER BY id");

it("delivers two turns taking the same input, but never a duplicate receipt", () => {
  const { id } = start();
  const input = f.begin(id);
  text(id, "first");
  f.end(id);
  f.db.run("UPDATE messages SET status='delivered' WHERE id=?", input);
  f.emit(id, { type: "message.processing", messageIds: [input], at: f.now() });
  text(id, "second");
  f.end(id);
  f.end(id);
  expect(f.db.all("SELECT turn_id FROM turn_inputs WHERE message_id=?", input)).toHaveLength(2);
  expect(reports().map(r => r.text.split("\n").at(-1))).toEqual(["first", "second"]);
  for (const [index, word] of ["first", "second"].entries()) {
    const { data } = f.hub("search", { scope: "workers", keywords: [word] });
    if (data.mode !== "search") throw new Error("expected hit list");
    expect(data.hits).toMatchObject([{ where: "report", workerId: id, report: index + 1 }]);
    expect(f.hub("worker.show", { workerId: id, report: index + 1 }).text).toBe(word);
  }
  expect(currentWorkerResult(f.db, id).outcome).toBe("ended");
});

function fresh() {
  const worker = start();
  f.emit(worker.id, { type: "session.started", at: f.now(), resumed: false, model: null, tools: [] });
  return worker;
}

function direct(worker: ReturnType<typeof start>, body: string, ok = true) {
  const messageIds = [f.ledger.postUserMessage({ conversationId: worker.workerConversationId, clientId: body, text: "Update?" }).messageId];
  for (const type of ["message.delivered", "message.processing"] as const) f.emit(worker.id, { type, messageIds, at: f.now() });
  text(worker.id, body);
  f.end(worker.id, { messageIds, ok });
}

it("selects the prompt by protocol and keeps a quoted old report inert on new sessions", () => {
  const { id } = fresh();
  const ctx = f.ledger.getLaunchContext(f.sessionOf(id));
  for (const vendor of AGENT_VENDORS) {
    for (const readonly of [true, false]) {
      const seat = agentSeatOf({ ...ctx, worker: { ...ctx.worker!, readonly } }, "");
      const prompt = buildSystemPrompt(seat, vendor, { cwd: f.folder });
      expect(prompt).toContain("说完就停");
      expect(prompt).not.toContain("问题”栏");
      expect(prompt).not.toContain(WORKER_REPORT_FORMAT);
      expect(buildSystemPrompt(agentSeatOf({ ...ctx, naturalReport: false }, ""), vendor, { cwd: f.folder })).toContain(WORKER_REPORT_FORMAT);
    }
  }
  const event = { kind: "report" } as const;
  const add = (name: string, extra: object) => f.hub("trigger.add", { name, event: { ...event, ...extra }, body: "Look" }).data.trigger.id;
  const all = add("all", {}), filtered = add("filtered", { status: "done" }), nth = add("second", { nth: 2 });
  const body = "问题 #1234\n=== 汇报 ===\n状态: 做完了\n摘要: OK\n=== 汇报结束 ===";
  f.begin(id);
  text(id, body);
  f.end(id);
  expect(currentWorkerResult(f.db, id)).toMatchObject({ outcome: "ended", plain: "returned", report: { status: "unformatted" } });
  expect(f.hub("worker.show", { workerId: id, report: 1 }).text).toBe(body);
  f.hub("worker.send", { workerId: id, text: "Follow up" });
  f.begin(id);
  text(id, "Second");
  f.end(id);
  for (const triggerId of [all, filtered, nth]) {
    const count = triggerId === filtered ? 0 : triggerId === all ? 2 : 1;
    expect(f.hub("trigger.test", { triggerId }).data).toMatchObject({ matched: count, unknown: 0 });
    expect(f.hub("trigger.show", { triggerId }).data.runs).toHaveLength(count);
  }
  f.hub("worker.end", { workerId: id });
  expect(f.ledger.completedWork(f.pm.pm.id, null, 1).items[0]).toMatchObject({ outcome: "ended" });
});

it("keeps a PM waiting after empty output and sends quiet chat only with the next batch", () => {
  const worker = fresh();
  const { id } = worker;
  f.begin(id);
  f.end(id);
  expect(currentWorkerResult(f.db, id).outcome).toBe("cancelled");
  direct(worker, "Answer");
  expect(reports().at(-1)!.text).toContain("Answer");
  expect(currentWorkerResult(f.db, id).plain).toBe("returned");
  direct(worker, "Only chat");
  expect(reports()).toHaveLength(2);
  const status = () => f.hub("status", {}).text;
  expect(status()).toContain("有新直聊");
  expect(status()).not.toContain("Only chat");
  f.hub("worker.send", { workerId: id, text: "Follow-up" });
  f.begin(id);
  text(id, "Next");
  f.end(id);
  const messageId = currentWorkerResult(f.db, id).id!;
  const session = f.pm.sessionId;
  const agenda = f.ledger.deliverySuffix!(session, [messageId]).agenda!;
  expect(agenda.text).toContain("有新直聊");
  f.ledger.applyDriverEvent(session, { type: "message.delivered", at: f.now(), messageIds: [messageId], agenda: { footer: agenda, messageId } });
  expect(status()).not.toContain("有新直聊");
});

it("forwards saved links and failed output but never edited paths or shell inputs", async () => {
  const worker = fresh();
  const { id } = worker;
  for (const name of ["Write", "Bash"]) {
    if (name === "Bash") f.hub("worker.send", { workerId: id, text: "More" });
    f.begin(id);
    f.emit(id, { type: "agent.tool", uuid: name, toolUseId: name, name, input: { file_path: "/secret.txt", command: "echo secret >secret.txt" }, at: f.now() });
    f.end(id);
    const report = f.hub("worker.show", { workerId: id, report: "latest" });
    expect(report.text).toContain(name === "Write" ? "有文件写入记录" : "最后一步：运行命令");
    expect(report.text).not.toContain("secret");
    expect(report.data.deliverables).toBeUndefined();
    expect(f.db.get("SELECT meta->'$.files' files FROM messages WHERE kind='worker' ORDER BY id DESC LIMIT 1")).toEqual({ files: null });
    expect(currentWorkerResult(f.db, id).outcome).toBe(name === "Write" ? "ended" : "cancelled");
  }
  direct(worker, "Answer");
  const path = join(f.folder, "shared.txt").replaceAll("\\", "/");
  writeFileSync(path, "ok");
  direct(worker, `[artifact](<${path}>)`);
  await f.ledger.settleDriverEvents();
  expect(f.hub("worker.show", { workerId: id, report: "latest" }).data.deliverables).toMatchObject([{ label: "artifact" }]);
  direct(worker, `Partial result [shared](<${path}>) [missing](<${path}.none>)`, false);
  await f.ledger.settleDriverEvents();
  const failure = currentWorkerResult(f.db, id);
  expect(failure.outcome).toBe("failed");
  const failed = f.ledger.getMessage(failure.id!)!;
  expect(failed.text).toContain("Partial result");
  expect(failed.meta?.files).toMatchObject([{ name: "shared.txt", status: "saved" }]);
});

it("validates the owner and both key formats without relying on retained turns", () => {
  const worker = fresh();
  const input = f.begin(worker.id);
  text(worker.id, "Body");
  f.end(worker.id);
  const message = f.ledger.getMessage(currentWorkerResult(f.db, worker.id).id!)!;
  const meta = message.meta as WorkerMessageMeta;
  const row = { ordinary: 1, worker_id: worker.id, worker_conversation_id: worker.workerConversationId, dedupe_key: message.dedupeKey! };
  f.db.run("DELETE FROM turns");
  expect(workerReportSource(row, meta)).toBe(true);
  expect(workerReportSource({ ...row, ordinary: 0 }, meta)).toBe(false);
  const legacy = { ...row, dedupe_key: `worker:${worker.id}:report:${input}` };
  expect(workerReportSource(legacy, { ...meta, resultTurn: undefined, turnMessageId: undefined })).toBe(true);
  expect(workerReportSource(legacy, meta)).toBe(false);
  for (const change of [{ workerId: 9 }, { workerConversationId: 99 }, { resultTurn: 99 }, { turnMessageId: 99 }, { workerKind: "side_chat" }] as const) {
    expect(workerReportSource(row, { ...meta, ...change })).toBe(false);
  }
});

it.each(["empty", "shell", "write", "body"])("remembers the open assignment after a question closes following %s", (mode) => {
  const worker = fresh();
  const { id } = worker;
  f.begin(id);
  const question = f.db.run(`INSERT INTO messages(conversation_id,worker_id,sender,kind,text,meta,dedupe_key,created_at,updated_at)
    VALUES(?,?,'system','text','Choose',?,'question',?,?)`, f.pm.conversation.id, id,
  JSON.stringify({ event: "question", workerId: id }), f.now(), f.now()).lastInsertRowid;
  if (mode === "body") text(id, "Independent result");
  if (mode === "write" || mode === "shell") f.emit(id, {
    type: "agent.tool", name: mode === "write" ? "Edit" : "Bash", uuid: mode, toolUseId: mode,
    input: { file_path: "/private.txt", command: "touch private.txt" }, at: f.now(),
  });
  f.end(id);
  const sent = mode === "write" || mode === "body";
  expect(reports()).toHaveLength(Number(sent));
  if (sent) expect(reports()[0]!.text).not.toContain("private");
  f.db.run("UPDATE messages SET meta=json_set(meta,'$.closed',json('{}')) WHERE id=?", question);
  expect(currentWorkerResult(f.db, id).outcome).toBe("cancelled");
  direct(worker, "Actual answer");
  expect(reports().at(-1)?.text).toContain("Actual answer");
  expect(currentWorkerResult(f.db, id).plain).toBe("returned");
});

it("preserves the held PM draft across a failed direct reply", () => {
  const worker = fresh();
  const { id } = worker;
  f.begin(id);
  f.emit(id, { type: "background.changed", count: 1, at: f.now() });
  text(id, "Held draft");
  f.end(id);
  expect(reports()).toHaveLength(0);
  direct(worker, "Partial chat", false);
  expect(currentWorkerResult(f.db, id).outcome).toBe("failed");
  expect(reports()).toHaveLength(0);
  f.emit(id, { type: "background.changed", count: 0, at: f.now() });
  f.emit(id, { type: "turn.started", at: f.now() });
  f.end(id, { messageIds: [] });
  expect(reports()).toHaveLength(1);
  expect(reports()[0]!.text).toContain("Held draft");
});

it.each(["empty", "pending", "silent"])("reopens the same input after a later %s turn", (mode) => {
  const worker = fresh();
  const { id } = worker;
  const input = f.begin(id);
  text(id, "First");
  f.end(id);
  f.db.run("UPDATE messages SET status='delivered' WHERE id=?", input);
  f.emit(id, { type: "message.processing", messageIds: [input], at: f.now() });
  if (mode !== "empty") f.db.run(`INSERT INTO messages(conversation_id,worker_id,sender,kind,text,meta,dedupe_key,created_at,updated_at)
    VALUES(?,?,'system','text','Choose',?,'question',?,?)`, f.pm.conversation.id, id,
  JSON.stringify({ event: "question", workerId: id }), f.now(), f.now());
  if (mode === "pending") text(id, "Waiting");
  f.end(id);
  f.db.run("UPDATE messages SET meta=json_set(meta,'$.closed',json('{}')) WHERE dedupe_key='question'");
  expect(currentWorkerResult(f.db, id).outcome).toBe("cancelled");
  direct(worker, "Answer");
  direct(worker, "Just chatting");
  expect(reports().at(-1)?.text).toContain("Answer");
  expect(reports()).toHaveLength(mode === "silent" ? 2 : 3);
  f.hub("worker.end", { workerId: id });
  f.db.run("DELETE FROM turns");
  expect(currentWorkerResult(f.db, id).report?.summary).toBe("Answer");
});

it("retains an observed branch PR in numbered reports and completed history after cleanup", async () => {
  const { id } = fresh();
  f.begin(id);
  const prUrl = "https://example.org/org/repo/pull/42";
  f.db.run("UPDATE workers SET workspace='worktree', worktree_path=?, branch='feature', base_commit='base' WHERE id=?", f.folder, id);
  await observeBranchResult(f.db, f.sessionOf(id), f.folder, "feature", "base", new AbortController().signal, async () => prUrl);
  f.end(id);
  expect(currentWorkerResult(f.db, id).report?.prUrl).toBe(prUrl);
  f.hub("worker.end", { workerId: id });
  f.db.run("DELETE FROM turns");
  const check = (expected: string | null) => {
    expect.soft(f.hub("worker.show", { workerId: id, report: 1 }).data.prUrl ?? null).toBe(expected);
    expect.soft(f.ledger.completedWork(f.pm.pm.id, null, 1).items[0]?.prUrl).toBe(expected);
  };
  check(prUrl);
  const show = (pr: { unavailable: string } | { number: number; state: string; url: string }) =>
    f.ledger.hubCall(f.pm.sessionId, "worker.show", { workerId: id, report: "latest" }, { pr }).data.prUrl;
  expect(show({ unavailable: "offline" })).toBe(prUrl);
  const current = "https://example.org/org/repo/pull/43";
  expect(show({ number: 43, state: "OPEN", url: current })).toBe(prUrl);
  const key = "WHERE meta->>'$.event'='report'";
  f.db.run("UPDATE messages SET meta=json_set(meta,'$.sourceMessageId',1) " + key);
  check(null);
  f.db.run("UPDATE messages SET meta=json_set(meta,'$.sourceMessageId',NULL) " + key);
  f.db.run("UPDATE messages SET meta=json_set(meta,'$.prUrl',?) " + key, "See " + prUrl);
  check(null);
  f.db.run("UPDATE messages SET meta=json_set(meta,'$.prUrl',?,'$.resultTurn',999) " + key, prUrl);
  expect(() => f.hub("worker.show", { workerId: id, report: 1 })).toThrow(/来源/);
  expect(f.ledger.completedWork(f.pm.pm.id, null, 1).items[0]?.prUrl).toBeNull();
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.resultTurn'),dedupe_key=substr(dedupe_key,1,instr(dedupe_key,':turn:')-1) " + key);
  check(null);
});

it("delivers a direct attachment without settling the pending assignment or replacing its draft", async () => {
  const worker = fresh();
  const { id } = worker;
  const path = join(f.folder, "chat.txt").replaceAll("\\", "/");
  writeFileSync(path, "chat");
  f.begin(id);
  f.emit(id, { type: "background.changed", count: 1, at: f.now() });
  text(id, "Held draft");
  f.end(id);
  direct(worker, `[shared](<${path}>)`);
  await f.ledger.settleDriverEvents();
  expect(f.hub("worker.show", { workerId: id, report: 1 }).data.deliverables).toMatchObject([{ label: "shared" }]);
  expect(currentWorkerResult(f.db, id).outcome).toBe("cancelled");
  expect(f.db.get("SELECT 1 FROM turn_background_waits")).toBeDefined();
  f.emit(id, { type: "background.changed", count: 0, at: f.now() });
  f.emit(id, { type: "turn.started", at: f.now() });
  f.end(id, { messageIds: [] });
  f.end(id, { messageIds: [] });
  expect(reports()).toHaveLength(2);
  expect(currentWorkerResult(f.db, id).report?.summary).toBe("Held draft");
});

it.each(["edit", "pr", "chat", "both"])("attributes only work in the held turn and its wakes: %s", async mode => {
  const { id, workerConversationId } = fresh();
  const pr = "https://example.org/org/repo/pull/42";
  const observe = (url: string) => observeBranchResult(f.db, f.sessionOf(id), f.folder, "feature", "base", new AbortController().signal, async () => url);
  f.db.run("UPDATE workers SET workspace='worktree', worktree_path=?, branch='feature', base_commit='base' WHERE id=?", f.folder, id);
  f.begin(id);
  if (mode === "both") await observe(pr);
  f.emit(id, { type: "background.changed", count: 1, at: f.now() });
  f.end(id);
  const chat = mode === "chat" || mode === "both";
  const messageIds = chat ? [f.ledger.postUserMessage({ conversationId: workerConversationId, clientId: "chat", text: "Read" }).messageId] : [];
  if (messageIds.length) {
    for (const type of ["message.delivered", "message.processing"] as const) f.emit(id, { type, messageIds, at: f.now() });
  } else f.emit(id, { type: "turn.started", at: f.now() });
  if (mode !== "pr") f.emit(id, { type: "agent.tool", uuid: "edit", toolUseId: "edit", name: "Write", input: { file_path: "/hidden" }, at: f.now() });
  if (mode !== "edit") await observe(chat ? pr + "1" : pr);
  f.end(id, { messageIds });
  f.emit(id, { type: "background.changed", count: 0, at: f.now() });
  f.emit(id, { type: "turn.started", at: f.now() });
  f.end(id, { messageIds: [] });
  expect(reports()).toHaveLength(1);
  const shown = f.hub("worker.show", { workerId: id, report: 1 });
  expect(shown.text).toContain(mode === "chat" ? "异常" : mode === "edit" ? "有文件写入记录" : pr);
  expect(shown.text).not.toContain("hidden");
  expect(shown.data.deliverables).toBeUndefined();
  expect(shown.data.prUrl).toBe(mode === "pr" || mode === "both" ? pr : undefined);
  expect(currentWorkerResult(f.db, id).outcome).toBe(mode === "chat" ? "cancelled" : "ended");
});

it.each(["draft", "wake"])("retains a verified PR with the original %s body across cleanup", async source => {
  const { id } = fresh();
  const url = "https://example.org/org/repo/pull/42";
  f.db.run("UPDATE workers SET workspace='worktree', worktree_path=?, branch='feature', base_commit='base' WHERE id=?", f.folder, id);
  const observe = () => observeBranchResult(f.db, f.sessionOf(id), f.folder, "feature", "base", new AbortController().signal, async () => url);
  f.begin(id);
  f.emit(id, { type: "background.changed", count: 1, at: f.now() });
  if (source === "draft") text(id, "Original");
  else await observe();
  f.end(id);
  f.emit(id, { type: "background.changed", count: 0, at: f.now() });
  f.emit(id, { type: "turn.started", at: f.now() });
  if (source === "wake") text(id, "Original");
  else await observe();
  f.end(id, { messageIds: [] });
  f.hub("worker.end", { workerId: id });
  f.db.run("DELETE FROM turns");
  expect(f.hub("worker.show", { workerId: id, report: 1 })).toMatchObject({ text: "Original", data: { prUrl: url } });
  expect(f.ledger.completedWork(f.pm.pm.id, null, 1).items[0]?.prUrl).toBe(url);
});
