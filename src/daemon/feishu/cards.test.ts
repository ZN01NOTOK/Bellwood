import { describe, expect, it } from "vitest";
import type { AskMeta, Message } from "../../shared/domain.ts";
import type { DeviceId } from "../../shared/api.ts";
import type { FeishuChatId } from "../../shared/feishu.ts";
import { ASK_MAX_OPTION_CHARS, ASK_MAX_OPTIONS, FEISHU_CARD_MAX_BYTES, MAX_DECISION_CHOICE_CHARS, MAX_DECISION_NOTE_CHARS } from "../../shared/limits.ts";
import { defaultRouterSettings, type RouterDecisionItem, type RouterReportItem } from "../../shared/router.ts";
import { AGENT_VENDORS, bundledModelCatalog } from "../../shared/vendors.ts";
import {
  decodeFeishuActionValue,
  encodeFeishuActionValue,
  feishuActionDevice,
  FEISHU_NOTE_FIELD,
  FEISHU_STOP_ELEMENT_ID,
  FEISHU_STREAM_ELEMENT_ID,
  renderAskCard,
  renderRouterAskCard,
  renderChatPolicyCard,
  renderMeshApprovalCard,
  renderReplyCard,
  renderRouterItem,
  renderRouterSettingsCard,
  type FeishuActionValue,
  type FeishuCardJson,
} from "./cards.ts";
import type { DeviceFingerprint } from "../../shared/mesh.ts";
import { FEISHU_AUTO_OPTION, FEISHU_DEFAULT_OPTION } from "./model-picker.ts";

type El = Record<string, unknown>;

function walk(card: FeishuCardJson): El[] {
  const out: El[] = [];
  const visit = (els: El[]) => {
    for (const el of els) {
      out.push(el);
      if (Array.isArray(el.elements)) visit(el.elements as El[]);
      if (Array.isArray(el.columns)) visit(el.columns as El[]);
    }
  };
  visit(card.body.elements);
  return out;
}
const buttons = (card: FeishuCardJson) => walk(card).filter((el) => el.tag === "button");
const selects = (card: FeishuCardJson) => walk(card).filter((el) => el.tag === "select_static");
const callbackButtons = (card: FeishuCardJson) =>
  buttons(card).filter((b) => (b.behaviors as { type: string }[]).some((x) => x.type === "callback"));
const valueOf = (b: El) => decodeFeishuActionValue((b.behaviors as { type: string; value?: unknown }[]).find((x) => x.type === "callback")!.value);
const textOf = (b: El) => (b.text as { content: string }).content;
const allText = (card: FeishuCardJson) => JSON.stringify(card);

const message = (id: number, text: string, meta: AskMeta): Message => ({
  id,
  conversationId: 1,
  sessionId: 1,
  workerId: null,
  sender: "agent",
  kind: "text",
  text,
  meta: meta as unknown as Record<string, unknown>,
  collapsed: false,
  dedupeKey: `k${id}`,
  status: null,
  failureReason: null,
  createdAt: 1,
  updatedAt: 1,
});

const DEVICE = "22222222-bbbb-4222-8222-222222222222" as DeviceId;

const ALL_VALUES: FeishuActionValue[] = [
  { kind: "choose", card: { kind: "ask", askMessageId: 3 }, optionIndex: 1 },
  { kind: "choose", card: { kind: "gate", askMessageId: 3, graphId: 4, nodeKey: "impl" }, optionIndex: 0 },
  { kind: "choose", card: { kind: "router_item", itemId: 9 }, optionIndex: 2 },
  { kind: "submit_note", card: { kind: "ask", askMessageId: 5 } },
  { kind: "blocker_done", card: { kind: "blocker", askMessageId: 6, blockerId: 7 } },
  { kind: "choose", card: { kind: "ask", askMessageId: 3 }, optionIndex: 1, d: DEVICE },
  { kind: "submit_note", card: { kind: "router_item", itemId: 9 }, d: DEVICE },
  { kind: "blocker_done", card: { kind: "blocker", askMessageId: 6, blockerId: 7 }, d: DEVICE },
  { kind: "stop", conversationId: 8 },
  { kind: "set_policy", pmId: 2, triggerMode: "mention_only" },
  { kind: "set_policy", pmId: 2, guestTier: "observer" },
  { kind: "set_pm_model", pmId: 2, field: "vendor" },
  { kind: "set_router_model", field: "model" },
  { kind: "mesh_approval", step: "begin", requestId: "req-1" },
  { kind: "mesh_approval", step: "match", requestId: "req-1" },
  { kind: "mesh_approval", step: "mismatch", requestId: "req-1" },
];

describe("按钮值编解码", () => {
  it("feishuActionDevice 只认按钮值里合法的发卡设备，旧卡没有时回 null", () => {
    expect(feishuActionDevice(encodeFeishuActionValue({ kind: "choose", card: { kind: "ask", askMessageId: 3 }, optionIndex: 0, d: DEVICE }))).toBe(DEVICE);
    expect(feishuActionDevice(encodeFeishuActionValue(ALL_VALUES[0]!))).toBeNull();
    expect(feishuActionDevice({ fusa: 1, kind: "choose", card: { kind: "ask", askMessageId: 3 }, optionIndex: 0, d: "oc_x" })).toBeNull();
  });

  it("带发卡设备的按钮值仍保持紧凑", () => {
    const value = encodeFeishuActionValue({ kind: "choose", card: { kind: "gate", askMessageId: 99_999_999, graphId: 99_999, nodeKey: "k".repeat(64) }, optionIndex: 9, d: DEVICE });
    expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThan(400);
  });

  it("每种 FeishuActionValue 编码后再解码深等于原值", () => {
    for (const value of ALL_VALUES) expect(decodeFeishuActionValue(encodeFeishuActionValue(value))).toEqual(value);
  });

  it("缺字段、类型不对、多出未知 kind 的值解码为 null", () => {
    const good = encodeFeishuActionValue({ kind: "stop", conversationId: 8 });
    expect(decodeFeishuActionValue({ ...good, conversationId: "8" })).toBeNull();
    expect(decodeFeishuActionValue({ ...good, kind: "explode" })).toBeNull();
    expect(decodeFeishuActionValue({ kind: "stop", conversationId: 8 })).toBeNull();
    expect(decodeFeishuActionValue({ ...encodeFeishuActionValue(ALL_VALUES[0]!), card: { kind: "ask" } })).toBeNull();
    expect(decodeFeishuActionValue({ ...encodeFeishuActionValue({ kind: "set_policy", pmId: 2, guestTier: "observer" }), guestTier: undefined })).toBeNull();
    expect(decodeFeishuActionValue({ ...encodeFeishuActionValue(ALL_VALUES[0]!), d: "not-a-device" })).toBeNull();
    expect(decodeFeishuActionValue(null)).toBeNull();
    expect(decodeFeishuActionValue("stop")).toBeNull();
  });
});

describe("renderAskCard", () => {
  const ask: AskMeta = { needsUser: true, options: ["方案 A", "方案 B", "方案 C"], recommended: "方案 B" };
  const msg = message(11, "选哪个方案？", ask);

  it("pending 时有补充说明输入框和选项按钮，推荐项排第一并标推荐，点哪个选项都连同输入框回传", () => {
    const c = renderAskCard(msg, ask, { kind: "pending" });
    const form = walk(c).find((el) => el.tag === "form")!;
    const formEls = form.elements as El[];
    expect(formEls.some((el) => el.tag === "input" && el.name === FEISHU_NOTE_FIELD)).toBe(true);
    const bs = callbackButtons(c);
    expect(bs.map(textOf)).toEqual(["方案 B（推荐）", "方案 A", "方案 C"]);
    expect(bs.map(valueOf)).toEqual([
      { kind: "choose", card: { kind: "ask", askMessageId: 11 }, optionIndex: 1 },
      { kind: "choose", card: { kind: "ask", askMessageId: 11 }, optionIndex: 0 },
      { kind: "choose", card: { kind: "ask", askMessageId: 11 }, optionIndex: 2 },
    ]);
    for (const b of bs) {
      expect(b.form_action_type).toBe("submit");
      expect(formEls).toContain(b);
    }
  });

  it("检查点卡是通过 / 打回，提醒卡是已处理", () => {
    const gate: AskMeta = { needsUser: true, gateRef: { graphId: 4, nodeKey: "impl", checkpoint: true } };
    const g = renderAskCard(message(12, "请确认", gate), gate, { kind: "pending" });
    expect(callbackButtons(g).map(textOf)).toEqual(["通过", "打回"]);
    expect(valueOf(callbackButtons(g)[1]!)).toEqual({ kind: "choose", card: { kind: "gate", askMessageId: 12, graphId: 4, nodeKey: "impl" }, optionIndex: 1 });
    const blocker: AskMeta = { needsUser: true, blockerRef: { blockerId: 7 } };
    const b = renderAskCard(message(13, "去登录", blocker), blocker, { kind: "pending" });
    expect(callbackButtons(b).map(textOf)).toEqual(["已处理"]);
    expect(valueOf(callbackButtons(b)[0]!)).toEqual({ kind: "blocker_done", card: { kind: "blocker", askMessageId: 13, blockerId: 7 } });
  });

  it("shows a sandbox approval as an informational card with no approval controls", () => {
    const ask: AskMeta = { needsUser: true, sandboxApprovalRef: { approvalId: 4, workerId: 9 } };
    const msg = message(13, "Worker #9 (Check Calculator)", ask);
    for (const card of [renderAskCard(msg, ask, { kind: "pending" }), renderRouterAskCard(msg, ask, { kind: "pending" }, null)]) {
      expect(allText(card)).toContain("请在 Bellwood 工作台确认或拒绝");
      expect(callbackButtons(card)).toHaveLength(0);
    }
  });

  it("answered 时没有按钮，写明谁选了什么和补充说明；closed 时写明已关闭", () => {
    const a = renderAskCard(msg, ask, { kind: "answered", chosenOption: "方案 A", note: "先做 A", byName: "张三" });
    expect(buttons(a)).toEqual([]);
    expect(allText(a)).toContain("张三 选了「方案 A」");
    expect(allText(a)).toContain("先做 A");
    const c = renderAskCard(msg, ask, { kind: "closed" });
    expect(buttons(c)).toEqual([]);
    expect(allText(c)).toContain("已关闭");
  });

  it("卡片 schema 是 2.0，update_multi 为 true", () => {
    const c = renderAskCard(msg, ask, { kind: "pending" });
    expect(c.schema).toBe("2.0");
    expect(c.config.update_multi).toBe(true);
  });
});

describe("renderRouterItem", () => {
  const ask: AskMeta = { needsUser: true, options: ["要", "不要"] };
  const askMsg = message(21, "要不要上线？", ask);
  const decision = (patch: Partial<RouterDecisionItem> = {}): RouterDecisionItem => ({
    id: 31,
    kind: "decision",
    status: "pending",
    pmId: 1,
    projectId: null,
    conversationId: 1,
    question: "要不要上线？",
    context: "",
    options: ["要", "不要"],
    askMessageId: 21,
    resolution: null,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  });
  const chat = "oc_pm1" as FeishuChatId;

  it("带 ask 的拍板项和项目群那张卡的按钮值解码出同一个 FeishuCardRef，另有打开项目群的按钮", () => {
    const inRouter = renderRouterItem(decision(), { message: askMsg, meta: ask }, { kind: "pending" }, chat);
    const inGroup = renderAskCard(askMsg, ask, { kind: "pending" });
    expect(callbackButtons(inRouter).map(valueOf)).toEqual(callbackButtons(inGroup).map(valueOf));
    const link = buttons(inRouter).find((b) => textOf(b) === "打开项目群")!;
    expect(JSON.stringify(link.behaviors)).toContain("openChatId=oc_pm1");
  });

  it("带 ask 的拍板项定案后和 renderAskCard 一样写明结论、没有按钮", () => {
    const state = { kind: "answered" as const, chosenOption: "要", note: null, byName: "张三" };
    const inRouter = renderRouterItem(decision(), { message: askMsg, meta: ask }, state, null);
    expect(callbackButtons(inRouter)).toEqual([]);
    expect(inRouter.body.elements).toEqual(renderAskCard(askMsg, ask, state).body.elements);
  });

  it("没有 ask 的拍板项带 router_item 的选项按钮；简报只有摘要和打开项目群的按钮", () => {
    const d = renderRouterItem(decision({ askMessageId: null }), null, { kind: "pending" }, chat);
    expect(callbackButtons(d).map(valueOf)).toEqual([
      { kind: "choose", card: { kind: "router_item", itemId: 31 }, optionIndex: 0 },
      { kind: "choose", card: { kind: "router_item", itemId: 31 }, optionIndex: 1 },
    ]);
    const report: RouterReportItem = {
      id: 32,
      kind: "report",
      status: "unread",
      pmId: 1,
      projectId: null,
      conversationId: 1,
      summary: "登录页做完了",
      links: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const r = renderRouterItem(report, null, { kind: "pending" }, chat);
    expect(callbackButtons(r)).toEqual([]);
    expect(buttons(r).map(textOf)).toEqual(["打开项目群"]);
    expect(allText(r)).toContain("登录页做完了");
  });
});

describe("卡片体积", () => {
  const bytes = (c: FeishuCardJson) => Buffer.byteLength(JSON.stringify(c));
  const longText = "请看方案对比：\n" + "长文\"内容\\".repeat(4_000) + "\n最后一句";
  const options = Array.from({ length: ASK_MAX_OPTIONS }, (_, i) => `${i}`.padEnd(ASK_MAX_OPTION_CHARS, "选"));
  const ask: AskMeta = { needsUser: true, options, recommended: options[3]! };
  const msg = message(41, longText, ask);
  const answered = {
    kind: "answered" as const,
    chosenOption: "".padEnd(MAX_DECISION_CHOICE_CHARS, "定"),
    note: "".padEnd(MAX_DECISION_NOTE_CHARS, "注"),
    byName: "张三",
  };

  it("正文超长的提问卡扣掉按钮和定案说明后不超过 FEISHU_CARD_MAX_BYTES，按钮一个不少，写明去网页看全文", () => {
    for (const state of [{ kind: "pending" as const }, answered, { kind: "closed" as const }]) {
      const c = renderAskCard(msg, ask, state);
      expect(bytes(c)).toBeLessThanOrEqual(FEISHU_CARD_MAX_BYTES);
      expect(allText(c)).toContain("去网页看");
      expect(JSON.stringify(c.body.elements[0])).toContain("请看方案对比");
    }
    expect(callbackButtons(renderAskCard(msg, ask, { kind: "pending" }))).toHaveLength(ASK_MAX_OPTIONS);
  });

  it("总助单聊里引用超长提问卡的拍板项也不超过 FEISHU_CARD_MAX_BYTES，打开项目群按钮还在", () => {
    const item: RouterDecisionItem = {
      id: 51, kind: "decision", status: "pending", pmId: 1, projectId: null, conversationId: 1,
      question: "选哪个？", context: "", options: [], askMessageId: 41, resolution: null, createdAt: 1, updatedAt: 1,
    };
    for (const state of [{ kind: "pending" as const }, answered]) {
      const c = renderRouterItem(item, { message: msg, meta: ask }, state, "oc_pm1" as FeishuChatId);
      expect(bytes(c)).toBeLessThanOrEqual(FEISHU_CARD_MAX_BYTES);
      expect(buttons(c).map(textOf)).toContain("打开项目群");
    }
  });

  it("没超的正文原样放进卡片，不加提示", () => {
    const short = message(42, "短问题", ask);
    expect(renderAskCard(short, ask, { kind: "pending" }).body.elements[0]).toMatchObject({ tag: "markdown", content: "短问题" });
    expect(allText(renderAskCard(short, ask, { kind: "pending" }))).not.toContain("去网页看");
  });
});

describe("renderReplyCard", () => {
  it("streaming 为 true 时开流式模式，正文组件的 element_id 是 FEISHU_STREAM_ELEMENT_ID", () => {
    const c = renderReplyCard({ conversationId: 5, text: "你好\n世界", streaming: true, withStop: true });
    expect(c.config.streaming_mode).toBe(true);
    expect(c.config.streaming_config).toBeDefined();
    expect(walk(c).find((el) => el.element_id === FEISHU_STREAM_ELEMENT_ID)).toMatchObject({ tag: "markdown", content: "你好\n世界" });
    expect((c.config.summary as { content: string }).content).toBe("你好");
    expect(renderReplyCard({ conversationId: 5, text: "x", streaming: false, withStop: false }).config.streaming_mode).toBe(false);
  });

  it("withStop 时有停止按钮，按钮值解码为这个对话的 stop", () => {
    const c = renderReplyCard({ conversationId: 5, text: "x", streaming: true, withStop: true });
    const stop = buttons(c).find((b) => b.element_id === FEISHU_STOP_ELEMENT_ID)!;
    expect(valueOf(stop)).toEqual({ kind: "stop", conversationId: 5 });
    expect(buttons(renderReplyCard({ conversationId: 5, text: "x", streaming: false, withStop: false }))).toEqual([]);
  });
});

const defaultCatalogs = AGENT_VENDORS.map((vendor) => ({ ...bundledModelCatalog(vendor), availability: "available" as const }));

describe("renderChatPolicyCard（群设置卡：模型与思考程度、唤醒方式、群成员权限三大独立分区）", () => {
  const policy = (patch: Partial<Parameters<typeof renderChatPolicyCard>[0]> = {}) =>
    renderChatPolicyCard({
      pmId: 2,
      agent: { vendor: "claude", model: null, effort: null },
      catalogs: defaultCatalogs,
      triggerMode: "auto",
      guestTier: "chat_only",
      mentionOnlyForced: false,
      ...patch,
    });
  /** 卡片顶层元素按分割线切成几组。 */
  const groups = (card: FeishuCardJson): El[][] => {
    const out: El[][] = [[]];
    for (const el of card.body.elements) {
      if (el.tag === "hr") out.push([]);
      else out.at(-1)!.push(el);
    }
    return out;
  };
  const groupCard = (els: El[]): FeishuCardJson => ({ schema: "2.0", config: {}, body: { elements: els } });

  it("标题是“群设置”；按 hr 分成三大模块（模型与思考程度、唤醒方式、群成员权限）与页脚，下拉和按钮各司其职", () => {
    const c = policy();
    expect(JSON.stringify(c.header)).toContain("群设置");
    const [models, wake, members] = groups(c);
    expect(groups(c).length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(models)).toContain("模型与思考程度");
    expect(JSON.stringify(models)).not.toContain("唤醒方式");
    expect(JSON.stringify(wake)).toContain("唤醒方式");
    expect(JSON.stringify(wake)).not.toContain("群成员权限");
    expect(JSON.stringify(members)).toContain("群成员权限");
    const modelSelects = selects(groupCard(models!));
    expect(modelSelects.map(valueOf)).toEqual([
      { kind: "set_pm_model", pmId: 2, field: "vendor" },
      { kind: "set_pm_model", pmId: 2, field: "model" },
      { kind: "set_pm_model", pmId: 2, field: "effort" },
    ]);
    expect(modelSelects.map((s) => s.initial_option)).toEqual(["claude", FEISHU_DEFAULT_OPTION, FEISHU_DEFAULT_OPTION]);
    const wakeValues = callbackButtons(groupCard(wake!)).map(valueOf);
    const tierValues = callbackButtons(groupCard(members!)).map(valueOf);
    expect(wakeValues).toEqual([
      { kind: "set_policy", pmId: 2, triggerMode: "auto" },
      { kind: "set_policy", pmId: 2, triggerMode: "mention_only" },
    ]);
    expect(tierValues).toEqual([
      { kind: "set_policy", pmId: 2, guestTier: "observer" },
      { kind: "set_policy", pmId: 2, guestTier: "chat_only" },
      { kind: "set_policy", pmId: 2, guestTier: "collaborator" },
    ]);
  });

  it("模型不支持调思考程度时不画思考程度下拉，第一区写明原因", () => {
    const c = policy({ agent: { vendor: "cursor", model: "composer-2.5", effort: null } });
    const [models] = groups(c);
    expect(selects(groupCard(models!)).map(valueOf)).toEqual([
      { kind: "set_pm_model", pmId: 2, field: "vendor" },
      { kind: "set_pm_model", pmId: 2, field: "model" },
    ]);
    expect(JSON.stringify(models)).toContain("思考程度");
    expect(JSON.stringify(models)).toContain("不支持");
  });

  it("三档各有一句直白说明：协作者能发文件、点拍板和停止；仅对话不收文件；只读只旁听", () => {
    const members = JSON.stringify(groups(policy())[2]);
    expect(members).toMatch(/协作者[^"]*可对话、发文件、点拍板卡与停止/);
    expect(members).toMatch(/仅对话[^"]*可 @机器人 对话，不收文件、不能点拍板卡与停止/);
    expect(members).toMatch(/只读[^"]*只旁听，@机器人 也不唤醒/);
  });

  it("当前生效的那项按钮是 primary 且带 ✓，别的是 default、不带 ✓；当前项不禁用", () => {
    const c = policy({ triggerMode: "mention_only", guestTier: "collaborator" });
    const bs = callbackButtons(c);
    const chosen = bs.filter((b) => b.type === "primary");
    expect(chosen.map(valueOf)).toEqual([
      { kind: "set_policy", pmId: 2, triggerMode: "mention_only" },
      { kind: "set_policy", pmId: 2, guestTier: "collaborator" },
    ]);
    for (const b of chosen) expect(textOf(b).startsWith("✓")).toBe(true);
    for (const b of bs.filter((x) => x.type !== "primary")) {
      expect(b.type).toBe("default");
      expect(textOf(b)).not.toContain("✓");
    }
    expect(bs.some((b) => b.disabled === true)).toBe(false);
  });

  it("每组写明当前生效的是哪一项", () => {
    const [models, wake, members] = groups(
      policy({ agent: { vendor: "codex", model: "gpt-6-luna", effort: "high" }, triggerMode: "mention_only", guestTier: "observer" }),
    );
    expect(JSON.stringify(models)).toContain("Codex");
    expect(JSON.stringify(models)).toContain("GPT-6-Luna");
    expect(JSON.stringify(wake)).toMatch(/当前[^"]*仅 @ 唤醒/);
    expect(JSON.stringify(members)).toMatch(/当前[^"]*只读/);
  });

  it("卡底提示随时发 /群设置 叫出这张卡，只有主人能改", () => {
    const text = allText(policy());
    expect(text).toContain("/群设置");
    expect(text).toContain("只有主人能改");
  });

  it("mentionOnlyForced 时不给切回 auto，按仅 @ 唤醒画", () => {
    const c = policy({ mentionOnlyForced: true });
    const values = callbackButtons(c).map(valueOf);
    expect(values).not.toContainEqual({ kind: "set_policy", pmId: 2, triggerMode: "auto" });
    expect(values).toContainEqual({ kind: "set_policy", pmId: 2, triggerMode: "mention_only" });
    expect(callbackButtons(c).find((b) => b.type === "primary" && valueOf(b)?.kind === "set_policy" && "triggerMode" in valueOf(b)!)).toBeDefined();
  });
});

describe("renderRouterSettingsCard（总助单聊模型设置卡）", () => {
  it("Auto 时只有厂商下拉（选中 -auto），写明自动选用的快模型与斜杠呼出说明", () => {
    const c = renderRouterSettingsCard({ settings: defaultRouterSettings(), catalogs: defaultCatalogs });
    expect(JSON.stringify(c.header)).toContain("总助设置");
    const ss = selects(c);
    expect(ss.map(valueOf)).toEqual([{ kind: "set_router_model", field: "vendor" }]);
    expect(ss[0]!.initial_option).toBe(FEISHU_AUTO_OPTION);
    expect(allText(c)).toContain("Auto");
    expect(allText(c)).toContain("/设置");
  });

  it("指定厂商时画出厂商、模型、思考程度三个下拉；单档位模型隐藏思考程度下拉并说明原因", () => {
    const explicit = renderRouterSettingsCard({
      settings: { vendor: "codex", model: "gpt-6-luna", effort: "high", updatedAt: 1 },
      catalogs: defaultCatalogs,
    });
    expect(selects(explicit).map(valueOf)).toEqual([
      { kind: "set_router_model", field: "vendor" },
      { kind: "set_router_model", field: "model" },
      { kind: "set_router_model", field: "effort" },
    ]);
    expect(selects(explicit).map((s) => s.initial_option)).toEqual(["codex", "gpt-6-luna", "high"]);

    const fixed = renderRouterSettingsCard({
      settings: { vendor: "cursor", model: "gemini-3.8-flash", effort: "medium", updatedAt: 1 },
      catalogs: defaultCatalogs,
    });
    expect(selects(fixed).map(valueOf)).toEqual([
      { kind: "set_router_model", field: "vendor" },
      { kind: "set_router_model", field: "model" },
    ]);
    expect(allText(fixed)).toContain("不支持");
  });
});

describe("renderMeshApprovalCard", () => {
  const fp = "a".repeat(64) as DeviceFingerprint;
  const baseApproval = {
    requestId: "33333333-3333-4333-8333-333333333333",
    device: { id: "33333333-3333-4333-8333-333333333333", name: "家用机", platform: "win32", fingerprint: fp },
    requestedAt: 1000,
    expiresAt: 601000,
    sas: null,
  };

  it("还没核对时显示请求加入和核对按钮；出核对码后显示 3+3 位码与一致 / 不一致；完成后去掉按钮", () => {
    const initial = renderMeshApprovalCard({ kind: "pending", approval: baseApproval });
    expect(allText(initial)).toContain("家用机");
    expect(allText(initial)).toContain("Windows");
    expect(callbackButtons(initial).map(valueOf)).toEqual([
      { kind: "mesh_approval", step: "begin", requestId: baseApproval.requestId },
    ]);

    const withSas = renderMeshApprovalCard({ kind: "pending", approval: { ...baseApproval, sas: "042917" } });
    expect(allText(withSas)).toContain("042 917");
    expect(callbackButtons(withSas).map(valueOf)).toEqual([
      { kind: "mesh_approval", step: "match", requestId: baseApproval.requestId },
      { kind: "mesh_approval", step: "mismatch", requestId: baseApproval.requestId },
    ]);

    const done = renderMeshApprovalCard({ kind: "approved", deviceName: "家用机" });
    expect(buttons(done)).toEqual([]);
    expect(allText(done)).toContain("已加入");
  });
});

describe("卡片正文里的本机图片", () => {
  it("提问卡和简报卡的正文不带本机图片语法，飞书不会当成图片编号拒收", () => {
    const ask: AskMeta = { needsUser: true, options: ["要", "不要"] };
    const askCard = renderAskCard(message(31, "看图：![截图](/tmp/a.png)", ask), ask, { kind: "pending" });
    expect(allText(askCard)).not.toContain("](/tmp");
    expect(allText(askCard)).toContain("截图");
    const report = { id: 1, pmId: 1, kind: "report", summary: "![截图](/tmp/a.png) 做完了", status: "pending", createdAt: 1, updatedAt: 1 } as unknown as RouterReportItem;
    expect(allText(renderRouterItem(report, null, { kind: "pending" }, null))).not.toContain("](/tmp");
  });
});
