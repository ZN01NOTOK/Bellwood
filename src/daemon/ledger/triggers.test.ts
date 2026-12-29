import { createSessionStore } from "../store/index.ts";
import { createSessionSendHandler } from "../handlers.ts";
import type { DriverSendInput } from "../../shared/driver.ts";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Change } from "../../shared/api.ts";
import { systemEventOf, systemMessageDedupeKey, type ConversationId, type MessageId, type PmId, type SessionId } from "../../shared/domain.ts";
import { feishuGuestTurnBlockReason, type FeishuMessageOrigin, type FeishuOpenId } from "../../shared/feishu.ts";
import type { HubArgs, HubCommand } from "../../shared/hub.ts";
import { LedgerRequestError, type LedgerErrorCode } from "../../shared/ledger.ts";
import {
  PM_NOTICE_BATCH_CHARS, PM_NOTICE_BUSY_MS, PM_NOTICE_IDLE_MS, MAX_TASK_BYTES, TRIGGER_AFTER_MAX_MS, TRIGGER_COMMAND_MAX_CHARS, TRIGGER_EXPIRES_MAX_MS, TRIGGER_LATE_MS, TRIGGER_LINK_EXPIRES_DEFAULT_MS,
  TRIGGER_NAME_MAX_CHARS, TRIGGER_SHOW_RUNS_MAX, TRIGGERS_PER_PM_MAX, TRIGGERS_RETAIN_MS, TRIGGERS_RETAIN_PER_PM,
} from "../../shared/limits.ts";
import { createActionExecutor, listActions } from "../actions/index.ts";
import type { Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import type { TriggerExit, TriggerJob } from "../triggers/launch.ts";
import { createTriggerRunner } from "../triggers/runner.ts";
import { createLedger, type SqliteLedger } from "./index.ts";
import { recentTriggerRuns } from "./trigger-runs.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const local = (day: number, h: number, m = 0) => new Date(2026, 10, day, h, m).getTime();

interface Pm {
  pmId: PmId;
  conversationId: ConversationId;
  sessionId: SessionId;
}

let db: Db;
let root: string;
let ledger: SqliteLedger;
let runner: ReturnType<typeof createTriggerRunner>;
let changes: Change[];
let jobs: Array<{ job: TriggerJob; exit: (result: Partial<TriggerExit>) => Promise<void> }>;
let sandboxed: boolean;
let lin: Pm;
let zhou: Pm;

function startRunner(): void {
  runner = createTriggerRunner({
    ...ledger.triggers,
    run: (job) => new Promise((resolve) => {
      const exit = async (result: Partial<TriggerExit>) => {
        resolve({ code: 0, stderr: "", runtimeMs: 0, ...result });
        await vi.advanceTimersByTimeAsync(0);
      };
      jobs.push({ job, exit });
      job.signal.addEventListener("abort", () => void exit({ code: null }), { once: true });
    }),
  });
  ledger.triggers.onChanged(runner.notifyChanged);
  ledger.triggers.onTargetIdle(runner.notifyTargetIdle);
  runner.start();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(local(4, 8));
  sandboxed = true;
  jobs = [];
  db = openTestDb();
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "bellwood-triggers-")));
  mkdirSync(join(root, "pm-home"), { recursive: true });
  ledger = createLedger(db, {
    now: Date.now, pmHomeRoot: join(root, "pm-home"), dataHome: join(root, "data"), readonlyKernelSandboxed: () => sandboxed,
  });
  const pm = (name: string): Pm => {
    const created = ledger.createPm({ name, persona: "" });
    return { pmId: created.pm.id, conversationId: created.conversation.id, sessionId: created.sessionId };
  };
  lin = pm("小林");
  zhou = pm("阿周");
  changes = [];
  ledger.onChange((change) => changes.push(change));
  startRunner();
});

afterEach(async () => {
  await runner.close();
  vi.useRealTimers();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const hub = <C extends HubCommand>(sessionId: SessionId, command: C, args: HubArgs<C>) => ledger.hubCall(sessionId, command, args);
const add = (args: Partial<HubArgs<"trigger.add">> = {}, caller = lin.sessionId) =>
  hub(caller, "trigger.add", { name: "日报", on: "hub clock --daily 09:00", body: "写一份日报", ...args }).data.trigger;
const show = (triggerId: number) => hub(lin.sessionId, "trigger.show", { triggerId }).data;
const at = async (time: number) => {
  await vi.advanceTimersByTimeAsync(time - Date.now());
};
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

const messagesOf = (event: string, conversationId = lin.conversationId) =>
  db.all<{ id: number }>("SELECT id FROM messages WHERE conversation_id = ? ORDER BY id", conversationId)
    .map((row) => ledger.getMessage(row.id)!)
    .filter((message) => systemEventOf(message)?.event === event);
const fires = (conversationId?: ConversationId) => messagesOf("trigger.fire", conversationId);
const sends = () => listActions(db).filter((action) => action.type === "session.send");
const settle = (id: MessageId, status = "replied") => db.run("UPDATE messages SET status = ? WHERE id = ?", status, id);

function turn(messageId: MessageId, end: { reply?: string; error?: string }): void {
  const now = Date.now();
  ledger.applyDriverEvent(lin.sessionId, { type: "message.delivered", messageIds: [messageId], at: now });
  ledger.applyDriverEvent(lin.sessionId, { type: "message.processing", messageIds: [messageId], at: now });
  if (end.reply !== undefined) ledger.applyDriverEvent(lin.sessionId, { type: "agent.text", uuid: `u-${messageId}`, text: end.reply, at: now });
  ledger.applyDriverEvent(lin.sessionId, {
    type: "turn.ended", ok: end.error === undefined, interrupted: false, messageIds: [messageId], durationMs: 1, at: now,
    ...(end.error === undefined ? {} : { error: { subtype: "error_during_execution", message: end.error } }),
  });
}

function expectRejected(fn: () => unknown, code: LedgerErrorCode, message?: RegExp): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(LedgerRequestError);
  expect((caught as LedgerRequestError).code).toBe(code);
  if (message) expect((caught as LedgerRequestError).message).toMatch(message);
}

describe("clock triggers", () => {
  it("queues one message for its own PM at the slot and moves on to the next day", async () => {
    const trigger = add();
    add({ name: "周报" }, zhou.sessionId);
    expect(trigger).toMatchObject({ enabled: true, status: "active", once: false, nextFireAt: local(4, 9), lastStatus: null });
    await at(local(4, 9) - 1);
    expect(fires()).toEqual([]);

    changes = [];
    await at(local(4, 9));
    const [fire] = fires();
    expect(fire).toMatchObject({
      sender: "system", status: "queued", sessionId: lin.sessionId, text: "【触发器 #1「日报」】定时提醒\n写一份日报",
      meta: { event: "trigger.fire", triggerId: trigger.id, name: "日报", firedAt: local(4, 9), catchUp: false },
    });
    expect(sends()).toContainEqual(expect.objectContaining({ params: { sessionId: lin.sessionId, messageId: fire!.id, source: "system" } }));
    expect(show(trigger.id).trigger).toMatchObject({ nextFireAt: local(5, 9), lastFireAt: local(4, 9), lastStatus: "sent", lastMessageId: fire!.id });
    expect(changes.map((change) => change.type)).toEqual(expect.arrayContaining(["message.created", "trigger.updated"]));
    expect(fires(zhou.conversationId)).toHaveLength(1);
  });

  it("reads nothing from the ledger while a trigger only waits", async () => {
    add();
    await wait(0);
    const reads = [vi.spyOn(db, "all"), vi.spyOn(db, "get"), vi.spyOn(db, "run")];
    await at(local(4, 9) - 1);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });

  it("catches up once after the daemon was down for several slots", async () => {
    const { id } = add({ name: "巡检", on: "hub clock --every 30m" });
    await runner.close();
    vi.setSystemTime(local(4, 11));
    startRunner();
    await wait(0);
    expect(fires()).toHaveLength(1);
    expect(fires()[0]).toMatchObject({ meta: { catchUp: true, firedAt: local(4, 8, 30) } });
    expect(fires()[0]!.text).toContain("（补跑，原定 08:30）");
    expect(show(id).trigger.nextFireAt).toBe(local(4, 11, 30));

    settle(fires()[0]!.id);
    await runner.close();
    vi.setSystemTime(local(4, 11, 30) + TRIGGER_LATE_MS);
    startRunner();
    await wait(0);
    expect(fires()[1]!.meta).toMatchObject({ catchUp: false });
  });

  it("skips a slot while the previous message is still unread, and sends again once it is read", async () => {
    const { id } = add({ name: "巡检", on: "hub clock --every 1h" });
    await wait(HOUR);
    const [first] = fires();
    for (const status of ["queued", "delivered", "processing"]) {
      settle(first!.id, status);
      await wait(HOUR);
      expect(fires()).toHaveLength(1);
      expect(show(id).trigger).toMatchObject({ lastStatus: "skipped", lastMessageId: first!.id, lastFireAt: Date.now() });
    }
    settle(first!.id);
    await wait(HOUR);
    expect(fires()).toHaveLength(2);
    expect(show(id).trigger.lastStatus).toBe("sent");
  });

  it("fires once and finishes for --after, without a standing note in the chat", async () => {
    const trigger = add({ name: "明早再看", on: "hub clock --after 30m" });
    expect(trigger).toMatchObject({ once: true, nextFireAt: local(4, 8, 30), expiresAt: null });
    await wait(DAY);
    expect(fires()).toHaveLength(1);
    expect(show(trigger.id).trigger).toMatchObject({ status: "completed", enabled: false, nextFireAt: null });
    expect(messagesOf("trigger.created")).toEqual([]);
  });

  it("follows the computer to another time zone without firing twice a day", async () => {
    const saved = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      vi.setSystemTime(new Date(2026, 10, 3, 7));
      add();
      process.env.TZ = "America/Los_Angeles";
      const seen: string[] = [];
      const end = Date.now() + 2 * DAY;
      while (Date.now() < end) {
        await wait(MINUTE);
        for (const fire of fires()) {
          if (fire.status !== "queued") continue;
          seen.push(new Date(fire.createdAt).toString().slice(4, 21));
          settle(fire.id);
        }
      }
      expect(seen).toEqual(["Nov 03 2026 09:00", "Nov 04 2026 09:00"]);
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });
});

describe("command triggers", () => {
  it("keeps only pre-deadline output across a rolled-back expiry delivery", async () => {
    const { id } = add({ on: "listen", expiresMs: MINUTE });
    await wait(0);
    const job = jobs[0]!.job;
    hub(lin.sessionId, "trigger.edit", { triggerId: id, expiresMs: 1000 });
    job.onLine("GOOD");
    db.exec("CREATE TEMP TRIGGER reject_fire BEFORE UPDATE OF last_fire_at ON triggers BEGIN SELECT RAISE(ABORT, 'busy'); END");
    vi.setSystemTime(Date.now() + 1000);
    job.onLine("LATE");
    await wait(0);
    expect(fires()).toHaveLength(0);
    db.exec("DROP TRIGGER reject_fire");
    await wait(6000);
    expect(fires()).toHaveLength(1);
    expect(fires()[0]!.text).toContain("GOOD");
    expect(fires()[0]!.text).not.toContain("LATE");
    expect(show(id).trigger.status).toBe("expired");
  });

  it("rejects a once result at the committed deadline before the scheduled wake", async () => {
    const { id } = add({ on: "listen", once: true, expiresMs: MINUTE });
    await wait(0);
    hub(lin.sessionId, "trigger.edit", { triggerId: id, expiresMs: 1000 });
    vi.setSystemTime(Date.now() + 1000);
    jobs[0]!.job.onLine("LATE");
    expect(show(id).trigger.status).toBe("expired");
    expect(fires()[0]!.text).toContain("到期了，没等到结果");
  });

  it("keeps collecting on the original deadline when the edit transaction rolls back", async () => {
    const { id } = add({ on: "listen", expiresMs: MINUTE });
    await wait(0);
    const changed = vi.fn();
    ledger.triggers.onChanged(changed);
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(fn => transaction(() => {
      fn();
      throw Error("rollback edit");
    }));
    expect(() => hub(lin.sessionId, "trigger.edit", { triggerId: id, expiresMs: 1000 })).toThrow("rollback edit");
    expect(changed).not.toHaveBeenCalled();
    await wait(1500);
    jobs[0]!.job.onLine("still active");
    await wait(3000);
    expect(fires()[0]!.text).toContain("still active");
  });

  it("batches output while the PM works and delivers it when the session goes quiet", async () => {
    const { id } = add({ name: "新 PR", on: "watch-prs", body: "看看新 PR" });
    await wait(0);
    expect(jobs[0]!.job).toMatchObject({ id, command: "watch-prs", cwd: null });
    jobs[0]!.job.onLine("PR 1");
    await wait(5_000);
    expect(fires()).toHaveLength(1);

    jobs[0]!.job.onLine("PR 2");
    await wait(5_000);
    jobs[0]!.job.onLine("PR 3");
    await wait(5_000);
    expect(fires()).toHaveLength(1);
    turn(fires()[0]!.id, { reply: "看过了" });
    await wait(0);
    expect(fires()).toHaveLength(2);
    expect(fires()[1]!.text).toContain("PR 2\nPR 3");
    expect(show(id).runs.map((run) => [run.state, run.replyPreview])).toEqual([["waiting", null], ["read", "看过了"]]);
  });

  it("reports the result of a once command and keeps it apart from instructions", async () => {
    const trigger = add({ name: "等检查", on: "wait-for-checks", once: true, body: "检查通过后交付" });
    expect(trigger).toMatchObject({ once: true, expiresAt: Date.now() + TRIGGER_LINK_EXPIRES_DEFAULT_MS });
    await wait(0);
    await jobs[0]!.exit({ code: 2, stderr: "check failed" });
    expect(show(trigger.id).trigger.status).toBe("completed");
    expect(fires()[0]!.text).toMatch(/检查通过后交付\n以下是命令输出的外部只读数据[\s\S]*退出码：2\n错误输出：check failed/u);
  });

  it("says so when a once command gives nothing before it expires", async () => {
    const { id } = add({ name: "等部署", on: "wait-deploy", once: true, expiresMs: 10 * MINUTE });
    await wait(10 * MINUTE);
    expect(jobs[0]!.job.signal.aborted).toBe(true);
    expect(fires()[0]!.text).toContain("到期了，没等到结果");
    expect(show(id).trigger.status).toBe("expired");
    expectRejected(() => hub(lin.sessionId, "trigger.resume", { triggerId: id }), "conflict", /--expires/);
    hub(lin.sessionId, "trigger.edit", { triggerId: id, expiresMs: HOUR });
    expect(hub(lin.sessionId, "trigger.resume", { triggerId: id }).data.trigger).toMatchObject({ status: "active", enabled: true });
  });

  it("restarts with the new command after an edit, and stops on pause and remove", async () => {
    const { id } = add({ name: "盯日志", on: "tail-a" });
    await wait(0);
    hub(lin.sessionId, "trigger.edit", { triggerId: id, on: "tail-b" });
    await wait(0);
    expect(jobs.map(({ job }) => [job.command, job.signal.aborted])).toEqual([["tail-a", true], ["tail-b", false]]);
    hub(lin.sessionId, "trigger.edit", { triggerId: id, body: "只改正文" });
    await wait(0);
    expect(jobs).toHaveLength(2);
    hub(lin.sessionId, "trigger.pause", { triggerId: id });
    await wait(0);
    expect(jobs[1]!.job.signal.aborted).toBe(true);
    hub(lin.sessionId, "trigger.resume", { triggerId: id });
    await wait(0);
    hub(lin.sessionId, "trigger.remove", { triggerId: id });
    await wait(0);
    expect(jobs[2]!.job.signal.aborted).toBe(true);
    expect(jobs).toHaveLength(3);
  });

  it("refuses a command where the system cannot sandbox it, while the clock still works", () => {
    sandboxed = false;
    expectRejected(() => add({ on: "listen" }), "conflict", /沙箱/u);
    const clock = add();
    expectRejected(() => hub(lin.sessionId, "trigger.edit", { triggerId: clock.id, on: "listen" }), "conflict", /沙箱/u);
  });
});

describe("pause, archive and removal", () => {
  it("does not fire while paused and counts from now on resume", async () => {
    const { id } = add({ name: "巡检", on: "hub clock --every 1h" });
    expect(hub(lin.sessionId, "trigger.pause", { triggerId: id }).data.trigger.enabled).toBe(false);
    await wait(5 * HOUR);
    expect(fires()).toEqual([]);
    const before = show(id).trigger;
    hub(lin.sessionId, "trigger.pause", { triggerId: id });
    expect(show(id).trigger).toEqual(before);
    expect(hub(lin.sessionId, "trigger.resume", { triggerId: id }).data.trigger.nextFireAt).toBe(Date.now() + HOUR);
    await wait(HOUR);
    expect(fires()[0]!.meta).toMatchObject({ catchUp: false });
  });

  it("pauses with an archived PM, stays paused after unarchive, and can then be edited", async () => {
    const clock = add();
    const command = add({ name: "盯日志", on: "tail-a" });
    await wait(0);
    changes = [];
    ledger.archivePm(lin.pmId);
    const sequence = changes.map(change => change.seq);
    expect(sequence).toEqual([...sequence].sort((a, b) => a - b));
    await wait(2 * DAY);
    expect(jobs[0]!.job.signal.aborted).toBe(true);
    expect(fires()).toEqual([]);
    expect(changes.flatMap((change) => (change.type === "trigger.updated" && !change.data.trigger.enabled ? [change.data.trigger.id] : [])))
      .toEqual(expect.arrayContaining([clock.id, command.id]));
    expectRejected(() => hub(lin.sessionId, "trigger.edit", { triggerId: clock.id, name: "x" }), "conflict");
    ledger.unarchivePm(lin.pmId);
    expect(hub(lin.sessionId, "trigger.edit", { triggerId: clock.id, name: "解档后" }).data.trigger).toMatchObject({ name: "解档后", enabled: false, status: "active" });
  });

  it("removes the rule, leaves a note, and drops the notice nobody has read", async () => {
    const { id } = add();
    await at(local(4, 9));
    const [fire] = fires();
    expect(ledger.isSystemMessageCurrent!(fire!.id)).toBe(true);
    changes = [];
    hub(lin.sessionId, "trigger.remove", { triggerId: id });
    expect(changes).toContainEqual(expect.objectContaining({ type: "trigger.removed", data: { triggerId: id } }));
    expect(ledger.isSystemMessageCurrent!(fire!.id)).toBe(false);
    expect(messagesOf("trigger.removed")[0]).toMatchObject({ status: null, text: "已删除触发器：日报" });
    await wait(2 * DAY);
    expect(fires()).toHaveLength(1);
  });
});

describe("failed runs", () => {
  it("records why the session could not read it, tells the chat once, and fires again next time", async () => {
    const { id } = add();
    await at(local(4, 9));
    const raw = "claude_not_found: 没找到 claude";
    const action = sends()[0]!;
    ledger.onActionFailed(action, raw);
    ledger.onActionFailed(action, raw);
    expect(show(id)).toMatchObject({ trigger: { lastStatus: "failed", lastError: raw }, runs: [{ state: "failed" }] });
    expect(messagesOf("trigger.failed")).toEqual([expect.objectContaining({
      status: null, text: "触发器没跑成：日报：找不到 Claude", meta: expect.objectContaining({ triggerId: id, rawReason: raw }),
    })]);
    await at(local(5, 9));
    expect(show(id).trigger.lastStatus).toBe("sent");
  });

  it("puts a failed turn in plain words and keeps the vendor text in meta", async () => {
    const { id } = add();
    await at(local(4, 9));
    turn(fires()[0]!.id, { error: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}' });
    expect(fires()[0]!.status).toBe("queued");
    turn(fires()[0]!.id, { error: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}' });
    const [note] = messagesOf("trigger.failed");
    expect(note!.text).toBe("触发器没跑成：日报：Claude 服务繁忙，稍后重试");
    expect(note!.meta).toMatchObject({ rawReason: expect.stringContaining("overloaded_error") });
    expect(show(id).trigger.lastStatus).toBe("failed");
  });

  it("leaves an ordinary failed message and a removed trigger alone", async () => {
    const { id } = add();
    await at(local(4, 9));
    hub(lin.sessionId, "trigger.remove", { triggerId: id });
    ledger.onActionFailed(sends()[0]!, "boom");
    expect(messagesOf("trigger.failed").map((note) => note.text)).toEqual(["触发器没跑成：日报：boom"]);
    ledger.postUserMessage({ conversationId: lin.conversationId, clientId: "c1", text: "hi" });
    ledger.onActionFailed(sends().at(-1)!, "x");
    expect(messagesOf("trigger.failed")).toHaveLength(1);
  });
});

describe("hub trigger commands", () => {
  it("adds, lists, shows and edits in place under one id", () => {
    changes = [];
    const added = hub(lin.sessionId, "trigger.add", { name: " 日报 ", on: " hub clock --daily 09:00 ", body: "写\n一份日报" });
    expect(added.text).toContain("已建触发器 #1“日报”：每天 09:00，下次 09:00");
    expect(added.data.trigger).toMatchObject({ id: 1, pmId: lin.pmId, name: "日报", command: "hub clock --daily 09:00", body: "写\n一份日报" });
    expect(messagesOf("trigger.created")[0]).toMatchObject({ status: null, text: "已建触发器：每天 09:00，日报" });
    expect(changes.map((change) => change.type)).toEqual(expect.arrayContaining(["message.created", "trigger.updated"]));

    const edited = hub(lin.sessionId, "trigger.edit", { triggerId: 1, name: "晨报", on: "hub clock --every 2h" }).data.trigger;
    expect(edited).toMatchObject({ id: 1, name: "晨报", body: "写\n一份日报", nextFireAt: Date.now() + 2 * HOUR });
    add({ name: "别人的" }, zhou.sessionId);
    const listed = hub(lin.sessionId, "trigger.list", {});
    expect(listed.data.triggers.map((trigger) => trigger.id)).toEqual([1]);
    expect(listed.text).toContain("#1 晨报，每隔 2h，下次 10:00，排队送达，还没触发过");
    expect(hub(lin.sessionId, "trigger.show", { triggerId: 1 }).text).toContain("写\n一份日报");
  });

  it("changes nothing when an edit matches the current values", () => {
    const trigger = add();
    vi.setSystemTime(local(4, 8, 30));
    changes = [];
    hub(lin.sessionId, "trigger.edit", { triggerId: trigger.id, name: "日报", body: "写一份日报" });
    expect(show(trigger.id).trigger).toEqual(trigger);
    expect(changes).toEqual([]);
  });

  it("only lets a PM manage its own triggers", () => {
    const theirs = add({}, zhou.sessionId);
    for (const command of ["trigger.show", "trigger.pause", "trigger.resume", "trigger.remove"] as const) {
      expectRejected(() => hub(lin.sessionId, command, { triggerId: theirs.id }), "forbidden", /不是你建的/u);
      expectRejected(() => hub(lin.sessionId, command, { triggerId: 999 }), "not_found", /没有编号 999/u);
    }
    expectRejected(() => hub(lin.sessionId, "trigger.edit", { triggerId: theirs.id, name: "越权" }), "forbidden");
    expect(hub(zhou.sessionId, "trigger.list", {}).data.triggers).toEqual([theirs]);
  });

  it("names what is wrong with refused input and writes nothing", () => {
    const bad = (args: Partial<HubArgs<"trigger.add">>, message: RegExp) => expectRejected(() => add(args), "invalid", message);
    bad({ name: "  " }, /名字/u);
    bad({ name: "a\nb" }, /控制字符/u);
    bad({ name: "a b" }, /控制字符/u);
    bad({ name: "【日报】" }, /【/u);
    bad({ name: "长".repeat(TRIGGER_NAME_MAX_CHARS + 1) }, new RegExp(`上限 ${TRIGGER_NAME_MAX_CHARS} 字`, "u"));
    bad({ body: " \n" }, /任务说明不能是空的/u);
    bad({ body: "x".repeat(MAX_TASK_BYTES + 1) }, /任务说明有/u);
    bad({ on: "  " }, /--on/u);
    bad({ on: "x".repeat(TRIGGER_COMMAND_MAX_CHARS + 1) }, /--on 命令/u);
    for (const on of ["hub clock", "hub clock --daily 9:00", "hub clock --daily 24:00", "hub clock --every 14m", "hub clock --every 169h", `hub clock --after ${TRIGGER_AFTER_MAX_MS / 1_000 + 1}s`, "hub clock --daily 09:00; rm x"]) {
      bad({ on }, /--daily HH:MM/u);
    }
    bad({ maxPerHour: 5 }, /--max-per-hour/u);
    bad({ on: "listen", maxPerHour: 61 }, /--max-per-hour/u);
    bad({ on: "listen", expiresMs: TRIGGER_EXPIRES_MAX_MS + 1 }, /--expires/u);
    bad({ on: "hub clock --after 5m", expiresMs: HOUR }, /--expires/u);
    bad({ graphId: 1, workerId: 2 }, /--graph.*--worker/u);
    expectRejected(() => add({ graphId: 9_999 }), "not_found", /9999/u);
    expect(db.get("SELECT count(*) AS n FROM triggers")).toEqual({ n: 0 });
    expect(db.get("SELECT count(*) AS n FROM messages WHERE sender = 'system'")).toEqual({ n: 0 });

    const { id } = add();
    expectRejected(() => hub(lin.sessionId, "trigger.edit", { triggerId: id }), "invalid", /至少/u);
    expectRejected(() => hub(lin.sessionId, "trigger.edit", { triggerId: id, on: "hub clock --every 1m" }), "invalid");
  });

  it("caps unfinished triggers per PM, freeing a place on removal", () => {
    for (let i = 0; i < TRIGGERS_PER_PM_MAX; i++) add({ name: `任务${i}` });
    db.run("UPDATE triggers SET status = 'failed', enabled = 0 WHERE id = 1");
    expectRejected(() => add({ name: "多的" }), "conflict", new RegExp(`上限 ${TRIGGERS_PER_PM_MAX} 个.*trigger remove`, "u"));
    expect(add({}, zhou.sessionId).pmId).toBe(zhou.pmId);
    expect(hub(lin.sessionId, "trigger.resume", { triggerId: 1 }).data.trigger.enabled).toBe(true);
    expect(hub(lin.sessionId, "trigger.edit", { triggerId: 1, name: "满额也能改" }).data.trigger.name).toBe("满额也能改");
    hub(lin.sessionId, "trigger.remove", { triggerId: 1 });
    expect(add({ name: "补上" }).name).toBe("补上");
  });

  it("blocks writes in a Feishu guest turn", () => {
    const origin: FeishuMessageOrigin = {
      kind: "feishu", openId: "ou_guest1" as FeishuOpenId, name: "访客甲", role: "guest", mode: "shared", guestTier: "observer", context: [],
    };
    for (const command of ["trigger.add", "trigger.edit", "trigger.pause", "trigger.resume", "trigger.remove"] as const) {
      expect(feishuGuestTurnBlockReason(command, origin)).toMatch(/访客/u);
      expect(feishuGuestTurnBlockReason(command, { ...origin, role: "owner" })).toBeNull();
    }
    db.run(
      `INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
       VALUES (?, ?, 'user', 'text', '帮我建一个', ?, 'feishu:guest:1', 'processing', 1, 1)`,
      lin.conversationId, lin.sessionId, JSON.stringify({ origin }),
    );
    expectRejected(() => add({ on: "curl example.com" }), "forbidden", /访客/u);
  });
});

describe("web API", () => {
  it("replays a create on its PM without another notice or scheduled delivery", async () => {
    const args = { name: "晨报", on: "hub clock --every 30m", body: "整理" };
    const create = () => ledger.addTrigger(lin.pmId, args, "first");
    const trigger = create();
    await wait(MINUTE);
    expect(create()).toEqual(trigger);
    expect(messagesOf("trigger.created")).toHaveLength(1);
    await wait(30 * MINUTE);
    expect(fires()).toHaveLength(1);
    expectRejected(() => ledger.addTrigger(lin.pmId, { ...args, body: "改" }, "first"), "conflict");
    ledger.setTriggerEnabled(trigger.id, false);
    expect(create()).toMatchObject({ id: trigger.id, enabled: false });
    ledger.removeTrigger(trigger.id);
    expectRejected(create, "conflict");
    expect(ledger.snapshot().triggers).toEqual([]);
    expect(ledger.addTrigger(zhou.pmId, args, "first").pmId).toBe(zhou.pmId);
    expect(ledger.addTrigger(lin.pmId, args, "second").id).not.toBe(trigger.id);
  });

  it("shares the checks and the records with the hub commands", () => {
    const trigger = ledger.addTrigger(lin.pmId, { name: "晨报", on: "hub clock --every 30m", body: "整理" });
    expect(ledger.snapshot().triggers).toEqual([trigger]);
    expect(ledger.snapshot().schedules).toEqual([]);
    expect(ledger.setTriggerEnabled(trigger.id, false).enabled).toBe(false);
    expect(ledger.setTriggerEnabled(trigger.id, true).nextFireAt).toBe(Date.now() + 30 * MINUTE);
    ledger.removeTrigger(trigger.id);
    expect(ledger.snapshot().triggers).toEqual([]);
    expectRejected(() => ledger.removeTrigger(trigger.id), "not_found");
    expectRejected(() => ledger.setTriggerEnabled(trigger.id, false), "not_found");
    expectRejected(() => ledger.addTrigger(lin.pmId, { name: "", on: "hub clock --every 30m", body: "x" }), "invalid");
    expectRejected(() => ledger.addTrigger(9_999, { name: "a", on: "hub clock --every 30m", body: "x" }), "not_found");
  });
});

describe("history and retention", () => {
  it("bounds receipts after a compatible older ledger deletes rules without marking their receipts", async () => {
    await runner.close();
    const create = (pm: Pm, key: string) => ledger.addTrigger(pm.pmId, { name: "Daily", on: "hub clock --daily 09:00", body: "Check" }, key);
    const paused = create(lin, "keep");
    ledger.setTriggerEnabled(paused.id, false);
    const live = create(zhou, "keep");
    const remove = (pm: Pm, key: string) => db.run("DELETE FROM triggers WHERE id = ?", create(pm, key).id);
    remove(zhou, "lost");
    for (let i = 0; i <= TRIGGERS_RETAIN_PER_PM; i++) remove(lin, String(i));
    ledger.close();
    vi.setSystemTime(Date.now() + 2 * TRIGGERS_RETAIN_MS);
    ledger = createLedger(db, { now: Date.now, pmHomeRoot: join(root, "pm-home"), dataHome: join(root, "data") });
    const count = () => db.get<{ n: number }>("SELECT count(*) AS n FROM trigger_create_requests")!.n;
    expect(count()).toBe(TRIGGERS_RETAIN_PER_PM + 3);
    expectRejected(() => create(lin, "1"), "conflict");
    expectRejected(() => create(zhou, "lost"), "conflict");
    ledger.purgeGrowingTables(Date.now() + TRIGGERS_RETAIN_MS + 1);
    expect(count()).toBe(2);
    expect(create(lin, "keep")).toMatchObject({ id: paused.id, enabled: false });
    expect(create(zhou, "keep")).toEqual(live);
  });

  it("finds the newest runs by index across a month of messages, old and new key alike", () => {
    const trigger = add({ name: "巡检", on: "hub clock --every 30m" });
    const base = Date.now() - 31 * DAY;
    db.transaction(() => {
      for (let i = 0; i < 30_000; i++) {
        const firedAt = base + i * 30 * MINUTE;
        const isRun = i < 1_440;
        const meta = { event: "trigger.fire" as const, triggerId: trigger.id, name: "巡检", firedAt };
        const key = systemMessageDedupeKey(lin.conversationId, meta);
        db.run(
          `INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
           VALUES (?, ?, ?, 'text', 'x', ?, ?, 'replied', ?, ?)`,
          lin.conversationId, lin.sessionId, isRun ? "system" : "user", isRun ? JSON.stringify(meta) : null,
          isRun ? (i % 2 === 0 ? key : key.replace("trigger.fire", "schedule.run")) : `client:${i}`, firedAt, firedAt,
        );
      }
    });
    const all = vi.spyOn(db, "all");
    const runs = recentTriggerRuns(db, lin.conversationId, trigger.id);
    const queries = [...all.mock.calls];
    expect(runs.map((run) => run.firedAt)).toEqual(Array.from({ length: TRIGGER_SHOW_RUNS_MAX }, (_, i) => base + (1_439 - i) * 30 * MINUTE));
    expect(queries).toHaveLength(2);
    for (const [sql, ...params] of queries) {
      const plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((step) => step.detail).join("\n");
      expect(plan).toMatch(/SEARCH messages USING INDEX .*dedupe_key>\? AND dedupe_key<\?/u);
    }
  });

  it("still shows a trigger whose run messages are damaged or cleaned up", async () => {
    const { id } = add({ name: "巡检", on: "hub clock --every 1h" });
    await wait(HOUR);
    settle(fires()[0]!.id);
    await wait(HOUR);
    db.run("UPDATE messages SET meta = '{broken' WHERE id = ?", fires()[0]!.id);
    db.run("DELETE FROM messages WHERE id = ?", show(id).trigger.lastMessageId);
    expect(show(id).runs.map((run) => run.state)).toEqual(["cleaned", "cleaned"]);
  });

  it("deletes finished one-time triggers after the retention age, and keeps standing and unread ones", async () => {
    const finished = add({ on: "hub clock --after 5m" });
    const unread = add({ on: "hub clock --after 5m" });
    const standing = add({ on: "listen" });
    hub(lin.sessionId, "trigger.pause", { triggerId: standing.id });
    await wait(5 * MINUTE);
    settle(show(finished.id).trigger.lastMessageId!);
    vi.setSystemTime(Date.now() + TRIGGERS_RETAIN_MS + MINUTE);
    changes = [];
    ledger.purgeGrowingTables();
    expect(hub(lin.sessionId, "trigger.list", {}).data.triggers.map((trigger) => trigger.id)).toEqual([unread.id, standing.id]);
    expect(changes).toContainEqual(expect.objectContaining({ type: "trigger.removed", data: { triggerId: finished.id } }));
  });
});

describe("PM notice scheduling", () => {
  function delivery(busy = false) {
    const writes: DriverSendInput[] = [];
    const handler = createSessionSendHandler({
      ledger, sessions: createSessionStore(db), tokens: { revoke: vi.fn() }, now: Date.now,
      driver: {
        start: vi.fn(), end: vi.fn(), isBusy: () => busy,
        async send(session, input) {
          writes.push(input);
          ledger.applyDriverEvent(session, { type: "message.delivered", messageIds: input.messageIds, at: Date.now() });
          return { kind: "written" };
        },
      },
    });
    return { writes, run: (id: number) => handler(sends().find(a => a.params.messageId === id)!) };
  }

  function notice(name: string, immediate = false) {
    const trigger = add({ name, immediate });
    const rule = ledger.triggers.load().find(t => t.id === trigger.id)!;
    ledger.triggers.commit(rule, { message: name, lastFireAt: Date.now() });
    return fires().at(-1)!.id;
  }

  it("claims user actions before an immediate fire and ordinary notices on the same lane", async () => {
    const first = notice("background");
    const urgent = notice("urgent", true);
    const post = ledger.postUserMessage({ conversationId: lin.conversationId, clientId: "user", text: "Stop" }).messageId;
    const order: number[] = [];
    const executor = createActionExecutor(db, ledger);
    executor.register("session.send", action => {
      order.push(action.params.messageId);
      return { kind: "done" };
    });
    executor.start();
    await wait(10);
    await executor.stop();
    expect(order).toEqual([post, urgent, first]);
  });

  it("splits by rendered size, keeps the first oversized notice and skips completed siblings", async () => {
    const { writes, run } = delivery();
    const ids = ["one", "two", "three", "four"].map(name => notice(name));
    db.run("UPDATE messages SET text=? WHERE id=?", "x".repeat(PM_NOTICE_BATCH_CHARS + 1), ids[2]!);
    await wait(PM_NOTICE_IDLE_MS);
    for (const id of ids) await run(id);
    expect(writes.map(w => w.messageIds)).toEqual([ids.slice(0, 2), [ids[2]], [ids[3]]]);
    expect(writes.at(-1)?.text).toBe("four");
  });

  it("commits an immediate command line without the ordinary coalescing delay", async () => {
    add({ on: "watch", immediate: true });
    await wait(0);
    jobs[0]!.job.onLine("change");
    await wait(1);
    expect(fires()).toHaveLength(1);
    expect(ledger.pmPlan(lin.sessionId, fires()[0]!.id, true)?.delay).toBe(0);
  });

  it.each([false, true])("uses the first notice even under continuous arrivals, busy=%s", async busy => {
    const { writes, run } = delivery(busy);
    const first = notice("first");
    expect(await run(first)).toMatchObject({ kind: "later" });
    await wait((busy ? PM_NOTICE_BUSY_MS : PM_NOTICE_IDLE_MS) - 1);
    const second = notice("second");
    expect(await run(second)).toMatchObject({ kind: "later" });
    await wait(1);
    await run(first);
    await run(second);
    expect(writes.map(w => w.messageIds)).toEqual([[first, second]]);
    expect(writes[0]!.text).toBe(`【消息 #${first}】\nfirst\n\n【消息 #${second}】\nsecond`);
  });

  it("yields during preparation and sends a card response before an immediate fire", async () => {
    const { writes, run } = delivery();
    const first = notice("后台");
    await wait(4000);
    const sending = run(first);
    const urgent = notice("立即", true);
    const ask = hub(lin.sessionId, "ask", { text: "可以吗？" }).data.messageId;
    const answer = ledger.answerAsk(ask, { clientId: "click", note: "好" }).messageId!;
    expect(await sending).toMatchObject({ kind: "later" });
    await run(urgent);
    await run(answer);
    await run(urgent);
    await run(first);
    expect(writes.map(w => w.messageIds)).toEqual([[answer], [urgent], [first]]);
    expect(writes[0]).toMatchObject({ source: "system", interruptIfBusy: "decision" });
    expect(writes[1]).not.toHaveProperty("interruptIfBusy");
  });
});

it.each(["watch", "hub clock --after 5m"])("persists the delivery preference for %s and keeps edits reversible", on => {
  const { id } = add({ on });
  const active = () => ledger.triggers.load().find(r => r.id === id)!;
  expect(active().immediate).toBe(false);
  hub(lin.sessionId, "trigger.edit", { triggerId: id, immediate: true });
  ledger.triggers.commit(active(), { message: "wake", lastFireAt: Date.now() });
  const delay = () => ledger.pmPlan(lin.sessionId, fires()[0]!.id, true)?.delay;
  expect(delay()).toBe(0);
  hub(lin.sessionId, "trigger.edit", { triggerId: id, immediate: false });
  expect(delay()).toBeGreaterThan(0);
});
