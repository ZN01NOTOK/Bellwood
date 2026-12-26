// 同源三合一拍板动作（decision-actions.ts）单元测试：
// 覆盖 router_item 与 gate 两种来源的一键纯点选、点选+补充备注、纯文字自定义答复与空输入拦截。
import { describe, expect, it, vi } from "vitest";
import type { PendingDecision, ResolveRouterItemResponse, RouterDecisionItem, TaskGraph, TaskNode } from "../shared/index.ts";
import type { HubClient } from "./client.ts";
import { appRequest, askRequest, cleanOptionLabel, decisionRequest, recommendedIndexOf, sandboxRequest } from "./decision-actions.ts";

function makeRouterDecision(over: Partial<PendingDecision> = {}): PendingDecision {
  return {
    key: "item:local:42",
    deviceId: "local",
    pmId: 1,
    pmName: "小林",
    projectId: 10,
    projectName: "agent-hub",
    conversationId: 1,
    question: "用哪种缓存策略？",
    context: "需要兼顾多设备同步",
    options: ["(Recommended) WeakMap 按引用缓存", "LRU 定时过期"],
    askMessageId: 100,
    createdAt: 1_000,
    updatedAt: 1_000,
    source: { kind: "router_item", itemId: 42 },
    ...over,
  };
}

function makeGateDecision(over: Partial<PendingDecision> = {}): PendingDecision {
  return {
    key: "gate:local:7:pick-db",
    deviceId: "local",
    pmId: 2,
    pmName: "阿青",
    projectId: 20,
    projectName: "core-db",
    conversationId: 2,
    question: "是否开启 WAL 模式？",
    context: "下游 2 个节点等此门禁解锁",
    options: ["开启 WAL", "保持默认"],
    askMessageId: 200,
    createdAt: 2_000,
    updatedAt: 2_000,
    source: {
      kind: "gate",
      graphId: 7,
      graphTitle: "存储升级",
      nodeKey: "pick-db",
      nodeTitle: "确认 WAL",
      blockedNodeCount: 2,
      nextNodeTitles: ["迁移脚本", "压测"],
      checkpoint: false,
      recommended: "开启 WAL",
    },
    ...over,
  };
}

describe("recommendedIndexOf 与 cleanOptionLabel", () => {
  it("gate 来源优先认 source.recommended，router_item 认 (Recommended) / （推荐）前缀并剥离显示标签", () => {
    const gate = makeGateDecision();
    expect(recommendedIndexOf(gate)).toBe(0);
    expect(cleanOptionLabel("开启 WAL")).toBe("开启 WAL");

    const item = makeRouterDecision();
    expect(recommendedIndexOf(item)).toBe(0);
    expect(cleanOptionLabel(item.options[0]!)).toBe("WeakMap 按引用缓存");
    expect(cleanOptionLabel("（推荐）直接上线")).toBe("直接上线");

    const plain = makeRouterDecision({ options: ["方案一", "方案二"] });
    expect(recommendedIndexOf(plain)).toBeNull();
  });
});

type Send = NonNullable<ReturnType<typeof decisionRequest>>;
const clientOf = () => ({ postResolveRouterItem: vi.fn<HubClient["postResolveRouterItem"]>(), postTaskGraphDecide: vi.fn<HubClient["postTaskGraphDecide"]>() });
const resolved = (clientId: string, over: Partial<RouterDecisionItem> = {}): ResolveRouterItemResponse => ({
  item: {
    id: 42, kind: "decision", status: "resolved", pmId: 1, projectId: 10, conversationId: 1, question: "", context: "", options: [], askMessageId: 100, createdAt: 1, updatedAt: 1,
    resolution: { chosenIndex: 1, chosenOption: "LRU 定时过期", note: "", actor: "router", resolvedAt: 1, clientId }, ...over,
  },
});
const graphOf = (node: Partial<TaskNode> | null, id = 7) => ({ graph: { id, nodes: node === null ? [] : [{ key: "pick-db", ...node }] } as unknown as TaskGraph, messageId: 401 });

describe("decisionRequest：三合一拍板提交", () => {
  it.each([
    ["一键点选，空备注不传", 1, "   ", { optionIndex: 1 }],
    ["点选加备注", 0, "  加上容量上限守卫  ", { optionIndex: 0, note: "加上容量上限守卫" }],
    ["纯文字答复", null, "先缓一缓，等压测结果", { optionIndex: null, note: "先缓一缓，等压测结果" }],
  ])("router_item：%s", async (_name, optionIndex, note, body) => {
    const client = clientOf();
    client.postResolveRouterItem.mockResolvedValue(resolved("cid"));
    await decisionRequest(client, makeRouterDecision(), { optionIndex, note })!.send("cid");
    expect(client.postResolveRouterItem).toHaveBeenCalledExactlyOnceWith(42, { clientId: "cid", ...body });
    expect(client.postTaskGraphDecide).not.toHaveBeenCalled();
  });

  it.each([
    ["点选（保留原始选项文本）加备注", 0, "同步加上 busy_timeout", { choice: "开启 WAL", note: "同步加上 busy_timeout" }],
    ["纯文字意见", null, "先只读压测一轮", { choice: null, note: "先只读压测一轮" }],
  ])("gate：%s", async (_name, optionIndex, note, body) => {
    const client = clientOf();
    client.postTaskGraphDecide.mockResolvedValue(graphOf(null));
    await decisionRequest(client, makeGateDecision(), { optionIndex, note })!.send("cid");
    expect(client.postTaskGraphDecide).toHaveBeenCalledExactlyOnceWith(7, "pick-db", { clientId: "cid", askMessageId: 200, ...body });
    expect(client.postResolveRouterItem).not.toHaveBeenCalled();
  });

  it("既没选方案也没填文字、或下标越界时没有可发的请求", () => {
    expect(decisionRequest(clientOf(), makeRouterDecision(), { optionIndex: null, note: "   " })).toBeNull();
    expect(decisionRequest(clientOf(), makeRouterDecision(), { optionIndex: 9, note: "" })).toBeNull();
  });
});

describe("only an answer that names this very request counts as proof", () => {
  const receiptOf = (response: ResolveRouterItemResponse) => {
    const client = clientOf();
    client.postResolveRouterItem.mockResolvedValue(response);
    return (decisionRequest(client, makeRouterDecision(), { optionIndex: 1, note: "" }) as Send).send("mine");
  };

  it("takes the recorded option of its own request", async () => {
    expect(await receiptOf(resolved("mine"))).toEqual({ chosenOption: "LRU 定时过期", note: "" });
  });

  it.each([
    ["another request", resolved("theirs")],
    ["another card", resolved("mine", { id: 43 })],
    ["a card that still waits", resolved("mine", { status: "pending", resolution: null })],
    ["an answer without a card", {} as ResolveRouterItemResponse],
  ])("does not take %s", async (_name, response) => {
    expect(await receiptOf(response)).toBeNull();
  });

  it.each([
    ["moved on", graphOf({ status: "running", waitingFor: null }), true],
    ["asks something new", graphOf({ status: "waiting", waitingFor: "user", gateAskMessageId: 201 }), true],
    ["still asks the same", graphOf({ status: "waiting", waitingFor: "user", gateAskMessageId: 200 }), false],
    ["is another graph", graphOf(null, 8), false],
  ])("for a step that %s", async (_name, response, proves) => {
    const client = clientOf();
    client.postTaskGraphDecide.mockResolvedValue(response);
    expect(await decisionRequest(client, makeGateDecision(), { optionIndex: 0, note: "" })!.send("mine") !== null).toBe(proves);
  });

  it("knows that a note alone sends a checkpoint back", () => {
    const client = { ...clientOf(), postAnswerAsk: vi.fn<HubClient["postAnswerAsk"]>() };
    expect(askRequest(client, { messageId: 3, gateRef: { graphId: 7, nodeKey: "a", checkpoint: true } }, null, " Not yet ").expects).toEqual({ chosenOption: "打回", note: "Not yet" });
    expect(askRequest(client, { messageId: 3 }, null, "Not yet").expects).toEqual({ chosenOption: null, note: "Not yet" });
  });

  it.each([
    ["its own decision", { id: 5, status: "approved", decisionClientId: "mine" }, true],
    ["another decision", { id: 5, status: "approved", decisionClientId: "theirs" }, false],
    ["another approval", { id: 6, status: "approved", decisionClientId: "mine" }, false],
  ])("for an approval with %s", async (_name, approval, proves) => {
    const sandbox = vi.fn().mockResolvedValue({ approval });
    const app = vi.fn().mockResolvedValue({ approval });
    expect(await sandboxRequest({ postDecideSandboxApproval: sandbox }, 5, "approve").send("mine")).toEqual(proves ? { chosenOption: "Approved", note: "" } : null);
    expect(await appRequest({ postDecideAppApproval: app }, 5, "allow").send("mine")).toEqual(proves ? { chosenOption: "Allowed for this run", note: "" } : null);
    expect(sandbox).toHaveBeenCalledExactlyOnceWith(5, { decision: "approve", clientId: "mine" });
    expect(app).toHaveBeenCalledExactlyOnceWith(5, { decision: "allow", clientId: "mine" });
  });
});
