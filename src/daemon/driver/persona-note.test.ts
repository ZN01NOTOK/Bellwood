// claude：性格设定、模式改了不重启（driver.ts 的“两轮之间自动重启”），下一条写进去的前面加说明。
// personaNote 接真账本（persona-fixture.ts），说明的字是 prompt.ts 的 personaUpdateNote 拼的。codex、agy 的在各自的测试文件里。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RELAUNCH_NOTE } from "../../shared/index.ts";
import type { FakeScript, FakeTurn } from "../../../test/fake-claude/fake-claude.ts";
import { makePersonaFixture, type PersonaFixture } from "./persona-fixture.ts";
import { personaSeenAfterCompaction, personaSeenAtStart, type PersonaSeenHolder } from "./persona-note.ts";
import { createClaudeDriver } from "../../vendors/claude/driver.ts";
import { FAKE_CLAUDE, makeHarness, realSleep, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
let f: PersonaFixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  f?.cleanup();
  h = undefined;
  f = undefined;
});

const CAPS = ["interrupt_receipt_v1", "interrupt_cancel_queued_v1", "msg_lifecycle_v1"];
const user = (id: number, text: string) => ({ messageIds: [id], source: "user" as const, text });
const SELF_NOTE = "【系统】你刚改的记忆已生效。";
const FULL = "以下面这份为准";

function harness(script: FakeScript = {}, driver: { idleCloseMs?: number } = {}): { t: Harness; f: PersonaFixture } {
  f = makePersonaFixture();
  h = makeHarness({ script, driver: { personaNote: f.personaNote, ...driver } });
  h.launch.personaRevision = f.revision;
  return { t: h, f };
}

/**
 * 换一个驱动层（同一个库、同一个假 claude 的记录）：模拟守护进程重启。turn 发一条、等这个驱动层出一个 turn.ended。
 */
function restartedDriver(t: Harness, f: PersonaFixture) {
  writeFileSync(join(t.dir, "prompt.md"), "你是项目经理。");
  const driver = createClaudeDriver({
    executablePath: FAKE_CLAUDE,
    store: t.store,
    prepareLaunch: async () => ({ promptFile: join(t.dir, "prompt.md"), env: {}, fingerprint: "", personaRevision: f.revision() }),
    personaNote: f.personaNote,
    env: { FAKE_CLAUDE_LOG: join(t.dir, "fake-claude.log"), FAKE_CLAUDE_SCRIPT: join(t.dir, "script.json"), FAKE_CLAUDE_STATE: t.dir },
  });
  let ended = 0;
  const waiters: Array<() => void> = [];
  driver.onEvent((_id, e) => {
    if (e.type !== "turn.ended") return;
    ended++;
    for (const w of waiters.splice(0)) w();
  });
  return {
    driver,
    turn: async (sessionId: number, id: number, text: string) => {
      const target = ended + 1;
      await driver.send(sessionId, user(id, text));
      while (ended < target) await new Promise<void>((resolve) => waiters.push(resolve));
    },
  };
}

/** 等假 claude 记下第 n 条 user 行（它读到再记，比 send 返回晚一点）。 */
async function nthBlock(t: Harness, n: number): Promise<string[]> {
  for (let i = 0; i < 200 && t.stdinBlocks().length < n; i++) await realSleep(10);
  return t.stdinBlocks()[n - 1]!;
}

/** 发一条，等到第 n 个 turn.ended。 */
async function turn(t: Harness, id: number, text: string, n: number): Promise<void> {
  await t.driver.send(t.store.rows.keys().next().value!, user(id, text));
  await t.waitFor("turn.ended", undefined, n);
}

const release = (t: Harness, name: string) => writeFileSync(join(t.dir, name), "");
/** 一轮：说一句，卡在 name 文件上（模拟正在跑的工具），工具跑完取走中途写进来的，再说一句。 */
const toolTurn = (t: Harness, name: string): FakeTurn => ({
  steps: [{ text: "开始跑" }, { waitFile: join(t.dir, name) }, { tool: { name: "Bash", input: { command: "sleep 8" }, result: "ONE" } }, { text: "收到" }],
});

describe("claude：性格设定、模式改了不重启", () => {
  it("用户在资料页改：不重启，下一条前面带完整的新内容，只带一次", async () => {
    const { t, f } = harness();
    t.addSession();
    await turn(t, 1, "一", 1);
    f.userEdit({ text: "以后回复都用列表。" });
    await turn(t, 2, "二", 2);
    await turn(t, 3, "三", 3);
    expect(t.argvs()).toHaveLength(1);
    const blocks = t.stdinBlocks();
    expect(blocks[1]).toHaveLength(2);
    expect(blocks[1]![0]).toMatch(/^【系统】你的记忆刚更新了，以下面这份为准：/);
    expect(blocks[1]![0]).toContain("以后回复都用列表。");
    expect(blocks[1]![1]).toBe("二");
    expect(blocks[2]).toEqual(["三"]);
  });

  it("连改两次：只带最新的一份", async () => {
    const { t, f } = harness();
    t.addSession();
    await turn(t, 1, "一", 1);
    f.userEdit({ text: "第一版" });
    f.userEdit({ text: "第二版" });
    await turn(t, 2, "二", 2);
    const note = t.stdinBlocks()[1]![0]!;
    expect(note).toMatch(/^【系统】你的记忆刚更新了/);
    expect(note).toContain("第二版");
    expect(note).not.toContain("第一版");
    expect(t.argvs()).toHaveLength(1);
  });

  it("改模型还是重启（--resume）；--resume 沿用会话最初的系统提示词，同时改的性格设定照样带说明", async () => {
    const { t, f } = harness();
    const s = t.addSession();
    await turn(t, 1, "一", 1);
    f.userEdit({ text: "新习惯" });
    f.userModel("haiku");
    t.store.set(s.id, { model: "haiku" });
    await turn(t, 2, "二", 2);
    expect(t.argvs()).toHaveLength(2);
    expect(t.argvs()[1]).toContain("--resume");
    const blocks = t.stdinBlocks()[1]!;
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toBe(RELAUNCH_NOTE);
    expect(blocks[1]).toContain("新习惯");
    expect(blocks[2]).toBe("二");
  });

  it("闲置关闭后 --resume 再起来：系统提示词还是最初的，照样带说明、只带一次", async () => {
    const { t, f } = harness({}, { idleCloseMs: 50 });
    t.addSession();
    await turn(t, 1, "一", 1);
    await t.waitFor("session.exited");
    f.userEdit({ text: "新习惯" });
    await turn(t, 2, "二", 2);
    await turn(t, 3, "三", 3);
    expect(t.argvs()).toHaveLength(2);
    expect(t.argvs()[1]).toContain("--resume");
    expect(t.stdinBlocks()[1]![0]).toContain("新习惯");
    expect(t.stdinBlocks()[2]).toEqual(["三"]);
  });

  it("新会话（--session-id，开新会话、第一次启动）：按最新的拼提示词，不带说明", async () => {
    const { t, f } = harness();
    const s = t.addSession();
    f.userEdit({ text: "新习惯" });
    await turn(t, 1, "一", 1);
    expect(t.argvs()[0]).toContain("--session-id");
    expect(t.stdinBlocks()[0]).toEqual(["一"]);
    expect(t.store.get(s.id)!.personaRevision).toBe(f.revision());
  });

  it("看到的版本写进会话那一行：守护进程重启后（新的驱动层、内存里没有）从那一行接着比", async () => {
    const { t, f } = harness();
    const s = t.addSession();
    await turn(t, 1, "一", 1);
    const seen = t.store.get(s.id)!.personaRevision;
    f.userEdit({ text: "第一版" });
    await turn(t, 2, "二", 2);
    expect(t.store.get(s.id)!.personaRevision).toBe(f.revision());
    expect(f.revision()).not.toBe(seen);
    // 换一个驱动层（同一个库）：模拟守护进程重启，--resume 起来
    await t.driver.shutdown();
    f.userEdit({ text: "第二版" });
    const again = restartedDriver(t, f);
    try {
      await again.turn(s.id, 3, "三");
      expect(t.argvs().at(-1)).toContain("--resume");
      const last = t.stdinBlocks().at(-1)!;
      expect(last[0]).toContain("第二版");
      expect(last[0]).not.toContain("第一版");
      expect(last[1]).toBe("三");
    } finally {
      await again.driver.shutdown();
    }
  });

  it("0012 之前的老会话（跑过一轮、没有记录）：按 0 算，守护进程重启后第一条带一次全文", async () => {
    const { t, f } = harness();
    const s = t.addSession();
    f.userEdit({ text: "升级前改的" });
    await turn(t, 1, "一", 1);
    await t.driver.shutdown();
    t.store.set(s.id, { personaRevision: null });
    const again = restartedDriver(t, f);
    try {
      await again.turn(s.id, 2, "二");
      await again.turn(s.id, 3, "三");
      const blocks = t.stdinBlocks();
      expect(blocks.at(-2)![0]).toMatch(/^【系统】你的记忆刚更新了，以下面这份为准：/);
      expect(blocks.at(-2)![0]).toContain("升级前改的");
      expect(blocks.at(-1)).toEqual(["三"]);
    } finally {
      await again.driver.shutdown();
    }
  });

  it("--session-id 撞了改 --resume 重试：第一次没起来不算数，按恢复会话算，之后带说明（不会当成已按最新的拼）", async () => {
    const { t, f } = harness({}, { idleCloseMs: 50 });
    const s = t.addSession();
    await turn(t, 1, "一", 1);
    await t.waitFor("session.exited");
    await t.driver.shutdown();
    // 守护进程重启；账本里的“跑完过一轮”和看到的版本都丢了（老会话），这期间改了性格设定
    t.store.set(s.id, { personaRevision: null, hasCompletedTurn: false });
    f.userEdit({ text: "新习惯" });
    const again = restartedDriver(t, f);
    try {
      await again.turn(s.id, 2, "二");
      const argvs = t.argvs();
      expect(argvs.at(-2)).toContain("--session-id");
      expect(argvs.at(-1)).toContain("--resume");
      await again.turn(s.id, 3, "三");
      const last = t.stdinBlocks().at(-1)!;
      expect(last[0]).toContain("新习惯");
      expect(last[1]).toBe("三");
    } finally {
      await again.driver.shutdown();
    }
  });

  it("中途写进去带了说明的一行还没被取走，之后只改了模型（版本推进、没带说明）；停止收回时退到它之前，下一条再带", async () => {
    const { t, f } = harness();
    writeFileSync(join(t.dir, "script.json"), JSON.stringify({ capabilities: CAPS, turns: [toolTurn(t, "go1")], defaultTurn: { steps: [{ text: "好" }] } }));
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.text");
    f.userEdit({ text: "新习惯" });
    await expect(t.driver.send(s.id, user(2, "插一句"))).resolves.toEqual({ kind: "written", midTurn: true });
    expect((await nthBlock(t, 2))[0]).toContain("新习惯");
    f.userModel("haiku"); // 只记在账本，会话那一行不改：不触发重启
    await expect(t.driver.send(s.id, user(3, "再插一句"))).resolves.toEqual({ kind: "written", midTurn: true });
    expect(await nthBlock(t, 3)).toEqual(["再插一句"]);
    await t.driver.interrupt(s.id);
    await t.waitFor("turn.ended");
    expect(t.of("message.cancelled").flatMap((e) => e.messageIds).sort()).toEqual([2, 3]);
    await turn(t, 4, "四", 2);
    expect(t.stdinBlocks().at(-1)![0]).toContain("新习惯");
    expect(t.stdinBlocks().at(-1)![1]).toBe("四");
  });

  it("中途写进去的两行各带了说明（改了两次记忆），一起被停止收回：退到最早那行之前，下一条带最新一份", async () => {
    const { t, f } = harness();
    writeFileSync(join(t.dir, "script.json"), JSON.stringify({ capabilities: CAPS, turns: [toolTurn(t, "go1")], defaultTurn: { steps: [{ text: "好" }] } }));
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.text");
    f.userEdit({ text: "旧习惯" });
    await t.driver.send(s.id, user(2, "插一句"));
    f.userEdit({ text: "新习惯" });
    await t.driver.send(s.id, user(3, "再插一句"));
    expect((await nthBlock(t, 2))[0]).toMatch(/^【系统】你的记忆刚更新了/);
    expect((await nthBlock(t, 3))[0]).toMatch(/^【系统】你的记忆刚更新了/);
    await t.driver.interrupt(s.id);
    await t.waitFor("turn.ended");
    await turn(t, 4, "四", 2);
    const last = t.stdinBlocks().at(-1)!;
    expect(last[0]).toMatch(/^【系统】你的记忆刚更新了/);
    expect(last[0]).toContain("新习惯");
    expect(last[0]).not.toContain("旧习惯");
    expect(last[1]).toBe("四");
  });

  it("撤销也算一次修改：不重启，带撤销后的内容；改了又撤销回去（agent 没看到过中间那版）不带", async () => {
    const { t, f } = harness();
    t.addSession();
    await turn(t, 1, "一", 1);
    f.userEdit({ text: "新习惯" });
    f.revert();
    await turn(t, 2, "二", 2);
    expect(t.stdinBlocks()[1]).toEqual(["二"]);
    f.userEdit({ text: "新习惯" });
    await turn(t, 3, "三", 3);
    expect(t.stdinBlocks()[2]![0]).toContain("新习惯");
    f.revert();
    await turn(t, 4, "四", 4);
    expect(t.stdinBlocks()[3]![0]).toMatch(new RegExp(FULL));
    expect(t.stdinBlocks()[3]![0]).toContain("小林的习惯");
    expect(t.argvs()).toHaveLength(1);
  });

  it("项目经理自己 hub memory set 改的：只带一句已生效；之后用户再改，带完整内容", async () => {
    const { t, f } = harness();
    t.addSession();
    await turn(t, 1, "一", 1);
    f.selfEdit("- [rule] 我自己记的");
    await turn(t, 2, "二", 2);
    expect(t.stdinBlocks()[1]).toEqual([SELF_NOTE, "二"]);
    f.selfEdit("- [rule] 我自己又记的");
    f.userEdit({ text: "用户改的" });
    await turn(t, 3, "三", 3);
    expect(t.stdinBlocks()[2]![0]).toMatch(new RegExp(FULL));
    expect(t.stdinBlocks()[2]![0]).toContain("用户改的");
    expect(t.argvs()).toHaveLength(1);
  });

  it("命令那一行不带（/compact 会丢掉前面的块），留给下一条", async () => {
    const { t, f } = harness();
    t.addSession();
    await turn(t, 1, "一", 1);
    f.userEdit({ text: "新习惯" });
    await turn(t, 2, "/compact", 2);
    await turn(t, 3, "三", 3);
    expect(t.stdinBlocks()[1]).toEqual(["/compact"]);
    expect(t.stdinBlocks()[2]![0]).toContain("新习惯");
  });

  it("一轮中途写进去的那条带上；停止时它没被取走（agent 没看到），下一条再带", async () => {
    const { t, f } = harness();
    writeFileSync(join(t.dir, "script.json"), JSON.stringify({ capabilities: CAPS, turns: [toolTurn(t, "go1"), toolTurn(t, "go2")], defaultTurn: { steps: [{ text: "好" }] } }));
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    await t.waitFor("agent.text");
    f.userEdit({ text: "第一版" });
    await expect(t.driver.send(s.id, user(2, "插一句"))).resolves.toEqual({ kind: "written", midTurn: true });
    expect((await nthBlock(t, 2))[0]).toContain("第一版");
    release(t, "go1");
    await t.waitFor("turn.ended");
    expect(t.of("turn.ended")[0]!.messageIds).toEqual([1, 2]);
    // 第二轮：中途写的被停止取消，带着的说明退回去
    await t.driver.send(s.id, user(3, "再开始"));
    await t.waitFor("agent.text", undefined, 3);
    f.userEdit({ text: "第二版" });
    await expect(t.driver.send(s.id, user(4, "插一句"))).resolves.toEqual({ kind: "written", midTurn: true });
    expect((await nthBlock(t, 4))[0]).toContain("第二版");
    await t.driver.interrupt(s.id);
    await t.waitFor("message.cancelled");
    expect(t.of("message.cancelled").at(-1)!.messageIds).toEqual([4]);
    await t.waitFor("turn.ended", undefined, 2);
    await turn(t, 5, "五", 3);
    expect(t.stdinBlocks().at(-1)![0]).toContain("第二版");
    expect(t.stdinBlocks().at(-1)![1]).toBe("五");
    // 不看进程数：机器忙时打断的控制消息可能等不到回应、改发 SIGINT，进程会换一个（说明照样要带）
  });

  it("忙着时排队的（老 claude 不能中途写）：写进去时比，带上", async () => {
    const { t, f } = harness({ turns: [{ steps: [{ sleepMs: 300 }, { text: "一" }] }] });
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "一"));
    await expect(t.driver.send(s.id, user(2, "二"))).resolves.toEqual({ kind: "queued" });
    f.userEdit({ text: "新习惯" });
    await t.waitFor("turn.ended", undefined, 2);
    expect(t.stdinBlocks()[1]![0]).toContain("新习惯");
    expect(t.argvs()).toHaveLength(1);
  });

  it("claude 自己开的一轮之后的第一条带上", async () => {
    const { t, f } = harness({ turns: [{ steps: [{ text: "在等后台" }], selfTurn: { steps: [{ text: "后台好了" }], afterMs: 100 } }] });
    const s = t.addSession();
    await t.driver.send(s.id, user(1, "开始"));
    f.userEdit({ text: "新习惯" });
    await t.waitFor("turn.ended", undefined, 2);
    await realSleep(50);
    await turn(t, 2, "二", 3);
    expect(t.stdinBlocks()[1]![0]).toContain("新习惯");
    expect(t.stdinBlocks()[1]![1]).toBe("二");
    void s;
  });

  it("personaNote 抛错：照常写、不带说明，记 internal_error", async () => {
    f = makePersonaFixture();
    h = makeHarness({
      driver: {
        personaNote: () => {
          throw new Error("坏了");
        },
      },
    });
    h.launch.personaRevision = () => 0;
    const t = h;
    t.addSession();
    await turn(t, 1, "一", 1);
    await turn(t, 2, "二", 2);
    expect(t.stdinBlocks()).toEqual([["一"], ["二"]]);
    expect(t.of("driver.error").map((e) => e.code)).toContain("internal_error");
  });

  it("收到 context.compacted 后退回启动态，下一条消息自动经 personaUpdateNote 补发最新记忆（含 PM 自己改过的记忆与 --resume 后压缩）", async () => {
    const boundary = (uuid: string) => ({
      type: "system",
      subtype: "compact_boundary",
      session_id: "s",
      uuid,
      compact_metadata: { trigger: "manual", pre_tokens: 40_000, post_tokens: 5_000 },
    });
    const { t, f } = harness(
      {
        turns: [
          { steps: [{ text: "一" }] },
          { steps: [{ text: "二" }] },
          { steps: [{ raw: JSON.stringify(boundary("cb-1")) }], result: { result: "" } },
          { steps: [{ text: "四" }] },
          { steps: [{ text: "五" }] },
          { steps: [{ raw: JSON.stringify(boundary("cb-2")) }], result: { result: "" } },
          { steps: [{ text: "七" }] },
        ],
      },
      { idleCloseMs: 60 },
    );
    t.driver.onEvent((_id, ev) => {
      if (ev.type === "context.compacted") f.applyEvent(ev);
    });
    t.addSession();

    // 第 1 轮启动；然后 PM 自己改了记忆，第 2 轮只收到简短确认
    await turn(t, 1, "一", 1);
    f.selfEdit("- [rule] PM 自己记下的长期规矩");
    await turn(t, 2, "二", 2);
    expect(t.stdinBlocks()[1]![0]).toBe(SELF_NOTE);

    // 第 3 轮触发 context.compacted → 第 4 轮必须重发完整最新记忆（不再只发“已生效”），第 5 轮不再重复
    await turn(t, 3, "/compact", 3);
    expect(t.of("context.compacted")).toHaveLength(1);
    await turn(t, 4, "四", 4);
    expect(t.stdinBlocks()[3]![0]).toContain(FULL);
    expect(t.stdinBlocks()[3]![0]).toContain("PM 自己记下的长期规矩");
    expect(t.stdinBlocks()[3]![1]).toBe("四");
    await turn(t, 5, "五", 5);
    expect(t.stdinBlocks()[4]).toEqual(["五"]);

    // 闲置退出后 --resume 拉起，再触发一次 context.compacted → 依然能退回启动态并补发最新记忆
    await t.waitFor("session.exited");
    await turn(t, 6, "/compact", 6);
    expect(t.of("context.compacted")).toHaveLength(2);
    await turn(t, 7, "七", 7);
    expect(t.stdinBlocks()[6]![0]).toContain(FULL);
    expect(t.stdinBlocks()[6]![0]).toContain("PM 自己记下的长期规矩");
    expect(t.stdinBlocks()[6]![1]).toBe("七");
  });

  it("ACP 恢复会话重注提示词时记住 personaLaunched，压缩后退回该版本而非 0；未重注的恢复会话退回 0", () => {
    const rebakedHolder: PersonaSeenHolder = { personaSeen: null, personaLaunched: null };
    expect(personaSeenAtStart(rebakedHolder, null, 5, true)).toBe(5);
    expect(personaSeenAfterCompaction(rebakedHolder, 5, true)).toBe(5);

    const nonRebakedHolder: PersonaSeenHolder = { personaSeen: 5, personaLaunched: null };
    expect(personaSeenAtStart(nonRebakedHolder, null, 5, false)).toBe(5);
    expect(personaSeenAfterCompaction(nonRebakedHolder, 5, true)).toBe(0);
  });
});
