// Independent review end to end: real daemon, real hub CLI with the PM's token, fake claude, temporary repository and bare remote.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { osSandboxAvailable } from "../../src/daemon/driver/write-scope.ts";
import { openDatabase } from "../../src/daemon/store/index.ts";
import { REPORT_END, REPORT_START, type ReviewEvidence } from "../../src/shared/index.ts";
import type { FakeStep } from "../fake-claude/fake-claude.ts";
import { sandboxAllowsNestedSandbox } from "../sandbox-probes.ts";
import { Client, makeEnv, waitForStatus, waitUntil, type E2eEnv, type RunningDaemon } from "./harness.ts";

const canRunWorkers = process.platform === "darwin" ? sandboxAllowsNestedSandbox() : process.platform === "linux" && osSandboxAvailable();

// Answers as the SSH host; the hold file freezes a read so the daemon can be stopped in the middle of verification.
const TRANSPORT = `case "$*" in *receive-pack*) exec git receive-pack "$REVIEW_BARE";; esac
if [ -e "$REVIEW_HOLD" ]; then : > "$REVIEW_HOLD.hit"; while [ -e "$REVIEW_HOLD" ]; do sleep 0.1; done; fi
exec git upload-pack "$REVIEW_BARE"
`;

let env: E2eEnv;
afterEach(async () => { await env?.cleanup(); });

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();

function query<T>(sql: string, ...params: number[]): T[] {
  const db = openDatabase(join(env.home, "state", "hub.sqlite"));
  try { return db.all<T>(sql, ...params); } finally { db.close(); }
}

const evidenceOf = (id: number) => query<{ json: string }>("SELECT evidence_json json FROM worker_review_results WHERE worker_id=?", id)
  .map(row => JSON.parse(row.json) as ReviewEvidence);
const settled = (id: number) => waitUntil(`verification of #${id}`, () => {
  const [evidence] = evidenceOf(id);
  return evidence && evidence.verification !== "pending" ? evidence : undefined;
}, 30_000);
const notices = (id: number) => query("SELECT id FROM messages WHERE worker_id=? AND sender='system' AND json_extract(meta,'$.event')='report' AND status IS NOT NULL", id);
const report = (verdict: string, sha: string): FakeStep =>
  ({ text: `Checked.\n\n${REPORT_START}\n状态: 做完了\n摘要: Checked\n结论: ${verdict}\n验证提交: ${sha}\n${REPORT_END}` });

it.skipIf(!canRunWorkers)("binds PASS to H1, refuses it for H2, survives a stop during verification, and closes after FAIL", { timeout: 120_000 }, async () => {
  env = makeEnv();
  const dir = join(env.dir, "code", "foo");
  const bare = join(env.dir, "remote.git");
  const hold = join(env.dir, "hold");
  const go = join(env.dir, "go");
  mkdirSync(dir, { recursive: true });
  git(env.dir, "init", "-q", "--bare", "-b", "main", bare);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", "git@forge.invalid:org/repo.git");
  git(dir, "switch", "-qc", "topic");
  const publish = () => {
    git(dir, "commit", "-q", "--allow-empty", "-m", "change");
    git(dir, "push", "-q", bare, "topic");
    return git(dir, "rev-parse", "HEAD");
  };
  const h1 = publish();
  writeFileSync(join(env.dir, "transport.sh"), TRANSPORT);
  const start = () => env.start({ env: {
    GIT_SSH_COMMAND: `sh ${join(env.dir, "transport.sh")}`, GIT_SSH_VARIANT: "ssh", REVIEW_BARE: bare, REVIEW_HOLD: hold,
  } });
  const worker = (...steps: FakeStep[]) => env.setScript({
    sessions: [{ role: "worker", script: { defaultTurn: { steps } } }], defaultTurn: { steps: [{ text: "ok" }] },
  });

  let daemon: RunningDaemon = await start();
  const client = await Client.login(daemon);
  const pm = await client.createPm({ name: "PM", persona: "", folder: dir });
  await waitForStatus(client, await client.post(pm.conversationId, "hello"), "replied", 20_000);
  const pmSession = query<{ id: number }>("SELECT id FROM agent_sessions WHERE conversation_id=?", pm.conversationId)[0]!.id;
  const hub = async (args: string[], stdin?: string) => {
    const { pid } = env.procsOf(pmSession).at(-1)!;
    const { code, stdout, stderr } = await env.runHub(pid, args, { stdin });
    return { code, out: stdout + stderr };
  };
  const dispatch = (sha: string, id: string) => hub(["worker", "start", "--title", "Audit", "--review-branch", "topic",
    "--expect-commit", sha, "--request-id", id, "--stdin"], "Check the export");
  const workers = () => query<{ id: number; status: string }>("SELECT id,status FROM workers ORDER BY id");

  worker({ bash: "git rev-parse HEAD; git branch --show-current; git push origin HEAD:refs/heads/topic" }, report("PASS", h1));
  expect(await dispatch(h1, "first")).toMatchObject({ code: 0 });
  expect(await dispatch(h1, "first")).toMatchObject({ code: 0 });
  expect(await settled(1)).toMatchObject({ verification: "verified", reportedVerdict: "PASS", sha: h1 });
  expect(workers()).toHaveLength(1);
  const [ran] = env.bashRuns();
  expect(ran!.output.split("\n")[0]).toBe(h1);
  expect(ran!.output).toContain("不能推送");
  expect(git(bare, "rev-parse", "topic")).toBe(h1);
  const matched = await hub(["worker", "show", "1"]);
  expect(matched.out).toContain("核验成功");
  expect(matched.out).toContain("当前目标仍匹配");

  const h2 = publish();
  const stale = await hub(["worker", "show", "1"]);
  expect(stale.out).toContain(`旧结论不适用。当前提交：${h2}`);
  expect(stale.out).not.toContain("当前目标仍匹配");
  expect(await dispatch(h1, "stale")).toMatchObject({ code: 1, out: expect.stringContaining(h2) });
  expect(workers()).toHaveLength(1);

  worker({ waitFile: go }, report("FAIL", h2));
  expect(await dispatch(h2, "second")).toMatchObject({ code: 0 });
  const session = await waitUntil("reviewer session", () => query<{ id: number }>("SELECT id FROM agent_sessions WHERE worker_id=2")[0]?.id);
  await waitUntil("reviewer process", () => env.procsOf(session)[0], 30_000);
  writeFileSync(hold, "");
  writeFileSync(go, "");
  await waitUntil("held verification", () => existsSync(hold + ".hit") || undefined, 30_000);
  await daemon.terminate();
  expect(evidenceOf(2)).toMatchObject([{ verification: "pending", reportedVerdict: "FAIL" }]);
  expect(query("SELECT status,attempts FROM actions WHERE type='review.verify' ORDER BY id DESC LIMIT 1")).toEqual([{ status: "pending", attempts: 0 }]);
  expect(notices(2)).toHaveLength(0);
  rmSync(hold);

  daemon = await start();
  expect(await settled(2)).toMatchObject({ verification: "verified", reportedVerdict: "FAIL", sha: h2 });
  expect(notices(2)).toHaveLength(1);
  const again = await Client.login(daemon);
  await waitForStatus(again, await again.post(pm.conversationId, "continue"), "replied", 20_000);
  expect(await hub(["worker", "end", "2"])).toMatchObject({ code: 0 });
  const closed = await hub(["worker", "show", "2"]);
  expect(closed.out).toMatch(/已收工[\s\S]*原报告结论 FAIL/);
  expect(workers()).toMatchObject([{ id: 1, status: "open" }, { id: 2, status: "ended" }]);

  worker(report("PASS", h2));
  expect(await hub(["worker", "start", "--title", "Review", "--readonly", "--stdin"], "Look around")).toMatchObject({ code: 0 });
  await waitUntil("ordinary report", () => notices(3)[0], 30_000);
  expect((await hub(["worker", "show", "3"])).out).not.toContain("审查目标");
  expect(evidenceOf(3)).toEqual([]);
  expect(query("SELECT worker_id FROM worker_review_requests")).toEqual([{ worker_id: 1 }, { worker_id: 2 }]);
});
