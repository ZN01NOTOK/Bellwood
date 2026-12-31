// 续接老会话时模型拿到的开场：claude 默认沿用会话第一次请求时记下的系统提示词，Bellwood 升级后要换成当前的，历史照旧。
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAKE_CLAUDE, makeHarness, type Harness } from "../../daemon/driver/test-helpers.ts";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import { createClaudeForker } from "./handover.ts";

const FLAG = "--system-prompt-snapshot";

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const user = (id: number, text: string) => ({ messageIds: [id], source: "user" as const, text });
const valueOf = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

async function turn(t: Harness, sessionId: number, id: number, n: number): Promise<void> {
  await t.driver.send(sessionId, user(id, `第 ${id} 条`));
  await t.waitFor("turn.ended", undefined, n);
}

describe("续接时的开场", () => {
  it("会话里记着旧开场的老对话：守护进程升级后续接，模型拿到当前开场，会话编号不变", async () => {
    // 不认识参数的 claude 起的会话会把开场记下来，等于升级前的 Bellwood 建的老对话。
    const before = makeHarness({ script: { unknownOptions: [FLAG] } });
    try {
      before.launch.prompt = "旧版开场";
      const old = before.addSession();
      await turn(before, old.id, 1, 1);
      await before.driver.shutdown();

      h = makeHarness({ dir: before.dir });
      h.launch.prompt = "新版开场";
      const s = h.addSession({ vendorSessionId: old.vendorSessionId, hasCompletedTurn: true });
      await turn(h, s.id, 2, 1);
      expect(h.modelPrompts()).toEqual(["旧版开场", "新版开场"]);
      expect(valueOf(h.argvs().at(-1)!, "--resume")).toBe(old.vendorSessionId);
      await h.driver.shutdown();
    } finally {
      await before.cleanup();
    }
  });

  it("每次启动都带参数，再续接也不会退回旧开场", async () => {
    h = makeHarness({ driver: { idleCloseMs: 50 } });
    const t = h;
    const s = t.addSession();
    for (let n = 1; n <= 3; n++) {
      t.launch.prompt = `第 ${n} 版`;
      await turn(t, s.id, n, n);
      await t.waitFor("session.exited", undefined, n);
    }
    expect(t.modelPrompts()).toEqual(["第 1 版", "第 2 版", "第 3 版"]);
    expect(t.argvs().map((argv) => valueOf(argv, FLAG))).toEqual(["off", "off", "off"]);
  });

  it("记忆文件增减：普通投递沿用进程启动时的清单，热替换后的进程拿到最新清单", async () => {
    let listing = "a.md";
    let fingerprint = "v1";
    h = makeHarness({
      driver: {
        prepareLaunch: async (_row, previous) => {
          const memoryListing = previous ?? { dir: "/memory", text: listing };
          const promptFile = join(h!.dir, "prompt.md");
          writeFileSync(promptFile, memoryListing.text);
          return { promptFile, memoryListing, env: {}, fingerprint };
        },
      },
    });
    const s = h.addSession();
    await turn(h, s.id, 1, 1);
    listing = "a.md b.md";
    await turn(h, s.id, 2, 2);
    expect(h.argvs()).toHaveLength(1);
    expect(readFileSync(join(h.dir, "prompt.md"), "utf8")).toBe("a.md");
    fingerprint = "v2";
    await turn(h, s.id, 3, 3);
    expect(h.modelPrompts()).toEqual(["a.md", "a.md b.md"]);
  });

  it("交接复制不关快照：记着旧开场、升级后还没续接过的会话，复制那份接着用记录的开场", async () => {
    h = makeHarness({ script: { unknownOptions: [FLAG] } });
    h.launch.prompt = "旧版开场";
    const s = h.addSession();
    await turn(h, s.id, 1, 1);
    await h.driver.shutdown();
    const promptFile = join(h.dir, "prompt.md");
    writeFileSync(promptFile, "新版开场");
    const env = { PATH: process.env.PATH ?? "", FAKE_CLAUDE_LOG: join(h.dir, "fake-claude.log"), FAKE_CLAUDE_STATE: h.dir };
    const source = {
      sessionId: s.id, vendor: "claude" as const, vendorSessionId: s.vendorSessionId, executablePath: FAKE_CLAUDE,
      cwd: h.dir, addDirs: [], model: null, effort: null, launch: { promptFile, env, fingerprint: "" },
    };
    const forker = createClaudeForker();
    const signal = new AbortController().signal;
    await forker.write(source, await forker.fork(source, signal), "写交接", signal);
    expect(h.modelPrompts()).toEqual(["旧版开场", "旧版开场"]);
  });
});

describe("老版本 claude 不认识这个参数", () => {
  const script = { unknownOptions: [FLAG] };

  it("去掉参数照常起来，消息只送一次，不报会话退出；之后启动不再试", async () => {
    h = makeHarness({ script, driver: { idleCloseMs: 50 } });
    const t = h;
    const s = t.addSession();
    await turn(t, s.id, 1, 1);
    await t.waitFor("session.exited");
    await turn(t, s.id, 2, 2);
    expect(t.argvs().map((argv) => argv.includes(FLAG))).toEqual([true, false, false]);
    expect(t.stdinTexts()).toEqual(["第 1 条", "第 2 条"]);
    expect(t.of("session.exited").map((e) => e.reason)).not.toContain("startup_failed");
    expect(t.of("message.delivered").map((e) => e.messageIds)).toEqual([[1], [2]]);
  });

  it("先起空进程再发消息（总助、Worker 的启动方式）也起得来", async () => {
    h = makeHarness({ script });
    const t = h;
    const s = t.addSession();
    await t.driver.start(s.id);
    await vi.waitFor(() => expect(t.log().some((e) => e.kind === "exit")).toBe(true));
    await turn(t, s.id, 1, 1);
    expect(t.of("session.exited")).toEqual([]);
    expect(t.of("turn.ended")[0]).toMatchObject({ ok: true, messageIds: [1] });
  });

  it("去掉参数后还能照旧处理会话编号冲突", async () => {
    h = makeHarness({ script });
    const t = h;
    const s = t.addSession({ hasCompletedTurn: true });
    await turn(t, s.id, 1, 1);
    expect(t.argvs().map((argv) => [argv.includes(FLAG), argv.includes("--resume")])).toEqual([
      [true, true],
      [false, true],
      [false, false],
    ]);
  });

  it("去掉参数后还报不认识它：按启动失败报出来，不当成会话编号冲突换编号重试", async () => {
    h = makeHarness();
    const runs = join(h.dir, "runs");
    const executablePath = writeExecutableNodeScript(
      join(h.dir, "always-rejects"),
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(runs)}, JSON.stringify(process.argv) + "\\n");
process.stderr.write("error: unknown option '${FLAG}'\\n");
process.exit(1);
`,
    );
    await h.driver.shutdown();
    h = makeHarness({ dir: h.dir, driver: { executablePath } });
    const s = h.addSession({ hasCompletedTurn: true });
    await expect(h.driver.send(s.id, user(1, "你好"))).rejects.toMatchObject({
      code: "spawn_failed",
      message: expect.stringContaining(FLAG),
    });
    const argvs = readFileSync(runs, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    expect(argvs.map((argv) => [argv.includes(FLAG), argv.includes("--resume")])).toEqual([
      [true, true],
      [false, true],
    ]);
    expect(h.of("session.exited").map((e) => e.reason)).toEqual(["startup_failed"]);
    expect(h.of("message.delivered")).toEqual([]);
    rmSync(h.dir, { recursive: true, force: true });
  });
});
