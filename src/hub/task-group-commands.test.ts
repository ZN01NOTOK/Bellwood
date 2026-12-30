import { FakeHubLedger } from "../daemon/agent-api/fake-ledger.ts";
import { LedgerRequestError } from "../shared/ledger.ts";
import { Readable } from "node:stream";
import { join } from "node:path";
import { expect, it } from "vitest";
import { workerOpsFixture } from "../daemon/ledger/test-helpers.ts";
import { startAgentApi } from "../daemon/agent-api/server.ts";
import { createSessionTokens } from "../daemon/agent-api/tokens.ts";
import { ENV_HUB_SOCK, ENV_HUB_TOKEN, HUB_EXIT, hubPath } from "../shared/hub.ts";
import { resolveHubPaths } from "../shared/paths.ts";
import { runHub } from "./cli.ts";
import { parseCommand } from "./parse.ts";

it.each(["1", "G1"])("uses %s as the same numeric group across commands", id => {
  const body = (...args: string[]) => parseCommand(args, {}, "/tmp").body;
  expect(body("group", "show", id)).toEqual({ groupId: 1 });
  expect(body("group", "set", id, "--status", "closed")).toMatchObject({ groupId: 1, status: "closed" });
  expect(body("group", "set", "2", "--add", "5", "--from", id)).toEqual({ groupId: 2, add: [5], fromGroupId: 1 });
  expect(body("worker", "start", "--title", "Check", "--stdin", "--group-id", id)).toMatchObject({ groupId: 1 });
  const event = ["--event", "report", "--group-id", id];
  for (const args of [["add", "--name", "Check", "--stdin"], ["edit", "2"], ["test"]]) {
    expect(body("trigger", ...args, ...event)).toMatchObject({ event: { groupId: 1 } });
  }
  expect(body("trigger", "test", "2", "--group-id", id)).toEqual({ triggerId: 2, groupId: 1 });
});

it("keeps the G prefix exclusive to valid task group IDs", () => {
  const parse = (...args: string[]) => parseCommand(args, {}, "/tmp");
  for (const id of ["G", "G0", "G01", "GG1", "G-1", "G1x", "G9007199254740992"]) {
    expect(() => parse("group", "show", id)).toThrow(/正整数/);
  }
  for (const flag of ["--worker", "--message", "--limit"]) {
    expect(() => parse("group", "show", "1", flag, "G1")).toThrow(/正整数/);
  }
  expect(() => parse("group", "set", "1", "--add", "G1")).toThrow(/正整数/);
  expect(() => parse("group", "set", "G1", "--add", "5", "--from", "1")).toThrow(/参数无效/);
  expect(parse("group", "show", "--name", "G1").body).toEqual({ name: "G1" });
});

it("dispatches through an isolated CLI socket, reads evidence and rejects stale moves", async () => {
  const f = workerOpsFixture();
  const tokens = createSessionTokens();
  const api = await startAgentApi({
    ledger: f.ledger, tokens, runDir: join(f.root, "run"),
    hubSock: process.platform === "win32" ? resolveHubPaths({}, f.root).hubSock : join(f.root, "run", "test.sock"),
  });
  const call = async (argv: string[], expected: number = HUB_EXIT.ok, text = "Do this independently") => {
    let output = "";
    const stream = { write: (s: string) => { output += s; } };
    const exit = await runHub({
      argv, cwd: f.folder, env: { [ENV_HUB_TOKEN]: tokens.issue(f.pm.sessionId), [ENV_HUB_SOCK]: api.socketPath },
      stdin: () => Readable.from([text]), stdout: stream, stderr: stream,
    });
    expect(exit, output).toBe(expected);
    return output;
  };
  try {
    const title = "Export G88";
    const start = ["worker", "start", "--title", title, "--stdin"];
    const a = Number(/#(\d+)/.exec(await call([...start, "--group", "12"]))![1]);
    f.begin(a);
    f.emit(a, { type: "agent.text", uuid: "a", text: "=== 汇报 ===\n状态: 做完了\n摘要: First investigation\n=== 汇报结束 ===", at: f.now() });
    f.end(a);
    const trial = ["trigger", "test", "--event", "report"];
    expect(await call([...trial, "--status", "done"])).toContain("符合 1 次，无法判断 0 次");
    expect(await call([...trial, "--status", "problem"])).toContain("符合 0 次，无法判断 0 次");
    const serial = [...trial, "--serial", "2"];
    expect(await call(serial)).toContain("符合 0 次，无法判断 0 次");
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
    expect(reports).toContain("加入前，当时未归组");
    expect(await call(serial)).toContain("符合 0 次，无法判断 0 次");
    const msg = /M(\d+)/.exec(reports)![1]!;
    expect(await call(["group", "show", id, "--message", msg])).toContain("First investigation");
    const secondReceipt = await call([...start, "--new-group", "Export"]);
    const groupsAfterSecond = groupIds();
    expect(groupsAfterSecond).toEqual([id, expect.any(String)]);
    const second = groupsAfterSecond[1]!;
    expect(secondReceipt).toMatch(new RegExp(`^任务组 G${second} Export，请求号 `, "m"));
    await call(["trigger", "add", "--name", "Check", "--event", "before-worker-start", "--group-id", id, "--stdin"],
      HUB_EXIT.ok, "Check prior work");
    const paths: string[] = [];
    api.app.server.on("request", req => paths.push(req.url!));
    const workersBefore = f.db.all("SELECT id FROM workers");
    const next = [...start, "--group-id", id];
    const reminder = await call(next, HUB_EXIT.rejected);
    expect(paths.splice(0)).toEqual([hubPath("worker.start")]);
    expect(f.db.all("SELECT id FROM workers")).toEqual(workersBefore);
    expect(reminder).toContain("尚未派出 Worker");
    expect(reminder).toContain("Check prior work");
    const flags = reminder.trim().split("\n").at(-1)!.split(" ");
    expect(flags).toEqual(["--request-id", expect.stringMatching(/^[0-9a-f-]{36}$/), "--confirm-start", expect.any(String)]);
    await call([...next, ...flags.slice(2)], HUB_EXIT.usage);
    await call([...start, ...flags], HUB_EXIT.usage);
    await call([...next, ...flags, ...flags.slice(2)], HUB_EXIT.usage);
    expect(await call([...next, ...flags])).toContain(`请求号 ${flags[1]}`);
    expect(paths.splice(0)).toEqual([hubPath("status"), hubPath("worker.start")]);
    expect(await call([...start, "--group-id", `G${id}`, ...flags])).toContain("没有重复派工");
    expect(paths.splice(0)).toEqual([hubPath("status"), hubPath("worker.start")]);
    expect(await call([...next, ...flags.slice(0, 2)])).toContain("没有重复派工");
    expect(f.db.all("SELECT id FROM workers")).toHaveLength(workersBefore.length + 1);
    expect(f.db.all("SELECT 1 FROM hub_calls WHERE args LIKE '%confirmStart%' OR result LIKE ?", "%" + flags[3] + "%")).toEqual([]);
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
    f.db.run("UPDATE messages SET meta=json_remove(meta,'$.taskGroupAtReport') WHERE id=?", Number(msg));
    const legacy = await call(serial);
    expect(legacy).toContain("符合 0 次，无法判断 1 次");
    expect(legacy).toContain(`Worker #${a}，unknown group_missing`);
    const close = ["group", "set", second, "--status", "closed"];
    expect(await call(close, HUB_EXIT.rejected)).toContain("在岗");
    const active = f.db.get<{ worker_id: number }>("SELECT worker_id FROM task_group_events WHERE group_id=? AND kind='joined' AND left_id IS NULL", Number(second))!;
    await call(["worker", "end", String(active.worker_id)]);
    expect(await call(["group", "set", `G${second}`, "--status", "closed"])).toContain("当前已收工");
    expect(await call(["group", "show", second])).toContain("（已收工）");
    expect(await call([...start, "--group-id", second], HUB_EXIT.rejected)).toContain("--status open");
    expect(await call(["group", "set", second, "--status", "open"])).toContain("当前未收工");
    expect(await call([...start, "--group-id", second])).toContain(`任务组 G${second}`);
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
