import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createStore } from "zustand";
import { AGENT_VENDORS, vendorLabel } from "../../../shared/index.ts";
import type { FeishuStatusView } from "../../../shared/feishu.ts";
import type { ProvidersStatusResponse } from "../../../shared/index.ts";
import { localClient } from "../../client.ts";
import { DeviceReadsProvider, type DeviceRead } from "../../data-view.ts";
import { LOCAL_DEVICE, type DeviceKey } from "../../devices.ts";
import { SETTLE_MS } from "../../limits.ts";
import { queryClient } from "../../query-client.ts";
import type { SettingsComputer } from "../../settings-device-target.ts";
import { pointerClick } from "../../test-pointer.ts";
import { FakeApi, makePm, makeSnapshot } from "../../test-utils.ts";
import { CapabilitiesPage } from "./CapabilitiesPage.tsx";
import { ChannelsPage } from "./ChannelsPage.tsx";
import { ProvidersPage } from "./ProvidersPage.tsx";
import { ResourcesPage } from "./ResourcesPage.tsx";
import { SecurityPage } from "./SecurityPage.tsx";

const FAILED = { status: 500, body: { error: "failed" } };
const RESOURCES = {
  held: [], directories: [{ id: "logs", path: "/logs", label: "Logs", bytes: 5, fileCount: 1, maxFiles: 9, maxBytes: null, truncated: false, warning: false }], branches: [],
  processes: { trackedCount: 0 }, database: { fileBytes: 2048, walBytes: 0, freelistBytes: 1024 }, totalDiskBytes: 4096,
};
const reads = createStore(() => new Map<DeviceKey, DeviceRead>([[LOCAL_DEVICE, { writable: true, status: "online", lastOnlineAt: null }]]));
const show = (page: ReactElement) => render(<DeviceReadsProvider value={reads}>{page}</DeviceReadsProvider>);
const noop = () => {};
const providers = <ProvidersPage device={LOCAL_DEVICE} computers={[]} escape={{ current: null }} onClose={noop} />;
const resources = <ResourcesPage context={{}} onClose={noop} />;
const security = <SecurityPage onClose={noop} />;

const row = (name: string) => screen.getByRole("group", { name });
const names = () => screen.getAllByRole("group").map((group) => document.getElementById(group.getAttribute("aria-labelledby") ?? "")?.textContent);
const loaders = () => screen.queryAllByRole("img", { name: "Loading" });
const again = async () => {
  const button = await screen.findByRole("button", { name: "Try again" });
  await act(() => new Promise((resolve) => setTimeout(resolve, SETTLE_MS)));
  await pointerClick(button);
};
/** Holds every answer of one read back until it is let go. */
function hold<T extends unknown[], R>(read: (...args: T) => R | Promise<R>) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  return { release: () => act(async () => release()), read: async (...args: T): Promise<R> => { await gate; return read(...args); } };
}

let api: FakeApi;
beforeEach(() => {
  api = new FakeApi(makeSnapshot({}));
  api.resources = () => ({ status: 200, body: RESOURCES });
  api.install();
});
afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("names every provider at once with nothing to press, and no name moves when the state comes", async () => {
  const status = hold(api.providersStatus);
  api.providersStatus = status.read;
  show(providers);
  const before = names();
  expect(before).toEqual(["Computer", "Fallback", ...AGENT_VENDORS.map(vendorLabel)]);
  for (const name of before.slice(1)) {
    expect(row(name!).textContent).toBe(name);
    expect(within(row(name!)).getAllByRole("img", { name: "Loading" })).toHaveLength(1);
    expect(within(row(name!)).queryByRole("button")).toBeNull();
    expect(within(row(name!)).queryByRole("combobox")).toBeNull();
  }
  await status.release();
  await waitFor(() => expect(loaders()).toHaveLength(0));
  const known = (await api.providersStatus({ refresh: false, device: null })).body as ProvidersStatusResponse;
  expect(names()).toEqual(["Computer", "Fallback", ...before.slice(2).filter((name) => known.providers.some(({ label }) => label === name))]);
  expect(within(row(vendorLabel("claude"))).getByRole("button")).toBeEnabled();
});

it("claims nothing about a provider when the read fails, and reads it again in place", async () => {
  const answer = api.providersStatus;
  api.providersStatus = () => FAILED;
  show(providers);
  await screen.findByRole("alert");
  expect(row(vendorLabel("claude")).textContent).toBe(vendorLabel("claude"));
  expect(within(row(vendorLabel("claude"))).queryByRole("button")).toBeNull();
  expect(loaders()).toHaveLength(0);
  api.providersStatus = answer;
  await again();
  await waitFor(() => expect(within(row(vendorLabel("claude"))).getByRole("button")).toBeEnabled());
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each([
  { page: "Providers", view: providers, key: "providersStatus" as const, known: vendorLabel("claude") },
  { page: "Resources", view: resources, key: "resources" as const, known: "Database" },
])("shows the earlier answer of $page on the next visit while it asks again", async ({ view, key, known }) => {
  const first = show(view);
  await waitFor(() => expect(loaders()).toHaveLength(0));
  const look = () => [row(known).textContent, within(row(known)).queryAllByRole("button").length, within(row(known)).queryAllByRole("img", { name: "Loading" }).length];
  const answered = look();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => void vi.useRealTimers());
  first.unmount();
  vi.advanceTimersByTime(10 * 60_000);
  const slow = hold(api[key] as () => unknown);
  const read = vi.fn(slow.read);
  Object.assign(api, { [key]: read });
  show(view);
  expect(look()).toEqual(answered);
  await waitFor(() => expect(read).toHaveBeenCalled());
  expect(look()).toEqual(answered);
  await slow.release();
  expect(look()).toEqual(answered);
});

it("shows what Resources is about before the sizes, and only the list waits and fails", async () => {
  const slow = hold(() => FAILED);
  api.resources = slow.read;
  show(resources);
  expect(names()).toEqual(["Computer", "Needs review", "Can be freed"]);
  expect(screen.queryByRole("button", { name: "Clean up" })).toBeNull();
  await slow.release();
  await screen.findByRole("alert");
  expect(names()).toEqual(["Computer", "Needs review", "Can be freed"]);
  expect(row("Needs review").textContent).toBe("Needs review");
  api.resources = () => ({ status: 200, body: RESOURCES });
  await again();
  await waitFor(() => expect(names()).toEqual(["Computer", "Needs review", "Can be freed", "Database", "Logs"]));
  expect(row("Needs review")).toHaveTextContent("None");
  expect(screen.getByRole("button", { name: "Clean up" })).toBeEnabled();
});

it("keeps signing in on another device usable while the browsers are read, and after that failed", async () => {
  const answer = api.browserSessions;
  const slow = hold(() => FAILED);
  api.browserSessions = slow.read;
  show(security);
  expect(within(row("Sign in on another device")).getByRole("button")).not.toHaveAttribute("aria-disabled");
  expect(screen.getByText("Signed-in browsers")).toBeInTheDocument();
  expect(loaders()).toHaveLength(1);
  await slow.release();
  await screen.findByRole("alert");
  expect(within(row("Sign in on another device")).getByRole("button")).not.toHaveAttribute("aria-disabled");
  api.browserSessions = answer;
  await again();
  await screen.findByText("This browser");
});

it("keeps the scope and the search field of Capabilities while the list is read", async () => {
  const slow = hold(api.getCapabilities);
  api.getCapabilities = slow.read;
  show(<CapabilitiesPage context={{ computerPms: new Map([[LOCAL_DEVICE, [makePm({ id: 1 })]]]) }} onClose={noop} />);
  await userEvent.type(screen.getByRole("searchbox", { name: "Search capabilities" }), "design");
  expect(within(row("CLI config sync")).getByRole("button")).not.toHaveAttribute("aria-disabled");
  expect(screen.queryByRole("switch")).toBeNull();
  await slow.release();
  await screen.findByRole("switch", { name: "design" });
  expect(screen.getByRole("searchbox", { name: "Search capabilities" })).toHaveValue("design");
});

it("shows the earlier changes of CLI config sync on the next visit, and replaces them once they are read again", async () => {
  const skill = { key: "example", name: "Example", scope: "global", sourcePath: "/example", vendors: [{ vendor: "claude", label: "Claude Code", status: "present" }, { vendor: "codex", label: "Codex", status: "will_link" }] };
  const reply = (skills: unknown[]) => ({ status: 200, body: { scannedAt: 1, mcpServers: [], skills, nonSyncable: [], truncated: false } });
  api.vendorSyncPreview = () => reply([skill]);
  const page = <CapabilitiesPage context={{ computerPms: new Map([[LOCAL_DEVICE, [makePm({ id: 1 })]]]) }} onClose={noop} />;
  const first = show(page);
  await waitFor(() => expect(row("CLI config sync")).toHaveTextContent("1 change"));
  first.unmount();
  const slow = hold(() => reply([]));
  api.vendorSyncPreview = vi.fn(slow.read);
  show(page);
  expect(row("CLI config sync")).toHaveTextContent("1 change");
  await waitFor(() => expect(api.vendorSyncPreview).toHaveBeenCalledOnce());
  await slow.release();
  await waitFor(() => expect(row("CLI config sync")).not.toHaveTextContent("1 change"));
  expect(api.vendorSyncPreview).toHaveBeenCalledOnce();
});

it("shows the earlier state of every computer in Channels on the next visit, and changes nothing until it is checked", async () => {
  const computer = (key: string, name: string): SettingsComputer => ({
    key, status: key ? "offline" : "online", info: { id: "id-" + name, name, platform: "darwin", self: !key, online: !key, link: key ? null : "local", fingerprint: null },
  }) as unknown as SettingsComputer;
  const bot = {
    state: "connected", brand: "feishu", appId: "cli_1", botName: "Bot", ownerOpenId: "ou_1", ownerName: "Sam", registration: null, missing: [], lastError: null, hosting: true, chats: [],
  } as unknown as FeishuStatusView;
  const read = vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValue(bot);
  const page = <ChannelsPage computers={[computer("", "Studio"), computer("peer", "Laptop")]} onClose={noop} />;
  const first = show(page);
  expect(row("Studio").textContent).toBe("Studio");
  expect(screen.queryByText("Waiting for host")).toBeNull();
  expect(screen.queryByText("No project groups yet")).toBeNull();
  await waitFor(() => expect(row("Studio")).toHaveTextContent("Connected"));
  const answered = row("Host computer").textContent;
  first.unmount();
  const slow = hold(async () => bot);
  read.mockImplementation(slow.read);
  show(page);
  expect(row("Studio")).toHaveTextContent("Connected");
  expect(row("Host computer").textContent).toBe(answered);
  expect(screen.getByRole("button", { name: "Resync" })).toHaveAttribute("aria-disabled", "true");
  await slow.release();
  await waitFor(() => expect(screen.getByRole("button", { name: "Resync" })).not.toHaveAttribute("aria-disabled"));
});
