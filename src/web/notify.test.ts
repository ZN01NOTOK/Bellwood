// M4：判断“等你”、上次看的时间、弹通知。用假时钟、假的 Notification；网页的前台状态用 setForeground 模拟。
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PRODUCT_NAME, emptyRouterSlice, type Change, type MessageStatus, type RouterDecisionItem, type SessionActivity, type StateSnapshot } from "../shared/index.ts";
import { LAST_SEEN_KEY, NOTIFY_ENABLED_KEY, WAITING_SETTLE_MS, useWaitingReminders } from "./notify.ts";
import * as push from "./push.ts";
import { waitingConversations } from "./selectors.ts";
import { applyChange, initialState, reducer, type HubState } from "./state.ts";
import {
  FakeNotification,
  installFakeNotification,
  makeConvSnapshot,
  makeMessage,
  makePm,
  makeSession,
  makeSnapshot,
  makeUserMessage,
  makeWorkerConversation,
  messageChange,
  sessionChange,
  setForeground,
} from "./test-utils.ts";
import { deviceWaitingOf } from "./waiting-cards.ts";

const T0 = 1_000_000;

/** 小林（编号 1，对话 1）有一个 Worker（对话 30）；老马（编号 2，对话 2）。默认全都在忙，测试自己让它们停下来。 */
function snapshot(over: { pm1?: Parameters<typeof makeConvSnapshot>[0]; sessions?: StateSnapshot["sessions"] } = {}): StateSnapshot {
  return makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "老马" })],
    conversations: [
      makeConvSnapshot(
        over.pm1 ?? [makeUserMessage({ id: 1, createdAt: T0 - 5_000 }), makeMessage({ id: 2, text: "做完了，你看看", createdAt: T0 - 4_000 })],
        { conversation: { id: 1, pmId: 1, title: "小林" } },
      ),
      makeConvSnapshot([makeUserMessage({ id: 20, conversationId: 2, createdAt: T0 - 5_000 })], {
        conversation: { id: 2, pmId: 2, title: "老马" },
      }),
      makeConvSnapshot([], { conversation: makeWorkerConversation() }),
    ],
    sessions: over.sessions ?? [
      makeSession({ sessionId: 1, conversationId: 1, pmId: 1, activity: "working" }),
      makeSession({ sessionId: 2, conversationId: 2, pmId: 2, activity: "working" }),
      makeSession({ sessionId: 3, conversationId: 30, activity: "idle" }),
    ],
  });
}

const load = (snap: StateSnapshot): HubState => reducer(initialState, { type: "loaded", snapshot: snap });

let seq = 100;
const apply = (state: HubState, change: Omit<Change, "seq"> & Partial<Pick<Change, "seq">>): HubState =>
  applyChange(state, { ...change, seq: ++seq } as Change);

const activity = (state: HubState, sessionId: number, conversationId: number, a: SessionActivity, pmId: number | null = null) =>
  apply(state, sessionChange(0, makeSession({ sessionId, conversationId, pmId, activity: a })));

/** 小林停下来，最后一条是 agent 的话。 */
const pmIdle = (state: HubState) => activity(state, 1, 1, "idle", 1);

function setup(initial: HubState, viewing: number | null = null) {
  const onOpen = vi.fn();
  const view = renderHook(({ state, viewing }) => useWaitingReminders(state, viewing, onOpen), {
    initialProps: { state: initial, viewing },
  });
  let currentViewing = viewing;
  const update = (state: HubState, viewing: number | null = currentViewing) => {
    currentViewing = viewing;
    view.rerender({ state, viewing });
  };
  const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  return { ...view, update, wait, onOpen, waiting: () => [...view.result.current.waiting].toSorted() };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  localStorage.clear();
  document.title = PRODUCT_NAME;
  installFakeNotification("granted");
  setForeground(false);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "visibilityState");
});

describe("waiting cards", () => {
  const card = (id: number, over: Partial<RouterDecisionItem> = {}): RouterDecisionItem => ({
    id, kind: "decision", status: "pending", pmId: 1, projectId: null, conversationId: 1, question: `Question ${id}`, context: "", options: [], askMessageId: null, resolution: null, createdAt: T0 + id, updatedAt: T0 + id, ...over,
  });
  const listing = (at: number, ...items: RouterDecisionItem[]) => ({ ...snapshot(), seq: at, router: { ...emptyRouterSlice(), items } });

  it("rings once per new card, never for those found on opening, and again only for the one asked while disconnected", () => {
    let state = load(listing(10, card(1)));
    const s = setup(state);
    expect(FakeNotification.instances).toHaveLength(0);
    expect(document.title).toBe(`(1) ${PRODUCT_NAME}`);
    s.update((state = apply(state, { type: "router.item.created", data: { item: card(2) } })));
    s.update((state = apply(state, { type: "router.item.updated", data: { item: card(2, { context: "More" }) } })));
    expect(FakeNotification.instances).toHaveLength(1);
    expect(document.title).toBe(`(2) ${PRODUCT_NAME}`);
    s.update((state = reducer(state, { type: "loaded", snapshot: listing(++seq, card(1), card(2), card(3)) })));
    s.update((state = reducer(state, { type: "loaded", snapshot: listing(++seq, card(1), card(2), card(3)) })));
    expect(FakeNotification.instances).toHaveLength(2);
    expect(document.title).toBe(`(3) ${PRODUCT_NAME}`);
  });

  it("opens Router at a card that has no chat message, and the chat for one that has", () => {
    vi.spyOn(window, "focus").mockImplementation(() => {});
    let state = load(listing(10));
    const s = setup(state);
    const clicked = (item: RouterDecisionItem) => {
      s.update((state = apply(state, { type: "router.item.created", data: { item } })));
      act(() => FakeNotification.last.onclick?.());
      return s.onOpen.mock.lastCall;
    };
    expect(clicked(card(2))).toEqual([1, { key: deviceWaitingOf(state, "").cards[0]!.key, hasMessage: false }]);
    expect(clicked(card(3, { askMessageId: 30 }))).toEqual([1, { key: deviceWaitingOf(state, "").cards[0]!.key, hasMessage: true }]);
  });

  it("rings for a card without a message where neither the open chat nor a push tells about it", async () => {
    const pushed = vi.spyOn(push, "hasPushSubscription").mockReturnValue(true);
    let state = load(listing(10));
    const s = setup(state, 1);
    const ask = (item: RouterDecisionItem) => s.update((state = apply(state, { type: "router.item.created", data: { item } })));
    ask(card(2));
    ask(card(3, { askMessageId: 30 }));
    expect(FakeNotification.instances.map(({ options }) => options.body)).toEqual(["Question 2"]);
    pushed.mockReturnValue(false);
    act(() => setForeground(true));
    ask(card(4));
    ask(card(5, { askMessageId: 50 }));
    expect(FakeNotification.instances.map(({ options }) => options.body)).toEqual(["Question 2", "Question 4"]);
  });

  it("does not ring again for the cards of a project that may be read again", () => {
    let state = load({ ...listing(10, card(1)), waitingCoverage: { version: 1, decisionsTruncated: false, sandboxTruncated: false, appTruncated: false, serverNow: T0 } });
    const s = setup(state);
    const list = (...items: RouterDecisionItem[]) => ({
      type: "waitingRead" as const, pmId: 1, seq, partial: false, serverNow: T0,
      rows: items.map((item) => ({ origin: "decision" as const, itemId: item.id, askMessageId: null, question: item.question, createdAt: item.createdAt, item })),
    });
    s.update((state = reducer(state, { type: "waitingFailed", pmId: 1, error: new Error("gone"), ended: true })));
    s.update((state = apply(state, { type: "router.item.created", data: { item: card(2) } })));
    expect([document.title, FakeNotification.instances.length]).toEqual([PRODUCT_NAME, 0]);
    s.update((state = reducer(state, list(card(1), card(2)))));
    expect(document.title).toBe(`(2) ${PRODUCT_NAME}`);
    expect(FakeNotification.instances.map(({ options }) => options.body)).toEqual(["Question 2"]);
  });

  it.each(["events", "a snapshot"])("does not ring again for the cards of a project restored by %s", (by) => {
    let state = load(listing(10, card(1), card(2, { askMessageId: 2 })));
    const s = setup(state);
    s.update((state = apply(state, { type: "pm.updated", data: { pm: makePm({ archivedAt: T0 }) } })));
    expect(document.title).toBe(PRODUCT_NAME);
    if (by === "events") s.update((state = apply(state, { type: "pm.updated", data: { pm: makePm() } })));
    else s.update((state = reducer(state, { type: "loaded", snapshot: listing(++seq, card(1), card(2, { askMessageId: 2 })) })));
    s.update((state = reducer(state, { type: "waitingRead", pmId: 1, rows: [{ askMessageId: 2, question: "Question 2", createdAt: T0 + 2 }], seq, partial: false })));
    expect(document.title).toBe(by === "events" ? `(1) ${PRODUCT_NAME}` : `(2) ${PRODUCT_NAME}`);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it("does not ring for older cards that a list adds to a cut snapshot", () => {
    let state = load({ ...listing(10, card(9)), waitingCoverage: { version: 1, decisionsTruncated: true, sandboxTruncated: false, appTruncated: false, serverNow: T0 } });
    const s = setup(state);
    const rows = [1, 9].map((id) => ({ origin: "decision" as const, itemId: id, askMessageId: null, question: `Question ${id}`, createdAt: T0 + id, item: card(id) }));
    s.update((state = reducer(state, { type: "waitingRead", pmId: 1, rows, seq: 10, partial: false, serverNow: T0 })));
    expect(document.title).toBe(`(2) ${PRODUCT_NAME}`);
    expect(FakeNotification.instances).toHaveLength(0);
  });
});

describe("waitingConversations（瞬时判断）", () => {
  const idle = (): HubState => pmIdle(load(snapshot()));

  it("项目经理停了、它的 Worker 也停了、最后一条是 agent 的：算", () => {
    expect(waitingConversations(idle(), {})).toEqual([1]);
  });

  it("项目经理还在干活：不算", () => {
    expect(waitingConversations(load(snapshot()), {})).toEqual([]);
  });

  it("项目经理停了，但还有一个 Worker 不是 idle：不算", () => {
    const state = activity(idle(), 3, 30, "working");
    expect(waitingConversations(state, {})).toEqual([]);
    expect(waitingConversations(activity(state, 3, 30, "stopping"), {})).toEqual([]);
  });

  it.each<MessageStatus>(["queued", "delivered", "processing"])("会话里有 %s 的消息：不算", (status) => {
    const state = apply(idle(), messageChange(0, "message.created", makeUserMessage({ id: 3, status, createdAt: T0 - 3_000 })));
    // 最后一条被改成 agent 的，单看状态也不算
    const withAgentLast = apply(state, messageChange(0, "message.created", makeMessage({ id: 4, createdAt: T0 - 2_000 })));
    expect(waitingConversations(withAgentLast, {})).toEqual([]);
  });

  it("触发器没跑成（最后一条是系统写的那条“没跑成”）：算，和平时一样弹“等你”（M6）", () => {
    const failure = makeMessage({
      id: 3,
      sender: "system",
      sessionId: null,
      text: "触发器没跑成：日报：claude_not_found",
      meta: { event: "trigger.failed", triggerId: 1, name: "日报", messageId: 2 },
      createdAt: T0 - 3_000,
    });
    const state = apply(idle(), messageChange(0, "message.created", failure));
    expect(waitingConversations(state, {})).toEqual([1]);
  });

  it("换新会话（写交接的请求、交接全文、换代那一行）不算新消息：看过最后一条话就不算未读", () => {
    const quiet = [
      makeMessage({ id: 3, sender: "system", sessionId: 1, status: "replied", text: "【系统】请写交接", meta: { event: "handover.requested", sessionId: 1, auto: true }, createdAt: T0 - 3_000 }),
      makeMessage({ id: 4, text: "交接全文", meta: { handover: true }, createdAt: T0 - 2_000 }),
      makeMessage({ id: 5, sender: "system", sessionId: null, text: "交接全文", meta: { event: "session.renewed", sessionId: 2, fromSessionId: 1, turnStartId: 2 }, createdAt: T0 - 1_000 }),
    ];
    const state = quiet.reduce((acc, m) => apply(acc, messageChange(0, "message.created", m)), idle());
    expect(waitingConversations(state, { 1: T0 - 4_000 })).toEqual([]);
    // 没看过换代之前那句：照旧算（未读的是那句话，不是换代）
    expect(waitingConversations(state, {})).toEqual([1]);
  });

  it("最后一条是用户发的：不算", () => {
    const state = apply(idle(), messageChange(0, "message.created", makeUserMessage({ id: 3, status: "replied", createdAt: T0 - 3_000 })));
    expect(waitingConversations(state, {})).toEqual([]);
  });

  it("网页上还在发送的消息：不算", () => {
    const state = reducer(idle(), {
      type: "pendingAdd",
      pending: { clientId: "c1", conversationId: 1, pmId: 1, text: "再来", attachments: [], phase: "sending", createdAt: T0 },
    });
    expect(waitingConversations(state, {})).toEqual([]);
  });

  it("最后一条消息比“上次看”早或一样：不算；晚：算", () => {
    expect(waitingConversations(idle(), { 1: T0 - 4_000 })).toEqual([]);
    expect(waitingConversations(idle(), { 1: T0 - 3_999 })).toEqual([]);
    expect(waitingConversations(idle(), { 1: T0 - 4_001 })).toEqual([1]);
  });

  it("Worker 自己的对话不算", () => {
    const state = apply(idle(), messageChange(0, "message.created", makeMessage({ id: 40, conversationId: 30, createdAt: T0 - 1_000 })));
    expect(waitingConversations(state, {})).toEqual([1]);
  });
});

describe("停稳了才算", () => {
  it("项目经理和 Worker 都停下来 3 秒以后，才算“等你”", () => {
    const s = setup(load(snapshot()));
    expect(s.waiting()).toEqual([]);
    s.update(pmIdle(load(snapshot())));
    s.wait(WAITING_SETTLE_MS - 1);
    expect(s.waiting()).toEqual([]);
    s.wait(1);
    expect(s.waiting()).toEqual([1]);
  });

  it("停了 1 秒，会话又忙起来：不算；再停下来重新数 3 秒", () => {
    const s = setup(load(snapshot()));
    const idle = pmIdle(load(snapshot()));
    s.update(idle);
    s.wait(1_000);
    const busy = activity(idle, 1, 1, "working", 1);
    s.update(busy);
    s.wait(WAITING_SETTLE_MS);
    expect(s.waiting()).toEqual([]);
    const again = activity(busy, 1, 1, "idle", 1);
    s.update(again);
    s.wait(WAITING_SETTLE_MS - 1);
    expect(s.waiting()).toEqual([]);
    s.wait(1);
    expect(s.waiting()).toEqual([1]);
  });

  it("停了 1 秒，又有新消息排队：不算", () => {
    const s = setup(load(snapshot()));
    const idle = pmIdle(load(snapshot()));
    s.update(idle);
    s.wait(1_000);
    s.update(apply(idle, messageChange(0, "message.created", makeUserMessage({ id: 3, status: "queued", createdAt: T0 + 1_000 }))));
    s.wait(WAITING_SETTLE_MS * 2);
    expect(s.waiting()).toEqual([]);
  });

  it("有一个 Worker 在跑：不算；它停下来以后再数 3 秒", () => {
    const base = activity(pmIdle(load(snapshot())), 3, 30, "working");
    const s = setup(base);
    s.wait(WAITING_SETTLE_MS * 2);
    expect(s.waiting()).toEqual([]);
    s.update(activity(base, 3, 30, "idle"));
    s.wait(WAITING_SETTLE_MS);
    expect(s.waiting()).toEqual([1]);
  });

  it.each<MessageStatus>(["queued", "delivered", "processing"])("会话里有 %s 的消息：不算；变成 replied 以后再数 3 秒", (status) => {
    const pending = snapshot({
      pm1: [makeUserMessage({ id: 1, status, createdAt: T0 - 5_000 }), makeMessage({ id: 2, createdAt: T0 - 4_000 })],
      sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1, activity: "idle" })],
    });
    const base = load(pending);
    // 第一次出现（刚打开网页）不算；用“停下来”的变化来触发
    const s = setup(activity(base, 1, 1, "working", 1));
    s.update(activity(base, 1, 1, "idle", 1));
    s.wait(WAITING_SETTLE_MS * 2);
    expect(s.waiting()).toEqual([]);
    s.update(apply(base, messageChange(0, "message.updated", makeUserMessage({ id: 1, status: "replied", createdAt: T0 - 5_000 }))));
    s.wait(WAITING_SETTLE_MS);
    expect(s.waiting()).toEqual([1]);
  });
});

describe("换新会话不重新弹（审查 #113 第 1 条）", () => {
  const H = (status: MessageStatus) =>
    makeMessage({ id: 3, sender: "system", sessionId: 1, status, text: "【系统】请写交接", meta: { event: "handover.requested", sessionId: 1, auto: true }, createdAt: T0 + 1_000 });

  it("waitingConversations：交接请求排队、送达、处理中，写交接时会话在忙：照旧算“等你”；换代期间来了真要处理的话：不算", () => {
    const idle = pmIdle(load(snapshot()));
    for (const status of ["queued", "delivered", "processing"] as const) {
      const state = activity(apply(idle, messageChange(0, "message.created", H(status))), 1, 1, "working", 1);
      expect(waitingConversations(state, {})).toEqual([1]);
    }
    const writing = activity(apply(idle, messageChange(0, "message.created", H("processing"))), 1, 1, "working", 1);
    const report = makeMessage({ id: 5, sender: "system", kind: "worker", sessionId: 1, status: "queued", text: "汇报", createdAt: T0 + 2_000 });
    expect(waitingConversations(apply(writing, messageChange(0, "message.created", report)), {})).toEqual([]);
  });

  it("没看的回复弹过一次通知后自动换会话：从交接请求到换完代都不退出“等你”，不再弹", () => {
    let state = pmIdle(load(snapshot()));
    const s = setup(activity(state, 1, 1, "working", 1));
    s.update(state);
    s.wait(WAITING_SETTLE_MS);
    expect(FakeNotification.instances).toHaveLength(1);

    const steps: ((st: HubState) => HubState)[] = [
      (st) => apply(st, messageChange(0, "message.created", H("queued"))),
      (st) => activity(st, 1, 1, "working", 1),
      (st) => apply(st, messageChange(0, "message.updated", H("delivered"))),
      (st) => apply(st, messageChange(0, "message.updated", H("processing"))),
      (st) => apply(st, messageChange(0, "message.created", makeMessage({ id: 4, text: "交接全文", meta: { handover: true }, createdAt: T0 + 2_000 }))),
      (st) => apply(st, messageChange(0, "message.updated", H("replied"))),
      (st) =>
        apply(
          st,
          messageChange(0, "message.created", makeMessage({ id: 5, sender: "system", sessionId: null, text: "交接全文", meta: { event: "session.renewed", sessionId: 4, fromSessionId: 1, turnStartId: 3 }, createdAt: T0 + 3_000 })),
        ),
      (st) => activity(st, 1, 1, "idle", 1),
      (st) => apply(st, sessionChange(0, makeSession({ sessionId: 4, conversationId: 1, pmId: 1, generation: 2, activity: "idle" }))),
    ];
    for (const step of steps) {
      state = step(state);
      s.update(state);
      expect(s.waiting()).toEqual([1]);
      s.wait(WAITING_SETTLE_MS);
    }
    expect(FakeNotification.instances).toHaveLength(1);
  });
});

describe("看过了", () => {
  it("网页在前台、正开着这个会话：不算；之后切走，又来了新消息并且停稳：重新算", () => {
    setForeground(true);
    const busy = load(snapshot());
    const s = setup(busy, 1);
    const idle = pmIdle(busy);
    s.update(idle, 1);
    s.wait(WAITING_SETTLE_MS * 2);
    expect(s.waiting()).toEqual([]);

    s.update(idle, 2); // 去看别的会话
    s.wait(WAITING_SETTLE_MS * 2);
    expect(s.waiting()).toEqual([]);

    vi.setSystemTime(T0 + 20_000);
    const busy2 = activity(idle, 1, 1, "working", 1);
    s.update(busy2, 2);
    const idle2 = apply(activity(busy2, 1, 1, "idle", 1), messageChange(0, "message.created", makeMessage({ id: 9, createdAt: T0 + 20_000 })));
    s.update(idle2, 2);
    s.wait(WAITING_SETTLE_MS);
    expect(s.waiting()).toEqual([1]);
  });

  it("网页在后台时，开着的会话不算看过；回到前台才算", () => {
    const busy = load(snapshot());
    const s = setup(busy, 1);
    s.update(pmIdle(busy), 1);
    s.wait(WAITING_SETTLE_MS);
    expect(s.waiting()).toEqual([1]);
    act(() => setForeground(true));
    expect(s.waiting()).toEqual([]);
  });

  it("“上次看”存在 localStorage 里", () => {
    setForeground(true);
    vi.setSystemTime(T0 + 7_000);
    setup(load(snapshot()), 1);
    expect(JSON.parse(localStorage.getItem(LAST_SEEN_KEY) ?? "{}")).toEqual({ 1: T0 + 7_000 });
  });
});

describe("网页重开", () => {
  it("localStorage 里看过的，不会又算“等你”；没看过的照样算，马上就算，不用再等 3 秒", () => {
    localStorage.setItem(LAST_SEEN_KEY, JSON.stringify({ 1: T0 }));
    const state = pmIdle(activity(load(snapshot()), 2, 2, "idle", 2));
    const s = setup(state);
    // 小林看过了；老马最后一条是用户发的，本来就不算。再加一条老马的 agent 消息
    expect(s.waiting()).toEqual([]);

    localStorage.setItem(LAST_SEEN_KEY, JSON.stringify({ 1: T0 - 10_000 }));
    const s2 = setup(state);
    expect(s2.waiting()).toEqual([1]);
  });

  it("localStorage 坏了或不能用：当作都没看过，不报错", () => {
    localStorage.setItem(LAST_SEEN_KEY, "不是 JSON");
    expect(() => setup(pmIdle(load(snapshot())))).not.toThrow();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    setForeground(true);
    expect(() => setup(pmIdle(load(snapshot())), 1)).not.toThrow();
  });
});

describe("标签页标题", () => {
  it("标题是“(N) 产品名”；没有时没有括号；存储键保持内部标识 agent-hub", () => {
    expect(LAST_SEEN_KEY).toBe("agent-hub:lastSeen");
    expect(NOTIFY_ENABLED_KEY).toBe("agent-hub:notifyEnabled");
    const busy = load(snapshot());
    const s = setup(busy);
    expect(document.title).toBe(PRODUCT_NAME);
    const one = pmIdle(busy);
    s.update(one);
    s.wait(WAITING_SETTLE_MS);
    expect(document.title).toBe(`(1) ${PRODUCT_NAME}`);
    const two = apply(activity(one, 2, 2, "idle", 2), messageChange(0, "message.created", makeMessage({ id: 21, conversationId: 2, createdAt: T0 - 1_000 })));
    s.update(two);
    s.wait(WAITING_SETTLE_MS);
    expect(document.title).toBe(`(2) ${PRODUCT_NAME}`);
    s.update(activity(two, 1, 1, "working", 1));
    expect(document.title).toBe(`(1) ${PRODUCT_NAME}`);
  });
});

describe("弹通知", () => {
  it("从“不算”变成“等你”时弹一次，标题是“<名字> 等你”，正文是它最后说的话，tag 按项目经理区分", () => {
    const busy = load(snapshot());
    const s = setup(busy);
    const idle = pmIdle(busy);
    s.update(idle);
    s.wait(WAITING_SETTLE_MS - 1);
    expect(FakeNotification.instances).toHaveLength(0);
    s.wait(1);
    expect(FakeNotification.instances).toHaveLength(1);
    expect(FakeNotification.last.title).toBe("小林: Your turn");
    expect(FakeNotification.last.options.body).toBe("做完了，你看看");
    expect(FakeNotification.last.options.tag).toBe("pm-1");
    // 再等也不会重复弹
    s.wait(WAITING_SETTLE_MS * 3);
    expect(FakeNotification.instances).toHaveLength(1);

    // 小林又忙了一轮、又停了：同一个 tag，会顶掉上一条
    const again = apply(activity(activity(idle, 1, 1, "working", 1), 1, 1, "idle", 1), messageChange(0, "message.created", makeMessage({ id: 5, text: "改好了", createdAt: T0 + 1 })));
    s.update(activity(idle, 1, 1, "working", 1));
    s.update(again);
    s.wait(WAITING_SETTLE_MS);
    expect(FakeNotification.instances).toHaveLength(2);
    expect(FakeNotification.last.options.tag).toBe("pm-1");

    // 老马：另一个 tag
    s.update(apply(activity(again, 2, 2, "idle", 2), messageChange(0, "message.created", makeMessage({ id: 21, conversationId: 2, createdAt: T0 + 2 }))));
    s.wait(WAITING_SETTLE_MS);
    expect(FakeNotification.last.title).toBe("老马: Your turn");
    expect(FakeNotification.last.options.tag).toBe("pm-2");
  });

  it("网页在前台，但开着的是另一个会话：照弹", () => {
    setForeground(true);
    const busy = load(snapshot());
    const s = setup(busy, 2);
    s.update(pmIdle(busy), 2);
    s.wait(WAITING_SETTLE_MS);
    expect(FakeNotification.instances).toHaveLength(1);
  });

  it("网页在后台，开着的就是这个会话：照弹", () => {
    const busy = load(snapshot());
    const s = setup(busy, 1);
    s.update(pmIdle(busy), 1);
    s.wait(WAITING_SETTLE_MS);
    expect(FakeNotification.instances).toHaveLength(1);
  });

  it("网页在前台、正开着这个会话：不弹", () => {
    setForeground(true);
    const busy = load(snapshot());
    const s = setup(busy, 1);
    s.update(pmIdle(busy), 1);
    s.wait(WAITING_SETTLE_MS * 2);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it("刚打开网页时本来就在“等你”的：不弹，只显示；以后再变成“等你”照弹", () => {
    const idle = pmIdle(load(snapshot()));
    const s = setup(idle);
    expect(s.waiting()).toEqual([1]);
    s.wait(WAITING_SETTLE_MS * 2);
    expect(FakeNotification.instances).toHaveLength(0);

    const busy = activity(idle, 1, 1, "working", 1);
    s.update(busy);
    s.update(apply(activity(busy, 1, 1, "idle", 1), messageChange(0, "message.created", makeMessage({ id: 5, createdAt: T0 + 1 }))));
    s.wait(WAITING_SETTLE_MS);
    expect(FakeNotification.instances).toHaveLength(1);
  });

  it("点通知：窗口回到前台，打开那个会话", () => {
    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    const busy = load(snapshot());
    const s = setup(busy);
    s.update(pmIdle(busy));
    s.wait(WAITING_SETTLE_MS);
    act(() => FakeNotification.last.onclick?.());
    expect(focus).toHaveBeenCalledOnce();
    expect(s.onOpen).toHaveBeenCalledWith(1, null);
  });
});

describe("通知权限", () => {
  it("权限是 default（还没问过）：不弹；拨开关才申请，批准了以后能弹", async () => {
    installFakeNotification("default");
    const busy = load(snapshot());
    const s = setup(busy);
    expect(s.result.current.notify.permission).toBe("default");
    s.update(pmIdle(busy));
    s.wait(WAITING_SETTLE_MS);
    expect(s.waiting()).toEqual([1]); // 左栏照常
    expect(FakeNotification.instances).toHaveLength(0);

    await act(async () => {
      await s.result.current.notify.setEnabled(true);
    });
    expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
    expect(s.result.current.notify.permission).toBe("granted");
    // 之后新的“等你”会弹
    const again = activity(pmIdle(busy), 1, 1, "working", 1);
    s.update(again);
    s.update(apply(activity(again, 1, 1, "idle", 1), messageChange(0, "message.created", makeMessage({ id: 5, createdAt: T0 + 1 }))));
    s.wait(WAITING_SETTLE_MS);
    expect(FakeNotification.instances).toHaveLength(1);
  });

  it("用户拒绝了：不弹，也不会再问；左栏和标题照常", async () => {
    installFakeNotification("default");
    FakeNotification.answer = "denied";
    const busy = load(snapshot());
    const s = setup(busy);
    await act(async () => {
      await s.result.current.notify.setEnabled(true);
    });
    expect(s.result.current.notify.permission).toBe("denied");
    s.update(pmIdle(busy));
    s.wait(WAITING_SETTLE_MS);
    expect(FakeNotification.instances).toHaveLength(0);
    expect(document.title).toBe(`(1) ${PRODUCT_NAME}`);
  });

  it("开关关掉后不弹，左栏和标题照常；再打开又能弹", async () => {
    const busy = load(snapshot());
    const s = setup(busy);
    expect(s.result.current.notify.enabled).toBe(true); // 已授权、没存过偏好：默认开
    await act(async () => {
      await s.result.current.notify.setEnabled(false);
    });
    expect(s.result.current.notify.enabled).toBe(false);
    expect(localStorage.getItem(NOTIFY_ENABLED_KEY)).toBe("0");
    s.update(pmIdle(busy));
    s.wait(WAITING_SETTLE_MS);
    expect(FakeNotification.instances).toHaveLength(0);
    expect(s.waiting()).toEqual([1]);
    expect(document.title).toBe(`(1) ${PRODUCT_NAME}`);

    await act(async () => {
      await s.result.current.notify.setEnabled(true);
    });
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled(); // 已授权，不再问
    expect(localStorage.getItem(NOTIFY_ENABLED_KEY)).toBe("1");
    const again = activity(pmIdle(busy), 1, 1, "working", 1);
    s.update(again);
    s.update(apply(activity(again, 1, 1, "idle", 1), messageChange(0, "message.created", makeMessage({ id: 5, createdAt: T0 + 1 }))));
    s.wait(WAITING_SETTLE_MS);
    expect(FakeNotification.instances).toHaveLength(1);
  });

  it("存的偏好：关着重开还是关；没存过值或值不认识就看授权（已授权是开，没问过是关）", () => {
    localStorage.setItem(NOTIFY_ENABLED_KEY, "0");
    expect(setup(load(snapshot())).result.current.notify.enabled).toBe(false);
    for (const dirty of ["abc", "true", "", "{}"]) {
      localStorage.setItem(NOTIFY_ENABLED_KEY, dirty);
      expect(setup(load(snapshot())).result.current.notify.enabled).toBe(true);
    }
    // 存的是开，但浏览器那边的授权没了：开关是关
    localStorage.setItem(NOTIFY_ENABLED_KEY, "1");
    installFakeNotification("default");
    expect(setup(load(snapshot())).result.current.notify.enabled).toBe(false);
  });

  it("弹的时候才看权限：中途在浏览器设置里关掉了，就不弹", () => {
    const busy = load(snapshot());
    const s = setup(busy);
    s.update(pmIdle(busy));
    FakeNotification.permission = "denied";
    s.wait(WAITING_SETTLE_MS);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it("new Notification 抛错（有的环境不让）：不影响别的", () => {
    const busy = load(snapshot());
    vi.stubGlobal(
      "Notification",
      Object.assign(
        function Boom() {
          throw new TypeError("Illegal constructor");
        },
        { permission: "granted", requestPermission: vi.fn() },
      ),
    );
    const s = setup(busy);
    s.update(pmIdle(busy));
    expect(() => s.wait(WAITING_SETTLE_MS)).not.toThrow();
    expect(s.waiting()).toEqual([1]);
  });

  it("浏览器没有 Notification：不报错，左栏和标题照常", () => {
    installFakeNotification(null);
    const busy = load(snapshot());
    const s = setup(busy);
    expect(s.result.current.notify.permission).toBe("unsupported");
    s.update(pmIdle(busy));
    s.wait(WAITING_SETTLE_MS);
    expect(s.waiting()).toEqual([1]);
    expect(document.title).toBe(`(1) ${PRODUCT_NAME}`);
  });
});
