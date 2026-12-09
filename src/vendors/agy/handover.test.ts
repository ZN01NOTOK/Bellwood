import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EMPTY_TOKEN_USAGE } from "../../shared/index.ts";
import { ENV_HUB_SESSION_GRANT, ENV_HUB_SOCK, ENV_HUB_TOKEN } from "../../shared/hub.ts";
import type { FakeAcpLogEntry, FakeAcpScript, FakeAcpTurnScript } from "../_common/acp/fixtures/fake-acp-agent.ts";
import { readJsonLog } from "../../../test/append-log.ts";
import { isAlive } from "../../daemon/driver/process.ts";
import { ForkUnsupportedError } from "../../daemon/handover/forker.ts";
import type { ForkSource } from "../../daemon/handover/forker.ts";
import { FORKERS } from "../../daemon/handover/forkers.ts";
import { AGY_GEMINI_WORKSPACE_DIR } from "./gemini-dir.ts";
import { AGY_FORKERS, AGY_HANDOVER_FORKER_ID, buildAgyHandoverAcpArgs, createAgyHandoverForker } from "./handover.ts";
import { AGY_FORCE_FILE_TOKEN_STORAGE_ENV, AGY_MACOS_LOGIN_KEYCHAIN_REL } from "./paths.ts";
import { writeAgyPromptRules } from "./rules.ts";

const SRC_ID = "11111111-2222-4333-8444-555555555555";

let base: string;
let root: string;
let rec: string;
let bin: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "agy-handover-"));
  root = join(base, "antigravity-cli");
  rec = join(base, "rec");
  mkdirSync(join(root, "conversations"), { recursive: true });
  mkdirSync(rec);
  bin = join(base, "fake-agy.sh");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      'printf "%s\\n" "$@" > "$REC/args"',
      'env > "$REC/env"',
      'pwd > "$REC/cwd"',
      '[ -f "$REC/bg" ] && { sleep 30 & echo $! > "$REC/bg_pid"; }',
      '[ -f "$REC/hang" ] && sleep 30',
      '[ -f "$REC/err" ] && { cat "$REC/err" >&2; exit 3; }',
      'export FAKE_ACP_SCRIPT="$REC/script" FAKE_ACP_LOG="$REC/log"',
      `exec "${process.execPath}" "${fileURLToPath(new URL("../_common/acp/fixtures/fake-acp-agent.ts", import.meta.url))}" "$@"`,
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const source = (over: Partial<ForkSource> = {}): ForkSource => ({
  sessionId: 7,
  vendor: "agy",
  vendorSessionId: SRC_ID,
  executablePath: bin,
  cwd: rec,
  addDirs: [],
  model: null,
  effort: null,
  launch: { promptFile: "/p.md", env: { REC: rec, PATH: process.env.PATH ?? "" }, fingerprint: "fp" },
  ...over,
});

const forker = (extra: Parameters<typeof createAgyHandoverForker>[0] = {}) => createAgyHandoverForker(extra);
const signal = () => new AbortController().signal;

describe("登记", () => {
  it("agy 的清单是原会话只读总结：kind same_session、id agy-same-session，登记在 FORKERS.agy", () => {
    expect(AGY_FORKERS.map((f) => [f.id, f.kind])).toEqual([[AGY_HANDOVER_FORKER_ID, "same_session"]]);
    expect(FORKERS.agy).toBe(AGY_FORKERS);
  });
});

describe("fork：复用原 sessionId，不克隆 SQLite 也不改 UUID", () => {
  it("原样返回原 vendorSessionId，不碰对话目录也不生成新库文件", async () => {
    const srcFile = join(root, "conversations", `${SRC_ID}.db`);
    writeFileSync(srcFile, "original-db-bytes");

    const handle = await forker().fork(source(), signal());
    expect(handle).toEqual({ forkId: SRC_ID });
    expect(readdirSync(join(root, "conversations"))).toEqual([`${SRC_ID}.db`]);
    expect(readFileSync(srcFile, "utf8")).toBe("original-db-bytes");
  });

  it("原会话编号为空抛 ForkUnsupportedError；已中止 signal 立即抛错", async () => {
    for (const bad of ["", "   "]) {
      await expect(forker().fork(source({ vendorSessionId: bad }), signal())).rejects.toBeInstanceOf(ForkUnsupportedError);
    }
    const ac = new AbortController();
    ac.abort(new Error("cancelled"));
    await expect(forker().fork(source(), ac.signal)).rejects.toThrow("cancelled");
  });
});

describe.skipIf(process.platform === "win32")("write over ACP（Arm C1 原会话只读总结）", () => {
  const handle = { forkId: SRC_ID };
  const feed = (turn: FakeAcpTurnScript = {}, overrides: Partial<FakeAcpScript> = {}) => {
    writeFileSync(
      join(rec, "script"),
      JSON.stringify({
        knownSessions: [SRC_ID],
        resumeCapability: true,
        closeCapability: true,
        additionalDirectoriesCapability: true,
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] },
        turns: [{ textChunks: ["交接正文"], usage: { inputTokens: 120, cachedReadTokens: 39603, outputTokens: 20, totalTokens: 39743 }, ...turn }],
        ...overrides,
      }),
    );
  };
  const log = () => readJsonLog<FakeAcpLogEntry>(join(rec, "log"));

  it("重连原 sessionId、不切 plan、不带 --dangerously-skip-permissions、对写工具权限一律返回 cancelled 且保留缓存命中用量", async () => {
    const probePath = join(rec, "must-not-write.txt");
    feed({
      toolCalls: [
        {
          toolCallId: "tc-write",
          title: "Write file",
          name: "write_file",
          kind: "edit",
          requestPermission: { kind: "edit", name: "write_file", title: "Write file" },
          probeWritePath: probePath,
        },
      ],
    });
    const src = source({
      model: "gemini-3.8-flash",
      effort: "low",
      addDirs: ["/code/bar"],
      launch: {
        promptFile: "/p.md",
        env: { REC: rec, PATH: process.env.PATH ?? "", KEEP: "1", [ENV_HUB_TOKEN]: "tok", [ENV_HUB_SESSION_GRANT]: "grant", [ENV_HUB_SOCK]: "/s" },
        fingerprint: "fp",
      },
    });
    const out = await forker().write(src, handle, "请写交接\n第二行", signal());
    expect(out.text).toBe("交接正文");
    expect(out.usage).toEqual({ ...EMPTY_TOKEN_USAGE, input: 120, cacheRead: 39603, cacheWrite: 0, output: 20, context: 39723 });
    expect(existsSync(probePath)).toBe(false);

    const args = readFileSync(join(rec, "args"), "utf8").slice(0, -1).split("\n");
    expect(args).toEqual(["acp", "--sandbox=false"]);
    expect(args).not.toContain("--dangerously-skip-permissions");

    const entries = log();
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: "session/resume",
        sessionId: SRC_ID,
        params: expect.objectContaining({ additionalDirectories: ["/code/bar"] }),
      }),
    );
    expect(entries.some((e) => e.event === "session/set_mode")).toBe(false);
    expect(entries.some((e) => e.event === "session/set_config_option" && e.configId === "mode")).toBe(false);
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: "permission_outcome",
        toolCallId: "tc-write",
        outcome: { outcome: "cancelled" },
      }),
    );
    expect(entries).toContainEqual(expect.objectContaining({ event: "session/prompt", sessionId: SRC_ID, blocks: ["请写交接\n第二行"] }));
    expect(entries).toContainEqual(expect.objectContaining({ event: "session/close", sessionId: SRC_ID }));

    const env = readFileSync(join(rec, "env"), "utf8");
    expect(env).toContain("KEEP=1");
    expect(env).not.toContain(ENV_HUB_TOKEN);
    expect(env).not.toContain(ENV_HUB_SESSION_GRANT);
    expect(env).not.toContain(ENV_HUB_SOCK);
    expect(readFileSync(join(rec, "cwd"), "utf8").trim()).toBe(realpathSync(rec));
  });

  it("原会话起进程时写好了产品提示词规则目录：照样加载且不重写，保持 KV 缓存前缀一致", async () => {
    feed();
    const launchDir = mkdtempSync(join(tmpdir(), "agy-handover-launch-"));
    try {
      const promptFile = join(launchDir, "prompt.md");
      writeFileSync(promptFile, "原会话的提示词");
      const workspace = writeAgyPromptRules(promptFile)!;
      writeFileSync(promptFile, "改过的提示词");
      const src = source({ launch: { promptFile, env: { REC: rec, PATH: process.env.PATH ?? "" }, fingerprint: "fp" } });
      await forker().write(src, handle, "请写交接", signal());
      expect(log().find((entry) => entry.event === "session/resume")?.params).toMatchObject({ additionalDirectories: [workspace] });
      expect(readFileSync(join(workspace, ".agents", "rules", "fusa-01.md"), "utf8")).toContain("原会话的提示词");
    } finally {
      rmSync(launchDir, { recursive: true, force: true });
    }
  });

  it("守护进程自己的环境里有 HUB_* 也不往下传", async () => {
    feed();
    process.env[ENV_HUB_TOKEN] = "leak";
    process.env[ENV_HUB_SOCK] = "/leak.sock";
    try {
      await forker().write(source(), handle, "写", signal());
    } finally {
      delete process.env[ENV_HUB_TOKEN];
      delete process.env[ENV_HUB_SOCK];
    }
    const env = readFileSync(join(rec, "env"), "utf8");
    expect(env).not.toContain("leak");
  });

  it("prompt 响应缺少 usage 时采用流式 usage_update；空文字原样返回给账本判断", async () => {
    feed({ usage: undefined, usageUpdate: { used: 90, size: 1000 } });
    const out = await forker().write(source(), handle, "写", signal());
    expect(out.usage).toEqual({ ...EMPTY_TOKEN_USAGE, context: 90 });

    feed({ textChunks: [] });
    expect((await forker().write(source(), handle, "写", signal())).text).toBe("");
  });

  it("退出码非 0、RPC 错误、非 end_turn 和缺失可执行文件都正确抛错；会话不存在抛 ForkUnsupportedError", async () => {
    feed();
    writeFileSync(join(rec, "err"), "boom happened\n");
    const err = await forker().write(source(), handle, "写", signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ForkUnsupportedError);
    expect((err as Error).message).toContain("boom happened");
    rmSync(join(rec, "err"));

    feed({ throwRpcError: { code: -32001, message: "额度用完" } });
    await expect(forker().write(source(), handle, "写", signal())).rejects.toThrow("额度用完");
    feed({ stopReason: "refusal" });
    await expect(forker().write(source(), handle, "写", signal())).rejects.toThrow("refusal");

    feed({}, { resumeNotFound: true, loadNotFound: true });
    await expect(forker().write(source(), handle, "写", signal())).rejects.toBeInstanceOf(ForkUnsupportedError);

    const missing = await forker()
      .write(source({ executablePath: join(root, "no-such-agy") }), handle, "写", signal())
      .catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(Error);
    expect(missing).not.toBeInstanceOf(ForkUnsupportedError);
  });

  it("signal 中止：立即杀掉进程组并回收，不遗留后台进程；已中止的 signal 不起进程", async () => {
    const ac0 = new AbortController();
    ac0.abort(new Error("shutdown"));
    await expect(forker().write(source(), handle, "写", ac0.signal)).rejects.toThrow("shutdown");
    expect(existsSync(join(rec, "args"))).toBe(false);

    writeFileSync(join(rec, "hang"), "");
    const ac = new AbortController();
    const started = Date.now();
    const p = forker().write(source(), handle, "写", ac.signal);
    setTimeout(() => ac.abort(new Error("user_message")), 150);
    await expect(p).rejects.toThrow("user_message");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("进程退出时即使同组后台子进程还占着 stdout/stderr，也在退出时立即补杀进程组、不卡死", async () => {
    feed();
    writeFileSync(join(rec, "bg"), "");
    const out = await forker().write(source(), handle, "写", signal());
    expect(out.text).toBe("交接正文");
    const bgPid = Number(readFileSync(join(rec, "bg_pid"), "utf8").trim());
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && isAlive(bgPid)) await new Promise((r) => setTimeout(r, 20));
    expect(isAlive(bgPid)).toBe(false);
  });

  it("macOS 隔离 HOME 缺少 login.keychain-db 时注入 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1", async () => {
    feed();
    const isolatedHome = mkdtempSync(join(tmpdir(), "agy-handover-home-"));
    try {
      const srcIsolated = source({
        launch: { promptFile: "/p.md", env: { REC: rec, PATH: process.env.PATH ?? "", HOME: isolatedHome }, fingerprint: "fp" },
      });
      await forker({ platform: "darwin" }).write(srcIsolated, handle, "写", signal());
      expect(readFileSync(join(rec, "env"), "utf8")).toContain(`${AGY_FORCE_FILE_TOKEN_STORAGE_ENV}=1`);

      mkdirSync(join(isolatedHome, "Library", "Keychains"), { recursive: true });
      writeFileSync(join(isolatedHome, AGY_MACOS_LOGIN_KEYCHAIN_REL), "");
      await forker({ platform: "darwin" }).write(srcIsolated, handle, "写", signal());
      expect(readFileSync(join(rec, "env"), "utf8")).not.toContain(`${AGY_FORCE_FILE_TOKEN_STORAGE_ENV}=1`);
    } finally {
      rmSync(isolatedHome, { recursive: true, force: true });
    }
  });

  it("原会话存在合法 agy-gemini 隔离目录时，交接进程传 --gemini-dir 复用过滤配置", async () => {
    expect(buildAgyHandoverAcpArgs()).toEqual(["acp", "--sandbox=false"]);
    expect(buildAgyHandoverAcpArgs("/tmp/gdir")).toEqual(["acp", "--sandbox=false", "--gemini-dir", "/tmp/gdir"]);

    feed();
    const launchDir = realpathSync(mkdtempSync(join(tmpdir(), "agy-handover-gdir-")));
    try {
      const promptFile = join(launchDir, "prompt.md");
      writeFileSync(promptFile, "提示词");
      const gdir = join(launchDir, AGY_GEMINI_WORKSPACE_DIR);
      mkdirSync(join(gdir, "config"), { recursive: true });
      writeFileSync(join(gdir, "config", "mcp_config.json"), '{"mcpServers":{}}\n', "utf8");
      const src = source({ launch: { promptFile, env: { REC: rec, PATH: process.env.PATH ?? "" }, fingerprint: "fp" } });
      await forker().write(src, handle, "请写交接", signal());
      const args = readFileSync(join(rec, "args"), "utf8").trim().split("\n");
      expect(args).toEqual(["acp", "--sandbox=false", "--gemini-dir", gdir]);
    } finally {
      rmSync(launchDir, { recursive: true, force: true });
    }
  });
});

describe("remove：安全空操作，绝不删除原会话 SQLite 或 brain 目录", () => {
  it("调用 remove 不会删除或修改任何原会话文件", async () => {
    const dbFile = join(root, "conversations", `${SRC_ID}.db`);
    const brainFile = join(root, "brain", SRC_ID, "note.md");
    mkdirSync(join(root, "brain", SRC_ID), { recursive: true });
    writeFileSync(dbFile, "keep-me");
    writeFileSync(brainFile, "keep-note");

    await forker().remove({ forkId: SRC_ID, extra: { root } });

    expect(readFileSync(dbFile, "utf8")).toBe("keep-me");
    expect(readFileSync(brainFile, "utf8")).toBe("keep-note");
  });
});
