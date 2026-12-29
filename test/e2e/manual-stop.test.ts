// Stop and resume by hand end to end: real daemon, fake claude and the real hub CLI, across a restart.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HUB_COMMAND, systemEventOf, type Message } from "../../src/shared/index.ts";
import { openDatabase } from "../../src/daemon/store/index.ts";
import { sandboxAllowsNestedSandbox } from "../sandbox-probes.ts";
import { Client, makeEnv, messagesOf, sleep, waitForStatus, waitUntil, type E2eEnv } from "./harness.ts";

let env: E2eEnv;
afterEach(async () => { await env?.cleanup(); });

const eventsOf = async (client: Client, conversationId: number, event: string): Promise<Message[]> =>
  messagesOf(await client.state(), conversationId).filter(m => systemEventOf(m)?.event === event);
const stopNumber = (client: Client, conversationId: number) =>
  waitUntil("the stop record", async () => (await eventsOf(client, conversationId, "stopped"))[0]?.id);
const pidOf = (sessionId: number) => env.procsOf(sessionId).at(-1)!.pid;

async function boot(turns: object[]) {
  env = makeEnv();
  const folder = join(env.dir, "project");
  mkdirSync(folder);
  env.setScript({ sessions: [
    { role: "worker", script: { turns, defaultTurn: { steps: [{ text: "Worker done" }] } } },
    { role: "pm", script: { defaultTurn: { steps: [{ text: "OK" }] } } },
  ] } as never);
  const daemon = await env.start();
  const client = await Client.login(daemon);
  const pm = await client.createPm({ name: "PM", persona: "", folder });
  await waitForStatus(client, await client.post(pm.conversationId, "Hello"), "replied");
  const session = (await client.state()).sessions.find(s => s.conversationId === pm.conversationId)!.sessionId;
  return { daemon, client, conversation: pm.conversationId, session };
}

describe("manual stop end to end", { timeout: 60_000 }, () => {
  it("holds an immediate notice for a stopped PM through a chat and a restart, then releases it once on resume", async () => {
    const { daemon, client, conversation, session } = await boot([]);
    await client.stop(conversation);
    const stop = await stopNumber(client, conversation);
    const added = await env.runHub(pidOf(session), ["trigger", "add", "--name", "ping", "--now", "--on", `${HUB_COMMAND} clock --after 1s`, "--stdin"], { stdin: "Check the build" });
    expect(added.code, added.stderr).toBe(0);
    const notice = await waitUntil("the trigger notice", async () => (await eventsOf(client, conversation, "trigger.fire"))[0]?.id, 20_000);

    await waitForStatus(client, await client.post(conversation, "How far"), "replied");
    expect(env.stdinTexts().at(-1)).toContain(`停止编号 ${stop}`);
    expect((await env.runHub(pidOf(session), ["status"])).stdout).toContain("现在留着 1 条");

    expect(await daemon.terminate()).toEqual({ code: 0, signal: null });
    const again = client.withPort((await env.start()).port);
    await sleep(2_000);
    const state = await again.state();
    expect(messagesOf(state, conversation).find(m => m.id === notice)?.status).toBe("queued");
    expect(state.conversations.find(c => c.conversation.id === conversation)).toMatchObject({ heldNotices: 1 });

    await waitForStatus(again, await again.post(conversation, "Go on"), "replied");
    expect(env.stdinTexts().at(-1)).toBe("Go on");
    const stale = await env.runHub(pidOf(session), ["resume", String(stop - 1)]);
    expect(stale.code).not.toBe(0);
    expect(stale.stderr).toContain(String(stop));
    const resumed = await env.runHub(pidOf(session), ["resume", String(stop)]);
    expect(resumed).toMatchObject({ code: 0, stdout: expect.stringContaining("放出 1 条") });
    await waitForStatus(again, notice, "replied");
    expect(await env.runHub(pidOf(session), ["resume", String(stop)])).toEqual(resumed);
    expect(env.stdinTexts().filter(text => text.includes("Check the build"))).toHaveLength(1);
  });

  it.skipIf(!sandboxAllowsNestedSandbox())("rejects a late send to a stopped Worker and resumes it once with the stop number", async () => {
    const { client, session } = await boot([{ steps: [{ text: "Started" }, { sleepMs: 40_000 }] }]);
    const hub = (stdin: string, ...args: string[]) => env.runHub(pidOf(session), args, { stdin });
    const started = await hub("Long job", "worker", "start", "--no-worktree", "--title", "Job", "--stdin");
    expect(started.code, started.stderr).toBe(0);
    const worker = await waitUntil("the Worker's turn", () => {
      const db = openDatabase(join(env.home, "state", "hub.sqlite"));
      try {
        return db.get<{ id: number; conversation: number; session: number }>("SELECT worker_id id, conversation_id conversation, session_id session FROM messages WHERE sender='pm' AND status='processing'");
      } finally { db.close(); }
    }, 20_000);
    await client.stop(worker.conversation);
    const stop = await stopNumber(client, worker.conversation);
    const send = (...resume: string[]) => hub("Carry on", "worker", "send", String(worker.id), ...resume, "--stdin");
    const late = await send();
    expect(late.code).not.toBe(0);
    expect(late.stderr).toContain(`--resume ${stop}`);
    const resumed = await send("--resume", String(stop));
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(await send("--resume", String(stop))).toEqual(resumed);
    await waitUntil("the resumed turn", () => (env.stdinTexts().filter(text => text.endsWith("Carry on")).length === 1 ? true : undefined));
    await waitForStatus(client, messagesOf(await client.state(), worker.conversation).filter(m => m.sender === "pm").at(-1)!.id, "replied");
    expect(env.stdinTexts().filter(text => text.endsWith("Carry on"))).toHaveLength(1);
  });
});
