import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startAgentApi } from "../daemon/agent-api/server.ts";
import { createSessionTokens } from "../daemon/agent-api/tokens.ts";
import { workerOpsFixture } from "../daemon/ledger/test-helpers.ts";
import { ENV_HUB_SOCK, ENV_HUB_TOKEN, HUB_EXIT, hubPath } from "../shared/hub.ts";
import { ROUTER_DISPATCH_AGENT_PATH } from "../shared/router.ts";
import { resolveHubPaths } from "../shared/paths.ts";
import { runHub } from "./cli.ts";
import { parseCommand } from "./parse.ts";
import { parseHubEndpoint, post } from "./transport.ts";

it("leaves remote selection to the project unless the PM chooses a scope", () => {
  const target = { branch: "main", expectedCommit: "a".repeat(40) };
  const args = ["worker", "start", "--title", "Check", "--stdin", "--review-branch", target.branch, "--expect-commit", target.expectedCommit];
  const parse = (...flags: string[]) => parseCommand([...args, ...flags], {}, process.cwd()).body;
  expect(parse().review).toEqual(target);
  expect(parse("--review-local").review).toEqual({ ...target, scope: "local" });
  expect(parse("--review-remote", "up").review).toEqual({ ...target, scope: "remote", remote: "up" });
  expect(() => parse("--queue", "q")).toThrow(/--queue/);
});

it("uses this endpoint's PM capabilities without downgrading a combined request on old or newer peers", async () => {
  const paths: string[] = [];
  let response = "";
  const server = createServer((req, res) => {
    paths.push(req.url!);
    req.resume();
    res.end(response);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const env = { [ENV_HUB_TOKEN]: "test", [ENV_HUB_SOCK]: "tcp://127.0.0.1:" + (server.address() as AddressInfo).port };
  const start = ["worker", "start", "--title", "Work", "--stdin"];
  const call = async (argv: string[]) => {
    let error = "";
    const code = await runHub({ env, argv, cwd: process.cwd(), stdin: () => Readable.from(["Do work"]),
      stdout: { write: () => {} }, stderr: { write: s => { error += s; } } });
    expect(code).toBe(HUB_EXIT.rejected);
    return error;
  };
  try {
    response = "unreadable";
    expect(await call([...start, "--new-group", "Project", "--request-id", "retry"])).toContain("--request-id retry");
    expect(paths.splice(0)).toEqual([hubPath("worker.start")]);
    const args = [...start, "--takeover", "3", "--workspace-revision", "1", "--slot", "lab"];
    const old = { version: 1, groups: true, taskGraphs: "full" };
    response = JSON.stringify({ ok: true, data: { role: "pm", workCapabilities: old } });
    expect(await call([...start, "--review-branch", "main", "--expect-commit", "a".repeat(40)])).toContain("review");
    expect(paths.splice(0)).toEqual([hubPath("status")]);
    const all = { ...old, takeover: true, resourceClaims: true };
    for (const [capabilities, expected] of [
      [undefined, "takeover、resourceClaims"], [old, "takeover、resourceClaims"],
      [{ ...all, version: 2 }, "takeover、resourceClaims"], [{ ...all, takeover: "true" }, "takeover"],
      [all, "客户端"], [{ ...old, takeover: true }, "resourceClaims"],
    ] as const) {
      response = JSON.stringify({ ok: true, data: { role: "pm", workCapabilities: capabilities } });
      expect(await call(args)).toContain(expected);
      expect(paths.splice(0)).toEqual([hubPath("status")]);
    }
    response = JSON.stringify({ ok: false, code: "unauthorized", message: "expired" });
    expect(await call(args)).toContain("expired");
    expect(paths).toEqual([hubPath("status")]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("keeps the CLI on the target's status route for reserved operations", async () => {
  const f = workerOpsFixture();
  const tokens = createSessionTokens();
  const api = await startAgentApi({ ledger: f.ledger, tokens, runDir: join(f.root, "run"),
    hubSock: process.platform === "win32" ? resolveHubPaths({}, f.root).hubSock : join(f.root, "run", "p.sock") });
  const run = async (args: string[], expected: number) => {
    let output = "";
    const stream = { write: (s: string) => { output += s; } };
    const exit = await runHub({
      argv: ["worker", ...args], cwd: f.folder, stdin: () => Readable.from(["Task"]), stdout: stream, stderr: stream,
      env: { [ENV_HUB_TOKEN]: tokens.issue(f.pm.sessionId), [ENV_HUB_SOCK]: api.socketPath },
    });
    expect(exit, output).toBe(expected);
    return output;
  };
  try {
    const start = ["start", "--title", "Work", "--stdin"];
    const id = /#(\d+)/.exec(await run([...start, "--no-worktree"], HUB_EXIT.ok))![1]!;
    const commands = () => f.db.all("SELECT command FROM hub_calls WHERE command LIKE 'worker.%'");
    expect(commands()).toEqual([{ command: "worker.start" }]);
    for (const [path, body] of [
      [hubPath("worker.start") + "?slot=lab", { title: "T", task: "Work", noWorktree: true }],
      [hubPath("worker.end") + "?keepWorktree=true", { workerId: Number(id) }],
      ["/hub/cli?keepWorktree=true", { argv: ["worker", "end", id], cwd: f.folder }],
      [ROUTER_DISPATCH_AGENT_PATH + "?slot=lab", { op: "worker-start", device: "local", projectId: f.project.id, title: "T", task: "Work" }],
    ] as const) {
      const reply = await post(parseHubEndpoint(api.socketPath)!, path, tokens.issue(f.pm.sessionId), JSON.stringify(body), 5000);
      expect(reply.kind === "response" && JSON.parse(reply.body)).toMatchObject({ ok: false, code: "invalid" });
    }
    for (const args of [[...start, "--slot", "lab", "--new-group", "Work"], [...start, "--takeover", id, "--workspace-revision", "1"],
      ["end", id, "--keep-worktree"], ["show", id, "--workspace"]]) {
      expect(await run(args, HUB_EXIT.rejected)).toContain("不支持");
    }
    for (const flags of [["--slot", "bad slot"], ["--slot", "a", "--slot", "b"], ["--takeover", id], ["--review-branch", "main"], ["--slots", "lab"]]) {
      await run([...start, ...flags], HUB_EXIT.usage);
    }
    expect(commands()).toEqual([{ command: "worker.start" }]);
    expect(f.db.all("SELECT id FROM hub_calls WHERE command='status'")).toHaveLength(4);
    expect(f.db.all("SELECT id FROM workers WHERE status!='ended'")).toEqual([{ id: Number(id) }]);
  } finally {
    await api.close();
    await f.close();
  }
});
