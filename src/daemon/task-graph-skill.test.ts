import { linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HUB_COMMAND_SPECS, runHub } from "../hub/cli.ts";
import {
  AGENT_VENDORS,
  HUB_COMMANDS,
  isBuiltinProductSkill,
  isInternalSkillCommand,
  ORCHESTRATION_SECTIONS,
  ORCHESTRATION_SKILL_DESCRIPTION,
  ORCHESTRATION_SKILL_DESCRIPTION_MAX_CHARS,
  ORCHESTRATION_SKILL_MAX_BYTES,
  ORCHESTRATION_SKILL_NAME,
  orchestrationSkillBody,
  orchestrationSkillMarkdown,
  productSkillsCatalogEntry,
  TASK_GRAPH_CREATE_JSON_HINT,
  TASK_GRAPH_PATCH_JSON_HINT,
  TASK_GRAPH_SKILL_DESCRIPTION,
  TASK_GRAPH_SKILL_DESCRIPTION_MAX_CHARS,
  TASK_GRAPH_SKILL_MAX_BYTES,
  STEP_SLOT_NAME_MAX_CHARS,
  TAKEOVER_PREDECESSORS_MAX,
  TASK_GRAPH_MANUAL_SUMMARY,
  TASK_GRAPH_SKILL_NAME,
  taskGraphSkillBody,
  taskGraphSkillMarkdown,
  vendorSpec,
  type AgentSessionRow,
  type LaunchFiles,
} from "../shared/index.ts";
import { HUB_COMMAND } from "../shared/names.ts";
import { sessionLaunchDir } from "../shared/paths.ts";
import { buildAgyAcpAdditionalDirs } from "../vendors/agy/acp-config.ts";
import { writeAgyPromptRules } from "../vendors/agy/rules.ts";
import { buildClaudeArgs } from "../vendors/claude/protocol.ts";
import { claudePluginDirOf, ensureClaudeSkillPlugin } from "../vendors/claude/skills.ts";
import { buildSkillsExtraRootsRequest, readCodexLaunchConfig } from "../vendors/codex/protocol.ts";
import { buildDeepSeekSkillsPatch } from "../vendors/deepseek/driver.ts";
import { buildOpenCodeConfigOverride } from "../vendors/opencode/driver.ts";
import { buildPiArgs } from "../vendors/pi/protocol.ts";
import { orchestrationSkillFile, removeProductSkills, taskGraphManualNote, taskGraphSkillFile, writeProductSkills } from "./task-graph-skill.ts";

const hub = HUB_COMMAND;

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-hub-skill-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const row = (cwd: string): AgentSessionRow => ({
  id: 7,
  role: "pm",
  conversationId: 7,
  pmId: 1,
  workerId: null,
  vendor: "claude",
  vendorSessionId: "v-7",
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

describe("任务图技能正文", () => {
  it("建图规矩：goal + steps、一图一事、按会话边界拆步骤、默认一条线共用 worktree、多路合流落盘 upstream/、项目经理检查点、审查步骤", () => {
    const body = taskGraphSkillBody();
    // 编排简化第 4 步：节点类型只剩一种、状态只剩四个，手册里不再出现 gate 节点、kind 和旧状态
    expect(taskGraphSkillMarkdown()).not.toMatch(/\bgate\b|\bkind\b|\bready\b|attention|waiting_user|门禁/u);
    for (const word of [
      "活分前后几段接力、要中途确认或要审查时，鼓励建图：就绪步骤自动开工，顺利做完自动收工并带着交棒拉起下一步、不叫醒你，工作台看得到每步进度；审查步骤自带隔离检出和防篡改核对。只要一个会话的活，单独派 Worker 也行。",
      `用 \`${hub} graph create\` 一次写下整张图的 \`goal\`（总目标）和 \`steps\`（步骤数组），带 \`brief\` 的就绪步骤建好即自动开工。`,
      "**总目标（`goal`）要写全**",
      "**一张图只装一件事**：互不相干的几件事各建一张图。",
      "**按会话边界拆步骤**：同一个上下文能一口气做完的活留在同一步里，不要为了拆而拆",
      "**默认一条线，同线共用工作目录和分支**：`steps` 里不写 `deps` 默认按书写顺序串成一条线",
      "同一个 git worktree 和同一条分支",
      "`upstream/<stepKey>.md`",
      "`vendor`、`model`、`effort`、`readonly`、`caps`",
      "`caps: null` 恢复默认",
      "`confirm: true`、`review: true`、`base`（普通步骤只能写 `\"main\"`，从主干重开；审查步骤写被审分支）",
      `\`"slot": "<名额>"\`（小写字母、数字、-，最多 ${STEP_SLOT_NAME_MAX_CHARS} 字）`,
      "给审查步骤写 `\"base\": \"<被审分支>\"`",
      "**下一步开始前要审的结果**",
      `确实需要用户决定时，再用 \`${hub} ask --node <步骤>\`，卡片默认提供「通过 / 打回」`,
      "步骤只有四个状态：没轮到（`pending`）、在干（`running`）、等人（`waiting`，等你处理或等用户拍板）、完了（`done`，跳过也算完了）。",
      "**审查步骤**：需要审查时加审查步骤（设 `\"review\": true`",
      "项目不是 git 仓库的，改加一个只读（`\"readonly\": true`）的普通步骤",
      "结论只有 PASS 和 FAIL，并写明验证提交号。",
      "什么时候需要审查、怎么判定严重程度，按项目自身的规矩或用户要求来。",
    ]) {
      expect(body, word).toContain(word);
    }
  });

  it("图里怎么跟进：顺利完成自动收工交棒不叫醒 PM、报偏离或异常停在 waiting、换人一条 --node 命令、计划变了 patch（addSteps/updateSteps/removeSteps/skipSteps/doneSteps）、待交付发交付单并用 finish 结束", () => {
    const body = taskGraphSkillBody();
    for (const word of [
      `进度以 \`${hub} graph show\` 为准。`,
      "**顺利完成自动收工交棒，不叫醒你**",
      "**报“偏离”或异常停在 `waiting` 等你处理**",
      `${hub} worker send <编号> --stdin`,
      `${hub} graph done <步骤> [--stdin]`,
      `**换人接手**（出错、额度用完、对话太长、厂商不可用或该换一家）：直接 \`${hub} worker start --node <步骤> [--role …] [--vendor …] [--model …] [--effort …] [--stdin]\``,
      "还挂着的旧 Worker 自动收工且步骤不标完成",
      "前任的工作目录与分支",
      `最近 ${TAKEOVER_PREDECESSORS_MAX} 个前任的汇报、最后的文字、最后几步操作和原始记录路径`,
      "**计划变了**：随时 `" + `${hub} graph patch` + "`（用 `addSteps`、`updateSteps`、`removeSteps`、`skipSteps`、`doneSteps` 或更新 `goal`",
      "原本没建图、做着发现需要分段推进的，随时补建一张图。",
      "**交付在图的最后一行**：图里画的步骤都做完时，你会收到交付单",
      `用 \`${hub} graph finish\` 收尾（交付摘要自动同步给总助）。`,
      `顺利交棒后的进展在 \`${hub} status\` 看。`,
    ]) {
      expect(body, word).toContain(word);
    }
    expect(body).not.toContain("所有节点都完成后整张图自动结束，不能再改");
    expect(body).not.toContain("--incomplete");
    expect(body).toContain(`\`${hub} ask --node <步骤> [--option <选项>...] [--recommended <选项>] [--file [标签=]路径...] --stdin\``);
    expect(body).not.toContain(`${hub} graph ask`);
    // 规矩在命令前面（claude 压缩后只重新挂每个技能的前 5,000 个 token）
    expect(body.indexOf("## 建图")).toBeLessThan(body.indexOf("## 跟进"));
    expect(body.indexOf("## 跟进")).toBeLessThan(body.indexOf("## 命令"));
  });

  it("命令：每个 hub graph 子命令都有（按 HUB_COMMANDS 查，加命令漏写会红），JSON 契约同 hub help，--node、--graph 与 worker end 无 --incomplete 写清", () => {
    const body = taskGraphSkillBody();
    const commands = body.slice(body.indexOf("## 命令"));
    for (const command of HUB_COMMANDS.filter((c) => c.startsWith("graph."))) {
      expect(commands, command).toContain(`\`${hub} ${command.replace(".", " ")}`);
    }
    for (const spec of HUB_COMMAND_SPECS.filter((s) => s.group === "graph")) expect(commands, spec.cli).toContain(`${hub} ${spec.cli}`);
    expect(commands).toContain(TASK_GRAPH_CREATE_JSON_HINT);
    expect(commands).toContain(TASK_GRAPH_PATCH_JSON_HINT);
    expect(commands).toContain("`<步骤>` 是步骤的 key，它在几张活跃的图里重名时加 `--graph <图编号>`。");
    expect(commands).toContain(`\`${hub} worker start --node <步骤> …\`：给等你处理的步骤换人或手动派人`);
    expect(commands).toContain(`\`${hub} worker end <编号>\`：只停掉这个 Worker，不会把步骤标完成；未完成的步骤会停在 \`waiting\` 等你处理`);
    expect(commands).toContain("自动停掉图里所有在跑的 Worker");
    expect(commands).not.toContain("--incomplete");
  });

  it("SKILL.md：Agent Skills 的 frontmatter（name 和目录名一致、description 先说什么时候加载再说什么时候不用）；全文、说明都在上限内", () => {
    const md = taskGraphSkillMarkdown();
    const frontmatter = /^---\nname: (.+)\ndescription: (.+)\n---\n\n/.exec(md);
    expect(frontmatter).not.toBeNull();
    expect(frontmatter![1]).toBe(TASK_GRAPH_SKILL_NAME);
    expect(frontmatter![2]).toBe(TASK_GRAPH_SKILL_DESCRIPTION);
    expect(md.slice(frontmatter![0].length)).toBe(taskGraphSkillBody());
    // 名字不叫 orchestration：本机已有别家的同名技能
    expect(TASK_GRAPH_SKILL_NAME).toBe("fusa-task-graph");
    expect(TASK_GRAPH_SKILL_NAME).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(TASK_GRAPH_SKILL_DESCRIPTION.indexOf("先加载")).toBeLessThan(TASK_GRAPH_SKILL_DESCRIPTION.indexOf("不用加载"));
    expect(TASK_GRAPH_SKILL_DESCRIPTION).not.toContain("\n");
    expect([...TASK_GRAPH_SKILL_DESCRIPTION].length).toBeLessThanOrEqual(TASK_GRAPH_SKILL_DESCRIPTION_MAX_CHARS);
    expect(Buffer.byteLength(md, "utf8")).toBeLessThanOrEqual(TASK_GRAPH_SKILL_MAX_BYTES);
    // 内容只随版本变：不带时间、会话号、路径（各会话、各次启动逐字节一样，缓存稳定）
    expect(taskGraphSkillMarkdown()).toBe(md);
    expect(md).not.toMatch(/\/Users\/|\/launch\/|\d{4}-\d{2}-\d{2}/);
    // 网页 `/` 菜单隐藏三种命令名形式，不误伤普通技能
    expect(isInternalSkillCommand("fusa-task-graph")).toBe(true);
    expect(isInternalSkillCommand("fusa:fusa-task-graph")).toBe(true);
    expect(isInternalSkillCommand("skill:fusa-task-graph")).toBe(true);
    expect(isInternalSkillCommand("/fusa:fusa-task-graph")).toBe(true);
    expect(isInternalSkillCommand("bellwood-orchestration")).toBe(true);
    expect(isInternalSkillCommand("fusa:bellwood-orchestration")).toBe(true);
    expect(isInternalSkillCommand("skill:bellwood-orchestration")).toBe(true);
    expect(isInternalSkillCommand("/fusa:bellwood-orchestration")).toBe(true);
    expect(isBuiltinProductSkill("fusa-task-graph")).toBe(true);
    expect(isBuiltinProductSkill("bellwood-orchestration")).toBe(true);
    expect(isBuiltinProductSkill("other-skill")).toBe(false);
    expect(isInternalSkillCommand("fusa-other")).toBe(false);
    expect(isInternalSkillCommand("skill:review")).toBe(false);
  });

  it("bellwood-orchestration SKILL.md：frontmatter、描述与正文预算、无路径/日期且纳入 productSkillsCatalogEntry", () => {
    const md = orchestrationSkillMarkdown();
    const frontmatter = /^---\nname: (.+)\ndescription: (.+)\n---\n\n/.exec(md);
    expect(frontmatter).not.toBeNull();
    expect(frontmatter![1]).toBe(ORCHESTRATION_SKILL_NAME);
    expect(frontmatter![2]).toBe(ORCHESTRATION_SKILL_DESCRIPTION);
    expect(md.slice(frontmatter![0].length)).toBe(orchestrationSkillBody());
    expect(ORCHESTRATION_SKILL_NAME).toBe("bellwood-orchestration");
    expect(ORCHESTRATION_SKILL_NAME).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(ORCHESTRATION_SKILL_DESCRIPTION).not.toContain("\n");
    expect([...ORCHESTRATION_SKILL_DESCRIPTION].length).toBeLessThanOrEqual(ORCHESTRATION_SKILL_DESCRIPTION_MAX_CHARS);
    expect(Buffer.byteLength(md, "utf8")).toBeLessThanOrEqual(ORCHESTRATION_SKILL_MAX_BYTES);
    expect(orchestrationSkillMarkdown()).toBe(md);
    expect(Object.keys(ORCHESTRATION_SECTIONS).sort()).toEqual(["memory.md", "parallel.md", "roles.md", "waiting.md"]);
    for (const [name, section] of Object.entries(ORCHESTRATION_SECTIONS)) {
      expect(md).toContain(`\`${name}\``);
      expect(md).not.toContain(section);
      expect(section).not.toMatch(/直接派裸 Worker|\/Users\/|\/launch\/|\d{4}-\d{2}-\d{2}/);
      expect(Buffer.byteLength(section)).toBeLessThanOrEqual(ORCHESTRATION_SKILL_MAX_BYTES);
      expect(productSkillsCatalogEntry()).not.toContain(section);
    }
    expect(ORCHESTRATION_SECTIONS["parallel.md"]).toContain("--review-branch <分支> --expect-commit <完整提交号>");
    expect(md).not.toContain("直接派裸 Worker");
    expect(md).not.toMatch(/\/Users\/|\/launch\/|\d{4}-\d{2}-\d{2}/);
    expect(productSkillsCatalogEntry()).toContain(TASK_GRAPH_SKILL_NAME);
    expect(productSkillsCatalogEntry()).toContain(ORCHESTRATION_SKILL_NAME);
    expect(productSkillsCatalogEntry()).not.toContain("## 建图");
    expect(productSkillsCatalogEntry()).not.toContain("## 1.");
  });

  it("hub help graph 打印同一份正文（读不到文件时的入口）；hub help 里列了这一条", async () => {
    let out = "";
    const io = { argv: ["help", "graph"], env: {}, cwd: "/", stdout: { write: (s: string) => ((out += s), true) }, stderr: { write: () => true }, stdin: process.stdin };
    expect(await runHub(io as never)).toBe(0);
    expect(out).toBe(taskGraphSkillBody());
  });
});

describe("技能文件：只在项目经理的启动目录里写一份", () => {
  it("writeProductSkills 写 <启动目录>/skills/{fusa-task-graph,bellwood-orchestration}/SKILL.md，返回 skills/；只动启动目录", () => {
    const sessionDir = sessionLaunchDir(join(dir, "launch"), 7);
    const skillsDir = writeProductSkills(sessionDir);
    expect(skillsDir).toBe(join(sessionDir, "skills"));
    expect(readFileSync(taskGraphSkillFile(sessionDir), "utf8")).toBe(taskGraphSkillMarkdown());
    expect(readFileSync(orchestrationSkillFile(sessionDir), "utf8")).toBe(orchestrationSkillMarkdown());
    for (const [name, section] of Object.entries(ORCHESTRATION_SECTIONS)) {
      const file = join(dirname(orchestrationSkillFile(sessionDir)), name);
      expect(readFileSync(file, "utf8")).toBe(section);
      if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    if (process.platform !== "win32") {
      expect(statSync(taskGraphSkillFile(sessionDir)).mode & 0o777).toBe(0o600);
      expect(statSync(orchestrationSkillFile(sessionDir)).mode & 0o777).toBe(0o600);
    }
    removeProductSkills(sessionDir);
    expect(() => statSync(skillsDir)).toThrow();
  });

  it("手册那一行（graph create/patch 回执、hub status）：有启动目录写这个会话的绝对路径，没有只指 hub help graph", () => {
    const launchDir = join(dir, "launch");
    expect(taskGraphManualNote(launchDir, 12)).toBe(
      `任务图手册（${TASK_GRAPH_MANUAL_SUMMARY}）：\`${taskGraphSkillFile(sessionLaunchDir(launchDir, 12))}\`（也可以 \`${hub} help graph\`）`,
    );
    expect(taskGraphManualNote(undefined, 12)).toBe(`任务图手册（${TASK_GRAPH_MANUAL_SUMMARY}）：运行 \`${hub} help graph\``);
  });
});

describe("Built-in PM skill delivery across vendors", () => {
  const prepare = () => {
    const sessionDir = sessionLaunchDir(join(dir, "launch"), 7);
    const skillsDir = writeProductSkills(sessionDir);
    const promptFile = join(sessionDir, "prompt.md");
    writeFileSync(promptFile, "你是项目经理。");
    const files: LaunchFiles = { promptFile, skillsDir, env: {}, fingerprint: "fp" };
    return {
      sessionDir,
      skillsDir,
      promptFile,
      files,
      real: taskGraphSkillFile(sessionDir),
      realOrchestration: orchestrationSkillFile(sessionDir),
    };
  };

  it("uses six native integrations and two file-only fallbacks", () => {
    expect(Object.fromEntries(AGENT_VENDORS.map((v) => [v, vendorSpec(v).capabilities.skills]))).toEqual({
      claude: "native",
      agy: "native",
      codex: "native",
      pi: "native",
      deepseek: "native",
      cursor: "read_file",
      opencode: "native",
      kimi: "read_file",
    });
    expect(vendorSpec("claude").prompt.skillNamePrefix).toBe("fusa:");
  });

  it("claude：--plugin-dir <启动目录>/claude-plugin，插件里的 skills 是指向 ../skills 的软链；没有 skillsDir（Worker）不带", () => {
    const { skillsDir, files, real, realOrchestration } = prepare();
    const pluginDir = ensureClaudeSkillPlugin(skillsDir);
    expect(pluginDir).toBe(claudePluginDirOf(skillsDir));
    expect(JSON.parse(readFileSync(join(pluginDir, ".claude-plugin", "plugin.json"), "utf8"))).toMatchObject({ name: "fusa" });
    expect(lstatSync(join(pluginDir, "skills")).isSymbolicLink()).toBe(true);
    expect(realpathSync(join(pluginDir, "skills", TASK_GRAPH_SKILL_NAME, "SKILL.md"))).toBe(realpathSync(real));
    expect(realpathSync(join(pluginDir, "skills", ORCHESTRATION_SKILL_NAME, "SKILL.md"))).toBe(realpathSync(realOrchestration));
    for (const [name, section] of Object.entries(ORCHESTRATION_SECTIONS)) {
      expect(readFileSync(join(pluginDir, "skills", ORCHESTRATION_SKILL_NAME, name), "utf8")).toBe(section);
    }
    // 再调一次不出错、不变
    expect(ensureClaudeSkillPlugin(skillsDir)).toBe(pluginDir);
    const args = buildClaudeArgs(row(dir), files, false);
    expect(args[args.indexOf("--plugin-dir") + 1]).toBe(pluginDir);
    const { skillsDir: _omit, ...workerFiles } = files;
    expect(buildClaudeArgs(row(dir), workerFiles, false)).not.toContain("--plugin-dir");
  });

  it("codex：握手后 skills/extraRoots/set 这一个目录（驱动层握手顺序见 codex/driver.test.ts）", () => {
    const { skillsDir, files } = prepare();
    expect(readCodexLaunchConfig(files).skillRoots).toEqual([skillsDir]);
    expect(JSON.parse(buildSkillsExtraRootsRequest(3, [skillsDir]))).toEqual({ jsonrpc: "2.0", id: 3, method: "skills/extraRoots/set", params: { extraRoots: [skillsDir] } });
    const { skillsDir: _omit, ...workerFiles } = files;
    expect(readCodexLaunchConfig(workerFiles).skillRoots).toEqual([]);
  });

  it("agy：放进已经 --add-dir 的规则目录 agy-rules/.agents/skills/（硬链接，同一个 inode；agy 不跟软链），不多加参数", () => {
    const { skillsDir, promptFile, files, real, realOrchestration } = prepare();
    const workspace = writeAgyPromptRules(promptFile, skillsDir)!;
    const linked = join(workspace, ".agents", "skills", TASK_GRAPH_SKILL_NAME, "SKILL.md");
    const linkedOrchestration = join(workspace, ".agents", "skills", ORCHESTRATION_SKILL_NAME, "SKILL.md");
    expect(lstatSync(linked).isSymbolicLink()).toBe(false);
    expect(statSync(linked).ino).toBe(statSync(real).ino);
    expect(lstatSync(linkedOrchestration).isSymbolicLink()).toBe(false);
    expect(statSync(linkedOrchestration).ino).toBe(statSync(realOrchestration).ino);
    const extraDirs = buildAgyAcpAdditionalDirs(
      { row: row(dir), files, resume: false, executablePath: "agy" },
      workspace,
    );
    expect(extraDirs).toEqual([workspace]);
    // 守护进程升级换了正文（原子替换成新 inode）：下次起进程重新链上
    rmSync(real);
    writeFileSync(real, "新正文");
    writeAgyPromptRules(promptFile, skillsDir);
    expect(readFileSync(linked, "utf8")).toBe("新正文");
    expect(statSync(linked).ino).toBe(statSync(real).ino);
    // 没有 skillsDir（Worker）：规则目录里不留技能
    writeAgyPromptRules(promptFile);
    expect(() => statSync(join(workspace, ".agents", "skills", TASK_GRAPH_SKILL_NAME))).toThrow();
    expect(() => statSync(join(workspace, ".agents", "skills", ORCHESTRATION_SKILL_NAME))).toThrow();
  });

  it("agy links only built-in sections, drops stale links and picks up repaired sections on retry", () => {
    const { sessionDir, skillsDir, promptFile, realOrchestration } = prepare();
    const source = dirname(realOrchestration);
    writeFileSync(join(source, "private.md"), "unrelated");
    mkdirSync(join(skillsDir, "other"));
    writeFileSync(join(skillsDir, "other", "SKILL.md"), "unrelated");
    const root = join(writeAgyPromptRules(promptFile, skillsDir)!, ".agents", "skills");
    const target = join(root, ORCHESTRATION_SKILL_NAME);
    expect(readdirSync(root).sort()).toEqual([ORCHESTRATION_SKILL_NAME, TASK_GRAPH_SKILL_NAME]);
    expect(readdirSync(target).sort()).toEqual(["SKILL.md", ...Object.keys(ORCHESTRATION_SECTIONS)].sort());
    for (const [name, text] of Object.entries(ORCHESTRATION_SECTIONS)) {
      expect(readFileSync(join(target, name), "utf8")).toBe(text);
      expect(lstatSync(join(target, name)).ino).toBe(statSync(join(source, name)).ino);
    }
    const file = join(source, "memory.md");
    writeFileSync(join(target, "obsolete.md"), "obsolete");
    rmSync(file);
    mkdirSync(file);
    expect(() => writeProductSkills(sessionDir)).toThrow();
    writeAgyPromptRules(promptFile, skillsDir);
    expect(readdirSync(target).sort()).toEqual(["SKILL.md", "parallel.md", "roles.md", "waiting.md"]);
    rmSync(file, { recursive: true });
    writeProductSkills(sessionDir);
    writeAgyPromptRules(promptFile, skillsDir);
    expect(readFileSync(join(target, "memory.md"), "utf8")).toBe(ORCHESTRATION_SECTIONS["memory.md"]);
  });

  it("agy：规则目录里同名位置被别的文件占着（不同 inode）：换成链到守护进程写的那份", () => {
    const { skillsDir, promptFile } = prepare();
    const workspace = writeAgyPromptRules(promptFile, skillsDir)!;
    const linked = join(workspace, ".agents", "skills", TASK_GRAPH_SKILL_NAME, "SKILL.md");
    rmSync(linked);
    mkdirSync(join(dir, "other"), { recursive: true });
    writeFileSync(join(dir, "other", "x"), "x");
    linkSync(join(dir, "other", "x"), linked);
    writeAgyPromptRules(promptFile, skillsDir);
    expect(readFileSync(linked, "utf8")).toBe(taskGraphSkillMarkdown());
  });

  it("passes the same PM skill directory to pi, deepseek and opencode", () => {
    const { skillsDir, files } = prepare();
    const piArgs = buildPiArgs({ row: { cwd: dir, addDirs: [], model: null, effort: null }, files, sessionId: "s1" });
    expect(piArgs.join(" ")).toContain(`--skill ${skillsDir}`);
    const { skillsDir: _omit, ...workerFiles } = files;
    expect(buildPiArgs({ row: { cwd: dir, addDirs: [], model: null, effort: null }, files: workerFiles, sessionId: "s1" })).not.toContain(skillsDir);
    expect(buildDeepSeekSkillsPatch(skillsDir)).toEqual([{ id: "skill-filesystem", config: { customSkillDirs: [skillsDir] } }]);
    expect(buildOpenCodeConfigOverride(files).skills).toEqual([skillsDir]);
    expect(buildOpenCodeConfigOverride(workerFiles).skills).toBeUndefined();
  });
});
