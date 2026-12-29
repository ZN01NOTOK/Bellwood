// 联机 P3：网页同时看好几台设备（docs/multi-device-design.md 第 4 节）。真转发（P2）还没有：入口的 /d/<设备>/... 用假 fetch 分给每台的假后端。
// 只有一台时界面和没有联机时一样；两台以上左栏按设备分组、“等你”跨设备汇总、离线变灰只读、新建项目经理选设备、设置里列设备。
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PRODUCT_NAME } from "../shared/names.ts";
import { bundledModelCatalog, emptyRouterSlice, type AccountStatusView, type DeviceFingerprint, type DeviceInfo, type Message, type RouterDecisionItem, type StateSnapshot } from "../shared/index.ts";
import "./next/index.tsx";
import { SETTLE_MS } from "./limits.ts";
import { pointerClick } from "./test-pointer.ts";
import { App } from "./App.tsx";
import { OFFLINE_AFTER_MS, deviceStatus } from "./devices.ts";
import { MOBILE_SHELL_QUERY } from "./useMediaQuery.ts";
import {
  FakeApi,
  FakeWebSocket,
  TEST_BOOT_ID,
  changeOf,
  installFakeNotification,
  installFakeWebSocket,
  reachRemote,
  makeConvSnapshot,
  makeConversation,
  makeMessage,
  makePm,
  makeSession,
  makeSnapshot,
  makeUserMessage,
  type Reply,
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
  await act(async () => render(<App />));
  await waitFor(() => expect(sockets("local")).toHaveLength(1));
  act(() => lastSocket("local").open());
  if (connect && !fleet.offline && fleet.devices && fleet.devices.length > 1) {
    await waitFor(() => expect(sockets("tokyo")).toHaveLength(1));
    await act(() => reachRemote(lastSocket("tokyo")));
  }
}

const rail = () => screen.getByRole("navigation", { name: "Projects" });
const railDevice = (name: string) => within(rail()).getByText(name).closest("button")!;
const pmRow = (name: string) => within(rail()).getByText(name, { selector: ".t-row-name" }).closest("button")!;
const title = () => screen.getByRole("main").querySelector('[data-place="chat"]')?.getAttribute("aria-label");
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
    expect(await screen.findByRole("region", { name: "This computer" })).toBeVisible();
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
    await userEvent.click(within(dialog).getByRole("button", { name: "Computers" }));
    const devices = await within(dialog).findByRole("region", { name: "Computers" });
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
  it("allows drafting while reconnecting and shows the unsent text read-only once offline", async () => {
    window.history.replaceState(null, "", `/#/d/${TOKYO}/c/1`);
    const fleet = new Fleet(onePm("小林"), onePm("阿青"));
    await boot(fleet);
    await waitFor(() => expect(title()).toBe("阿青"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fleet.offline = true;
    act(() => lastSocket("tokyo").drop());

    expect(railDevice("东京")).toHaveAccessibleName(/reconnecting/i);
    expect(within(rail()).getByRole("region", { name: "东京" })).toHaveTextContent("Reconnecting");
    expect(composer()).toBeEnabled();
    act(() => {
      composer().focus();
    });
    fireEvent.change(composer(), { target: { value: "Keep while reconnecting" } });
    expect(composer()).toHaveValue("Keep while reconnecting");
    expect(screen.getByRole("button", { name: "Send" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(composer(), { key: "Enter" });
    expect(fleet.remote.callsTo("POST", /messages$/)).toHaveLength(0);

    act(() => void vi.advanceTimersByTime(OFFLINE_AFTER_MS + 3 * 60_000));
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(railDevice("东京")).toHaveAccessibleName(/offline/i);
    expect(railDevice("东京")).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("东京 is offline, last seen 3m ago")).toBeVisible();
    expect(screen.getByText("Not sent: Keep while reconnecting")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    // 消息照常显示
    expect(within(screen.getByRole("main")).getByText("阿青你好")).toBeInTheDocument();
    // 别的设备不受影响
    expect(railDevice("Mac")).toBeEnabled();
  });

  it("keeps remote questions readable but blocks offline answers independently of local questions", async () => {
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
    const needsSection = await screen.findByRole("group", { name: "Waiting for you" });
    expect(within(needsSection).getAllByRole("region")).toHaveLength(2);
    expect(within(needsSection).getByText("东京要确定")).toBeInTheDocument();
    expect(within(needsSection).getByText("本机要确定")).toBeInTheDocument();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fleet.offline = true;
    act(() => lastSocket("tokyo").drop());
    act(() => void vi.advanceTimersByTime(OFFLINE_AFTER_MS + 1_000));
    const remote = within(within(needsSection).getByRole("region", { name: "阿青" }));
    const local = within(within(needsSection).getByRole("region", { name: "小林" }));
    expect(remote.getByText("Offline")).toBeVisible();
    expect(local.queryByText("Offline")).toBeNull();
    expect(remote.getByText("东京要确定")).toBeVisible();
    const blocked = remote.getByRole("button", { name: /方案 A$/ });
    expect(blocked).toHaveAttribute("aria-disabled", "true");
    expect(local.getByRole("button", { name: /方案 A$/ })).not.toHaveAttribute("aria-disabled");
    fireEvent.click(blocked);
    expect(fleet.remote.callsTo("POST", /resolve$/)).toHaveLength(0);
  });

  it("从没连上过：最左栏标离线，进去是“还没连上这台设备”", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"));
    fleet.offline = true;
    await boot(fleet);
    const offline = within(rail()).getByRole("region", { name: "东京" });
    await waitFor(() => expect(offline).toHaveTextContent("Offline"));
    expect(within(offline).queryByRole("button")).toBeNull();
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
    expect(within(rail()).queryByRole("group", { name: "Waiting for you" })).toBeNull();
    expect(document.title).toBe(`(2) ${PRODUCT_NAME}`);
    await userEvent.click(routerRow);
    const needsSection = await screen.findByRole("group", { name: "Waiting for you" });
    await userEvent.click(within(needsSection).getByRole("button", { name: /阿青/ }));
    expect(window.location.hash).toBe(`#/d/${TOKYO}/c/1`);
  });

  it("只有一台时左栏列表同样没有独立 Needs You 分组，对话行照常给读屏标出 Needs You", async () => {
    const fleet = new Fleet(onePm("小林", [ask(5, "本机要确定")]), onePm("阿青"), [mac]);
    await boot(fleet);
    expect(pmRow("小林")).toHaveAccessibleName(/Needs you/);
    expect(within(rail()).queryByTestId("rail-device-badge-local")).toBeNull();
    await within(rail()).findByRole("img", { name: "Needs you" });
    expect(within(rail()).queryByRole("group", { name: "Waiting for you" })).toBeNull();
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
    await userEvent.click(within(screen.getByRole("region", { name: "Mac" })).getByRole("button", { name: /^New project manager on / }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Mac" }));
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "东京" }));
    expect(within(dialog).getByRole("button", { name: "东京" })).toBeVisible();
    await userEvent.click(within(dialog).getByRole("button", { name: "Model" }));
    await screen.findByRole("menuitem", { name: /Provider: Antigravity/ });
    await userEvent.keyboard("{Escape}");
    expect(fleet.remote.callsTo("GET", /^\/api\/models$/).length).toBeGreaterThan(0);
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "东京新人");
    expect(within(dialog).getByRole("button", { name: "Create" })).toBeEnabled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)).toHaveLength(1));
    expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)[0]!.body).toMatchObject({ name: "东京新人", vendor: "agy" });
    expect(fleet.local.callsTo("POST", /^\/api\/pms$/)).toHaveLength(0);
    await waitFor(() => expect(window.location.hash).toBe(`#/d/${TOKYO}/c/50`));
  });

  it("offers only this computer when no peers are linked", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"), null);
    await boot(fleet);
    await waitFor(() => expect(pmRow("小林")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /^New project manager on / }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "This computer" }));
    expect(await screen.findAllByRole("menuitemradio")).toHaveLength(1);
    expect(screen.getByRole("menuitemradio", { name: "This computer" })).toHaveAttribute("aria-checked", "true");
  });
});

describe("设置 → 设备", () => {
  it("marks this computer and requires confirmation before removing a remote computer", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"));
    await boot(fleet);
    await within(rail()).findByRole("button", { name: /^东京/ });
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Computers" }));
    const devices = await within(dialog).findByRole("region", { name: "Computers" });
    expect(within(devices).getByRole("group", { name: "Mac" })).toHaveTextContent("This computer");
    const remote = within(devices).getByRole("group", { name: "东京" });
    expect(remote).not.toHaveTextContent(/This computer|Offline/);
    await userEvent.click(within(remote).getByRole("button", { name: "More for 东京" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
    expect(await within(devices).findByText("Remove 东京?")).toBeVisible();
    expect(within(devices).getByRole("button", { name: "Remove" })).toBeVisible();
    await act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));
    await pointerClick(within(devices).getByRole("button", { name: "Cancel" }));
    expect(within(devices).getByRole("group", { name: "东京" })).toBeVisible();
    expect(fleet.local.callsTo("DELETE", /devices/)).toHaveLength(0);
  });

  it("老守护进程（没有 /api/devices）：设置里没有“电脑”分类，默认打开“通用”", async () => {
    const fleet = new Fleet(onePm("小林"), onePm("阿青"), null);
    await boot(fleet);
    await within(rail()).findByRole("button", { name: /Router/ });
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("dialog");
    expect(screen.queryByRole("button", { name: "Computers" })).toBeNull();
    expect(screen.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("combobox", { name: "Theme" })).toBeInTheDocument();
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
    await userEvent.click(within(dialog).getByRole("button", { name: "Computers" }));
    const devices = await within(dialog).findByRole("region", { name: "Computers" });
    await userEvent.click(within(devices).getByRole("button", { name: "More for 东京" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const input = await within(devices).findByRole("textbox", { name: "Computer name" });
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
    await userEvent.click(within(dialog).getByRole("button", { name: "Computers" }));
    const panel = await within(dialog).findByRole("region", { name: "Computers" });
    expect(within(panel).getByRole("group", { name: "Mac" })).toHaveTextContent("This computer");
    expect(within(panel).queryByRole("group", { name: "东京" })).toBeNull();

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
    expect(await within(panel).findByText(/042 917/)).toHaveTextContent("042 917");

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
    const computers = panel;
    expect(await within(computers).findByText("东京")).toBeInTheDocument();
    expect(within(computers).getByRole("group", { name: "东京" })).not.toHaveTextContent("Offline");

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
    expect(within(computers).queryByText("东京")).toBeNull();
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
  expect(within(screen.getByRole("region", { name: "Project managers" })).getByText("Local PM")).toBeVisible();
});

it("桌面点 0-PM 或连接中的电脑，随后新来 PM 时自动写入对话路由并恢复工作面板展开与切换", async () => {
  const user = userEvent.setup();
  const empty = makeSnapshot({ pms: [], conversations: [], sessions: [] });
  const fleet = new Fleet(empty, onePm("东京"), null);
  await boot(fleet);

  expect(screen.getByRole("region", { name: "This computer" })).toBeInTheDocument();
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
  expect(await screen.findByRole("region", { name: "Work" })).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Hide side panel" }));
  expect(screen.queryByRole("region", { name: "Work" })).toBeNull();

  await user.click(screen.getByRole("button", { name: "Show side panel" }));
  expect(screen.getByRole("region", { name: "Work" })).toBeInTheDocument();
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

  expect(within(rail()).getByRole("region", { name: "东京" })).toHaveTextContent("Connecting");
  expect(location.hash).toBe("");

  await act(async () => finishRemote({ status: 200, body: remoteSnapshot }));
  await user.click(await screen.findByRole("button", { name: "东京经理" }));
  await waitFor(() => expect(location.hash).toBe(`#/d/${TOKYO}/c/1`));
  expect(await screen.findByRole("region", { name: "Work" })).toBeInTheDocument();
});

it("routes pins and creation to the row computer and never falls back after removal", async () => {
  const fleet = new Fleet(onePm("Local PM"), onePm("Remote PM"));
  await boot(fleet);
  const remote = within(screen.getByRole("region", { name: "东京" }));
  await userEvent.click(remote.getByRole("button", { name: "Pin Remote PM" }));
  await waitFor(() => expect(fleet.remote.callsTo("PUT", /\/pin$/)).toHaveLength(1));
  expect(fleet.local.callsTo("PUT", /\/pin$/)).toHaveLength(0);
  await userEvent.click(remote.getByRole("button", { name: /^New project manager on / }));
  expect(screen.getByRole("button", { name: "东京" })).toBeVisible();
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
  await userEvent.click(screen.getByRole("button", { name: "Open projects" }));
  const drawer = within(await screen.findByRole("dialog", { name: "Projects" }));
  expect(drawer.getByRole("button", { name: "Router" })).toBeVisible();
  expect(drawer.getByRole("button", { name: "Settings" })).toBeVisible();
  await userEvent.click(drawer.getByRole("button", { name: "Local PM" }));
  await waitFor(() => expect(location.hash).toBe("#/c/1"));
});

it("preserves the remote creation draft until its computer reconnects", async () => {
  const fleet = new Fleet(onePm("Local PM"), onePm("Remote PM"));
  await boot(fleet);
  await userEvent.click(within(screen.getByRole("region", { name: "东京" })).getByRole("button", { name: /^New project manager on / }));
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "Remote draft");
  await userEvent.click(screen.getByRole("button", { name: "Main folder" }));
  await userEvent.type(screen.getByRole("textbox", { name: "Folder path" }), "/remote{Enter}");
  act(() => lastSocket("tokyo").drop());
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Remote draft");
  expect(screen.getByRole("button", { name: "Create" })).toHaveAttribute("aria-disabled", "true");
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Name" }), { key: "Enter" });
  expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)).toHaveLength(0);
  await waitFor(() => expect(sockets("tokyo")).toHaveLength(2), { timeout: 3000 });
  act(() => lastSocket("tokyo").open());
  await userEvent.click(screen.getByRole("button", { name: "Create" }));
  expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)[0]?.body).toMatchObject({ name: "Remote draft", folder: "/remote" });
  expect(fleet.local.callsTo("POST", /^\/api\/pms$/)).toHaveLength(0);
});

async function switchPmDevice(name: string) {
  await userEvent.click(screen.getByRole("button", { name: name === "Mac" ? "东京" : "Mac" }));
  await userEvent.click(await screen.findByRole("menuitemradio", { name }));
}

it("keeps the draft when the destination goes offline during discard confirmation", async () => {
  const fleet = new Fleet(onePm("Local PM"), onePm("Remote PM"));
  await boot(fleet);
  await userEvent.click(within(screen.getByRole("region", { name: "Mac" })).getByRole("button", { name: /^New project manager on / }));
  await userEvent.click(screen.getByRole("button", { name: "Main folder" }));
  await userEvent.type(screen.getByRole("textbox", { name: "Folder path" }), "/local{Enter}");
  await switchPmDevice("东京");
  const change = screen.getByRole("button", { name: "Switch" });
  act(() => lastSocket("tokyo").drop());
  await pointerClick(change);
  expect(screen.getByRole("button", { name: "Mac" })).toHaveFocus();
  expect(screen.getByRole("button", { name: "Main folder" })).toHaveTextContent("local");
});

async function submitRemote() {
  const fleet = new Fleet(onePm("Local PM"), onePm("Remote PM"));
  let finish!: (reply: Reply) => void;
  fleet.remote.createPm = () => new Promise(resolve => { finish = resolve; });
  await boot(fleet);
  await userEvent.click(within(screen.getByRole("region", { name: "东京" })).getByRole("button", { name: /^New project manager on / }));
  const name = screen.getByRole("textbox", { name: "Name" });
  await userEvent.type(name, "Old");
  const memory = screen.getByRole("textbox", { name: "Memory" });
  await userEvent.type(memory, "Sent");
  await userEvent.click(screen.getByRole("button", { name: "Create" }));
  expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)[0]?.body).toMatchObject({ name: "Old", persona: "Sent" });
  expect(name).toBeDisabled();
  expect(memory).toBeDisabled();
  expect(screen.getByRole("button", { name: "东京" })).toBeDisabled();
  await userEvent.type(memory, " plus new");
  expect(memory).toHaveValue("Sent");
  return { fleet, name, memory, finish };
}

it("locks the submitted draft and prevents duplicate writes until the receipt arrives", async () => {
  const { fleet, finish, name } = await submitRemote();
  fireEvent.keyDown(name, { key: "Enter" });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.getByRole("button", { name: "东京" })).toBeDisabled();
  await act(async () => finish({ status: 201, body: { pmId: 50, conversationId: 50 } }));
  expect(location.hash).toBe("#/d/" + TOKYO + "/c/50");
  expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)).toHaveLength(1);
  expect(fleet.local.callsTo("POST", /^\/api\/pms$/)).toHaveLength(0);
  expect(fleet.remote.callsTo("PUT", /^\/api\/pms\//)).toHaveLength(0);
});

it("keeps the desktop draft across a resize while creating", async () => {
  const mobile = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", (query: string) => query === MOBILE_SHELL_QUERY ? mobile : { matches: false });
  const { finish } = await submitRemote();
  mobile.matches = true;
  act(() => { mobile.dispatchEvent(new Event("change")); });
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Old");
  await act(async () => finish({ status: 500, body: { error: "Failed" } }));
  expect(location.hash).toBe("");
  expect(screen.getByRole("textbox", { name: "Memory" })).toHaveValue("Sent");
});

it("protects a failed draft across keyboard cancellation and explicit retry", async () => {
  const { fleet, name, memory, finish } = await submitRemote();
  await act(async () => finish({ status: 500, body: { error: "Failed" } }));
  expect(screen.getByRole("alert")).toBeVisible();
  expect(name).toHaveValue("Old");
  expect(memory).toHaveValue("Sent");
  await userEvent.type(memory, " plus new");
  await switchPmDevice("Mac");
  expect(screen.getByRole("button", { name: "Keep editing" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  expect(screen.getByRole("button", { name: "东京" })).toHaveFocus();
  expect(memory).toHaveValue("Sent plus new");
  expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)).toHaveLength(1);
  fleet.remote.createPm = () => ({ status: 201, body: { pmId: 51, conversationId: 51 } });
  await userEvent.click(screen.getByRole("button", { name: "Create" }));
  expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)[1]?.body).toMatchObject({ name: "Old", persona: "Sent plus new" });
  expect(location.hash).toBe("#/d/" + TOKYO + "/c/51");
});

it.each([
  { open: "东京", switchToLocal: false, status: 201 },
  { open: "Mac", switchToLocal: false, status: 201 },
  { open: "东京", switchToLocal: true, status: 201 },
  { open: "东京", switchToLocal: true, status: 500 },
])("isolates late creation $status after reopening on $open (switch to local $switchToLocal)", async ({ open, switchToLocal, status }) => {
  const { fleet, finish } = await submitRemote();
  await userEvent.click(screen.getByRole("button", { name: "Close" }));
  await userEvent.click(screen.getByRole("button", { name: "New project manager on " + open }));
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "New draft");
  if (switchToLocal) {
    await switchPmDevice("Mac");
    await pointerClick(screen.getByRole("button", { name: "Switch" }));
  }
  await act(async () => finish({ status, body: status === 201 ? { pmId: 50, conversationId: 50 } : { error: "Failed" } }));
  expect(screen.getByRole("button", { name: switchToLocal ? "Mac" : open })).toBeVisible();
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("New draft");
  expect(screen.getByRole("button", { name: "Create" })).not.toHaveAttribute("aria-disabled");
  expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)).toHaveLength(1);
  expect(fleet.local.callsTo("POST", /^\/api\/pms$/)).toHaveLength(0);
  expect(screen.queryByRole("alert")).toBeNull();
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
  await user.click(within(screen.getByRole("region", { name: "东京" })).getByRole("button", { name: /^New project manager on / }));
  await user.type(screen.getByRole("textbox", { name: "Name" }), "New remote");
  await user.click(screen.getByRole("button", { name: "Create" }));
  expect(fleet.remote.callsTo("POST", /^\/api\/pms$/)).toHaveLength(1);

  act(() => lastSocket("tokyo").drop());
  await act(async () => finish());
  expect(location.hash).toBe("#/d/" + TOKYO + "/c/50");
  expect(await screen.findByRole("img", { name: "Loading" })).toBeVisible();
  const expectNoRecipient = () => {
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.queryByLabelText("Add files")).toBeNull();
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
    expect(screen.queryByLabelText("Add files")).toBeNull();
  };
  await screen.findByText("Project not available yet");
  expectWaiting();
  if (width === 560) {
    const toggle = screen.getByRole("button", { name: "Open projects" });
    await user.click(toggle);
    const drawer = within(await screen.findByRole("dialog", { name: "Projects" }));
    expect(drawer.getByRole("button", { name: "Existing PM" })).toBeVisible();
    await user.keyboard("{Escape}");
  }

  act(() => lastSocket("local").push(changeOf(11, "pm.created", { pm: makePm({ id: 50, name: "Juniper" }) })));
  expectWaiting();
  if (width === 560) expect(screen.getByRole("button", { name: "Open projects" })).toBeEnabled();
  act(() => lastSocket("local").push(changeOf(12, "conversation.created", {
    conversation: makeConversation({ kind: "pm", id: 50, pmId: 50, title: "Juniper" }),
  })));
  if (path.startsWith("/pm/")) {
    expect(await screen.findByRole("dialog", { name: "Juniper" })).toBeVisible();
  } else {
    expect(await screen.findByRole("region", { name: "Juniper" })).toBeVisible();
    expect(composer()).toHaveValue("");
  }
  expect(location.hash).toBe(path.startsWith("/pm/") ? "#/c/50" : "#" + path);
});

it.each(["/pm/999/files", "/w/1", `/d/${TOKYO}/c/1`])("recovers a stale compact desktop %s link without trapping the list", async (path) => {
  vi.stubGlobal("innerWidth", 560);
  history.replaceState(null, "", "/#" + path);
  const fleet = new Fleet(onePm("Existing PM"), onePm("Remote PM"), null);
  await boot(fleet);
  await waitFor(() => expect(location.hash).toBe("#/router"));
  expect(await screen.findByRole("log", { name: "Messages" })).toBeVisible();
  expect(screen.queryByRole("region", { name: "Existing PM" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Work" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Open projects" }));
  const list = await screen.findByRole("dialog", { name: "Projects" });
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
  expect(await screen.findByText("Can’t load this Worker")).toBeVisible();
  expect(location.hash).toBe(requested);
  expect(screen.queryByText("Worker not found")).toBeNull();
  fleet.remote.lookup = () => ({ status: 200, body: { conversations: [worker], sessions: [] } });
  await user.click(screen.getByRole("button", { name: "Try again" }));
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
  expect(list.getByRole("button", { name: /^Archived PM/ })).toHaveAttribute("aria-current", "true");
  expect(list.queryByRole("button", { name: /^Second archived/ })).toBeNull();
  await userEvent.click(list.getByRole("button", { name: "Archived" }));
  expect(list.getByRole("button", { name: /^Second archived/ })).toBeVisible();
});

it("disables the sidebar and Info pins during reconnect and leaves the ready snapshot readable", async () => {
  history.replaceState(null, "", "/#/d/" + TOKYO + "/pm/1");
  const fleet = new Fleet(onePm("Local PM"), onePm("Remote PM"));
  await boot(fleet);
  const rowPin = () => within(screen.getByRole("region", { name: "东京" })).getByRole("button", { name: "Pin Remote PM" });
  const infoPin = () => screen.getByRole("menuitem", { name: "Pin" });
  expect(rowPin()).toBeEnabled();
  expect(await screen.findByRole("menuitem", { name: "Pin" })).toBeEnabled();
  act(() => lastSocket("tokyo").drop());
  expect(within(screen.getByRole("region", { name: "东京" })).queryByRole("button", { name: "Pin Remote PM" })).toBeNull();
  expect(infoPin()).toHaveAttribute("aria-disabled", "true");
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
  expect.soft(composer()).not.toHaveFocus();
  expect.soft(composer()).toHaveValue(draft);
  const writes = /messages$|router\/commands$/;
  expect.soft(fleet.local.callsTo("POST", writes)).toHaveLength(0);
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
  await user.click(within(screen.getByRole("region", { name: "东京" })).getByRole("button", { name: /^New project manager on / }));
  await user.type(screen.getByRole("textbox", { name: "Name" }), "Remote draft");
  fleet.devices = [mac];
  act(() => lastSocket("local").push({ type: "resync" }));
  await screen.findByText("Computer unavailable");
  await waitFor(() => expect(location.hash).toBe("#/c/1"));
  await user.keyboard("continued");
  expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
  await user.keyboard("{Enter}");
  expect(fleet.local.callsTo("POST", /messages$|pms$/)).toHaveLength(0);
  expect(fleet.remote.callsTo("POST", /messages$|pms$/)).toHaveLength(0);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(await screen.findByRole("textbox", { name: "Message" })).toHaveValue("Private draft");
});

it("distinguishes identically named pinned projects in the list and active header", async () => {
  const user = userEvent.setup();
  const snapshot = { ...onePm("星舟"), pms: [makePm({ id: 1, name: "星舟", pinnedAt: 100 })] };
  const fleet = new Fleet(snapshot, snapshot);
  await boot(fleet);
  const pinned = within(screen.getByRole("region", { name: "Pinned" }));
  await user.click(pinned.getByRole("button", { name: /^星舟\s*Mac$/ }));
  expect(title()).toBe("星舟 (Mac)");
  await user.type(composer(), "Local");
  await user.click(pinned.getByRole("button", { name: /^星舟\s*东京$/ }));
  expect(composer()).toHaveValue("");
  expect(location.hash).toBe(`#/d/${TOKYO}/c/1`);
  expect(pinned.getByRole("button", { name: /^星舟\s*东京$/ })).toHaveAttribute("aria-current", "true");
  expect(title()).toBe("星舟 (东京)");
  expect(screen.getByRole("main").querySelector('[data-place="chat"] header')).toHaveTextContent("东京");
});

it("distinguishes same-name computers in project groups and the creation picker", async () => {
  const fleet = new Fleet(onePm("Studio"), onePm("Studio"), [mac, { ...tokyo, name: mac.name }]);
  await boot(fleet);
  const remote = screen.getByRole("region", { name: "Mac (3f2b8c1e)" });
  await userEvent.click(within(remote).getByRole("button", { name: /^New project manager on / }));
  expect(screen.getByRole("button", { name: "Mac (3f2b8c1e)" })).toBeVisible();
});

it.each(["Info", "sidebar"])("moves both desktop controls from %s and restores an unstreamed pin after rejection", async entry => {
  history.replaceState(null, "", "/#/d/" + TOKYO + "/pm/1");
  const fleet = new Fleet(onePm("Same"), onePm("Same"));
  let finish!: (reply: { status: number; body: unknown }) => void;
  fleet.remote.putPmPin = () => new Promise(resolve => { finish = resolve; });
  await boot(fleet);
  const local = within(screen.getByRole("region", { name: "Mac" }));
  const remote = within(screen.getByRole("region", { name: "东京" }));
  const button = (name: string) => screen.getByRole(name.endsWith("Same") ? "button" : "menuitem", { name });
  const open = async () => { if (!screen.queryByRole("menu", { name: "Project" })) await user.click(within(screen.getByRole("log").closest("section")!).getByRole("button", { name: /Same/ })); };
  const user = userEvent.setup();
  await screen.findByRole("menuitem", { name: "Pin" });
  await user.click(entry === "Info" ? button("Pin") : remote.getByRole("button", { name: "Pin Same" }));
  const pinned = within(screen.getByRole("region", { name: "Pinned" }));
  expect(pinned.getByRole("button", { name: /^Same\s*东京$/ })).toHaveAttribute("aria-current", "true");
  await open();
  expect(button("Unpin")).toHaveAttribute("aria-disabled", "true");
  expect(button("Unpin Same")).toBeDisabled();
  await user.click(button("Unpin"));
  expect(local.getByRole("button", { name: "Pin Same" })).toBeEnabled();
  expect(fleet.remote.callsTo("PUT", /\/pin$/)).toHaveLength(1);
  const pm = makePm({ name: "Same", pinnedAt: 50 });
  await act(async () => finish({ status: 200, body: { pm, bootId: TEST_BOOT_ID, seq: 11 } }));
  expect(button("Unpin")).toBeEnabled();
  await user.click(button(entry === "Info" ? "Unpin Same" : "Unpin"));
  expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull();
  await open();
  expect(button("Pin")).toHaveAttribute("aria-disabled", "true");
  await act(async () => finish({ status: 409, body: { code: "conflict" } }));
  expect(button("Unpin Same")).toBeEnabled();
  expect(button("Unpin")).toBeEnabled();
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn't unpin Same (东京).");
  expect(within(screen.getByRole("alert")).getByRole("button", { name: "Try again" })).toBeVisible();
  await pointerClick(within(screen.getByRole("alert")).getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByRole("alert")).toBeNull();
  act(() => lastSocket("tokyo").push(changeOf(11, "pm.updated", { pm })));
  await open();
  expect(button("Unpin")).toBeEnabled();
  expect(fleet.remote.callsTo("GET", /\/state$/)).toHaveLength(2);
  expect(fleet.local.callsTo("PUT", /\/pin$/)).toHaveLength(0);
});

it("keeps keyboard navigation on the moved project, collapsed device and Info control", async () => {
  history.replaceState(null, "", "/#/pm/1");
  const local = onePm("Here");
  local.pms = [...local.pms, makePm({ id: 2, name: "Another" })];
  local.conversations = [...local.conversations, makeConvSnapshot([], { conversation: { id: 2, pmId: 2, title: "Another" } })];
  const fleet = new Fleet(local, onePm("Away"));
  let seq = 10;
  fleet.local.putPmPin = (_id, { pinned }) => ({
    status: 200, body: { pm: makePm({ name: "Here", pinnedAt: pinned ? 100 : null }), bootId: TEST_BOOT_ID, seq: ++seq },
  });
  await boot(fleet);
  const user = userEvent.setup();
  await screen.findByRole("menuitem", { name: "Pin" });
  await user.keyboard("{Escape}");
  const side = (name: string) => within(rail()).getByRole("button", { name });
  side("Pin Here").focus();
  await user.keyboard("{Enter}");
  expect(within(screen.getByRole("region", { name: "Pinned" })).getByRole("button", { name: "Here" })).toHaveFocus();
  await user.click(railDevice("Mac"));
  side("Unpin Here").focus();
  await user.keyboard(" ");
  expect(railDevice("Mac")).toHaveFocus();
  await user.click(within(screen.getByRole("log").closest("section")!).getByRole("button", { name: "Here" }));
  screen.getByRole("menuitem", { name: "Pin" }).focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(within(screen.getByRole("log").closest("section")!).getByRole("button", { name: "Here" })).toHaveFocus());
});

it("keeps keyboard focus on the same row when saving fails after the move", async () => {
  history.replaceState(null, "", "/#/pm/1");
  const fleet = new Fleet(onePm("Here"), onePm("Away"));
  let reject!: () => void;
  fleet.local.putPmPin = () => new Promise(resolve => { reject = () => resolve({ status: 409, body: { code: "conflict" } }); });
  await boot(fleet);
  within(rail()).getByRole("button", { name: "Pin Here" }).focus();
  await userEvent.keyboard("{Enter}");
  expect(within(screen.getByRole("region", { name: "Pinned" })).getByRole("button", { name: "Here" })).toHaveFocus();
  await act(async () => reject());
  expect(within(rail()).getByRole("button", { name: "Here" })).toHaveFocus();
});

it.each(["stay", "move", "return"] as const)("restores a rejected keyboard Unpin from a collapsed device unless focus moved (%s)", async action => {
  history.replaceState(null, "", "/#/pm/1");
  const local = onePm("Here");
  local.pms = [makePm({ name: "Here", pinnedAt: 30 }), makePm({ id: 2, name: "Another" })];
  local.conversations = [...local.conversations, makeConvSnapshot([], { conversation: { id: 2, pmId: 2, title: "Another" } })];
  const fleet = new Fleet(local, onePm("Away"));
  let reject!: () => void;
  fleet.local.putPmPin = () => new Promise(resolve => { reject = () => resolve({ status: 409, body: { code: "conflict" } }); });
  await boot(fleet);
  const shortcut = () => within(rail()).getByRole("button", { name: "Unpin Here" });
  await userEvent.click(railDevice("Mac"));
  shortcut().focus();
  await userEvent.keyboard("{Enter}");
  expect(railDevice("Mac")).toHaveFocus();
  if (action !== "stay") composer().focus();
  if (action === "return") railDevice("Mac").focus();
  await act(async () => reject());
  expect(shortcut()).toBeEnabled();
  const target = { stay: shortcut(), move: composer(), return: railDevice("Mac") };
  expect(target[action]).toHaveFocus();
});

it("follows the focused device's row through external pin changes without a local write", async () => {
  const fleet = new Fleet(onePm("Same"), onePm("Same"));
  await boot(fleet);
  const remote = within(screen.getByRole("region", { name: "东京" }));
  remote.getByRole("button", { name: "Pin Same" }).focus();
  const update = (seq: number, pinnedAt: number | null) =>
    act(() => lastSocket("tokyo").push(changeOf(seq, "pm.updated", { pm: makePm({ name: "Same", pinnedAt }) })));
  update(11, 50);
  expect(screen.getByRole("button", { name: /^Same\s*东京$/ })).toHaveFocus();
  update(12, null);
  expect(remote.getByRole("button", { name: "Same" })).toHaveFocus();
  expect(fleet.remote.callsTo("PUT", /\/pin$/)).toHaveLength(0);
});

it.each(["stay", "move", "blur"])("respects focus when the legacy pin stream arrives after save (%s)", async action => {
  history.replaceState(null, "", "/#/pm/1");
  const fleet = new Fleet(onePm("Here"), onePm("Away"));
  const pm = makePm({ name: "Here", pinnedAt: 50 });
  fleet.local.putPmPin = () => ({ status: 200, body: { pm } });
  await boot(fleet);
  within(rail()).getByRole("button", { name: "Pin Here" }).focus();
  await userEvent.keyboard("{Enter}");
  const row = within(rail()).getByRole("button", { name: "Here" });
  expect(row).toHaveFocus();
  if (action === "move") composer().focus();
  if (action === "blur") row.blur();
  act(() => lastSocket("local").push(changeOf(11, "pm.updated", { pm })));
  const pinned = within(screen.getByRole("region", { name: "Pinned" })).getByRole("button", { name: "Here" });
  expect(action === "stay" ? pinned : action === "move" ? composer() : document.body).toHaveFocus();
  const notice = screen.getByText(/Pin change saved/).closest('[role="status"]');
  expect(notice).toHaveAttribute("role", "status");
  expect(notice).toHaveClass("t-toast");
});
