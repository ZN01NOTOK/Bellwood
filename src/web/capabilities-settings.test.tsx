import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { AGENT_VENDORS, DEFAULT_AGENT_VENDOR, vendorLabel, vendorSupportsCapabilityIsolation, type StateSnapshot } from "../shared/index.ts";
import { App } from "./App.tsx";
import { capabilitiesQueryKey } from "./capabilities-model.ts";
import { LOCAL_DEVICE } from "./devices.ts";
import { queryClient } from "./query-client.ts";
import { FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makeFolder, makePm, makeProject, makeSnapshot } from "./test-utils.ts";

const lead = vendorLabel(DEFAULT_AGENT_VENDOR);
const other = vendorLabel(AGENT_VENDORS.find((v) => v !== DEFAULT_AGENT_VENDOR && vendorSupportsCapabilityIsolation(v, "skill"))!);

function snapshot(): StateSnapshot {
  return makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "阿周" }), makePm({ id: 3, name: "旧项目", archivedAt: 1_000 })],
    projects: [makeProject({ id: 1, name: "foo", pmId: 1, conversationId: 1 })],
    folders: [makeFolder({ id: 1, projectId: 1, path: "/work/foo", isMain: true })],
    conversations: [1, 2, 3].map((id) => makeConvSnapshot([], { conversation: { id, pmId: id, title: `pm-${id}` } })),
  });
}

async function boot(hash = "#/router") {
  window.history.replaceState(null, "", `/${hash}`);
  const api = new FakeApi(snapshot());
  api.install();
  installFakeWebSocket();
  render(<App />);
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  return { api, user: userEvent.setup() };
}

type User = ReturnType<typeof userEvent.setup>;

async function openCapabilities(user: User) {
  await user.click(await screen.findByRole("button", { name: "Settings" }));
  const dialog = await screen.findByRole("dialog", { name: "Settings" });
  await user.click(within(dialog).getByRole("tab", { name: "Capabilities" }));
  const panel = within(dialog).getByRole("tabpanel", { name: "Capabilities" });
  await within(panel).findByRole("region", { name: "Shared" });
  return panel;
}

const region = (scope: HTMLElement, name: string) => within(scope).getByRole("region", { name });
const patches = (api: FakeApi, path: RegExp) => api.callsTo("PATCH", path).map((c) => c.body);

describe("设置 → Capabilities：Project defaults、总助、单个项目三档", () => {
  it("默认落在 Project defaults，切到这一页才请求；按共用和各家专属分区，没有隔离粒度表", async () => {
    const { api, user } = await boot();
    await screen.findByRole("button", { name: "Settings" });
    expect(api.callsTo("GET", /capabilities/)).toHaveLength(0);
    const panel = await openCapabilities(user);
    const scope = within(panel).getByRole("tablist", { name: "Scope" });
    expect(within(scope).getAllByRole("tab").map((r) => r.textContent)).toEqual(["Router", "Project defaults", "Project"]);
    expect(within(scope).getByRole("tab", { name: "Project defaults" })).toHaveAttribute("aria-selected", "true");
    expect(api.callsTo("GET", /^\/api\/defaults\/capabilities$/)).toHaveLength(1);
    expect(within(panel).getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual(["Shared", lead, other]);
    expect(region(panel, "Shared")).toHaveTextContent("5 of 5");
    expect(within(panel).queryByText(/Enforcement/)).not.toBeInTheDocument();
    expect(within(panel).queryByRole("region", { name: "MCP servers" })).not.toBeInTheDocument();
  });

  it("插件包默认收起且默认关闭（Opt-in），整包开关发 plugin:<vendor>:<id>；半开态显示为开，点总开关整组全关", async () => {
    const { api, user } = await boot();
    const panel = await openCapabilities(user);
    const vendorSection = region(panel, lead);
    const design = within(vendorSection).getByRole("button", { name: /^design/ });
    const designSwitch = within(vendorSection).getByRole("switch", { name: "design" });
    expect(design).toHaveAttribute("aria-expanded", "false");
    expect(design).toHaveTextContent("0 of 2");
    expect(designSwitch).toHaveAttribute("aria-checked", "false");
    await user.click(design);
    expect(within(vendorSection).getByText("figma").parentElement).toHaveTextContent("figmaMCP");
    expect(within(vendorSection).getByText("critique").parentElement).toHaveTextContent("critiqueSkill");
    await user.click(designSwitch);
    await waitFor(() => expect(design).toHaveTextContent("2 of 2"));
    expect(designSwitch).toHaveAttribute("aria-checked", "true");
    expect(patches(api, /^\/api\/defaults\/capabilities$/)).toEqual([{ set: { [`plugin:${DEFAULT_AGENT_VENDOR}:design@synced`]: true } }]);

    await user.click(within(vendorSection).getByRole("switch", { name: "critique" }));
    await waitFor(() => expect(design).toHaveTextContent("1 of 2"));
    // Half-open group switch must render checked=true and turn the whole group off on click.
    expect(designSwitch).toHaveAttribute("aria-checked", "true");
    await user.click(designSwitch);
    await waitFor(() => expect(design).toHaveTextContent("0 of 2"));
    expect(designSwitch).toHaveAttribute("aria-checked", "false");
    expect(patches(api, /^\/api\/defaults\/capabilities$/).at(-1)).toEqual({
      set: { [`plugin:${DEFAULT_AGENT_VENDOR}:design@synced`]: false, "skill:design:critique": null },
    });
  });

  it("独立的 MCP 直接露出成一行；只有部分厂商能用的标出是哪几家", async () => {
    const { api, user } = await boot();
    const panel = await openCapabilities(user);
    const shared = region(panel, "Shared");
    await user.click(within(shared).getByRole("switch", { name: "playwright" }));
    expect(within(shared).getByRole("switch", { name: "playwright" })).toHaveAttribute("aria-checked", "false");
    await waitFor(() => expect(patches(api, /^\/api\/defaults\/capabilities$/)).toEqual([{ set: { "mcp:playwright": false } }]));
    await waitFor(() => expect(shared).toHaveTextContent("4 of 5"));
    expect(within(shared).getByText(`${lead}, ${other}`)).toBeInTheDocument();
  });

  it("切到总助：请求总助的选择，出厂全关；改动只发到总助", async () => {
    const { api, user } = await boot();
    const panel = await openCapabilities(user);
    await user.click(within(panel).getByRole("tab", { name: "Router" }));
    await waitFor(() => expect(region(panel, "Shared")).toHaveTextContent("0 of 5"));
    await user.click(within(region(panel, "Shared")).getByRole("switch", { name: "linear" }));
    await waitFor(() => expect(patches(api, /^\/api\/router\/capabilities$/)).toEqual([{ set: { "mcp:linear": true } }]));
    expect(patches(api, /^\/api\/defaults\/capabilities$/)).toEqual([]);
  });

  it("切到单个项目：紧凑选择器默认第一个项目；拨过的项标 Custom，一键 Reset 回到继承；选择器标出有特例的项目", async () => {
    const { api, user } = await boot();
    const panel = await openCapabilities(user);
    await user.click(within(panel).getByRole("tab", { name: "Project" }));
    const picker = await within(panel).findByRole("button", { name: "Project: 小林" });
    const shared = await within(panel).findByRole("region", { name: "Shared" });
    expect(within(panel).getByRole("region", { name: "This project" })).toHaveTextContent("1 of 1");
    expect(within(panel).getByRole("button", { name: /^Project defaults/ })).toHaveTextContent("Inherited");
    await user.click(within(shared).getByRole("switch", { name: "linear" }));
    await waitFor(() => expect(patches(api, /^\/api\/pms\/1\/capabilities$/)).toEqual([{ set: { "mcp:linear": false } }]));
    expect(within(shared).getByText("linear").parentElement).toHaveTextContent("Custom");
    expect(within(panel).getByRole("button", { name: /^Project defaults/ })).toHaveTextContent("1 custom");

    await user.click(picker);
    const list = await screen.findByRole("radiogroup", { name: "Project" });
    await waitFor(() => expect(within(list).getByRole("radio", { name: /小林/ })).toHaveTextContent("Custom"));
    expect(within(list).getByRole("radio", { name: /阿周/ })).not.toHaveTextContent("Custom");
    await user.keyboard("{Escape}");

    await user.click(within(panel).getByRole("button", { name: "Reset to Project defaults" }));
    await waitFor(() => expect(api.callsTo("DELETE", /^\/api\/pms\/1\/capabilities$/)).toHaveLength(1));
    await waitFor(() => expect(within(panel).getByRole("button", { name: /^Project defaults/ })).toHaveTextContent("Inherited"));
    expect(within(panel).queryByRole("button", { name: "Reset to Project defaults" })).not.toBeInTheDocument();
    expect(within(shared).getByRole("switch", { name: "linear" })).toHaveAttribute("aria-checked", "true");
  });

  it("改了 Project defaults 后，再看项目拿到的是跟着变过的选择", async () => {
    const { api, user } = await boot();
    const panel = await openCapabilities(user);
    await user.click(within(region(panel, "Shared")).getByRole("switch", { name: "linear" }));
    await waitFor(() => expect(patches(api, /^\/api\/defaults\/capabilities$/)).toHaveLength(1));
    await user.click(within(panel).getByRole("tab", { name: "Project" }));
    const shared = await within(panel).findByRole("region", { name: "Shared" });
    await waitFor(() => expect(within(shared).getByRole("switch", { name: "linear" })).toHaveAttribute("aria-checked", "false"));
    expect(within(shared).getByText("linear").parentElement).not.toHaveTextContent("Custom");
  });

  it("搜索：插件和子项一起筛，命中的行自动展开；都没命中写 No matches", async () => {
    const { user } = await boot();
    const panel = await openCapabilities(user);
    const search = within(panel).getByRole("searchbox", { name: "Search capabilities" });
    await user.type(search, "crit");
    expect(within(panel).getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual([lead]);
    expect(within(panel).getByRole("button", { name: /^design/ })).toHaveAttribute("aria-expanded", "true");
    expect(within(panel).getByRole("switch", { name: "critique" })).toBeInTheDocument();
    expect(within(panel).queryByRole("switch", { name: "figma" })).not.toBeInTheDocument();
    await user.clear(search);
    await user.type(search, "zzz");
    expect(within(panel).getByText("No matches")).toBeInTheDocument();
  });

  it("保存失败：报错留在页面上，开关回到服务端的真实状态", async () => {
    const { api, user } = await boot();
    api.patchCapabilities = () => ({ status: 500, body: {} });
    const panel = await openCapabilities(user);
    const shared = region(panel, "Shared");
    await user.click(within(shared).getByRole("switch", { name: "linear" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent("500");
    await waitFor(() => expect(within(shared).getByRole("switch", { name: "linear" })).toHaveAttribute("aria-checked", "true"));
    expect(api.callsTo("GET", /^\/api\/defaults\/capabilities$/).length).toBeGreaterThanOrEqual(2);
  });

  it("重扫还没回来时拨了开关：晚到的重扫结果不盖掉刚拨的开关", async () => {
    const { api, user } = await boot();
    const panel = await openCapabilities(user);
    const original = api.getCapabilities;
    let release = () => {};
    api.getCapabilities = (scope, refresh) => {
      const reply = original(scope, refresh);
      return refresh ? new Promise((resolve) => (release = () => resolve(reply))) : reply;
    };
    await user.click(within(panel).getByRole("button", { name: "Refresh" }));
    const shared = region(panel, "Shared");
    await user.click(within(shared).getByRole("switch", { name: "linear" }));
    await waitFor(() => expect(patches(api, /^\/api\/defaults\/capabilities$/)).toHaveLength(1));
    act(() => release());
    await waitFor(() => expect(within(panel).getByRole("button", { name: "Refresh" })).toBeEnabled());
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/defaults\/capabilities$/).filter((c) => c.query.get("refresh") !== "1")).toHaveLength(2));
    expect(within(shared).getByRole("switch", { name: "linear" })).toHaveAttribute("aria-checked", "false");
  });

  it("保存还没回来时有个旧 GET 读了旧状态：保存落库后旧 GET 才返回，也不盖回开关", async () => {
    const { api, user } = await boot();
    const panel = await openCapabilities(user);
    const shared = region(panel, "Shared");
    const patched = api.patchCapabilities;
    let releasePatch = () => {};
    api.patchCapabilities = async (scope, body) => {
      await new Promise<void>((resolve) => (releasePatch = resolve));
      return patched(scope, body);
    };
    await user.click(within(shared).getByRole("switch", { name: "linear" }));
    await waitFor(() => expect(patches(api, /^\/api\/defaults\/capabilities$/)).toHaveLength(1));
    const original = api.getCapabilities;
    let releaseGet = () => {};
    api.getCapabilities = (scope, refresh) => {
      const reply = original(scope, refresh);
      return new Promise((resolve) => (releaseGet = () => resolve(reply)));
    };
    void queryClient.refetchQueries({ queryKey: capabilitiesQueryKey(LOCAL_DEVICE, { kind: "default" }) });
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/defaults\/capabilities$/)).toHaveLength(2));
    await act(async () => releasePatch());
    await waitFor(() => expect(shared).toHaveTextContent("4 of 5"));
    await act(async () => releaseGet());
    expect(within(shared).getByRole("switch", { name: "linear" })).toHaveAttribute("aria-checked", "false");
    expect(shared).toHaveTextContent("4 of 5");
  });

  it("普通 GET 读了旧清单还没回来时点 Refresh：重扫出的新条目不被晚到的 GET 抹掉", async () => {
    const { api, user } = await boot();
    const panel = await openCapabilities(user);
    const original = api.getCapabilities;
    let releaseGet = () => {};
    api.getCapabilities = (scope, refresh) => {
      if (refresh) {
        const [first, ...rest] = api.capabilityInventory.groups;
        const added = { key: "mcp:freshly-added", kind: "mcp" as const, name: "freshly-added", description: null, groupId: "mcp:global", vendors: AGENT_VENDORS };
        api.capabilityInventory = {
          ...api.capabilityInventory,
          items: [...api.capabilityInventory.items, added],
          groups: [{ ...first!, itemKeys: [...first!.itemKeys, added.key] }, ...rest],
        };
        return original(scope, refresh);
      }
      const reply = original(scope, refresh);
      return new Promise((resolve) => (releaseGet = () => resolve(reply)));
    };
    void queryClient.refetchQueries({ queryKey: capabilitiesQueryKey(LOCAL_DEVICE, { kind: "default" }) });
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/defaults\/capabilities$/)).toHaveLength(2));
    await user.click(within(panel).getByRole("button", { name: "Refresh" }));
    expect(await within(panel).findByRole("switch", { name: "freshly-added" })).toBeInTheDocument();
    await act(async () => releaseGet());
    expect(within(panel).getByRole("switch", { name: "freshly-added" })).toBeInTheDocument();
  });

  it("重扫还没回来时切走再切回，在新挂载的面板里拨开关：旧面板的重扫晚到也不盖回", async () => {
    const { api, user } = await boot();
    const panel = await openCapabilities(user);
    const original = api.getCapabilities;
    let release = () => {};
    api.getCapabilities = (scope, refresh) => {
      const reply = original(scope, refresh);
      return refresh ? new Promise((resolve) => (release = () => resolve(reply))) : reply;
    };
    await user.click(within(panel).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/defaults\/capabilities$/).some((c) => c.query.get("refresh") === "1")).toBe(true));
    await user.click(within(panel).getByRole("tab", { name: "Router" }));
    await waitFor(() => expect(within(panel).queryByRole("switch", { name: "linear" })).toHaveAttribute("aria-checked", "false"));
    await user.click(within(panel).getByRole("tab", { name: "Project defaults" }));
    const shared = await within(panel).findByRole("region", { name: "Shared" });
    await user.click(within(shared).getByRole("switch", { name: "linear" }));
    await waitFor(() => expect(patches(api, /^\/api\/defaults\/capabilities$/)).toHaveLength(1));
    await waitFor(() => expect(shared).toHaveTextContent("4 of 5"));
    await act(async () => release());
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/defaults\/capabilities$/).filter((c) => c.query.get("refresh") !== "1").length).toBeGreaterThanOrEqual(2));
    expect(within(shared).getByRole("switch", { name: "linear" })).toHaveAttribute("aria-checked", "false");
  });

  it("Refresh 带 ?refresh=1 重扫清单", async () => {
    const { api, user } = await boot();
    const panel = await openCapabilities(user);
    await user.click(within(panel).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/defaults\/capabilities$/).some((c) => c.query.get("refresh") === "1")).toBe(true));
  });
});

describe("资料页的能力入口：直接进当前项目的能力页", () => {
  it("显示开了几项；点一下进项目自己的能力页，顶栏是这个项目，Back 回资料页", async () => {
    const { api, user } = await boot("#/pm/1");
    const page = await screen.findByRole("complementary", { name: "小林's settings" });
    const entry = await within(within(page).getByRole("navigation", { name: "Project manager settings pages" })).findByRole("button", { name: /Capabilities/ });
    await waitFor(() => expect(entry).toHaveTextContent("7/10"));
    entry.focus();
    await user.keyboard("{Enter}");
    const caps = await screen.findByRole("complementary", { name: "小林's settings" });
    expect(window.location.hash).toBe("#/pm/1/capabilities");
    expect(within(caps).getByRole("button", { name: "Back to profile" })).toHaveFocus();
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
    expect(within(caps).getByRole("heading", { name: "Capabilities", level: 1 })).toBeInTheDocument();
    expect(within(caps).queryByRole("tablist", { name: "Scope" })).not.toBeInTheDocument();
    await within(caps).findByRole("region", { name: "This project" });
    expect(within(caps).getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual(["Inheritance", "This project", "Shared", lead, other]);
    expect(within(region(caps, other)).getByRole("button", { name: new RegExp(`^${other}`) })).toHaveAttribute("aria-expanded", "false");
    expect(api.callsTo("GET", /^\/api\/pms\/1\/capabilities$/).length).toBeGreaterThanOrEqual(1);
    await user.keyboard("{Enter}");
    const nav = await within(page).findByRole("navigation", { name: "Project manager settings pages" });
    expect(within(nav).getByRole("button", { name: /Capabilities/ })).toHaveFocus();
    expect(window.location.hash).toBe("#/pm/1");
  });

  it("能力页里点 Project defaults 打开设置，落在 Project defaults 上", async () => {
    const { user } = await boot("#/pm/1/capabilities");
    const caps = await screen.findByRole("complementary", { name: "小林's settings" });
    await user.click(await within(caps).findByRole("button", { name: /^Project defaults/ }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(within(dialog).getByRole("tab", { name: "Capabilities" })).toHaveAttribute("aria-selected", "true");
    expect(within(dialog).getByRole("tab", { name: "Project defaults" })).toHaveAttribute("aria-selected", "true");
  });

  it("手输已归档项目的能力页地址：回落到只读资料页，不渲染可编辑的能力页", async () => {
    await boot("#/pm/3/capabilities");
    const page = await screen.findByRole("complementary", { name: "旧项目's settings" });
    await within(page).findByRole("region", { name: "Archive status" });
    expect(within(page).queryByRole("region", { name: "This project" })).not.toBeInTheDocument();
  });

  it("归档的项目经理没有能力入口", async () => {
    await boot("#/pm/3");
    const page = await screen.findByRole("complementary", { name: "旧项目's settings" });
    const nav = await within(page).findByRole("navigation", { name: "Project manager settings pages" });
    expect(within(nav).queryByRole("button", { name: /Capabilities/ })).not.toBeInTheDocument();
  });

  it("keeps PM Info Capabilities compact under .info-sheet while Settings Capabilities shows descriptions", async () => {
    const { user } = await boot("#/pm/1/capabilities");
    const caps = await screen.findByRole("complementary", { name: "小林's settings" });
    await within(caps).findByRole("region", { name: "Shared" });
    await user.type(within(caps).getByRole("searchbox", { name: "Search capabilities" }), "verify");
    const pmDesc = await within(caps).findByText("Run the local smoke check");
    expect(pmDesc).toHaveClass("capability-desc");
    expect(pmDesc.closest(".info-sheet")).not.toBeNull();

    const settingsPanel = await openCapabilities(user);
    await user.type(within(settingsPanel).getByRole("searchbox", { name: "Search capabilities" }), "verify");
    const settingsDesc = await within(settingsPanel).findByText("Run the local smoke check");
    expect(settingsDesc).toHaveClass("capability-desc");
    expect(settingsDesc.closest(".settings-ui")).not.toBeNull();
    expect(settingsDesc.closest(".info-sheet")).toBeNull();
  });

  it("Cursor/Kimi 专属项不渲染假开关而显示 Global only，Cursor 项目页顶部如实提示仅作用于其他厂商", async () => {
    window.history.replaceState(null, "", "#/pm/1/capabilities");
    const base = makeSnapshot({
      pms: [makePm({ id: 1, name: "Cursor PM", vendor: "cursor" })],
      projects: [makeProject({ id: 1, name: "foo", pmId: 1, conversationId: 1 })],
      folders: [makeFolder({ id: 1, projectId: 1, path: "/work/foo", isMain: true })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "pm-1" } })],
    });
    const api = new FakeApi(base);
    api.capabilityInventory = {
      scannedAt: 1_000,
      truncated: false,
      items: [
        { key: "mcp:cursor-only", kind: "mcp", name: "cursor-only", description: null, groupId: "mcp:global", vendors: ["cursor"] },
        { key: "mcp:shared-mcp", kind: "mcp", name: "shared-mcp", description: null, groupId: "mcp:global", vendors: ["claude", "cursor"] },
      ],
      groups: [
        { id: "mcp:global", kind: "mcp", label: "Global", source: { kind: "global" }, itemKeys: ["mcp:cursor-only", "mcp:shared-mcp"] },
      ],
    };
    api.install();
    installFakeWebSocket();
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.last.open());

    const caps = await screen.findByRole("complementary", { name: "Cursor PM's settings" });
    const cursorRegion = await within(caps).findByRole("region", { name: "Cursor" });
    expect(within(cursorRegion).queryByRole("switch")).toBeNull();
    expect(within(cursorRegion).getByText("Global only")).toBeVisible();

    const sharedRegion = within(caps).getByRole("region", { name: "Shared" });
    expect(within(sharedRegion).getByRole("switch", { name: "shared-mcp" })).toBeInTheDocument();
    expect(within(sharedRegion).getByText("Claude Code, Cursor (global)")).toBeVisible();
    expect(within(caps).getByRole("status")).toHaveTextContent("Cursor uses global config only");
  });
});

describe("多设备 Router 提级与顶栏入口", () => {
  it("keeps keyboard focus on Open in Settings as Router capabilities finish loading", async () => {
    const { api, user } = await boot();
    const original = api.getCapabilities;
    let release = () => {};
    const pending = new Promise<void>((resolve) => { release = resolve; });
    api.getCapabilities = (scope, refresh) => pending.then(() => original(scope, refresh));
    const trigger = await screen.findByRole("button", { name: "Router capabilities" });
    trigger.focus();
    await user.keyboard("{Enter}");
    const popover = within(await screen.findByRole("dialog", { name: "Router capabilities" }));
    const action = popover.getByRole("button", { name: "Open in Settings" });
    await waitFor(() => expect(action).toHaveFocus());
    expect(popover.queryByRole("searchbox")).toBeNull();
    release();
    await popover.findByRole("searchbox", { name: "Search capabilities" });
    expect(action).toHaveFocus();
    await user.keyboard("{Enter}");
    const settings = within(await screen.findByRole("dialog", { name: "Settings" }));
    expect(settings.getByRole("tab", { name: "Router" })).toHaveAttribute("aria-selected", "true");
  });

  it("从 #/router 顶栏 Capabilities 浮层点 Open in Settings 直达 Settings → Capabilities (Router)，多设备隐藏 Computer/CLI sync 并绑定 Router Host、Change host 跳 Channels，且收 router.capabilities.updated 立即刷新", async () => {
    const LOCAL_ID = "00000000-0000-4000-8000-000000000001";
    const TOKYO_ID = "00000000-0000-4000-8000-000000000002";
    const localApi = new FakeApi(snapshot());
    const tokyoApi = new FakeApi(snapshot());
    tokyoApi.capabilityInventory = {
      scannedAt: 2_000,
      truncated: false,
      items: [
        {
          key: "mcp:tokyo-tool",
          kind: "mcp",
          name: "tokyo-tool",
          description: "Run remote diagnostics",
          groupId: "mcp:global",
          vendors: ["claude", "codex"],
        },
      ],
      groups: [
        { id: "mcp:global", kind: "mcp", label: "Global", source: { kind: "global" }, itemKeys: ["mcp:tokyo-tool"] },
      ],
    };

    const accountBody = {
      state: "signed_in",
      login: { provider: "github", userId: "1", login: "alice" },
      accountId: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa",
      relayUrl: "https://relay.example",
      relay: "connected",
      devices: [
        { id: LOCAL_ID, name: "MacBook", platform: "darwin", fingerprint: "a".repeat(64), self: true, online: true, link: "local", lastSeenAt: null },
        { id: TOKYO_ID, name: "Tokyo", platform: "linux", fingerprint: "b".repeat(64), self: false, online: true, link: "relay", lastSeenAt: null },
      ],
      approvals: [],
      centerPriority: [TOKYO_ID, LOCAL_ID],
      feishuHolder: TOKYO_ID,
    };

    window.history.replaceState(null, "", "/#/router");
    const fetchMock = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input), "http://127.0.0.1:1");
      if (url.pathname === "/api/devices") {
        return Response.json({
          devices: [
            { id: LOCAL_ID, name: "MacBook", self: true, platform: "darwin", online: true, link: "local", fingerprint: null },
            { id: TOKYO_ID, name: "Tokyo", self: false, platform: "linux", online: true, link: "relay", fingerprint: null },
          ],
        });
      }
      if (url.pathname === "/api/account") return Response.json(accountBody);
      if (url.pathname === "/api/feishu" || url.pathname === `/d/${TOKYO_ID}/api/feishu`) {
        return Response.json({ state: "unconfigured", appId: null, botName: null, ownerOpenId: null, ownerName: null, registration: null, lastError: null, missing: [], chats: [], hosting: false });
      }
      const peerMatch = /^\/d\/([^/]+)(\/.*)$/.exec(url.pathname);
      if (peerMatch?.[1] === TOKYO_ID) return tokyoApi.fetch(peerMatch[2]! + url.search, init);
      return localApi.fetch(input, init);
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      installFakeWebSocket();
      const user = userEvent.setup();
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
      act(() => {
        for (const ws of FakeWebSocket.instances) ws.open();
      });

      const routerHeader = (await screen.findByRole("heading", { level: 1, name: "Router" })).closest("header")!;
      expect(within(routerHeader).queryByText(/Hosted on/)).toBeNull();
      await user.click(screen.getByRole("button", { name: "Router capabilities" }));
      const popover = await screen.findByRole("dialog", { name: "Router capabilities" });
      await user.click(await within(popover).findByRole("button", { name: /^Shared/, expanded: false }));
      expect(await within(popover).findByRole("switch", { name: "tokyo-tool" })).toBeInTheDocument();
      expect(within(popover).queryByText(/Hosted on/)).toBeNull();
      expect(within(popover).queryByText(/Claude Code/)).toBeNull();
      const popoverLabel = within(popover).getByText("tokyo-tool");
      expect(popoverLabel).toHaveAttribute("title", "Run remote diagnostics");
      expect(within(popover).queryByRole("heading", { name: "Capabilities" })).toBeNull();
      expect(within(popover).getByRole("button", { name: "Open in Settings" }).closest(".info-toolbar")).toContainElement(
        within(popover).getByRole("searchbox", { name: "Search capabilities" }),
      );
      expect(within(popover).queryByText("Run remote diagnostics")).toBeNull();

      // Open in Settings closes popover and opens Settings -> Capabilities directly on the Router tab (showing host card, descriptions, and vendor audience).
      await user.click(within(popover).getByRole("button", { name: "Open in Settings" }));
      const dialog = await screen.findByRole("dialog", { name: "Settings" });
      expect(within(dialog).getByRole("tab", { name: "Capabilities" })).toHaveAttribute("aria-selected", "true");
      const panel = within(dialog).getByRole("tabpanel", { name: "Capabilities" });
      expect(within(panel).getByRole("tab", { name: "Router" })).toHaveAttribute("aria-selected", "true");
      expect(within(panel).queryByRole("combobox", { name: "Computer" })).toBeNull();
      expect(within(panel).queryByRole("button", { name: /CLI config sync/ })).toBeNull();
      expect(within(panel).getByText("Hosted on Tokyo")).toBeVisible();
      expect(await within(panel).findByRole("switch", { name: "tokyo-tool" })).toHaveAttribute("aria-checked", "false");
      expect(within(panel).getByText("Claude Code, Codex")).toBeVisible();
      expect(within(panel).getByText("Run remote diagnostics").closest(".info-sheet")).toBeNull();

      // Pushing router.capabilities.updated over Tokyo's WS invalidates and refreshes Tokyo's router capabilities.
      const prevCalls = tokyoApi.callsTo("GET", /^\/api\/router\/capabilities$/).length;
      const tokyoWs = FakeWebSocket.instances.find((ws) => ws.url.includes(TOKYO_ID))!;
      act(() => {
        tokyoWs.push({
          seq: 99,
          type: "router.capabilities.updated",
          data: { rev: 2, writer: TOKYO_ID, updatedAt: 3_000 },
        });
      });
      await waitFor(() =>
        expect(tokyoApi.callsTo("GET", /^\/api\/router\/capabilities$/).length).toBeGreaterThan(prevCalls),
      );

      // Switching to Project defaults reveals Computer selector and CLI config sync.
      await user.click(within(panel).getByRole("tab", { name: "Project defaults" }));
      expect(await within(panel).findByRole("combobox", { name: "Computer" })).toBeVisible();
      expect(within(panel).getByRole("button", { name: /CLI config sync/ })).toBeVisible();

      // Switching back to Router and clicking Change host jumps to Settings -> Channels.
      await user.click(within(panel).getByRole("tab", { name: "Router" }));
      await user.click(within(panel).getByRole("button", { name: "Change host" }));
      expect(within(dialog).getByRole("tab", { name: "Channels" })).toHaveAttribute("aria-selected", "true");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
