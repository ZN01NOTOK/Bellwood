import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { startAgentApi } from "../daemon/agent-api/server.ts";
import { createSessionTokens } from "../daemon/agent-api/tokens.ts";
import { createResolveFolder } from "../daemon/ledger/files.ts";
import { createLedger, type SqliteLedger } from "../daemon/ledger/index.ts";
import { workerOpsFixture } from "../daemon/ledger/test-helpers.ts";
import { openDatabase, type Db } from "../daemon/store/index.ts";
import { migrate } from "../daemon/store/migrate.ts";
import { ENV_HUB_SOCK, ENV_HUB_TOKEN, HUB_EXIT, hubPath } from "../shared/hub.ts";
import { resolveHubPaths } from "../shared/paths.ts";
import { REPORT_END, REPORT_START } from "../shared/worker.ts";
import { runHub } from "./cli.ts";

const startArgs = (title: string, ...flags: string[]) => ["worker", "start", "--title", title, ...flags, "--stdin"];

it("sends a queued start only to a target that declares the queue, and checks the flag before any request", async () => {
  const requests: Array<{ path: string; body: string }> = [];
  let status = "";
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      requests.push({ path: req.url!, body });
      res.end(req.url === hubPath("status") ? status : JSON.stringify({ ok: true, text: "queued", data: {} }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const env = { [ENV_HUB_TOKEN]: "test", [ENV_HUB_SOCK]: "tcp://127.0.0.1:" + (server.address() as AddressInfo).port };
  const call = async (argv: string[]) => {
    let error = "";
    const code = await runHub({ env, argv, cwd: process.cwd(), stdin: () => Readable.from(["Do work"]),
      stdout: { write: () => {} }, stderr: { write: s => { error += s; } } });
    return { code, error };
  };
  try {
    const old = { version: 1, groups: true, taskGraphs: "full", review: false, takeover: false, resourceClaims: false };
    for (const capabilities of [undefined, old, { ...old, workerQueue: "true" }, { ...old, version: 2, workerQueue: true }]) {
      status = JSON.stringify({ ok: true, data: { role: "pm", workCapabilities: capabilities } });
      for (const flags of [["--history", "chat"], ["--blind"]]) {
        expect((await call(startArgs("A", ...flags))).code).toBe(HUB_EXIT.rejected);
        expect(requests.splice(0).map(r => r.path)).toEqual([hubPath("status")]);
      }
      expect(await call(startArgs("A", "--queue", "lab"))).toMatchObject({ code: HUB_EXIT.rejected, error: expect.stringContaining("不支持排队") });
      expect(requests.splice(0).map(r => r.path)).toEqual([hubPath("status")]);
    }
    status = JSON.stringify({ ok: true, data: { role: "pm", workCapabilities: { ...old, workerQueue: true } } });
    for (const { mode, flags, requestId } of [
      { mode: "explicit request id", flags: ["--request-id", "keep-1"], requestId: "keep-1" },
      { mode: "generated request id", flags: [], requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) },
    ]) {
      expect((await call(startArgs("A", "--queue", "lab", ...flags))).code, mode).toBe(HUB_EXIT.ok);
      const sent = requests.splice(0);
      expect(sent.map(r => r.path), mode).toEqual([hubPath("status"), hubPath("worker.start")]);
      expect(JSON.parse(sent[1]!.body), mode).toMatchObject({ title: "A", queue: "lab", requestId, task: "Do work" });
    }
    for (const flags of [["--queue", ""], ["--queue", "Lab"], ["--queue", "-x"], ["--queue", "a".repeat(33)], ["--queue", "a", "--queue", "b"],
      ["--queue", "a", "--slot", "lab"], ["--queue", "a", "--node", "n"], ["--queue", "a", "--no-outer-sandbox"], ["--queue", "a", "--new-group", "G", "--group", "x"]]) {
      expect((await call(startArgs("A", ...flags))).code, flags.join(" ")).toBe(HUB_EXIT.usage);
    }
    expect(requests).toEqual([]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

type Node = { ledger: SqliteLedger; db: Db; close(): Promise<void>; run(args: string[], expected: number, pm?: number): Promise<string> };

async function serve(ledger: SqliteLedger, db: Db, root: string, pmSessions: number[], cwd: string): Promise<Node> {
  const tokens = createSessionTokens();
  const api = await startAgentApi({ ledger, tokens, runDir: join(root, "run"),
    hubSock: process.platform === "win32" ? resolveHubPaths({}, root).hubSock : join(root, "run", "p.sock") });
  return {
    ledger, db,
    async run(args, expected, pm = pmSessions[0]!) {
      let output = "";
      const stream = { write: (s: string) => { output += s; } };
      const exit = await runHub({ argv: args, cwd, stdin: () => Readable.from(["Task " + args[3]]), stdout: stream, stderr: stream,
        env: { [ENV_HUB_TOKEN]: tokens.issue(pm), [ENV_HUB_SOCK]: api.socketPath } });
      expect(exit, output).toBe(expected);
      return output;
    },
    close: () => api.close(),
  };
}

it("runs A, B, C through the real CLI and agent API, survives a restart, cancels the middle one and keeps other dispatch apart", async () => {
  const dbDir = mkdtempSync(join(tmpdir(), "bellwood-queue-db-"));
  const file = join(dbDir, "hub.sqlite");
  const open = () => { const db = openDatabase(file); migrate(db); return db; };
  const f = workerOpsFixture({}, open());
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qm", "i"]]) {
    if (args[0] === "add") writeFileSync(join(f.folder, "README"), "x");
    execFileSync("git", args, { cwd: f.folder });
  }
  const otherFolder = join(f.root, "other");
  mkdirSync(otherFolder);
  const second = f.ledger.createPm({ name: "PM2", vendor: "claude", persona: "" });
  f.ledger.hubCall(second.sessionId, "project.create", { folder: otherFolder });
  const briefs = (db: Db, id: number) => db.get<{ n: number }>("SELECT count(*) n FROM messages WHERE worker_id=? AND sender='pm'", id)!.n;
  const preps = (db: Db, id: number) => db.get<{ n: number }>("SELECT count(*) n FROM actions WHERE type IN ('worktree.create','session.start') AND (json_extract(params,'$.workerId')=? OR json_extract(params,'$.sessionId')=(SELECT id FROM agent_sessions WHERE worker_id=?))", id, id)!.n;
  let node = await serve(f.ledger, f.db, f.root, [f.pm.sessionId, second.sessionId], f.folder);
  try {
    expect(await node.run(startArgs("A", "--queue", "lab", "--history", "chat"), HUB_EXIT.ok)).toContain("队列 lab：它在队首");
    const session = f.sessionOf(1);
    const read = ["history", "chat", "--json", "--limit", "1"];
    expect(JSON.parse(await node.run(read, HUB_EXIT.ok, session)).records).toEqual([]);
    expect(await node.run(["history", "work"], HUB_EXIT.rejected, session)).toContain("权限");
    expect(await node.run(["worker", "revoke-history", "1"], HUB_EXIT.rejected, second.sessionId)).toContain("没有可查");
    await node.run(["worker", "revoke-history", "1"], HUB_EXIT.ok);
    expect(await node.run(read, HUB_EXIT.rejected, session)).toContain("权限");
    expect(await node.run(startArgs("B", "--queue", "lab", "--request-id", "b-1"), HUB_EXIT.ok)).toMatch(/等 #1 收工[\s\S]*尚未开工/);
    expect(await node.run(startArgs("B", "--queue", "lab", "--request-id", "b-1"), HUB_EXIT.ok)).toMatch(/此前已派 #2，没有重复派工[\s\S]*已排队/);
    expect(await node.run(startArgs("C", "--queue", "lab"), HUB_EXIT.ok)).toContain("前面还有 2 个");
    expect(await node.run(startArgs("E"), HUB_EXIT.ok)).not.toContain("队列");
    expect(await node.run(startArgs("X", "--queue", "lab"), HUB_EXIT.ok, second.sessionId)).toContain("它在队首");
    expect([1, 2, 3, 4, 5].map(id => [briefs(f.db, id), preps(f.db, id)])).toEqual([[1, 1], [0, 0], [0, 0], [1, 1], [1, 1]]);
    expect(await node.run(["worker", "list"], HUB_EXIT.ok)).toMatch(/#3 C，排队中（队列 lab，等 #1 收工，未开工）/);
    expect(await node.run(["worker", "send", "2", "--stdin"], HUB_EXIT.rejected)).toContain("还在排队");

    await node.close();
    f.ledger.close();
    f.db.close();
    const db = open();
    const dataHome = join(f.root, "state");
    const ledger = createLedger(db, { now: f.now, dataHome, pmHomeRoot: join(dataHome, "pm-home"), worktreesDir: join(dataHome, "worktrees"),
      resolveFolder: createResolveFolder({ dataHome, userHome: f.root }), osSandboxed: () => true });
    db.run("UPDATE actions SET status='done'");
    ledger.recoverAfterRestart();
    node = await serve(ledger, db, f.root, [f.pm.sessionId, second.sessionId], f.folder);
    expect(await node.run(read, HUB_EXIT.rejected, session)).toContain("权限");
    expect(db.all("SELECT json_extract(params,'$.workerId') AS id FROM actions WHERE status='pending' AND type='worktree.create' ORDER BY id"))
      .toEqual([{ id: 1 }, { id: 4 }]);
    expect([briefs(db, 2), briefs(db, 3)]).toEqual([0, 0]);

    expect(await node.run(["worker", "end", "2"], HUB_EXIT.ok)).toContain("从没开工");
    expect([briefs(db, 3), preps(db, 3)]).toEqual([0, 0]);
    expect(await node.run(["worker", "end", "1"], HUB_EXIT.ok)).toContain("同队的 Worker #3 已轮到");
    expect(await node.run(["worker", "end", "1"], HUB_EXIT.ok)).toContain("什么也没做");
    expect([briefs(db, 2), preps(db, 2), briefs(db, 3), preps(db, 3)]).toEqual([0, 0, 1, 1]);
    expect(db.get<{ text: string }>("SELECT text FROM messages WHERE worker_id=3 AND sender='pm'")!.text).toMatch(/^你是 Worker #3（C）。[\s\S]*# 你的任务\n\nTask C$/);
    expect(await node.run(["worker", "show", "3"], HUB_EXIT.ok)).toContain("队列 lab：它在队首，已按原流程开工");
    await node.close();
    ledger.close();
    db.close();
  } finally {
    rmSync(f.root, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  }
});

it("finds the original PM report by title and opens it by message ID through the CLI", async () => {
  const f = workerOpsFixture();
  const node = await serve(f.ledger, f.db, f.root, [f.pm.sessionId], f.folder);
  try {
    const job = { title: "Inventory", task: "Count items", noWorktree: true };
    const worker = f.hub("worker.start", job).data.worker.id;
    f.begin(worker);
    f.emit(worker, { type: "agent.text", uuid: "count", at: f.now(),
      text: `${REPORT_START}\n状态: 做完了\n摘要: Counted items\n${REPORT_END}` });
    f.end(worker);
    const reader = f.hub("worker.start", { ...job, title: "Reader", history: ["work"], requestId: "read" }).data.worker.id;
    const read = (args: string[], code: number = HUB_EXIT.ok) => node.run(["history", "work", ...args], code, f.sessionOf(reader));
    expect(await node.run(["help", "history"], HUB_EXIT.ok)).toContain("--worker W [--message M]");
    const { records } = JSON.parse(await read(["Inventory", "--json"]));
    expect(records).toMatchObject([{ worker, task: job.task }, { worker, message: expect.any(Number), text: expect.stringContaining("Counted items") }]);
    const target = ["--worker", String(worker)];
    expect(JSON.parse(await read(target)).records).toEqual([records[0]]);
    const exact = [...target, "--message", String(records[1].message)];
    expect(JSON.parse(await read(exact)).records).toEqual([records[1]]);
    await read(["--message", String(records[1].message)], HUB_EXIT.usage);
    await read([...target, "--report", "1"], HUB_EXIT.usage);
    expect(await node.run(["worker", "show", String(worker), "--report", "1"], HUB_EXIT.ok)).toContain("Counted items");
    await node.run(["worker", "revoke-history", String(reader)], HUB_EXIT.ok);
    expect(await read(exact, HUB_EXIT.rejected)).toContain("权限");
  } finally {
    await node.close();
    await f.close();
  }
});
