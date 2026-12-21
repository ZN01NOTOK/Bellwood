// Worker queue end to end: real daemon, fake claude, real hub CLI typed by the PM, temp git repos and a setup marker.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HUB_COMMAND, REPORT_END, REPORT_START, workerEventOf, type StateSnapshot } from "../../src/shared/index.ts";
import { openDatabase } from "../../src/daemon/store/index.ts";
import type { FakeStep } from "../fake-claude/fake-claude.ts";
import { Client, makeEnv, messagesOf, sleep, waitUntil, type E2eEnv } from "./harness.ts";
import { sandboxAllowsNestedSandbox } from "../sandbox-probes.ts";

const hub = HUB_COMMAND;
let env: E2eEnv;
afterEach(async () => { await env?.cleanup(); });

const report = (summary: string) => `${summary}。\n\n${REPORT_START}\n状态: 做完了\n摘要: ${summary}\n${REPORT_END}`;
const bash = (command: string): FakeStep => ({ bash: command });
const start = (title: string, flags = " --queue lab") => bash(`${hub} worker start --title "${title}"${flags} --stdin <<'EOF'\nTask ${title}\nEOF`);
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });

function repo(name: string): string {
  const dir = join(env.dir, "code", name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# demo\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return realpathSync.native(dir);
}

function query<T>(sql: string, ...params: number[]): T[] {
  const db = openDatabase(join(env.home, "state", "hub.sqlite"));
  try { return db.all<T>(sql, ...params); } finally { db.close(); }
}

const sessionOf = (id: number) => query<{ id: number }>("SELECT id FROM agent_sessions WHERE worker_id=? ORDER BY generation DESC LIMIT 1", id)[0]!.id;
const procs = (id: number) => env.procsOf(sessionOf(id));
const briefs = (id: number) => query<{ n: number }>("SELECT count(*) n FROM messages WHERE worker_id=? AND sender='pm'", id)[0]!.n;
const markers = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
const reports = (state: StateSnapshot, conversationId: number) =>
  messagesOf(state, conversationId).flatMap((m) => {
    const meta = workerEventOf(m);
    return meta?.event === "report" ? [meta.workerId] : [];
  });
const waitReport = (client: Client, conversationId: number, workerId: number) =>
  waitUntil(`report from #${workerId}`, async () => (reports(await client.state(), conversationId).includes(workerId) ? true : undefined), 30_000);
/** Outputs of the PM's hub commands whose text contains `needle`, once `count` of them have finished and been logged. */
const runsOf = (needle: string, count = 1) =>
  waitUntil(`${count} finished run(s) of ${needle}`, () => {
    const found = env.bashRuns().filter((r) => r.command.includes(needle)).map((r) => r.output);
    return found.length >= count ? found : undefined;
  }, 20_000);
const title = (t: string) => `--title "${t}"`;

describe("worker queue end to end", { timeout: 120_000 }, () => {
  it.skipIf(!sandboxAllowsNestedSandbox())("runs A, B, C one after another across a restart, cancels the middle one, and leaves plain and other-project dispatch alone", async () => {
    env = makeEnv();
    const dir = repo("one");
    const other = repo("two");
    const marks = join(env.dir, "setup-markers");
    env.setScript({
      sessions: [
        { role: "pm", promptIncludes: ["队列乙的习惯"], script: { inputTurns: [{ textPrefix: "QUEUE-X", turn: { steps: [start("X"), { text: "派了" }] } }], defaultTurn: { steps: [{ text: "收到" }] } } },
        {
          role: "pm",
          script: {
            inputTurns: [
              { textPrefix: "QUEUE-GO", turn: { steps: [bash(`${hub} project setup --stdin <<'EOF'\nbasename "$AGENT_HUB_WORKTREE_PATH" >> '${marks}'\nEOF`), start("A"), start("B"), start("C"), start("E", ""), { text: "派了" }] } },
              { textPrefix: "QUEUE-CANCEL", turn: { steps: [bash(`${hub} worker list`), bash(`${hub} worker send 2 --stdin <<'EOF'\nhurry\nEOF`), bash(`${hub} worker end 2`), { text: "取消了 B" }] } },
              { textPrefix: "QUEUE-END", turn: { steps: [bash(`${hub} worker end 1`), bash(`${hub} worker end 1`), { text: "A 收工" }] } },
            ],
            defaultTurn: { steps: [{ text: "收到" }] },
          },
        },
        { role: "worker", script: { defaultTurn: { steps: [{ text: report("好了") }] } } },
      ],
    });
    let daemon = await env.start();
    let client = await Client.login(daemon);
    const pm = await client.createPm({ name: "甲", persona: "队列甲的习惯", folder: dir });
    await client.post(pm.conversationId, "QUEUE-GO");
    await waitReport(client, pm.conversationId, 1);
    await waitReport(client, pm.conversationId, 4);
    const [a, b, c, e] = await Promise.all(["A", "B", "C", "E"].map(async (t) => (await runsOf(title(t)))[0]!));
    expect(a).toContain("队列 lab：它在队首");
    expect(b).toMatch(/等 #1 收工[\s\S]*尚未开工/);
    expect(c).toMatch(/前面还有 2 个/);
    expect(e).not.toContain("队列");
    expect(markers(marks).sort()).toEqual(["1", "4"]);
    expect([procs(2), procs(3), briefs(2), briefs(3)]).toEqual([[], [], 0, 0]);

    const second = await client.createPm({ name: "乙", persona: "队列乙的习惯", folder: other });
    await client.post(second.conversationId, "QUEUE-X");
    await waitReport(client, second.conversationId, 5);
    expect((await runsOf(title("X")))[0]).toContain("它在队首");

    await daemon.terminate();
    daemon = await env.start();
    client = await Client.login(daemon);
    await sleep(3_000);
    expect(markers(marks).sort()).toEqual(["1", "4"]);
    expect([procs(2), procs(3), briefs(2), briefs(3)]).toEqual([[], [], 0, 0]);

    await client.post(pm.conversationId, "QUEUE-CANCEL");
    await waitUntil("B cancelled", () => (query<{ status: string }>("SELECT status FROM workers WHERE id=2")[0]!.status === "ended" ? true : undefined), 20_000);
    const [list, send, end] = await Promise.all([`${hub} worker list`, "worker send 2", "worker end 2"].map(async (c) => (await runsOf(c))[0]!));
    expect(list).toMatch(/#2 B，排队中（队列 lab，等 #1 收工，未开工）/);
    expect(send).toContain("还在排队");
    expect(end).toContain("从没开工");
    await sleep(1_000);
    expect([procs(2), procs(3), briefs(3)]).toEqual([[], [], 0]);

    await client.post(pm.conversationId, "QUEUE-END");
    await waitReport(client, pm.conversationId, 3);
    const [handoff, repeat] = await runsOf("worker end 1", 2);
    expect(handoff).toContain("同队的 Worker #3 已轮到");
    expect(repeat).toContain("什么也没做");
    expect(procs(2)).toEqual([]);
    expect(procs(3)).toHaveLength(1);
    expect(briefs(3)).toBe(1);
    expect(env.stdinTextsOf(procs(3)[0]!.pid)[0]).toMatch(/^你是 Worker #3（C）。[\s\S]*# 你的任务\n\nTask C/);
    expect(markers(marks).filter((m) => m === "2")).toEqual([]);
    expect(markers(marks).filter((m) => m === "3")).toEqual(["3"]);
    expect(markers(marks).filter((m) => ["1", "2", "3"].includes(m))).toEqual(["1", "3"]);
    expect(query<{ w: number }>("SELECT worker_id w FROM messages WHERE sender='pm' AND worker_id IN (1, 2, 3) ORDER BY id").map((r) => r.w)).toEqual([1, 3]);
    expect(query<{ id: number; status: string }>("SELECT id, status FROM workers WHERE id IN (1, 2, 3) ORDER BY id")).toEqual([
      { id: 1, status: "ended" }, { id: 2, status: "ended" }, { id: 3, status: "open" },
    ]);
    await daemon.terminate();
  });
});
