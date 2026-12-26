import { FakeHubLedger } from "../daemon/agent-api/fake-ledger.ts";
import { LedgerRequestError } from "../shared/ledger.ts";
import { Readable } from "node:stream";
import { join } from "node:path";
import { expect, it } from "vitest";
import { saveTriggerEventIn } from "../daemon/ledger/trigger-store.ts";
import { workerOpsFixture } from "../daemon/ledger/test-helpers.ts";
import { startAgentApi } from "../daemon/agent-api/server.ts";
import { createSessionTokens } from "../daemon/agent-api/tokens.ts";
import { ENV_HUB_SOCK, ENV_HUB_TOKEN, HUB_EXIT } from "../shared/hub.ts";
import { resolveHubPaths } from "../shared/paths.ts";
import { runHub } from "./cli.ts";

it("dispatches through an isolated CLI socket, reads evidence and rejects stale moves", async () => {
  const f = workerOpsFixture({ beforeWorkerStart: () => [
    { triggerId: 15, result: "match", factsKey: "M1", evidence: "Worker #1" },
  ] });
  f.db.run("INSERT INTO triggers(id,pm_id,name,command,body,created_at,updated_at) VALUES(15,?,'check','','Check prior work',1,1)", f.pm.pm.id);
  saveTriggerEventIn(f.db, 15, { kind: "before-worker-start" });
  const tokens = createSessionTokens();
  const api = await startAgentApi({
    ledger: f.ledger, tokens, runDir: join(f.root, "run"),
    hubSock: process.platform === "win32" ? resolveHubPaths({}, f.root).hubSock : join(f.root, "run", "test.sock"),
    probeWorkspace: async () => ({ kind: "ok", isRepoWithCommit: false, hasUncommittedChanges: false }),
  });
  const call = async (argv: string[], expected: number = HUB_EXIT.ok) => {
    let output = "";
    const stream = { write: (s: string) => { output += s; } };
    const exit = await runHub({
      argv, cwd: f.folder, env: { [ENV_HUB_TOKEN]: tokens.issue(f.pm.sessionId), [ENV_HUB_SOCK]: api.socketPath },
      stdin: () => Readable.from(["Do this independently"]), stdout: stream, stderr: stream,
    });
    expect(exit, output).toBe(expected);
    return output;
  };
  try {
    const title = "Export G88";
    const start = ["worker", "start", "--title", title, "--stdin"];
    const a = Number(/#(\d+)/.exec(await call([...start, "--group", "12"]))![1]);
    f.begin(a);
    f.emit(a, { type: "agent.text", uuid: "a", text: "First investigation", at: f.now() });
    f.end(a);
    await call(["worker", "end", String(a)]);
    const args = [...start, "--new-group", "Export", "--include", String(a), "--request-id", "retry"];
    const receipts = await Promise.all([call(args), call(args)]);
    const groupIds = () => f.db.all<{ id: number }>("SELECT id FROM task_groups ORDER BY id").map(g => String(g.id));
    const groups = groupIds();
    expect(groups).toHaveLength(1);
    const id = groups[0]!;
    const workers = f.db.all<{ id: number }>("SELECT id FROM workers ORDER BY id");
    expect(workers).toHaveLength(2);
    const workerId = workers[1]!.id;
    const started = receipts.find(text => text.startsWith(`已派出 Worker #${workerId}“${title}”`));
    expect(started?.split("\n")).toContain(`任务组 G${id} Export，已纳入 #${a}，请求号 retry`);
    expect(receipts.map(text => text.trim())).toContain(`此前已派 #${workerId} 到 G${id}，没有重复派工`);
    expect(f.db.all("SELECT id FROM actions WHERE type='session.start'")).toHaveLength(2);
    const reports = await call(["group", "show", id, "--worker", String(a)]);
    expect(reports).toContain("加入前");
    const msg = /M(\d+)/.exec(reports)![1]!;
    expect(await call(["group", "show", id, "--message", msg])).toContain("First investigation");
    const secondReceipt = await call([...start, "--new-group", "Export"]);
    const groupsAfterSecond = groupIds();
    expect(groupsAfterSecond).toEqual([id, expect.any(String)]);
    const second = groupsAfterSecond[1]!;
    expect(secondReceipt).toMatch(new RegExp(`^任务组 G${second} Export，请求号 `, "m"));
    const next = [...start, "--group-id", id];
    const reminder = await call(next, HUB_EXIT.rejected);
    expect(reminder).toContain("尚未派出 Worker");
    expect(reminder).toContain("Check prior work");
    const flags = reminder.trim().split("\n").at(-1)!.split(" ");
    expect(flags).toEqual(["--request-id", expect.stringMatching(/^[0-9a-f-]{36}$/), "--confirm-start", expect.any(String)]);
    await call([...next, ...flags.slice(2)], HUB_EXIT.usage);
    await call([...start, ...flags], HUB_EXIT.usage);
    await call([...next, ...flags, ...flags.slice(2)], HUB_EXIT.usage);
    expect(await call([...next, ...flags])).toContain(`请求号 ${flags[1]}`);
    expect(await call([...next, ...flags.slice(0, 2)])).toContain("没有重复派工");
    expect(await call(["group", "show", "--name", "Export"])).toMatch(new RegExp(`^G${second} Export`, "m"));
    await call(["group", "set", id, "--name", "Release"]);
    expect(await call(["group", "show", "--name", "Export"])).toContain("旧名");
    const move = ["group", "set", second, "--add", String(a)];
    expect(await call(move, HUB_EXIT.rejected)).toContain("--from");
    await call([...move, "--from", id]);
    expect(await call(["group", "show", id, "--history"])).toMatch(new RegExp(`#${a} 移出，移到 G${second}$`, "m"));
    await call(["group", "set", second, "--remove", String(a)]);
    await call([...start, "--group-id", id, "--group", "12"], HUB_EXIT.usage);
    await call([...start, "--group-id", id, "--group-id", second], HUB_EXIT.usage);
    await call(["group", "show", id, "--worker", String(a)], HUB_EXIT.rejected);
    await call(["group", "set", id, "--add", String(a), "--remove", String(a)], HUB_EXIT.usage);
    await call(["group", "show", "--name", "x\ny"], HUB_EXIT.usage);
  } finally {
    await api.close();
    await f.close();
  }
});

it("reports an unsupported old daemon without silently dispatching an ungrouped worker", async () => {
  const f = workerOpsFixture();
  const tokens = createSessionTokens();
  const ledger = new FakeHubLedger();
  ledger.failWith = new LedgerRequestError("invalid", "参数不对：多了 groupId");
  const api = await startAgentApi({ ledger, tokens, runDir: join(f.root, "run"),
    hubSock: process.platform === "win32" ? resolveHubPaths({}, f.root).hubSock : join(f.root, "run", "old.sock") });
  try {
    let stderr = "";
    const code = await runHub({ argv: ["worker", "start", "--title", "Task", "--group-id", "12", "--stdin"],
      env: { [ENV_HUB_TOKEN]: tokens.issue(f.pm.sessionId), [ENV_HUB_SOCK]: api.socketPath }, cwd: f.folder,
      stdin: () => Readable.from(["Task"]), stdout: { write: () => undefined }, stderr: { write: s => { stderr += s; } } });
    expect(code).toBe(HUB_EXIT.rejected);
    expect(stderr).toContain("不支持任务组");
    expect(ledger.calls).toMatchObject([{ command: "worker.start", args: { groupId: 12 } }]);
  } finally {
    await api.close();
    await f.close();
  }
});
