// 联机 P3：网页同时看好几台设备（docs/multi-device-design.md 第 4 节）。真转发（P2）还没有：入口的 /d/<设备>/... 用假 fetch 分给每台的假后端。
// 只有一台时界面和没有联机时一样；两台以上左栏按设备分组、“等你”跨设备汇总、离线变灰只读、新建项目经理选设备、设置里列设备。
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PRODUCT_NAME } from "../shared/names.ts";
import { bundledModelCatalog, emptyRouterSlice, type AccountStatusView, type DeviceFingerprint, type DeviceInfo, type Message, type RouterDecisionItem, type StateSnapshot } from "../shared/index.ts";
import { App } from "./App.tsx";
import { OFFLINE_AFTER_MS, deviceStatus } from "./devices.ts";
import {
  FakeApi,
  FakeWebSocket,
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
    await userEvent.click(railDevice("This computer"));
    await waitFor(() => expect(pmRow("小林")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /Switch computer/ })).toBeNull();
  });

  it("清单里只有本机：最左栏显示本机格子，设置里有“电脑”分类", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"), [mac]);
    await boot(fleet);
    expect(await within(rail()).findByRole("button", { name: /^Mac/ })).toBeInTheDocument();
    await userEvent.click(railDevice("Mac"));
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
  it("最左栏放设备格子，项目列表只列当前设备；同一个对话编号互不串；网址带设备", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"));
    await boot(fleet);
    expect(await within(rail()).findByRole("button", { name: /^东京/ })).toBeInTheDocument();
    expect(railDevice("Mac")).toBeInTheDocument();
    expect(title()).toBe("Router");

    await userEvent.click(railDevice("Mac"));
    expect(within(nav()).queryByRole("button", { name: /阿青/ })).toBeNull();
    await userEvent.click(pmRow("小林"));
    expect(window.location.hash).toBe("#/c/1");
    expect(title()).toBe("小林");

    await userEvent.click(railDevice("东京"));
    await waitFor(() => expect(pmRow("阿青")).toBeInTheDocument());
    expect(within(nav()).queryByRole("button", { name: /小林/ })).toBeNull();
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
    await userEvent.click(railDevice("Mac"));
    expect(screen.getByRole("heading", { name: "Mac" })).toBeInTheDocument();
    await userEvent.click(railDevice("东京"));
    await waitFor(() => expect(title()).toBe("阿青"));
    expect(within(nav()).queryByRole("button", { name: /小林/ })).toBeNull();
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
  it("断了不到 30 秒是重连中：能打字，发送等连上；更久是离线：状态点变灰、提示几分钟前的内容、输入框禁用", async () => {
    window.history.replaceState(null, "", `/#/d/${TOKYO}/c/1`);
    const fleet = new Fleet(onePm("小林"), onePm("阿青"));
    await boot(fleet);
    await waitFor(() => expect(title()).toBe("阿青"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fleet.offline = true;
    act(() => lastSocket("tokyo").drop());

    expect(railDevice("东京")).toHaveAccessibleName(/reconnecting/i);
    expect(within(rail()).getByTestId(`rail-device-dot-${TOKYO}`)).toHaveAttribute("data-status", "reconnecting");
    expect(composer()).toBeEnabled();
    act(() => {
      composer().focus();
    });
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();

    act(() => void vi.advanceTimersByTime(OFFLINE_AFTER_MS + 3 * 60_000));
    expect(railDevice("东京")).toHaveAccessibleName(/offline/i);
    expect(within(rail()).getByTestId(`rail-device-dot-${TOKYO}`)).toHaveAttribute("data-status", "offline");
    expect(screen.getByRole("status")).toHaveTextContent("东京 is offline. Showing content from 3m ago");
    expect(composer()).toBeDisabled();
    expect(composer()).toHaveAttribute("placeholder", "东京 is offline. Can\'t send messages right now");
    // 消息照常显示
    expect(within(screen.getByRole("main")).getByText("阿青你好")).toBeInTheDocument();
    // 别的设备不受影响
    expect(within(rail()).getByTestId("rail-device-dot-local")).toHaveAttribute("data-status", "online");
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
      expect(entryOf("东京要确定")).toHaveClass("bg-panel");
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
    expect(["offline", "unreachable"]).toContain(within(rail()).getByTestId(`rail-device-dot-${TOKYO}`).getAttribute("data-status"));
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
    await userEvent.click(railDevice("Mac"));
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
    await waitFor(() => expect(railDevice("Mac")).toHaveAccessibleName(/1 waiting/));
    expect(within(rail()).queryByTestId("rail-device-badge-local")).toBeNull();
    await userEvent.click(railDevice("Mac"));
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
    await userEvent.click(railDevice("Mac"));
    await userEvent.click(screen.getByRole("button", { name: "New project manager" }));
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
    await userEvent.click(railDevice("This computer"));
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
    // Info headings, one line between groups and none between rows, no boxed or shaded groups; this computer and linked computers are separate groups
    const mine = within(devices).getByRole("region", { name: "This computer" });
    const others = within(devices).getByRole("region", { name: "Your computers" });
    for (const group of [mine, others]) {
      expect(within(group).getByRole("heading").parentElement).toHaveClass("info-heading");
      expect(group).toHaveClass("info-sec");
      expect(group.className).not.toMatch(/(^|\s)(divide-y|border|rounded-\S+|bg-\S+)(\s|$)/);
    }
    expect(within(mine).getByTestId("device-row")).toHaveTextContent("Mac");
    expect(within(others).getByTestId("device-row")).toHaveTextContent("东京");
    expect(within(others).getByTestId("device-row").querySelector("svg[data-icon='line']")).toBeInTheDocument();
    expect(within(others).getByTestId("device-row").querySelector(".bg-success")).not.toBeNull();
    const rows = within(devices).getAllByTestId("device-row");
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("Mac"), expect.stringContaining("东京")]);
    // 本机那一行不再写 This computer：它所在的组就叫这个
    expect(rows[0]).not.toHaveTextContent("This computer");
    expect(rows[0]).toHaveTextContent("macOS");
    expect(rows[1]).toHaveTextContent("Linux");
    expect(rows[1]).toHaveTextContent("Online");

    const remoteRow = within(others).getByTestId("device-row");
    const settingsRow = remoteRow.querySelector("[data-slot='settings-row']") as HTMLElement;
    const leadSlot = settingsRow.children[0] as HTMLElement;
    const actionsSlot = settingsRow.children[1] as HTMLElement;
    expect(leadSlot).toHaveTextContent("Linux");
    expect(leadSlot).toHaveTextContent("Online");
    expect(actionsSlot).not.toHaveTextContent("Linux");
    expect(remoteRow.parentElement).toHaveClass("divide-y");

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
    expect(within(within(panel).getByRole("region", { name: "Your computers" })).getByText("No other computers")).toBeInTheDocument();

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

    // 4) Pairing completes (peer finishes and server pushes account.updated without resync) -> Hub order + Your computers refresh automatically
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

    const order = await within(panel).findByRole("region", { name: "Hub order" });
    expect(within(order).getByText("1. Mac")).toBeInTheDocument();
    expect(within(order).getByText("2. 东京")).toBeInTheDocument();

    await waitFor(() => expect(sockets("tokyo")).toHaveLength(1));
    act(() => lastSocket("tokyo").open());
    const others = within(panel).getByRole("region", { name: "Your computers" });
    expect(await within(others).findByText("东京")).toBeInTheDocument();
    expect(await within(others).findByText("Online")).toBeInTheDocument();

    // 5) Remote rename & priority update pushed via account.updated -> both Your computers and Hub order refresh automatically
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

    expect(await within(others).findByText("东京新机")).toBeInTheDocument();
    expect(await within(others).findByText("Same network")).toBeInTheDocument();
    await waitFor(() => expect(within(order).getByText("1. 东京新机")).toBeInTheDocument());

    // 6) Remote removal pushed via account.updated -> Your computers drops it automatically
    accountState = {
      ...accountState,
      devices: [{ id: MAC, name: "Mac", platform: "darwin", fingerprint: FP, self: true, online: true, link: "local", lastSeenAt: null }],
      centerPriority: [MAC],
      feishuHolder: MAC,
    };
    fleet.devices = [mac];
    act(() => lastSocket("local").push({ type: "account.updated" }));

    expect(await within(others).findByText("No other computers")).toBeInTheDocument();
    await waitFor(() => expect(within(order).getByText("1. Mac")).toBeInTheDocument());
  });
});

it("手机直达远端：清单及目标快照未到不误清路由，到达后仍清理真实无效编号", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse"), addEventListener() {}, removeEventListener() {} }));
  history.replaceState(null, "", `/#/d/${TOKYO}/c/999`);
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
  expect(location.hash).toBe(`#/d/${TOKYO}/c/999`);
  await act(async () => finishList(Response.json({ devices: [mac, tokyo] })));
  expect(location.hash).toBe(`#/d/${TOKYO}/c/999`);
  await act(async () => finishState({ status: 200, body: onePm("东京") }));
  await waitFor(() => expect(location.hash).toBe(""));
});

it("桌面点 0-PM 或连接中的电脑，随后新来 PM 时自动写入对话路由并恢复工作面板展开与切换", async () => {
  const user = userEvent.setup();
  const empty = makeSnapshot({ pms: [], conversations: [], sessions: [] });
  const fleet = new Fleet(empty, onePm("东京"), null);
  await boot(fleet);

  await user.click(railDevice("This computer"));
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

  await user.click(railDevice("东京"));
  expect(location.hash).toBe("");

  await act(async () => finishRemote({ status: 200, body: remoteSnapshot }));
  await waitFor(() => expect(location.hash).toBe(`#/d/${TOKYO}/c/1`));
  expect(await screen.findByRole("complementary", { name: "Work panel" })).toBeInTheDocument();
});
