import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_VENDORS,
  ENV_HUB_SOCK,
  ENV_HUB_TOKEN,
  MEMORY_LISTING_MAX_BYTES,
  PM_MEMORY_MAX_DIR_SCAN,
  ORCHESTRATION_SKILL_NAME,
  PM_AUTO_COMPACT_WINDOW,
  REVIEW_HOOKS_DIR,
  REVIEW_PRE_PUSH_HOOK,
  SANDBOX_PLATFORMS,
  TASK_GRAPH_SKILL_NAME,
  WORKER_BACKGROUND_HOLD_MAX_MS,
  applyCapabilitiesPatch,
  buildReadonlyPolicy,
  defaultCapabilityPolicy,
  orchestrationSkillMarkdown,
  productSkillsCatalogEntry,
  taskGraphSkillCatalogEntry,
  taskGraphSkillMarkdown,
  type AgentSessionRow,
  type CapabilityInventory,
  type LaunchContext,
  type CapabilityPolicy,
} from "../shared/index.ts";
import { COMPUTER_USE, COMPUTER_USE_CAPS, COMPUTER_USE_INVENTORY, COMPUTER_USE_PLUGIN_KEY, SANDBOX_APPROVAL } from "../../test/sandbox-approval-fixture.ts";
import { WORKER_ENV, buildSessionSettings, stateDirDenyRule } from "../vendors/claude/settings.ts";
import { launchFingerprint } from "../shared/launch.ts";
import { buildSandboxPolicy, readCodexLaunchConfig, codexReadonlyConfig } from "../vendors/codex/protocol.ts";
import { writeAgyPromptRules } from "../vendors/agy/rules.ts";
import { vendorNeedsOuterReadonlySandbox } from "./driver/kernel-readonly.ts";
import { bwrapArgs, readonlyBwrapArgs, readonlySeatbeltProfile, registerWin32MxcReadonlyProvider, seatbeltProfile } from "./driver/write-scope.ts";
import { createLedger } from "./ledger/index.ts";
import { createResolveFolder } from "./ledger/files.ts";
import { getAgentSession } from "./store/index.ts";
import { openTestDb } from "./store/test-helpers.ts";
import { isPathInsideOrEqual } from "./platform/index.ts";
import { piReadonlySandboxInput } from "../vendors/pi/readonly.ts";
import { projectWorktreesDir } from "../shared/paths.ts";
import { createLaunchPreparer } from "./launch.ts";
import { createSideChatMemoryStore, type SideChatMemoryStore } from "./side-chat-memory.ts";
import { orchestrationSkillFile, taskGraphSkillFile } from "./task-graph-skill.ts";
import { agentSeatOf, launchVendorOf } from "../shared/agent-seat.ts";
import { buildFingerprintPrompt, buildSystemPrompt, deriveCapabilitiesBoundary, deriveSandboxBoundary, type RuntimeEnvironmentBoundary } from "./prompt.ts";
import { noProjectContext, projectContext, workerContext } from "./test-helpers.ts";

let dir: string;
beforeEach(() => {
  // 和守护进程一样传真实路径（macOS 的 /var 是 /private/var）：沙箱规则按真实路径比
  dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-hub-prompt-")));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(`${dir}-session-tmp`, { recursive: true, force: true });
});

describe("prepareLaunch（M2、M3）", () => {
  const hubSock = "/private/var/agent-hub/run/hub.sock";
  let worktreesDir: string;
  let contexts: Map<number, LaunchContext>;
  let issued: number[];
  let launchDir: string;
  const tokens = {
    issue: (sessionId: number) => {
      issued.push(sessionId);
      return `token-of-${sessionId}`;
    },
  };
  const sessionTmp = {
    allocate: (sessionId: number) => {
      const tmp = join(`${dir}-session-tmp`, String(sessionId));
      mkdirSync(tmp, { recursive: true });
      return tmp;
    },
  };
  const seatOf = (ctx: LaunchContext) => agentSeatOf(ctx, join(dir, "state", "pm-memory", String(ctx.pm.id)));
  const promptOf = (ctx: LaunchContext, cwd: string, sessionDir?: string, runtime?: RuntimeEnvironmentBoundary) =>
    buildSystemPrompt(seatOf(ctx), launchVendorOf(ctx), { cwd, ...(sessionDir === undefined ? {} : { launchDir: sessionDir }), ...(runtime === undefined ? {} : { runtime }) });
  const fingerprintOf = (ctx: LaunchContext, cwd: string, sessionDir?: string, runtime?: RuntimeEnvironmentBoundary) =>
    buildFingerprintPrompt(seatOf(ctx), launchVendorOf(ctx), { cwd, ...(sessionDir === undefined ? {} : { launchDir: sessionDir }), ...(runtime === undefined ? {} : { runtime }) });
  const make = (basePath = "/usr/bin:/bin", osSandboxed = true, env?: NodeJS.ProcessEnv) =>
    createLaunchPreparer({ sessionTmp, env,
      launchDir,
      // 数据目录：临时目录本身（Worker 的 worktree 建在它下面）
      dataDir: dir,
      stateDir: join(dir, "state"),
      osSandboxed,
      worktreesDir,
      getLaunchContext: (id) => {
        const ctx = contexts.get(id);
        if (!ctx) throw new Error(`no launch context for ${id}`);
        return ctx;
      },
      tokens,
      hubSock,
      hubBinDir: "/agent-hub/run/bin",
      basePath,
    });
  const row = (id: number, cwd = dir, role: "pm" | "worker" = "pm"): AgentSessionRow => ({
    id,
    role,
    conversationId: id,
    pmId: role === "pm" ? 1 : null,
    workerId: role === "worker" ? 5 : null,
    vendor: "claude",
    vendorSessionId: `vendor-${id}`,
    cwd,
    addDirs: [],
    generation: 1,
    model: null,
    effort: null,
    pid: null,
    status: "idle",
    hasCompletedTurn: false,
    lastEventAt: null,
    rateLimit: null,
    usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, context: 0 },
    createdAt: 0,
    updatedAt: 0,
  });

  beforeEach(() => {
    contexts = new Map([
      [7, projectContext()],
      [8, noProjectContext()],
    ]);
    issued = [];
    launchDir = join(dir, "state", "launch");
    worktreesDir = join(dir, "worktrees");
  });

  it("bounds the full UTF-8 suffix and escapes special names without splitting paths", async () => {
    const root = join(dir, "state", "pm-memory", "1");
    mkdirSync(root, { recursive: true });
    const special = "a `#\u202e.md";
    const names = [special, ...Array.from({ length: 10 }, (_, i) => `图${i}${"星".repeat(72)}.png`)];
    for (const name of names) writeFileSync(join(root, name), "HIDDEN_PAYLOAD");
    const prepare = make();
    const files = await prepare(row(7));
    const prompt = readFileSync(files.promptFile, "utf8");
    const base = promptOf(projectContext(), dir, join(launchDir, "7"));
    const suffix = prompt.slice(base.length - 1);
    expect(prompt.startsWith(base)).toBe(true);
    expect(Buffer.byteLength(suffix)).toBeLessThanOrEqual(MEMORY_LISTING_MAX_BYTES);
    expect(suffix).not.toMatch(/HIDDEN_PAYLOAD|\u202e|`/);
    expect(suffix).toContain("清单可能不完整，可浏览目录。");
    const shown = suffix.split("\n").filter((line) => line.startsWith('"')).map((line) => JSON.parse(line));
    expect(shown.length).toBeGreaterThan(1);
    expect(shown).toEqual(names.slice(0, shown.length));
  });

  it("warns of possible omissions at the exact scan cap even when all eligible files fit", async () => {
    const root = join(dir, "state", "pm-memory", "1");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "visible.md"), "");
    for (let i = 1; i < PM_MEMORY_MAX_DIR_SCAN; i++) writeFileSync(join(root, `.private-${i}`), "");
    const files = await make()(row(7));
    expect(files.memoryListing?.text).toContain('"visible.md"\n清单可能不完整，可浏览目录。');
    expect(files.memoryListing?.text).not.toContain(".private");
  });

  it("signals an exhausted scan even when filtered names take no display space", async () => {
    const root = join(dir, "state", "pm-memory", "1");
    mkdirSync(root, { recursive: true });
    for (let i = 0; i <= PM_MEMORY_MAX_DIR_SCAN; i++) writeFileSync(join(root, `.private-${i}`), "");
    const files = await make()(row(7));
    expect(files.memoryListing?.text).toContain("清单可能不完整，可浏览目录。");
    expect(files.memoryListing?.text).not.toContain(".private");
  });

  it("lists PM filenames with empty memory, refreshes on generation change and keeps the live fingerprint", async () => {
    const root = join(dir, "state", "pm-memory", "1");
    mkdirSync(join(root, "参考"), { recursive: true });
    const file = join(root, "参考", "遥星.md");
    writeFileSync(file, "PRIVATE_BODY");
    for (const name of ["MEMORY.md", ".hidden", "key.pem", "图.gif"]) writeFileSync(join(root, name), "PRIVATE_BODY");
    linkSync(join(root, ".hidden"), join(root, "linked.txt"));
    if (process.platform !== "win32") symlinkSync(file, join(root, "alias.md"));
    const pm = { ...projectContext().pm, persona: "" };
    contexts.set(7, projectContext({ pm }));
    const prepare = make();
    const first = await prepare(row(7));
    const prompt = readFileSync(first.promptFile, "utf8");
    expect(prompt).toContain('"参考/遥星.md"\n"图.gif"');
    expect(prompt).not.toMatch(/PRIVATE_BODY|\.hidden|key\.pem|linked\.txt|alias\.md|# 你的记忆/);
    renameSync(file, join(root, "新名.md"));
    rmSync(join(root, "图.gif"));
    writeFileSync(join(root, "追加.txt"), "");
    const live = await prepare(row(7), first.memoryListing);
    expect(readFileSync(live.promptFile, "utf8")).toBe(prompt);
    const persona = "- [index] 仅在发布时读 repo:guide.md\n- [until 2000-01-01] EXPIRED_RULE";
    contexts.set(9, projectContext({ sessionId: 9, pm: { ...pm, persona } }));
    const next = await prepare({ ...row(9), generation: 2 });
    const updated = readFileSync(next.promptFile, "utf8");
    expect(updated).toContain('"新名.md"\n"追加.txt"');
    expect(updated).toContain("- [index] 仅在发布时读 repo:guide.md");
    expect(updated).not.toMatch(/EXPIRED_RULE|遥星|图.gif/);
    expect((await prepare(row(7))).fingerprint).toBe(first.fingerprint);
  });

  it("keeps Code Mode in the selected PM settings across relaunches only", async () => {
    const prepare = make();
    const ordinary = await prepare(row(7));
    const settings = JSON.parse(readFileSync(ordinary.settingsFile!, "utf8"));
    contexts.set(7, { ...projectContext(), claudeCodeMode: true });
    const selected = await prepare(row(7));
    expect(selected.fingerprint).not.toBe(ordinary.fingerprint);
    expect(JSON.parse(readFileSync(selected.settingsFile!, "utf8"))).toEqual({
      ...settings, env: { ...settings.env, CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" },
    });
    expect((await make()(row(7))).fingerprint).toBe(selected.fingerprint);
    const sibling = await prepare(row(8));
    expect(JSON.parse(readFileSync(sibling.settingsFile!, "utf8")).env).toEqual(settings.env);
  });

  it("写 prompt.md、settings.json（放行 hub、hub.sock）；env 带令牌、socket、PATH；fingerprint 按两份内容算（记忆除外）", async () => {
    const files = await make()(row(7));
    const base = join(launchDir, "7");
    expect(files).toMatchObject({
      promptFile: join(base, "prompt.md"),
      settingsFile: join(base, "settings.json"),
      env: { [ENV_HUB_TOKEN]: "token-of-7", [ENV_HUB_SOCK]: hubSock, PATH: `/agent-hub/run/bin${delimiter}/usr/bin:/bin` },
    });
    const prompt = readFileSync(files.promptFile, "utf8");
    const settings = readFileSync(files.settingsFile!, "utf8");
    expect(prompt).toBe(promptOf(projectContext(), dir, base));
    expect(JSON.parse(settings)).toEqual(
      buildSessionSettings({ role: "pm", hubSock, stateDir: join(dir, "state"), osSandboxed: true, autoCompactWindow: PM_AUTO_COMPACT_WINDOW }),
    );
    expect(JSON.parse(settings).env).toEqual({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(PM_AUTO_COMPACT_WINDOW) });
    expect(files.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    expect(files.fingerprint).toBe(
      launchFingerprint({ prompt: fingerprintOf(projectContext(), dir, base), settings, skills: productSkillsCatalogEntry() }),
    );
    expect(files.personaRevision).toBe(projectContext().pm.personaRevision);
    // 项目经理不受可写范围限制
    expect(files.writeScope).toBeUndefined();
    // 项目经理有后台任务时用驱动层的默认兜底
    expect(files.backgroundHoldMaxMs).toBeUndefined();
    // 令牌只在 env 里，不进任何文件
    for (const content of [prompt, settings]) expect(content).not.toContain("token-of-7");
  });

  it("同一个会话两次 prepareLaunch：令牌相同、fingerprint 相同", async () => {
    const prepare = make();
    const a = await prepare(row(7));
    const b = await prepare(row(7));
    expect(b.env[ENV_HUB_TOKEN]).toBe(a.env[ENV_HUB_TOKEN]);
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(issued).toEqual([7, 7]);
  });

  it("建了项目：还没有项目的会话 fingerprint 变了（下一条消息前按新提示词重启）", async () => {
    const prepare = make();
    const before = await prepare(row(8));
    contexts.set(8, noProjectContext({ project: projectContext().project }));
    expect((await prepare(row(8))).fingerprint).not.toBe(before.fingerprint);
  });

  it("记忆变了：提示词里是新的、带上新的版本号，fingerprint 不变（不重启，下一条消息前加说明）", async () => {
    const prepare = make();
    const base = await prepare(row(7));
    const ctx = projectContext();
    const variants: LaunchContext[] = [
      { ...ctx, pm: { ...ctx.pm, persona: "以后回复都用列表。", personaRevision: 3 } },
      { ...ctx, pm: { ...ctx.pm, persona: "", personaRevision: 5 } },
    ];
    for (const v of variants) {
      contexts.set(7, v);
      const files = await prepare(row(7));
      expect(files.fingerprint).toBe(base.fingerprint);
      expect(files.personaRevision).toBe(v.pm.personaRevision);
      expect(readFileSync(files.promptFile, "utf8")).toBe(promptOf(v, dir, join(launchDir, "7")));
    }
  });

  it("项目经理：启动目录里写两份内置技能 skills/{fusa-task-graph,bellwood-orchestration}/SKILL.md（0600），LaunchFiles.skillsDir 指向它们的根；提示词里写两者的绝对路径", async () => {
    const files = await make()(row(7));
    const base = join(launchDir, "7");
    expect(files.skillsDir).toBe(join(base, "skills"));
    const graphFile = taskGraphSkillFile(base);
    const orchFile = orchestrationSkillFile(base);
    expect(graphFile).toBe(join(base, "skills", TASK_GRAPH_SKILL_NAME, "SKILL.md"));
    expect(orchFile).toBe(join(base, "skills", ORCHESTRATION_SKILL_NAME, "SKILL.md"));
    expect(readFileSync(graphFile, "utf8")).toBe(taskGraphSkillMarkdown());
    expect(readFileSync(orchFile, "utf8")).toBe(orchestrationSkillMarkdown());
    if (process.platform !== "win32") {
      expect(statSync(graphFile).mode & 0o777).toBe(0o600);
      expect(statSync(orchFile).mode & 0o777).toBe(0o600);
      expect(statSync(join(base, "skills", TASK_GRAPH_SKILL_NAME)).mode & 0o777).toBe(0o700);
      expect(statSync(join(base, "skills", ORCHESTRATION_SKILL_NAME)).mode & 0o777).toBe(0o700);
    }
    expect(readdirSync(join(base, "skills")).sort()).toEqual([ORCHESTRATION_SKILL_NAME, TASK_GRAPH_SKILL_NAME]);
    const promptText = readFileSync(files.promptFile, "utf8");
    expect(promptText).toContain(graphFile);
    expect(promptText).toContain(orchFile);
  });

  it("任务图技能内容没变就不重写（inode、mtime 不变：agy 的硬链接和各家缓存都还有效）；被改坏了下次启动写回", async () => {
    const prepare = make();
    const first = await prepare(row(7));
    const file = taskGraphSkillFile(join(launchDir, "7"));
    const before = statSync(file);
    const second = await prepare(row(7));
    const after = statSync(file);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(second.fingerprint).toBe(first.fingerprint);
    writeFileSync(file, "被改坏了");
    const third = await prepare(row(7));
    expect(readFileSync(file, "utf8")).toBe(taskGraphSkillMarkdown());
    // 正文不进 fingerprint（加载时才读文件，改了不用重启）
    expect(third.fingerprint).toBe(first.fingerprint);
  });

  it("任务图技能的名字和说明进 fingerprint（各家在会话开头读进技能清单）；正文不进", () => {
    const base = { prompt: "p", settings: "s" };
    expect(launchFingerprint({ ...base, skills: "a\nb" })).not.toBe(launchFingerprint(base));
    expect(launchFingerprint({ ...base, skills: "a\nb" })).not.toBe(launchFingerprint({ ...base, skills: "a\nc" }));
    expect(launchFingerprint({ ...base, skills: taskGraphSkillCatalogEntry() })).toBe(launchFingerprint({ ...base, skills: taskGraphSkillCatalogEntry() }));
    expect(taskGraphSkillCatalogEntry()).not.toContain("## 建图");
  });

  it("leaves the inherited npm cache to npm for normal Worker launches", async () => {
    contexts.set(9, workerContext());
    const cache = join(dir, "host-cache");
    const files = await make(undefined, true, { Npm_Config_Cache: cache })(row(9, dir, "worker"));
    const config = JSON.parse(readFileSync(join(launchDir, "9", "bin", "npx.json"), "utf8"));
    expect(Object.keys(files.env).filter((key) => /^npm_config_cache$/i.test(key))).toEqual([]);
    expect(config.isolatedCache).toBeUndefined();
    expect(config.injected.npm_config_cache).toBeUndefined();
  });

  it("records the npm cache it replaces for read-only Worker launches", async () => {
    contexts.set(9, workerContext({ readonly: true }));
    const cache = join(dir, "host-cache");
    const files = await make(undefined, true, { Npm_Config_Cache: cache })({ ...row(9, dir, "worker"), vendor: "agy" });
    const config = JSON.parse(readFileSync(join(launchDir, "9", "bin", "npx.json"), "utf8"));
    expect(files.env.Npm_Config_Cache).toBe(config.isolatedCache);
    expect(config.injected.Npm_Config_Cache).toBe(config.isolatedCache);
    expect(config.inherited).toMatchObject({ Npm_Config_Cache: cache, npm_config_cache: null });
  });

  it.skipIf(process.platform === "win32")("prepares a Worker through a trusted data-root alias", async () => {
    const alias = join(dir, "alias");
    symlinkSync(dir, alias, "dir");
    launchDir = join(alias, "state", "launch");
    const cwd = join(dir, "worktree");
    contexts.set(9, workerContext({ worktreePath: cwd }));
    const files = await make()(row(9, cwd, "worker"));
    expect(readFileSync(join(files.env.PLUGIN_DATA!, "cd4a.config.json"), "utf8")).toContain("chromeArg");
  });

  it("Worker：不写、不挂任务图技能（没有 skillsDir，提示词里没有路径）；启动目录里残留的也删掉", async () => {
    contexts.set(9, workerContext());
    const stale = join(launchDir, "9", "skills", TASK_GRAPH_SKILL_NAME);
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "SKILL.md"), "旧的");
    const files = await make()(row(9, dir, "worker"));
    expect(files.skillsDir).toBeUndefined();
    expect(existsSync(join(launchDir, "9", "skills"))).toBe(false);
    const prompt = readFileSync(files.promptFile, "utf8");
    expect(prompt).not.toContain("SKILL.md");
    expect(prompt).not.toContain(TASK_GRAPH_SKILL_NAME);
    const expectedRuntime: RuntimeEnvironmentBoundary = {
      workspace: { kind: "worktree", cwd: dir, mainFolder: "/work/foo", writableAddDirs: [] },
      sandbox: deriveSandboxBoundary({ vendor: "claude", readonly: false, osSandboxed: true }),
      capabilities: deriveCapabilitiesBoundary(),
    };
    expect(files.fingerprint).toBe(
      launchFingerprint({ prompt: fingerprintOf(workerContext(), dir, undefined, expectedRuntime), settings: readFileSync(files.settingsFile!, "utf8") }),
    );
  });

  it("Worker 的会话不带性格设定的版本号", async () => {
    contexts.set(9, workerContext());
    expect((await make()(row(9, dir, "worker"))).personaRevision).toBeUndefined();
  });

  it("文件夹变了：fingerprint 跟着变", async () => {
    const prepare = make();
    const base = (await prepare(row(7))).fingerprint;
    const ctx = projectContext();
    const variants: LaunchContext[] = [
      { ...ctx, project: { ...ctx.project!, otherFolders: ["/work/foo-docs", "/work/more"] } },
      { ...ctx, project: { ...ctx.project!, mainFolder: "/work/foo2" } },
    ];
    for (const v of variants) {
      contexts.set(7, v);
      expect((await prepare(row(7))).fingerprint).not.toBe(base);
    }
  });

  it("守护进程的 PATH 是空的：PATH 就是 hub 所在目录，没有多余的冒号", async () => {
    expect((await make("")(row(7))).env.PATH).toBe("/agent-hub/run/bin");
  });

  it("拿不到启动上下文（会话不存在）：抛错，驱动层按 spawn_failed 处理", async () => {
    await expect(make()(row(99))).rejects.toThrow(/no launch context/);
  });

  // ---- M3 ----

  it("项目经理：设置文件是 buildSessionSettings(pm)（auto 档，没有拒绝规则）；env 里没有关自动记忆", async () => {
    const files = await make()(row(7));
    const settings = JSON.parse(readFileSync(files.settingsFile!, "utf8"));
    expect(settings.permissions.defaultMode).toBe("auto");
    expect(settings.permissions.deny).toBeUndefined();
    expect(settings.env).toEqual({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(PM_AUTO_COMPACT_WINDOW) });
    expect(files.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    for (const key of Object.keys(WORKER_ENV)) expect(files.env[key]).toBeUndefined();
  });

  it("有项目的项目经理：启动前建好 <数据目录>/worktrees/<项目编号>/（--add-dir 要求目录在）；重复调没事", async () => {
    const target = projectWorktreesDir(worktreesDir, projectContext().project!.id);
    expect(existsSync(target)).toBe(false);
    await make()(row(7));
    expect(existsSync(target)).toBe(true);
    await make()(row(7));
    expect(existsSync(target)).toBe(true);
  });

  it("还没有项目的项目经理：不建 worktrees 目录", async () => {
    await make()(row(8));
    expect(existsSync(worktreesDir)).toBe(false);
  });

  it("Worker：提示词是 Worker 的四段提示词（含规矩、没有先问用户清单）；设置文件是 buildSessionSettings(worker)；env 有自己的令牌和关自动记忆", async () => {
    const worktree = join(dir, "wt");
    contexts.set(9, workerContext({ worktreePath: worktree }));
    const files = await make()(row(9, worktree, "worker"));
    const prompt = readFileSync(files.promptFile, "utf8");
    const expectedRuntime: RuntimeEnvironmentBoundary = {
      workspace: { kind: "worktree", cwd: worktree, mainFolder: "/work/foo", writableAddDirs: [] },
      sandbox: deriveSandboxBoundary({ vendor: "claude", readonly: false, osSandboxed: true }),
      capabilities: deriveCapabilitiesBoundary(),
    };
    expect(prompt).toBe(promptOf(workerContext({ worktreePath: worktree }), worktree, undefined, expectedRuntime));
    expect(prompt).not.toContain("先问用户的事");
    const workerSettings = JSON.parse(readFileSync(files.settingsFile!, "utf8"));
    expect(workerSettings).toEqual(buildSessionSettings({ role: "worker", hubSock, stateDir: join(dir, "state"), osSandboxed: true }));
    expect("env" in workerSettings).toBe(false);
    expect(files.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    expect(files.env).toMatchObject({ ...WORKER_ENV, [ENV_HUB_TOKEN]: "token-of-9", [ENV_HUB_SOCK]: hubSock, PATH: `${join(launchDir, "9", "bin")}${delimiter}/agent-hub/run/bin${delimiter}/usr/bin:/bin` });
    expect(files.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    // 可写范围：数据目录里只有自己的 worktree
    expect(files.writeScope).toMatchObject({ dataDir: dir, protectedRoots: [dir], writableDirs: [worktree] });
    // 有后台命令时最多等多久（到点驱动层关进程、账本照常汇报）
    expect(files.backgroundHoldMaxMs).toBe(WORKER_BACKGROUND_HOLD_MAX_MS);
  });

  it("在主文件夹干活的 Worker：数据目录整个不能写，主文件夹在数据目录外不受影响", async () => {
    const main = "/Users/u/code/app";
    contexts.set(9, workerContext());
    expect((await make()(row(9, main, "worker"))).writeScope).toMatchObject({
      dataDir: dir,
      protectedRoots: [dir],
      writableDirs: [],
    });
  });

  it("同一个项目的项目经理和 Worker：Worker 多 autoMemoryEnabled、state/ 的兜底拒绝规则，包进 OS 沙箱时关掉 claude 自带的沙箱", async () => {
    contexts.set(9, workerContext());
    const pm = JSON.parse(readFileSync((await make()(row(7))).settingsFile!, "utf8"));
    const worker = JSON.parse(readFileSync((await make()(row(9, dir, "worker"))).settingsFile!, "utf8"));
    expect(worker.permissions).toEqual({ ...pm.permissions, deny: [stateDirDenyRule(join(dir, "state"))] });
    expect(worker.sandbox).toEqual({ ...pm.sandbox, enabled: false });
    expect(worker.autoMemoryEnabled).toBe(false);
    expect(pm.autoMemoryEnabled).toBeUndefined();
    expect(pm.sandbox.enabled).toBeUndefined();
  });

  it("没有 OS 沙箱的机器（不是 macOS）：不关 claude 自带的沙箱，state/ 的拒绝规则照样有；跑完配置脚本沙箱就绪后无需重建 preparer 立即生效", async () => {
    contexts.set(9, workerContext());
    let sandboxReady = false;
    const prepare = createLaunchPreparer({ sessionTmp,
      launchDir,
      dataDir: dir,
      stateDir: join(dir, "state"),
      osSandboxed: () => sandboxReady,
      worktreesDir,
      getLaunchContext: (id) => contexts.get(id)!,
      tokens,
      hubSock,
      hubBinDir: "/agent-hub/run/bin",
    });
    const before = JSON.parse(readFileSync((await prepare(row(9, dir, "worker"))).settingsFile!, "utf8"));
    expect(before.sandbox.enabled).toBeUndefined();
    expect(before.permissions.deny).toEqual([stateDirDenyRule(join(dir, "state"))]);

    sandboxReady = true;
    const after = JSON.parse(readFileSync((await prepare(row(9, dir, "worker"))).settingsFile!, "utf8"));
    expect(after.sandbox.enabled).toBe(false);
  });

  it("claude 只读 Worker：设置文件是只读翻译（沙箱 denyWrite 盖住工作目录和 add-dir 的真实路径）；进程不包外层沙箱（没有 writeScope）；开关变了 fingerprint 跟着变", async () => {
    const make2 = () => createLaunchPreparer({ sessionTmp, launchDir, dataDir: dir, stateDir: join(dir, "state"), homeDir: "/Users/u", osSandboxed: true, worktreesDir, getLaunchContext: (id) => contexts.get(id)!, tokens, hubSock, hubBinDir: "/agent-hub/run/bin" });
    contexts.set(9, workerContext());
    const prepare = make2();
    const wt = join(dir, "wt");
    const extra = join(dir, "extra");
    mkdirSync(wt, { recursive: true });
    mkdirSync(extra, { recursive: true });
    const worker = { ...row(9, wt, "worker"), addDirs: [extra, join(dir, "not-created-yet")] };
    const normal = await prepare(worker);
    contexts.set(9, workerContext({ readonly: true }));
    const readonly = await prepare(worker);
    const policy = readonly.readonly!;
    expect(policy).toMatchObject(buildReadonlyPolicy({ homeDir: "/Users/u", stateDir: join(dir, "state") }));
    const settings = JSON.parse(readFileSync(readonly.settingsFile!, "utf8"));
    expect(settings).toEqual(
      buildSessionSettings({ role: "worker", readonly: { policy, denyWrite: [realpathSync(wt), realpathSync(extra), join(dir, "not-created-yet")] }, hubSock, stateDir: join(dir, "state"), osSandboxed: true }),
    );
    expect(settings.permissions.defaultMode).toBe("default");
    expect("env" in settings).toBe(false);
    expect(readonly.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    if (process.platform === "win32") {
      expect(settings.sandbox).toMatchObject({ enabled: false });
    } else {
      expect(settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, enableWeakerNetworkIsolation: true });
      // 读权限与项目经理一致：没有 denyRead 和 Read(...) 拒绝规则；数据目录只进 denyWrite
      expect(settings.sandbox.filesystem).not.toHaveProperty("denyRead");
      expect(settings.permissions.deny.filter((rule: string) => rule.startsWith("Read("))).toEqual([]);
      expect(settings.sandbox.filesystem.denyWrite).toContain(dir);
    }
    expect(readonly.writeScope).toBeUndefined();
    expect(normal.writeScope).toMatchObject({ dataDir: dir, protectedRoots: [dir], writableDirs: [wt] });
    expect(readonly.fingerprint).not.toBe(normal.fingerprint);
  });

  it("agy 的只读 Worker：不写 launchFiles 的厂商不生成设置文件；可写范围照旧（外层沙箱是 agy 自己那条线）；LaunchFiles.readonly 照给", async () => {
    contexts.set(9, workerContext({ readonly: true }));
    const files = await make()({ ...row(9, dir, "worker"), vendor: "agy" });
    expect(files.settingsFile).toBeUndefined();
    expect(existsSync(join(launchDir, "9", "settings.json"))).toBe(false);
    expect(files.writeScope).toMatchObject({ dataDir: dir, protectedRoots: [dir], writableDirs: [] });
    expect(files.readonly).toBeDefined();
  });

  it("不写 launchFiles 的厂商（agy、codex）：不生成 claude 的设置文件、Worker 也不多设 claude 的环境变量；令牌、socket、PATH 照给（A15）", async () => {
    contexts.set(9, workerContext());
    for (const vendor of ["agy", "codex"] as const) {
      const files = await make()({ ...row(9, dir, "worker"), vendor });
      expect(files.settingsFile, vendor).toBeUndefined();
      for (const key of Object.keys(WORKER_ENV)) expect(files.env[key], `${vendor}:${key}`).toBeUndefined();
      expect(files.env).toMatchObject({ [ENV_HUB_TOKEN]: "token-of-9", [ENV_HUB_SOCK]: hubSock, PATH: `${join(launchDir, "9", "bin")}${delimiter}/agent-hub/run/bin${delimiter}/usr/bin:/bin` });
    }
  });

  it("只读 Worker：LaunchFiles.readonly 是统一策略（密钥清单只作写侧边界，读权限与项目经理一致）；普通 Worker、项目经理没有", async () => {
    const make2 = () => createLaunchPreparer({ sessionTmp, launchDir, dataDir: dir, stateDir: join(dir, "state"), homeDir: "/Users/u", osSandboxed: true, worktreesDir, getLaunchContext: (id) => contexts.get(id)!, tokens, hubSock, hubBinDir: "/agent-hub/run/bin" });
    contexts.set(9, workerContext({ readonly: true }));
    const readonly = await make2()(row(9, dir, "worker"));
    expect(readonly.readonly).toMatchObject(buildReadonlyPolicy({ homeDir: "/Users/u", stateDir: join(dir, "state") }));
    expect(readonly.readonly!.secretPaths).toContain("/Users/u/.ssh");
    expect(readonly.readonly!.protectedRoots).toContain(dir);
    expect(readonly.readonly!.workerReadBoundary?.readScope.dataDir).toBe(dir);
    contexts.set(9, workerContext());
    expect((await make2()(row(9, dir, "worker"))).readonly).toBeUndefined();
    contexts.set(1, projectContext());
    expect((await make2()(row(1))).readonly).toBeUndefined();
  });

  it("数据目录读边界只管普通 Worker：writeScope.readScope 放行这次会话自己的启动目录；只读 Worker 自己不受读边界（普通 Worker 读边界只留给 MCP 探测与 Windows 回退令牌），数据目录与记忆副本根进写侧受保护根", async () => {
    const make2 = () => createLaunchPreparer({ sessionTmp, launchDir, dataDir: dir, stateDir: join(dir, "state"), homeDir: "/Users/u", osSandboxed: true, worktreesDir, getLaunchContext: (id) => contexts.get(id)!, tokens, hubSock, hubBinDir: "/agent-hub/run/bin" });
    for (const name of ["state", "backups", "pm-home", "pm-notes", "sent-files", "uploads", "tools"]) mkdirSync(join(dir, name), { recursive: true });
    mkdirSync(join(dir, "run", "bin"), { recursive: true });
    writeFileSync(join(dir, "run", "admin.sock"), "");
    writeFileSync(join(dir, "run", "hub.sock"), "");
    const wt = join(worktreesDir, "1", "9");
    mkdirSync(wt, { recursive: true });
    const ownLaunch = join(launchDir, "9");
    contexts.set(9, workerContext());
    const normal = await make2()({ ...row(9, wt, "worker"), vendor: "agy" });
    expect(normal.writeScope?.readScope).toEqual({
      dataDir: dir,
      readable: [join(dir, "worktrees"), join(dir, "uploads"), join(dir, "tools"), join(dir, "side-chat-home"), join(dir, "run", "bin"), ownLaunch],
      connectable: [join(dir, "run", "hub.sock")],
    });
    contexts.set(9, workerContext({ readonly: true }));
    const readonly = await make2()({ ...row(9, wt, "worker"), vendor: "agy" });
    expect(Object.keys(readonly.readonly ?? {}).sort()).toEqual(["connectors", "protectedRoots", "secretGlobs", "secretPaths", "stateDir", "workerReadBoundary"]);
    expect(readonly.readonly?.workerReadBoundary?.readScope).toEqual(normal.writeScope?.readScope);
    expect(readonly.readonly?.protectedRoots?.[0]).toBe(dir);
    expect(readonly.readonly?.protectedRoots?.[1]).toMatch(/bw-scmem-/);
    expect(readonly.readonly?.secretPaths.some((p) => p.startsWith(`${dir}/`))).toBe(false);
  });

  it("只读 Worker：策略变了 fingerprint 跟着变（驱动层下一条消息前重启）；同样的策略 fingerprint 不变", () => {
    const policy = buildReadonlyPolicy({ homeDir: "/Users/u", stateDir: "/s" });
    const base = { prompt: "p", settings: "{}" };
    expect(launchFingerprint({ ...base, readonly: policy })).toBe(launchFingerprint({ ...base, readonly: buildReadonlyPolicy({ homeDir: "/Users/u", stateDir: "/s" }) }));
    expect(launchFingerprint({ ...base, readonly: policy })).not.toBe(launchFingerprint(base));
    expect(launchFingerprint({ ...base, readonly: buildReadonlyPolicy({ homeDir: "/Users/u", stateDir: "/s", connectors: { deny: ["jenkins/*"] } }) })).not.toBe(launchFingerprint({ ...base, readonly: policy }));
  });

  it("审查 Worker（6 家都一样）：启动目录里写拒绝推送的 pre-push，env 用 GIT_CONFIG_* 把 core.hooksPath 指过去；codex 原样透传给它起的 shell；普通 Worker 没有", async () => {
    const hooksDir = join(launchDir, "9", REVIEW_HOOKS_DIR);
    contexts.set(9, workerContext({ branch: null, review: { branch: "hub/1-impl", snapshot: null } }));
    for (const vendor of AGENT_VENDORS) {
      const files = await make()({ ...row(9, dir, "worker"), vendor });
      expect(files.env, vendor).toMatchObject({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooksDir });
      if (vendor === "codex") {
        expect(readCodexLaunchConfig(files).config["shell_environment_policy.set"]).toMatchObject({ GIT_CONFIG_VALUE_0: hooksDir });
      }
    }
    expect(readFileSync(join(hooksDir, "pre-push"), "utf8")).toBe(REVIEW_PRE_PUSH_HOOK);
    if (process.platform !== "win32") expect(statSync(join(hooksDir, "pre-push")).mode & 0o777).toBe(0o755);
    contexts.set(9, workerContext());
    expect((await make()(row(9, dir, "worker"))).env.GIT_CONFIG_COUNT).toBeUndefined();
  });

  it("不是项目经理也不是 Worker 的会话：抛错", async () => {
    contexts.set(10, { ...projectContext(), role: "assistant" });
    await expect(make()(row(10))).rejects.toThrow(/assistant/);
  });

  describe("按项目经理收窄 Skill、MCP 与 Connector（LaunchFiles.capabilities）", () => {
    const policies = (pm: () => CapabilityPolicy, router: () => CapabilityPolicy = () => defaultCapabilityPolicy("router")) => ({
      getPmCapabilityPolicy: pm,
      getRouterCapabilityPolicy: router,
    });
    const sampleInventory: CapabilityInventory = {
      scannedAt: 1_000,
      items: [
        {
          key: "skill:aws-auth",
          kind: "skill",
          name: "aws-auth",
          description: "AWS auth",
          groupId: "skill:global",
          vendors: ["claude", "codex", "pi", "deepseek"],
          dir: "/skills/aws-auth",
        },
        {
          key: "mcp:codegraph",
          kind: "mcp",
          name: "codegraph",
          description: null,
          groupId: "mcp:global",
          vendors: ["claude", "codex", "agy", "pi", "deepseek"],
        },
        {
          key: "connector:claude:claude.ai Gmail",
          kind: "connector",
          name: "Gmail",
          description: null,
          groupId: "connector:account:claude",
          vendors: ["claude"],
        },
      ],
      groups: [],
      truncated: false,
    };

    it("keeps launch settings unchanged under the all-open policy while tracking inventory changes", async () => {
      const baseline = await make()(row(7));
      const baseSettings = readFileSync(baseline.settingsFile!, "utf8");
      const withAllOpen = createLaunchPreparer({ sessionTmp,
        launchDir,
        dataDir: dir,
        stateDir: join(dir, "state"),
        osSandboxed: true,
        worktreesDir,
        getLaunchContext: (id) => contexts.get(id)!,
        tokens,
        hubSock,
        hubBinDir: "/agent-hub/run/bin",
        basePath: "/usr/bin:/bin",
        capabilityPolicies: policies(() => defaultCapabilityPolicy("pm")),
        capabilityInventory: { get: async () => sampleInventory },
      });
      const files = await withAllOpen(row(7));
      expect(files.capabilities).toBeUndefined();
      expect(readFileSync(files.settingsFile!, "utf8")).toBe(baseSettings);
      expect(files.fingerprint).toBe(baseline.fingerprint);
      expect(files.capabilityCheck?.fingerprint).toEqual(expect.any(String));
    });

    it("PM 与名下普通、只读、审查 Worker 均继承该 PM 选择并计入 fingerprint；总助不跟项目走，默认一个不带", async () => {
      let currentPolicy: CapabilityPolicy = applyCapabilitiesPatch(defaultCapabilityPolicy("pm"), {
        set: {
          "skill:aws-auth": false,
          "mcp:codegraph": false,
          "connector:claude:claude.ai Gmail": false,
        },
      });
      const seenProjectDirs: Array<string | null> = [];
      const prepare = createLaunchPreparer({ sessionTmp,
        launchDir,
        dataDir: dir,
        stateDir: join(dir, "state"),
        homeDir: "/Users/u",
        osSandboxed: true,
        worktreesDir,
        getLaunchContext: (id) => contexts.get(id)!,
        tokens,
        hubSock,
        hubBinDir: "/agent-hub/run/bin",
        basePath: "/usr/bin:/bin",
        capabilityPolicies: policies(() => currentPolicy),
        capabilityInventory: {
          get: async ({ projectDir }) => {
            seenProjectDirs.push(projectDir);
            return sampleInventory;
          },
        },
      });

      const pmFiles = await prepare(row(7));
      expect(pmFiles.capabilities?.deny).toEqual({
        skills: ["aws-auth"],
        mcp: ["codegraph"],
        connectors: ["claude.ai Gmail"],
        plugins: [],
        pluginOf: { skills: {}, mcp: {} },
      });
      const pmSettings = JSON.parse(readFileSync(pmFiles.settingsFile!, "utf8"));
      expect(pmSettings.skillOverrides).toEqual({ "aws-auth": "off" });
      expect(pmSettings.deniedMcpServers).toEqual([
        { serverName: "claude.ai Gmail" },
        { serverName: "codegraph" },
      ]);

      contexts.set(9, workerContext());
      const workerRestricted = await prepare({ ...row(9, dir, "worker"), vendor: "codex" });
      expect(workerRestricted.capabilities?.deny.mcp).toEqual(["codegraph"]);
      expect(workerRestricted.capabilities?.deny.skills).toEqual(["aws-auth"]);

      contexts.set(11, workerContext({ readonly: true }));
      const roWorker = await prepare({ ...row(11, dir, "worker"), vendor: "agy" });
      expect(roWorker.readonly).toBeDefined();
      expect(roWorker.capabilities?.deny.mcp).toEqual(["codegraph"]);

      contexts.set(12, workerContext({ branch: null, review: { branch: "hub/1-impl", snapshot: null } }));
      const reviewWorker = await prepare({ ...row(12, dir, "worker"), vendor: "pi" });
      expect(reviewWorker.env.GIT_CONFIG_COUNT).toBe("1");
      expect(reviewWorker.capabilities?.deny.mcp).toEqual(["codegraph"]);

      const routerHome = join(dir, "state", "router-home");
      mkdirSync(routerHome, { recursive: true });
      const assistantRow: AgentSessionRow = {
        ...row(20, routerHome, "pm"),
        role: "assistant",
        conversationId: null,
        pmId: null,
        workerId: null,
        vendor: "claude",
      };
      const assistantFiles = await prepare(assistantRow);
      expect(assistantFiles.capabilities?.deny).toEqual({
        skills: ["aws-auth"],
        mcp: ["codegraph"],
        connectors: ["claude.ai Gmail"],
        plugins: [],
        pluginOf: { skills: {}, mcp: {} },
      });
      expect(assistantFiles.capabilities?.allow).toEqual({ skills: [], mcp: [] });
      const assistantSettings = JSON.parse(readFileSync(assistantFiles.settingsFile!, "utf8"));
      expect(assistantSettings.skillOverrides).toEqual({ "aws-auth": "off" });
      expect(assistantSettings.deniedMcpServers).toEqual([{ serverName: "claude.ai Gmail" }, { serverName: "codegraph" }]);

      currentPolicy = defaultCapabilityPolicy("pm");
      const workerAllOpen = await prepare({ ...row(9, dir, "worker"), vendor: "codex" });
      expect(workerAllOpen.capabilities).toBeUndefined();
      expect(workerAllOpen.fingerprint).toBe(workerRestricted.fingerprint);
      expect(workerAllOpen.capabilityCheck?.fingerprint).not.toBe(workerRestricted.capabilityCheck?.fingerprint);
      expect(new Set(seenProjectDirs)).toEqual(new Set([projectContext().project!.mainFolder, null]));
    });

    const preparerWith = (pm: () => CapabilityPolicy, router?: () => CapabilityPolicy, seen?: Array<string | null>) =>
      createLaunchPreparer({ sessionTmp,
        launchDir,
        dataDir: dir,
        stateDir: join(dir, "state"),
        homeDir: "/Users/u",
        osSandboxed: true,
        worktreesDir,
        getLaunchContext: (id) => contexts.get(id)!,
        tokens,
        hubSock,
        hubBinDir: "/agent-hub/run/bin",
        basePath: "/usr/bin:/bin",
        capabilityPolicies: policies(pm, router),
        capabilityInventory: {
          get: async ({ projectDir }) => {
            seen?.push(projectDir);
            return sampleInventory;
          },
        },
      });
    const routerRow = (): AgentSessionRow => {
      const routerHome = join(dir, "state", "router-home");
      mkdirSync(routerHome, { recursive: true });
      return { ...row(20, routerHome, "pm"), role: "assistant", conversationId: null, pmId: null, workerId: null, vendor: "codex" };
    };

    it("总助只挂用户在能力设置里打开的那几项，只看全局清单，改了设置 fingerprint 跟着变", async () => {
      let routerPolicy = defaultCapabilityPolicy("router");
      const seen: Array<string | null> = [];
      const prepare = preparerWith(() => defaultCapabilityPolicy("pm"), () => routerPolicy, seen);
      const zero = await prepare(routerRow());
      expect(zero.capabilities?.allow).toEqual({ skills: [], mcp: [] });
      expect(zero.capabilities?.deny.mcp).toEqual(["codegraph"]);
      routerPolicy = applyCapabilitiesPatch(routerPolicy, { set: { "mcp:codegraph": true } });
      const opened = await prepare(routerRow());
      expect(opened.capabilities?.allow.mcp).toEqual(["codegraph"]);
      expect(opened.capabilities?.deny).toMatchObject({ skills: ["aws-auth"], mcp: [] });
      expect(opened.fingerprint).not.toBe(zero.fingerprint);
      expect(seen).toEqual([null, null]);
    });

    it("总助三端对齐 PM 无沙箱：win32 无 MXC 下 dispatch 完整透传已开 MCP/连接器且无 readonly/writeScope，catalog 强制全关能力且不调 prepareOsSandbox", async () => {
      const routerPolicy = applyCapabilitiesPatch(defaultCapabilityPolicy("router"), {
        set: {
          "mcp:codegraph": true,
          "connector:claude:claude.ai Gmail": true,
        },
      });
      let purpose: "dispatch" | "catalog" = "dispatch";
      let osSandboxCalls = 0;
      const prepare = createLaunchPreparer({
        sessionTmp,
        launchDir,
        dataDir: dir,
        stateDir: join(dir, "state"),
        homeDir: "/Users/u",
        osSandboxed: false,
        workerPlatform: "win32",
        worktreesDir,
        getLaunchContext: (id) => contexts.get(id)!,
        tokens,
        hubSock,
        hubBinDir: "/agent-hub/run/bin",
        basePath: "/usr/bin:/bin",
        routerPurposeOf: () => purpose,
        prepareOsSandbox: async () => {
          osSandboxCalls++;
        },
        capabilityPolicies: policies(() => defaultCapabilityPolicy("pm"), () => routerPolicy),
        capabilityInventory: {
          get: async () => sampleInventory,
        },
      });

      const claudeRouter = (): AgentSessionRow => ({ ...routerRow(), vendor: "claude" });

      purpose = "dispatch";
      const dispatchFiles = await prepare(claudeRouter());
      expect(osSandboxCalls).toBe(0);
      expect(dispatchFiles.readonly).toBeUndefined();
      expect(dispatchFiles.writeScope).toBeUndefined();
      expect(dispatchFiles.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
      expect(dispatchFiles.env[ENV_HUB_TOKEN]).toEqual(expect.any(String));
      expect(dispatchFiles.env[ENV_HUB_SOCK]).toBe(hubSock);
      expect(dispatchFiles.capabilities?.allow.mcp).toEqual(["codegraph"]);
      expect(dispatchFiles.capabilities?.deny.mcp).toEqual([]);
      expect(dispatchFiles.capabilities?.deny.connectors).toEqual([]);
      const dispatchSettings = JSON.parse(readFileSync(dispatchFiles.settingsFile!, "utf8")) as {
        permissions?: { defaultMode?: string; deny?: string[] };
        deniedMcpServers?: Array<{ serverName: string }>;
      };
      expect(dispatchSettings.permissions?.defaultMode).toBe("auto");
      expect(dispatchSettings.deniedMcpServers ?? []).toEqual([]);

      purpose = "catalog";
      const catalogFiles = await prepare(claudeRouter());
      expect(osSandboxCalls).toBe(0);
      expect(catalogFiles.readonly).toBeUndefined();
      expect(catalogFiles.writeScope).toBeUndefined();
      expect(catalogFiles.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
      expect(catalogFiles.env[ENV_HUB_TOKEN]).toBeUndefined();
      expect(catalogFiles.env[ENV_HUB_SOCK]).toBeUndefined();
      expect(catalogFiles.env.PATH).toBe("/usr/bin:/bin");
      expect(catalogFiles.capabilities?.allow).toEqual({ skills: [], mcp: [] });
      expect(catalogFiles.capabilities?.deny.mcp).toEqual(["codegraph"]);
      expect(catalogFiles.capabilities?.deny.connectors).toEqual(["claude.ai Gmail"]);
      expect(catalogFiles.capabilities?.deny.skills).toEqual(["aws-auth"]);
    });

    it("Worker 三档：inherit 跟项目，none 一个不带，custom 只挂点名且项目里开着的", async () => {
      const project = applyCapabilitiesPatch(defaultCapabilityPolicy("pm"), { set: { "skill:aws-auth": false } });
      const prepare = preparerWith(() => project);
      contexts.set(9, workerContext());
      const inherit = await prepare({ ...row(9, dir, "worker"), vendor: "codex" });
      expect(inherit.capabilities?.allow.mcp).toEqual(["codegraph"]);
      contexts.set(9, { ...workerContext(), workerCapabilities: { mode: "none" } });
      const none = await prepare({ ...row(9, dir, "worker"), vendor: "codex" });
      expect(none.capabilities?.allow).toEqual({ skills: [], mcp: [] });
      expect(none.capabilities?.deny.mcp).toEqual(["codegraph"]);
      expect(none.fingerprint).toBe(inherit.fingerprint);
      expect(none.capabilityCheck?.fingerprint).not.toBe(inherit.capabilityCheck?.fingerprint);
      contexts.set(9, { ...workerContext(), workerCapabilities: { mode: "custom", allow: ["mcp:codegraph", "skill:aws-auth"] } });
      const custom = await prepare({ ...row(9, dir, "worker"), vendor: "codex" });
      expect(custom.capabilities?.allow).toEqual({ skills: [], mcp: ["codegraph"] });
      expect(custom.capabilities?.deny.skills).toEqual(["aws-auth"]);

      const pluginInventory = {
        ...sampleInventory,
        items: [
          ...sampleInventory.items,
          {
            key: "mcp:plugin:sales:salesforce",
            kind: "mcp" as const,
            name: "plugin:sales:salesforce",
            description: null,
            groupId: "mcp:plugin:claude:sales@synced",
            vendors: ["claude" as const],
            plugins: { claude: "sales@synced" },
          },
        ],
      };
      const prepareWithPlugin = createLaunchPreparer({
        sessionTmp,
        launchDir,
        dataDir: dir,
        stateDir: join(dir, "state"),
        homeDir: "/Users/u",
        osSandboxed: true,
        worktreesDir,
        getLaunchContext: (id) => contexts.get(id)!,
        tokens,
        hubSock,
        hubBinDir: "/agent-hub/run/bin",
        basePath: "/usr/bin:/bin",
        capabilityPolicies: policies(() => defaultCapabilityPolicy("pm")),
        capabilityInventory: { get: async () => pluginInventory },
      });
      contexts.set(10, { ...workerContext(), workerCapabilities: { mode: "custom", allow: ["mcp:plugin:sales:salesforce"] } });
      const pluginBlocked = await prepareWithPlugin({ ...row(10, dir, "worker"), vendor: "claude" });
      expect(pluginBlocked.capabilities?.allow.mcp).toEqual([]);
      expect(readFileSync(pluginBlocked.promptFile, "utf8")).toContain(
        "点名的外接能力（mcp:plugin:sales:salesforce）在项目设置中未开启，本次未挂载任何外部 MCP、Skill 或连接器。",
      );
    });

    it("只读 Worker 点名挂了 MCP 也照样受只读策略和沙箱约束，不放宽", async () => {
      const prepare = preparerWith(() => defaultCapabilityPolicy("pm"));
      contexts.set(11, workerContext({ readonly: true }));
      const plain = await prepare({ ...row(11, dir, "worker"), vendor: "codex" });
      contexts.set(11, { ...workerContext({ readonly: true }), workerCapabilities: { mode: "custom", allow: ["mcp:codegraph"] } });
      const custom = await prepare({ ...row(11, dir, "worker"), vendor: "codex" });
      expect(custom.capabilities?.allow.mcp).toEqual(["codegraph"]);
      expect(custom.readonly?.connectors.allowUnannotatedServers).toEqual(["codegraph"]);
      expect({ ...custom.readonly, connectors: plain.readonly?.connectors }).toEqual(plain.readonly);
      expect(custom.readonly).toBeDefined();
      expect(custom.writeScope).toEqual(plain.writeScope);
    });

    it("refreshes only the vendors that can see the added global skill", async () => {
      const policy = applyCapabilitiesPatch(defaultCapabilityPolicy("pm"), {
        set: { "skill:aws-auth": false, "mcp:codegraph": false },
      });
      let inventory = sampleInventory;
      const prepare = createLaunchPreparer({ sessionTmp,
        launchDir,
        dataDir: dir,
        stateDir: join(dir, "state"),
        homeDir: "/Users/u",
        osSandboxed: true,
        worktreesDir,
        getLaunchContext: (id) => contexts.get(id)!,
        tokens,
        hubSock,
        hubBinDir: "/agent-hub/run/bin",
        basePath: "/usr/bin:/bin",
        capabilityPolicies: policies(() => policy),
        capabilityInventory: { get: async () => inventory },
      });
      contexts.set(9, workerContext());
      const before = {
        claude: (await prepare(row(7))).capabilityCheck?.fingerprint,
        codex: (await prepare({ ...row(9, dir, "worker"), vendor: "codex" })).capabilityCheck?.fingerprint,
        pi: (await prepare({ ...row(9, dir, "worker"), vendor: "pi" })).capabilityCheck?.fingerprint,
        cursor: (await prepare({ ...row(9, dir, "worker"), vendor: "cursor" })).capabilityCheck?.fingerprint,
      };
      inventory = {
        ...sampleInventory,
        items: [
          ...sampleInventory.items,
          {
            key: "skill:new-global",
            kind: "skill",
            name: "new-global",
            description: null,
            groupId: "skill:global",
            vendors: ["claude", "codex", "pi"],
            dir: "/skills/new-global",
          },
        ],
      };
      const after = {
        claude: (await prepare(row(7))).capabilityCheck?.fingerprint,
        codex: (await prepare({ ...row(9, dir, "worker"), vendor: "codex" })).capabilityCheck?.fingerprint,
        pi: (await prepare({ ...row(9, dir, "worker"), vendor: "pi" })).capabilityCheck?.fingerprint,
        cursor: (await prepare({ ...row(9, dir, "worker"), vendor: "cursor" })).capabilityCheck?.fingerprint,
      };
      expect(after.claude).not.toBe(before.claude);
      expect(after.codex).not.toBe(before.codex);
      expect(after.pi).not.toBe(before.pi);
      expect(after.cursor).toBe(before.cursor);
    });
  });

  describe("侧聊记忆副本、全厂商沙箱隔离与快照冻结（F1/F3/F4/M8/M9）", () => {
    const stores: SideChatMemoryStore[] = [];
    afterEach(async () => {
      for (const store of stores.splice(0)) {
        await store.sweepOrphans(new Set());
        store.cleanupEmptyRoot();
      }
    });
    const makeSideChatMemory = (stateDir: string) => {
      const store = createSideChatMemoryStore({ ledgerFile: join(stateDir, "side-chat-memory.json"), tmpRoot: `${dir}-session-tmp` });
      stores.push(store);
      return store;
    };
    const sideChatContext = (vendor: AgentSessionRow["vendor"], persona: string): LaunchContext => ({
      ...workerContext({ readonly: true, workspace: "main", branch: null, worktreePath: null }),
      pm: { id: 1, name: "林", persona },
      worker: { ...workerContext({ readonly: true, workspace: "main", branch: null, worktreePath: null }).worker!, kind: "side_chat" },
      vendor: vendor as LaunchContext["vendor"],
    });

    it("Claude 侧聊在 POSIX 与 Windows 下将副本迁出 state/，读权限与项目经理一致（不写 Read 拒绝规则和 denyRead），副本照样禁写", async () => {
      const stateDir = join(dir, "state");
      const pmMemoryDir = join(stateDir, "pm-memory");
      const repo = join(dir, "repo");
      mkdirSync(join(pmMemoryDir, "1", "notes"), { recursive: true });
      mkdirSync(join(launchDir, "1"), { recursive: true });
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(pmMemoryDir, "1", "MEMORY.md"), "- [index] notes/release.md — 发版说明\n");
      writeFileSync(join(pmMemoryDir, "1", "notes", "release.md"), "RELEASE_NOTES");
      writeFileSync(join(pmMemoryDir, "1", ".env"), "SECRET_KEY=1");
      const sideChatMemory = makeSideChatMemory(stateDir);

      registerWin32MxcReadonlyProvider({ available: () => true, wrapReadonly: (b) => b });
      try {
        for (const platform of ["darwin", "linux", "win32"] as const) {
          const sid = platform === "darwin" ? 20 : platform === "linux" ? 21 : 22;
          contexts.set(sid, sideChatContext("claude", "- [index] notes/release.md — 发版说明"));
          const prepare = createLaunchPreparer({
            sessionTmp,
            sideChatMemory,
            launchDir,
            dataDir: dir,
            stateDir,
            pmMemoryDir,
            homeDir: "/Users/u",
            osSandboxed: true,
            workerPlatform: platform,
            worktreesDir,
            getLaunchContext: (id) => contexts.get(id)!,
            tokens,
            hubSock,
            hubBinDir: "/agent-hub/run/bin",
            basePath: "/usr/bin:/bin",
            prepareOsSandbox: async () => {},
          });
          const files = await prepare({ ...row(sid, repo, "worker"), vendor: "claude" });
          const copyDir = sideChatMemory.get(sid)!;
          expect(copyDir, platform).toBeTruthy();
          expect(isPathInsideOrEqual(stateDir, copyDir), platform).toBe(false);
          const prompt = readFileSync(files.promptFile, "utf8");
          expect(readFileSync(join(copyDir, "notes", "release.md"), "utf8"), platform).toBe("RELEASE_NOTES");
          expect(existsSync(join(copyDir, ".env")), platform).toBe(false);
          expect(prompt, platform).toContain(copyDir);
          expect(prompt, platform).not.toContain(join(pmMemoryDir, "1"));
          expect(prompt, platform).toContain("全盘只读");
          expect(prompt, platform).toContain("读取范围：与项目经理一致");
          expect(prompt, platform).not.toContain("关闭工具内置沙箱");
          if (platform === "win32") {
            expect(prompt, platform).toContain("Windows MXC ProcessContainer");
            expect(prompt, platform).not.toContain("Restricted Token");
          } else {
            expect(prompt, platform).toContain("厂商内置只读沙箱");
            expect(prompt, platform).not.toContain("`sandbox-exec`");
            expect(prompt, platform).not.toContain("`bwrap`");
          }

          const settings = JSON.parse(readFileSync(files.settingsFile!, "utf8"));
          const winSettings = buildSessionSettings({
            role: "worker",
            readonly: { policy: files.readonly!, denyWrite: [repo] },
            hubSock,
            stateDir,
            osSandboxed: true,
            platform: "win32",
          });
          for (const deny of [settings.permissions.deny, winSettings.permissions.deny ?? []]) {
            expect(deny.some((r: string) => r.startsWith("Read(")), platform).toBe(false);
          }
          if (platform !== "win32") {
            expect(settings.sandbox.filesystem, platform).not.toHaveProperty("denyRead");
            expect(settings.sandbox.filesystem.denyWrite.some((p: string) => isPathInsideOrEqual(p, copyDir)), platform).toBe(true);
          }
        }
      } finally {
        registerWin32MxcReadonlyProvider(null);
      }
    });

    it("全 8 家厂商侧聊均可读取自身独立 pm-memory 副本、副本不拷敏感文件、读侧不再拦 state/ 与记忆副本根（只禁写）", async () => {
      const stateDir = join(dir, "state");
      const pmMemoryDir = join(stateDir, "pm-memory");
      const repo = join(dir, "repo");
      mkdirSync(join(pmMemoryDir, "1"), { recursive: true });
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(pmMemoryDir, "1", "MEMORY.md"), "- [index] topic.md — 专题\n");
      writeFileSync(join(pmMemoryDir, "1", "topic.md"), "TOPIC_BODY");
      writeFileSync(join(pmMemoryDir, "1", ".env"), "API_KEY=secret");
      writeFileSync(join(pmMemoryDir, "1", "id_rsa"), "PRIVATE_KEY");
      const sideChatMemory = makeSideChatMemory(stateDir);

      let sid = 30;
      for (const vendor of AGENT_VENDORS) {
        sid++;
        contexts.set(sid, sideChatContext(vendor, "- [index] topic.md — 专题"));
        const prepare = createLaunchPreparer({
          sessionTmp,
          sideChatMemory,
          launchDir,
          dataDir: dir,
          stateDir,
          pmMemoryDir,
          homeDir: "/Users/u",
          osSandboxed: true,
          workerPlatform: "linux",
          worktreesDir,
          getLaunchContext: (id) => contexts.get(id)!,
          tokens,
          hubSock,
          hubBinDir: "/agent-hub/run/bin",
          basePath: "/usr/bin:/bin",
          prepareOsSandbox: async () => {},
        });
        const files = await prepare({ ...row(sid, repo, "worker"), vendor });
        const copyDir = sideChatMemory.get(sid)!;
        expect(isPathInsideOrEqual(stateDir, copyDir), vendor).toBe(false);
        expect(readFileSync(join(copyDir, "topic.md"), "utf8"), vendor).toBe("TOPIC_BODY");
        expect(existsSync(join(copyDir, ".env")), vendor).toBe(false);
        expect(existsSync(join(copyDir, "id_rsa")), vendor).toBe(false);
        expect(files.readonly, vendor).not.toHaveProperty("isolatedReadDir");
        expect(files.readonly!.protectedRoots, vendor).toEqual(expect.arrayContaining([dir, sideChatMemory.root]));
        if (vendor === "codex") {
          for (const platform of ["darwin", "linux"] as const) {
            expect(codexReadonlyConfig(files.readonly!, { platform }), platform).not.toHaveProperty("permissions.hub_readonly.filesystem");
          }
        }
        if (vendor === "pi") {
          const piInput = piReadonlySandboxInput({ homeDir: "/Users/u", tmpDir: files.tmpDir!, policy: files.readonly! });
          const bwrap = readonlyBwrapArgs({ command: "pi", args: [] }, piInput, { uid: 1000 });
          for (const masked of [dir, stateDir, sideChatMemory.root]) expect(bwrap, masked).not.toContain(masked);
          expect(readonlySeatbeltProfile(piInput)).not.toContain("(deny file-read*");
        }
      }
    });

    it("侧聊后续轮次（deliverNext / 空闲恢复）不再重拷 pm-memory 也不覆写 prompt.md 或破坏 agy 规则与 fingerprint", async () => {
      const stateDir = join(dir, "state");
      const pmMemoryDir = join(stateDir, "pm-memory");
      const repo = join(dir, "repo");
      mkdirSync(join(pmMemoryDir, "1"), { recursive: true });
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(pmMemoryDir, "1", "MEMORY.md"), "- [rule] V1_MEMORY\n- [index] notes.md — 笔记\n");
      writeFileSync(join(pmMemoryDir, "1", "notes.md"), "NOTES_V1");
      const sideChatMemory = makeSideChatMemory(stateDir);

      let currentPersona = "- [rule] V1_MEMORY\n- [index] notes.md — 笔记";
      const prepare = createLaunchPreparer({
        sessionTmp,
        sideChatMemory,
        launchDir,
        dataDir: dir,
        stateDir,
        pmMemoryDir,
        homeDir: "/Users/u",
        osSandboxed: true,
        workerPlatform: "darwin",
        worktreesDir,
        getLaunchContext: () => sideChatContext("agy", currentPersona),
        tokens,
        hubSock,
        hubBinDir: "/agent-hub/run/bin",
        basePath: "/usr/bin:/bin",
        prepareOsSandbox: async () => {},
      });

      const session = { ...row(45, repo, "worker"), vendor: "agy" as const };
      const first = await prepare(session);
      const copy45 = sideChatMemory.get(45)!;
      const promptT1 = readFileSync(first.promptFile, "utf8");
      const agyWs1 = writeAgyPromptRules(first.promptFile)!;
      const ruleT1 = readFileSync(join(agyWs1, ".agents", "rules", "fusa-01.md"), "utf8");

      currentPersona = "- [rule] V2_AFTER_OPEN";
      writeFileSync(join(pmMemoryDir, "1", "MEMORY.md"), "- [rule] V2_AFTER_OPEN\n");
      writeFileSync(join(pmMemoryDir, "1", "notes.md"), "NOTES_V2_MUTATED");

      const second = await prepare(session);
      const promptT2 = readFileSync(second.promptFile, "utf8");
      const agyWs2 = writeAgyPromptRules(second.promptFile)!;
      const ruleT2 = readFileSync(join(agyWs2, ".agents", "rules", "fusa-01.md"), "utf8");

      expect(sideChatMemory.get(45)).toBe(copy45);
      expect(second.fingerprint).toBe(first.fingerprint);
      expect(readFileSync(join(copy45, "notes.md"), "utf8")).toBe("NOTES_V1");
      expect(readFileSync(join(copy45, "MEMORY.md"), "utf8")).toContain("V1_MEMORY");
      expect(promptT2).toBe(promptT1);
      expect(promptT2).not.toContain("V2_AFTER_OPEN");
      expect(ruleT2).toBe(ruleT1);

      const claudeSession = { ...row(46, repo, "worker"), vendor: "claude" as const };
      let emptyPersona = "";
      const prepareEmpty = createLaunchPreparer({
        sessionTmp,
        sideChatMemory,
        launchDir,
        dataDir: dir,
        stateDir,
        pmMemoryDir,
        homeDir: "/Users/u",
        osSandboxed: true,
        workerPlatform: "darwin",
        worktreesDir,
        getLaunchContext: () => ({ ...sideChatContext("claude", emptyPersona), pm: { id: 2, name: "林", persona: emptyPersona } }),
        tokens,
        hubSock,
        hubBinDir: "/agent-hub/run/bin",
        basePath: "/usr/bin:/bin",
        prepareOsSandbox: async () => {},
      });
      const c1 = await prepareEmpty(claudeSession);
      const copy46 = sideChatMemory.get(46)!;
      const cPrompt1 = readFileSync(c1.promptFile, "utf8");
      emptyPersona = "- [rule] added after open";
      mkdirSync(join(pmMemoryDir, "2"), { recursive: true });
      writeFileSync(join(pmMemoryDir, "2", "late.md"), "LATE");
      const c2 = await prepareEmpty(claudeSession);
      expect(sideChatMemory.get(46)).toBe(copy46);
      expect(c2.fingerprint).toBe(c1.fingerprint);
      expect(readFileSync(c2.promptFile, "utf8")).toBe(cPrompt1);
      expect(existsSync(join(copy46, "late.md"))).toBe(false);
    });
  });

  describe("runtime environment boundaries unified in launch.ts Section 3", () => {
    const stores: SideChatMemoryStore[] = [];
    afterEach(async () => {
      registerWin32MxcReadonlyProvider(null);
      for (const store of stores.splice(0)) {
        await store.sweepOrphans(new Set());
        store.cleanupEmptyRoot();
      }
    });

    it("models vendor_native vs outer_os_sandbox faithfully for all registered vendors across all three platforms (worker_readonly and side_chat)", async () => {
      const stateDir = join(dir, "state");
      const pmMemoryDir = join(stateDir, "pm-memory");
      const repo = join(dir, "repo");
      mkdirSync(join(pmMemoryDir, "1"), { recursive: true });
      mkdirSync(repo, { recursive: true });
      const sideChatMemory = createSideChatMemoryStore({ ledgerFile: join(stateDir, "side-chat-memory.json"), tmpRoot: `${dir}-session-tmp` });
      stores.push(sideChatMemory);
      registerWin32MxcReadonlyProvider({ available: () => true, wrapReadonly: (b) => b });

      let sid = 200;
      for (const platform of SANDBOX_PLATFORMS) {
        for (const vendor of AGENT_VENDORS) {
          for (const seatMode of ["worker_readonly", "side_chat"] as const) {
            sid++;
            const base = workerContext({ readonly: true, workspace: "main", branch: null, worktreePath: null });
            const ctx: LaunchContext = {
              ...base,
              vendor,
              worker: seatMode === "side_chat" ? { ...base.worker!, kind: "side_chat" } : base.worker!,
            };
            contexts.set(sid, ctx);
            const prepare = createLaunchPreparer({
              sessionTmp,
              sideChatMemory,
              launchDir,
              dataDir: dir,
              stateDir,
              pmMemoryDir,
              homeDir: "/Users/u",
              osSandboxed: true,
              workerPlatform: platform,
              worktreesDir,
              getLaunchContext: (id) => contexts.get(id)!,
              tokens,
              hubSock,
              hubBinDir: "/agent-hub/run/bin",
              basePath: "/usr/bin:/bin",
              prepareOsSandbox: async () => {},
            });
            const files = await prepare({ ...row(sid, repo, "worker"), vendor });
            const prompt = readFileSync(files.promptFile, "utf8");
            const tag = `${seatMode}/${vendor}/${platform}`;
            const needsOuter = vendorNeedsOuterReadonlySandbox(vendor, platform);

            expect(prompt, tag).toContain("全盘只读");
            expect(prompt, tag).not.toContain("关闭工具内置沙箱");
            expect(prompt, tag).not.toContain("附加文件夹（也能读写）");

            if (!needsOuter) {
              expect(prompt, tag).toContain("厂商内置只读沙箱");
              expect(prompt, tag).not.toContain("`sandbox-exec`");
              expect(prompt, tag).not.toContain("`bwrap`");
              expect(prompt, tag).not.toContain("Windows MXC ProcessContainer");
              expect(prompt, tag).not.toContain("OS 沙箱强制");
            } else if (platform === "darwin") {
              expect(prompt, tag).toContain("`sandbox-exec`");
              expect(prompt, tag).not.toContain("`bwrap`");
              expect(prompt, tag).not.toContain("Windows MXC ProcessContainer");
            } else if (platform === "linux") {
              expect(prompt, tag).toContain("`bwrap`");
              expect(prompt, tag).not.toContain("`sandbox-exec`");
              expect(prompt, tag).not.toContain("Windows MXC ProcessContainer");
            } else {
              expect(prompt, tag).toContain("Windows MXC ProcessContainer");
              expect(prompt, tag).not.toContain("Restricted Token");
              expect(prompt, tag).not.toContain("`sandbox-exec`");
              expect(prompt, tag).not.toContain("`bwrap`");
            }
          }
        }
      }
    });

    it("distinguishes host-without-OS-sandbox (including readonly+osSandboxed=false and win32 without MXC) from user-approved --no-outer-sandbox", async () => {
      const stateDir = join(dir, "state");
      const repo = join(dir, "repo");
      mkdirSync(repo, { recursive: true });

      const prepareWith = (opts: { osSandboxed: boolean; platform: NodeJS.Platform; ctx: LaunchContext }) => {
        contexts.set(301, opts.ctx);
        return createLaunchPreparer({
          sessionTmp,
          launchDir,
          dataDir: dir,
          stateDir,
          homeDir: "/Users/u",
          osSandboxed: opts.osSandboxed,
          workerPlatform: opts.platform,
          worktreesDir,
          getLaunchContext: (id) => contexts.get(id)!,
          tokens,
          hubSock,
          hubBinDir: "/agent-hub/run/bin",
          basePath: "/usr/bin:/bin",
          prepareOsSandbox: async () => {},
          capabilityInventory: { get: async () => COMPUTER_USE_INVENTORY },
          capabilityPolicies: {
            getPmCapabilityPolicy: () =>
              applyCapabilitiesPatch(defaultCapabilityPolicy("pm"), { set: { [COMPUTER_USE_PLUGIN_KEY]: true } }),
            getRouterCapabilityPolicy: () => defaultCapabilityPolicy("router"),
          },
        });
      };

      const roUnsandboxed = await prepareWith({
        osSandboxed: false,
        platform: "darwin",
        ctx: { ...workerContext({ readonly: true }), vendor: "agy" },
      })({ ...row(301, repo, "worker"), vendor: "agy" });
      const roUnsandboxedPrompt = readFileSync(roUnsandboxed.promptFile, "utf8");
      expect(roUnsandboxedPrompt).toContain("当前宿主机未启用");
      expect(roUnsandboxedPrompt).not.toContain("`sandbox-exec`");
      expect(roUnsandboxedPrompt).not.toContain("`bwrap`");
      expect(roUnsandboxedPrompt).not.toContain("Windows MXC ProcessContainer");
      expect(roUnsandboxedPrompt).not.toContain("OS 沙箱强制");

      registerWin32MxcReadonlyProvider({ available: () => false, wrapReadonly: (b) => b });
      const winNoMxc = await prepareWith({
        osSandboxed: true,
        platform: "win32",
        ctx: { ...workerContext({ readonly: true }), vendor: "claude" },
      })({ ...row(301, repo, "worker"), vendor: "claude" });
      const winNoMxcPrompt = readFileSync(winNoMxc.promptFile, "utf8");
      expect(winNoMxcPrompt).toContain("当前宿主机未启用");
      expect(winNoMxcPrompt).not.toContain("Windows MXC ProcessContainer");
      expect(winNoMxcPrompt).not.toContain("OS 沙箱强制");

      const normalUnsandboxed = await prepareWith({
        osSandboxed: false,
        platform: "darwin",
        ctx: { ...workerContext({ readonly: false }), vendor: "codex" },
      })({ ...row(301, repo, "worker"), vendor: "codex" });
      const normalUnsandboxedPrompt = readFileSync(normalUnsandboxed.promptFile, "utf8");
      expect(normalUnsandboxedPrompt).toContain("当前宿主机未启用");
      expect(normalUnsandboxedPrompt).not.toContain("已按用户批准关闭");
      expect(normalUnsandboxedPrompt).not.toContain("`sandbox-exec`");

      const approvedBypass = await prepareWith({
        osSandboxed: true,
        platform: "darwin",
        ctx: { ...workerContext({ readonly: false }), vendor: "codex", workerCapabilities: COMPUTER_USE_CAPS, outerSandboxApproval: SANDBOX_APPROVAL },
      })({ ...row(301, repo, "worker"), vendor: "codex" });
      const approvedBypassPrompt = readFileSync(approvedBypass.promptFile, "utf8");
      expect(approvedBypassPrompt).toContain("已按用户批准关闭");
      expect(approvedBypassPrompt).not.toContain("当前宿主机未启用");
      expect(approvedBypassPrompt).not.toContain("`sandbox-exec`");
    });

    it("aligns review worktree, Codex --no-outer-sandbox worktree, and main-folder Worker write scope with real ledger session.addDirs and buildSandboxPolicy", async () => {
      const db = openTestDb();
      const dataHome = join(dir, "data-home");
      const wtRoot = join(dataHome, "worktrees");
      const repoDir = join(dir, "real-repo");
      const extraDir = join(dir, "extra-docs");
      mkdirSync(dataHome, { recursive: true });
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(extraDir, { recursive: true });
      const ledger = createLedger(db, {
        pmHomeRoot: join(dataHome, "pm-home"),
        userHome: dir,
        worktreesDir: wtRoot,
        resolveFolder: createResolveFolder({ dataHome, userHome: dir }),
        osSandboxed: () => true,
        readonlyKernelSandboxed: () => true,
        workerPlatform: "darwin",
      });
      try {
        const pm = ledger.createPm({ name: "边界PM", vendor: "codex", persona: "", folder: repoDir });
        ledger.patchCapabilities({ kind: "pm", pmId: pm.pm.id }, { set: { [COMPUTER_USE_PLUGIN_KEY]: true } });
        ledger.hubCall(pm.sessionId, "project.attach", { folder: extraDir });
        const repoProbe = { kind: "ok" as const, isRepoWithCommit: true, hasUncommittedChanges: false };

        const graph = ledger.hubCall(
          pm.sessionId,
          "graph.create",
          {
            specJson: JSON.stringify({
              title: "审查写范围验证",
              goal: "核对审查目录不把附加文件夹当可写目录",
              steps: [{ key: "rev", title: "独立审查", brief: "审查改动", review: true, base: "feat/demo" }],
            }),
          },
          { workspace: repoProbe },
        ).data.graph;
        const reviewWorkerId = graph.nodes[0]!.activeWorkerId!;
        const reviewSession = getAgentSession(
          db,
          db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE worker_id = ?", reviewWorkerId)!.id,
        )!;

        const bypassWorker = ledger.hubCall(
          pm.sessionId,
          "worker.start",
          {
            title: "桌面操作工作树",
            task: "Inspect desktop window.",
            vendor: "codex",
            noOuterSandbox: true,
            caps: "custom",
            allow: [COMPUTER_USE],
          },
          { workspace: repoProbe, capabilityInventory: COMPUTER_USE_INVENTORY },
        ).data.worker;
        const bypassSession = getAgentSession(
          db,
          db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE worker_id = ?", bypassWorker.id)!.id,
        )!;
        const approval = ledger.getLaunchContext(bypassSession.id).outerSandboxApproval!;
        ledger.decideSandboxApproval!(approval.id, { decision: "approve", clientId: "approve-wt" });

        const mainWorker = ledger.hubCall(
          pm.sessionId,
          "worker.start",
          { title: "主目录可写", task: "Edit main repo.", vendor: "codex", noWorktree: true },
        ).data.worker;
        const mainSession = getAgentSession(
          db,
          db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE worker_id = ?", mainWorker.id)!.id,
        )!;

        const prepare = createLaunchPreparer({
          sessionTmp,
          launchDir: join(dataHome, "state", "launch"),
          dataDir: dataHome,
          stateDir: join(dataHome, "state"),
          homeDir: dir,
          osSandboxed: true,
          workerPlatform: "darwin",
          worktreesDir: wtRoot,
          getLaunchContext: (id) => ledger.getLaunchContext(id),
          tokens,
          hubSock,
          hubBinDir: "/agent-hub/run/bin",
          basePath: "/usr/bin:/bin",
          prepareOsSandbox: async () => {},
          capabilityInventory: { get: async () => COMPUTER_USE_INVENTORY },
          capabilityPolicies: ledger,
        });

        const reviewFiles = await prepare(reviewSession);
        const reviewPrompt = readFileSync(reviewFiles.promptFile, "utf8");
        expect(reviewSession.addDirs).toEqual([]);
        expect(buildSandboxPolicy(reviewSession, false, reviewFiles.writeScope ?? null, false)).toEqual({
          type: "workspaceWrite",
          networkAccess: true,
          writableRoots: [reviewSession.cwd],
        });
        expect(reviewPrompt).toContain("当前审查目录（路径见开工消息）");
        expect(reviewPrompt).not.toContain(reviewSession.cwd);
        expect(reviewPrompt).not.toContain("附加文件夹（也能读写）");
        expect(reviewPrompt).not.toContain("、附加文件夹");

        const bypassFiles = await prepare(bypassSession);
        const bypassPrompt = readFileSync(bypassFiles.promptFile, "utf8");
        expect(bypassSession.addDirs).toEqual([]);
        expect(bypassFiles.outerSandbox).toBe("vendor_only");
        expect(buildSandboxPolicy(bypassSession, false, bypassFiles.writeScope ?? null, false)).toEqual({
          type: "workspaceWrite",
          networkAccess: true,
          writableRoots: [bypassSession.cwd],
        });
        expect(bypassPrompt).toContain("已按用户批准关闭");
        expect(bypassPrompt).toContain(bypassSession.cwd);
        expect(bypassPrompt).not.toContain("附加文件夹（也能读写）");
        expect(bypassPrompt).not.toContain("、附加文件夹");

        const mainFiles = await prepare(mainSession);
        const mainPrompt = readFileSync(mainFiles.promptFile, "utf8");
        expect(mainSession.addDirs).toEqual([extraDir]);
        expect(buildSandboxPolicy(mainSession, false, mainFiles.writeScope ?? null, false)).toEqual({
          type: "workspaceWrite",
          networkAccess: true,
          writableRoots: [repoDir, extraDir],
        });
        expect(mainPrompt).toContain("附加文件夹（也能读写）");
        expect(mainPrompt).toContain(extraDir);
      } finally {
        ledger.close();
        db.close();
      }
    });

    it("omits MCP-specific read-only wording when readonly custom capabilities mount only skills", async () => {
      const repo = join(dir, "repo");
      mkdirSync(repo, { recursive: true });
      const prepareForCaps = (allow: string[]) => {
        contexts.set(310, { ...workerContext({ readonly: true }), vendor: "agy", workerCapabilities: { mode: "custom", allow } });
        return createLaunchPreparer({
          sessionTmp,
          launchDir,
          dataDir: dir,
          stateDir: join(dir, "state"),
          homeDir: "/Users/u",
          osSandboxed: true,
          workerPlatform: "darwin",
          worktreesDir,
          getLaunchContext: (id) => contexts.get(id)!,
          tokens,
          hubSock,
          hubBinDir: "/agent-hub/run/bin",
          basePath: "/usr/bin:/bin",
          prepareOsSandbox: async () => {},
        })({ ...row(310, repo, "worker"), vendor: "agy" });
      };

      const skillOnlyPrompt = readFileSync((await prepareForCaps(["skill:audit"])).promptFile, "utf8");
      expect(skillOnlyPrompt).toContain("仅挂载 skill:audit");
      expect(skillOnlyPrompt).not.toContain("只读模式下外部 MCP 仅放行只读工具");

      const mcpPrompt = readFileSync((await prepareForCaps(["mcp:docs"])).promptFile, "utf8");
      expect(mcpPrompt).toContain("仅挂载 mcp:docs（只读模式下外部 MCP 仅放行只读工具）");
    });

    it("filters protected/denied roots, symlinks resolving into them (including missing tails), cwd aliases, and review addDirs from writableAddDirs", async () => {
      const dataHome = join(dir, "data-home");
      const stateDir = join(dataHome, "state");
      const wtRoot = join(dataHome, "worktrees");
      const ownWt = join(wtRoot, "1", "5");
      const otherWt = join(wtRoot, "1", "99");
      const extraProtected = join(dir, "extra-protected");
      const outside = join(dir, "outside");
      const okDocs = join(outside, "ok-docs");
      const okDocs2 = join(outside, "ok-docs-2");
      for (const p of [stateDir, ownWt, otherWt, extraProtected, okDocs, okDocs2]) mkdirSync(p, { recursive: true });

      const sideChatMemory = createSideChatMemoryStore({
        ledgerFile: join(stateDir, "side-chat-memory.json"),
        tmpRoot: `${dir}-session-tmp`,
      });
      stores.push(sideChatMemory);
      sideChatMemory.ensureRoot();

      const linkType = process.platform === "win32" ? "junction" : "dir";
      const linkToState = join(outside, "link-to-state");
      const linkToOtherWt = join(outside, "link-to-other-wt");
      const linkToProtected = join(outside, "link-to-protected");
      const linkToSideChat = join(outside, "link-to-sidechat");
      const linkInsideDataToOutside = join(dataHome, "link-out-ok");
      const linkToOwnWt = join(outside, "link-to-own-wt");
      symlinkSync(stateDir, linkToState, linkType);
      symlinkSync(otherWt, linkToOtherWt, linkType);
      symlinkSync(extraProtected, linkToProtected, linkType);
      symlinkSync(sideChatMemory.root, linkToSideChat, linkType);
      symlinkSync(okDocs2, linkInsideDataToOutside, linkType);
      symlinkSync(ownWt, linkToOwnWt, linkType);
      const missingUnderLinkToState = join(linkToState, "nested-missing");

      const baseProject = { ...projectContext().project!, otherFolders: [okDocs] };
      contexts.set(320, { ...workerContext({ worktreePath: ownWt }), project: baseProject, vendor: "codex" });
      contexts.set(321, {
        ...workerContext({ worktreePath: ownWt, branch: null, review: { branch: "feat/demo", snapshot: null } }),
        project: baseProject,
        vendor: "codex",
      });

      const prepare = createLaunchPreparer({
        sessionTmp,
        sideChatMemory,
        launchDir: join(stateDir, "launch"),
        dataDir: dataHome,
        stateDir,
        protectedRoots: () => [extraProtected],
        homeDir: "/Users/u",
        osSandboxed: true,
        workerPlatform: "darwin",
        worktreesDir: wtRoot,
        getLaunchContext: (id) => contexts.get(id)!,
        tokens,
        hubSock,
        hubBinDir: "/agent-hub/run/bin",
        basePath: "/usr/bin:/bin",
        prepareOsSandbox: async () => {},
      });

      const blockedDirs = [
        stateDir,
        otherWt,
        extraProtected,
        sideChatMemory.root,
        linkToState,
        linkToOtherWt,
        linkToProtected,
        linkToSideChat,
        missingUnderLinkToState,
        linkInsideDataToOutside,
        linkToOwnWt,
      ];
      const normalFiles = await prepare({ ...row(320, ownWt, "worker"), vendor: "codex", addDirs: [...blockedDirs, okDocs] });
      const normalPrompt = readFileSync(normalFiles.promptFile, "utf8");
      expect(normalPrompt).toContain(`附加文件夹（也能读写）：\n  - ${okDocs}`);
      expect(normalPrompt).toContain(`、附加文件夹（${okDocs}）`);
      for (const blocked of blockedDirs) {
        expect(normalPrompt, `must not expose ${blocked} as writable`).not.toContain(blocked);
      }

      const reviewFiles = await prepare({ ...row(321, ownWt, "worker"), vendor: "codex", addDirs: [okDocs, linkToState] });
      const reviewPrompt = readFileSync(reviewFiles.promptFile, "utf8");
      expect(reviewPrompt).not.toContain("附加文件夹（也能读写）");
      expect(reviewPrompt).not.toContain(`、附加文件夹（${okDocs}）`);
      expect(reviewPrompt).toContain(`附加文件夹（未挂载为本次可写目录）：\n  - ${okDocs}`);
      expect(reviewPrompt).not.toContain(linkToState);
    });

    it("never leaks external addDirs (direct, symlink, missing-tail, or dangling) into readScope, or seatbelt/bwrap read rules", async () => {
      const dataHome = join(dir, "data-home");
      const stateDir = join(dataHome, "state");
      const wtRoot = join(dataHome, "worktrees");
      const ownWt = join(wtRoot, "1", "5");
      const backupsDir = join(dataHome, "backups");
      const pmHomeDir = join(dataHome, "pm-home");
      const otherLaunchDir = join(stateDir, "launch", "999");
      const pmMemoryDir = join(stateDir, "pm-memory");
      const outside = join(dir, "outside");
      const repo = join(outside, "repo");
      const okDocs = join(outside, "ok-docs");
      for (const p of [stateDir, ownWt, backupsDir, pmHomeDir, otherLaunchDir, join(pmMemoryDir, "1"), repo, okDocs]) {
        mkdirSync(p, { recursive: true });
      }
      writeFileSync(join(stateDir, "hub.sqlite"), "db");
      writeFileSync(join(stateDir, "ui-token"), "tok");
      writeFileSync(join(pmMemoryDir, "1", "MEMORY.md"), "- [rule] keep static\n");
      writeFileSync(join(otherLaunchDir, "prompt.md"), "secret");

      const sideChatMemory = createSideChatMemoryStore({
        ledgerFile: join(stateDir, "side-chat-memory.json"),
        tmpRoot: `${dir}-session-tmp`,
      });
      stores.push(sideChatMemory);
      sideChatMemory.ensureRoot();

      const linkType = process.platform === "win32" ? "junction" : "dir";
      const linkToState = join(outside, "link-to-state");
      const danglingToState = join(outside, "dangling-to-state");
      const linkToBackups = join(outside, "link-to-backups");
      const linkToPmHome = join(outside, "link-to-pm-home");
      const linkToOtherLaunch = join(outside, "link-to-other-launch");
      symlinkSync(stateDir, linkToState, linkType);
      symlinkSync(join(stateDir, "future-secret-dir"), danglingToState, linkType);
      symlinkSync(backupsDir, linkToBackups, linkType);
      symlinkSync(pmHomeDir, linkToPmHome, linkType);
      symlinkSync(otherLaunchDir, linkToOtherLaunch, linkType);

      const adversarialAddDirs = [
        stateDir,
        linkToState,
        join(linkToState, "nested-missing"),
        danglingToState,
        join(danglingToState, "sub"),
        linkToBackups,
        linkToPmHome,
        linkToOtherLaunch,
        okDocs,
      ];

      const prepare = createLaunchPreparer({
        sessionTmp,
        sideChatMemory,
        launchDir: join(stateDir, "launch"),
        dataDir: dataHome,
        stateDir,
        pmMemoryDir,
        homeDir: "/Users/u",
        osSandboxed: true,
        workerPlatform: "darwin",
        worktreesDir: wtRoot,
        getLaunchContext: (id) => contexts.get(id)!,
        tokens,
        hubSock,
        hubBinDir: "/agent-hub/run/bin",
        basePath: "/usr/bin:/bin",
        prepareOsSandbox: async () => {},
      });

      const assertNoStateLeak = (readable: readonly string[], ownLaunch: string, label: string) => {
        const underState = readable.filter((p) => isPathInsideOrEqual(stateDir, p));
        expect(underState, `${label}: only own launchDir may be readable under state/`).toEqual([ownLaunch]);
        expect(readable.some((p) => isPathInsideOrEqual(backupsDir, p)), `${label}: backups must not be readable`).toBe(false);
        expect(readable.some((p) => isPathInsideOrEqual(pmHomeDir, p)), `${label}: pm-home must not be readable`).toBe(false);
      };

      contexts.set(330, { ...workerContext({ worktreePath: ownWt }), vendor: "codex" });
      for (const [caseName, addDirs] of [
        ["all-adversarial", adversarialAddDirs],
        ["missing-tail-only", [join(linkToState, "nested-missing"), okDocs]],
        ["dangling-only", [danglingToState, join(danglingToState, "sub"), okDocs]],
      ] as const) {
        const normalFiles = await prepare({ ...row(330, ownWt, "worker"), vendor: "codex", addDirs: [...addDirs] });
        const normalOwnLaunch = join(stateDir, "launch", "330");
        const normalScope = normalFiles.writeScope!;
        assertNoStateLeak(normalScope.readScope.readable, normalOwnLaunch, `normal worker (${caseName})`);
        const sbpl = seatbeltProfile(normalScope);
        const allowReadStateLines = sbpl
          .split("\n")
          .filter((line) => line.startsWith("(allow file-read* ") && line.includes(stateDir));
        expect(allowReadStateLines, `normal worker (${caseName}) seatbelt`).toEqual([`(allow file-read* (subpath ${JSON.stringify(normalOwnLaunch)}))`]);
        const bwrap = bwrapArgs({ command: "codex", args: [] }, normalScope, { uid: 1000, exists: () => true });
        for (const forbidden of [stateDir, join(stateDir, "nested-missing"), join(stateDir, "future-secret-dir"), otherLaunchDir, backupsDir, pmHomeDir]) {
          expect(bwrap, `bwrap (${caseName}) must not bind ${forbidden}`).not.toContain(forbidden);
        }
      }

      for (const [sid, vendor] of [[331, "agy"], [332, "claude"]] as const) {
        contexts.set(sid, { ...workerContext({ readonly: true, worktreePath: ownWt }), vendor });
        for (const [caseName, addDirs] of [
          ["all-adversarial", adversarialAddDirs],
          ["missing-tail-only", [join(linkToState, "nested-missing"), okDocs]],
          ["dangling-only", [danglingToState, join(danglingToState, "sub"), okDocs]],
        ] as const) {
          const roFiles = await prepare({ ...row(sid, ownWt, "worker"), vendor, addDirs: [...addDirs] });
          const ownLaunch = join(stateDir, "launch", String(sid));
          if (roFiles.writeScope) assertNoStateLeak(roFiles.writeScope.readScope.readable, ownLaunch, `readonly ${vendor} (${caseName}) win32 ACL scope`);
          expect(Object.keys(roFiles.readonly!), `readonly ${vendor} (${caseName}): no read boundary`).not.toContain("dataDirScope");

          writeFileSync(join(stateDir, `hub.sqlite.bak-${sid}-${caseName}`), "later-backup");
          const roFilesAgain = await prepare({ ...row(sid, ownWt, "worker"), vendor, addDirs: [...addDirs] });
          expect(roFilesAgain.fingerprint, `readonly ${vendor} (${caseName}): fingerprint must stay stable across sibling edits`).toBe(roFiles.fingerprint);
        }
      }

      const baseSideChat = workerContext({ readonly: true, workspace: "main", branch: null, worktreePath: null });
      contexts.set(333, {
        ...baseSideChat,
        vendor: "claude",
        worker: { ...baseSideChat.worker!, kind: "side_chat" },
      });
      const sideChatFiles = await prepare({ ...row(333, repo, "worker"), vendor: "claude", addDirs: adversarialAddDirs });
      expect(sideChatFiles.writeScope, "side_chat").toBeUndefined();
      expect(sideChatFiles.readonly!.protectedRoots, "side_chat").toContain(dataHome);

      contexts.set(334, { ...workerContext({ readonly: true, workspace: "main", branch: null, worktreePath: null }), vendor: "agy" });
      const symlinkCwdFiles = await prepare({ ...row(334, linkToState, "worker"), vendor: "agy", addDirs: [] });
      assertNoStateLeak(symlinkCwdFiles.writeScope!.readScope.readable, join(stateDir, "launch", "334"), "readonly symlink cwd");
      expect(symlinkCwdFiles.writeScope!.writableDirs).toEqual([]);
    });

    it("resolves dangling symlinks, multi-hop chains, subpaths, loops, and dataDir aliases so protected targets stay out of writableAddDirs and readScope", async () => {
      const dataHome = join(dir, "data-home");
      const stateDir = join(dataHome, "state");
      const wtRoot = join(dataHome, "worktrees");
      const ownWt = join(wtRoot, "1", "5");
      const otherWt = join(wtRoot, "1", "99");
      const extraProtected = join(dir, "extra-protected");
      const outside = join(dir, "outside");
      const okDocs = join(outside, "ok-docs");
      for (const p of [stateDir, ownWt, otherWt, extraProtected, okDocs]) mkdirSync(p, { recursive: true });

      const sideChatMemory = createSideChatMemoryStore({
        ledgerFile: join(stateDir, "side-chat-memory.json"),
        tmpRoot: `${dir}-session-tmp`,
      });
      stores.push(sideChatMemory);
      sideChatMemory.ensureRoot();

      const linkType = process.platform === "win32" ? "junction" : "dir";
      const danglingToState = join(outside, "dangling-to-state");
      const danglingToOtherWt = join(outside, "dangling-to-other-wt");
      const danglingToProtected = join(outside, "dangling-to-protected");
      const danglingToSideChat = join(outside, "dangling-to-sidechat");
      const hop2ToState = join(outside, "hop2-to-state");
      const hop1ToHop2 = join(outside, "hop1-to-hop2");
      const loopA = join(outside, "loop-a");
      const loopB = join(outside, "loop-b");
      const aliasOutside = join(dir, "alias-outside");
      const aliasDataHome = join(dir, "alias-data-home");
      symlinkSync(join(stateDir, "future-secret-dir"), danglingToState, linkType);
      symlinkSync(join(otherWt, "future-other-wt"), danglingToOtherWt, linkType);
      symlinkSync(join(extraProtected, "future-protected"), danglingToProtected, linkType);
      symlinkSync(join(sideChatMemory.root, "future-sidechat"), danglingToSideChat, linkType);
      symlinkSync(join(stateDir, "multi-hop-future"), hop2ToState, linkType);
      symlinkSync(hop2ToState, hop1ToHop2, linkType);
      symlinkSync(loopB, loopA, linkType);
      symlinkSync(loopA, loopB, linkType);
      symlinkSync(outside, aliasOutside, linkType);
      symlinkSync(dataHome, aliasDataHome, linkType);

      const blockedAddDirs = [
        danglingToState,
        join(danglingToState, "sub"),
        danglingToOtherWt,
        join(danglingToOtherWt, "sub"),
        danglingToProtected,
        join(danglingToProtected, "sub"),
        danglingToSideChat,
        join(danglingToSideChat, "sub"),
        hop1ToHop2,
        join(hop1ToHop2, "sub"),
        loopA,
        join(loopA, "sub"),
      ];
      const okViaAlias = join(aliasOutside, "ok-docs");
      const okFutureViaAlias = join(aliasOutside, "ok-future");

      contexts.set(340, { ...workerContext({ worktreePath: ownWt }), vendor: "codex" });
      const prepare = createLaunchPreparer({
        sessionTmp,
        sideChatMemory,
        launchDir: join(stateDir, "launch"),
        dataDir: dataHome,
        stateDir,
        protectedRoots: () => [extraProtected],
        homeDir: "/Users/u",
        osSandboxed: true,
        workerPlatform: "darwin",
        worktreesDir: wtRoot,
        getLaunchContext: (id) => contexts.get(id)!,
        tokens,
        hubSock,
        hubBinDir: "/agent-hub/run/bin",
        basePath: "/usr/bin:/bin",
        prepareOsSandbox: async () => {},
      });

      const files = await prepare({
        ...row(340, ownWt, "worker"),
        vendor: "codex",
        addDirs: [...blockedAddDirs, okViaAlias, okFutureViaAlias],
      });
      const prompt = readFileSync(files.promptFile, "utf8");
      for (const blocked of blockedAddDirs) {
        expect(prompt, `must reject ${blocked} from writableAddDirs`).not.toContain(blocked);
      }
      expect(prompt).toContain(`- ${okViaAlias}`);
      expect(prompt).toContain(`- ${okFutureViaAlias}`);
      expect(
        files.writeScope!.readScope.readable.filter((p) => isPathInsideOrEqual(stateDir, p)),
      ).toEqual([join(stateDir, "launch", "340")]);

      contexts.set(341, { ...workerContext({ worktreePath: ownWt }), vendor: "codex" });
      const prepareAliasedData = createLaunchPreparer({
        sessionTmp,
        sideChatMemory,
        launchDir: join(aliasDataHome, "state", "launch"),
        dataDir: aliasDataHome,
        stateDir: join(aliasDataHome, "state"),
        protectedRoots: () => [extraProtected],
        homeDir: "/Users/u",
        osSandboxed: true,
        workerPlatform: "darwin",
        worktreesDir: join(aliasDataHome, "worktrees"),
        getLaunchContext: (id) => contexts.get(id)!,
        tokens,
        hubSock,
        hubBinDir: "/agent-hub/run/bin",
        basePath: "/usr/bin:/bin",
        prepareOsSandbox: async () => {},
      });
      const aliasedFiles = await prepareAliasedData({
        ...row(341, ownWt, "worker"),
        vendor: "codex",
        addDirs: [danglingToState, join(danglingToState, "sub"), okViaAlias],
      });
      const aliasedPrompt = readFileSync(aliasedFiles.promptFile, "utf8");
      expect(aliasedPrompt).not.toContain(danglingToState);
      expect(aliasedPrompt).toContain(`- ${okViaAlias}`);
      const aliasedOwnLaunch = join(stateDir, "launch", "341");
      expect(
        aliasedFiles.writeScope!.readScope.readable.filter(
          (p) => p !== aliasedOwnLaunch && (isPathInsideOrEqual(stateDir, p) || isPathInsideOrEqual(join(aliasDataHome, "state"), p)),
        ),
      ).toEqual([]);
    });

    it.skipIf(process.platform === "win32")("resolves relative dangling and relative multi-hop symlinks on POSIX", async () => {
      const dataHome = join(dir, "data-home");
      const stateDir = join(dataHome, "state");
      const wtRoot = join(dataHome, "worktrees");
      const ownWt = join(wtRoot, "1", "5");
      const otherWt = join(wtRoot, "1", "99");
      const extraProtected = join(dir, "extra-protected");
      const outside = join(dir, "outside");
      const okDocs = join(outside, "ok-docs");
      for (const p of [stateDir, ownWt, otherWt, extraProtected, okDocs]) mkdirSync(p, { recursive: true });

      const sideChatMemory = createSideChatMemoryStore({
        ledgerFile: join(stateDir, "side-chat-memory.json"),
        tmpRoot: `${dir}-session-tmp`,
      });
      stores.push(sideChatMemory);
      sideChatMemory.ensureRoot();

      const relToState = join(outside, "rel-dangling-state");
      const relHop2 = join(outside, "rel-hop2");
      const relHop1 = join(outside, "rel-hop1");
      const relToOtherWt = join(outside, "rel-dangling-other-wt");
      const relToProtected = join(outside, "rel-dangling-protected");
      const relToSideChat = join(outside, "rel-dangling-sidechat");
      symlinkSync(relative(outside, join(stateDir, "rel-future")), relToState);
      symlinkSync(relative(outside, join(stateDir, "rel-hop-future")), relHop2);
      symlinkSync("rel-hop2", relHop1);
      symlinkSync(relative(outside, join(otherWt, "rel-other-future")), relToOtherWt);
      symlinkSync(relative(outside, join(extraProtected, "rel-prot-future")), relToProtected);
      symlinkSync(relative(outside, join(sideChatMemory.root, "rel-sc-future")), relToSideChat);

      const blocked = [
        relToState,
        join(relToState, "sub"),
        relHop1,
        join(relHop1, "sub"),
        relToOtherWt,
        join(relToOtherWt, "sub"),
        relToProtected,
        join(relToProtected, "sub"),
        relToSideChat,
        join(relToSideChat, "sub"),
      ];

      contexts.set(342, { ...workerContext({ worktreePath: ownWt }), vendor: "codex" });
      const prepare = createLaunchPreparer({
        sessionTmp,
        sideChatMemory,
        launchDir: join(stateDir, "launch"),
        dataDir: dataHome,
        stateDir,
        protectedRoots: () => [extraProtected],
        homeDir: "/Users/u",
        osSandboxed: true,
        workerPlatform: "darwin",
        worktreesDir: wtRoot,
        getLaunchContext: (id) => contexts.get(id)!,
        tokens,
        hubSock,
        hubBinDir: "/agent-hub/run/bin",
        basePath: "/usr/bin:/bin",
        prepareOsSandbox: async () => {},
      });

      const files = await prepare({ ...row(342, ownWt, "worker"), vendor: "codex", addDirs: [...blocked, okDocs] });
      const prompt = readFileSync(files.promptFile, "utf8");
      for (const b of blocked) {
        expect(prompt, `must reject relative dangling ${b}`).not.toContain(b);
      }
      expect(prompt).toContain(`- ${okDocs}`);
      expect(files.writeScope!.readScope.readable.filter((p) => isPathInsideOrEqual(stateDir, p))).toEqual([join(stateDir, "launch", "342")]);
    });
  });
});
