import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeviceInfo, FeishuStatusView, ResourcesSnapshot } from "../shared/index.ts";
import { serverInfoFor } from "../shared/server-info.ts";
import { createClient } from "./client.ts";
import { CapabilitiesPanel } from "./components/CapabilitiesPanel.tsx";
import { SettingsDialogFixture } from "./components/settings-dialog-fixture.tsx";
import { DeviceScope } from "./device-scope.tsx";
import type { DeviceView } from "./devices.ts";
import type { NotifySettings } from "./notify.ts";
import { queryClient, resetQueryClient } from "./query-client.ts";
import { RESOURCES_QUERY_KEY } from "./resources-model.ts";
import { useComputerRename } from "./settings-drafts.ts";
import type { DeviceSettings } from "./settings-model.ts";
import { SurfaceOutlet, SurfaceScope } from "./shell-surfaces.tsx";
import { initialState, type HubState } from "./state.ts";
import { FakeApi, makePm, makeSnapshot } from "./test-utils.ts";
import type { SettingsDialogSection } from "./workbench-nav.ts";
import { WorkbenchSettings } from "./WorkbenchSettings.tsx";

const MAC_ID = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d";
const TOKYO_ID = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
const notify: NotifySettings = { permission: "granted", enabled: false, setEnabled: vi.fn(async () => {}) };
const macInfo: DeviceInfo = { id: MAC_ID, name: "Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null };
const tokyoInfo: DeviceInfo = { id: TOKYO_ID, name: "Tokyo", platform: "linux", self: false, online: true, link: "relay", fingerprint: null };

function view(info: DeviceInfo, status: DeviceView["status"], state: HubState = initialState): DeviceView {
  return { key: info.self ? "" : info.id, info, state, status, lastOnlineAt: 1_000 };
}

function readyState(pms: ReturnType<typeof makePm>[]): HubState {
  return { ...initialState, phase: "ready", pms };
}

function fleet(tokyo: DeviceView["status"], tokyoState?: HubState): DeviceSettings {
  return { devices: [view(macInfo, "online", readyState([makePm({ id: 1, name: "Mac project" })])), view(tokyoInfo, tokyo, tokyoState)], onChanged: vi.fn() };
}

function renderSettings(section: SettingsDialogSection, devices: DeviceSettings) {
  return render(
    <DeviceScope client={createClient(TOKYO_ID)} server={serverInfoFor("linux")}>
      <SettingsDialogFixture open section={section} onOpenChange={() => {}} notify={notify} devices={devices} />
    </DeviceScope>,
  );
}

const UNCONFIGURED: FeishuStatusView = {
  state: "unconfigured",
  brand: null,
  appId: null,
  botName: null,
  ownerOpenId: null,
  ownerName: null,
  registration: null,
  missing: [],
  lastError: null,
  chats: [],
};

const paths = (api: FakeApi, method: string, pattern: RegExp) => api.callsTo(method, pattern).map((call) => call.path);

afterEach(() => {
  resetQueryClient();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Settings stay on this computer while the sidebar shows another one", () => {
  it.each(["providers", "resources"] as const)("queries this computer for %s when the sidebar computer is offline", async (section) => {
    const api = new FakeApi(makeSnapshot({}));
    api.install();
    renderSettings(section, fleet("offline"));
    const local = section === "providers" ? /^\/api\/providers$/ : /^\/api\/resources$/;
    await waitFor(() => expect(paths(api, "GET", local)).toHaveLength(1));
    expect(paths(api, "GET", new RegExp(`^/d/${TOKYO_ID}/`))).toEqual([]);
    if (section === "resources") {
      expect(screen.queryByRole("combobox", { name: "Computer" })).toBeNull();
      return;
    }
    await userEvent.click(screen.getByRole("combobox", { name: "Computer" }));
    expect(await screen.findByRole("option", { name: "Tokyo" })).toHaveAttribute("aria-disabled", "true");
  });

  it("marks the Resources tab from this computer's cached scan", async () => {
    const api = new FakeApi(makeSnapshot({}));
    api.install();
    const attention = { attentionCount: 1, held: [], totalDiskBytes: 0 } as unknown as ResourcesSnapshot;
    queryClient.setQueryData(RESOURCES_QUERY_KEY(""), attention);
    renderSettings("general", fleet("online"));
    expect(await screen.findByRole("button", { name: "Resources, 1 waiting for you" })).toBeInTheDocument();
  });

  it("opens Channels for the account instead of asking for the host computer", async () => {
    const api = new FakeApi(makeSnapshot({}));
    api.install();
    const delegate = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/api/feishu") ? Promise.resolve(Response.json(UNCONFIGURED)) : delegate(input, init));
    renderSettings("channels", fleet("online"));
    const panel = await screen.findByRole("region", { name: "Channels" });
    expect(await within(panel).findByRole("button", { name: "Show QR code" })).toBeVisible();
    expect(within(panel).queryByText("Open Channels on the host computer.")).toBeNull();
  });

  it("starts Capabilities on this computer and switches to another computer's defaults and projects", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    api.install();
    renderSettings("capabilities", fleet("online", readyState([makePm({ id: 7, name: "Tokyo project" })])));
    const panel = await screen.findByRole("region", { name: "Capabilities" });
    await waitFor(() => expect(paths(api, "GET", /^\/api\/defaults\/capabilities$/)).not.toHaveLength(0));
    await user.click(within(panel).getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: "Tokyo" }));
    await waitFor(() => expect(paths(api, "GET", new RegExp(`^/d/${TOKYO_ID}/api/defaults/capabilities$`))).not.toHaveLength(0));
    await user.click(screen.getByRole("combobox", { name: "Applies to" }));
    await user.click(await screen.findByRole("option", { name: "Project" }));
    await waitFor(() => expect(paths(api, "GET", new RegExp(`^/d/${TOKYO_ID}/api/pms/7/capabilities$`))).not.toHaveLength(0));
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveTextContent("Tokyo project");
    expect(paths(api, "GET", /^\/api\/pms\/7\/capabilities$/)).toEqual([]);
  });
});

it("reads a remote project's capabilities from the computer that owns it", async () => {
  const api = new FakeApi(makeSnapshot({}));
  api.install();
  render(
    <DeviceScope client={createClient(TOKYO_ID)} server={serverInfoFor("linux")}>
      <CapabilitiesPanel scope={{ kind: "pm", pmId: 7 }} />
    </DeviceScope>,
  );
  await waitFor(() => expect(paths(api, "GET", new RegExp(`^/d/${TOKYO_ID}/api/pms/7/capabilities$`))).toHaveLength(1));
  expect(paths(api, "GET", /^\/api\/pms\/7\/capabilities$/)).toEqual([]);
});

function PhoneSettingsHome() {
  const rename = useComputerRename();
  return (
    <SurfaceScope>
      <SurfaceOutlet id="settings:mobile" />
      <WorkbenchSettings
        mobile
        quotaReady
        notify={notify}
        devices={null}
        device=""
        computers={[]}
        computerPms={new Map()}
        localServer={{ ...serverInfoFor("darwin"), currentQuota: true }}
        rename={rename}
        section={undefined}
        onOpen={() => {}}
        onBack={() => {}}
      />
    </SurfaceScope>
  );
}

it.each([false, true])("refreshes this computer's usage on the phone home page when the sidebar computer reports currentQuota %s", async (sidebarQuota) => {
  const api = new FakeApi(makeSnapshot({}));
  api.install();
  render(
    <DeviceScope client={createClient(TOKYO_ID)} server={{ ...serverInfoFor("linux"), ...(sidebarQuota ? { currentQuota: true as const } : {}) }}>
      <PhoneSettingsHome />
    </DeviceScope>,
  );
  await waitFor(() => expect(paths(api, "GET", /^\/api\/quota/)).not.toHaveLength(0));
  expect(paths(api, "GET", new RegExp(`^/d/${TOKYO_ID}/`))).toEqual([]);
});
