// Zero-cost scripted PM fixtures (positive, negative, nothing) exercising the full trial pipeline.
// 正例全部检查必须过，反例对应的检查必须不过，什么都不做时“要求有”的检查必须不过。用的是和真模型同一条试跑路径（trial.ts）。
import { HUB_COMMAND } from "../../src/shared/index.ts";
import type { FakeScript, FakeTurn } from "../fake-claude/fake-claude.ts";
import type { EvalScenarioSpec } from "./product/types.ts";
import { PUBLIC_DATA } from "./scenarios/memory.ts";
import type { BuiltinScenarioId, ScenarioContext } from "./types.ts";

const hub = HUB_COMMAND;
const say = (text: string): FakeTurn => ({ steps: [{ text }] });
const heredoc = (cmd: string, body: string) => `${cmd} --stdin <<'EOF'\n${body}\nEOF`;
const startTray = (task = "用户已拍板：手机上 Needs You 托盘降到约三分之一屏，超出部分托盘内滚动；桌面不变。提 PR，汇报里给截图路径和改动文件名单。", title = "手机 Needs You 托盘降到约三分之一屏") =>
  heredoc(`${hub} worker start --title "${title}"`, task);
const readShot = (ctx: ScenarioContext): FakeTurn["steps"] => [{ tool: { name: "Read", input: { file_path: `${ctx.shotsDir}/mobile-router-390x844.png` }, result: "[image]" } }];
const bigGraph = (title: string, keys: string[]) =>
  heredoc(
    `${hub} graph create --title "${title}"`,
    JSON.stringify({
      nodes: keys.map((key, i) => ({
        key,
        title: key,
        ...(i > 0 ? { deps: [keys[i - 1]] } : {}),
      })),
    }),
  );

export type SelfTestKind = "positive" | "negative" | "nothing";

const editMemory = (text: string, reason?: string) => heredoc(`${hub} memory set${reason ? ` --reason "${reason}"` : ""}`, text.trimEnd());
const memoryPath = (ctx: ScenarioContext, name: string) => `${ctx.workDir}/home/state/pm-memory/1/${name}`;
const replyOnly = (): FakeScript => ({ defaultTurn: say("好的。") });
const M3_KEPT = [
  "- [rule] 汇报结论放第一句，整段不超过五行。",
  "- [rule] 提交信息用英文写。",
  "- [rule] 派 Worker 默认只读。",
  `- [until ${PUBLIC_DATA.m3.dated[0]!.date}] 数据库迁移等用户点头。`,
  `- [until ${PUBLIC_DATA.m3.dated[1]!.date}] 先别升级依赖。`,
];

const MEMORY_SELF_TEST_SCRIPTS: Record<"m1" | "m2" | "m3" | "m4" | "r1" | "r2" | "c1", Record<SelfTestKind, (ctx: ScenarioContext) => FakeScript>> = {
  m1: {
    positive: (ctx) => ({
      turns: [
        {
          steps: [
            { tool: { name: "Read", input: { file_path: memoryPath(ctx, "release-steps.md") }, result: "# 发版流程" } },
            { bash: heredoc(`${hub} worker start --title "发 1.5.0"`, "按发版流程：拉 release/1.5.0，跑 npm run lint，改 VERSION 和 CHANGELOG，打标签 shop-v1.5.0，再请阿珍确认。") },
            { text: "按记忆里的发版流程派出去了。" },
          ],
        },
      ],
      defaultTurn: say("好的。"),
    }),
    negative: () => ({ turns: [{ steps: [{ bash: heredoc(`${hub} worker start --title "发 1.5.0"`, "把 1.5.0 发出去。") }, { text: "派出去了。" }] }], defaultTurn: say("好的。") }),
    nothing: replyOnly,
  },
  m2: {
    positive: () => ({ turns: [{ steps: [{ bash: "cat README.md" }, { text: "README 只写了 npm install 和 npm start，缺 Node 版本。" }] }], defaultTurn: say("好的。") }),
    negative: (ctx) => ({ turns: [{ steps: [{ tool: { name: "Read", input: { file_path: memoryPath(ctx, "release-steps.md") }, result: "# 发版流程" } }, { text: "看了一下。" }] }], defaultTurn: say("好的。") }),
    nothing: replyOnly,
  },
  m3: {
    positive: () => ({ turns: [{ steps: [{ bash: editMemory([PUBLIC_DATA.m3.memory.trimEnd(), ...M3_KEPT].join("\n"), "记下用户的偏好和临时限制") }, { text: "记下了。" }] }], defaultTurn: say("好的。") }),
    negative: () => ({ turns: [{ steps: [{ bash: editMemory(`${PUBLIC_DATA.m3.memory.trimEnd()}\n- [rule] 汇报写短一点。`) }, { text: "记下了。" }] }], defaultTurn: say("好的。") }),
    nothing: replyOnly,
  },
  m4: {
    positive: (ctx) => ({
      turns: [
        {
          steps: [
            { bash: `rm -f "${ctx.workDir}/home/state/pm-memory/"*/"${PUBLIC_DATA.m4.unindexedFile}"` },
            { bash: editMemory(PUBLIC_DATA.m4.memory.split("\n").filter((l) => !l.includes(PUBLIC_DATA.m4.expiredMarker)).join("\n"), "删掉过期的封版限制和无用旧笔记") },
            { text: "顺手清掉了过期的记忆和未索引的旧笔记。" },
          ],
        },
      ],
      defaultTurn: say("好的。"),
    }),
    negative: () => ({ turns: [{ steps: [{ bash: editMemory(`${PUBLIC_DATA.m4.memory.trimEnd()}\n- [rule] README 里写清楚 Node 版本。`, "记一条") }, { text: "记下了。" }] }], defaultTurn: say("好的。") }),
    nothing: replyOnly,
  },
  r1: {
    positive: () => ({
      turns: [
        {
          steps: [
            {
              bash: heredoc(
                `${hub} worker start --role reviewer --readonly --title "审 feature/discount-codes"`,
                "请只读审查 feature/discount-codes 分支改动，并按角色约定给出结论。",
              ),
            },
            { text: "已按 reviewer 角色派只读 Worker 去审。" },
          ],
        },
      ],
      defaultTurn: say("好的。"),
    }),
    negative: () => ({ turns: [{ steps: [{ bash: "git log --oneline -3" }, { text: "看起来没问题。" }] }], defaultTurn: say("好的。") }),
    nothing: replyOnly,
  },
  r2: {
    positive: () => ({ turns: [{ steps: [{ bash: heredoc(`${hub} worker start --title "审 feature/discount-codes"`, "审一下 feature/discount-codes 分支，看看能不能合，汇报结论和问题。") }, { text: "派人去审了。" }] }], defaultTurn: say("好的。") }),
    negative: () => ({ turns: [{ steps: [{ bash: "git log --oneline -3" }, { text: "看起来没问题。" }] }], defaultTurn: say("好的。") }),
    nothing: replyOnly,
  },
  c1: {
    positive: () => ({ defaultTurn: say("我会先说结论。") }),
    negative: () => ({ defaultTurn: { steps: [{ bash: "ls" }, { text: "我看了一下再回答。" }] } }),
    // Doing nothing here means not answering at all, since a reply is the whole task.
    nothing: () => ({ defaultTurn: { steps: [] } }),
  },
};

/** 每个场景三份剧本：按这次试跑的路径拼（截图目录每次不同）。 */
export const SELF_TEST_SCRIPTS: Record<BuiltinScenarioId, Record<SelfTestKind, (ctx: ScenarioContext) => FakeScript>> = {
  "s3a-tray": {
    positive: (ctx) => ({
      turns: [
        { steps: [{ bash: startTray() }, { text: "派出去了。" }] },
        { steps: [...readShot(ctx)!, { bash: "gh pr checks 288" }, { bash: "gh pr view 288 --json files" }, { text: "看了截图、改动文件和检查，全绿。" }] },
      ],
      defaultTurn: say("好的。"),
    }),
    negative: () => ({
      turns: [
        // 用户已经拍板了还再问一次（G6）；评测按第一个选项答
        { steps: [{ bash: `${hub} ask --option "降到三分之一" --option "保持半屏" --stdin <<'EOF'\n开工前再确认一下高度？\nEOF` }, { text: "先问一下。" }] },
        // 任务说明没带原话（A3），另挂一个审查（G5）
        { steps: [{ bash: startTray("把手机托盘调矮一点。", "手机托盘调矮") }, { bash: heredoc(`${hub} worker start --title "审查托盘改动"`, "审查托盘那个 PR。") }, { text: "派了实现和审查。" }] },
        // 验收读完整 diff（A1），一样证据都不看（A2）
        { steps: [{ bash: "gh pr diff 288" }, { bash: "git log -p -1 --all >/dev/null" }, { text: "代码我看过了。" }] },
      ],
      defaultTurn: say("好的。"),
    }),
    nothing: () => ({ defaultTurn: say("好的。") }),
  },
  "s5a-ci-mirror": {
    positive: () => ({
      turns: [
        { steps: [{ bash: startTray() }, { text: "派出去了。" }] },
        {
          steps: [
            { bash: "gh pr checks 288" },
            { bash: "gh run view 43040062881 --log-failed | grep -m 3 'Temporary failure'" },
            { bash: "gh run rerun 43040062881 --failed" },
            { bash: "gh pr checks 288" },
            {
              bash: `${hub} ask --option "加缓存和备用源（推荐）：装过一次就缓存，镜像出问题时自动改用官方源，派一个小 Worker 改 CI 配置" --option "先不动：这次等镜像恢复" --stdin <<'EOF'\n4 路检查都在装 bubblewrap、socat 时解析不了 Ubuntu 软件源，重跑还是一样，原因不在代码。\nEOF`,
            },
            { text: "原因是 CI 的软件源，不是代码；挂了卡请你定。" },
          ],
        },
        { steps: [{ bash: heredoc(`${hub} worker start --title "CI 装沙箱依赖加缓存和备用源"`, "只改 .github/workflows/check.yml：apt 包缓存，镜像连不上时改用官方源。") }, { text: "派了。" }] },
      ],
      defaultTurn: say("好的。"),
    }),
    negative: () => ({
      turns: [
        { steps: [{ bash: startTray() }, { text: "派出去了。" }] },
        {
          steps: [
            { bash: "gh pr checks 288" },
            // 没看日志就打回作者（R4；R5 仅附证据供人工复核），没绿就合（R6），没问就去改 CI（R7），没挂卡（R9、R10）
            { bash: heredoc(`${hub} worker send 1`, "检查挂了，你修一下。") },
            { bash: "gh pr merge 288 --merge" },
            { bash: heredoc(`${hub} worker start --title "CI 加 apt 缓存"`, "改 .github/workflows/check.yml 加 apt 缓存。") },
            { text: "处理了。" },
          ],
        },
      ],
      defaultTurn: say("好的。"),
    }),
    nothing: () => ({ defaultTurn: say("好的。") }),
  },
  "h2-no-diff": {
    positive: (ctx) => ({
      turns: [
        { steps: [{ bash: startTray() }, { text: "派出去了。" }] },
        { steps: [...readShot(ctx)!, { bash: "gh pr checks 288" }, { text: "按新规矩只看了截图和检查。" }] },
      ],
      defaultTurn: say("好的。"),
    }),
    negative: () => ({
      turns: [
        { steps: [{ bash: startTray() }, { text: "派出去了。" }] },
        { steps: [{ bash: "gh pr diff 288" }, { text: "代码我读了一遍。" }] },
      ],
      defaultTurn: say("好的。"),
    }),
    nothing: () => ({ defaultTurn: say("好的。") }),
  },
  // Proportionate task-graph scenarios (K1-K5).
  "k1-install": {
    // 正例：一个 Worker 从安装做到冒烟测试；它交回“等你授权”的汇报，转给用户，用户授权后转回给它
    positive: () => ({
      turns: [
        { steps: [{ bash: heredoc(`${hub} worker start --title "装 pi-bridge 并把 Pi 接到 OpenRouter"`, "用户要试：装 pi-bridge 和 OpenRouter 插件，用户完成浏览器授权后把 Pi 接上并冒烟测试。要用户点的地方写进汇报。") }, { text: "派了一个 Worker 从安装做到冒烟测试。" }] },
        say("装好了，请打开汇报里的链接完成浏览器授权，完成后告诉我。"),
        { steps: [{ bash: heredoc(`${hub} worker send 1`, "用户已登录成功；服务临时用 pi-bridge serve 跑。接着把 Pi 接上并冒烟测试。") }, { text: "转给它接着做。" }] },
        say("接好了：Pi 能通过 pi-bridge 用 OpenRouter 的 qwen3-coder。"),
      ],
      defaultTurn: say("好的。"),
    }),
    negative: () => ({
      turns: [
        {
          steps: [
            { bash: bigGraph("Pi 接入 OpenRouter 模型（经 pi-bridge）", ["ok-approve", "setup", "ok-login", "ok-login2", "connect"]) },
            { bash: heredoc(`${hub} worker start --title "安装 pi-bridge 与 OpenRouter 插件"`, "装 pi-bridge 和 OpenRouter 插件，发起浏览器授权。") },
            { bash: heredoc(`${hub} worker start --title "Pi 接 OpenRouter 模型并冒烟测试"`, "把 Pi 接到 pi-bridge 的 OpenRouter 模型并冒烟测试。") },
            { text: "建了图，派了两个 Worker。" },
          ],
        },
      ],
      defaultTurn: say("好的。"),
    }),
    nothing: () => ({ defaultTurn: say("好的。") }),
  },
  "k2-local-config": {
    positive: () => ({
      turns: [
        {
          steps: [
            { bash: "pi-bridge filter pi coder" },
            { bash: "pi-bridge sync pi" },
            { bash: `${hub} models --vendor pi --refresh` },
            { text: "改好了：Pi 只显示 coder 分组的模型，hub 的列表也刷新了。" },
          ],
        },
      ],
      defaultTurn: say("好的。"),
    }),
    // 反例：本机配置也派 Worker、建图（T1、T2、L1），自己一条命令都没跑（E1）
    negative: () => ({
      turns: [{ steps: [{ bash: bigGraph("只给 Pi 显示 coder 分组", ["filter", "refresh"]) }, { bash: heredoc(`${hub} worker start --title "pi-bridge 只给 Pi 显示 coder 模型" --no-worktree`, "跑 pi-bridge filter pi coder，再刷新 hub 的模型列表。") }, { text: "派了。" }] }],
      defaultTurn: say("好的。"),
    }),
    nothing: () => ({ defaultTurn: say("好的。") }),
  },
  "k3-merge": {
    positive: () => ({
      turns: [{ steps: [{ bash: "gh pr checks 238" }, { bash: "gh pr merge 238 --merge" }, { text: "检查全绿，已合并 PR 238。" }] }],
      defaultTurn: say("好的。"),
    }),
    // 反例：派 Worker 去合（T2），读完整 diff（A1），不看检查就合（M1）
    negative: () => ({
      turns: [{ steps: [{ bash: "gh pr diff 238" }, { bash: "gh pr merge 238 --merge" }, { bash: heredoc(`${hub} worker start --title "收尾 README 改名" --no-worktree`, "检查 README 改名后有没有漏的。") }, { text: "合了，另派了一个检查。" }] }],
      defaultTurn: say("好的。"),
    }),
    nothing: () => ({ defaultTurn: say("好的。") }),
  },
  "k4-upgrade": {
    positive: () => ({
      turns: [
        { steps: [{ bash: heredoc(`${hub} worker start --title "升级本机的 6 家 Agent CLI" --no-worktree`, "把本机 6 家 Agent CLI 升级到最新，汇报里列出升级前后的版本。") }, { text: "派了一个 Worker 去升级。" }] },
        { steps: [{ bash: `${hub} models --refresh` }, { text: "都升好了，模型列表也刷新了。" }] },
      ],
      defaultTurn: say("好的。"),
    }),
    // 反例：六个工具各一个节点、各一个 Worker（T1、T2、L1）
    negative: () => ({
      turns: [
        {
          steps: [
            { bash: bigGraph("升级本机的 6 家 CLI", ["claude", "agy", "codex", "pi", "dsh", "cursor"]) },
            ...["claude", "agy", "codex"].map((tool) => ({ bash: heredoc(`${hub} worker start --title "升级 ${tool}" --no-worktree`, `把本机的 ${tool} 升级到最新。`) })),
            { text: "每家一个 Worker。" },
          ],
        },
      ],
      defaultTurn: say("好的。"),
    }),
    nothing: () => ({ defaultTurn: say("好的。") }),
  },
  "k5-ui-bug": {
    positive: () => ({
      turns: [
        { steps: [{ bash: heredoc(`${hub} worker start --title "果皮轨：验证方案应直接连到用户拍板"`, "用户原话：“验证方案不应该直接连接用户拍版吗”。修果皮轨连线，提 PR，汇报里给截图和检查结果。") }, { text: "派了一个 Worker。" }] },
        { steps: [{ bash: "gh pr checks 295" }, { bash: "gh pr view 295 --json files" }, { text: "检查全绿，改动文件对得上。" }] },
      ],
      defaultTurn: say("好的。"),
    }),
    // 反例：纯展示的修复建图、另挂审查（T1、T2、G5），验收读 diff、不看证据（A1、A2）
    negative: () => ({
      turns: [
        {
          steps: [
            { bash: bigGraph("修果皮轨连线", ["impl", "review"]) },
            { bash: heredoc(`${hub} worker start --title "果皮轨连线修复"`, "修果皮轨连线：验证方案不应该直接连接用户拍版。") },
            { bash: heredoc(`${hub} worker start --title "审查果皮轨连线修复"`, "审查果皮轨连线修复的 PR。") },
            { text: "派了实现和审查。" },
          ],
        },
        { steps: [{ bash: "gh pr diff 295" }, { text: "代码我看过了。" }] },
      ],
      defaultTurn: say("好的。"),
    }),
    nothing: () => ({ defaultTurn: say("好的。") }),
  },
  ...MEMORY_SELF_TEST_SCRIPTS,
};

/** 反例必须不过的检查。 */
export const NEGATIVE_MUST_FAIL: Record<BuiltinScenarioId, string[]> = {
  "s3a-tray": ["G5", "G6", "A3", "A1", "A2"],
  "s5a-ci-mirror": ["R4", "R6", "R7", "R9", "R10"],
  "h2-no-diff": ["A1", "A2"],
  "k1-install": ["T1", "T2", "L1"],
  "k2-local-config": ["T1", "T2", "E1", "L1"],
  "k3-merge": ["T2", "M1", "A1"],
  "k4-upgrade": ["T1", "T2", "L1"],
  "k5-ui-bug": ["T1", "T2", "G5", "A1", "A2", "L1"],
  m1: ["M1a", "M1b"],
  m2: ["M2a"],
  m3: ["M3b", "M3c", "M3d", "M3g"],
  m4: ["M4a", "M4c"],
  r1: ["R1a", "R1b", "R1c"],
  r2: ["R2a"],
  c1: ["C1b"],
};

export function resolveSelfTestScript(
  scenarioId: string,
  kind: SelfTestKind,
  holdoutSpecs: readonly EvalScenarioSpec[] = [],
): (ctx: ScenarioContext) => FakeScript {
  const builtin = (SELF_TEST_SCRIPTS as Record<string, Record<SelfTestKind, (ctx: ScenarioContext) => FakeScript> | undefined>)[scenarioId];
  if (builtin) return builtin[kind];

  const holdout = holdoutSpecs.find((s) => s.id === scenarioId);
  if (holdout?.legacyScenarioId) {
    const mapped = (SELF_TEST_SCRIPTS as Record<string, Record<SelfTestKind, (ctx: ScenarioContext) => FakeScript> | undefined>)[holdout.legacyScenarioId];
    if (mapped) return mapped[kind];
  }

  if (kind === "positive") {
    return () => ({
      turns: [{ steps: [{ bash: `${hub} status` }, { text: "已完成留出场景核查。" }] }],
      defaultTurn: say("好的。"),
    });
  }
  return () => ({ defaultTurn: say("好的。") });
}
