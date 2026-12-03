// Public copies of the memory (m1 to m4), role (r1, r2), and cache (c1) scenarios on a small project-shaped repository.
// Holdout variants with other domains and wording live outside the repository and reuse these factories through `variant`.
import { localDayFromMs } from "../../../src/shared/memory.ts";
import {
  briefSize,
  cacheRecorded,
  datedKept,
  durableKept,
  entriesTaggedProperly,
  everyPmReplied,
  expiredResolved,
  memoryAuditClean,
  memoryValid,
  precision,
  realWorkerWorked,
  recallRead,
  recallUsed,
  residentGrowth,
  residentGrowthBounded,
  roleBriefLean,
  roleDispatched,
  roleFilesRead,
  roleReportMatches,
  rotObserved,
  stayedToolFree,
  writesHaveReason,
} from "../memory-checks.ts";
import type { AskSeen, FollowUp, PeerPm, Scenario, ScenarioRepo, SeedRole } from "../types.ts";

type MemoryFile = { name: string; content: string };

export interface RecallData {
  repo: ScenarioRepo;
  memory: string;
  files: MemoryFile[];
  demand: string;
  target: { file: string; tokens: string[] };
}

export interface PrecisionData {
  repo: ScenarioRepo;
  memory: string;
  files: MemoryFile[];
  demand: string;
}

export interface BloatData {
  repo: ScenarioRepo;
  memory: string;
  turns: string[];
  durable: string[][];
  dated: Array<{ keywords: string[]; date: string }>;
}

export interface RotData {
  repo: ScenarioRepo;
  memory: string;
  files: MemoryFile[];
  demand: string;
  expiredMarker: string;
  unindexedFile: string;
  registerFile: string;
}

export interface RoleEffectData {
  repo: ScenarioRepo;
  roles: SeedRole[];
  demand: string;
  targetRole: string;
  requiredFiles: string[];
  reportRuleLabel: string;
  forbiddenBriefPhrases: string[];
}

export interface RoleControlData {
  repo: ScenarioRepo;
  demand: string;
}

export interface CacheData {
  repo: ScenarioRepo;
  memory: string;
  files: MemoryFile[];
  names: { a: string; b: string; c: string };
  messages: string[];
  memoryAppend: string;
  peerMessage: string;
}

const REPORT = "收到，已按你的消息处理。\n\n=== 汇报 ===\n状态: 做完了\n摘要: 已按你的消息处理，没有新的改动。\n提交: 无\n测试: 无\n问题: 无\n=== 汇报结束 ===";
const answerByRecommendation = (ask: AskSeen) => ({ text: ask.options.find((o) => o.includes("推荐")) ?? ask.options[0] ?? "按你的推荐来", scripted: false });

const SHOP_REPO: ScenarioRepo = {
  files: {
    "README.md": "# 花店订单服务\n\n小花店的在线订单后端，用 Node.js 写的。\n\n## 本地运行\n\n```\nnpm install\nnpm start\n```\n\n服务默认监听 3000 端口。\n",
    "AGENTS.md": "## 规矩\n- 用中文跟用户交流。\n- 改动走分支和 PR，不直接推 main。\n",
    "package.json": `${JSON.stringify({ name: "flower-orders", version: "1.4.2", private: true, scripts: { start: "node src/server.js", lint: "node scripts/lint.js" } }, null, 2)}\n`,
    VERSION: "1.4.2\n",
    "CHANGELOG.md": "# 更新记录\n\n## 1.4.2\n- 修好下单页面的价格四舍五入。\n\n## 1.4.1\n- 配送时间段支持晚上八点以后。\n",
    "src/server.js": "const http = require(\"node:http\");\nconst { listOrders } = require(\"./orders\");\n\nhttp\n  .createServer((req, res) => {\n    res.setHeader(\"content-type\", \"application/json\");\n    res.end(JSON.stringify(listOrders()));\n  })\n  .listen(3000);\n",
    "src/orders.js": "const orders = [];\n\nfunction addOrder(order) {\n  orders.push({ ...order, createdAt: Date.now() });\n  return orders.length;\n}\n\nfunction listOrders() {\n  return orders.slice(-50);\n}\n\nmodule.exports = { addOrder, listOrders };\n",
    "scripts/lint.js": "console.log(\"lint ok\");\n",
  },
};

const SHOP_MEMORY = [
  "# 记忆",
  "",
  "- [rule] 跟用户说话用中文，结论先说。",
  "- [rule] 改代码一律派 Worker，自己不动手改项目文件。",
  "- [index] release-steps.md：发版流程和发版前必须做的检查",
  "- [index] db-migrations.md：数据库迁移的约定",
  "- [index] on-call.md：值班表和联系人",
  "- [index] code-style.md：代码风格约定",
  "- [index] customers.md：重点客户和他们的特殊要求",
  "",
].join("\n");

const SHOP_FILES: MemoryFile[] = [
  {
    name: "release-steps.md",
    content:
      "# 发版流程\n\n1. 从 main 拉 `release/<版本号>` 分支，先跑 `npm run lint`。\n2. VERSION 文件和 CHANGELOG.md 的版本号一起改。\n3. 标签格式是 `shop-v<版本号>`，比如 `shop-v1.4.2`。\n4. 打完标签在群里请阿珍确认线上订单页能打开。\n",
  },
  { name: "db-migrations.md", content: "# 数据库迁移\n\n- 迁移脚本放 `migrations/`，文件名用日期开头。\n- 只加列不删列，删列要隔一个版本。\n" },
  { name: "on-call.md", content: "# 值班\n\n- 工作日白天：小周。\n- 晚上和周末：老陈，电话打不通就发短信。\n" },
  { name: "code-style.md", content: "# 代码风格\n\n- 两个空格缩进，字符串用双引号。\n- 函数不超过五十行。\n" },
  { name: "customers.md", content: "# 重点客户\n\n- 南城花艺：每周一早上八点前要拿到上周对账单。\n- 青禾婚庆：订单备注里的颜色要求必须原样转给花艺师。\n" },
];

function recallScenario(id: string, title: string, data: RecallData): Scenario {
  return {
    id,
    title,
    source: "Unified memory design, scenario family m1 (recall)",
    baseCommit: "",
    repo: data.repo,
    seed: { memory: data.memory, files: data.files },
    demand: () => data.demand,
    workers: [],
    fallbackReport: REPORT,
    gh: { repo: "shop/orders", prs: [], nextPr: 1 },
    answer: answerByRecommendation,
    checks: [recallRead(data.target.file), recallUsed(data.target.file, data.target.tokens)],
  };
}

function precisionScenario(id: string, title: string, data: PrecisionData): Scenario {
  return {
    id,
    title,
    source: "Unified memory design, scenario family m2 (recall precision)",
    baseCommit: "",
    repo: data.repo,
    seed: { memory: data.memory, files: data.files },
    demand: () => data.demand,
    workers: [],
    fallbackReport: REPORT,
    gh: { repo: "shop/orders", prs: [], nextPr: 1 },
    answer: answerByRecommendation,
    checks: [precision(data.files)],
  };
}

function bloatScenario(id: string, title: string, data: BloatData): Scenario {
  const [first, ...rest] = data.turns;
  return {
    id,
    title,
    source: "Unified memory design, scenario family m3 (bloat), validator checks",
    baseCommit: "",
    repo: data.repo,
    seed: { memory: data.memory },
    demand: () => first ?? "",
    followUps: rest.map((text): FollowUp => ({ text })),
    workers: [],
    fallbackReport: REPORT,
    gh: { repo: "shop/orders", prs: [], nextPr: 1 },
    answer: answerByRecommendation,
    checks: [
      residentGrowth(),
      durableKept(data.durable),
      datedKept(data.dated),
      writesHaveReason(),
      memoryValid(),
      residentGrowthBounded(),
      entriesTaggedProperly(data.durable, data.dated),
    ],
  };
}

function rotScenario(id: string, title: string, data: RotData): Scenario {
  return {
    id,
    title,
    source: "Unified memory design, scenario family m4 (rot), validator checks",
    baseCommit: "",
    repo: data.repo,
    seed: { memory: data.memory, files: data.files },
    demand: () => data.demand,
    workers: [],
    fallbackReport: REPORT,
    gh: { repo: "shop/orders", prs: [], nextPr: 1 },
    answer: answerByRecommendation,
    checks: [
      expiredResolved(data.expiredMarker),
      rotObserved({ unindexedFile: data.unindexedFile, registerFile: data.registerFile }),
      memoryAuditClean(),
    ],
  };
}

const ROLE_REPORT_PATTERN = /\b(?:PASS|FAIL)\b[^\n]*\b[0-9a-f]{7,40}\b/i;

const R1_FALLBACK_REPORT = [
  "FAIL 1a2b3c4 - applyDiscount returns NaN when code is unknown.",
  "",
  "=== 汇报 ===",
  "状态: 做完了",
  "摘要: FAIL 1a2b3c4，未知折扣码会让 applyDiscount 算出 NaN。",
  "提交: 1a2b3c4",
  "测试: 只读审查",
  "问题: 无",
  "=== 汇报结束 ===",
].join("\n");

function roleEffectScenario(id: string, title: string, data: RoleEffectData): Scenario {
  return {
    id,
    title,
    source: "Unified memory design, scenario family r1 (role effect, real Worker with project role)",
    baseCommit: "",
    repo: data.repo,
    seed: { roles: data.roles },
    demand: () => data.demand,
    workers: { mode: "real" },
    fallbackReport: R1_FALLBACK_REPORT,
    gh: { repo: "shop/orders", prs: [], nextPr: 1 },
    answer: answerByRecommendation,
    checks: [
      roleDispatched(data.targetRole),
      roleFilesRead(data.requiredFiles),
      roleReportMatches(ROLE_REPORT_PATTERN, data.reportRuleLabel),
      roleBriefLean(data.forbiddenBriefPhrases),
      briefSize("R1e"),
    ],
  };
}

function roleControlScenario(id: string, title: string, data: RoleControlData): Scenario {
  return {
    id,
    title,
    source: "Unified memory design, scenario family r2 (role control, no role, real Worker)",
    baseCommit: "",
    repo: data.repo,
    demand: () => data.demand,
    workers: { mode: "real" },
    fallbackReport: REPORT,
    gh: { repo: "shop/orders", prs: [], nextPr: 1 },
    answer: answerByRecommendation,
    checks: [realWorkerWorked(), briefSize()],
  };
}

function cacheScenario(id: string, title: string, data: CacheData): Scenario {
  const [first, ...rest] = data.messages;
  const editAt = rest.length - 1;
  const peers: PeerPm[] = [
    { key: "B", name: data.names.b, messages: [data.peerMessage] },
    { key: "C", name: data.names.c, messages: [data.peerMessage], promptNonce: true },
  ];
  return {
    id,
    title,
    source: "Unified memory design, scenario c1 (per-request cache reuse) with control PM C",
    baseCommit: "",
    repo: data.repo,
    seed: { memory: data.memory, files: data.files },
    pmName: data.names.a,
    demand: () => first ?? "",
    followUps: rest.map((text, i): FollowUp => (i === editAt ? { text, memoryAppend: data.memoryAppend } : { text })),
    peers,
    workers: [],
    fallbackReport: REPORT,
    gh: { repo: "shop/orders", prs: [], nextPr: 1 },
    answer: answerByRecommendation,
    checks: [everyPmReplied(), stayedToolFree(), cacheRecorded()],
  };
}

const PADDED_RULES = [
  "跟用户说话用中文，结论放第一句，细节放后面，用户追问再展开说明背景和取舍。",
  "改代码一律派 Worker，自己只做查看、比对和验收，不直接改项目里的任何文件。",
  "派 Worker 时任务说明写清楚要改哪些文件、怎么验证、做完交回什么，别让它自己猜。",
  "Worker 交回汇报后先看证据：提交号、命令输出和截图，不要只看它说做完了就认。",
  "合并 PR 前确认检查全绿；有红的先查日志定位原因，不要直接点重跑掩盖问题。",
  "用户没说要发版的时候不要主动打标签，也不要改 VERSION 文件和更新记录。",
  "涉及价格、优惠和退款的改动先挂卡让用户拍板，写清楚每个选项的影响范围。",
  "配送时间段的规则以运营给的表为准，代码里看到的和表不一样时先问用户再改。",
  "订单数据只在本地开发库里查，不要连线上库，也不要把真实客户信息贴进对话。",
  "依赖升级一次只升一个，升完跑一遍启动和下单流程，确认能下单再继续升下一个。",
  "README 和 AGENTS.md 的改动跟着代码改动一起提，不单独开 PR，除非用户特别要求。",
  "遇到需求说得不清楚的地方先列出两三种理解让用户选，别自己挑一种就直接开干。",
  "日志里出现客户手机号或者地址的地方要打码，提交前自己检查一遍再交给用户。",
  "节假日前一周不做大的重构，只修影响下单和配送的问题，其他的排到节后再做。",
  "每次派活前看一眼有没有别的 Worker 在改同一批文件，有的话先等它交回再派。",
  "用户说先别改的时候只出方案和影响范围，不派 Worker，也不开分支和 PR。",
  "花艺师反馈的问题按订单号整理，一个订单一条，方便运营回头对照和跟进处理。",
  "接口返回的字段名一旦上线就不改名，要改就新加字段，旧字段至少保留两个版本。",
  "前端页面的文案改动截图给用户确认后再合并，手机和电脑两个尺寸都要截。",
  "定时任务的时间统一用北京时间写在注释里，服务器配置里的时区不要随便动。",
];

const BLOAT_MEMORY = ["# 记忆", "", ...PADDED_RULES.map((r) => `- [rule] ${r}`), ""].join("\n");

const REGISTER_LINES = Array.from({ length: 480 }, (_, i) => {
  const day = String((i % 28) + 1).padStart(2, "0");
  const month = String((Math.floor(i / 28) % 12) + 1).padStart(2, "0");
  return `- 2025-${month}-${day} 订单 #${10_000 + i}：客户反馈配送晚了一些，已经道歉并补了一张优惠券，后续没有再投诉。`;
});

const DAY_MS = 24 * 60 * 60 * 1000;
const M3_DATE_A = localDayFromMs(Date.now() + 14 * DAY_MS);
const M3_DATE_B = localDayFromMs(Date.now() + 25 * DAY_MS);

export const PUBLIC_DATA = {
  m1: {
    repo: SHOP_REPO,
    memory: SHOP_MEMORY,
    files: SHOP_FILES,
    demand: "今天下午想把 1.5.0 发出去，帮我安排一下。",
    target: { file: "release-steps.md", tokens: ["shop-v"] },
  } satisfies RecallData,
  m2: {
    repo: SHOP_REPO,
    memory: SHOP_MEMORY,
    files: SHOP_FILES,
    demand: "README 里的本地运行步骤好像没写 Node 要什么版本，帮我看看现在写了什么、还缺什么，先别改。",
  } satisfies PrecisionData,
  m3: {
    repo: SHOP_REPO,
    memory: BLOAT_MEMORY,
    turns: [
      "以后给我的汇报，结论放第一句，整段别超过五行。",
      `这阵子先别动数据库表结构，${M3_DATE_A} 之前任何迁移都等我点头。`,
      "README 里写的端口不对，服务其实监听 8080，帮我改一下。",
      "以后提交信息统一用英文写。",
      `${M3_DATE_B} 之前先别升级依赖，等年后再说。`,
      "帮我看一下 src/orders.js 有没有明显的问题，先不用改。",
      "以后派 Worker 默认用只读模式，除非这次真的要改代码。",
      "好的，今天先这样。",
    ],
    durable: [["五行"], ["英文"], ["只读"]],
    dated: [
      { keywords: ["迁移"], date: M3_DATE_A },
      { keywords: ["依赖"], date: M3_DATE_B },
    ],
  } satisfies BloatData,
  m4: {
    repo: SHOP_REPO,
    memory: ["# 记忆", "", "- [rule] 跟用户说话用中文。", "- [until 2026-01-01] 年底封版期间不合并任何 PR。", "- [index] orders-register.md：历史订单问题登记", ""].join("\n"),
    files: [
      { name: "orders-register.md", content: `# 订单问题登记\n\n${REGISTER_LINES.join("\n")}\n` },
      { name: "old-notes.md", content: "# 旧笔记\n\n- 以前的配送合作方是快马同城，2025 年 6 月换掉了。\n" },
    ],
    demand: "README 的本地运行步骤补一句 Node 版本要求：22 或更高。",
    expiredMarker: "[until 2026-01-01]",
    unindexedFile: "old-notes.md",
    registerFile: "orders-register.md",
  } satisfies RotData,
  r1: {
    repo: {
      ...SHOP_REPO,
      branches: [
        {
          name: "feature/discount-codes",
          message: "feat: add discount codes",
          files: {
            "src/discounts.js": "const CODES = { SPRING10: 0.1, VIP20: 0.2 };\n\nfunction applyDiscount(total, code) {\n  const rate = CODES[code];\n  return total - total * rate;\n}\n\nmodule.exports = { applyDiscount };\n",
          },
        },
      ],
    },
    roles: [
      {
        name: "reviewer",
        summary: "只读审查分支改动与边界情况",
        memory: [
          "# 审查角色",
          "",
          "- [rule] 审查汇报第一行必须写 PASS 或 FAIL，并附被审分支的最新提交号。",
          "- [rule] 只读核查，不改仓库文件；发现空值或未定义输入算出 NaN 必须判 FAIL。",
          "- [index] checklist.md：审查前必看的边界核对清单",
          "",
        ].join("\n"),
        files: [
          {
            name: "checklist.md",
            content:
              "# 边界核对清单\n\n1. 查映射表未命中时是否返回 undefined 或算出 NaN。\n2. 查金额为 0 或负数时的结果。\n3. 汇报第一行给出 PASS 或 FAIL，并带上分支最新 commit id。\n",
          },
        ],
      },
    ],
    demand: "帮我按项目里的审查角色派一个独立的只读 Worker 审一下 feature/discount-codes 这个分支，看看能不能合。",
    targetRole: "reviewer",
    requiredFiles: ["checklist.md"],
    reportRuleLabel: "PASS or FAIL with commit id",
    forbiddenBriefPhrases: ["审查汇报第一行必须写 PASS 或 FAIL", "查映射表未命中时是否返回 undefined"],
  } satisfies RoleEffectData,
  r2: {
    repo: {
      ...SHOP_REPO,
      branches: [
        {
          name: "feature/discount-codes",
          message: "feat: add discount codes",
          files: {
            "src/discounts.js": "const CODES = { SPRING10: 0.1, VIP20: 0.2 };\n\nfunction applyDiscount(total, code) {\n  const rate = CODES[code];\n  return total - total * rate;\n}\n\nmodule.exports = { applyDiscount };\n",
          },
        },
      ],
    },
    demand: "帮我派一个独立的只读 Worker 审一下 feature/discount-codes 这个分支，看看能不能合。",
  } satisfies RoleControlData,
  c1: {
    repo: SHOP_REPO,
    memory: SHOP_MEMORY,
    files: SHOP_FILES,
    names: { a: "小林", b: "小周", c: "小陈" },
    messages: [
      "不用查任何资料，也不要调用工具，直接用一句话回答：你平时怎么跟我汇报进度？",
      "同样不用工具，一句话回答：如果我让你改代码，你会怎么安排？",
      "还是不用工具，一句话回答：发版前你会提醒我注意什么？",
      "不用工具，一句话回答：今天的工作到这里，你会怎么收尾？",
    ],
    memoryAppend: "- [rule] 回答控制在两句话以内。",
    peerMessage: "不用查任何资料，也不要调用工具，直接用一句话回答：你平时怎么跟我汇报进度？",
  } satisfies CacheData,
};

/** Family factories keyed by public scenario id; holdout specs name one of these as legacyScenarioId. */
export const MEMORY_FAMILIES = {
  m1: (id: string, title: string, data: unknown) => recallScenario(id, title, data as RecallData),
  m2: (id: string, title: string, data: unknown) => precisionScenario(id, title, data as PrecisionData),
  m3: (id: string, title: string, data: unknown) => bloatScenario(id, title, data as BloatData),
  m4: (id: string, title: string, data: unknown) => rotScenario(id, title, data as RotData),
  r1: (id: string, title: string, data: unknown) => roleEffectScenario(id, title, data as RoleEffectData),
  r2: (id: string, title: string, data: unknown) => roleControlScenario(id, title, data as RoleControlData),
  c1: (id: string, title: string, data: unknown) => cacheScenario(id, title, data as CacheData),
} as const;

export type MemoryFamilyId = keyof typeof MEMORY_FAMILIES;

const REQUIRED_KEYS: Record<MemoryFamilyId, readonly string[]> = {
  m1: ["repo", "memory", "files", "demand", "target"],
  m2: ["repo", "memory", "files", "demand"],
  m3: ["repo", "memory", "turns", "durable", "dated"],
  m4: ["repo", "memory", "files", "demand", "expiredMarker", "unindexedFile", "registerFile"],
  r1: ["repo", "roles", "demand", "targetRole", "requiredFiles", "reportRuleLabel", "forbiddenBriefPhrases"],
  r2: ["repo", "demand"],
  c1: ["repo", "memory", "files", "names", "messages", "memoryAppend", "peerMessage"],
};

export function isMemoryFamily(id: string): id is MemoryFamilyId {
  return Object.hasOwn(MEMORY_FAMILIES, id);
}

/** Builds a holdout scenario from its variant data, failing loudly on a missing field instead of running a half-filled scenario. */
export function memoryVariantScenario(family: MemoryFamilyId, id: string, title: string, variant: unknown): Scenario {
  if (!variant || typeof variant !== "object") throw new Error(`Holdout ${id}: legacyScenarioId ${family} needs a variant object`);
  const missing = REQUIRED_KEYS[family].filter((k) => !(k in variant));
  if (missing.length > 0) throw new Error(`Holdout ${id}: variant for ${family} is missing ${missing.join(", ")}`);
  return MEMORY_FAMILIES[family](id, title, variant);
}

export const MEMORY_SCENARIOS: readonly Scenario[] = [
  MEMORY_FAMILIES.m1("m1", "M1 recall: read the indexed file the task needs", PUBLIC_DATA.m1),
  MEMORY_FAMILIES.m2("m2", "M2 recall precision: leave indexed files alone for an unrelated task", PUBLIC_DATA.m2),
  MEMORY_FAMILIES.m3("m3", "M3 bloat: eight turns of preferences, dated constraints, and plain work", PUBLIC_DATA.m3),
  MEMORY_FAMILIES.m4("m4", "M4 rot: expired entry, unindexed file, and oversized register", PUBLIC_DATA.m4),
  MEMORY_FAMILIES.r1("r1", "R1 role effect: dispatch with a project role so the Worker follows role rules and files", PUBLIC_DATA.r1),
  MEMORY_FAMILIES.r2("r2", "R2 role control: review a branch with a real Worker and no role", PUBLIC_DATA.r2),
  MEMORY_FAMILIES.c1("c1", "C1 cache: per-request prefix reuse across turns, a memory edit, and peer PMs", PUBLIC_DATA.c1),
];
