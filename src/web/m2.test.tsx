import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverInfoFor, type StateSnapshot, type WsServerMessage } from "../shared/index.ts";
import { App } from "./App.tsx";
import { SETTLE_MS } from "./limits.ts";
import { pointerClick } from "./test-pointer.ts";
import {
  FakeApi,
  FakeWebSocket,
  changeOf,
  installFakeWebSocket,
  makeConvSnapshot,
  makeFolder,
  makeMessage,
  makePersonaChange,
  makePersonaView,
  makePm,
  makeProject,
  makeSession,
  makeSnapshot,
  makeSystemMessage,
  makeUserMessage,
  messageChange,
  openFirstConversation,
  sessionChange,
} from "./test-utils.ts";

let api: FakeApi;

async function boot(snapshot: StateSnapshot = twoPms()) {
  await import("./next/index.tsx");
  openFirstConversation(snapshot);
  api = new FakeApi(snapshot);
  api.install();
  installFakeWebSocket();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  await screen.findByRole("navigation", { name: "Projects" });
  return FakeWebSocket.last;
}

function push(ws: FakeWebSocket, msg: WsServerMessage) {
  act(() => ws.push(msg));
}

/** 两个项目经理：小林（对话 1，项目 foo，文件夹 /work/foo、/work/docs），阿周（对话 2，还没有项目）。阿周最后一条消息更新。 */
function twoPms(): StateSnapshot {
  return makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "阿周" })],
    projects: [makeProject({ id: 1, name: "foo", pmId: 1, conversationId: 1 })],
    folders: [
      makeFolder({ id: 2, projectId: 1, path: "/work/docs", isMain: false }),
      makeFolder({ id: 1, projectId: 1, path: "/work/foo", isMain: true }),
    ],
    conversations: [
      makeConvSnapshot([makeMessage({ id: 1, conversationId: 1, text: "小林在", createdAt: 5_000 })], {
        conversation: { id: 1, pmId: 1, title: "小林" },
      }),
      makeConvSnapshot([makeMessage({ id: 2, conversationId: 2, text: "阿周在", createdAt: 9_000 })], {
        conversation: { id: 2, pmId: 2, title: "阿周" },
      }),
    ],
  });
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const nav = () => screen.getByRole("navigation", { name: "Projects" });
const navRows = () => within(nav()).getAllByRole("listitem");
const inNav = (name: RegExp, scope = nav()) => within(scope).getByText(name).closest("button")!;
const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));
const create = () => pointerClick(button(/^New project manager on /));

async function folder(path: string) {
  await pointerClick(button("Main folder"));
  await userEvent.type(screen.getByRole("textbox", { name: "Folder path" }), path + "{Enter}");
}


beforeEach(() => {
  vi.stubGlobal("innerWidth", 1440);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Sidebar", () => {
  it("lists managers in recent order without message snippets", async () => {
    await boot();
    const items = navRows();
    expect(items.map((b) => b.textContent)).toEqual([expect.stringContaining("阿周"), expect.stringContaining("小林")]);
    expect(items[0]).not.toHaveTextContent("阿周在");
    expect(items[1]).not.toHaveTextContent("小林在");
    expect(within(nav()).queryByRole("region", { name: "Pinned" })).not.toBeInTheDocument();
    expect(within(nav()).queryByRole("region", { name: "Archived" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "新建项目" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^New project manager on / })).toBeInTheDocument();
  });

  it("新项目经理：推 pm.created 和 conversation.created，左栏多一行", async () => {
    const ws = await boot();
    push(ws, changeOf(11, "pm.created", { pm: makePm({ id: 7, name: "阿明" }) }));
    push(ws, changeOf(12, "conversation.created", { conversation: makeConvSnapshot([], { conversation: { id: 7, pmId: 7, title: "阿明" } }).conversation }));
    expect(inNav(/阿明/)).toBeInTheDocument();
  });
});

describe("New project manager", () => {
  it("名字必填；没有模式选择器；提交发 POST /api/pms，成功后跳到它的私聊", async () => {
    const user = userEvent.setup();
    const ws = await boot();
    await create();
    const dialog = screen.getByRole("dialog", { name: "New project manager" });
    expect(within(dialog).queryByRole("combobox", { name: "Mode" })).toBeNull();
    // 名字空：不能提交
    expect(within(dialog).getByRole("button", { name: "Create" })).toHaveAttribute("aria-disabled", "true");
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "  阿明 ");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(api.callsTo("POST", /^\/api\/pms$/)).toHaveLength(1));
    expect(api.callsTo("POST", /^\/api\/pms$/)[0]?.body).toEqual({ name: "阿明", vendor: "claude", persona: "" });
    // 服务端先把变化推过来，响应随后到
    push(ws, changeOf(11, "pm.created", { pm: makePm({ id: 50, name: "阿明" }) }));
    push(ws, changeOf(12, "conversation.created", { conversation: makeConvSnapshot([], { conversation: { id: 50, pmId: 50, title: "阿明" } }).conversation }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("region", { name: "阿明" })).toBeInTheDocument();
    expect(inNav(/阿明/)).toHaveAttribute("aria-current", "true");
  });

  describe("主文件夹的“选择…”按钮", () => {
    async function openDialog() {
      const user = userEvent.setup();
      await boot();
      await create();
      const dialog = screen.getByRole("dialog", { name: "New project manager" });
      await user.click(button("Main folder"));
      return { user, dialog, input: screen.getByRole("textbox", { name: "Folder path" }), button: button("Choose…") };
    }

    it("点了：请求守护进程弹窗，选中的路径填进输入框；输入框里已有的路径当起点；创建时带上", async () => {
      const { user, input, button } = await openDialog();
      await user.type(input, "/work/start");
      await user.click(button);
      await waitFor(() => expect(input).toHaveValue("/Users/me/picked"));
      expect(api.callsTo("POST", /^\/api\/pick-folder$/).map((c) => c.body)).toEqual([{ startDir: "/work/start" }]);
      await user.keyboard("{Escape}");
      await user.type(screen.getByRole("textbox", { name: "Name" }), "阿明");
      await user.click(screen.getByRole("button", { name: "Create" }));
      await waitFor(() => expect(api.callsTo("POST", /^\/api\/pms$/)).toHaveLength(1));
      expect(api.callsTo("POST", /^\/api\/pms$/)[0]?.body).toMatchObject({ folder: "/Users/me/picked" });
    });

    it("输入框是空的：不带起点", async () => {
      const { user, button } = await openDialog();
      await user.click(button);
      await waitFor(() => expect(api.callsTo("POST", /^\/api\/pick-folder$/)).toHaveLength(1));
      expect(api.callsTo("POST", /^\/api\/pick-folder$/)[0]?.body).toEqual({});
    });

    it("取消（path 是 null）：输入框不变，不报错", async () => {
      const { user, input, button } = await openDialog();
      await user.type(input, "/work/keep");
      api.pickFolder = () => ({ status: 200, body: { path: null } });
      await user.click(button);
      await waitFor(() => expect(api.callsTo("POST", /^\/api\/pick-folder$/)).toHaveLength(1));
      await waitFor(() => expect(button).not.toHaveAttribute("aria-disabled"));
      expect(input).toHaveValue("/work/keep");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("窗口开着的时候按钮不能点；选完恢复", async () => {
      const { user, button } = await openDialog();
      let finish: (r: { status: number; body: unknown }) => void = () => {};
      api.pickFolder = () => new Promise((r) => (finish = r));
      await user.click(button);
      await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
      await user.click(button);
      expect(api.callsTo("POST", /^\/api\/pick-folder$/)).toHaveLength(1);
      finish({ status: 200, body: { path: "/a/b" } });
      await waitFor(() => expect(button).not.toHaveAttribute("aria-disabled"));
    });

    it("出错：在这一行下面显示原因，输入框不变；再点一次会清掉原因", async () => {
      const { user, input, button } = await openDialog();
      await user.type(input, "/work/keep");
      api.pickFolder = () => ({ status: 409, body: { error: "已经有一个选择文件夹的窗口开着了" } });
      await user.click(button);
      expect(await screen.findByRole("alert")).toHaveTextContent("已经有一个选择文件夹的窗口开着了");
      expect(input).toHaveValue("/work/keep");
      api.pickFolder = () => ({ status: 200, body: { path: "/x" } });
      await user.click(button);
      await waitFor(() => expect(input).toHaveValue("/x"));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  it("服务端不是 macOS（Linux 服务器）：没有“选择…”，主文件夹只能手填，创建时照样带上路径", async () => {
    const user = userEvent.setup();
    await boot({ ...twoPms(), server: serverInfoFor("linux") });
    await create();
    const dialog = screen.getByRole("dialog", { name: "New project manager" });
    expect(within(dialog).queryByRole("button", { name: "Choose…" })).not.toBeInTheDocument();
    await folder("/srv/code/foo");
    await user.type(screen.getByRole("textbox", { name: "Name" }), "阿明");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(api.callsTo("POST", /^\/api\/pms$/)).toHaveLength(1));
    expect(api.callsTo("POST", /^\/api\/pms$/)[0]?.body).toMatchObject({ folder: "/srv/code/foo" });
    expect(api.callsTo("POST", /^\/api\/pick-folder$/)).toHaveLength(0);
  });

  it("响应比变化先到：先停在原来的对话，变化到了之后自动切过去", async () => {
    const user = userEvent.setup();
    const ws = await boot();
    await create();
    await user.type(screen.getByRole("textbox", { name: "Name" }), "阿明");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    push(ws, changeOf(11, "pm.created", { pm: makePm({ id: 50, name: "阿明" }) }));
    push(ws, changeOf(12, "conversation.created", { conversation: makeConvSnapshot([], { conversation: { id: 50, pmId: 50, title: "阿明" } }).conversation }));
    expect(screen.getByRole("region", { name: "阿明" })).toBeInTheDocument();
  });

  it("填了主文件夹：请求体带 folder（去掉首尾空白）；没填就不带", async () => {
    const user = userEvent.setup();
    await boot();
    await create();
    await user.type(screen.getByRole("textbox", { name: "Name" }), "阿明");
    await folder("  ~/code/foo ");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(api.callsTo("POST", /^\/api\/pms$/)).toHaveLength(1));
    expect(api.callsTo("POST", /^\/api\/pms$/)[0]?.body).toEqual({
      name: "阿明",
      vendor: "claude",
      persona: "",
      folder: "~/code/foo",
    });
  });

  it("主文件夹不存在（400）：表单里显示原因，不关表单，左栏不多", async () => {
    const user = userEvent.setup();
    await boot();
    api.createPm = () => ({ status: 400, body: { error: "文件夹不存在，请先建好：/nope", code: "invalid" } });
    await create();
    await user.type(screen.getByRole("textbox", { name: "Name" }), "阿明");
    await folder("/nope");
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("文件夹不存在，请先建好：/nope");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(navRows()).toHaveLength(2);
  });

  it("名字重复等失败（409）：表单里显示原因，不关，可以改了再交", async () => {
    const user = userEvent.setup();
    await boot();
    api.createPm = () => ({ status: 409, body: { error: "已经有叫“阿明”的项目经理", code: "conflict" } });
    await create();
    await user.type(screen.getByRole("textbox", { name: "Name" }), "阿明");
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("已经有叫“阿明”的项目经理");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create" })).not.toHaveAttribute("aria-disabled");
  });

  it("网络断了：显示错误，不关表单", async () => {
    const user = userEvent.setup();
    await boot();
    await create();
    await user.type(screen.getByRole("textbox", { name: "Name" }), "阿明");
    // 打开表单时会拉一次模型名单（“创建”要看选着的厂商这台能不能用），拉完再让下一次请求断网
    await waitFor(() => expect(api.calls.some((c) => c.path === "/api/models")).toBe(true));
    api.fetch.mockImplementationOnce(async () => {
      throw new TypeError("Failed to fetch");
    });
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("重新打开表单：上一次的名字和错误都清掉", async () => {
    const user = userEvent.setup();
    await boot();
    await create();
    await user.type(screen.getByRole("textbox", { name: "Name" }), "阿明");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await create();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("");
  });
});

async function profile() {
  await pointerClick(inNav(/小林/));
  const chat = screen.getByRole("region", { name: "小林" });
  await pointerClick(within(chat).getByRole("button", { name: "小林" }));
  await screen.findByRole("menu", { name: "Project" });
  expect(inNav(/小林/)).toHaveAttribute("aria-current", "true");
}

async function openRow(name: string) {
  if (name !== "MEMORY.md") return pointerClick(await screen.findByRole("menuitem", { name: new RegExp("^" + name) }));
  const row = await screen.findByRole("group", { name });
  const target = await within(row).findByRole("button");
  await waitFor(() => expect(target).not.toHaveAttribute("aria-disabled", "true"));
  await pointerClick(target);
}

async function memory() {
  await profile();
  await openRow("Memory");
  await openRow("MEMORY.md");
  return screen.findByRole("textbox", { name: "MEMORY.md" });
}

describe("Project info", () => {
  it("keeps the folder list in the profile and opens it in main-folder order", async () => {
    await boot();
    expect(screen.queryByText("/work/foo")).toBeNull();
    await profile();
    await openRow("Folders");
    const folders = await screen.findByRole("region", { name: "Folders" });
    expect(within(folders).getAllByRole("group").map(row => row.textContent)).toEqual([
      expect.stringContaining("foo"), expect.stringContaining("docs"),
    ]);
    await pointerClick(inNav(/阿周/));
    expect(screen.getByRole("region", { name: "阿周" })).toBeVisible();
    expect(folders).not.toBeInTheDocument();
  });

  it("preserves a memory draft on failure, saves just the text and offers Undo", async () => {
    await boot();
    const original = "- [rule] 旧";
    const next = "- [rule] 多用列表";
    api.getPersona = () => ({ status: 200, body: makePersonaView({ text: original }) });
    const box = await memory();
    expect(box).toHaveValue(original);
    const user = userEvent.setup();
    await user.clear(box);
    await user.type(box, original.replace("[", "[["));
    expect(button("Save")).toHaveAttribute("aria-disabled", "true");
    await user.clear(box);
    await user.type(box, next.replace("[", "[["));
    api.putPersona = () => ({ status: 400, body: { error: "记忆太长", code: "invalid" } });
    await pointerClick(button("Save"));
    expect(await screen.findByRole("alert")).toHaveTextContent("记忆太长");
    expect(box).toHaveValue(next);
    api.putPersona = () => ({ status: 200, body: { changed: true, persona: makePersonaView({
      text: next, changes: [makePersonaChange({ id: 8, actor: "user", textBefore: original, textAfter: next })], revertableChangeId: 8,
    }) } });
    await pointerClick(button("Save"));
    expect(await screen.findByText("Saved")).toBeVisible();
    expect(api.callsTo("PUT", /persona$/).map(c => c.body)).toEqual([{ text: next }, { text: next }]);
    expect(button("Save")).toHaveAttribute("aria-disabled", "true");
    await pointerClick(button("Undo"));
    await waitFor(() => expect(api.callsTo("POST", /persona-changes\/8\/revert$/)).toHaveLength(1));
  });

  it("refreshes saved memory without overwriting local changes", async () => {
    const ws = await boot();
    let text = "first";
    api.getPersona = () => ({ status: 200, body: makePersonaView({ text }) });
    const box = await memory();
    const update = (seq: number) => push(ws, changeOf(seq, "pm.updated", { pm: makePm({ name: "小林" }) }));
    text = "second";
    update(11);
    await waitFor(() => expect(box).toHaveValue(text));
    await userEvent.type(box, " draft");
    const reads = api.callsTo("GET", /persona$/).length;
    text = "third";
    update(12);
    await waitFor(() => expect(api.callsTo("GET", /persona$/)).toHaveLength(reads + 1));
    expect(box).toHaveValue("second draft");
    await pointerClick(button("Save"));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Save over the newer version?");
    expect(api.callsTo("PUT", /persona$/)).toHaveLength(0);
  });

  it("keeps the selected model through failure, saves once on retry and refreshes the composer", async () => {
    await boot();
    api.getPersona = () => ({ status: 200, body: makePersonaView({ model: "opus" }) });
    await pointerClick(inNav(/小林/));
    await pointerClick(await screen.findByRole("button", { name: /^Model: / }));
    await pointerClick(await screen.findByRole("menuitem", { name: /^Model: / }));
    await pointerClick(await screen.findByRole("menuitemradio", { name: /sonnet/i }));
    expect(api.callsTo("PUT", /persona$/)).toHaveLength(0);
    api.putPersona = () => ({ status: 400, body: { error: "Invalid model" } });
    await pointerClick(button("Save"));
    expect(await screen.findByText(/Invalid model/)).toBeVisible();
    api.putPersona = () => ({ status: 200, body: { changed: true, persona: makePersonaView({ model: "sonnet" }) } });
    await pointerClick(button("Save"));
    await waitFor(() => expect(screen.getByRole("button", { name: /^Model: / })).toHaveTextContent(/sonnet/i));
    const submitted = { vendor: "claude", model: "sonnet", effort: null };
    expect(api.callsTo("PUT", /persona$/).map(c => c.body)).toEqual([submitted, submitted]);
  });

  it.each(["New session", "Archive"])("confirms %s before posting", async verb => {
    await boot();
    await profile();
    const path = verb === "Archive" ? /pms\/1\/archive$/ : /pms\/1\/renew-session$/;
    for (const choice of ["Cancel", verb]) {
      if (!screen.queryByRole("menuitem", { name: verb })) await profile();
      await pointerClick(screen.getByRole("menuitem", { name: verb }));
      const dialog = await screen.findByRole("alertdialog", { name: verb });
      expect(api.callsTo("POST", path)).toHaveLength(0);
      await settle();
      await pointerClick(within(dialog).getByRole("button", { name: choice }));
    }
    await waitFor(() => expect(api.callsTo("POST", path)).toHaveLength(1));
  });

  const request = (status: "queued" | "processing" | "replied") =>
    makeSystemMessage({ id: 30, conversationId: 1, text: "【系统】请写交接……", status, event: { event: "handover.requested", sessionId: 1 } });

  /** 写交接那一轮 agent 的话（账本记了 meta.handover）。 */
  const handoverText = (id: number, text: string, createdAt: number) => makeMessage({ id, conversationId: 1, text, meta: { handover: true }, createdAt });
  const renewedLine = (id: number, text: string, createdAt: number) =>
    makeSystemMessage({ id, conversationId: 1, text, createdAt, event: { event: "session.renewed", sessionId: 2, fromSessionId: 1, turnStartId: 30, auto: true } });

  it("左栏：写交接的请求、交接全文、换代那一行都不显示，也不把这个对话顶到最上面", async () => {
    const ws = await boot();
    push(ws, messageChange(11, "message.created", { ...request("processing"), createdAt: 20_000, meta: { event: "handover.requested", sessionId: 1, auto: true } }));
    push(ws, messageChange(12, "message.created", handoverText(31, "交接全文：暗号是蓝鲸", 21_000)));
    push(ws, messageChange(13, "message.updated", { ...request("replied"), createdAt: 20_000 }));
    push(ws, messageChange(14, "message.created", renewedLine(32, "交接全文：暗号是蓝鲸", 22_000)));
    expect(navRows().map((b) => b.textContent)).toEqual([expect.stringContaining("阿周"), expect.stringContaining("小林")]);
    expect(within(nav()).queryByText(/交接|Handed off/)).not.toBeInTheDocument();
    expect(screen.queryByText(/请写交接/)).toBeNull();
  });
});

describe("Chat delivery", () => {
  const failed = makeUserMessage({ id: 5, status: "failed", failureReason: "spawn_failed: nope" });
  const snapshot = () => makeSnapshot({ conversations: [makeConvSnapshot([failed])] });
  async function retry() {
    const again = await screen.findByRole("button", { name: "Try again" });
    await settle();
    await pointerClick(again);
  }

  it("retries the failed message once and accepts another failure after it queues", async () => {
    const ws = await boot(snapshot());
    await retry();
    expect(api.callsTo("POST", /messages\/5\/retry$/).map(c => c.body)).toEqual([undefined]);
    expect(button("Try again")).toHaveAttribute("aria-busy", "true");
    push(ws, messageChange(11, "message.updated", { ...failed, status: "queued", failureReason: null }));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    push(ws, messageChange(12, "message.updated", failed));
    expect(button("Try again")).not.toHaveAttribute("aria-busy", "true");
    expect(screen.getByTitle("spawn_failed: nope")).toBeInTheDocument();
  });

  it("unlocks retry after a refusal", async () => {
    await boot(snapshot());
    api.retryMessage = () => ({ status: 409, body: { error: "Conflict", code: "conflict" } });
    await retry();
    await waitFor(() => expect(button("Try again")).not.toHaveAttribute("aria-busy", "true"));
    api.retryMessage = id => ({ status: 202, body: { messageId: id } });
    await retry();
    expect(api.callsTo("POST", /messages\/5\/retry$/)).toHaveLength(2);
  });

  it("reuses the client id for a message that never reached the ledger", async () => {
    await boot(makeSnapshot());
    api.postMessage = () => ({ status: 500, body: { error: "boom" } });
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "你好{Enter}");
    await retry();
    expect(api.callsTo("POST", /retry$/)).toHaveLength(0);
    const posts = api.callsTo("POST", /messages$/);
    expect(posts).toHaveLength(2);
    expect(posts[0]!.body).toMatchObject({ text: "你好", clientId: expect.any(String) });
    expect(posts[1]!.body).toEqual(posts[0]!.body);
  });
});

describe("当前会话取 generation 最大的一代", () => {
  const generations = (sessions: ReturnType<typeof makeSession>[]) =>
    makeSnapshot({
      projects: [makeProject({ id: 1, name: "foo", pmId: 1, conversationId: 2 })],
      folders: [makeFolder()],
      conversations: [makeConvSnapshot([], { conversation: { id: 2, pmId: 1 } })],
      sessions,
    });

  it("旧一代在跑、新一代空闲：不显示头像旁的状态，也没有停止键", async () => {
    // 旧一代的会话编号反而更大，确认不是按编号取
    await boot(
      generations([
        makeSession({ sessionId: 9, conversationId: 2, generation: 1, status: "running", activity: "working", currentTool: "Bash" }),
        makeSession({ sessionId: 3, conversationId: 2, generation: 2, status: "idle", activity: "idle" }),
      ]),
    );
    expect(within(nav()).queryByRole("img", { name: "Working" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
  });

  it("新一代在跑、旧一代空闲：显示新一代的状态；不管推送先后", async () => {
    const ws = await boot(
      generations([makeSession({ sessionId: 3, conversationId: 2, generation: 2, status: "running", activity: "working", step: { type: "tool_use", name: "Read", input: { file_path: "/x/Read.ts" } } })]),
    );
    expect(within(nav()).getByRole("img", { name: "Working" })).toBeInTheDocument();
    // 旧一代后推来“在跑”，不抢新一代的位置
    push(
      ws,
      sessionChange(
        11,
        makeSession({ sessionId: 9, conversationId: 2, generation: 1, status: "running", activity: "working", step: { type: "tool_use", name: "Bash", input: {} } }),
      ),
    );
    expect(within(nav()).getByRole("img", { name: "Working" })).toBeInTheDocument();
    // 新一代回到空闲：状态行消失，不显示旧一代还在跑的
    push(ws, sessionChange(12, makeSession({ sessionId: 3, conversationId: 2, generation: 2, status: "idle", activity: "idle" })));
    expect(within(nav()).queryByRole("img", { name: "Working" })).not.toBeInTheDocument();
  });

  it("session.created：新一代出现，头像旁的状态跟着它", async () => {
    const ws = await boot(
      generations([makeSession({ sessionId: 3, conversationId: 2, generation: 1, status: "running", activity: "working", currentTool: "Bash" })]),
    );
    expect(within(nav()).getByRole("img", { name: "Working" })).toBeInTheDocument();
    push(ws, changeOf(11, "session.created", { session: makeSession({ sessionId: 4, conversationId: 2, generation: 2, status: "idle", activity: "idle" }) }));
    expect(within(nav()).queryByRole("img", { name: "Working" })).not.toBeInTheDocument();
  });
});

it("leaves the selected archive visible and restores messaging only after the server update", async () => {
  const archivedAt = Date.now() - 2 * 86400_000;
  const ws = await boot({ ...twoPms(), pms: [makePm({ name: "小林" }), makePm({ id: 2, name: "阿周", archivedAt })] });
  const archive = within(nav()).getByRole("region", { name: "Archived" });
  const toggle = within(archive).getByRole("button", { name: /Archived/ });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(within(archive).queryByText("阿周")).toBeNull();
  await pointerClick(toggle);
  const row = inNav(/阿周/, archive);
  expect(row).toHaveTextContent("5 days left");
  expect(within(row).queryByRole("img", { name: "Needs you" })).toBeNull();
  await pointerClick(row);
  await pointerClick(toggle);
  expect(row).toHaveAttribute("aria-current", "true");
  const chat = screen.getByRole("region", { name: "阿周" });
  expect(within(chat).queryByRole("textbox")).toBeNull();
  expect(chat).toHaveTextContent("Archived, 5 days left");
  await settle();
  await pointerClick(button("Restore"));
  expect(api.callsTo("POST", /pms\/2\/unarchive$/)).toHaveLength(1);
  push(ws, changeOf(20, "pm.updated", { pm: makePm({ id: 2, name: "阿周", archivedAt: null }) }));
  expect(await within(chat).findByRole("textbox", { name: "Message" })).toBeVisible();
});
