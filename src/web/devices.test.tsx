// 联机 P3：网页同时看好几台设备（docs/multi-device-design.md 第 4 节）。真转发（P2）还没有：入口的 /d/<设备>/... 用假 fetch 分给每台的假后端。
// 只有一台时界面和没有联机时一样；两台以上左栏按设备分组、“等你”跨设备汇总、离线变灰只读、新建项目经理选设备、设置里列设备。
import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PRODUCT_NAME } from "../shared/names.ts";
import { WS_BURST_FRAME_LIMIT } from "../shared/limits.ts";
import { bundledModelCatalog, emptyRouterSlice, type AccountStatusView, type DeviceFingerprint, type DeviceInfo, type Message, type RouterDecisionItem, type StateSnapshot } from "../shared/index.ts";
import { App } from "./App.tsx";
import { useDevices } from "./device-hub.ts";
import { usePmPins } from "./desktop-pins.ts";
import { OFFLINE_AFTER_MS, deviceStatus } from "./devices.ts";
import {
  FakeApi,
  FakeWebSocket,
  type Reply,
  TEST_BOOT_ID,
  changeOf,
  installFakeNotification,
  installFakeWebSocket,
  makeConvSnapshot,
  makeConversation,
  makeMessage,
  makePm,
  makeSession,
  makeSnapshot,
  makeUserMessage,
} from "./test-utils.ts";

const MAC = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d";
const TOKYO = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";

const mac: DeviceInfo = { id: MAC, name: "Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null };
const tokyo: DeviceInfo = { id: TOKYO, name: "东京", platform: "linux", self: false, online: true, link: "relay", fingerprint: null };

/** 一个项目经理一个对话；两台都用编号 1（各台本机自增，会撞号）。 */
function onePm(name: string, messages: Message[] = [makeUserMessage({ id: 1, conversationId: 1, text: `${name}你好`, createdAt: 30_000 })]): StateSnapshot {
  return makeSnapshot({
    pms: [makePm({ id: 1, name })],
    conversations: [makeConvSnapshot(messages, { conversation: { id: 1, pmId: 1, title: name } })],
    sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 })],
  });
}

/** 入口本机 + 别的设备各一个假后端；GET /api/devices 回 devices（null = 老守护进程，404）。别的设备 offline 时入口回 502 device_offline。 */
class Fleet {
  readonly local: FakeApi;
  readonly remote: FakeApi;
  devices: DeviceInfo[] | null;
  offline = false;

  constructor(local: StateSnapshot, remote: StateSnapshot, devices: DeviceInfo[] | null = [mac, tokyo]) {
    this.local = new FakeApi(local);
    this.remote = new FakeApi(remote);
    this.devices = devices;
  }

  install(): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:1");
        if (url.pathname === "/api/devices" && (init?.method ?? "GET") === "GET") {
          return this.devices === null ? Response.json({ error: "not found" }, { status: 404 }) : Response.json({ devices: this.devices });
        }
        const proxied = /^\/d\/([^/]+)(\/.*)$/.exec(url.pathname);
        if (proxied) {
          if (proxied[1] !== TOKYO) return Response.json({ error: "没有这台设备", code: "not_found" }, { status: 404 });
          if (this.offline) return Response.json({ error: "连不上这台设备", code: "device_offline" }, { status: 502 });
          return this.remote.fetch(`${proxied[2]}${url.search}`, init);
        }
        return this.local.fetch(input, init);
      }),
    );
  }
}

const sockets = (device: "local" | "tokyo") =>
  FakeWebSocket.instances.filter((ws) => (device === "tokyo" ? ws.url.includes(`/d/${TOKYO}/api/ws`) : !ws.url.includes("/d/")));
const lastSocket = (device: "local" | "tokyo") => sockets(device).at(-1)!;

async function boot(fleet: Fleet, { connect = true }: { connect?: boolean } = {}) {
  fleet.install();
  installFakeWebSocket();
  render(<App />);
  await waitFor(() => expect(sockets("local")).toHaveLength(1));
  act(() => lastSocket("local").open());
  if (connect && !fleet.offline && fleet.devices && fleet.devices.length > 1) {
    await waitFor(() => expect(sockets("tokyo")).toHaveLength(1));
    act(() => lastSocket("tokyo").open());
  }
}

const rail = () => screen.getByRole("navigation", { name: "Workspace" });
const railDevice = (name: string) => within(rail()).getByRole("button", { name: new RegExp(`^${name}(?:,|$)`) });
const nav = () => screen.getByRole("region", { name: "Project managers" });
const pmRow = (name: string) => within(nav()).getAllByRole("button", { name: new RegExp(name) }).find((b) => !b.closest(".row-shortcuts"))!;
const title = () => screen.getByRole("main").querySelector("h1")?.textContent;
const composer = () => screen.getByRole("textbox", { name: "Message" });

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  window.history.replaceState(null, "", "/");
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("只有一台", () => {
  it("守护进程还没有联机（GET /api/devices 404）：桌面默认展示 Router，最左栏常驻显示本机图标，点本机进列表且无设备切换器", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"), null);
    await boot(fleet);
    expect(window.location.hash).toBe("");
    expect(railDevice("This computer")).toBeInTheDocument();
    expect(within(rail()).queryByRole("button", { name: /^东京/ })).toBeNull();
    await waitFor(() => expect(pmRow("小林")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /Switch computer/ })).toBeNull();
  });

  it("清单里只有本机：最左栏显示本机格子，设置里有“电脑”分类", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"), [mac]);
    await boot(fleet);
    expect(await within(rail()).findByRole("button", { name: /^Mac/ })).toBeInTheDocument();
    await waitFor(() => expect(pmRow("小林")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    await userEvent.click(within(dialog).getByRole("tab", { name: "Computers" }));
    const devices = await within(dialog).findByRole("tabpanel", { name: "Computers" });
    expect(within(devices).getByText("Mac")).toBeInTheDocument();
  });

  it("入口本机收到 resync 时自动重新拉 GET /api/devices，把新配对的设备加进界面并连上", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"), [mac]);
    await boot(fleet);
    expect(await within(rail()).findByRole("button", { name: /^Mac/ })).toBeInTheDocument();
    expect(sockets("tokyo")).toHaveLength(0);

    fleet.devices = [mac, tokyo];
    act(() => lastSocket("local").push({ type: "resync" }));

    await waitFor(() => expect(sockets("tokyo")).toHaveLength(1));
    act(() => lastSocket("tokyo").open());
    expect(await within(rail()).findByRole("button", { name: /^东京/ })).toBeInTheDocument();
    expect(railDevice("Mac")).toBeInTheDocument();
  });
});

describe("两台", () => {
  it("侧栏同时显示各设备项目；同一个对话编号互不串；网址带设备", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"));
    await boot(fleet);
    expect(await within(rail()).findByRole("button", { name: /^东京/ })).toBeInTheDocument();
    expect(railDevice("Mac")).toBeInTheDocument();
    expect(title()).toBe("Router");

    expect(pmRow("阿青")).toBeVisible();
    await userEvent.click(pmRow("小林"));
    expect(window.location.hash).toBe("#/c/1");
    expect(title()).toBe("小林");

    await userEvent.click(pmRow("阿青"));
    await waitFor(() => expect(pmRow("阿青")).toBeInTheDocument());
    expect(pmRow("小林")).toBeVisible();
    expect(window.location.hash).toBe(`#/d/${TOKYO}/c/1`);
    expect(title()).toBe("阿青");

    await userEvent.type(composer(), "东京你好{Enter}");
    await waitFor(() => expect(fleet.remote.callsTo("POST", /^\/api\/conversations\/1\/messages$/)).toHaveLength(1));
    expect(fleet.local.callsTo("POST", /messages$/)).toHaveLength(0);
  });

  it("老网址 #/c/<对话> 是入口本机；#/d/<设备>/c/<对话> 打开那台", async () => {
    window.history.replaceState(null, "", `/#/d/${TOKYO}/c/1`);
    const fleet = new Fleet(onePm("小林"), onePm("阿青"));
    await boot(fleet);
    await waitFor(() => expect(title()).toBe("阿青"));
    act(() => {
      window.location.hash = "#/c/1";
    });
    await waitFor(() => expect(title()).toBe("小林"));
  });

  it("switches computers from the rail beside the static project list heading", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"));
    await boot(fleet);
    await within(rail()).findByRole("button", { name: /^东京/ });
    expect(railDevice("Mac")).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(pmRow("阿青"));
    await waitFor(() => expect(title()).toBe("阿青"));
    expect(pmRow("小林")).toBeVisible();
  });

  it("一台断线只补那一台：带它自己的 seq 重连，本机的连接不动", async () => {
    const fleet = new Fleet(onePm("小林"), { ...onePm("阿青"), seq: 77 });
    await boot(fleet);
    await within(rail()).findByRole("button", { name: /^东京/ });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => lastSocket("tokyo").drop());
    act(() => void vi.advanceTimersByTime(1_000));
    expect(sockets("tokyo")).toHaveLength(2);
    expect(lastSocket("tokyo").since).toBe(`${TEST_BOOT_ID}:77`);
    expect(sockets("local")).toHaveLength(1);
    expect(sockets("local")[0]!.closedByClient).toBe(false);
  });
});

describe("Offline", () => {
  it("断了不到 30 秒是重连中：能打字，发送等连上；更久是离线：设备名变灰、提示几分钟前的内容、输入框禁用", async () => {
    window.history.replaceState(null, "", `/#/d/${TOKYO}/c/1`);
    const fleet = new Fleet(onePm("小林"), onePm("阿青"));
    await boot(fleet);
    await waitFor(() => expect(title()).toBe("阿青"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fleet.offline = true;
    act(() => lastSocket("tokyo").drop());

    expect(railDevice("东京")).toHaveAccessibleName(/reconnecting/i);
    expect(railDevice("东京")).toHaveAttribute("title", expect.stringContaining("reconnecting"));
    expect(composer()).toBeEnabled();
    act(() => {
      composer().focus();
    });
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();

    act(() => void vi.advanceTimersByTime(OFFLINE_AFTER_MS + 3 * 60_000));
    expect(railDevice("东京")).toHaveAccessibleName(/offline/i);
    expect(railDevice("东京")).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("status")).toHaveTextContent("东京 is offline. Showing content from 3m ago");
    expect(composer()).toBeDisabled();
    expect(composer()).toHaveAttribute("placeholder", "东京 is offline. Can't send messages right now");
    // 消息照常显示
    expect(within(screen.getByRole("main")).getByText("阿青你好")).toBeInTheDocument();
    // 别的设备不受影响
    expect(railDevice("Mac")).toBeEnabled();
  });

  it("离线设备在 Router 工作台 Needs You 托盘里变灰标 Offline（展开的卡和收起的单行都是），在线的不变", async () => {
    const decision = (id: number, question: string): RouterDecisionItem => ({
      id,
      kind: "decision",
      status: "pending",
      pmId: 1,
      projectId: null,
      conversationId: 1,
      question,
      context: "",
      options: ["方案 A", "方案 B"],
      askMessageId: null,
      resolution: null,
      createdAt: 30_000,
      updatedAt: 30_000,
    });
    const localSnap: StateSnapshot = { ...onePm("小林"), router: { ...emptyRouterSlice(), items: [decision(1, "本机要确定")] } };
    const remoteSnap: StateSnapshot = { ...onePm("阿青"), router: { ...emptyRouterSlice(), items: [decision(2, "东京要确定")] } };
    const fleet = new Fleet(localSnap, remoteSnap);
    await boot(fleet);
    const needsSection = await screen.findByRole("region", { name: "Needs You" });
    // 托盘：第一张完整展开成卡（article），其余收成一行（button）
    await waitFor(() => expect(within(needsSection).getAllByRole("article")).toHaveLength(1));
    expect(within(needsSection).getByText("东京要确定")).toBeInTheDocument();
    expect(within(needsSection).getByText("本机要确定")).toBeInTheDocument();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fleet.offline = true;
    act(() => lastSocket("tokyo").drop());
    act(() => void vi.advanceTimersByTime(OFFLINE_AFTER_MS + 1_000));
    const entryOf = (question: string) => within(needsSection).getByText(question).closest<HTMLElement>("article, button")!;
    const expectStates = () => {
      expect(entryOf("东京要确定")).toHaveAttribute("data-offline", "true");
      expect(entryOf("东京要确定")).toHaveClass(entryOf("东京要确定").tagName === "ARTICLE" ? "bg-chat-wait" : "bg-panel");
      expect(entryOf("东京要确定").className).not.toContain("opacity-");
      expect(within(entryOf("东京要确定")).getByText("Offline")).toBeInTheDocument();
      expect(entryOf("本机要确定")).not.toHaveAttribute("data-offline");
      expect(entryOf("本机要确定").className).not.toContain("opacity-");
      expect(within(entryOf("本机要确定")).queryByText("Offline")).toBeNull();
    };
    // 一张是展开的卡、一张是收起的行：两种形态都要对
    expect(new Set([entryOf("东京要确定").tagName, entryOf("本机要确定").tagName])).toEqual(new Set(["ARTICLE", "BUTTON"]));
    expectStates();
    // 点收起的那一行换它展开：形态互换，离线状态跟着
    const rowQuestion = entryOf("东京要确定").tagName === "BUTTON" ? "东京要确定" : "本机要确定";
    const cardQuestion = rowQuestion === "东京要确定" ? "本机要确定" : "东京要确定";
    act(() => entryOf(rowQuestion).click());
    expect(entryOf(rowQuestion).tagName).toBe("ARTICLE");
    expect(entryOf(cardQuestion).tagName).toBe("BUTTON");
    expectStates();
  });

  it("从没连上过：最左栏标离线，进去是“还没连上这台设备”", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"));
    fleet.offline = true;
    await boot(fleet);
    await waitFor(() => expect(railDevice("东京")).toHaveAccessibleName(/offline/i));
    expect(railDevice("东京")).toHaveAttribute("aria-expanded", "false");
    act(() => {
      window.location.hash = `#/d/${TOKYO}/c/1`;
    });
    expect(await screen.findByText("Not connected to this computer yet")).toBeInTheDocument();
  });

  it("状态的算法：开着在线；断了按时间分重连中和离线；没连上过和断开过不一样", () => {
    const ready = { phase: "ready" as const, connection: "open" as const };
    expect(deviceStatus(ready, { lastOnlineAt: 1, disconnectedAt: null }, 5)).toBe("online");
    const down = { phase: "ready" as const, connection: "reconnecting" as const };
    expect(deviceStatus(down, { lastOnlineAt: 1, disconnectedAt: 100 }, 100 + OFFLINE_AFTER_MS - 1)).toBe("reconnecting");
    expect(deviceStatus(down, { lastOnlineAt: 1, disconnectedAt: 100 }, 100 + OFFLINE_AFTER_MS)).toBe("offline");
    expect(deviceStatus({ phase: "loading", connection: "connecting" }, { lastOnlineAt: null, disconnectedAt: null }, 0)).toBe("connecting");
    expect(deviceStatus({ phase: "error", connection: "connecting" }, { lastOnlineAt: null, disconnectedAt: null }, 0)).toBe("unreachable");
  });
});

describe("跨设备的等你确定", () => {
  const ask = (id: number, text: string) => makeMessage({ id, conversationId: 1, text, meta: { needsUser: true }, dedupeKey: `ask:1:${id}` });
  const decision = (id: number, question: string, askMessageId: number): RouterDecisionItem => ({
    id,
    kind: "decision",
    status: "pending",
    pmId: 1,
    projectId: null,
    conversationId: 1,
    question,
    context: "",
    options: ["A", "B"],
    askMessageId,
    resolution: null,
    createdAt: 30_000,
    updatedAt: 30_000,
  });

  it("置顶 Router 入口与工作台统一承接跨设备“等你确定”（左栏列表不再重复挂 Needs You 分组）；标题的数字是合计；点卡片头部跳到那台", async () => {
    installFakeNotification("granted");
    const localSnap: StateSnapshot = {
      ...onePm("小林", [ask(5, "本机要确定")]),
      router: { ...emptyRouterSlice(), items: [decision(1, "本机要确定", 5)] },
    };
    const remoteSnap: StateSnapshot = {
      ...onePm("阿青", [ask(5, "东京要确定")]),
      router: { ...emptyRouterSlice(), items: [decision(2, "东京要确定", 5)] },
    };
    const fleet = new Fleet(localSnap, remoteSnap);
    await boot(fleet);
    const routerRow = await within(rail()).findByRole("button", { name: /Router/ });
    await waitFor(() => expect(within(routerRow).getByText("2")).toBeInTheDocument());
    expect(within(nav()).queryByRole("region", { name: "Needs You" })).toBeNull();
    expect(document.title).toBe(`(2) ${PRODUCT_NAME}`);
    await userEvent.click(routerRow);
    const needsSection = await screen.findByRole("region", { name: "Needs You" });
    await userEvent.click(within(needsSection).getByRole("button", { name: /阿青/ }));
    expect(window.location.hash).toBe(`#/d/${TOKYO}/c/1`);
  });

  it("只有一台时左栏列表同样没有独立 Needs You 分组，对话行照常给读屏标出 Needs You", async () => {
    const fleet = new Fleet(onePm("小林", [ask(5, "本机要确定")]), onePm("阿青"), [mac]);
    await boot(fleet);
    expect(pmRow("小林")).toHaveAccessibleName(/Needs You/);
    expect(within(rail()).queryByTestId("rail-device-badge-local")).toBeNull();
    await within(nav()).findByText("Needs You");
    expect(within(nav()).queryByRole("region", { name: "Needs You" })).toBeNull();
  });

  it("别的设备新来的提问也弹通知，标题在项目经理名字后标出设备名", async () => {
    const { FakeNotification } = await import("./test-utils.ts");
    installFakeNotification("granted");
    const fleet = new Fleet(onePm("小林"), onePm("阿青"));
    await boot(fleet);
    await within(rail()).findByRole("button", { name: /^东京/ });
    act(() => lastSocket("tokyo").push({ seq: 11, type: "message.created", data: { message: ask(6, "东京要确定") } }));
    await waitFor(() => expect(FakeNotification.instances.map((n) => n.title)).toEqual(["阿青 (东京): Needs You"]));
  });
});

describe("新建项目经理选设备", () => {
  it("默认当前看的那台；选了别的设备就用那台的模型名单，发到那台，建好跳过去", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"));
    fleet.remote.models = () => ({
      status: 200,
      body: { catalogs: [{ ...bundledModelCatalog("claude"), availability: "not_installed" }, bundledModelCatalog("agy"), { ...bundledModelCatalog("codex"), availability: "not_installed" }].reverse() },
    });
    await boot(fleet);
    await within(rail()).findByRole("button", { name: /^东京/ });
    await userEvent.click(within(screen.getByRole("region", { name: "Mac" })).getByRole("button", { name: "New project manager" }));
    const dialog = await screen.findByRole("dialog");
    const device = within(dialog).getByRole("combobox", { name: "Device" });
    expect(device).toHaveTextContent("Mac");
    await userEvent.click(device);
    await userEvent.click(await screen.findByRole("option", { name: /东京/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: /More settings/ }));
    // 东京没装 claude、codex：默认跟着东京第一个可用的厂商（Antigravity），没装的不列
    const vendor = await within(dialog).findByRole("combobox", { name: "Provider" });
    await waitFor(() => expect(vendor).toHaveTextContent("Antigravity"));
    expect(fleet.remote.callsTo("GET", /^\/api\/models$/).length).toBeGreaterThan(0);
    await userEvent.click(vendor);
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Antigravity", "Add provider…"]);
    await userEvent.keyboard("{Escape}");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "东京新人");
    expect(within(dialog).getByRole("button", { name: "Create" })).toBeEnabled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)).toHaveLength(1));
    expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)[0]!.body).toMatchObject({ name: "东京新人", vendor: "agy" });
    expect(fleet.local.callsTo("POST", /^\/api\/pms$/)).toHaveLength(0);
    await waitFor(() => expect(window.location.hash).toBe(`#/d/${TOKYO}/c/50`));
  });

  it("只有一台时没有“设备”这一行", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"), null);
    await boot(fleet);
    await waitFor(() => expect(pmRow("小林")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "New project manager" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("combobox", { name: "Device" })).toBeNull();
  });
});

describe("设置 → 设备", () => {
  it("列出每台的名字、系统、在线状态；本机标出来", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"));
    await boot(fleet);
    await within(rail()).findByRole("button", { name: /^东京/ });
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    await userEvent.click(within(dialog).getByRole("tab", { name: "Computers" }));
    const devices = await within(dialog).findByRole("tabpanel", { name: "Computers" });
    const computers = within(devices).getByRole("region", { name: "Your computers" });
    expect(within(computers).getByRole("heading").parentElement).toHaveClass("info-heading");
    expect(computers).toHaveClass("info-sec");
    expect(computers.querySelector(".info-card")).not.toBeNull();
    const rows = within(computers).getAllByTestId("device-row");
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("Mac"), expect.stringContaining("东京")]);
    expect(within(rows[0]!).getByText("This computer")).toHaveClass("tool-badge");
    expect(rows[0]).toHaveTextContent("macOS");
    expect(rows[1]!.querySelector("svg[data-icon='line']")).toBeInTheDocument();
    expect(rows[1]!.querySelector(".bg-success")).not.toBeNull();
    expect(rows[1]).toHaveTextContent("Linux");
    expect(rows[1]).toHaveTextContent("Online");

    const remoteRow = rows[1]!;
    const settingsRow = remoteRow.querySelector("[data-slot='settings-row']") as HTMLElement;
    const leadSlot = settingsRow.children[0] as HTMLElement;
    const actionsSlot = settingsRow.children[1] as HTMLElement;
    expect(leadSlot).toHaveTextContent("Linux");
    expect(leadSlot).toHaveTextContent("Online");
    expect(actionsSlot).not.toHaveTextContent("Linux");

    await userEvent.click(within(remoteRow).getByRole("button", { name: "Remove 东京" }));
    const confirmRemove = within(remoteRow).getByRole("button", { name: "Remove" });
    const cancelRemove = within(remoteRow).getByRole("button", { name: "Cancel" });
    expect(confirmRemove.compareDocumentPosition(cancelRemove) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("老守护进程（没有 /api/devices）：设置里没有“电脑”分类，默认打开“通用”", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"), null);
    await boot(fleet);
    await within(rail()).findByRole("button", { name: /Router/ });
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("dialog");
    expect(screen.queryByRole("tab", { name: "Computers" })).toBeNull();
    expect(screen.getByRole("tab", { name: "General" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("switch", { name: "Notifications" })).toBeInTheDocument();
  });

  it("改名：PATCH 入口的 /api/devices/<编号>，再拉一次清单", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"));
    await boot(fleet);
    await within(rail()).findByRole("button", { name: /^东京/ });
    const fetchMock = vi.mocked(fetch);
    const inner = fetchMock.getMockImplementation()!;
    const patched: unknown[] = [];
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === `/api/devices/${TOKYO}` && init?.method === "PATCH") {
        patched.push(JSON.parse(String(init.body)));
        fleet.devices = [mac, { ...tokyo, name: "东京服务器" }];
        return Response.json({ ...tokyo, name: "东京服务器" });
      }
      return inner(input, init);
    });
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    await userEvent.click(within(dialog).getByRole("tab", { name: "Computers" }));
    const devices = await within(dialog).findByRole("tabpanel", { name: "Computers" });
    await userEvent.click(within(devices).getByRole("button", { name: "Rename 东京" }));
    const input = within(devices).getByRole("textbox", { name: "Device name" });
    await userEvent.clear(input);
    await userEvent.type(input, "东京服务器{Enter}");
    await waitFor(() => expect(patched).toEqual([{ name: "东京服务器" }]));
    expect(await within(devices).findByText("东京服务器")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(await within(rail()).findByRole("button", { name: /^东京服务器/ })).toBeInTheDocument();
  });

  it("account.updated 全链路自动刷新：设备码登录完成切到待批准 → 对端发起核对弹出 6 位码 → 配对完成刷新设备列表、中心顺序及后续改名移除（零手动刷新）", async () => {
    const FP = "a".repeat(64) as DeviceFingerprint;
    const login = { provider: "github" as const, userId: "1", login: "alice" };
    const fleet = new Fleet(onePm("小林"), onePm("阿青"), [mac]);
    let accountState: AccountStatusView = { state: "signed_out", lastError: null };
    fleet.local.account = () => ({ status: 200, body: accountState });
    fleet.local.accountLogin = () => {
      accountState = {
        state: "signing_in",
        userCode: "WDJB-MJHT",
        verificationUri: "https://github.com/login/device",
        expiresAt: Date.now() + 900_000,
      };
      return { status: 200, body: accountState };
    };
    fleet.local.accountApprovalAnswer = () => {
      accountState = {
        state: "signed_in",
        login,
        accountId: "acct_abcdefghijklmnopqrstuvwxyz" as Extract<AccountStatusView, { state: "signed_in" }>["accountId"],
        relayUrl: "https://relay.test",
        relay: "connected",
        devices: [
          { id: MAC, name: "Mac", platform: "darwin", fingerprint: FP, self: true, online: true, link: "local", lastSeenAt: null },
          { id: TOKYO, name: "东京", platform: "linux", fingerprint: FP, self: false, online: true, link: "relay", lastSeenAt: null },
        ],
        approvals: [],
        centerPriority: [MAC, TOKYO],
        feishuHolder: MAC,
      };
      fleet.devices = [mac, tokyo];
      return { status: 200, body: accountState };
    };

    await boot(fleet);
    await within(rail()).findByRole("button", { name: /^Mac/ });
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    await userEvent.click(within(dialog).getByRole("tab", { name: "Computers" }));
    const panel = await within(dialog).findByRole("tabpanel", { name: "Computers" });
    const initialComputers = within(panel).getByRole("region", { name: "Your computers" });
    expect(within(initialComputers).getAllByTestId("device-row")).toHaveLength(1);
    expect(within(initialComputers).getByText("This computer")).toBeInTheDocument();

    // 1) Start GitHub device code sign-in
    await userEvent.click(within(panel).getByRole("button", { name: "Sign in with GitHub" }));
    expect(await within(panel).findByText("Enter WDJB-MJHT on GitHub")).toBeInTheDocument();

    // 2) Device code completes on daemon -> WS pushes raw account.updated -> automatically transitions to awaiting_approval
    accountState = { state: "awaiting_approval", login, relay: "connected", approval: null };
    act(() => lastSocket("local").push({ type: "account.updated" }));
    expect(await within(panel).findByText("Waiting for approval")).toBeInTheDocument();
    expect(within(panel).getByText("alice")).toBeInTheDocument();

    // 3) Peer initiates SAS approval -> WS pushes account.updated -> 6-digit SAS code pops up automatically
    accountState = {
      state: "awaiting_approval",
      login,
      relay: "connected",
      approval: {
        requestId: TOKYO,
        device: { id: TOKYO, name: "东京", platform: "linux", fingerprint: FP },
        requestedAt: 1,
        expiresAt: Date.now() + 600_000,
        sas: "042917",
      },
    };
    act(() => lastSocket("local").push({ type: "account.updated" }));
    expect(await within(panel).findByTestId("sas-code")).toHaveTextContent("042 917");

    // 4) Pairing completes (peer finishes and server pushes account.updated without resync) -> Your computers refresh automatically
    accountState = {
      state: "signed_in",
      login,
      accountId: "acct_abcdefghijklmnopqrstuvwxyz" as Extract<AccountStatusView, { state: "signed_in" }>["accountId"],
      relayUrl: "https://relay.test",
      relay: "connected",
      devices: [
        { id: MAC, name: "Mac", platform: "darwin", fingerprint: FP, self: true, online: true, link: "local", lastSeenAt: null },
        { id: TOKYO, name: "东京", platform: "linux", fingerprint: FP, self: false, online: true, link: "relay", lastSeenAt: null },
      ],
      approvals: [],
      centerPriority: [MAC, TOKYO],
      feishuHolder: MAC,
    };
    fleet.devices = [mac, tokyo];
    act(() => lastSocket("local").push({ type: "account.updated" }));

    await waitFor(() => expect(sockets("tokyo")).toHaveLength(1));
    act(() => lastSocket("tokyo").open());
    const computers = within(panel).getByRole("region", { name: "Your computers" });
    expect(await within(computers).findByText("东京")).toBeInTheDocument();
    expect(await within(computers).findByText("Online")).toBeInTheDocument();

    // 5) Remote rename pushed via account.updated -> Your computers refreshes automatically; Hub order lives in Channels
    accountState = {
      ...accountState,
      devices: [
        { id: MAC, name: "Mac", platform: "darwin", fingerprint: FP, self: true, online: true, link: "local", lastSeenAt: null },
        { id: TOKYO, name: "东京新机", platform: "linux", fingerprint: FP, self: false, online: true, link: "lan", lastSeenAt: null },
      ],
      centerPriority: [TOKYO, MAC],
      feishuHolder: TOKYO,
    };
    fleet.devices = [mac, { ...tokyo, name: "东京新机", link: "lan" }];
    act(() => lastSocket("local").push({ type: "account.updated" }));

    expect(await within(computers).findByText("东京新机")).toBeInTheDocument();
    expect(await within(computers).findByText("Same network")).toBeInTheDocument();
    expect(within(panel).queryByRole("region", { name: "Hub order" })).toBeNull();

    // 6) Remote removal pushed via account.updated -> Your computers drops it automatically
    accountState = {
      ...accountState,
      devices: [{ id: MAC, name: "Mac", platform: "darwin", fingerprint: FP, self: true, online: true, link: "local", lastSeenAt: null }],
      centerPriority: [MAC],
      feishuHolder: MAC,
    };
    fleet.devices = [mac];
    act(() => lastSocket("local").push({ type: "account.updated" }));

    await waitFor(() => expect(within(computers).queryByText("东京新机")).toBeNull());
  });
});

it.each(["c/999", "pm/1/memory"])("waits for the remote snapshot before repairing a missing mobile link %s", async (path) => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse"), addEventListener() {}, removeEventListener() {} }));
  const hash = `#/d/${TOKYO}/${path}`;
  history.replaceState(null, "", "/" + hash);
  const fleet = new Fleet(onePm("本机"), onePm("东京"));
  let finishList!: (response: Response) => void;
  let finishState!: (reply: { status: number; body: StateSnapshot }) => void;
  fleet.remote.state = () => new Promise((resolve) => { finishState = resolve; });
  fleet.install();
  const original = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith("/api/devices") ? new Promise<Response>((resolve) => { finishList = resolve; }) : original(input, init));
  installFakeWebSocket();
  render(<App />);
  await waitFor(() => expect(sockets("local")).toHaveLength(1));
  expect(location.hash).toBe(hash);
  await act(async () => finishList(Response.json({ devices: [mac, tokyo] })));
  expect(location.hash).toBe(hash);
  const body = path === "c/999" ? onePm("东京") : makeSnapshot({ pms: [], conversations: [] });
  await act(async () => finishState({ status: 200, body }));
  await waitFor(() => expect(location.hash).toBe(""));
  expect(await screen.findByRole("region", { name: "Project managers" })).toBeVisible();
});

it("waits for late PM data on a mobile Memory link and returns to Projects on deletion", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse"), addEventListener() {}, removeEventListener() {} }));
  const hash = `#/d/${TOKYO}/pm/1/memory`;
  history.replaceState(null, "", "/" + hash);
  const remote = onePm("Remote PM");
  await boot(new Fleet(onePm("Local PM"), { ...remote, pms: [] }));
  expect(location.hash).toBe(hash);
  act(() => lastSocket("tokyo").push(changeOf(11, "pm.created", { pm: remote.pms[0]! })));
  expect(await screen.findByText("Memory files")).toBeVisible();
  expect(location.hash).toBe(hash);
  act(() => lastSocket("tokyo").push(changeOf(12, "pm.removed", { pmId: 1 })));
  await waitFor(() => expect(location.hash).toBe(""));
  expect(pmRow("Local PM")).toBeVisible();
});

it("桌面点 0-PM 或连接中的电脑，随后新来 PM 时自动写入对话路由并恢复工作面板展开与切换", async () => {
  const user = userEvent.setup();
  const empty = makeSnapshot({ pms: [], conversations: [], sessions: [] });
  const fleet = new Fleet(empty, onePm("东京"), null);
  await boot(fleet);

  expect(railDevice("This computer")).toBeInTheDocument();
  expect(location.hash).toBe("");

  act(() => {
    lastSocket("local").push(changeOf(11, "pm.created", { pm: makePm({ id: 1, name: "新经理" }) }));
    lastSocket("local").push(
      changeOf(12, "conversation.created", { conversation: makeConversation({ id: 1, pmId: 1, title: "新经理" }) }),
    );
    lastSocket("local").push(
      changeOf(13, "conversation.created", { conversation: { id: 30, kind: "worker", pmId: 1, projectId: null, title: "部署检查", createdAt: 2_000 } }),
    );
  });

  await user.click(await screen.findByRole("button", { name: "新经理" }));
  await waitFor(() => expect(location.hash).toBe("#/c/1"));
  expect(await screen.findByRole("complementary", { name: "Work panel" })).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Close work panel" }));
  expect(screen.queryByRole("complementary", { name: "Work panel" })).toBeNull();

  await user.click(screen.getByRole("button", { name: /Show work panel/ }));
  expect(screen.getByRole("complementary", { name: "Work panel" })).toBeInTheDocument();
});

it("桌面点连接中的远端电脑，加载完成出现 PM 后自动写入远端对话路由并支持 Show work panel", async () => {
  const user = userEvent.setup();
  let finishRemote!: (reply: { status: number; body: StateSnapshot }) => void;
  const baseRemote = onePm("东京经理");
  const remoteSnapshot: StateSnapshot = {
    ...baseRemote,
    conversations: [
      ...baseRemote.conversations,
      makeConvSnapshot([], { conversation: { id: 30, kind: "worker", pmId: 1, projectId: null, title: "部署检查", createdAt: 2_000 } }),
    ],
  };
  const fleet = new Fleet(onePm("本机经理"), remoteSnapshot, [mac, tokyo]);
  fleet.remote.state = () => new Promise((resolve) => { finishRemote = resolve; });
  await boot(fleet, { connect: false });

  expect(railDevice("东京")).toBeDisabled();
  expect(location.hash).toBe("");

  await act(async () => finishRemote({ status: 200, body: remoteSnapshot }));
  await user.click(await screen.findByRole("button", { name: "东京经理" }));
  await waitFor(() => expect(location.hash).toBe(`#/d/${TOKYO}/c/1`));
  expect(await screen.findByRole("complementary", { name: "Work panel" })).toBeInTheDocument();
});

it("routes pins and creation to the row computer and never falls back after removal", async () => {
  const fleet = new Fleet(onePm("Local PM"), onePm("Remote PM"));
  await boot(fleet);
  const remote = within(screen.getByRole("region", { name: "东京" }));
  await userEvent.click(remote.getByRole("button", { name: "Pin Remote PM" }));
  await waitFor(() => expect(fleet.remote.callsTo("PUT", /\/pin$/)).toHaveLength(1));
  expect(fleet.local.callsTo("PUT", /\/pin$/)).toHaveLength(0);
  await userEvent.click(remote.getByRole("button", { name: "New project manager" }));
  expect(screen.getByRole("combobox", { name: "Device" })).toHaveTextContent("东京");
  fleet.devices = [mac];
  act(() => lastSocket("local").push({ type: "resync" }));
  expect(await screen.findByText("Computer unavailable")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Create" })).toBeNull();
  expect(fleet.local.callsTo("POST", /^\/api\/pms$/)).toHaveLength(0);
});

it("opens navigation from an unreachable deep link on a 560px desktop", async () => {
  vi.stubGlobal("innerWidth", 560);
  history.replaceState(null, "", `/#/d/${TOKYO}/c/1`);
  const fleet = new Fleet(onePm("Local PM"), onePm("Remote PM"));
  fleet.offline = true;
  await boot(fleet);
  await screen.findByText("Not connected to this computer yet");
  await userEvent.click(screen.getByRole("button", { name: "Show project list" }));
  const drawer = within(await screen.findByRole("dialog", { name: "Project list" }));
  expect(drawer.getByRole("button", { name: "Router" })).toBeVisible();
  expect(drawer.getByRole("button", { name: "Settings" })).toBeVisible();
  await userEvent.click(drawer.getByRole("button", { name: "Local PM" }));
  await waitFor(() => expect(location.hash).toBe("#/c/1"));
});

it("preserves the remote creation draft until its computer reconnects", async () => {
  const fleet = new Fleet(onePm("Local PM"), onePm("Remote PM"));
  await boot(fleet);
  await userEvent.click(within(screen.getByRole("region", { name: "东京" })).getByRole("button", { name: "New project manager" }));
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "Remote draft");
  await userEvent.type(screen.getByRole("textbox", { name: "Main folder" }), "/remote");
  act(() => lastSocket("tokyo").drop());
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Remote draft");
  expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
  act(() => screen.getByRole("textbox", { name: "Name" }).closest("form")!.requestSubmit());
  expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)).toHaveLength(0);
  await waitFor(() => expect(sockets("tokyo")).toHaveLength(2), { timeout: 3000 });
  act(() => lastSocket("tokyo").open());
  await userEvent.click(screen.getByRole("button", { name: "Create" }));
  expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)[0]?.body).toMatchObject({ name: "Remote draft", folder: "/remote" });
  expect(fleet.local.callsTo("POST", /^\/api\/pms$/)).toHaveLength(0);
});

it.each(["reopen remote", "open local", "switch selection"])("ignores a late creation after %s", async (action) => {
  const fleet = new Fleet(onePm("Local PM"), onePm("Remote PM"));
  let finish!: () => void;
  fleet.remote.createPm = () => new Promise(resolve => { finish = () => resolve({ status: 201, body: { pmId: 50, conversationId: 50 } }); });
  await boot(fleet);
  const openOn = (name: string) => userEvent.click(within(screen.getByRole("region", { name })).getByRole("button", { name: "New project manager" }));
  await openOn("东京");
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "Old");
  await userEvent.click(screen.getByRole("button", { name: "Create" }));
  if (action === "switch selection") {
    await userEvent.click(screen.getByRole("combobox", { name: "Device" }));
    await userEvent.click(screen.getByRole("option", { name: "Mac" }));
  } else {
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    await openOn(action === "open local" ? "Mac" : "东京");
  }
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "New draft");
  await act(async () => finish());
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("New draft");
  expect(location.hash).toBe("");
});

it("keeps a successful remote create receipt while reconnecting without exposing a different recipient", async () => {
  const user = userEvent.setup();
  const fleet = new Fleet(onePm("Local PM"), onePm("Remote PM"));
  let finish!: () => void;
  fleet.remote.createPm = () => new Promise(resolve => {
    finish = () => resolve({ status: 201, body: { pmId: 50, conversationId: 50 } });
  });
  await boot(fleet);
  await user.click(pmRow("Remote PM"));
  await user.type(composer(), "Existing remote draft");
  await user.click(within(screen.getByRole("region", { name: "东京" })).getByRole("button", { name: "New project manager" }));
  await user.type(screen.getByRole("textbox", { name: "Name" }), "New remote");
  await user.click(screen.getByRole("button", { name: "Create" }));
  expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)).toHaveLength(1);

  act(() => lastSocket("tokyo").drop());
  await act(async () => finish());
  expect(location.hash).toBe("#/d/" + TOKYO + "/c/50");
  expect(await screen.findByText("Loading new project…")).toBeVisible();
  const expectNoRecipient = () => {
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.queryByLabelText("Choose files")).toBeNull();
    expect(fleet.local.callsTo("POST", /\/messages$/)).toHaveLength(0);
    expect(fleet.remote.callsTo("POST", /\/messages$/)).toHaveLength(0);
  };
  expectNoRecipient();
  await waitFor(() => expect(sockets("tokyo")).toHaveLength(2), { timeout: 3000 });
  act(() => lastSocket("tokyo").open());
  expectNoRecipient();
  act(() => lastSocket("tokyo").push(changeOf(11, "conversation.created", {
    conversation: makeConversation({ kind: "pm", id: 50, pmId: 50, title: "New remote" }),
  })));
  expectNoRecipient();
  act(() => lastSocket("tokyo").push(changeOf(12, "pm.created", { pm: makePm({ id: 50, name: "New remote" }) })));
  expect(await screen.findByRole("region", { name: "New remote" })).toBeVisible();
  expect(composer()).toHaveValue("");
});

it.each([
  { width: 1280, path: "/c/50" },
  { width: 560, path: "/c/50" },
  { width: 1280, path: "/pm/50" },
  { width: 560, path: "/pm/50" },
])("waits for the precise project on a desktop link at width $width ($path)", async ({ width, path }) => {
  vi.stubGlobal("innerWidth", width);
  history.replaceState(null, "", "/#/c/1");
  const user = userEvent.setup();
  const fleet = new Fleet(onePm("Existing PM"), onePm("Remote PM"), null);
  await boot(fleet);
  await user.type(composer(), "Existing draft");
  const reply = await fetch("/api/pms", { method: "POST", body: JSON.stringify({ name: "Juniper", vendor: "claude", persona: "" }) });
  expect(reply.status).toBe(201);
  expect(await reply.json()).toMatchObject({ pmId: 50, conversationId: 50 });
  act(() => { location.hash = "#" + path; });

  const expectWaiting = () => {
    expect(location.hash).toBe("#" + path);
    expect(screen.getByText("Project not available yet")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.queryByLabelText("Choose files")).toBeNull();
  };
  await screen.findByText("Project not available yet");
  expectWaiting();
  if (width === 560) {
    const toggle = screen.getByRole("button", { name: "Show project list" });
    await user.click(toggle);
    const drawer = within(await screen.findByRole("dialog", { name: "Project list" }));
    expect(drawer.getByRole("button", { name: "Existing PM" })).toBeVisible();
    await user.keyboard("{Escape}");
  }

  act(() => lastSocket("local").push(changeOf(11, "pm.created", { pm: makePm({ id: 50, name: "Juniper" }) })));
  expectWaiting();
  if (width === 560) expect(screen.getByRole("button", { name: "Show project list" })).toBeEnabled();
  act(() => lastSocket("local").push(changeOf(12, "conversation.created", {
    conversation: makeConversation({ kind: "pm", id: 50, pmId: 50, title: "Juniper" }),
  })));
  if (path.startsWith("/pm/")) {
    expect(await screen.findByRole("complementary", { name: "Juniper's settings" })).toBeVisible();
  } else {
    expect(await screen.findByRole("region", { name: "Juniper" })).toBeVisible();
    expect(composer()).toHaveValue("");
  }
  expect(location.hash).toBe("#" + path);
});

it.each(["/pm/999/files", "/w/1", `/d/${TOKYO}/c/1`])("recovers a stale compact desktop %s link without trapping the list", async (path) => {
  vi.stubGlobal("innerWidth", 560);
  history.replaceState(null, "", "/#" + path);
  const fleet = new Fleet(onePm("Existing PM"), onePm("Remote PM"), null);
  await boot(fleet);
  await waitFor(() => expect(location.hash).toBe("#/router"));
  expect(await screen.findByRole("log", { name: "Router timeline" })).toBeVisible();
  expect(screen.queryByRole("region", { name: "Existing PM" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Close work panel" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Show project list" }));
  const list = await screen.findByRole("dialog", { name: "Project list" });
  expect(list).toBeVisible();
  await userEvent.click(within(list).getByRole("button", { name: "Existing PM" }));
  await waitFor(() => expect(location.hash).toBe("#/c/1"));
  expect(await screen.findByRole("region", { name: "Existing PM" })).toBeVisible();
});

it("keeps a scoped Worker link after a temporary lookup failure and retries on the same computer", async () => {
  const user = userEvent.setup();
  const fleet = new Fleet(onePm("Local PM"), onePm("Remote PM"));
  const worker = makeConvSnapshot([makeMessage({ id: 52, conversationId: 40, text: "Verified old work" })], {
    conversation: { id: 40, kind: "worker", pmId: 1, title: "Old work" },
  });
  fleet.remote.lookup = () => ({ status: 503, body: { error: "Unavailable" } });
  await boot(fleet);
  const requested = "#/d/" + TOKYO + "/w/40";
  act(() => { location.hash = requested; });
  expect(await screen.findByText("Couldn't load this Worker")).toBeVisible();
  expect(location.hash).toBe(requested);
  expect(screen.queryByText("Worker not found")).toBeNull();
  fleet.remote.lookup = () => ({ status: 200, body: { conversations: [worker], sessions: [] } });
  await user.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Verified old work")).toBeVisible();
  expect(location.hash).toBe(requested);
  expect(fleet.remote.callsTo("GET", /^\/api\/conversations\/lookup$/)).toHaveLength(2);
  expect(fleet.local.callsTo("GET", /^\/api\/conversations\/lookup$/)).toHaveLength(0);
});

it("retains only the selected archived project row when the archive is collapsed", async () => {
  history.replaceState(null, "", "/#/c/1");
  const archived = onePm("Archived PM");
  archived.pms[0] = makePm({ id: 1, name: "Archived PM", archivedAt: Date.now() });
  archived.pms.push(makePm({ id: 2, name: "Second archived", archivedAt: Date.now() }));
  archived.conversations.push(makeConvSnapshot([], { conversation: { kind: "pm", id: 2, pmId: 2, title: "Second archived" } }));
  await boot(new Fleet(archived, onePm("Remote PM"), null));
  const list = within(screen.getByRole("region", { name: "Archived" }));
  expect(list.getByRole("button", { name: "Archived" })).toHaveAttribute("aria-expanded", "false");
  expect(list.getByRole("button", { name: /^Archived PM/ })).toHaveAttribute("aria-current", "page");
  expect(list.queryByRole("button", { name: /^Second archived/ })).toBeNull();
  await userEvent.click(list.getByRole("button", { name: "Archived" }));
  expect(list.getByRole("button", { name: /^Second archived/ })).toBeVisible();
});

function holdPin(api: FakeApi) {
  let finish!: (reply: Reply) => void;
  api.putPmPin = () => new Promise(resolve => { finish = resolve; });
  return (reply: Reply) => act(async () => finish(reply));
}

const pinButton = (name: string) => screen.getByRole("button", { name });
const pinnedList = () => within(screen.getByRole("region", { name: "Pinned" }));
const pinReply = (seq: number, pinnedAt: number | null): Reply => ({
  status: 200, body: { pm: makePm({ id: 1, pinnedAt }), seq, bootId: TEST_BOOT_ID },
});

it("moves desktop pins immediately from both controls and rolls back only the rejected write", async () => {
  history.replaceState(null, "", `/#/d/${TOKYO}/pm/1`);
  const fleet = new Fleet(onePm("Local"), onePm("Remote"));
  const finish = holdPin(fleet.remote);
  await boot(fleet);
  const user = userEvent.setup();
  await user.click(pinButton("Pin Remote"));
  expect(pinnedList().getByRole("button", { name: "Remote" })).toHaveAttribute("aria-current", "page");
  expect(pinButton("Unpin project")).toBeEnabled();
  expect(pinButton("Unpin Remote")).toBeEnabled();
  await user.click(pinButton("Pin Local"));
  expect(fleet.local.callsTo("PUT", /\/pin$/)).toHaveLength(1);
  expect(fleet.remote.callsTo("PUT", /\/pin$/)).toHaveLength(1);
  act(() => lastSocket("tokyo").push(changeOf(11, "pm.updated", { pm: makePm({ id: 1, name: "Renamed" }) })));
  expect(pinButton("Unpin Renamed")).toBeEnabled();
  await finish(pinReply(12, 123));
  expect(pinButton("Unpin Renamed")).toBeEnabled();
  expect(pinButton("Unpin project")).toBeEnabled();
  const unpin = holdPin(fleet.remote);
  await user.click(pinButton("Unpin project"));
  expect(pmRow("Renamed")).toHaveAttribute("aria-current", "page");
  expect(pinButton("Pin Renamed")).toBeEnabled();
  expect(pinButton("Pin project")).toBeEnabled();
  await unpin({ status: 409, body: { error: "Conflict" } });
  expect(screen.getByRole("alert")).toHaveTextContent(/unpin.*Renamed/i);
  expect(pinButton("Unpin project")).toBeEnabled();
  expect(pinnedList().getByRole("button", { name: "Renamed" })).toHaveAttribute("aria-current", "page");
  expect(pinButton("Unpin Local")).toBeEnabled();
  expect(screen.getByText("Remote你好")).toBeVisible();
  expect(location.hash).toBe(`#/d/${TOKYO}/pm/1`);
  await user.click(pinButton("Unpin Renamed"));
  expect(screen.queryByRole("alert")).toBeNull();
  await unpin(pinReply(13, null));
  expect(pinButton("Pin project")).toBeEnabled();
});

it.each([true, false])("keeps a saved desktop pin through a delayed rename before its echo (pin %s)", async pinned => {
  history.replaceState(null, "", "/#/pm/1");
  const pm = makePm({ name: "Local", pinnedAt: pinned ? null : 123 });
  const fleet = new Fleet({ ...onePm("Local"), pms: [pm] }, onePm("Remote"));
  fleet.local.putPmPin = () => pinReply(12, pinned ? 1000 : null);
  await boot(fleet);
  const action = pinned ? "Pin" : "Unpin";
  const next = pinned ? "Unpin" : "Pin";
  await userEvent.click(pinButton(action + " project"));
  expect(pinButton(next + " Local")).toBeEnabled();
  const renamed = { ...pm, name: "New" };
  act(() => lastSocket("local").push(changeOf(11, "pm.updated", { pm: renamed })));
  expect(pinButton(next + " New")).toBeEnabled();
  expect(pinButton(next + " project")).toBeEnabled();
  expect(pinButton("Pin Remote")).toBeEnabled();
  act(() => lastSocket("local").push(changeOf(12, "pm.updated", { pm: { ...renamed, pinnedAt: pinned ? 1000 : null } })));
  expect(pinButton(next + " New")).toBeEnabled();
  act(() => lastSocket("local").push(changeOf(13, "pm.updated", { pm: renamed })));
  expect(pinButton(action + " project")).toBeEnabled();
});

it("keeps newer broadcasts over a late desktop pin reply", async () => {
  history.replaceState(null, "", "/#/pm/1");
  const fleet = new Fleet(onePm("Local"), onePm("Remote"));
  const finish = holdPin(fleet.local);
  await boot(fleet);
  await userEvent.click(pinButton("Pin project"));
  expect(pinButton("Unpin Local")).toBeEnabled();
  const pm = makePm({ id: 1, name: "Local", pinnedAt: 123 });
  act(() => lastSocket("local").push(changeOf(11, "pm.updated", { pm })));
  expect(pinButton("Unpin project")).toBeEnabled();
  act(() => lastSocket("local").push(changeOf(12, "pm.updated", { pm: { ...pm, name: "New", pinnedAt: null } })));
  await finish(pinReply(11, 123));
  expect(pinButton("Pin New")).toBeEnabled();
  expect(pinButton("Pin project")).toBeEnabled();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps an acknowledged desktop pin over another tab's delayed changes and rename", async () => {
  history.replaceState(null, "", "/#/pm/1");
  const fleet = new Fleet(onePm("Local"), onePm("Remote"));
  fleet.local.putPmPin = () => pinReply(14, 1000);
  await boot(fleet);
  await userEvent.click(pinButton("Pin project"));
  expect(pinButton("Unpin Local")).toBeEnabled();
  const broadcast = (seq: number, pinnedAt: number | null, name = "Local") =>
    act(() => lastSocket("local").push(changeOf(seq, "pm.updated", { pm: makePm({ name, pinnedAt }) })));
  broadcast(11, 500);
  broadcast(12, null);
  broadcast(13, null, "Renamed");
  expect(pinButton("Unpin Renamed")).toBeEnabled();
  expect(pinButton("Unpin project")).toBeEnabled();
  broadcast(14, 1000, "Renamed");
  expect(pinButton("Unpin Renamed")).toBeEnabled();
  broadcast(15, null, "Renamed");
  expect(pinButton("Pin project")).toBeEnabled();
});

it.each([[12, false], [13, false], [13, true], [14, true]] as const)("retires desktop writes covered by a snapshot through seq %i (late reply %s)", async (seq, late) => {
  history.replaceState(null, "", "/#/pm/1");
  const local = onePm("Local");
  const fleet = new Fleet(local, onePm("Remote"));
  await boot(fleet);
  const user = userEvent.setup();
  await user.click(pinButton("Pin project"));
  await user.click(pinButton("Unpin Local"));
  let finish!: (reply: Reply) => void;
  fleet.local.state = () => new Promise(resolve => { finish = resolve; });
  const socket = lastSocket("local");
  await act(async () => socket.push({ type: "resync" }));
  const reply = late ? holdPin(fleet.local) : undefined;
  await user.click(pinButton("Pin Local"));
  expect(pinButton("Unpin project")).toBeEnabled();
  const change = (n: number, pinnedAt: number | null) =>
    socket.push(changeOf(n, "pm.updated", { pm: makePm({ name: "Local", pinnedAt }) }));
  change(11, 1000);
  change(12, null);
  if (seq >= 13) change(13, 1000);
  if (seq === 14) change(14, null);
  const snapshot = { ...local, seq, pms: [makePm({ name: "Local", pinnedAt: seq === 13 ? 1000 : null })] };
  await act(async () => finish({ status: 200, body: snapshot }));
  if (reply) await reply(pinReply(13, 1000));
  if (seq === 14) {
    expect(pinButton("Pin Local")).toBeEnabled();
    act(() => change(15, 2000));
    expect(pinButton("Unpin project")).toBeEnabled();
    return;
  }
  expect(pinButton("Unpin Local")).toBeEnabled();
  if (seq === 12) act(() => change(13, 1000));
  expect(pinButton("Unpin project")).toBeEnabled();
  act(() => change(14, null));
  expect(pinButton("Pin Local")).toBeEnabled();
  expect(pinButton("Pin project")).toBeEnabled();
  expect(pinButton("Pin Remote")).toBeEnabled();
});

it.each(["before", "after"])("ignores another tab's matching unpin %s our receipt", async order => {
  history.replaceState(null, "", "/#/pm/1");
  const pm = makePm({ name: "Local", pinnedAt: 100 });
  const fleet = new Fleet({ ...onePm("Local"), pms: [pm] }, onePm("Remote"));
  const finish = holdPin(fleet.local);
  await boot(fleet);
  await userEvent.click(pinButton("Unpin Local"));
  const broadcast = (seq: number, pinnedAt: number | null) =>
    act(() => lastSocket("local").push(changeOf(seq, "pm.updated", { pm: { ...pm, pinnedAt } })));
  if (order === "after") await finish(pinReply(13, null));
  broadcast(11, null);
  if (order === "before") await finish(pinReply(13, null));
  broadcast(12, 200);
  expect(pinButton("Pin Local")).toBeEnabled();
  expect(pinButton("Pin project")).toBeEnabled();
  broadcast(13, null);
  broadcast(14, 300);
  expect(pinButton("Unpin Local")).toBeEnabled();
  expect(pinButton("Unpin project")).toBeEnabled();
  expect(fleet.local.callsTo("GET", /^\/api\/state$/)).toHaveLength(1);
});

it.each(["before", "after"])("keeps the latest desktop intent when the first reply arrives last, %s both broadcasts", async order => {
  history.replaceState(null, "", "/#/pm/1");
  const fleet = new Fleet(onePm("Local"), onePm("Remote"));
  const pin = holdPin(fleet.local);
  await boot(fleet);
  await userEvent.click(pinButton("Pin Local"));
  const unpin = holdPin(fleet.local);
  await userEvent.click(pinButton("Unpin project"));
  expect(fleet.local.callsTo("PUT", /\/pin$/).map(call => call.body)).toEqual([{ pinned: true }, { pinned: false }]);
  expect(pinButton("Pin Local")).toBeEnabled();
  await unpin(pinReply(12, null));
  if (order === "before") await pin(pinReply(11, 100));
  const broadcast = (seq: number, pinnedAt: number | null) =>
    act(() => lastSocket("local").push(changeOf(seq, "pm.updated", { pm: makePm({ name: "Local", pinnedAt }) })));
  broadcast(11, 100);
  expect(pinButton("Pin project")).toBeEnabled();
  broadcast(12, null);
  expect(pinButton("Pin Local")).toBeEnabled();
  if (order === "after") await pin(pinReply(11, 100));
  expect(pinButton("Pin project")).toBeEnabled();
  broadcast(13, 300);
  expect(pinButton("Unpin Local")).toBeEnabled();
});

it("checks a legacy receipt with one fresh read and accepts a newer external change silently", async () => {
  const remote = onePm("Remote");
  const fleet = new Fleet(onePm("Local"), remote);
  await boot(fleet);
  const reads: ((reply: Reply) => void)[] = [];
  fleet.remote.state = () => new Promise(resolve => reads.push(resolve));
  fleet.remote.putPmPin = () => ({ status: 200, body: { pm: makePm({ pinnedAt: 100 }) } });
  await userEvent.click(pinButton("Pin Remote"));
  expect(pinButton("Unpin Remote")).toBeEnabled();
  expect(reads).toHaveLength(1);
  await act(async () => reads[0]!({ status: 200, body: { ...remote, seq: 12 } }));
  expect(pinButton("Pin Remote")).toBeEnabled();
  expect(reads).toHaveLength(1);
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each([409, 502])("ignores a stale %i after a newer no-op unpin is already rendered", async status => {
  const fleet = new Fleet(onePm("Local"), onePm("Remote"));
  const pin = holdPin(fleet.remote);
  await boot(fleet);
  await userEvent.click(pinButton("Pin Remote"));
  fleet.remote.putPmPin = () => pinReply(10, null);
  await userEvent.click(pinButton("Unpin Remote"));
  expect(pinButton("Pin Remote")).toBeEnabled();
  await pin({ status, body: { error: "Unavailable" } });
  expect(pinButton("Pin Remote")).toBeEnabled();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(fleet.remote.callsTo("GET", /^\/api\/state$/)).toHaveLength(1);
});

it("drops outstanding desktop writes when the device denies access", async () => {
  const fleet = new Fleet(onePm("Local"), onePm("Remote"));
  const finish = holdPin(fleet.remote);
  fleet.install();
  installFakeWebSocket();
  const { result } = renderHook(() => {
    const devices = useDevices();
    return usePmPins(devices, key => devices.hub(key).client, false);
  });
  await waitFor(() => expect(sockets("tokyo")).toHaveLength(1));
  act(() => lastSocket("tokyo").open());
  await act(async () => result.current.togglePin(1, true, TOKYO));
  expect(result.current.pins?.size).toBe(1);
  fleet.remote.state = () => ({ status: 401, body: { code: "peer_unauthorized" } });
  await act(async () => lastSocket("tokyo").push({ type: "resync" }));
  expect(result.current.pins?.size).toBe(0);
  await finish({ status: 409 });
  expect(result.current.pinError).toBeNull();
});

it("does not compare a late receipt to the sequence of a different boot", async () => {
  const remote = onePm("Remote");
  const fleet = new Fleet(onePm("Local"), remote);
  const finish = holdPin(fleet.remote);
  await boot(fleet);
  const reads: ((reply: Reply) => void)[] = [];
  fleet.remote.state = () => new Promise(resolve => reads.push(resolve));
  await userEvent.click(pinButton("Pin Remote"));
  await act(async () => lastSocket("tokyo").push({ type: "resync" }));
  const restarted = { ...remote, bootId: "00000000-0000-4000-8000-000000000002", seq: 20 };
  await act(async () => reads[0]!({ status: 200, body: restarted }));
  act(() => lastSocket("tokyo").open());
  await finish(pinReply(11, 123));
  expect(pinButton("Unpin Remote")).toBeEnabled();
  expect(reads).toHaveLength(2);
  await act(async () => reads[1]!({ status: 200, body: restarted }));
  expect(pinButton("Pin Remote")).toBeEnabled();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps both controls optimistic until the coalesced change is rendered", async () => {
  history.replaceState(null, "", "/#/pm/1");
  const fleet = new Fleet(onePm("Local"), onePm("Remote"));
  const finish = holdPin(fleet.local);
  await boot(fleet);
  await userEvent.click(pinButton("Pin project"));
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  const end = 11 + WS_BURST_FRAME_LIMIT;
  act(() => {
    for (let seq = 11; seq <= end; seq++) {
      const pm = makePm(seq === end ? { name: "Saved", pinnedAt: 100 } : { name: "Local" });
      lastSocket("local").push(changeOf(seq, "pm.updated", { pm }));
    }
  });
  await finish(pinReply(end, 100));
  expect(pinButton("Unpin Local")).toBeEnabled();
  expect(pinButton("Unpin project")).toBeEnabled();
  act(() => frames.splice(0).forEach(callback => callback(0)));
  expect(pinButton("Unpin Saved")).toBeEnabled();
});

it.each(["pending PUT", "interrupted recovery"])("orders a lost desktop pin after other-tab updates during %s", async phase => {
  const remote = onePm("Remote");
  const fleet = new Fleet(onePm("Local"), remote);
  let lose!: () => void;
  fleet.remote.putPmPin = () => new Promise((_, reject) => { lose = () => reject(new TypeError("Connection reset")); });
  await boot(fleet);
  const reads: ((reply: Reply) => void)[] = [];
  fleet.remote.state = () => new Promise(resolve => reads.push(resolve));
  const socket = lastSocket("tokyo");
  await userEvent.click(pinButton("Pin Remote"));
  if (phase === "interrupted recovery") await act(async () => socket.push({ type: "resync" }));
  act(() => {
    socket.push(changeOf(11, "pm.updated", { pm: makePm({ name: "Remote", pinnedAt: 500 }) }));
    socket.push(changeOf(12, "pm.updated", { pm: makePm({ name: "Remote", pinnedAt: null }) }));
  });
  await act(async () => lose());
  if (phase === "interrupted recovery") {
    await act(async () => reads.shift()!({ status: 200, body: remote }));
    act(() => socket.drop());
  }
  expect(screen.queryByRole("alert")).toBeNull();
  expect(pinButton("Unpin Remote").hasAttribute("disabled")).toBe(phase === "interrupted recovery");
  expect(reads).toHaveLength(1);
  if (phase === "interrupted recovery") {
    await act(async () => reads.shift()!({ status: 200, body: remote }));
    expect(screen.queryByRole("alert")).toBeNull();
    act(() => { window.dispatchEvent(new Event("online")); });
    await act(async () => lastSocket("tokyo").open());
  }
  const saved = { ...remote, seq: 13, pms: [makePm({ name: "Remote", pinnedAt: 1000 })] };
  await act(async () => reads.shift()!({ status: 200, body: saved }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(pinButton("Unpin Remote")).toBeEnabled();
});

it("keeps a saved desktop pin over a pre-write snapshot but honors a newer snapshot", async () => {
  const remote = onePm("Remote");
  const fleet = new Fleet(onePm("Local"), remote);
  await boot(fleet);
  let finish!: (reply: Reply) => void;
  fleet.remote.state = () => new Promise(resolve => { finish = resolve; });
  await act(async () => lastSocket("tokyo").push({ type: "resync" }));
  await userEvent.click(pinButton("Pin Remote"));
  expect(pinButton("Unpin Remote")).toBeEnabled();
  await act(async () => finish({ status: 200, body: remote }));
  expect(pinButton("Unpin Remote")).toBeEnabled();
  await act(async () => lastSocket("tokyo").push({ type: "resync" }));
  await act(async () => finish({ status: 200, body: { ...remote, seq: 12 } }));
  expect(pinButton("Pin Remote")).toBeEnabled();
});

it("does not flash back when broadcasts trail a burst of desktop pin changes", async () => {
  history.replaceState(null, "", "/#/pm/1");
  const fleet = new Fleet(onePm("Local"), onePm("Remote"));
  await boot(fleet);
  await userEvent.click(pinButton("Pin project"));
  await userEvent.click(pinButton("Unpin Local"));
  await userEvent.click(pinButton("Pin Local"));
  await userEvent.click(pinButton("Unpin project"));
  expect(fleet.local.callsTo("PUT", /\/pin$/).map(call => call.body)).toEqual([
    { pinned: true }, { pinned: false }, { pinned: true }, { pinned: false },
  ]);
  const pm = makePm({ id: 1, name: "Local", pinnedAt: 1000 });
  act(() => lastSocket("local").push(changeOf(11, "pm.updated", { pm })));
  expect(pinButton("Pin project")).toBeEnabled();
  expect(pmRow("Local")).toHaveAttribute("aria-current", "page");
  act(() => lastSocket("local").push(changeOf(12, "pm.updated", { pm: { ...pm, pinnedAt: null } })));
  expect(pinButton("Pin Local")).toBeEnabled();
  act(() => lastSocket("local").push(changeOf(13, "pm.updated", { pm: { ...pm, pinnedAt: 2000 } })));
  expect(pinButton("Pin project")).toBeEnabled();
  act(() => lastSocket("local").push(changeOf(14, "pm.updated", { pm: { ...pm, pinnedAt: null } })));
  expect(pinButton("Pin Local")).toBeEnabled();
  act(() => lastSocket("local").push(changeOf(15, "pm.updated", { pm: { ...pm, pinnedAt: 3000 } })));
  expect(pinButton("Unpin project")).toBeEnabled();
});

it.each(["archive", "remove"])("drops a desktop pin on %s and ignores the obsolete response", async action => {
  const fleet = new Fleet(onePm("Local"), onePm("Remote"));
  const finish = holdPin(fleet.remote);
  await boot(fleet);
  await userEvent.click(pinButton("Pin Remote"));
  expect(pinButton("Unpin Remote")).toBeEnabled();
  if (action === "archive") {
    const pm = makePm({ id: 1, name: "Remote", archivedAt: Date.now() });
    act(() => lastSocket("tokyo").push(changeOf(11, "pm.updated", { pm })));
    expect(screen.getByRole("region", { name: "Archived" })).toBeVisible();
    act(() => lastSocket("tokyo").push(changeOf(12, "pm.updated", { pm: { ...pm, archivedAt: null } })));
  } else {
    fleet.devices = [mac];
    act(() => lastSocket("local").push({ type: "resync" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "东京" })).toBeNull());
    fleet.devices = [mac, tokyo];
    act(() => lastSocket("local").push({ type: "resync" }));
    await waitFor(() => expect(sockets("tokyo")).toHaveLength(2));
    act(() => lastSocket("tokyo").open());
  }
  expect(pinButton("Pin Remote")).toBeEnabled();
  await finish({ status: 409 });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(pinButton("Pin Remote")).toBeEnabled();
  expect(pinButton("Pin Local")).toBeEnabled();
});

it("retains an unknown desktop pin across temporary loading and checks the replacement read", async () => {
  const local = onePm("Local");
  const fleet = new Fleet(local, onePm("Remote"), [mac]);
  fleet.install();
  installFakeWebSocket();
  const { result } = renderHook(() => {
    const devices = useDevices();
    const hub = devices.hub("");
    return { hub, ...usePmPins(devices, () => hub.client, false) };
  });
  await waitFor(() => expect(sockets("local")).toHaveLength(1));
  act(() => lastSocket("local").open());
  const reads: ((reply: Reply) => void)[] = [];
  fleet.local.state = () => new Promise(resolve => reads.push(resolve));
  fleet.local.putPmPin = () => { throw new TypeError("Connection reset"); };
  await act(async () => result.current.togglePin(1, true, ""));
  expect(reads).toHaveLength(1);
  act(() => {
    lastSocket("local").drop();
    void result.current.hub.reload();
  });
  expect(result.current.hub.state.phase).toBe("loading");
  expect(result.current.pins?.get("1")?.pinnedAt).toEqual(expect.any(Number));
  await act(async () => reads[0]!({ status: 200, body: local }));
  expect(result.current.pinError).toBeNull();
  expect(result.current.pins?.get("1")?.pinnedAt).toEqual(expect.any(Number));
  await act(async () => reads[1]!({ status: 200, body: local }));
  expect(result.current.pinError?.text).toMatch(/pin Local/);
  expect(result.current.pins?.size).toBe(0);
});

it.each(["echo", "archive", "delete"])("handles a buffered %s before judging an unknown desktop pin", async event => {
  const remote = onePm("Remote");
  const fleet = new Fleet(onePm("Local"), remote);
  fleet.remote.putPmPin = () => { throw new TypeError("Connection reset"); };
  await boot(fleet);
  let finish!: (reply: Reply) => void;
  fleet.remote.state = () => new Promise(resolve => { finish = resolve; });
  await userEvent.click(pinButton("Pin Remote"));
  expect(pinButton("Unpin Remote")).toBeEnabled();
  const pm = makePm({ name: "Remote", ...(event === "echo" ? { pinnedAt: 321 } : { archivedAt: Date.now() }) });
  act(() => lastSocket("tokyo").push(event === "delete"
    ? changeOf(11, "pm.removed", { pmId: 1 })
    : changeOf(11, "pm.updated", { pm })));
  await act(async () => finish({ status: 200, body: remote }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(pinButton("Pin Local")).toBeEnabled();
  if (event === "echo") expect(pinButton("Unpin Remote")).toBeEnabled();
  else expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull();
});

it.each(["older read", "interrupted read"])("keeps an unknown desktop pin pending after an %s", async scenario => {
  const remote = onePm("Remote");
  const fleet = new Fleet(onePm("Local"), remote);
  fleet.remote.putPmPin = () => { throw new TypeError("Connection reset"); };
  await boot(fleet);
  const reads: ((reply: Reply) => void)[] = [];
  fleet.remote.state = () => new Promise(resolve => reads.push(resolve));
  if (scenario === "older read") await act(async () => lastSocket("tokyo").push({ type: "resync" }));
  await userEvent.click(pinButton("Pin Remote"));
  expect(reads).toHaveLength(1);
  if (scenario === "interrupted read") act(() => lastSocket("tokyo").drop());
  await act(async () => reads[0]!({ status: 200, body: remote }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(pinButton("Unpin Remote").hasAttribute("disabled")).toBe(scenario === "interrupted read");
  if (scenario === "interrupted read") {
    act(() => { window.dispatchEvent(new Event("online")); });
    await act(async () => lastSocket("tokyo").open());
    act(() => lastSocket("local").open());
  }
  expect(reads).toHaveLength(2);
  expect(fleet.remote.callsTo("PUT", /\/pin$/)).toHaveLength(1);
  expect(pinButton("Pin Local")).toBeEnabled();
  const saved = { ...remote, seq: 11, pms: [makePm({ name: "Remote", pinnedAt: 321 })] };
  await act(async () => reads[1]!({ status: 200, body: saved }));
  expect(pinButton("Unpin Remote")).toBeEnabled();
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each([[true, 0], [false, 0], [true, 502], [false, 500]] as const)("checks a lost desktop pin response against the device snapshot (saved %s, status %i)", async (saved, status) => {
  const remote = onePm("Remote");
  const fleet = new Fleet(onePm("Local"), remote);
  fleet.remote.putPmPin = () => {
    if (status) return { status, body: { error: "Unavailable" } };
    throw new TypeError("Connection reset");
  };
  await boot(fleet);
  const snapshot = { ...remote, seq: 11, pms: [makePm({ id: 1, name: "Remote", pinnedAt: saved ? 321 : null })] };
  let resolve!: (reply: Reply) => void;
  fleet.remote.state = () => new Promise(done => { resolve = done; });
  await userEvent.click(pinButton("Pin Remote"));
  expect(pinButton("Unpin Remote")).toBeEnabled();
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => resolve({ status: 200, body: snapshot }));
  expect(pinButton(saved ? "Unpin Remote" : "Pin Remote")).toBeEnabled();
  if (saved) expect(screen.queryByRole("alert")).toBeNull();
  else expect(screen.getByRole("alert")).toHaveTextContent(/pin.*Remote/i);
  expect(pinButton("Pin Local")).toBeEnabled();
});

it("disables the sidebar and Info pins during reconnect and leaves the ready snapshot readable", async () => {
  history.replaceState(null, "", "/#/d/" + TOKYO + "/pm/1");
  const fleet = new Fleet(onePm("Local PM"), onePm("Remote PM"));
  await boot(fleet);
  const rowPin = () => within(screen.getByRole("region", { name: "东京" })).getByRole("button", { name: "Pin Remote PM" });
  const infoPin = () => screen.getByRole("button", { name: "Pin project" });
  expect(rowPin()).toBeEnabled();
  expect(infoPin()).toBeEnabled();
  act(() => lastSocket("tokyo").drop());
  expect(rowPin()).toBeDisabled();
  expect(infoPin()).toBeDisabled();
  expect(screen.getByText("Remote PM你好")).toBeVisible();
  expect(fleet.remote.callsTo("PUT", /\/pin$/)).toHaveLength(0);
});

it.each(["", "Saved"])("does not redirect typing or Enter to Router after device removal (draft %j)", async draft => {
  const user = userEvent.setup();
  const fleet = new Fleet(onePm("Local PM"), onePm("Remote PM"));
  await boot(fleet);
  if (draft) await user.type(composer(), draft);
  await user.click(pmRow("Local PM"));
  await user.type(composer(), "Private");
  await user.click(pmRow("Remote PM"));
  await user.type(composer(), "Remote");
  expect(composer()).toHaveFocus();
  fleet.devices = [mac];
  act(() => lastSocket("local").push({ type: "resync" }));
  await waitFor(() => expect(location.hash).toBe("#/router"));
  await user.keyboard(draft ? "{Enter}continued" : "continued{Enter}");
  expect(composer()).not.toHaveFocus();
  expect(composer()).toHaveValue(draft);
  const writes = /messages$|router\/commands$/;
  expect(fleet.local.callsTo("POST", writes)).toHaveLength(0);
  expect(fleet.remote.callsTo("POST", writes)).toHaveLength(0);
  await user.click(pmRow("Local PM"));
  expect(composer()).toHaveFocus();
  expect(composer()).toHaveValue("Private");
  await user.click(within(rail()).getByRole("button", { name: "Router" }));
  expect(composer()).toHaveFocus();
  expect(composer()).toHaveValue(draft);
  await user.keyboard("explicit{Enter}");
  await waitFor(() => expect(fleet.local.callsTo("POST", /router\/commands$/)).toHaveLength(1));
});

it("keeps keyboard input inside creation when losing the active computer restores a local draft", async () => {
  const user = userEvent.setup();
  const fleet = new Fleet(onePm("Local PM"), onePm("Remote PM"));
  history.replaceState(null, "", "/#/c/1");
  await boot(fleet);
  await user.type(composer(), "Private draft");
  await user.click(pmRow("Remote PM"));
  await user.click(within(screen.getByRole("region", { name: "东京" })).getByRole("button", { name: "New project manager" }));
  await user.type(screen.getByRole("textbox", { name: "Name" }), "Remote draft");
  fleet.devices = [mac];
  act(() => lastSocket("local").push({ type: "resync" }));
  await screen.findByText("Computer unavailable");
  await waitFor(() => expect(location.hash).toBe("#/c/1"));
  await user.keyboard("continued{Enter}");
  expect(fleet.local.callsTo("POST", /messages$|pms$/)).toHaveLength(0);
  expect(fleet.remote.callsTo("POST", /messages$|pms$/)).toHaveLength(0);
  expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
  await user.keyboard("{Escape}");
  expect(await screen.findByRole("textbox", { name: "Message" })).toHaveValue("Private draft");
});

it("distinguishes identically named pinned projects in the list and active header", async () => {
  const user = userEvent.setup();
  const snapshot = { ...onePm("星舟"), pms: [makePm({ id: 1, name: "星舟", pinnedAt: 100 })] };
  const fleet = new Fleet(snapshot, snapshot);
  await boot(fleet);
  const pinned = within(screen.getByRole("region", { name: "Pinned" }));
  await user.click(pinned.getByRole("button", { name: "星舟 Mac" }));
  await user.type(composer(), "Local");
  await user.click(pinned.getByRole("button", { name: "星舟 东京" }));
  expect(composer()).toHaveValue("");
  expect(screen.getByRole("main").querySelector("header")).toHaveTextContent("东京");
  expect(location.hash).toBe(`#/d/${TOKYO}/c/1`);
});

it("distinguishes same-name computers in project groups and the creation picker", async () => {
  const fleet = new Fleet(onePm("Studio"), onePm("Studio"), [mac, { ...tokyo, name: mac.name }]);
  await boot(fleet);
  const remote = screen.getByRole("region", { name: "Mac (3f2b8c1e)" });
  await userEvent.click(within(remote).getByRole("button", { name: "New project manager" }));
  expect(screen.getByRole("combobox", { name: "Device" })).toHaveTextContent("Mac (3f2b8c1e)");
});
