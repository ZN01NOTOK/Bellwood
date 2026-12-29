import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  API_PATHS,
  pendingDecisionsOf,
  emptyRouterSlice,
  FILE_EXPIRED_TEXT,
  sentFileMime,
  serverInfoFor,
  type Deliverable,
  type DeviceInfo,
  type Message,
  type RouterDecisionItem,
  type RouterReportItem,
  type StateSnapshot,
  type TaskGraph,
  type TaskNode,
} from "../shared/index.ts";
import { App } from "./App.tsx";
import { AgentText } from "./components/Messages.tsx";
import { RouterDecisionCard } from "./components/RouterDecisionCard.tsx";
import { defaultLookOf } from "../shared/slimes.ts";
import { pointerClick } from "./test-pointer.ts";
import { SETTLE_MS } from "./limits.ts";
import { createClient } from "./client.ts";
import { ActiveTab } from "./components/ActiveTab.tsx";
import { DeliverableFiles } from "./components/Deliverables.tsx";
import { StepUserActionCard } from "./components/GraphActions.tsx";
import { DeviceScope } from "./device-scope.tsx";
import { activeWorkOf } from "./work-panel-model.ts";
import { resetQueryClient } from "./query-client.ts";
import {
  FakeApi,
  FakeWebSocket,
  installFakeNotification,
  installFakeWebSocket,
  makeConvSnapshot,
  makeMessage,
  makeWaitingCard,
  makePm,
  makeProject,
  makeSnapshot,
  messageChange,
  openFirstConversation,
} from "./test-utils.ts";

beforeAll(async () => { await import("./next/index.tsx"); });

async function press(name: string | RegExp) {
  const button = await screen.findByRole("button", { name });
  act(() => { vi.advanceTimersByTime(SETTLE_MS); });
  await pointerClick(button);
}

const LOCAL_ID = "00000000-0000-4000-8000-000000000001";
const TOKYO_ID = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";

let seq = 0;
function d(label: string, name: string, over: Partial<Deliverable> = {}): Deliverable {
  seq += 1;
  return {
    label,
    id: seq.toString(16).padStart(16, "0"),
    name,
    mime: sentFileMime(name),
    size: 100,
    href: `/tmp/${name}`,
    origin: { messageId: 7, index: seq % 4 },
    ...over,
  };
}

const plan = d("方案", "plan.md");
const verdict = d("验收结论", "verdict.md");
const shot = d("桌面截图", "desktop.png");
const rec = d("录屏", "rec.mp4");
const all = [plan, shot, verdict, rec];

beforeEach(() => {
  resetQueryClient();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.stubGlobal("fetch", vi.fn(async () => new Response("# 方案", { status: 200 })));
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const user = userEvent.setup();
const thumbOf = (root: HTMLElement, label: string) => within(root).getByRole("button", { name: label });

describe("DeliverableFiles", () => {
  it("md、pdf 显示成一行文件链接，标签是交付物的 label", () => {
    const pdf = d("评审记录", "review.pdf");
    const { container } = render(<DeliverableFiles deliverables={[plan, pdf, shot]} />);
    const docs = container.querySelector("[data-deliverable-documents]") as HTMLElement;
    expect(within(docs).getAllByRole("button").map((b) => b.textContent)).toEqual(["方案", "评审记录"]);
    expect(within(docs).getByRole("button", { name: "方案" })).toHaveAttribute("data-file-link");
  });

  it("png 显示成 96px 高的缩略图，点开预览窗看大图", async () => {
    const { container } = render(<DeliverableFiles deliverables={[shot]} />);
    const media = container.querySelector("[data-deliverable-media]") as HTMLElement;
    const img = within(media).getByRole("img", { name: "桌面截图" });
    expect(img).toHaveAttribute("src", API_PATHS.sentFile(shot.id, shot.name));
    expect(img).toHaveClass("h-(--deliverable-media-height)");
    await user.click(thumbOf(media, "桌面截图"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("img")).toHaveAttribute("src", `${API_PATHS.sentFile(shot.id, shot.name)}?inline=1`);
  });

  it("mp4 显示成带播放键的缩略图，点开预览窗里是原生播放器", async () => {
    const { container } = render(<DeliverableFiles deliverables={[rec]} />);
    const media = container.querySelector("[data-deliverable-media]") as HTMLElement;
    const thumb = media.querySelector("video") as HTMLVideoElement;
    expect(thumb).toHaveAttribute("preload", "metadata");
    expect(thumb.autoplay).toBe(false);
    const playBadge = media.querySelector("[data-play-badge]");
    expect(playBadge).toHaveClass("rounded-full", "bg-foreground", "text-primary-foreground", "ring-1", "ring-primary-foreground");
    expect(playBadge?.className).not.toContain("bg-black/");
    await user.click(thumbOf(media, "录屏"));
    const dialog = await screen.findByRole("dialog");
    const player = dialog.querySelector("video") as HTMLVideoElement;
    expect(player).toHaveAttribute("controls");
  });

  it("副本取不到（404）时显示“文件已过期”，不留破图", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ code: "not_found" }, { status: 404 }));
    const { container } = render(<DeliverableFiles deliverables={[shot, rec]} />);
    fireEvent.error(container.querySelector("img")!);
    fireEvent.error(container.querySelector("video")!);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("video")).toBeNull();
    await waitFor(() => expect(screen.getAllByText(FILE_EXPIRED_TEXT)).toHaveLength(2));
  });

  it("列表为空时不渲染任何东西", () => {
    const { container } = render(<DeliverableFiles deliverables={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("别的设备的条目，文件地址走那台设备的 client.url", () => {
    const { container } = render(
      <DeviceScope client={createClient(TOKYO_ID)} server={serverInfoFor("linux")}>
        <DeliverableFiles deliverables={[shot]} />
      </DeviceScope>,
    );
    expect(container.querySelector("img")).toHaveAttribute("src", `/d/${TOKYO_ID}${API_PATHS.sentFile(shot.id, shot.name)}`);
  });
});

function makeNode(over: Partial<TaskNode> & Pick<TaskNode, "key" | "title">): TaskNode {
  return {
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
  };
}

/** 卡片正文（不算下面的文件行）里能点开预览的文件链接；本机路径不留成普通链接。 */
function expectBodyFileLinks(card: HTMLElement, labels: string[]) {
  const links = [...card.querySelectorAll<HTMLElement>("[data-file-link]")].filter((el) => !el.closest("[data-deliverables]"));
  expect(links.map((el) => el.textContent)).toEqual(labels);
  expect(card.querySelector('a[href^="/tmp/"]')).toBeNull();
}

function gateGraph(): TaskGraph {
  return {
    id: 5,
    projectId: 10,
    pmId: 1,
    conversationId: 1,
    title: "交付物",
    status: "active",
    originMsgId: null,
    nodes: [
      makeNode({
        key: "impl",
        title: "实现",
        status: "waiting",
        waitingFor: "user",
        activeWorkerId: 31,
        workerIds: [31],
        artifact: { summary: "做完了", deliverables: all },
        gateQuestion: "请确认步骤「实现」的结果",
        gateOptions: ["通过", "打回"],
        gateSummaryMd: "**摘要**：做完了",
        gateRecommended: "通过",
        gateAskMessageId: 77,
        gateCheckpoint: true,
      }),
    ],
    edges: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    completedAt: null,
    readySince: null,
  };
}

const askMessage = (over: Partial<Message> & Pick<Message, "id">): Message =>
  makeMessage({ dedupeKey: `ask:1:${over.id}`, createdAt: 5_000, ...over });

async function bootApp(snapshot: StateSnapshot) {
  installFakeWebSocket();
  installFakeNotification("default");
  const api = new FakeApi(snapshot);
  api.install();
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).startsWith(API_PATHS.sentFile(plan.id, plan.name)) ? Promise.resolve(new Response("# Project plan")) : api.fetch(input, init));
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
  act(() => {
    for (const ws of FakeWebSocket.instances) if (ws.readyState === 0) ws.open();
  });
  await screen.findByRole("log", { name: "Messages" });
  return api;
}

const renderGateDialog = (graph: TaskGraph) => render(<StepUserActionCard graph={graph} node={graph.nodes[0]!} />);

const renderActiveGraph = (graph: TaskGraph, asks: Message[], onOpenAsk: (id: number) => void = () => {}) => (
  <ActiveTab work={activeWorkOf([graph], [])} workers={[]} asks={asks} onOpenAsk={onOpenAsk} onOpenWorker={() => {}} />
);

const LONG_DETAILS = "**交棒要点**：\n" + "改了卡片的顺序，".repeat(40) + "\n\n提交 `22f68fed` · PR https://github.com/o/r/pull/333";
const CHECKPOINT_TEXT = `**摘要**：做完了\n\n${LONG_DETAILS}`;

/** 拍板卡与简报正文始终完整展示（不折叠、无 Show more/Show less），未提及的交付物排在正文后面。 */
function expectFullBodyThenTrailingFiles(card: HTMLElement) {
  const files = card.querySelector<HTMLElement>("[data-deliverables]")!;
  expect(files).not.toBeNull();
  const lead = within(card).getByText(/做完了/);
  const details = within(card).getByText(/交棒要点/);
  expect(within(card).getByText(/22f68fed/)).toBeInTheDocument();
  expect(lead.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(details.compareDocumentPosition(files) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(card).queryByRole("button", { name: /Show (more|less)/ })).toBeNull();
}

describe("拍板卡与简报正文完整展开且文件嵌在相关段落旁", () => {
  it("全览弹窗的门禁卡：短细节与长细节都直接展示，无 Show more/Show less", () => {
    const graph = gateGraph();
    graph.nodes[0] = { ...graph.nodes[0]!, gateSummaryMd: "**摘要**：做完了\n\n提交 `22f68fed`" };
    renderGateDialog(graph);
    const card = screen.getByTestId("peel-gate-card");
    const files = card.querySelector<HTMLElement>("[data-deliverables]")!;
    const details = within(card).getByText(/22f68fed/);
    expect(details.compareDocumentPosition(files) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(card).queryByRole("button", { name: /Show (more|less)/ })).toBeNull();
  });

  it("全览弹窗的门禁卡：长正文同样完整展示不折叠", () => {
    const graph = gateGraph();
    graph.nodes[0] = { ...graph.nodes[0]!, gateSummaryMd: CHECKPOINT_TEXT };
    renderGateDialog(graph);
    expectFullBodyThenTrailingFiles(screen.getByTestId("peel-gate-card"));
  });

  it("正文按段落/列表项提及文件名或标签时，文件与截图直接嵌在对应文字下方，不堆到卡片末尾", async () => {
    const ask = askMessage({
      id: 58,
      text: "确认两块改动\n\n1. 架构见 plan.md。\n2. 效果见 desktop.png。\n\n还有一份通用附件。",
      meta: { needsUser: true, options: ["通过", "打回"], deliverables: [plan, shot, verdict] },
    });
    render(<AgentText message={ask} highlighted={false} canAnswer />);
    const card = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-ask-card]");
      expect(el).not.toBeNull();
      return el!;
    });
    const item1 = within(card).getByText(/架构见 plan\.md/);
    const planLink = within(card).getByRole("button", { name: "方案" });
    const item2 = within(card).getByText(/效果见 desktop\.png/);
    const shotThumb = within(card).getByRole("button", { name: "桌面截图" });
    const tail = within(card).getByText(/还有一份通用附件/);
    const verdictLink = within(card).getByRole("button", { name: "验收结论" });
    expect(item1.compareDocumentPosition(planLink) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(planLink.compareDocumentPosition(item2) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(item2.compareDocumentPosition(shotThumb) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(shotThumb.compareDocumentPosition(tail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tail.compareDocumentPosition(verdictLink) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("各处入口", () => {
  it("对话里的提问卡：AskMeta.deliverables 列在卡片正文下面", async () => {
    const ask = askMessage({
      id: 50,
      text: "方案好了，请验收\n\n补充说明",
      meta: { needsUser: true, options: ["通过", "打回"], deliverables: [plan, shot] },
    });
    render(<AgentText message={ask} highlighted={false} canAnswer />);
    const card = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-ask-card]");
      expect(el).not.toBeNull();
      return el!;
    });
    const files = card.querySelector<HTMLElement>("[data-deliverables]")!;
    expect(files).not.toBeNull();
    expect(within(files).getByRole("button", { name: "方案" })).toBeInTheDocument();
    expect(within(files).getByRole("img", { name: "桌面截图" })).toBeInTheDocument();
    // 在选项上面
    const options = within(card).getByRole("group", { name: "Options" });
    expect(files.compareDocumentPosition(options) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("对话里的提问卡：长正文完整展示不折叠，未提及的文件排在正文后面", async () => {
    const ask = askMessage({
      id: 53,
      text: `请确认步骤「实现」的结果\n\n${CHECKPOINT_TEXT}`,
      meta: { needsUser: true, options: ["通过", "打回"], deliverables: [plan, shot] },
    });
    render(<AgentText message={ask} highlighted={false} canAnswer />);
    const card = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-ask-card]");
      expect(el).not.toBeNull();
      return el!;
    });
    expectFullBodyThenTrailingFiles(card);
  });

  it("对话里的提问卡：正文里写了同一个本机链接时，链接能点开预览且下方不重复列同一文件", async () => {
    const ask = askMessage({
      id: 51,
      text: `请看[方案](${plan.href})再拍板`,
      meta: { needsUser: true, options: ["通过", "打回"], deliverables: [plan] },
    });
    render(<AgentText message={ask} highlighted={false} canAnswer />);
    const card = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-ask-card]");
      expect(el).not.toBeNull();
      return el!;
    });
    const titleLinks = [...card.querySelectorAll<HTMLElement>("[data-file-link]")].filter((el) => !el.closest("[data-deliverables]"));
    expect(titleLinks.map((el) => el.textContent)).toEqual(["方案"]);
    expect(card.querySelector(`a[href="${plan.href}"]`)).toBeNull();
    expect(card.querySelector("[data-deliverables]")).toBeNull();
  });

  describe("带文件的提问卡什么时候了结", () => {
    const question = () => screen.getByRole("group", { name: "Question" });
    const log = () => screen.getByRole("log", { name: "Messages" });
    async function open(...messages: Message[]) {
      vi.useFakeTimers({ toFake: ["performance"] });
      const snapshot = makeSnapshot({ conversations: [makeConvSnapshot(messages)] });
      openFirstConversation(snapshot);
      const api = await bootApp(snapshot);
      await within(log()).findByRole("button", { name: plan.name });
      const answers = (id: number) => {
        const item = snapshot.router?.items.find(row => row.kind === "decision" && row.askMessageId === id);
        expect(item).toBeDefined();
        return api.callsTo("POST", new RegExp(`^/api/router/items/${item!.id}/resolve$`));
      };
      return { api, answers };
    }
    async function expectPlanOpens() {
      await user.click(within(log()).getByRole("button", { name: plan.name }));
      const panel = await screen.findByRole("region", { name: plan.name });
      expect(await within(panel).findByText("Project plan")).toBeVisible();
    }
    const withPlan = (id: number) => askMessage({ id, text: "方案好了，请验收", meta: { needsUser: true, options: ["通过", "打回"], deliverables: [plan, shot] } });
    async function expectPlanPending() {
      const card = within(await screen.findByRole("group", { name: "Question" }));
      for (const name of [/通过/, /打回/]) {
        const button = await card.findByRole("button", { name });
        expect(button).toBeEnabled();
        expect(button).not.toHaveAttribute("aria-disabled", "true");
      }
    }

    it("keeps the question and its files when a normal message is sent", async () => {
      const { api, answers } = await open(withPlan(60));
      expect(within(question()).getByRole("button", { name: /通过/ })).not.toHaveAttribute("aria-disabled", "true");
      await press("Not now");
      const composer = screen.getByRole("textbox", { name: "Message" });
      fireEvent.change(composer, { target: { value: "先看看再说" } });
      await press("Send");
      await waitFor(() => expect(api.callsTo("POST", /\/conversations\/1\/messages$/)).toHaveLength(1));
      expect(answers(60)).toEqual([]);
      if (!screen.queryByRole("region", { name: "Work" })) await user.click(screen.getByRole("button", { name: "Show side panel" }));
      const work = await screen.findByRole("region", { name: "Work" });
      await user.click(await within(work).findByRole("button", { name: /方案好了/ }));
      await expectPlanPending();
      await expectPlanOpens();
    });

    it("answers only the second question and keeps the first one's files", async () => {
      const other = askMessage({ id: 62, text: "用 A 还是 B？", meta: { needsUser: true, options: ["A", "B"] } });
      const { answers } = await open(withPlan(61), other);
      expect(question()).toHaveTextContent("方案好了");
      await press("Next question");
      await press(/B$/);
      await waitFor(() => expect(answers(62)).toMatchObject([{ body: { optionIndex: 1 } }]));
      expect(answers(61)).toEqual([]);
      await expectPlanPending();
      expect(within(log()).getByRole("img", { name: shot.name })).toBeInTheDocument();
      await expectPlanOpens();
    });

    it("rechecks the blocker without answering the question or losing its files", async () => {
      const blocker = askMessage({ id: 64, text: "这台设备的 Antigravity 没登录", meta: { needsUser: true, blockerRef: { blockerId: 5 } } });
      const { api, answers } = await open(blocker, withPlan(65));
      expect(within(log()).getByText(blocker.text)).toBeInTheDocument();
      await press("Done");
      await waitFor(() => expect(api.callsTo("POST", /\/user-blockers\/5\/recheck$/)).toHaveLength(1));
      expect(answers(65)).toEqual([]);
      act(() => FakeWebSocket.last.push(messageChange(11, "message.updated", { ...blocker, meta: { ...blocker.meta, answered: true } })));
      await expectPlanPending();
      await expectPlanOpens();
    });

    it("keeps files above answers and closure notices after the question ends", async () => {
      await open(
        askMessage({ id: 63, text: "方案好了，请验收", meta: { needsUser: true, answered: true, options: ["通过", "打回"], chosenOption: "通过", answerNote: "看过了", deliverables: [plan] } }),
        askMessage({ id: 64, text: "截图对吗？", meta: { needsUser: true, answered: true, closed: true, deliverables: [shot] } }),
      );
      const entries = within(log());
      const answer = entries.getByText(/看过了/);
      expect(entries.getByRole("button", { name: plan.name }).compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const closed = entries.getByText("Question closed");
      expect(entries.getByRole("img", { name: shot.name }).compareDocumentPosition(closed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByRole("group", { name: "Question" })).toBeNull();
      await expectPlanOpens();
    });
  });

  it("全览弹窗的门禁卡：摘要里写了交付物的同一个本机链接，链接也能点开预览", () => {
    const graph = gateGraph();
    graph.nodes[0] = { ...graph.nodes[0]!, gateSummaryMd: `**摘要**：做完了，结论见[验收结论](${verdict.href})` };
    renderGateDialog(graph);
    expectBodyFileLinks(screen.getByTestId("peel-gate-card"), ["验收结论"]);
  });

  it("ActiveTab 里有对话提问卡时点等拍板步骤直接交给 onOpenAsk，无对话卡时在任务图下方就地展开拍板卡，再点收起", async () => {
    const graph = gateGraph();
    const onOpenAsk = vi.fn();
    const { rerender } = render(renderActiveGraph(graph, [makeMessage({ id: 77, meta: { needsUser: true } })], onOpenAsk));
    expect(screen.queryByTestId("peel-gate-card")).toBeNull();
    expect(document.querySelector("[data-deliverables]")).toBeNull();
    expect(screen.queryByText(/做完了/)).toBeNull();

    await user.click(within(screen.getByRole("region", { name: "交付物" })).getByRole("button", { name: "实现 Waiting on you" }));
    expect(onOpenAsk).toHaveBeenCalledExactlyOnceWith(77);
    expect(screen.queryByTestId("peel-gate-card")).toBeNull();
    expect(document.querySelector("[data-step-inspector]")).toBeNull();

    rerender(renderActiveGraph(graph, [], onOpenAsk));
    await user.click(within(screen.getByRole("region", { name: "交付物" })).getByRole("button", { name: "实现 Waiting on you" }));
    expect(onOpenAsk).toHaveBeenCalledOnce();
    expect(screen.getByTestId("peel-gate-card")).toBeInTheDocument();
    await user.click(within(screen.getByRole("region", { name: "交付物" })).getByRole("button", { name: "实现 Waiting on you" }));
    expect(screen.queryByTestId("peel-gate-card")).toBeNull();
  });

  it("全览弹窗的门禁卡：长正文完整展示不折叠", () => {
    const graph = gateGraph();
    graph.nodes[0] = { ...graph.nodes[0]!, gateSummaryMd: CHECKPOINT_TEXT };
    renderGateDialog(graph);
    expectFullBodyThenTrailingFiles(screen.getByTestId("peel-gate-card"));
  });

  it("全览弹窗的门禁卡列出该步 artifact.deliverables", () => {
    renderGateDialog(gateGraph());
    const card = screen.getByTestId("peel-gate-card");
    const files = card.querySelector<HTMLElement>("[data-deliverables]")!;
    expect(within(files).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["方案", "验收结论", "桌面截图", "录屏"]);
  });

  it("全览弹窗的门禁卡：长问题、长选项不把列撑得比卡宽（选项那列 grid-cols-1，长词能换行），Recommended 留在按钮里", () => {
    const longWord = "release/2026-11-16-hotfix-database-migration-rollback-plan-without-spaces-0123456789";
    const graph = gateGraph();
    graph.nodes[0] = { ...graph.nodes[0]!, gateQuestion: longWord, gateOptions: [longWord, "短"], gateRecommended: longWord, gateSummaryMd: "" };
    renderGateDialog(graph);
    const card = screen.getByTestId("peel-gate-card");
    const longOption = within(card).getByRole("button", { name: new RegExp(`^A\\s*${longWord}`) });
    expect(longOption.parentElement).toHaveClass("grid-cols-1");
    expect(within(longOption).getByText(longWord)).toHaveClass("[overflow-wrap:anywhere]");
    expect(within(longOption).getByText("Recommended")).toHaveClass("shrink-0");
    expect(within(card).getAllByText(longWord)[0]).toHaveClass("wrap-anywhere");
  });

  it("任务图卡片：同一张图里一步等拍板带文件、一步挂着要你动手的提醒卡，点选各自展示对应的卡", async () => {
    const graph = gateGraph();
    graph.nodes.push(
      makeNode({
        key: "verify",
        title: "验收",
        status: "waiting",
        waitingFor: "user",
        sortOrder: 1,
        artifact: { summary: "上一轮", deliverables: [rec] },
        userBlocker: { id: 5, kind: "vendor_signed_out", vendor: "agy", device: "东京", recheckedAs: null },
      }),
    );
    render(renderActiveGraph(graph, []));
    await user.click(screen.getByRole("button", { name: "实现, waiting on you" }));
    const gates = screen.getAllByTestId("peel-gate-card");
    expect(gates).toHaveLength(1);
    await user.click(within(gates[0]!.querySelector<HTMLElement>("[data-deliverables]")!).getByRole("button", { name: "方案" }));
    await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(1));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await user.click(screen.getByRole("button", { name: "验收, waiting on you" }));
    const reminder = screen.getByTestId("user-blocker-card");
    expect(within(reminder).getByRole("button", { name: "Done" })).toBeEnabled();
    expect(reminder.querySelector("[data-deliverables]")).toBeNull();
    expect(screen.queryByTestId("peel-gate-card")).toBeNull();
  });

  describe("总助", () => {
    function decisionItem(over: Partial<RouterDecisionItem> = {}): RouterDecisionItem {
      return {
        id: 101,
        kind: "decision",
        status: "pending",
        pmId: 1,
        projectId: 10,
        conversationId: 1,
        question: "方案标准改好了，请验收",
        context: "",
        options: ["通过", "打回"],
        askMessageId: null,
        resolution: null,
        createdAt: Date.now() - 60_000,
        updatedAt: Date.now() - 60_000,
        ...over,
      };
    }
    function reportItem(over: Partial<RouterReportItem> = {}): RouterReportItem {
      return {
        id: 201,
        kind: "report",
        status: "archived",
        pmId: 1,
        projectId: 10,
        conversationId: 1,
        summary: "任务图 #22 做完了",
        links: [{ label: "PR #333", target: "https://github.com/o/r/pull/333" }],
        createdAt: Date.now() - 30_000,
        updatedAt: Date.now() - 30_000,
        ...over,
      };
    }
    function snapshotWith(over: Partial<StateSnapshot>): StateSnapshot {
      return makeSnapshot({
        pms: [makePm({ id: 1, name: "小林" })],
        projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
        conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
        ...over,
      });
    }

    /** 本机 + 可选的 Tokyo：Tokyo 的接口走 /d/<编号>/ 代理。 */
    function installFleet(local: StateSnapshot, tokyo?: StateSnapshot) {
      installFakeWebSocket();
      installFakeNotification("default");
      const localApi = new FakeApi(local);
      const tokyoApi = tokyo ? new FakeApi(tokyo) : null;
      const devices: DeviceInfo[] = [
        { id: LOCAL_ID, name: "MacBook", self: true, platform: "darwin", online: true, link: "local" as const, fingerprint: null },
        ...(tokyoApi ? [{ id: TOKYO_ID, name: "Tokyo", self: false, platform: "linux", online: true, link: "relay" as const, fingerprint: null }] : []),
      ];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          const url = new URL(String(input), "http://127.0.0.1:1");
          if (url.pathname === "/api/devices") return new Response(JSON.stringify({ devices }), { status: 200, headers: { "content-type": "application/json" } });
          const peer = /^\/d\/([^/]+)(\/.*)$/.exec(url.pathname);
          if (peer && tokyoApi) return tokyoApi.fetch(peer[2]! + url.search, init);
          if (url.pathname === "/api/router/commands") {
            return new Response(JSON.stringify({ commands: [], nextCursor: null, hasMore: false }), { status: 200, headers: { "content-type": "application/json" } });
          }
          return localApi.fetch(input, init);
        }),
      );
    }

    async function openRouter() {
      vi.useFakeTimers({ toFake: ["performance"] });
      await act(async () => render(<App />));
      await screen.findByRole("region", { name: "Router" });
      act(() => {
        for (const ws of FakeWebSocket.instances) if (ws.readyState === 0) ws.open();
      });
    }
    const card = () => screen.findByRole("group", { name: "Question" });
    const briefing = async () => (await screen.findByRole("button", { name: "PR #333" })).closest("section")!;
    const file = (root: HTMLElement, name: string) => within(root).getByRole("button", { name });
    function expectLongBody(root: HTMLElement) {
      const lead = within(root).getByText(/做完了/);
      const details = within(root).getByText(/交棒要点/);
      expect(within(root).getByText(/22f68fed/)).toBeVisible();
      expect(lead.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(details.compareDocumentPosition(file(root, plan.name)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(within(root).queryByRole("button", { name: /Show (more|less)/ })).toBeNull();
    }

    it("shows the files of each question when paging between a decision and a gate", async () => {
      const item = decisionItem({ deliverables: [verdict] });
      installFleet(snapshotWith({ router: { ...emptyRouterSlice(), items: [item] }, activeTaskGraphs: [gateGraph()] }));
      await openRouter();
      const first = await card();
      const gateFirst = first.textContent!.includes("请确认步骤");
      const check = (root: HTMLElement, gate: boolean) => {
        expect(root).toHaveTextContent(gate ? "请确认步骤「实现」的结果" : item.question);
        expect(file(root, gate ? rec.name : verdict.name)).toBeVisible();
        if (!gate) expect(within(root).queryByText(rec.name)).toBeNull();
      };
      check(first, gateFirst);
      await press("Next question");
      check(await card(), !gateFirst);
    });

    it("offers one file card per local reference in the question and the briefing", async () => {
      const item = decisionItem({ context: `请看[方案](${plan.href})`, deliverables: [plan] });
      const report = reportItem({ summary: `做完了，结论见[验收结论](${verdict.href})`, deliverables: [verdict] });
      installFleet(snapshotWith({ router: { ...emptyRouterSlice(), items: [item, report] } }));
      await openRouter();
      for (const [root, copy] of [[await card(), plan], [await briefing(), verdict]] as const) {
        expect(root).toHaveTextContent(copy.label);
        expect(file(root, copy.name)).toBeEnabled();
        expect(root.querySelector(`a[href="${copy.href}"]`)).toBeNull();
      }
    });

    it("shows report files and opens the linked PR", async () => {
      const browser = vi.spyOn(window, "open").mockReturnValue(null);
      installFleet(snapshotWith({ router: { ...emptyRouterSlice(), items: [reportItem({ deliverables: [plan, rec] })] } }));
      await openRouter();
      const report = await briefing();
      expect(file(report, plan.name)).toBeVisible();
      expect(file(report, rec.name)).toBeVisible();
      await user.click(file(report, "PR #333"));
      expect(browser).toHaveBeenCalledWith("https://github.com/o/r/pull/333", "_blank", "noopener");
    });

    it("keeps the whole checkpoint before the files, with the downstream count on mobile", async () => {
      const graph = gateGraph();
      graph.nodes[0] = { ...graph.nodes[0]!, gateSummaryMd: CHECKPOINT_TEXT };
      graph.nodes.push(makeNode({ key: "verify", title: "验收" }));
      graph.edges.push({ fromKey: "impl", toKey: "verify" });
      const snapshot = snapshotWith({ activeTaskGraphs: [graph] });
      const entry = {
        card: makeWaitingCard(), decision: pendingDecisionsOf(snapshot)[0]!, deviceId: "local", deviceKey: "", deviceName: "Local", self: true, online: true, look: defaultLookOf(1),
      };
      const mobile = render(<RouterDecisionCard entry={entry} multiDevice={false} busy={false} error={null} onNoteFocus={vi.fn()} onNoteChange={vi.fn()} onSubmit={vi.fn()} onOpenConversation={vi.fn()} />);
      expectFullBodyThenTrailingFiles(screen.getByRole("article"));
      expect(screen.getByText("1 downstream step waiting")).toBeVisible();
      mobile.unmount();
      installFleet(snapshot);
      await openRouter();
      expectLongBody(await card());
    });

    it("shows the full briefing before the files and PR", async () => {
      installFleet(snapshotWith({ router: { ...emptyRouterSlice(), items: [reportItem({ summary: CHECKPOINT_TEXT, deliverables: [plan, rec] })] } }));
      await openRouter();
      expectLongBody(await briefing());
    });

    it("shows one-line summaries with the PR without folding", async () => {
      installFleet(snapshotWith({ router: { ...emptyRouterSlice(), items: [reportItem({ deliverables: [plan] })] } }));
      await openRouter();
      const report = await briefing();
      expect(report).toHaveTextContent("任务图 #22 做完了");
      expect(within(report).queryByRole("button", { name: /Show (more|less)/ })).toBeNull();
    });

    it("别的设备的拍板卡，缩略图地址走那台设备的代理", async () => {
      const local = snapshotWith({});
      const tokyo = makeSnapshot({
        pms: [makePm({ id: 2, name: "阿青" })],
        projects: [makeProject({ id: 20, name: "tokyo-api", pmId: 2, conversationId: 2 })],
        conversations: [makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 20, title: "阿青" } })],
        router: { ...emptyRouterSlice(), items: [decisionItem({ id: 901, pmId: 2, projectId: 20, conversationId: 2, deliverables: [shot] })] },
      });
      installFleet(local, tokyo);
      await openRouter();
      const img = await within(await card()).findByRole("img", { name: shot.name });
      expect(img).toHaveAttribute("src", `/d/${TOKYO_ID}${API_PATHS.sentFile(shot.id, shot.name)}`);
    });

    it("shows older decisions and reports without file cards", async () => {
      installFleet(snapshotWith({ router: { ...emptyRouterSlice(), items: [decisionItem(), reportItem()] } }));
      await openRouter();
      const question = await card();
      const report = await briefing();
      expect(question).toHaveTextContent("方案标准改好了，请验收");
      expect(report).toHaveTextContent("任务图 #22 做完了");
      for (const root of [question, report]) expect(root.querySelector(".t-file, img")).toBeNull();
    });
  });
});
