import { openSideChatsOfPm, partitionActiveWorkers } from "./side-chat-selectors.ts";
import { EMPTY_SHARED_REFS, memoryAuditViewOf, memoryTreeNodesOf, roleSharedRefsOf } from "./memory-model.ts";
import { partitionWorkerRoles, recentWorkerStatusView, roleMetaSummary, roleScorecardInlineSummary } from "./worker-roles-model.ts";
import { projectFileRowsOf, projectFilePreviewOf, breadcrumbSegmentsOf } from "./project-files-model.ts";
import { graphDeliveryOf, graphSlotQueueOf } from "./work-status.ts";
// 网页 selector 的缓存守卫：按“跑了一个月”的规模（300 个 Worker、3 万条消息）算，重算要快，输入没变要返回同一个引用，
// 相关数据变了要跟着变。规矩见 AGENTS.md“缓存和状态快照”那一条。
import { describe, expect, it } from "vitest";
import {
  AGENT_VENDORS,
  DEFAULT_AGENT_VENDOR,
  MAX_REWOUND_PENDING_KEYS,
  PM_CAPABILITY_INVENTORY_MAX_ITEMS,
  parseLocalDay,
  vendorSupportsCapabilityIsolation,
  workerEventOf,
  workerLineSummaries,
  MAX_CONVERSATION_LOOKUP_STATES,
  type CapabilityGroup,
  type CapabilityInventory,
  type CapabilityItem,
  type MemoryTreeItem,
  type Message,
  type PersonaChangeId,
  type ProjectDirPage,
  type RouterCommandRecord,
  type RouterItem,
  type SessionState,
  type TaskGraph,
  type TaskNode,
  type UpdateStatus,
} from "../shared/index.ts";
import { runningWorkerCount, totalRunningWorkers, waitingConversations } from "../shared/reminders.ts";
import { capabilityProjectOptions, capabilitySections, capabilityTotals, filterCapabilitySections, patchedView } from "./capabilities-model.ts";
import { revertedChangeIds } from "./components/Messages.tsx";
import { filterProjectList, projectListOf } from "./project-list.ts";
import { quotaMeterOf, railComputersOf, type RailComputerInput } from "./rail-model.ts";
import { buildPendingRouterTurns } from "./router-commands.ts";
import { fleetRouterStream, mergeRouterStream, routerStreamOf, routerTurnsOf, type RouterStreamDeviceInput } from "./router-stream.ts";
import { sidebarOf } from "./sidebar.ts";
import { LOCAL_DEVICE, placeholderSelf, type DeviceView } from "./devices.ts";
import {
  activeGraphsOf,
  deviceRouterView,
  fleetRouterView,
  groupMessages,
  hasFetchedQuotaSession,
  listConversations,
  pendingDecisionsOf,
  previewText,
  quotaResetTimes,
  quotaUsage,
  unboundWorkersOf,
  workerOutcomesOf,
  workersOf,
} from "./selectors.ts";
import { applyChange, initialState, reducer, type ConversationView, type HubState } from "./state.ts";
import { turnProgress } from "./turn-progress.ts";
import { downloadOfferOf, updateReminderOf } from "./update-model.ts";
import { describeResourcesSummary, partitionHeldResources } from "./resources-model.ts";
import { activeFrontierStepsOf, causalSetsOf, graphFlowOf, overviewGeometryOf } from "./graph-flow.ts";
import { activeWorkOf, completedDaysOf } from "./work-panel-model.ts";
import { changeOf, makeCapabilitiesView, makeConversation, makeMessage, makePm, makeProject, makeSession, makeSystemMessage, makeToolMessage, makeUserMessage, makeWorkerLine, makeWorkerRoleView, messageChange, sessionChange } from "./test-utils.ts";

const WORKERS = 300;
const MESSAGES_PER_WORKER = 100;
const PM_CONVERSATION = 1;
const workerConversationOf = (i: number) => 1_000 + i;
const workerSessionOf = (i: number) => 10_000 + i;

/** 一个项目经理派过 300 个 Worker（都收工了），每个 Worker 的对话里 100 条消息，加上项目经理对话最近 200 行：约 3 万条。 */
function monthState(): HubState {
  let id = 1;
  const conversations: Record<number, ConversationView> = {};
  const lines: Message[] = [];
  const sessions: SessionState[] = [];
  for (let i = 0; i < WORKERS; i++) {
    const workerConversationId = workerConversationOf(i);
    for (const event of ["started", "report", "ended"] as const) {
      lines.push(makeWorkerLine({ id: id++, conversationId: PM_CONVERSATION, line: { workerId: i, workerConversationId, title: `W${i}`, event } }));
    }
    const messages = Array.from({ length: MESSAGES_PER_WORKER }, (_, k) =>
      k % 3 === 0 ? makeToolMessage({ id: id++, conversationId: workerConversationId, sessionId: workerSessionOf(i) }) : makeMessage({ id: id++, conversationId: workerConversationId, sessionId: workerSessionOf(i) }),
    );
    conversations[workerConversationId] = {
      conversation: makeConversation({ id: workerConversationId, kind: "worker", pmId: 1, title: `W${i}` }),
      messages,
      hasMore: false,
    };
    sessions.push(makeSession({ sessionId: workerSessionOf(i), conversationId: workerConversationId, status: "ended" }));
  }
  conversations[PM_CONVERSATION] = { conversation: makeConversation({ id: PM_CONVERSATION }), messages: lines.slice(-200), hasMore: true };
  return {
    ...initialState,
    phase: "ready",
    seq: 1,
    pms: [makePm({ id: 1, name: "项目经理" })],
    projects: [makeProject({ id: 1, pmId: 1, conversationId: PM_CONVERSATION })],
    conversations,
    sessions,
  };
}

const totalMessages = (state: HubState) => Object.values(state.conversations).reduce((n, v) => n + v.messages.length, 0);

/** 中位数，毫秒。 */
function medianMs(runs: number, fn: () => void): number {
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    fn();
    samples.push(performance.now() - t);
  }
  return samples.sort((a, b) => a - b)[Math.floor(runs / 2)]!;
}

describe("selector 缓存：300 个 Worker、3 万条消息", () => {
  it("规模对得上", () => {
    const state = monthState();
    expect(totalMessages(state)).toBeGreaterThanOrEqual(30_000);
    expect(workersOf(state, 1)).toHaveLength(WORKERS);
  });

  it("每来一条新消息都要重算：workersOf、listConversations 中位数都在几毫秒以内（实测约 0.06 ms，留了余量防 CI 抖动）", () => {
    let state = monthState();
    let seq = state.seq;
    const next = () => {
      const i = seq % WORKERS;
      state = applyChange(state, messageChange(++seq, "message.created", makeMessage({ id: 1_000_000 + seq, conversationId: workerConversationOf(i), sessionId: workerSessionOf(i) })));
      return state;
    };
    expect(medianMs(21, () => void workersOf(next(), 1))).toBeLessThan(10);
    expect(medianMs(21, () => void listConversations(next()))).toBeLessThan(10);
    expect(medianMs(21, () => void quotaUsage(next(), 0))).toBeLessThan(10);
  });

  it("同一份 state 重复调用返回同一个数组（子组件按引用比较不会被击穿）", () => {
    const state = monthState();
    expect(workersOf(state, 1)).toBe(workersOf(state, 1));
    expect(listConversations(state)).toBe(listConversations(state));
    expect(quotaUsage(state, 0)).toBe(quotaUsage(state, 0));
  });

  it("无关的变化（连接状态、待发消息）不换引用", () => {
    const state = monthState();
    const workers = workersOf(state, 1);
    const entries = listConversations(state);
    const quota = quotaUsage(state, 0);
    const after = reducer(reducer(state, { type: "connection", status: "reconnecting" }), {
      type: "pendingAdd",
      pending: { clientId: "c1", conversationId: PM_CONVERSATION, pmId: 1, text: "hi", attachments: [], phase: "sending", createdAt: 1 },
    });
    expect(workersOf(after, 1)).toBe(workers);
    expect(listConversations(after)).toBe(entries);
    expect(quotaUsage(after, 0)).toBe(quota);
  });

  it("会话状态变了：workersOf 跟着变（缓存按 sessions 失效）", () => {
    const state = monthState();
    const before = workersOf(state, 1).find((w) => w.conversationId === workerConversationOf(7))!;
    expect(before.activity).toBe("idle");
    const after = applyChange(state, sessionChange(state.seq + 1, makeSession({ sessionId: workerSessionOf(7), conversationId: workerConversationOf(7), status: "ended", activity: "working" })));
    expect(workersOf(after, 1).find((w) => w.conversationId === workerConversationOf(7))!.activity).toBe("working");
  });

  it("新派的 Worker 进来、项目经理改名：workersOf、listConversations 跟着变（缓存按 conversations、pms 失效）", () => {
    const state = monthState();
    const newWorker = 9_999;
    const withWorker = applyChange(state, changeOf(state.seq + 1, "conversation.created", { conversation: makeConversation({ id: newWorker, kind: "worker", pmId: 1, title: "新活" }) }));
    const workers = workersOf(withWorker, 1);
    expect(workers).toHaveLength(WORKERS + 1);
    expect(workers[0]).toMatchObject({ conversationId: newWorker, ended: false });
    const renamed = applyChange(withWorker, changeOf(withWorker.seq + 1, "pm.updated", { pm: makePm({ id: 1, name: "改了名" }) }));
    expect(listConversations(renamed)[0]!.name).toBe("改了名");
  });

  it("worker.ended：立即把侧聊移出 activeWorkOf / openSideChatsOfPm，无关 PM 的 workersOf 引用不变，后续 session.status ended 不击穿引用", () => {
    let state = monthState();
    const pm2 = makePm({ id: 2, name: "其他经理" });
    const sideChatConv = 9_500;
    const pm2WorkerConv = 9_600;
    state = {
      ...state,
      pms: [...state.pms, pm2],
      conversations: {
        ...state.conversations,
        [sideChatConv]: {
          conversation: makeConversation({ id: sideChatConv, kind: "worker", pmId: 1, title: "讨论侧聊" }),
          messages: [],
          hasMore: false,
          workerId: 950,
          workerKind: "side_chat",
        },
        [pm2WorkerConv]: {
          conversation: makeConversation({ id: pm2WorkerConv, kind: "worker", pmId: 2, title: "PM2 Worker" }),
          messages: [],
          hasMore: false,
          workerId: 960,
        },
      },
      sessions: [
        ...state.sessions,
        makeSession({ sessionId: 95_000, conversationId: sideChatConv, pmId: 1, status: "running", activity: "idle" }),
        makeSession({ sessionId: 96_000, conversationId: pm2WorkerConv, pmId: 2, status: "running", activity: "idle" }),
      ],
    };

    const pm1WorkersBefore = workersOf(state, 1);
    const pm2WorkersBefore = workersOf(state, 2);
    expect(openSideChatsOfPm(state, 1).map((w) => w.conversationId)).toEqual([sideChatConv]);
    expect(activeWorkOf([], pm1WorkersBefore).count).toBe(1);

    const afterEnded = applyChange(state, changeOf(state.seq + 1, "worker.ended", { conversationId: sideChatConv, workerId: 950, pmId: 1, endedAt: 50_000 }));
    const pm1WorkersAfter = workersOf(afterEnded, 1);
    expect(pm1WorkersAfter).not.toBe(pm1WorkersBefore);
    expect(openSideChatsOfPm(afterEnded, 1)).toEqual([]);
    expect(activeWorkOf([], pm1WorkersAfter).count).toBe(0);
    // Unrelated PM keeps exact same workersOf reference.
    expect(workersOf(afterEnded, 2)).toBe(pm2WorkersBefore);

    // Later async session.status ended does not break reference stability for either PM.
    const afterSessionEnded = applyChange(
      afterEnded,
      sessionChange(afterEnded.seq + 1, makeSession({ sessionId: 95_000, conversationId: sideChatConv, pmId: 1, status: "ended", activity: "idle" })),
    );
    expect(workersOf(afterSessionEnded, 1)).toBe(pm1WorkersAfter);
    expect(workersOf(afterSessionEnded, 2)).toBe(pm2WorkersBefore);
  });

  it("初始快照瘦身后的样子（Worker 对话不带消息、只挂最近一行的摘要，项目经理对话只带最近 20 条）：结果和全量一样，重算快，引用稳定", () => {
    const full = monthState();
    const conversations = Object.fromEntries(
      Object.entries(full.conversations).map(([id, view]) => {
        if (view.conversation.kind !== "worker") return [id, { ...view, messages: view.messages.slice(-20), hasMore: true }];
        const lines = full.conversations[PM_CONVERSATION]!.messages.filter((m) => workerEventOf(m)?.workerConversationId === view.conversation.id);
        const summary = workerLineSummaries(lines).get(view.conversation.id);
        return [id, { conversation: view.conversation, messages: [], hasMore: true, ...(summary ? { workerLine: summary } : {}) }];
      }),
    );
    let state: HubState = { ...full, conversations };
    expect(totalMessages(state)).toBe(20);
    expect(workersOf(state, 1)).toEqual(workersOf(full, 1));
    expect(workersOf(state, 1)).toBe(workersOf(state, 1));
    let seq = state.seq;
    const next = () => {
      state = applyChange(state, messageChange(++seq, "message.created", makeMessage({ id: 1_000_000 + seq, conversationId: PM_CONVERSATION })));
      return state;
    };
    expect(medianMs(21, () => void workersOf(next(), 1))).toBeLessThan(10);
  });

  it("groupMessages：翻过页的长对话（3000 条、换了 30 次会话）也在几十毫秒以内（实测约 1.2 ms）；压着的消息排在分隔线后面", () => {
    let id = 1;
    const all: Message[] = [];
    for (let g = 0; g < 30; g++) {
      // 95～97 是写交接期间来的用户消息，已经归新会话；98 起是写交接那一轮
      for (let k = 0; k < 100; k++) {
        const held = k >= 95 && k <= 97;
        all.push(held ? makeUserMessage({ id: id++, sessionId: g + 2 }) : makeMessage({ id: id++, sessionId: g + 1, kind: k % 4 === 0 ? "tool" : "text" }));
      }
      const turnStartId = all.at(-2)!.id;
      all.push(makeSystemMessage({ id: id++, event: { event: "session.renewed", sessionId: g + 2, fromSessionId: g + 1, turnStartId } }));
    }
    expect(medianMs(7, () => void groupMessages([...all]))).toBeLessThan(50);
    const flat = groupMessages(all).items.flatMap((item) => (item.kind === "message" ? [item.message] : [...item.work, ...item.parts]));
    const first = flat.findIndex((m) => m.sender === "system");
    expect(flat.slice(first, first + 4).map((m) => [m.sender, m.sessionId])).toEqual([
      ["system", null],
      ["user", 2],
      ["user", 2],
      ["user", 2],
    ]);
  });

  it("revertedChangeIds：内容一样就返回同一个 Set（来一条新消息，每一轮的 TurnView 不会因为它重画）", () => {
    const revert = (id: number, revertOf: number) =>
      makeSystemMessage({ id, event: { event: "persona.changed", pmId: 1, personaChangeId: id as PersonaChangeId, revertOf: revertOf as PersonaChangeId } });
    const a = [revert(1, 100), makeMessage({ id: 2 })];
    const b = [...a, makeMessage({ id: 3 })];
    expect(revertedChangeIds(b)).toBe(revertedChangeIds(a));
    const c = [...b, revert(4, 101)];
    expect(revertedChangeIds(c)).not.toBe(revertedChangeIds(a));
    expect([...revertedChangeIds(c)].sort()).toEqual([100, 101]);
  });

  it("流式增量文字更新（session.status 只改 streamingText）：workersOf、listConversations、quotaUsage、quotaResetTimes 全部保持同一个引用", () => {
    let state = monthState();
    const pmSession = makeSession({
      sessionId: 99_999,
      conversationId: PM_CONVERSATION,
      pmId: 1,
      status: "running",
      activity: "working",
      step: { type: "text" },
      streamingText: "第一块",
    });
    state = applyChange(state, sessionChange(state.seq + 1, pmSession));
    const workersBefore = workersOf(state, 1);
    const entriesBefore = listConversations(state);
    const quotaBefore = quotaUsage(state, 0);
    const resetsBefore = quotaResetTimes(state);

    const next = applyChange(state, sessionChange(state.seq + 1, { ...pmSession, streamingText: "第一块第二块第三块" }));
    expect(workersOf(next, 1)).toBe(workersBefore);
    expect(listConversations(next)).toBe(entriesBefore);
    expect(quotaUsage(next, 0)).toBe(quotaBefore);
    expect(quotaResetTimes(next)).toBe(resetsBefore);

    // 无关 Worker status 更新（仅改 currentTool / lastEventAt）不重算 workersOf，也不穿透 quotaUsage / hasFetchedQuotaSession
    let rated = applyChange(
      state,
      sessionChange(
        state.seq + 1,
        makeSession({
          sessionId: 88_888,
          conversationId: PM_CONVERSATION,
          vendor: "claude",
          rateLimit: {
            status: "allowed",
            resetsAt: 2_000,
            windows: { five_hour: { utilization: 0.42, resetsAt: 2_000, status: "allowed" } },
          },
        }),
      ),
    );
    rated = applyChange(
      rated,
      sessionChange(
        rated.seq + 1,
        makeSession({
          sessionId: workerSessionOf(0),
          conversationId: workerConversationOf(0),
          status: "running",
          activity: "working",
        }),
      ),
    );
    const ratedWorkersBefore = workersOf(rated, 1);
    const ratedQuotaBefore = quotaUsage(rated, 1_500_000);
    const fetchedBefore = hasFetchedQuotaSession(rated);
    const workerNoise = applyChange(
      rated,
      sessionChange(
        rated.seq + 1,
        makeSession({
          sessionId: workerSessionOf(0),
          conversationId: workerConversationOf(0),
          status: "running",
          activity: "working",
          currentTool: "vitest",
          lastEventAt: 9_999,
        }),
      ),
    );
    expect(workersOf(workerNoise, 1)).toBe(ratedWorkersBefore);
    expect(quotaUsage(workerNoise, 1_500_000)).toBe(ratedQuotaBefore);
    expect(hasFetchedQuotaSession(workerNoise)).toBe(fetchedBefore);
    // 到 reset 时刻即时失效
    expect(quotaUsage(workerNoise, 2_000_000)).not.toBe(ratedQuotaBefore);
    expect(quotaUsage(workerNoise, 2_000_000)[0]?.windows[0]?.percent).toBe(0);

    // 真实时间戳窗口的 [minNowMs, maxNowMs) 边界：同一 now 命中快速缓存，跨过 REAL_EPOCH_SEC*1000 或 (resetsAt - maxSpanSec)*1000 即时失效
    const futureResetsAt = 1_700_000_000;
    const spanStartMs = (futureResetsAt - (5 * 60 * 60 + 3600)) * 1000;
    const realEpochMs = 1_000_000_000 * 1000;
    const farFutureState = applyChange(
      state,
      sessionChange(
        state.seq + 1,
        makeSession({
          sessionId: 77_777,
          conversationId: PM_CONVERSATION,
          vendor: "claude",
          rateLimit: {
            status: "allowed",
            resetsAt: futureResetsAt,
            windows: { five_hour: { utilization: 0.55, resetsAt: futureResetsAt, status: "allowed" } },
          },
        }),
      ),
    );
    const farNow = realEpochMs + 1_000;
    const rejectedFirst = quotaUsage(farFutureState, farNow);
    expect(rejectedFirst).toEqual([]);
    expect(quotaUsage(farFutureState, farNow)).toBe(rejectedFirst);
    const validAtSpanStart = quotaUsage(farFutureState, spanStartMs);
    expect(validAtSpanStart[0]?.windows[0]?.percent).toBe(55);
    expect(quotaUsage(farFutureState, spanStartMs)).toBe(validAtSpanStart);
    expect(quotaUsage(farFutureState, realEpochMs - 1)[0]?.windows[0]?.percent).toBe(55);
  });

  it("在跑的 Worker 个数：所有项目经理一次算完、按 conversations + sessions 缓存；“等你”按项目经理问个数不再每个对话扫一遍全部 Worker", () => {
    let state = monthState();
    for (let pm = 2; pm <= 15; pm++) {
      const conversationId = 100 + pm;
      state = {
        ...state,
        conversations: {
          ...state.conversations,
          [conversationId]: { conversation: makeConversation({ id: conversationId, pmId: pm }), messages: [makeMessage({ id: 2_000_000 + pm, conversationId })], hasMore: false },
        },
      };
    }
    expect(runningWorkerCount(state, 1)).toBe(0);
    const working = applyChange(state, sessionChange(state.seq + 1, makeSession({ sessionId: workerSessionOf(3), conversationId: workerConversationOf(3), status: "running", activity: "working" })));
    expect(runningWorkerCount(working, 1)).toBe(1);
    expect(totalRunningWorkers(working)).toBe(1);
    expect(runningWorkerCount(state, 1)).toBe(0);

    // 确定性守卫：数 conversations 被整表枚举了几次（不看墙钟）。14 个项目经理对话都有没看的回复，每个都会问一遍在跑个数
    let enumerations = 0;
    const counted = new Proxy(working.conversations, {
      ownKeys(target) {
        enumerations++;
        return Reflect.ownKeys(target);
      },
    });
    const probe = { ...working, conversations: counted };
    expect(waitingConversations(probe, {}).length).toBeGreaterThanOrEqual(14);
    // “等你”自己枚举 1 次 + 在跑个数缓存未命中时算 1 次；不缓存的话每个项目经理对话都再枚举一次（至少 15 次）
    expect(enumerations).toBeLessThanOrEqual(2);
    enumerations = 0;
    waitingConversations(probe, {});
    // 同一份 conversations + sessions 再问：在跑个数命中缓存，只剩“等你”自己的 1 次
    expect(enumerations).toBe(1);
    // 会话变了（新数组）才重算，且仍然只多一次
    enumerations = 0;
    waitingConversations({ ...probe, sessions: [...probe.sessions] }, {});
    expect(enumerations).toBe(2);
  });

  it("按需拉回来的对话并进状态：已有的不覆盖、没新东西时 conversations、sessions 引用不变；lookups 有上限", () => {
    const state = monthState();
    const existing = state.conversations[workerConversationOf(0)]!;
    const same = reducer(state, {
      type: "lookupDone",
      ids: [workerConversationOf(0)],
      lookup: { conversations: [{ conversation: existing.conversation, messages: [], hasMore: true }], sessions: [state.sessions[0]!] },
    });
    expect(same.conversations).toBe(state.conversations);
    expect(same.sessions).toBe(state.sessions);
    expect(same.conversations[workerConversationOf(0)]).toBe(existing);
    let lookups = state;
    for (let i = 0; i < MAX_CONVERSATION_LOOKUP_STATES * 2; i++) {
      lookups = reducer(lookups, { type: "lookupDone", ids: [500_000 + i], lookup: { conversations: [], sessions: [] } });
    }
    expect(Object.keys(lookups.lookups).length).toBeLessThanOrEqual(MAX_CONVERSATION_LOOKUP_STATES);
    expect(workersOf(reducer(state, { type: "lookupStart", ids: [42] }), 1)).toBe(workersOf(state, 1));
  });

  it("二次 Esc 回退：pendingRewind 不击穿 conversations/workers 缓存且 rewoundKeys 严格受上限约束；messageRewind 立即失效左栏预览并保持后续引用稳定", () => {
    let state = monthState();
    const workers = workersOf(state, 1);
    const entries = listConversations(state);
    for (let i = 0; i < MAX_REWOUND_PENDING_KEYS + 10; i++) {
      state = reducer(state, {
        type: "pendingAdd",
        pending: { clientId: `p${i}`, conversationId: PM_CONVERSATION, pmId: 1, text: `草稿 ${i}`, attachments: [], phase: "sending", createdAt: i },
      });
      state = reducer(state, { type: "pendingRewind", clientId: `p${i}` });
    }
    expect(state.rewoundKeys).toHaveLength(MAX_REWOUND_PENDING_KEYS);
    expect(workersOf(state, 1)).toBe(workers);
    expect(listConversations(state)).toBe(entries);

    const withStopped = applyChange(
      state,
      messageChange(state.seq + 1, "message.created", makeUserMessage({ id: 9_999_999, conversationId: PM_CONVERSATION, text: "刚暂停的话", status: "stopped" })),
    );
    expect(previewText(listConversations(withStopped)[0]!)).toBe("刚暂停的话");
    const rewound = reducer(withStopped, { type: "messageRewind", conversationId: PM_CONVERSATION, messageId: 9_999_999 });
    const nextEntries = listConversations(rewound);
    expect(previewText(nextEntries[0]!)).not.toBe("刚暂停的话");
    expect(listConversations(rewound)).toBe(nextEntries);
  });

  it("Router 跨设备视图（deviceRouterView / fleetRouterView）：300 Worker、3 万条消息下流式 session.status 与无关消息更新均保持 === 引用稳定且中位数 < 2 ms，router/task_graph/pm 变化立即失效", () => {
    const localBase = monthState();
    const localWithRouter: HubState = {
      ...localBase,
      router: {
        ...localBase.router,
        items: [
          {
            id: 1,
            kind: "decision",
            status: "pending",
            pmId: 1,
            projectId: 1,
            conversationId: PM_CONVERSATION,
            question: "本地拍板项",
            context: "上下文",
            options: ["A", "B"],
            askMessageId: null,
            resolution: null,
            createdAt: 10_000,
            updatedAt: 10_000,
          },
          {
            id: 2,
            kind: "report",
            status: "unread",
            pmId: 1,
            projectId: 1,
            conversationId: PM_CONVERSATION,
            summary: "本地阶段汇报",
            links: [],
            createdAt: 9_000,
            updatedAt: 9_000,
          },
        ],
      },
    };
    const remoteState: HubState = {
      ...initialState,
      phase: "ready",
      seq: 5,
      pms: [makePm({ id: 2, name: "远端 PM" })],
      projects: [makeProject({ id: 2, pmId: 2, conversationId: 2 })],
      conversations: {
        2: { conversation: makeConversation({ id: 2, pmId: 2, projectId: 2, title: "远端 PM" }), messages: [], hasMore: false },
      },
    };

    const makeDevices = (local: HubState) => [
      { id: "local-id", name: "Mac", self: true, online: true, state: local },
      { id: "tokyo-id", name: "Tokyo", self: false, online: true, state: remoteState },
    ];

    const firstDeviceView = deviceRouterView(localWithRouter, "local");
    expect(deviceRouterView(localWithRouter, "local")).toBe(firstDeviceView);

    const firstFleet = fleetRouterView(makeDevices(localWithRouter));
    expect(fleetRouterView(makeDevices(localWithRouter))).toBe(firstFleet);
    expect(firstFleet.decisions).toHaveLength(1);
    expect(firstFleet.summary.unreadReportCount).toBe(1);

    // 流式增量文字更新与 Worker 消息到达都不换 deviceRouterView / fleetRouterView 引用
    const pmSession = makeSession({
      sessionId: 88_888,
      conversationId: PM_CONVERSATION,
      pmId: 1,
      status: "running",
      activity: "working",
      step: { type: "text" },
      streamingText: "片段一",
    });
    let ticking = applyChange(localWithRouter, sessionChange(localWithRouter.seq + 1, pmSession));
    expect(deviceRouterView(ticking, "local")).toBe(firstDeviceView);
    expect(fleetRouterView(makeDevices(ticking))).toBe(firstFleet);

    let seq = ticking.seq;
    expect(
      medianMs(21, () => {
        ticking = applyChange(ticking, sessionChange(++seq, { ...pmSession, streamingText: `片段 ${seq}` }));
        fleetRouterView(makeDevices(ticking));
      }),
    ).toBeLessThan(2);
    expect(fleetRouterView(makeDevices(ticking))).toBe(firstFleet);

    // router.item.updated 后立即失效并算出新视图，再重复调用保持新引用稳定
    const resolved = applyChange(
      ticking,
      changeOf(++seq, "router.item.updated", {
        item: { ...(localWithRouter.router.items[0] as Extract<(typeof localWithRouter.router.items)[number], { kind: "decision" }>), status: "resolved" },
      }),
    );
    const afterResolve = fleetRouterView(makeDevices(resolved));
    expect(afterResolve).not.toBe(firstFleet);
    expect(afterResolve.decisions).toHaveLength(0);
    expect(fleetRouterView(makeDevices(resolved))).toBe(afterResolve);

    const withApproval = { ...resolved, pendingSandboxCards: [{ id: 3, conversationId: PM_CONVERSATION, text: "Inspect Calculator" }] };
    const afterApproval = fleetRouterView(makeDevices(withApproval));
    expect(afterApproval.summary.pendingCount).toBe(1);
    expect(fleetRouterView(makeDevices({ ...withApproval, seq: withApproval.seq + 1 }))).toBe(afterApproval);
    expect(fleetRouterView(makeDevices({ ...withApproval, pendingSandboxCards: [] })).summary.pendingCount).toBe(0);

    // 还没连上的远端设备（phase 不是 ready）不许击穿缓存：它的空视图每次都是同一份引用
    const withLoading = (local: HubState) => [...makeDevices(local), { id: "osaka-id", name: "Osaka", self: false, online: false, state: initialState }];
    const loadingFleet = fleetRouterView(withLoading(resolved));
    expect(fleetRouterView(withLoading(resolved))).toBe(loadingFleet);
  });

  it("Router 时间流（routerStreamOf / fleetRouterStream）：300 Worker、3 万条消息下连续 100 次流式更新返回同一个引用且中位数 < 2 ms；只变一条指令时别的条目对象不换", () => {
    const SELF_ID = "00000000-0000-4000-8000-000000000001";
    const TOKYO_ID = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
    const command = (id: number, over: Partial<RouterCommandRecord> = {}): RouterCommandRecord => ({
      id,
      clientId: `c-${id}`,
      inputText: `指令 ${id}`,
      vendor: DEFAULT_AGENT_VENDOR,
      model: null,
      effort: null,
      status: "dispatched",
      plan: { intent: "dispatch", reply: "", actions: [], track: "A" },
      dispatched: [{ deviceId: SELF_ID, deviceName: "Mac", pmId: 1, pmName: "项目经理", projectId: 1, projectName: "agent-hub", conversationId: PM_CONVERSATION, messageId: id, ok: true, op: "pm.forward" }],
      error: null,
      durationMs: 300,
      createdAt: 50_000 + id,
      updatedAt: 50_000 + id,
      ...over,
    });
    const report = (id: number, pmId: number, conversationId: number, createdAt: number): RouterItem => ({
      id,
      kind: "report",
      status: id % 2 === 0 ? "unread" : "archived",
      pmId,
      projectId: pmId,
      conversationId,
      summary: `里程碑 ${id}`,
      links: [],
      createdAt,
      updatedAt: createdAt,
    });
    const localBase = monthState();
    const local: HubState = {
      ...localBase,
      router: {
        ...localBase.router,
        // 近窗是从新到旧的：200 条指令、200 条简报（ROUTER_STREAM_LIVE_MAX）
        commands: Array.from({ length: 200 }, (_, i) => command(200 - i)),
        items: Array.from({ length: 200 }, (_, i) => report(200 - i, 1, PM_CONVERSATION, 40_000 + (200 - i))),
      },
    };
    const remote: HubState = {
      ...initialState,
      phase: "ready",
      seq: 5,
      pms: [makePm({ id: 2, name: "远端 PM" })],
      projects: [makeProject({ id: 2, pmId: 2, conversationId: 2, name: "tokyo-svc" })],
      conversations: { 2: { conversation: makeConversation({ id: 2, pmId: 2, projectId: 2, title: "远端 PM" }), messages: [], hasMore: false } },
      router: { ...initialState.router, items: Array.from({ length: 200 }, (_, i) => report(200 - i, 2, 2, 45_000 + (200 - i))) },
    };
    const devices = (l: HubState): RouterStreamDeviceInput[] => [
      { key: "", name: "Mac", self: true, online: true, link: "writable", state: l },
      { key: TOKYO_ID, name: "Tokyo", self: false, online: true, link: "writable", state: remote },
      // 还没连上的设备不许击穿缓存
      { key: "osaka-id", name: "Osaka", self: false, online: false, link: "lost", state: initialState },
    ];

    const firstDevice = routerStreamOf(local);
    expect(routerStreamOf(local)).toBe(firstDevice);
    const first = fleetRouterStream(devices(local), SELF_ID);
    expect(fleetRouterStream(devices(local), SELF_ID)).toBe(first);
    expect(first.turns).toHaveLength(200);
    expect(first.devices.map((d) => d.briefings.length)).toEqual([200, 200]);
    // 从旧到新；本机真实设备编号换成网页的设备键（""），去向行才点得进去
    expect(first.turns[0]!.createdAt).toBeLessThan(first.turns.at(-1)!.createdAt);
    expect(first.turns[0]!.destinations[0]).toMatchObject({ deviceKey: "", conversationId: PM_CONVERSATION, worker: false, name: "项目经理" });

    // 100 次流式更新（那台设备的 sessions 在变，router、pms、projects 四个引用都没变）
    const pmSession = makeSession({ sessionId: 88_889, conversationId: PM_CONVERSATION, pmId: 1, status: "running", activity: "working", step: { type: "text" }, streamingText: "片段" });
    let ticking = applyChange(local, sessionChange(local.seq + 1, pmSession));
    let seq = ticking.seq;
    const samples: number[] = [];
    for (let i = 0; i < 100; i++) {
      ticking = applyChange(ticking, sessionChange(++seq, { ...pmSession, streamingText: `片段 ${seq}` }));
      const t = performance.now();
      const got = fleetRouterStream(devices(ticking), SELF_ID);
      samples.push(performance.now() - t);
      expect(got).toBe(first);
    }
    expect(samples.sort((a, b) => a - b)[50]!).toBeLessThan(2);
    expect(routerStreamOf(ticking)).toBe(firstDevice);

    // 合并（3 个来源、600 条）也在同一条线以内
    const sources = [
      { entries: first.turns, loadedDownTo: null, hasMore: false },
      ...first.devices.map((d) => ({ entries: d.briefings, loadedDownTo: null, hasMore: false })),
    ];
    expect(medianMs(21, () => void mergeRouterStream(sources))).toBeLessThan(2);
    expect(mergeRouterStream(sources).entries).toHaveLength(600);

    // 一条指令从 planning 变成 answered：只有那一个回合的条目对象换了，别的回合、所有简报都还是原来的对象
    const changed = applyChange(ticking, changeOf(++seq, "router.command.updated", { command: command(100, { status: "answered", updatedAt: 99_999 }) }));
    const after = fleetRouterStream(devices(changed), SELF_ID);
    expect(after).not.toBe(first);
    expect(fleetRouterStream(devices(changed), SELF_ID)).toBe(after);
    const changedTurns = after.turns.filter((t, i) => t !== first.turns[i]);
    expect(changedTurns.map((t) => t.command?.id)).toEqual([100]);
    expect(after.devices[0]!.briefings).toBe(first.devices[0]!.briefings);
    expect(after.devices[1]).toBe(first.devices[1]);
    // 只变指令：设备数组本身也沿用（下游“标已读”、简报分页按它做依赖，不该跟着重跑）
    expect(after.devices).toBe(first.devices);

    // 来一条简报：回合列表还是原来的那个数组，另一台设备的简报也不动
    const briefed = applyChange(changed, changeOf(++seq, "router.item.created", { item: report(900, 1, PM_CONVERSATION, 99_000) }));
    const afterBrief = fleetRouterStream(devices(briefed), SELF_ID);
    expect(afterBrief.turns).toBe(after.turns);
    expect(afterBrief.devices[1]).toBe(after.devices[1]);
    expect(afterBrief.devices[0]!.briefings.at(-1)!.report.id).toBe(900);
    expect(afterBrief.devices[0]!.briefings[5]).toBe(after.devices[0]!.briefings[6]);

    // 项目经理改名：那台设备的简报跟着变（缓存按 pms 失效）
    const renamed = applyChange(briefed, changeOf(++seq, "pm.updated", { pm: makePm({ id: 1, name: "小林" }) }));
    const afterRename = fleetRouterStream(devices(renamed), SELF_ID);
    expect(afterRename.devices[0]!.briefings.at(-1)!.pmName).toBe("小林");

    // commandsHasMore / briefingsHasMore 翻转时立即失效，且未变的条目数组保持 === 引用稳定
    const withCmdMore: HubState = { ...renamed, router: { ...renamed.router, commandsHasMore: true } };
    const afterCmdMore = fleetRouterStream(devices(withCmdMore), SELF_ID);
    expect(afterCmdMore).not.toBe(afterRename);
    expect(afterCmdMore.commandsHasMore).toBe(true);
    expect(afterCmdMore.turns).toBe(afterRename.turns);
    expect(afterCmdMore.devices).toBe(afterRename.devices);
    expect(fleetRouterStream(devices(withCmdMore), SELF_ID)).toBe(afterCmdMore);
  });

  it("activeGraphsOf、unboundWorkersOf、pendingDecisionsOf：1 个月规模下中位数 < 2 ms，流式打字与无关更新严格 === 引用稳定，变更即时失效", () => {
    const makeNode = (over: Partial<TaskNode> & Pick<TaskNode, "key" | "title">): TaskNode => ({
      status: "pending",
      waitingFor: null,
      skipped: false,
      sortOrder: 0,
      activeWorkerId: null,
      workerIds: [],
      artifact: null,
      gateQuestion: null,
      gateOptions: [],
      gateSummaryMd: null,
      gateRecommended: null,
      gateAskMessageId: null,
      decision: null,
      createdAt: 1_000,
      updatedAt: 1_000,
      ...over,
    });
    const makeGraph = (over: Partial<TaskGraph> & Pick<TaskGraph, "id" | "title">): TaskGraph => ({
      projectId: 1,
      pmId: 1,
      conversationId: PM_CONVERSATION,
      status: "active",
      originMsgId: null,
      nodes: [],
      edges: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      completedAt: null,
      readySince: null,
      ...over,
    });

    const gateAskMsg = makeMessage({
      id: 8_888_001,
      conversationId: PM_CONVERSATION,
      text: "确认同步范围",
      meta: { needsUser: true, options: ["全量同步", "仅不冲突项"], gateRef: { graphId: 10, nodeKey: "gate-scope" } },
    });
    const routerDuplicateGate: RouterItem = {
      id: 501,
      kind: "decision",
      status: "pending",
      pmId: 1,
      projectId: 1,
      conversationId: PM_CONVERSATION,
      question: "确认同步范围",
      context: "",
      options: ["全量同步", "仅不冲突项"],
      askMessageId: gateAskMsg.id,
      resolution: null,
      createdAt: 2_000,
      updatedAt: 2_000,
    };
    const routerIndependent: RouterItem = {
      ...routerDuplicateGate,
      id: 502,
      question: "日志级别默认用 info 可以吗？",
      options: ["可以", "改成 warn"],
      askMessageId: null,
      createdAt: 3_000,
      updatedAt: 3_000,
    };

    const g1 = makeGraph({
      id: 10,
      title: "全厂商同步",
      updatedAt: 5_000,
      nodes: [
        makeNode({ key: "survey", title: "调研差异", status: "done", sortOrder: 0, workerIds: [295] }),
        makeNode({
          key: "gate-scope",
          title: "确认同步范围",
          status: "waiting",
          waitingFor: "user",
          skipped: false,
          sortOrder: 1,
          gateQuestion: "冲突项怎么处理？",
          gateOptions: ["全量同步", "仅不冲突项"],
          gateRecommended: "全量同步",
          gateAskMessageId: gateAskMsg.id,
        }),
        makeNode({ key: "impl", title: "落地同步器", status: "pending", sortOrder: 2 }),
      ],
      edges: [
        { fromKey: "survey", toKey: "gate-scope" },
        { fromKey: "gate-scope", toKey: "impl" },
      ],
    });
    const ready = makeGraph({ id: 12, title: "Delivery", readySince: 1_000, nodes: [makeNode({ key: "impl", title: "Implement", status: "done" })] });
    const delivery = graphDeliveryOf(ready);
    expect(graphDeliveryOf(ready)).toBe(delivery);
    expect(delivery.row).not.toBeNull();
    const patched = { ...ready, readySince: null, nodes: [...ready.nodes, makeNode({ key: "check", title: "Check", status: "pending" })] };
    expect(graphDeliveryOf(patched).row).toBeNull();
    expect(graphDeliveryOf(ready)).toBe(delivery);

    const holder = { graphId: 86, nodeKey: "review-real", workerId: 1336 };
    const queued = makeGraph({ id: 13, title: "Queue", nodes: [makeNode({ key: "review-real", title: "Real run", status: "pending", slot: "real-env", slotQueue: { position: 1, holder } })] });
    const queueRows = graphSlotQueueOf(queued);
    expect(graphSlotQueueOf(queued)).toBe(queueRows);
    expect(graphSlotQueueOf(ready)).toBe(graphSlotQueueOf(patched));
    const moved = { ...queued, nodes: [{ ...queued.nodes[0]!, slotQueue: { position: 1, holder: { ...holder, graphId: 90 } } }] };
    expect(graphSlotQueueOf(moved)[0]!.text).toBe("Queued for real-env, behind #90 review-real");
    expect(graphSlotQueueOf(queued)).toBe(queueRows);

    const g2 = makeGraph({
      id: 11,
      title: "后台流水线",
      updatedAt: 9_000,
      nodes: [makeNode({ key: "step-a", title: "并行改造", status: "running", activeWorkerId: 296, workerIds: [296] })],
    });

    let state = monthState();
    state = {
      ...state,
      projects: [...state.projects, makeProject({ id: 2, pmId: 2, conversationId: 2 })],
      conversations: {
        ...state.conversations,
        [PM_CONVERSATION]: {
          ...state.conversations[PM_CONVERSATION]!,
          messages: [...state.conversations[PM_CONVERSATION]!.messages, gateAskMsg],
        },
      },
      router: { ...state.router, items: [routerDuplicateGate, routerIndependent] },
      activeTaskGraphs: [g2, g1],
    };

    // waiting_user 任务排在后台运行中任务前面
    const graphs0 = activeGraphsOf(state, 1);
    expect(graphs0.map((g) => g.id)).toEqual([10, 11]);
    expect(activeGraphsOf(state, 1)).toBe(graphs0);
    expect(activeGraphsOf(state, null)).toBe(activeGraphsOf(state, null));

    // 已绑定到活跃图节点的 Worker #295、#296 从 unboundWorkersOf 剔除
    const unbound0 = unboundWorkersOf(state, 1);
    expect(unbound0).toHaveLength(WORKERS - 2);
    expect(unbound0.some((w) => w.conversationId === workerConversationOf(295) || w.conversationId === workerConversationOf(296))).toBe(false);
    expect(unboundWorkersOf(state, 1)).toBe(unbound0);

    // pendingDecisionsOf 自动去重同源门禁与 router_item，且保持 === 引用稳定
    const decisions0 = pendingDecisionsOf(state, PM_CONVERSATION);
    expect(decisions0).toHaveLength(2);
    expect(decisions0.map((d) => d.source.kind).sort()).toEqual(["gate", "router_item"]);
    expect(pendingDecisionsOf(state, PM_CONVERSATION)).toBe(decisions0);

    // 1 个月规模快照 + 流式增量更新：耗时中位数 < 2 ms，且引用严格 === 不变
    const pmSession = makeSession({
      sessionId: 99_999,
      conversationId: PM_CONVERSATION,
      pmId: 1,
      status: "running",
      activity: "working",
      step: { type: "text" },
      streamingText: "流式第 1 块",
    });
    state = applyChange(state, sessionChange(state.seq + 1, pmSession));
    expect(activeGraphsOf(state, 1)).toBe(graphs0);
    expect(unboundWorkersOf(state, 1)).toBe(unbound0);
    expect(pendingDecisionsOf(state, PM_CONVERSATION)).toBe(decisions0);

    let seq = state.seq;
    const cachedMedian = medianMs(21, () => {
      state = applyChange(state, sessionChange(++seq, { ...pmSession, streamingText: `流式第 ${seq} 块` }));
      expect(activeGraphsOf(state, 1)).toBe(graphs0);
      expect(unboundWorkersOf(state, 1)).toBe(unbound0);
      expect(pendingDecisionsOf(state, PM_CONVERSATION)).toBe(decisions0);
    });
    console.log(`[task-graph selectors · 1-month snapshot + streaming] median=${cachedMedian.toFixed(3)}ms`);
    expect(cachedMedian).toBeLessThan(2);

    // 别的项目的任务图更新不击穿项目 1 的缓存引用
    const otherGraph = makeGraph({ id: 99, projectId: 2, pmId: 2, conversationId: 2, title: "别的项目" });
    const withOther = applyChange(state, changeOf(++seq, "task_graph.created", { graph: otherGraph }));
    expect(activeGraphsOf(withOther, 1)).toBe(graphs0);
    expect(unboundWorkersOf(withOther, 1)).toBe(unbound0);
    expect(pendingDecisionsOf(withOther, PM_CONVERSATION)).toBe(decisions0);

    // 项目 1 的门禁拍板完成：activeGraphsOf 与 pendingDecisionsOf 立即失效更新，随后再次稳定
    const decidedG1: TaskGraph = {
      ...g1,
      updatedAt: 12_000,
      nodes: g1.nodes.map((n) =>
        n.key === "gate-scope"
          ? { ...n, status: "done", decision: { choice: "全量同步", note: null, decidedBy: "user", decidedAt: 12_000 } }
          : n.key === "impl"
            ? { ...n, status: "running", activeWorkerId: 297, workerIds: [297] }
            : n,
      ),
    };
    const afterDecide = applyChange(withOther, changeOf(++seq, "task_graph.updated", { graph: decidedG1 }));
    const graphs1 = activeGraphsOf(afterDecide, 1);
    expect(graphs1).not.toBe(graphs0);
    expect(activeGraphsOf(afterDecide, 1)).toBe(graphs1);

    const unbound1 = unboundWorkersOf(afterDecide, 1);
    expect(unbound1).toHaveLength(WORKERS - 3);
    expect(unboundWorkersOf(afterDecide, 1)).toBe(unbound1);

    const decisions1 = pendingDecisionsOf(afterDecide, PM_CONVERSATION);
    expect(decisions1).toHaveLength(1);
    expect(decisions1[0]!.source.kind).toBe("router_item");
    expect(pendingDecisionsOf(afterDecide, PM_CONVERSATION)).toBe(decisions1);

    // confirm 检查点与独立提问 recommended：引用保持 === 稳定，状态切换时精确失效再稳定
    const checkpointG1: TaskGraph = {
      ...decidedG1,
      updatedAt: 15_000,
      nodes: decidedG1.nodes.map((n) =>
        n.key === "impl"
          ? {
              ...n,
              status: "waiting",
              waitingFor: "user",
              gateQuestion: "请确认步骤「核心实现」的结果",
              gateOptions: ["通过", "打回"],
              gateRecommended: "通过",
              gateCheckpoint: true,
            }
          : n,
      ),
    };
    const withCheckpoint = applyChange(afterDecide, changeOf(++seq, "task_graph.updated", { graph: checkpointG1 }));
    const decisions2 = pendingDecisionsOf(withCheckpoint, PM_CONVERSATION);
    expect(decisions2).not.toBe(decisions1);
    expect(decisions2.find((d) => d.source.kind === "gate")?.source).toMatchObject({
      kind: "gate",
      checkpoint: true,
      recommended: "通过",
    });
    expect(pendingDecisionsOf(withCheckpoint, PM_CONVERSATION)).toBe(decisions2);
  });
});

/** 清单上限 2000 项：40 个插件包各 25 个 MCP 加 25 个技能，两家厂商各一半，前 4 个包两家共用。 */
function maxInventory(): CapabilityInventory {
  const items: CapabilityItem[] = [];
  const groups: CapabilityGroup[] = [];
  const perKind = PM_CAPABILITY_INVENTORY_MAX_ITEMS / 40 / 2;
  const isolatable = AGENT_VENDORS.filter((v) => vendorSupportsCapabilityIsolation(v, "skill") && vendorSupportsCapabilityIsolation(v, "mcp"));
  for (let g = 0; g < 40; g++) {
    const vendor = isolatable[g % 2]!;
    const source = { kind: "plugin", vendor, plugin: `p${g}@market` } as const;
    for (const kind of ["mcp", "skill"] as const) {
      const id = `${kind}:plugin:${vendor}:p${g}`;
      const keys = Array.from({ length: perKind }, (_, i) => `${kind}:g${g}-${kind}${i}`);
      keys.forEach((key, i) => items.push({ key, kind, name: `g${g}-${kind}${i}`, description: `item ${i} of plugin ${g}`, groupId: id, vendors: g < 4 ? AGENT_VENDORS : [vendor] }));
      groups.push({ id, kind, label: `plugin ${g}`, source, itemKeys: keys });
    }
  }
  return { scannedAt: 1, items, groups, truncated: false };
}

describe("能力页缓存：清单 2000 项", () => {
  it("每拨一个开关都要重算分区：中位数在几毫秒以内；同一份视图返回同一个数组，搜索框清空时原样返回", () => {
    let view = makeCapabilitiesView({ kind: "pm", pmId: 1 }, { inventory: maxInventory() });
    let n = 0;
    const toggle = () => {
      view = patchedView(view, { set: { [`skill:g0-skill${n++ % 25}`]: n % 2 === 0 } });
      return view;
    };
    expect(medianMs(21, () => void capabilitySections(toggle(), AGENT_VENDORS[0]!))).toBeLessThan(10);
    const sections = capabilitySections(view, AGENT_VENDORS[0]!);
    expect(capabilityTotals(sections).total).toBe(PM_CAPABILITY_INVENTORY_MAX_ITEMS);
    expect(capabilitySections(view, AGENT_VENDORS[0]!)).toBe(sections);
    expect(filterCapabilitySections(sections, "")).toBe(sections);
    expect(medianMs(21, () => void filterCapabilitySections(sections, "skill4"))).toBeLessThan(10);
  });

  it("选择变了马上失效：插件默认关闭，开启后再关掉一项总数少一项；清单没变时分区布局复用", () => {
    const inv = maxInventory();
    const initial = makeCapabilitiesView({ kind: "default" }, { inventory: inv });
    expect(capabilityTotals(capabilitySections(initial)).enabled).toBe(0);
    const g1Source = inv.groups.find((g) => g.label === "plugin 1")!.source;
    if (g1Source.kind !== "plugin") throw new Error("expected plugin group");
    const view = patchedView(initial, { set: { [`plugin:${g1Source.vendor}:${g1Source.plugin}`]: true } });
    const before = capabilitySections(view);
    const after = capabilitySections(patchedView(view, { set: { "mcp:g1-mcp0": false } }));
    expect(after).not.toBe(before);
    expect(capabilityTotals(before).enabled).toBeGreaterThan(0);
    expect(capabilityTotals(after).enabled).toBe(capabilityTotals(before).enabled - 1);
    expect(after.map((s) => s.units.map((u) => u.id))).toEqual(before.map((s) => s.units.map((u) => u.id)));
  });

  it("项目选择器跟着 state.pms 走：流式打字不换引用，改名、归档立刻换", () => {
    let state: HubState = { ...initialState, phase: "ready", seq: 1, pms: [makePm({ id: 1, name: "项目经理" })], sessions: [makeSession({ sessionId: 10, conversationId: 1 })] };
    const options = capabilityProjectOptions(state.pms);
    state = applyChange(state, sessionChange(2, makeSession({ sessionId: 10, conversationId: 1, streamingText: "写到一半" })));
    expect(capabilityProjectOptions(state.pms)).toBe(options);
    state = applyChange(state, changeOf(3, "pm.updated", { pm: makePm({ id: 1, name: "改了名" }) }));
    expect(capabilityProjectOptions(state.pms)).not.toBe(options);
    expect(capabilityProjectOptions(state.pms)[0]!.label).toBe("改了名");
    state = applyChange(state, changeOf(4, "pm.updated", { pm: makePm({ id: 1, name: "改了名", archivedAt: 5 }) }));
    expect(capabilityProjectOptions(state.pms)).toEqual([]);
  });
});

describe("update reminder", () => {
  it("returns the cached status object itself, so the sidebar slot keeps its reference until React Query hands over new data", () => {
    const status: UpdateStatus = {
      status: "update_available",
      currentVersion: "0.2.0",
      installKind: "bundled",
      platformTarget: "macos-arm64",
      releaseUrl: "https://github.com/ZN01NOTOK/Bellwood/releases/tag/v0.3.0",
      checkedAt: 1_000,
      latestVersion: "0.3.0",
      tagName: "v0.3.0",
      publishedAt: null,
      installer: null,
    };
    expect(downloadOfferOf(status)).toBe(status);
    expect(updateReminderOf(status, null)).toBe(status);
    expect(updateReminderOf(status, "0.2.9")).toBe(status);
    expect(updateReminderOf(status, "0.3.0")).toBeNull();
    expect(updateReminderOf({ ...status, installKind: "source" }, null)).toBeNull();
    expect(updateReminderOf(undefined, null)).toBeNull();
  });
});

describe("resources selectors", () => {
  it("caches describeResourcesSummary and partitionHeldResources per input object reference", () => {
    const held = [
      {
        kind: "worktree" as const,
        targetKey: "1",
        reason: "uncommitted_changes" as const,
        label: "#1 Edit",
        projectId: 1,
        projectName: "demo",
        bytes: 1024,
        detectedAt: 1_000,
        samplePaths: ["a.ts"],
        keptAt: null,
        workerId: 1,
        branch: "hub/1-edit",
        worktreePath: "/tmp/wt/1/1",
        dirtyCount: 1,
      },
      {
        kind: "worktree" as const,
        targetKey: "2",
        reason: "untracked_files" as const,
        label: "#2 Draft",
        projectId: 1,
        projectName: "demo",
        bytes: 2048,
        detectedAt: 2_000,
        samplePaths: ["draft.md"],
        keptAt: 3_000,
        workerId: 2,
        branch: "hub/2-draft",
        worktreePath: "/tmp/wt/1/2",
        dirtyCount: 1,
      },
    ];
    const snapshot = {
      scannedAt: 4_000,
      database: { fileBytes: 4096, walBytes: 0, freelistBytes: 0, dbstatAvailable: true, tables: [] },
      directories: [],
      branches: [],
      processes: { trackedCount: 1, leakedCount: 0 },
      held,
      heldTruncated: false,
      totalDiskBytes: 8192,
      attentionCount: 1,
    };
    const summary = describeResourcesSummary(snapshot);
    expect(describeResourcesSummary(snapshot)).toBe(summary);
    expect(summary).toEqual({ summary: "1 to review", attention: true, heldCount: 1 });
    expect(describeResourcesSummary({ ...snapshot, held: [held[1]!], attentionCount: 0 })).toEqual({
      summary: "8.0 KB",
      attention: false,
      heldCount: 0,
    });
    const partitioned = partitionHeldResources(held);
    expect(partitionHeldResources(held)).toBe(partitioned);
    expect(partitioned.needsDecision).toHaveLength(1);
    expect(partitioned.kept).toHaveLength(1);
  });
});

describe("shell list and rail selectors", () => {
  it("caches projectListOf, railComputersOf, and quotaMeterOf per input reference and invalidates immediately on change", () => {
    let state = monthState();
    const pms = Array.from({ length: 40 }, (_, i) =>
      makePm({
        id: i + 1,
        name: `PM ${i + 1}`,
        pinnedAt: i < 5 ? 1_000 + (5 - i) : null,
        archivedAt: i >= 35 ? 2_000 + i : null,
      }),
    );
    const conversations = { ...state.conversations };
    for (let i = 1; i < 40; i++) {
      const id = i + 1;
      conversations[id] = { conversation: makeConversation({ id, pmId: id, title: `PM ${id}` }), messages: [], hasMore: false };
    }
    state = { ...state, pms, conversations };

    const entries = listConversations(state);
    const sections = projectListOf(entries);
    expect(projectListOf(entries)).toBe(sections);
    expect(filterProjectList(sections, "  ")).toBe(sections);
    expect(sections.pinned).toHaveLength(5);
    expect(sections.archived).toHaveLength(5);
    expect(sections.active).toHaveLength(30);

    // Streaming updates on a session keep listConversations and projectListOf references stable.
    const streamed = applyChange(
      state,
      sessionChange(
        state.seq + 1,
        makeSession({ sessionId: 77_001, conversationId: PM_CONVERSATION, pmId: 1, status: "running", activity: "working", streamingText: "chunk" }),
      ),
    );
    expect(projectListOf(listConversations(streamed))).toBe(sections);

    // Pinning an unpinned PM invalidates listConversations and projectListOf immediately.
    const pinned = applyChange(streamed, changeOf(streamed.seq + 1, "pm.updated", { pm: { ...pms[10]!, pinnedAt: 9_000 } }));
    const nextSections = projectListOf(listConversations(pinned));
    expect(nextSections).not.toBe(sections);
    expect(nextSections.pinned).toHaveLength(6);
    expect(projectListOf(listConversations(pinned))).toBe(nextSections);

    const computers: readonly RailComputerInput[] = [
      { key: LOCAL_DEVICE, name: "Mac", platform: "darwin", status: "online" },
      { key: "tokyo", name: "Tokyo", platform: "linux", status: "online" },
    ];
    const asking = new Set<string>(["1", "tokyo/2", "tokyo/3"]);
    const rail0 = railComputersOf(computers, asking);
    expect(railComputersOf(computers, asking)).toBe(rail0);
    expect(rail0.map((c) => c.badge)).toEqual([1, 2]);
    const rail1 = railComputersOf(computers, new Set<string>(["1"]));
    expect(rail1).not.toBe(rail0);
    expect(rail1.map((c) => c.badge)).toEqual([1, 0]);
    expect(railComputersOf(computers, new Set<string>(["1"]))).not.toBe(rail1);

    const withRate = applyChange(
      streamed,
      sessionChange(
        streamed.seq + 1,
        makeSession({
          sessionId: 77_002,
          conversationId: PM_CONVERSATION,
          vendor: "claude",
          rateLimit: {
            status: "allowed",
            resetsAt: 2_000,
            windows: { five_hour: { utilization: 0.62, resetsAt: 2_000, status: "allowed" } },
          },
        }),
      ),
    );
    const quota0 = quotaUsage(withRate, 1_500_000);
    const meter0 = quotaMeterOf(quota0);
    expect(quotaMeterOf(quota0)).toBe(meter0);
    expect(meter0).toMatchObject({ percent: 62, warning: false, full: false });

    const quotaReset = quotaUsage(withRate, 2_000_000);
    const meter1 = quotaMeterOf(quotaReset);
    expect(meter1).not.toBe(meter0);
    expect(meter1).toMatchObject({ percent: 0, warning: false });
    expect(quotaMeterOf(quotaReset)).toBe(meter1);
  });

  it("workerOutcomesOf: returns a stable reference across streaming pulses and invalidates when a new outcome arrives", () => {
    let state = monthState();
    const targetWorker = workerConversationOf(WORKERS - 1);
    const first = workerOutcomesOf(state, targetWorker);
    expect(first).toHaveLength(1);
    expect(workerOutcomesOf(state, targetWorker)).toBe(first);

    const streamed = applyChange(
      state,
      sessionChange(
        state.seq + 1,
        makeSession({
          sessionId: 99_998,
          conversationId: PM_CONVERSATION,
          pmId: 1,
          status: "running",
          activity: "working",
          streamingText: "streaming chunk",
        }),
      ),
    );
    expect(workerOutcomesOf(streamed, targetWorker)).toBe(first);

    const otherWorkerMsg = applyChange(
      streamed,
      messageChange(
        streamed.seq + 1,
        "message.created",
        makeMessage({ id: 2_000_001, conversationId: workerConversationOf(0), sessionId: workerSessionOf(0) }),
      ),
    );
    expect(workerOutcomesOf(otherWorkerMsg, targetWorker)).toBe(first);

    const failed = applyChange(
      otherWorkerMsg,
      messageChange(
        otherWorkerMsg.seq + 1,
        "message.created",
        makeWorkerLine({
          id: 2_000_002,
          conversationId: PM_CONVERSATION,
          line: { workerId: WORKERS - 1, workerConversationId: targetWorker, title: `W${WORKERS - 1}`, event: "turn_failed", summary: "disk full" },
        }),
      ),
    );
    const after = workerOutcomesOf(failed, targetWorker);
    expect(after).not.toBe(first);
    expect(after).toHaveLength(2);
    expect(after.at(-1)?.line.summary).toBe("disk full");
    expect(workerOutcomesOf(failed, targetWorker)).toBe(after);
  });

  it("groupMessages with checklists and turnProgress keep stable references and invalidate immediately on changes", () => {
    const checklistMsg = (id: number, status: "in_progress" | "completed") =>
      makeMessage({
        id,
        conversationId: PM_CONVERSATION,
        kind: "checklist",
        text: "",
        collapsed: true,
        meta: {
          checklist: [
            { id: "a", title: "Read files", activeTitle: "Reading files", status: "completed" },
            { id: "b", title: "Run tests", activeTitle: "Running tests", status },
          ],
        },
      });
    const base: Message[] = [
      makeUserMessage({ id: 1, conversationId: PM_CONVERSATION, text: "开始" }),
      checklistMsg(2, "in_progress"),
      makeToolMessage({ id: 3, conversationId: PM_CONVERSATION, text: "Read: a.ts" }),
      checklistMsg(4, "completed"),
      makeToolMessage({ id: 5, conversationId: PM_CONVERSATION, text: "Bash: pnpm test" }),
      makeMessage({ id: 6, conversationId: PM_CONVERSATION, text: "好了" }),
    ];

    const grouped = groupMessages(base);
    expect(groupMessages(base)).toBe(grouped);
    const turn = grouped.items.find((item) => item.kind === "turn")!;
    expect(turn.checklists.map((m) => m.id)).toEqual([2, 4]);
    expect(turn.work.map((m) => m.id)).toEqual([3, 5]);

    const nextMessages = [...base, checklistMsg(7, "completed")];
    const nextGrouped = groupMessages(nextMessages);
    expect(nextGrouped).not.toBe(grouped);
    expect(groupMessages(nextMessages)).toBe(nextGrouped);

    const model = turnProgress(turn.work, turn.checklists);
    expect(turnProgress(turn.work, turn.checklists)).toBe(model);
    expect(turnProgress([...turn.work], [...turn.checklists])).toBe(model);
    expect(turnProgress(turn.work, [...turn.checklists, checklistMsg(8, "completed")])).not.toBe(model);
    expect(turnProgress([...turn.work, makeToolMessage({ id: 9, conversationId: PM_CONVERSATION })], turn.checklists)).not.toBe(model);

    const onlyChecklist = turnProgress([], [checklistMsg(10, "in_progress")]);
    expect(turnProgress([], [onlyChecklist.steps ? checklistMsg(10, "in_progress") : checklistMsg(10, "in_progress")])).not.toBe(onlyChecklist);
    const anchor = [checklistMsg(11, "in_progress")];
    const stableChecklistOnly = turnProgress([], anchor);
    expect(turnProgress([], [...anchor])).toBe(stableChecklistOnly);

    const bigWork = Array.from({ length: 300 }, (_, i) => makeToolMessage({ id: 100 + i * 2, conversationId: PM_CONVERSATION }));
    const bigChecklists = Array.from({ length: 200 }, (_, i) => checklistMsg(101 + i * 2, i % 2 === 0 ? "in_progress" : "completed"));
    expect(medianMs(21, () => void turnProgress([...bigWork], [...bigChecklists]))).toBeLessThan(5);
  });

  it("work panel selectors (activeWorkOf, graphFlowOf, overviewGeometryOf, activeFrontierStepsOf, causalSetsOf, completedDaysOf) keep stable references and stay fast at 1-month scale", () => {
    const state = monthState();
    const workers = workersOf(state, 1);
    const makeStep = (key: string, sortOrder: number, status: TaskNode["status"]): TaskNode => ({
      key,
      title: `Step ${key}`,
      status,
      waitingFor: null,
      skipped: false,
      sortOrder,
      activeWorkerId: null,
      workerIds: [],
      artifact: null,
      gateQuestion: null,
      gateOptions: [],
      gateSummaryMd: null,
      gateRecommended: null,
      gateAskMessageId: null,
      decision: null,
      createdAt: 1,
      updatedAt: 1,
    });
    const graphs: TaskGraph[] = Array.from({ length: 4 }, (_, i) => ({
      id: i + 1,
      projectId: 1,
      pmId: 1,
      conversationId: PM_CONVERSATION,
      title: `Graph ${i + 1}`,
      status: "active",
      originMsgId: null,
      nodes: [
        makeStep("a", 0, "done"),
        makeStep("b", 1, "running"),
        makeStep("c", 2, "running"),
        makeStep("d", 3, "pending"),
      ],
      edges: [
        { fromKey: "a", toKey: "b" },
        { fromKey: "a", toKey: "c" },
        { fromKey: "b", toKey: "d" },
        { fromKey: "c", toKey: "d" },
      ],
      createdAt: 1000,
      updatedAt: 1000 + i,
      completedAt: null,
      readySince: null,
    }));

    const work0 = activeWorkOf(graphs, workers);
    expect(activeWorkOf(graphs, workers)).toBe(work0);
    const flow0 = graphFlowOf(graphs[0]!);
    expect(graphFlowOf(graphs[0]!)).toBe(flow0);
    const overview0 = overviewGeometryOf(flow0, 320, 46, 6);
    expect(overviewGeometryOf(flow0, 320, 46, 6)).toBe(overview0);
    expect(activeFrontierStepsOf(flow0)).toBe(activeFrontierStepsOf(flow0));
    expect(causalSetsOf(flow0, "b")).toBe(causalSetsOf(flow0, "b"));

    const now = new Date(2026, 10, 25, 16, 0, 0).getTime();
    const pages = Array.from({ length: 8 }, (_, p) => ({
      total: 400,
      next: null,
      items: Array.from({ length: 50 }, (_, i) => {
        const idx = p * 50 + i + 1;
        return {
          kind: "worker" as const,
          conversationId: idx,
          workerId: idx,
          title: `Done ${idx}`,
          outcome: "done" as const,
          finishedAt: now - idx * 3_600_000,
          prUrl: null,
        };
      }),
    }));
    const days0 = completedDaysOf(pages);
    expect(completedDaysOf(pages)).toBe(days0);
    expect(days0.reduce((sum, d) => sum + d.items.length, 0)).toBe(400);
    expect(medianMs(21, () => void completedDaysOf([...pages]))).toBeLessThan(15);
  });
});

describe("Router turns", () => {
  it("routerTurnsOf, and buildPendingRouterTurns keep their references through streaming and unrelated commands, and follow a session command at once", () => {
    const command = (id: number, over: Partial<RouterCommandRecord> = {}): RouterCommandRecord => ({
      id,
      clientId: `c-${id}`,
      inputText: `指令 ${id}`,
      vendor: DEFAULT_AGENT_VENDOR,
      model: null,
      effort: null,
      status: "answered",
      plan: { intent: "answer", reply: `回复 ${id}`, actions: [] },
      dispatched: null,
      error: null,
      durationMs: 300,
      createdAt: 50_000 + id,
      updatedAt: 50_000 + id,
      ...over,
    });
    const base = monthState();
    const local: HubState = { ...base, router: { ...base.router, commands: Array.from({ length: 200 }, (_, i) => command(200 - i)) } };
    const turns = routerTurnsOf(local, undefined);
    const pending = buildPendingRouterTurns([], turns, undefined, []);

    const pmSession = makeSession({ sessionId: 88_890, conversationId: PM_CONVERSATION, pmId: 1, status: "running", activity: "working", step: { type: "text" }, streamingText: "片段" });
    let ticking = applyChange(local, sessionChange(local.seq + 1, pmSession));
    let seq = ticking.seq;
    for (let i = 0; i < 100; i++) {
      ticking = applyChange(ticking, sessionChange(++seq, { ...pmSession, streamingText: `片段 ${seq}` }));
      const live = routerTurnsOf(ticking, undefined);
      const got = buildPendingRouterTurns([], live, undefined, pending);
      expect(live).toBe(turns);
      expect(got).toBe(pending);
    }

    const other = applyChange(ticking, changeOf(++seq, "router.command.updated", { command: command(10, { status: "failed" }) }));
    const otherLive = routerTurnsOf(other, undefined);
    expect(otherLive).not.toBe(turns);

    const mine = applyChange(other, changeOf(++seq, "router.command.updated", { command: command(200, { status: "planning", plan: null, updatedAt: 99_999 }) }));
    expect(routerTurnsOf(mine, undefined)).not.toBe(otherLive);
  });
});

it("partitions a month of Workers and reuses open side chat references", () => {
  const state = monthState();
  const id = workerConversationOf(0);
  const view = state.conversations[id]!;
  state.conversations[id] = { ...view, workerKind: "side_chat" };
  state.sessions[0] = makeSession({ conversationId: id, status: "running", activity: "working" });
  const rows = workersOf(state, 1);
  const partition = partitionActiveWorkers(rows);
  expect(partition.sideChats.map(row => row.conversationId)).toEqual([id]);
  expect(partitionActiveWorkers(rows)).toBe(partition);
  expect(openSideChatsOfPm(state, 1)).toBe(partition.sideChats);
  expect(runningWorkerCount(state, 1)).toBe(0);
  expect(medianMs(21, () => partitionActiveWorkers([...rows]))).toBeLessThan(5);
  expect(medianMs(21, () => openSideChatsOfPm({ ...state, sessions: [...state.sessions] }, 1))).toBeLessThan(8);
});

it("keeps directory rows and previews stable until listing or device identity changes", () => {
  const entry = { name: "notes.md", relPath: "docs/notes.md", kind: "file", size: 34, mtimeMs: 12, mime: "text/markdown", previewKind: "markdown" } as const;
  const page: ProjectDirPage = { pmId: 1, folderId: 2, relPath: "docs", entries: [entry], truncated: false, nextCursor: null };
  const rows = projectFileRowsOf(page);
  expect(projectFileRowsOf(page)).toBe(rows);
  expect(projectFileRowsOf({ ...page, entries: [] })).toEqual([]);
  expect(breadcrumbSegmentsOf("demo", "docs")).toBe(breadcrumbSegmentsOf("demo", "docs"));
  const url = (path: string) => path;
  const preview = projectFilePreviewOf(1, 2, entry, url);
  expect(projectFilePreviewOf(1, 2, entry, url)).toBe(preview);
  expect(projectFilePreviewOf(1, 3, entry, url).url).not.toBe(preview.url);
  expect(projectFilePreviewOf(1, 2, entry, path => "/d/remote" + path).url).toBe("/d/remote" + preview.url);
});

it("keeps memory tree rows and audit views stable until tree or indexed state changes", () => {
  const today = parseLocalDay("2026-06-15")!;
  const items: MemoryTreeItem[] = [
    { path: "notes", bytes: 0, isDir: true, updatedAt: 10 },
    { path: "notes/a", bytes: 0, isDir: true, updatedAt: 10 },
    { path: "notes/a/b.md", bytes: 120, isDir: false, updatedAt: 10 },
    { path: "guide.md", bytes: 80, isDir: false, updatedAt: 10 },
  ];
  const baseResident = "- [rule] Keep replies short.\n- [index] Read guide.md only when updating project setup.";
  const rows = memoryTreeNodesOf(items, baseResident);
  expect(rows.map((r) => `${r.depth}:${r.isDir ? "d" : "f"}:${r.path}:${r.indexed ? 1 : 0}`)).toEqual([
    "0:d:notes:0",
    "1:d:notes/a:0",
    "2:f:notes/a/b.md:0",
    "0:f:guide.md:1",
  ]);
  expect(memoryTreeNodesOf(items, baseResident)).toBe(rows);
  expect(memoryTreeNodesOf(items, `${baseResident}\n- [rule] Second rule.`)).toBe(rows);

  const indexedRows = memoryTreeNodesOf(items, `${baseResident}\n- [index] Read notes/a/b.md only when checking nested notes.`);
  expect(indexedRows).not.toBe(rows);
  expect(indexedRows.find((r) => r.path === "notes/a/b.md")?.indexed).toBe(true);

  const audit = memoryAuditViewOf("pm", baseResident, items, today);
  expect(audit.groups).toHaveLength(0);
  expect(memoryAuditViewOf("pm", baseResident, items, today)).toBe(audit);
  expect(memoryAuditViewOf("pm", baseResident, items, today).groups).toBe(audit.groups);
  expect(memoryAuditViewOf("pm", `${baseResident}\n- [index] Read notes/a/b.md only when checking nested notes.`, items, today)).not.toBe(audit);
  expect(memoryAuditViewOf("pm", baseResident, [...items], today)).not.toBe(audit);
  expect(memoryAuditViewOf("pm", baseResident, null, today)).toBe(memoryAuditViewOf("pm", baseResident, null, today));
});

it("keeps shared memory selectors and roleSharedRefsOf reference-stable and invalidates accurately on shared changes", () => {
  const today = parseLocalDay("2026-12-08")!;
  const pmItems: MemoryTreeItem[] = [
    { path: "shared", bytes: 0, isDir: true, updatedAt: 10 },
    { path: "shared/ui.md", bytes: 2048, isDir: false, updatedAt: 10 },
    { path: "shared/unused.md", bytes: 512, isDir: false, updatedAt: 10 },
  ];
  const pmResident = "- [rule] Keep replies short.";
  const countsA = { "shared/ui.md": 2 };
  const rowsA = memoryTreeNodesOf(pmItems, pmResident, countsA);
  expect(rowsA.find((r) => r.path === "shared/ui.md")).toMatchObject({ indexed: true, sharedRoleRefCount: 2 });
  expect(rowsA.find((r) => r.path === "shared/unused.md")).toMatchObject({ indexed: false, sharedRoleRefCount: 0 });
  expect(memoryTreeNodesOf(pmItems, pmResident, { "shared/ui.md": 2 })).toBe(rowsA);
  expect(memoryTreeNodesOf(pmItems, `${pmResident}\n- [rule] Unrelated edit.`, countsA)).toBe(rowsA);

  const rowsB = memoryTreeNodesOf(pmItems, pmResident, { "shared/ui.md": 1 });
  expect(rowsB).not.toBe(rowsA);
  expect(rowsB.find((r) => r.path === "shared/ui.md")?.sharedRoleRefCount).toBe(1);

  const pmSelfIndexed = memoryTreeNodesOf(pmItems, "- [index] Read shared:unused.md only when checking unused.");
  expect(pmSelfIndexed.find((r) => r.path === "shared/unused.md")?.indexed).toBe(true);

  const emptyTree: MemoryTreeItem[] = [];
  const roleResident = "- [index] Read shared:ui.md only when styling.\n- [index] Read shared:missing.md only when releasing.";
  const roleAuditUndefined = memoryAuditViewOf("role", roleResident, emptyTree, today);
  const roleAuditEmpty = memoryAuditViewOf("role", roleResident, emptyTree, today, { sharedFiles: [] });
  const roleAuditWithUi = memoryAuditViewOf("role", roleResident, emptyTree, today, { sharedFiles: ["ui.md"] });
  expect(roleAuditUndefined.audit.findings).toEqual([]);
  expect(roleAuditEmpty.audit.findings).toHaveLength(2);
  expect(roleAuditWithUi.audit.findings).toEqual([{ kind: "index_missing_file", line: 2, path: "shared:missing.md" }]);
  expect(memoryAuditViewOf("role", roleResident, emptyTree, today, { sharedFiles: ["ui.md"] })).toBe(roleAuditWithUi);

  expect(roleSharedRefsOf("- [rule] No shared refs.", undefined)).toBe(EMPTY_SHARED_REFS);
  const loadingA = roleSharedRefsOf(roleResident, undefined);
  expect(roleSharedRefsOf(roleResident, undefined)).toBe(loadingA);
  expect(loadingA.map((r) => `${r.ref}:${r.status}`)).toEqual(["shared:ui.md:loading", "shared:missing.md:loading"]);

  const sharedFiles = [{ path: "ui.md", bytes: 2048 }] as const;
  const resolvedA = roleSharedRefsOf(roleResident, sharedFiles);
  expect(roleSharedRefsOf(roleResident, sharedFiles)).toBe(resolvedA);
  expect(resolvedA).toEqual([
    { path: "ui.md", ref: "shared:ui.md", status: "valid", bytes: 2048 },
    { path: "missing.md", ref: "shared:missing.md", status: "missing", bytes: null },
  ]);
  const resolvedB = roleSharedRefsOf(roleResident, [{ path: "ui.md", bytes: 4096 }]);
  expect(resolvedB).not.toBe(resolvedA);
  expect(resolvedB[0]?.bytes).toBe(4096);
});

it("keeps Worker role partition, metadata, and recent-Worker status views reference-stable until inputs change", () => {
  const recent = {
    workerId: 11,
    conversationId: 101,
    title: "Review PR 4",
    status: "ended" as const,
    reportStatus: "done" as const,
    roleRevision: 2,
    createdAt: 1_000,
    updatedAt: 2_000,
  };
  const activeRole = makeWorkerRoleView({ id: 1, name: "reviewer", revision: 2, fileCount: 2, findingCount: 1, recentWorkers: [recent] });
  const archivedRole = makeWorkerRoleView({ id: 2, name: "legacy", archivedAt: 5_000 });
  const roles = [activeRole, archivedRole];

  const partitioned = partitionWorkerRoles(roles);
  expect(partitionWorkerRoles(roles)).toBe(partitioned);
  expect(partitioned.active).toEqual([activeRole]);
  expect(partitioned.archived).toEqual([archivedRole]);

  const nextRoles = [activeRole];
  const nextPartitioned = partitionWorkerRoles(nextRoles);
  expect(nextPartitioned).not.toBe(partitioned);
  expect(nextPartitioned.archived).toEqual([]);

  const meta = roleMetaSummary(activeRole);
  expect(roleMetaSummary(activeRole)).toBe(meta);
  expect(meta).toEqual({ revisionText: "r2", fileText: "2 files", findingText: "1 issue" });
  expect(roleMetaSummary({ ...activeRole, revision: 3 })).not.toBe(meta);

  expect(roleScorecardInlineSummary(activeRole)).toBeNull();
  const scoredRole = makeWorkerRoleView({
    ...activeRole,
    scorecard: { ...activeRole.scorecard, uses7d: 2, uses14d: 4, settled14d: 4, firstPass14d: 3 },
  });
  const inline = roleScorecardInlineSummary(scoredRole);
  expect(roleScorecardInlineSummary(scoredRole)).toBe(inline);
  expect(inline).toMatchObject({ usageText: "2/4 runs", passText: "75% pass" });
  expect(inline?.tooltip).toContain("14d: 4");
  expect(roleScorecardInlineSummary({ ...scoredRole, scorecard: { ...scoredRole.scorecard, uses7d: 3 } })).not.toBe(inline);

  const workerStatus = recentWorkerStatusView(recent);
  expect(recentWorkerStatusView(recent)).toBe(workerStatus);
  expect(workerStatus).toEqual({ iconStatus: "done", stateText: "Done", stateTone: "success" });
  expect(recentWorkerStatusView({ ...recent, status: "open", reportStatus: null })).toEqual({
    iconStatus: "running",
    stateText: "Working",
    stateTone: "neutral",
  });
});

it("shares fleet rows through streaming, separates pending by device and drops removed devices", () => {
  const state = monthState();
  const local: DeviceView = { key: "", status: "online", state: { ...state, phase: "ready", connection: "open" }, info: placeholderSelf("linux"), lastOnlineAt: 1 };
  const remote = { ...local, key: "peer" };
  const first = sidebarOf([local, remote]);
  const updates = new Map([["peer", new Map([[1, { pinned: true, pinnedAt: null, locked: true, order: 1 }]])]]);
  const moved = sidebarOf([local, remote], updates);
  expect(moved.groups[0]).toBe(first.groups[0]);
  expect(moved.groups[1]?.pinned.find(r => r.entry.pm?.id === 1)?.pinLocked).toBe(true);
  expect(sidebarOf([local, remote], updates)).toBe(moved);
  const pending = { clientId: "c1", conversationId: PM_CONVERSATION, pmId: 1, text: "hi", attachments: [], phase: "sending", createdAt: 1 } as const;
  const next = sidebarOf([local, { ...remote, state: { ...local.state, pending: [{ ...pending, attachments: [] }] } }]);
  expect(next.groups[0]).toBe(first.groups[0]);
  expect(next.groups[1]?.active.some(r => r.working)).toBe(true);
  const session = makeSession({ sessionId: 88_890, conversationId: PM_CONVERSATION, pmId: 1, status: "running", activity: "working" });
  const live = (text: string) => sidebarOf([{ ...local, state: applyChange(local.state, sessionChange(state.seq + 1, { ...session, streamingText: text })) }]);
  expect(live("a")).toBe(live("ab"));
  expect(live("abc").groups).toHaveLength(1);
});

it("keeps pinned rows from a ready offline snapshot but drops rows from a non-ready peer", () => {
  const base = monthState();
  const pms = base.pms.map(pm => ({ ...pm, pinnedAt: 1 }));
  const offline: DeviceView = {
    key: "peer", status: "offline", info: placeholderSelf("linux"), lastOnlineAt: 1,
    state: { ...base, phase: "ready", connection: "reconnecting", pms },
  };
  const cached = sidebarOf([offline]);
  expect(cached.groups[0]?.snapshot).toBe(true);
  expect(cached.pinned.length).toBeGreaterThan(0);
  expect(cached.pinned.every(row => !row.writable)).toBe(true);

  const unauthorized = sidebarOf([{ ...offline, state: { ...offline.state, phase: "unauthorized" } }]);
  expect(unauthorized.groups[0]).toMatchObject({ snapshot: false, active: [] });
  expect(unauthorized.pinned).toEqual([]);
  expect(unauthorized.archived).toEqual([]);
});
