import { useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_VENDORS,
  PROVIDER_ACTIVE_POLL_MS,
  bundledModelCatalog,
  vendorLabel,
  type DeviceInfo,
  type ProviderStatusItem,
  type ProvidersStatusResponse,
} from "../../shared/index.ts";
import { SETTLE_MS } from "../limits.ts";
import { pointerClick } from "../test-pointer.ts";
import { App } from "../App.tsx";
import type { DeviceView } from "../devices.ts";
import type { NotifySettings } from "../notify.ts";
import { PROVIDERS_QUERY_KEY } from "../provider-auth-flow.ts";
import { queryClient, resetQueryClient } from "../query-client.ts";
import type { DeviceSettings } from "../settings-model.ts";
import { PROVIDERS_GUIDED_KEY } from "../shell-model.ts";
import { initialState } from "../state.ts";
import { FakeApi, FakeWebSocket, followComputers, installFakeWebSocket, makeSnapshot } from "../test-utils.ts";
import type { SettingsDialogSection } from "../workbench-nav.ts";
import { SettingsDialogFixture } from "./settings-dialog-fixture.tsx";

const notify: NotifySettings = { permission: "granted", enabled: false, setEnabled: vi.fn(async () => {}) };

const MAC_ID = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d";
const TOKYO_ID = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
followComputers(TOKYO_ID);
const macInfo: DeviceInfo = { id: MAC_ID, name: "Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null };
const tokyoInfo: DeviceInfo = {
  id: TOKYO_ID,
  name: "Tokyo",
  platform: "linux",
  self: false,
  online: true,
  link: "relay",
  fingerprint: null,
};

function makeDeviceView(info: DeviceInfo, status: DeviceView["status"] = "online"): DeviceView {
  return { key: info.self ? "" : info.id, info, state: initialState, status, lastOnlineAt: 1_000 };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeMixedProviders(): ProvidersStatusResponse {
  const [v0, v1, v2, v3, v4, v5] = AGENT_VENDORS;
  const items: ProviderStatusItem[] = [
    {
      vendor: v0!,
      label: vendorLabel(v0!),
      installed: true,
      version: "2.1.323",
      availability: "available",
      accountSummary: "alice@example.com",
      canInstall: false,
      canUpdate: true,
      canSignOut: true,
      authMethods: [
        {
          id: "browser",
          kind: "browser_oauth",
          label: "Browser",
          variants: [
            { id: "claudeai", label: "Claude Subscription" },
            { id: "console", label: "Anthropic Console" },
          ],
          manualInput: "code_or_callback",
        },
        { id: "api_key", kind: "api_key", label: "API key", placeholder: "sk-ant-..." },
      ],
      job: null,
      authFlow: null,
    },
    {
      vendor: v1!,
      label: vendorLabel(v1!),
      installed: true,
      version: "1.5.8",
      availability: "signed_out",
      accountSummary: null,
      canInstall: false,
      canUpdate: true,
      canSignOut: false,
      authMethods: [
        {
          id: "browser",
          kind: "browser_oauth",
          label: "Google Account",
          variants: [
            { id: "oauth-personal", label: "Personal Google" },
            { id: "oauth-business", label: "Gemini Enterprise" },
          ],
          manualInput: "code_or_callback",
        },
        { id: "api_key", kind: "api_key", label: "API key", placeholder: "AIza..." },
      ],
      job: null,
      authFlow: null,
    },
    {
      vendor: v2!,
      label: vendorLabel(v2!),
      installed: true,
      version: "0.167.1",
      availability: "signed_out",
      accountSummary: null,
      canInstall: false,
      canUpdate: true,
      canSignOut: false,
      authMethods: [
        {
          id: "browser",
          kind: "browser_oauth",
          label: "Browser",
          manualInput: "callback_url",
          preferDeviceCodeWhenRemote: true,
        },
        { id: "device_code", kind: "device_code", label: "Device code" },
        { id: "api_key", kind: "api_key", label: "API key", placeholder: "sk-..." },
      ],
      job: null,
      authFlow: null,
    },
    {
      vendor: v3!,
      label: vendorLabel(v3!),
      installed: true,
      version: "1.5.2",
      availability: "signed_out",
      accountSummary: null,
      canInstall: false,
      canUpdate: true,
      canSignOut: false,
      authMethods: [
        {
          id: "api_key",
          kind: "api_key",
          label: "API key",
          placeholder: "sk-...",
          targets: [
            { id: "deepseek", label: "DeepSeek", configured: false },
            { id: "openai-codex", label: "OpenAI Codex", configured: true, supportsOauth: true },
          ],
        },
        {
          id: "browser",
          kind: "browser_oauth",
          label: "Browser",
          manualInput: "code_or_callback",
          targetIds: ["openai-codex"],
        },
      ],
      job: null,
      authFlow: null,
    },
    {
      vendor: v4!,
      label: vendorLabel(v4!),
      installed: false,
      version: null,
      availability: "not_installed",
      accountSummary: null,
      canInstall: true,
      canUpdate: false,
      canSignOut: false,
      authMethods: [{ id: "api_key", kind: "api_key", label: "API key", placeholder: "sk-..." }],
      job: null,
      authFlow: null,
    },
    {
      vendor: v5!,
      label: vendorLabel(v5!),
      installed: false,
      version: null,
      availability: "not_installed",
      accountSummary: null,
      canInstall: true,
      canUpdate: false,
      canSignOut: false,
      authMethods: [{ id: "browser", kind: "browser_oauth", label: "Browser", manualInput: "none" }],
      job: null,
      authFlow: null,
    },
  ];
  return {
    platform: "darwin",
    gitInstalled: true,
    canInstallGit: false,
    gitJob: null,
    providers: items,
  };
}

beforeEach(() => {
  resetQueryClient();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function backToProviders(user: ReturnType<typeof userEvent.setup>) {
  if (screen.queryByRole("region", { name: /^Sign in to / })) await user.click(screen.getByRole("button", { name: "Back" }));
  if (!screen.queryByRole("region", { name: "Providers" })) await user.click(screen.getByRole("button", { name: "Back" }));
}

async function providerButton(vendor: ProviderStatusItem["vendor"]) {
  return waitFor(() => within(screen.getByRole("group", { name: vendorLabel(vendor) })).getByRole("button"));
}

async function openProvider(user: ReturnType<typeof userEvent.setup>, vendor: ProviderStatusItem["vendor"]) {
  await backToProviders(user);
  await user.click(await providerButton(vendor));
}

async function switchProviderAccount(user: ReturnType<typeof userEvent.setup>) {
  const trigger = await screen.findByRole("button", { name: "Switch account" });
  expect(trigger).not.toHaveAttribute("aria-disabled", "true");
  await user.click(trigger);
}

async function answer(name: string) {
  const question = screen.getByRole("group", { name: /^(Sign out of|Remove ).*\?$/ });
  await act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));
  await pointerClick(within(question).getByRole("button", { name }));
}

async function selectMethod(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole("combobox", { name: "Sign in with" }));
  await user.click(await screen.findByRole("option", { name }));
}

const remoteKey = PROVIDERS_QUERY_KEY(TOKYO_ID);
const remoteAccount = () => queryClient.getQueryData<ProvidersStatusResponse>(remoteKey)?.providers[0]?.accountSummary;
const refreshRemote = () => act(async () => { await queryClient.invalidateQueries({ queryKey: remoteKey }); });

describe("remote sign-in synchronization", () => {
  async function prepareFlow({ switchAccount = false, deviceCode = false, starting = false, prior = "", legacy = false } = {}) {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const api = new FakeApi(makeSnapshot({}));
    const mixed = makeMixedProviders();
    let item = mixed.providers[switchAccount ? 0 : 2]!;
    if (switchAccount) item = { ...item, authMethods: [...item.authMethods, { id: "device_code", kind: "device_code", label: "Device code" }] };
    const flow: NonNullable<ProviderStatusItem["authFlow"]> = {
      flowId: "remote-flow",
      methodId: deviceCode ? "device_code" : "browser",
      phase: deviceCode ? "waiting_device_code" : "waiting_browser",
      authorizeUrl: deviceCode ? null : "https://example.test/login",
      verificationUrl: deviceCode ? "https://example.test/device" : null,
      userCode: deviceCode ? "ABCD" : null,
      manualInput: deviceCode ? "none" : "callback_url",
      ownedByOtherClient: false,
      error: null,
      expiresAt: Date.now() + 300_000,
    };
    const update = (authFlow: ProviderStatusItem["authFlow"], seq?: number) => {
      item = { ...item, authFlow, authRevision: legacy || seq === undefined ? undefined : { instance: "daemon", epoch: 1, seq } };
      return { status: 200, body: item };
    };
    if (prior === "succeeded" || prior === "cancelled") update({ ...flow, flowId: "history", phase: prior }, 1);
    api.providersStatus = () => ({ status: 200, body: { ...mixed, providers: [item] } });
    api.providerAuthStart = () => update(starting ? { ...flow, phase: "starting", authorizeUrl: null } : flow);
    api.providerAuthCancel = () => update(null);
    api.providerAuthSubmit = () => update({ ...flow, phase: "verifying" });
    api.install();
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const devices = { devices: [makeDeviceView(macInfo), makeDeviceView(tokyoInfo)], onChanged: vi.fn() };
    render(<SettingsDialogFixture open section="providers" device={TOKYO_ID} onOpenChange={() => {}} notify={notify} devices={devices} />);
    await user.click(await screen.findByRole("button", { name: new RegExp(item.label) }));
    if (switchAccount) await switchProviderAccount(user);
    const pane = await screen.findByRole("region", { name: `Sign in to ${item.label}` });
    if (!switchAccount && !deviceCode) await selectMethod(user, "Browser");
    const poll = async (next: ProviderStatusItem["authFlow"]) => {
      item = { ...item, availability: "available", accountSummary: "ready@example.test", authFlow: next };
      await act(() => vi.advanceTimersByTimeAsync(PROVIDER_ACTIVE_POLL_MS + 50));
      expect(remoteAccount()).toBe("ready@example.test");
    };
    const refreshVersion = async () => {
      item = { ...item, version: "new-version" };
      await refreshRemote();
    };
    return { api, user, pane, poll, flow, open, vendor: item.vendor, update, refreshVersion };
  }

  async function openFlow(options: Parameters<typeof prepareFlow>[0] = {}) {
    const setup = await prepareFlow(options);
    const { pane, user } = setup;
    await user.click(within(pane).getByRole("button", { name: options.deviceCode ? "Get device code" : "Open sign-in page" }));
    await within(pane).findByText(options.deviceCode ? "ABCD" : "Waiting for your browser");
    return setup;
  }

  it.each(["same", "unrelated", "other client"])("finishes a switch after changing methods only for the displayed verification (%s)", async (result) => {
    const { api, user, pane, flow, update, poll } = await openFlow({ switchAccount: true });
    api.providerAuthCancel = () => update({ ...flow, phase: "verifying" });
    await selectMethod(user, "Device code");
    expect(await within(pane).findByText("Verifying…")).toBeVisible();
    await refreshRemote();
    expect(within(pane).getByText("Verifying…")).toBeVisible();
    await poll({ ...flow, phase: "succeeded", flowId: result === "unrelated" ? "old" : flow.flowId, ownedByOtherClient: result === "other client" });
    expect(api.callsTo("POST", /auth\/start$/)).toHaveLength(1);
    if (result === "same") {
      expect(screen.getByRole("button", { name: "Switch account" })).toBeVisible();
      expect(screen.queryByRole("region", { name: /Sign in to/ })).toBeNull();
    } else expect(screen.getByRole("region", { name: /Sign in to/ })).toBeVisible();
  });

  it.each([
    ["device", "cancelled"], ["account", "cancelled"], ["device", "verifying"],
    ["refreshed", "verifying"], ["refreshed", "cancelled"], ["expired", "verifying"], ["cleared", "verifying"],
    ["empty account", "verifying"], ["cancelled", "verifying"], ["succeeded", "verifying"],
    ["legacy", "verifying"], ["read error", "verifying"], ["replacement", "verifying"],
  ] as const)("serializes reopened starts through cleanup (%s, %s)", async (scenario, phase) => {
    const switchAccount = scenario === "account" || scenario === "empty account" || scenario === "succeeded";
    const legacy = scenario === "legacy" || scenario === "read error";
    const { api, user, vendor, flow, open, update, poll, refreshVersion } = await prepareFlow({ switchAccount, prior: legacy ? "cancelled" : scenario, legacy });
    const first = deferred<void>();
    const cleanup = deferred<void>();
    const next = switchAccount ? { ...flow, flowId: "next", authorizeUrl: "https://example.test/next" }
      : { ...flow, flowId: "next", methodId: "device_code", phase: "waiting_device_code" as const, userCode: "NEXT", authorizeUrl: null };
    let starts = 0;
    api.providerAuthStart = async () => {
      if (++starts > 1) return update(next, 5);
      const created = scenario === "account" ? update(flow, 2) : null;
      await first.promise;
      return created ?? update(flow, 2);
    };
    api.providerAuthCancel = async () => {
      const response = update({ ...flow, phase }, 3);
      await cleanup.promise;
      return response;
    };
    await user.click(screen.getByRole("button", { name: "Open sign-in page" }));
    await user.click(screen.getByRole("button", { name: "Back" }));
    await openProvider(user, vendor);
    if (switchAccount) await switchProviderAccount(user);
    if (switchAccount && scenario !== "account") await selectMethod(user, "Device code");
    await user.click(await screen.findByRole("button", { name: scenario === "account" ? "Open sign-in page" : "Get device code" }));
    expect(starts).toBe(1);
    if (scenario === "refreshed" || scenario === "empty account") update(null, 1);
    if (legacy || scenario === "refreshed" || scenario === "empty account" || scenario === "cancelled" || scenario === "succeeded") await refreshVersion();
    await act(async () => first.resolve());
    expect(api.callsTo("POST", /auth\/cancel$/).map((call) => call.body)).toEqual([{ flowId: flow.flowId, onlyIfWaiting: true }]);
    expect(starts).toBe(1);
    if (scenario === "expired" || scenario === "cleared" || scenario === "replacement") {
      update(scenario === "replacement" ? next : scenario === "expired" ? { ...flow, phase: "expired" } : null, 4);
      await refreshRemote();
    }
    const read = deferred<void>();
    const status = api.providersStatus;
    api.providersStatus = async (options) => {
      await read.promise;
      if (scenario === "read error") return { status: 503, body: { error: "Offline" } };
      return status(options);
    };
    await act(async () => cleanup.resolve());
    if (phase === "verifying" && scenario !== "expired" && scenario !== "cleared") {
      expect(starts).toBe(1);
      await act(async () => read.resolve());
      if (scenario === "read error" || scenario === "replacement") {
        if (scenario === "read error") expect(screen.getByRole("button", { name: "Get device code" })).toBeEnabled();
        else expect(screen.getByText("NEXT")).toBeVisible();
        expect(starts).toBe(1);
        return;
      }
      expect(await screen.findByText("Verifying…")).toBeVisible();
      await poll({ ...flow, phase: "succeeded" });
      if (switchAccount) expect(screen.getByRole("button", { name: "Switch account" })).toBeVisible();
      expect(screen.queryByRole("region", { name: /Sign in to/ })).toBeNull();
      expect(starts).toBe(1);
      return;
    }
    read.resolve();
    expect(starts).toBe(2);
    if (switchAccount) expect(open).toHaveBeenCalledExactlyOnceWith(next.authorizeUrl, "_blank", "noopener,noreferrer");
    else expect(await screen.findByText("NEXT")).toBeVisible();
    await poll({ ...next, phase: "succeeded" });
    expect(screen.queryByRole("region", { name: /Sign in to/ })).toBeNull();
  });

  it("claims a switch that succeeded before its start response without reopening the stale URL", async () => {
    const { api, user, pane, flow, update, open } = await prepareFlow({ switchAccount: true });
    const start = deferred<void>();
    api.providerAuthStart = async () => {
      const waiting = update(flow, 2);
      await start.promise;
      return waiting;
    };
    await user.click(within(pane).getByRole("button", { name: "Open sign-in page" }));
    update({ ...flow, phase: "succeeded" }, 4);
    await refreshRemote();
    expect(pane).toBeVisible();
    await act(async () => start.resolve());
    expect(await screen.findByRole("button", { name: "Switch account" })).toBeVisible();
    expect(open).not.toHaveBeenCalled();
  });

  it.each(["before", "after", "after (legacy)"])("keeps the device code when an old poll arrives %s start returns", async (order) => {
    const { api, user, flow, update, pane } = await openFlow();
    const seq = (value: number) => order.includes("legacy") ? undefined : value;
    const old = update(flow, seq(2)).body;
    const pending = deferred<void>();
    const start = deferred<void>();
    const status = api.providersStatus;
    api.providersStatus = vi.fn(async () => {
      await pending.promise;
      return { status: 200, body: { ...makeMixedProviders(), providers: [old] } };
    });
    await act(() => vi.advanceTimersByTimeAsync(PROVIDER_ACTIVE_POLL_MS + 50));
    expect(api.providersStatus).toHaveBeenCalled();
    api.providersStatus = status;
    api.providerAuthCancel = () => update({ ...flow, phase: "cancelled" }, seq(3));
    api.providerAuthStart = async () => {
      await start.promise;
      return update({ ...flow, flowId: "next", methodId: "device_code", phase: "waiting_device_code", userCode: "NEXT" }, seq(5));
    };
    await selectMethod(user, "Device code");
    await user.click(within(pane).getByRole("button", { name: "Get device code" }));
    for (const gate of order === "before" ? [pending, start] : [start, pending]) await act(async () => gate.resolve());
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(await within(pane).findByText("NEXT")).toBeVisible();
  });

  it.each([false, true])("hides obsolete controls while verifying and waits for success (device code %s)", async (deviceCode) => {
    const { api, pane, poll, flow } = await openFlow({ deviceCode });
    await poll({ ...flow, phase: "verifying" });
    expect(within(pane).getByText("Verifying…")).toBeVisible();
    expect(within(pane).queryByRole("textbox")).toBeNull();
    expect.soft(within(pane).queryAllByText(/Copy|Open|ABCD|Waiting/)).toEqual([]);
    expect(within(pane).getByRole("button", { name: "Cancel" })).toBeEnabled();
    await poll({ ...flow, phase: "succeeded" });
    expect(pane).not.toBeInTheDocument();
    expect(api.callsTo("POST", /auth\/cancel$/)).toHaveLength(0);
  });

  it("closes on external readiness and cancels only the watched remote wait", async () => {
    const { api, pane, poll, flow, vendor, open } = await openFlow();
    await poll(flow);
    expect(pane).not.toBeInTheDocument();
    expect(api.callsTo("POST", /auth\/cancel$/)).toHaveLength(1);
    expect(api.callsTo("POST", new RegExp(`^/d/${TOKYO_ID}/api/providers/${vendor}/auth/cancel$`))[0]?.body).toEqual({
      flowId: flow.flowId, onlyIfWaiting: true,
    });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it.each(["failed", "expired"] as const)("offers retry after %s until a refresh confirms external sign-in", async (phase) => {
    const { api, pane, flow, update } = await openFlow();
    const terminal = { ...flow, phase, error: "Sign-in interrupted", authorizeUrl: null };
    const { body } = update(terminal);
    await act(() => vi.advanceTimersByTimeAsync(PROVIDER_ACTIVE_POLL_MS + 50));
    expect(await within(pane).findByText(terminal.error)).toBeVisible();
    expect(within(pane).getByRole("button", { name: "Open sign-in page" })).toBeEnabled();
    api.providersStatus = () => ({
      status: 200,
      body: { ...makeMixedProviders(), providers: [{ ...body, availability: "available", accountSummary: "ready@example.test" }] },
    });
    await refreshRemote();
    expect(remoteAccount()).toBe("ready@example.test");
    expect(pane).not.toBeInTheDocument();
    expect(api.callsTo("POST", /auth\/cancel$/)).toHaveLength(0);
  });

  it("waits for an owned start to become cancellable after external sign-in", async () => {
    const { api, pane, poll, flow, open } = await openFlow({ starting: true });
    await poll({ ...flow, phase: "starting", authorizeUrl: null });
    expect(api.callsTo("POST", /auth\/cancel$/)).toHaveLength(0);
    await poll(flow);
    expect(pane).not.toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
    expect(api.callsTo("POST", /auth\/cancel$/).map((call) => call.body)).toEqual([{ flowId: flow.flowId, onlyIfWaiting: true }]);
  });

  it("silently accepts an old daemon rejecting conditional cleanup without retrying unconditionally", async () => {
    const { api, pane, poll, flow } = await openFlow();
    api.providerAuthCancel = () => ({ status: 400, body: { error: "Unknown key onlyIfWaiting" } });
    await poll(flow);
    expect(pane).not.toBeInTheDocument();
    expect(api.callsTo("POST", /auth\/cancel$/).map((call) => call.body)).toEqual([{ flowId: flow.flowId, onlyIfWaiting: true }]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a remote verification visible when leaving during submit and reopening before cleanup returns", async () => {
    const { api, user, pane, poll, flow, update, open } = await openFlow({ switchAccount: true });
    const submit = deferred<void>();
    const cleanup = deferred<void>();
    const verifying = { ...flow, phase: "verifying" as const };
    api.providerAuthSubmit = async () => {
      const response = update(verifying);
      await submit.promise;
      return response;
    };
    api.providerAuthCancel = async () => {
      const response = update(verifying);
      await cleanup.promise;
      return response;
    };
    await user.type(within(pane).getByRole("textbox"), "callback");
    await user.click(within(pane).getByRole("button", { name: "Submit" }));
    expect(api.callsTo("POST", /auth\/submit$/)).toHaveLength(1);
    expect(within(pane).getByText("Waiting for your browser")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("button", { name: "Sign out" })).toHaveAttribute("aria-disabled", "true");
    await switchProviderAccount(user);
    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(screen.getByText("Waiting for your browser")).toBeVisible();
    expect(open).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Open sign-in page" }));
    expect(api.callsTo("POST", /auth\/start$/)).toHaveLength(1);
    expect(open).toHaveBeenLastCalledWith(flow.authorizeUrl, "_blank", "noopener,noreferrer");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    await poll(verifying);
    expect(screen.getByText("Verifying…")).toBeVisible();
    expect(api.callsTo("POST", /auth\/cancel$/).map((c) => c.body)).toEqual([{ flowId: flow.flowId, onlyIfWaiting: true }]);
    await act(async () => { submit.resolve(); });
    expect(open).toHaveBeenCalledTimes(2);
    await poll({ ...flow, phase: "failed", error: "Verification failed" });
    expect(screen.getByText("Verification failed")).toBeVisible();
    await act(async () => { cleanup.resolve(); });
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(screen.getByText("Verification failed")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Open sign-in page" }));
    await poll({ ...flow, phase: "succeeded" });
    expect(await screen.findByRole("button", { name: "Switch account" })).toBeVisible();
  });

  it("ignores a delayed verification cleanup after the account refresh clears the flow", async () => {
    const { api, user, pane, poll, flow, update, vendor } = await openFlow();
    const cleanup = deferred<void>();
    api.providerAuthCancel = async () => {
      const response = update({ ...flow, phase: "verifying" });
      await cleanup.promise;
      return response;
    };
    await user.click(within(pane).getByRole("button", { name: "Back" }));
    await poll(null);
    await act(async () => { cleanup.resolve(); });
    await user.click(screen.getByRole("button", { name: vendorLabel(vendor) }));
    expect(screen.getByText("ready@example.test")).toBeVisible();
    expect(screen.queryByText("Verifying…")).toBeNull();
  });

  it.each(["account", "revision", "cancel", "cancel before success"])("discards a stale start after %s", async (change) => {
    const { api, user, pane, flow, update, open } = await openFlow({ switchAccount: true });
    await user.click(within(pane).getByRole("button", { name: "Cancel" }));
    const start = deferred<void>();
    const revision = { instance: "daemon", epoch: 1, seq: 1 };
    const { body } = update(null);
    const waiting = { ...flow, flowId: "late" };
    api.providerAuthStart = async () => {
      await start.promise;
      if (change === "cancel before success") {
        return { status: 200, body: { ...body, accountSummary: "stale@example.test", authFlow: { ...waiting, phase: "succeeded" } } };
      }
      return { status: 200, body: { ...body, authFlow: waiting, authRevision: change === "revision" ? revision : undefined } };
    };
    await user.click(await within(pane).findByRole("button", { name: "Open sign-in page" }));
    const newer = {
      ...body,
      accountSummary: change === "account" ? "new@example.test" : body.accountSummary,
      authRevision: change === "revision" ? { ...revision, seq: 2 } : undefined,
      authFlow: change.startsWith("cancel") ? waiting : null,
    };
    api.providersStatus = () => ({ status: 200, body: { ...makeMixedProviders(), providers: [newer] } });
    await refreshRemote();
    if (newer.authFlow) await user.click(await within(pane).findByRole("button", { name: "Cancel" }));
    await act(async () => { start.resolve(); });
    expect(remoteAccount()).not.toBe("stale@example.test");
    expect(await within(pane).findByRole("button", { name: "Open sign-in page" })).toBeEnabled();
    expect(within(pane).queryByText("Waiting for your browser")).toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
    if (change === "account") expect(remoteAccount()).toBe("new@example.test");
  });

  it("conditionally cleans up a starting flow and never retries an old daemon rejection", async () => {
    const { api, user, pane, flow } = await openFlow({ starting: true });
    api.providerAuthCancel = () => ({ status: 400, body: { error: "Unknown key onlyIfWaiting" } });
    await selectMethod(user, "Device code");
    await selectMethod(user, "Browser");
    expect(within(pane).getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(api.callsTo("POST", /auth\/cancel$/).map((c) => c.body)).toEqual([{ flowId: flow.flowId, onlyIfWaiting: true }]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("never exposes a different window's verification as a local sign-in action", async () => {
    const { api, pane, user, flow, update, open } = await openFlow({ switchAccount: true });
    await selectMethod(user, "API key");
    const before = api.callsTo("POST", /auth\/cancel$/).length;
    expect(before).toBe(1);
    update({ ...flow, flowId: "other", phase: "verifying", ownedByOtherClient: true });
    await refreshRemote();
    expect(within(pane).getByText("Sign-in is open in another window")).toBeVisible();
    expect(within(pane).queryByRole("button", { name: /Cancel|Save|Open|Copy/ })).toBeNull();
    await user.click(within(pane).getByRole("button", { name: "Back" }));
    expect(api.callsTo("POST", /auth\/cancel$/)).toHaveLength(before);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("keeps explicit cancellation available during verification", async () => {
    const { api, pane, poll, flow, user } = await openFlow();
    await poll({ ...flow, phase: "verifying" });
    await user.click(within(pane).getByRole("button", { name: "Cancel" }));
    expect(api.callsTo("POST", /auth\/cancel$/).map((call) => call.body)).toEqual([{ flowId: flow.flowId }]);
  });

  it("leaves verification running when switching computers", async () => {
    const { api, pane, poll, flow, user } = await openFlow();
    await poll({ ...flow, phase: "verifying" });
    expect(within(pane).getByRole("button", { name: "Cancel" })).toBeEnabled();
    await user.click(within(pane).getByRole("button", { name: "Back" }));
    await user.click(screen.getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: "Mac" }));
    expect(pane).not.toBeInTheDocument();
    expect(api.callsTo("POST", /auth\/cancel$/)).toHaveLength(0);
  });

  it("closes an idle sign-in sheet on a fresh external login without an auth flow", async () => {
    const { api, user, pane } = await openFlow();
    await user.click(within(pane).getByRole("button", { name: "Cancel" }));
    await within(pane).findByRole("button", { name: "Open sign-in page" });
    const mixed = makeMixedProviders();
    api.providersStatus = () => ({
      status: 200,
      body: { ...mixed, providers: [{ ...mixed.providers[2]!, availability: "available", accountSummary: "ready@example.test" }] },
    });
    await refreshRemote();
    expect(remoteAccount()).toBe("ready@example.test");
    expect(pane).not.toBeInTheDocument();
    expect(api.callsTo("POST", /auth\/cancel$/)).toHaveLength(1);
  });

  it("keeps polling when cleanup loses the race to verification and the flow returns to waiting", async () => {
    const { api, user, pane, poll, flow, vendor } = await openFlow();
    const mixed = makeMixedProviders();
    const ready: ProviderStatusItem = { ...mixed.providers[2]!, availability: "available", accountSummary: "ready@example.test" };
    api.providerAuthCancel = () => ({ status: 200, body: { ...ready, authFlow: { ...flow, phase: "verifying" } } });
    await poll(flow);
    expect(pane).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: vendorLabel(vendor) }));
    await switchProviderAccount(user);
    expect(await screen.findByText("Verifying…")).toBeVisible();
    api.providersStatus = () => ({ status: 200, body: { ...mixed, providers: [{ ...ready, authFlow: flow }] } });
    await act(() => vi.advanceTimersByTimeAsync(PROVIDER_ACTIVE_POLL_MS + 50));
    expect(await screen.findByPlaceholderText("Code or redirect URL")).toBeVisible();
  });

  it("closes without cancelling another client", async () => {
    const { api, pane, poll, flow } = await openFlow();
    await poll({ ...flow, flowId: "other", ownedByOtherClient: true, authorizeUrl: null });
    expect(pane).not.toBeInTheDocument();
    expect(api.callsTo("POST", /auth\/cancel$/)).toHaveLength(0);
  });

  it("keeps Switch account open through manual verification and allows retry after failure", async () => {
    const { user, pane, poll, flow } = await openFlow({ switchAccount: true });
    await user.type(within(pane).getByRole("textbox"), "callback");
    await user.click(within(pane).getByRole("button", { name: "Submit" }));
    expect(await within(pane).findByText("Verifying…")).toBeVisible();
    await poll({ ...flow, phase: "failed", error: "Login failed" });
    expect(within(pane).getByText("Login failed")).toBeVisible();
    await user.click(within(pane).getByRole("button", { name: "Open sign-in page" }));
    expect(await within(pane).findByText("Waiting for your browser")).toBeVisible();
  });
});

describe("Desktop Providers settings", () => {
  it("distinguishes installed, signed-out and missing providers", async () => {
    const api = new FakeApi(makeSnapshot({}));
    const mixed = makeMixedProviders();
    api.providersStatus = () => ({ status: 200, body: mixed });
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    await providerButton(AGENT_VENDORS[0]);

    expect(screen.getByRole("region", { name: "Providers" }).textContent).not.toContain("·");
    expect(screen.queryByRole("region", { name: "Capabilities" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Scan…" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Environment" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Computer" })).toBeNull();

    for (const item of mixed.providers) expect(screen.getByRole("group", { name: item.label })).toBeVisible();
    expect(await providerButton(AGENT_VENDORS[0])).not.toHaveTextContent("Signed out");
    expect(await providerButton(AGENT_VENDORS[1])).toHaveTextContent("Signed out");
    expect(await providerButton(AGENT_VENDORS[4])).toHaveAccessibleName("Install " + vendorLabel(AGENT_VENDORS[4]));
    await userEvent.click(await providerButton(AGENT_VENDORS[0]));
    expect(screen.getByText("alice@example.com")).toBeVisible();
  });

  it("polls installation, reveals failure logs on demand, retries and refreshes models on completion", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api = new FakeApi(makeSnapshot({}));
    let currentStatus = makeMixedProviders();
    const targetVendor = AGENT_VENDORS[4]!;
    api.providersStatus = () => ({ status: 200, body: currentStatus });
    api.models = () => ({ status: 200, body: { catalogs: AGENT_VENDORS.map((v) => bundledModelCatalog(v)) } });

    api.providerInstall = (vendor) => {
      const runningItem: ProviderStatusItem = {
        ...currentStatus.providers.find((p) => p.vendor === vendor)!,
        canInstall: false,
        job: {
          jobId: "job-101",
          kind: "install",
          phase: "running",
          progressLine: "Downloading archive…",
          error: null,
          logTail: "",
          startedAt: 1_000,
          finishedAt: null,
        },
      };
      currentStatus = {
        ...currentStatus,
        providers: currentStatus.providers.map((p) => (p.vendor === vendor ? runningItem : p)),
      };
      return { status: 200, body: runningItem };
    };
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    await providerButton(targetVendor);
    const row = screen.getByRole("group", { name: vendorLabel(targetVendor) });

    await act(() => vi.advanceTimersByTimeAsync(PROVIDER_ACTIVE_POLL_MS * 3));
    expect(api.callsTo("GET", /^\/api\/providers$/)).toHaveLength(1);

    fireEvent.click(within(row).getByRole("button", { name: /Install/ }));
    expect(await within(row).findByText("Downloading archive…")).toBeVisible();
    expect(within(row).queryByRole("button", { name: "Installing…" })).toBeNull();
    expect(within(row).getByRole("button", { name: new RegExp(`Cancel ${vendorLabel(targetVendor)}`) })).toBeVisible();

    currentStatus = {
      ...currentStatus,
      providers: currentStatus.providers.map((p) =>
        p.vendor === targetVendor
          ? {
              ...p,
              canInstall: true,
              job: {
                jobId: "job-101",
                kind: "install",
                phase: "failed",
                progressLine: null,
                error: "Download failed: network timeout",
                logTail: "curl: (28) Connection timed out\nexit code 28",
                startedAt: 1_000,
                finishedAt: 2_000,
              },
            }
          : p,
      ),
    };
    await act(() => vi.advanceTimersByTimeAsync(PROVIDER_ACTIVE_POLL_MS + 50));
    const failure = await screen.findByRole("alert");
    expect(failure).toHaveTextContent("Couldn’t install " + vendorLabel(targetVendor));
    const log = /curl: \(28\) Connection timed out/;
    expect(screen.queryByText(log)).toBeNull();
    const toggle = screen.getByRole("button", { name: "Install log" });
    fireEvent.click(toggle);
    expect(screen.getByText(log)).toBeVisible();
    fireEvent.click(toggle);
    expect(screen.queryByText(log)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(SETTLE_MS));
    await pointerClick(within(failure).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(within(row).getByRole("button", { name: new RegExp(`Cancel ${vendorLabel(targetVendor)}`) })).toBeVisible());
    currentStatus = {
      ...currentStatus,
      providers: currentStatus.providers.map((p) =>
        p.vendor === targetVendor
          ? {
              ...p,
              installed: true,
              version: "0.2.2-rc.1",
              availability: "signed_out",
              canInstall: false,
              canUpdate: true,
              job: {
                jobId: "job-101",
                kind: "install",
                phase: "succeeded",
                progressLine: null,
                error: null,
                logTail: "",
                startedAt: 2_500,
                finishedAt: 3_500,
              },
            }
          : p,
      ),
    };
    await act(() => vi.advanceTimersByTimeAsync(PROVIDER_ACTIVE_POLL_MS + 50));
    expect(await providerButton(targetVendor)).toHaveTextContent("Signed out");
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/models$/)).toHaveLength(1));

    const providerGetCountAfterDone = api.callsTo("GET", /^\/api\/providers$/).length;
    await act(() => vi.advanceTimersByTimeAsync(PROVIDER_ACTIVE_POLL_MS * 3));
    expect(api.callsTo("GET", /^\/api\/providers$/)).toHaveLength(providerGetCountAfterDone);
  });

  it("routes remote sign-in, browser callbacks and model provider keys to Tokyo", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    let mixed = makeMixedProviders();
    const recordProvider = (item: ProviderStatusItem) => {
      mixed = { ...mixed, providers: mixed.providers.map((p) => p.vendor === item.vendor ? { ...p, authFlow: item.authFlow } : p) };
    };
    const start = api.providerAuthStart;
    const cancel = api.providerAuthCancel;
    api.providerAuthStart = async (...args) => {
      const reply = await start(...args);
      recordProvider(reply.body as ProviderStatusItem);
      return reply;
    };
    api.providerAuthCancel = async (...args) => {
      const reply = await cancel(...args);
      recordProvider(reply.body as ProviderStatusItem);
      return reply;
    };
    api.providersStatus = () => ({ status: 200, body: mixed });
    api.install();
    vi.spyOn(window, "open").mockImplementation(() => null);

    const devices: DeviceSettings = {
      devices: [makeDeviceView(macInfo), makeDeviceView(tokyoInfo)],
      onChanged: vi.fn(),
    };

    render(
      <SettingsDialogFixture
        open
        section="providers"
        device={TOKYO_ID}
        onOpenChange={() => {}}
        notify={notify}
        devices={devices}
      />,
    );
    await waitFor(() =>
      expect(api.callsTo("GET", new RegExp(`^/d/${TOKYO_ID}/api/providers$`))).toHaveLength(1),
    );
    const computerSelect = screen.getByRole("combobox", { name: "Computer" });
    expect(computerSelect).toHaveTextContent("Tokyo");

    const v2 = AGENT_VENDORS[2]!;
    await openProvider(user, v2);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    let detail = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v2)}` });
    expect(within(detail).getByRole("combobox", { name: "Sign in with" })).toHaveTextContent("Device code");

    await user.click(within(detail).getByRole("button", { name: "Get device code" }));
    expect(await within(detail).findByText("WXYZ-5678")).toBeVisible();
    expect(within(detail).getByRole("button", { name: "Open verification page" })).toBeVisible();
    expect(api.callsTo("POST", new RegExp(`^/d/${TOKYO_ID}/api/providers/${v2}/auth/start$`))[0]!.body).toEqual({
      methodId: "device_code",
      remoteHint: true,
    });

    await selectMethod(user, "Browser");
    await user.click(within(detail).getByRole("button", { name: "Open sign-in page" }));
    const pasteInput = await within(detail).findByPlaceholderText("Code or redirect URL");
    await user.type(pasteInput, "http://127.0.0.1:54321/auth/callback?code=ok_code&state=st1");
    expect(within(detail).getByRole("button", { name: "Back" })).toBeVisible();
    await user.click(within(detail).getByRole("button", { name: "Submit" }));
    await waitFor(() =>
      expect(api.callsTo("POST", new RegExp(`^/d/${TOKYO_ID}/api/providers/${v2}/auth/submit$`))).toHaveLength(1),
    );
    await waitFor(() => expect(screen.queryByRole("region", { name: `Sign in to ${vendorLabel(v2)}` })).toBeNull());

    const v3 = AGENT_VENDORS[3]!;
    await openProvider(user, v3);
    detail = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v3)}` });
    const subSelect = within(detail).getByRole("combobox", { name: "Model provider" });
    await user.click(subSelect);
    const subListbox = await screen.findByRole("listbox");
    expect(within(subListbox).getAllByRole("option").map((o) => o.textContent)).toEqual([
      "DeepSeek",
      "OpenAI Codex (Configured)",
    ]);
    await user.keyboard("{Escape}");
    await user.type(within(detail).getByPlaceholderText("sk-..."), "sk-live-secret-key");
    await user.click(within(detail).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.callsTo("POST", new RegExp(`^/d/${TOKYO_ID}/api/providers/${v3}/auth/api-key$`))[0]!.body).toEqual({
        targetId: "deepseek",
        apiKey: "sk-live-secret-key",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("region", { name: `Sign in to ${vendorLabel(v3)}` })).toBeNull());
  });

  it("offers Git installation on Windows, account updates and confirmed sign-out", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const winMissingGit: ProvidersStatusResponse = {
      ...makeMixedProviders(),
      platform: "win32",
      gitInstalled: false,
      canInstallGit: true,
    };
    api.providersStatus = () => ({ status: 200, body: winMissingGit });
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    const envRegion = await screen.findByRole("group", { name: "Git" });
    expect(within(envRegion).getByText("Git")).toBeVisible();
    await user.click(within(envRegion).getByRole("button", { name: "Install" }));
    expect(api.callsTo("POST", /^\/api\/providers\/environment\/git\/install$/)).toHaveLength(1);

    api.providersStatus = () => ({ status: 200, body: makeMixedProviders() });
    resetQueryClient();
    const { unmount } = render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    unmount();
    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);

    const v0 = AGENT_VENDORS[0]!;
    await openProvider(user, v0);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    const accountPane = await screen.findByRole("region", { name: vendorLabel(v0) });
    expect(within(accountPane).getByText("Account")).toBeVisible();
    expect(within(accountPane).getByText("alice@example.com")).toBeVisible();
    expect(within(accountPane).getByText("Version")).toBeVisible();
    expect(within(accountPane).getByRole("button", { name: "Update" })).toBeVisible();
    expect(within(accountPane).getByRole("button", { name: "Switch account" })).toBeVisible();
    expect(within(accountPane).getByRole("button", { name: "Back" })).toBeVisible();
    const signOutTrigger = within(accountPane).getByRole("button", { name: "Sign out" });
    expect(signOutTrigger).toHaveClass("t-set-main");
    await user.click(signOutTrigger);
    expect(within(accountPane).getByText(`Sign out of ${vendorLabel(v0)}?`)).toBeVisible();
    await answer("Cancel");
    expect(within(accountPane).queryByText(`Sign out of ${vendorLabel(v0)}?`)).toBeNull();
    expect(api.callsTo("POST", new RegExp(`^/api/providers/${v0}/auth/logout$`))).toHaveLength(0);
    await user.click(within(accountPane).getByRole("button", { name: "Sign out" }));
    await answer("Sign out");
    await waitFor(() => expect(api.callsTo("POST", new RegExp(`^/api/providers/${v0}/auth/logout$`))).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("region", { name: vendorLabel(v0) })).toBeNull());
  });

  it("guides a fresh desktop with no providers and reopens Providers from new project setup", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot());
    api.models = () => ({
      status: 200,
      body: {
        catalogs: AGENT_VENDORS.map((v) => ({
          ...bundledModelCatalog(v),
          availability: "not_installed",
        })),
      },
    });
    api.providersStatus = () => ({ status: 200, body: makeMixedProviders() });
    api.install();
    installFakeWebSocket();

    await import("../next/index.tsx");
    await act(async () => { render(<App />); });
    const navigation = await screen.findByRole("navigation", { name: "Settings sections" });
    expect(within(navigation).getByRole("button", { name: "Providers" })).toHaveAttribute("aria-current", "true");
    expect(localStorage.getItem(PROVIDERS_GUIDED_KEY)).toBe("1");

    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull());

    await act(async () => { FakeWebSocket.last.open(); });
    await user.click(await screen.findByRole("button", { name: /^New project manager on / }));
    const newPmDialog = await screen.findByRole("dialog", { name: "New project manager" });
    const settings = await within(newPmDialog).findByRole("button", { name: "Settings" });
    await act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));
    await pointerClick(settings);

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New project manager" })).toBeNull());
    const reopenedNavigation = await screen.findByRole("navigation", { name: "Settings sections" });
    expect(within(reopenedNavigation).getByRole("button", { name: "Providers" })).toHaveAttribute("aria-current", "true");
  });

  it("offers sign-in for unknown availability without a local account", async () => {
    const coldUnknown = makeMixedProviders();
    const [v0] = AGENT_VENDORS;
    const body: ProvidersStatusResponse = {
      ...coldUnknown,
      providers: coldUnknown.providers.map((item) =>
        item.vendor === v0
          ? {
              ...item,
              installed: true,
              availability: "unknown",
              accountSummary: null,
              canSignOut: false,
            }
          : item,
      ),
    };
    const api = new FakeApi(makeSnapshot({}));
    api.providersStatus = () => ({ status: 200, body });
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    const button = await providerButton(v0!);
    expect(button).toHaveTextContent("Signed out");
    await userEvent.click(button);
    expect(screen.getByRole("region", { name: "Sign in to " + vendorLabel(v0!) })).toBeVisible();
    expect(screen.queryByText("Account")).toBeNull();
  });

  it("keeps the install log when an install fails after the executable is already in place", async () => {
    const mixed = makeMixedProviders();
    const v1 = AGENT_VENDORS[1]!;
    const body: ProvidersStatusResponse = {
      ...mixed,
      providers: mixed.providers.map((item) =>
        item.vendor === v1
          ? {
              ...item,
              job: {
                jobId: "job-partial",
                kind: "install",
                phase: "failed",
                progressLine: null,
                error: "Installer exited 1 after placing the executable",
                logTail: "Finalizing installation\nError during cleanup",
                startedAt: 1_000,
                finishedAt: 2_000,
              },
            }
          : item,
      ),
    };
    const api = new FakeApi(makeSnapshot({}));
    api.providersStatus = () => ({ status: 200, body });
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    const button = await providerButton(v1);
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t install " + vendorLabel(v1));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await userEvent.click(button);
    expect(screen.getByRole("region", { name: "Sign in to " + vendorLabel(v1) })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Install log" }));
    expect(screen.getByText(/Error during cleanup/)).toBeVisible();
  });

  it("changes the sign-in form and account type with the selectors", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    api.providersStatus = () => ({ status: 200, body: makeMixedProviders() });
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    const v1 = AGENT_VENDORS[1]!;
    await openProvider(user, v1);
    const detail = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    const accountType = within(detail).getByRole("combobox", { name: "Account type" });
    expect(accountType).toHaveTextContent("Personal Google");
    await user.click(accountType);
    await user.click(await screen.findByRole("option", { name: "Gemini Enterprise" }));
    expect(accountType).toHaveTextContent("Gemini Enterprise");
    await selectMethod(user, "API key");
    expect(within(detail).getByPlaceholderText("AIza...")).toBeVisible();
    expect(accountType).not.toBeInTheDocument();
  });

  it("shows a signed-out provider as signed out when it has a saved key", async () => {
    const status = makeMixedProviders();
    const [vendor] = AGENT_VENDORS;
    const body: ProvidersStatusResponse = {
      ...status,
      providers: status.providers.map((item) => item.vendor === vendor
        ? { ...item, installed: true, availability: "signed_out", accountSummary: "API key configured", canSignOut: true }
        : item),
    };
    const api = new FakeApi(makeSnapshot({}));
    api.providersStatus = () => ({ status: 200, body });
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    const button = await providerButton(vendor);
    expect(button).toHaveTextContent("Signed out");
    await userEvent.click(button);
    expect(screen.getByText("Account")).toBeVisible();
  });

  it("keeps the account pane open and displays the readable error when sign-out fails", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    api.providersStatus = () => ({ status: 200, body: makeMixedProviders() });
    api.providerAuthLogout = () => ({
      status: 500,
      body: { code: "internal", error: "Antigravity sign-out failed: Method not found" },
    });
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    const v0 = AGENT_VENDORS[0]!;
    await openProvider(user, v0);
    const accountPane = await screen.findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(accountPane).getByRole("button", { name: "Sign out" }));
    await answer("Sign out");

    const alert = await within(accountPane).findByRole("alert");
    expect(alert).toHaveTextContent("Antigravity sign-out failed: Method not found");
    expect(screen.getByRole("region", { name: vendorLabel(v0) })).toBeVisible();
  });

  it("keeps the account pane open with an error if sign-out returns a provider that is still signed in", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const mixed = makeMixedProviders();
    const v0 = AGENT_VENDORS[0]!;
    api.providersStatus = () => ({ status: 200, body: mixed });
    api.providerAuthLogout = () => ({ status: 200, body: mixed.providers[0]! });
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    await openProvider(user, v0);
    const accountPane = await screen.findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(accountPane).getByRole("button", { name: "Sign out" }));
    await answer("Sign out");

    const alert = await within(accountPane).findByRole("alert");
    expect(alert).toHaveTextContent(/still signed in/i);
    expect(screen.getByRole("region", { name: vendorLabel(v0) })).toBeVisible();
  });

  it("auto-opens the authorize page once in remote mode when clicking Open sign-in page, including when the URL arrives via poll", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const api = new FakeApi(makeSnapshot({}));
    let mixed = makeMixedProviders();
    const v1 = AGENT_VENDORS[1]!;
    api.providersStatus = () => ({ status: 200, body: mixed });
    api.providerAuthStart = (vendor, body) => {
      const updated: ProviderStatusItem = {
        ...mixed.providers.find((p) => p.vendor === vendor)!,
        authFlow: {
          flowId: "flow-remote-1",
          methodId: body.methodId,
          phase: "waiting_browser",
          authorizeUrl: "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback",
          verificationUrl: null,
          userCode: null,
          manualInput: "code_or_callback",
          ownedByOtherClient: false,
          error: null,
          expiresAt: Date.now() + 300_000,
        },
      };
      mixed = { ...mixed, providers: mixed.providers.map((p) => (p.vendor === vendor ? updated : p)) };
      return { status: 200, body: updated };
    };
    api.install();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    const devices: DeviceSettings = {
      devices: [makeDeviceView(macInfo), makeDeviceView(tokyoInfo)],
      onChanged: vi.fn(),
    };
    render(
      <SettingsDialogFixture
        open
        section="providers"
        device={TOKYO_ID}
        onOpenChange={() => {}}
        notify={notify}
        devices={devices}
      />,
    );
    await waitFor(() => expect(api.callsTo("GET", new RegExp(`^/d/${TOKYO_ID}/api/providers$`))).toHaveLength(1));

    await openProvider(user, v1);
    const detail = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(detail).getByRole("button", { name: "Open sign-in page" }));
    expect(openSpy).toHaveBeenCalledExactlyOnceWith(
      "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback",
      "_blank",
      "noopener,noreferrer",
    );

    openSpy.mockClear();
    await user.click(within(detail).getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull());

    mixed = makeMixedProviders();
    api.providerAuthStart = (vendor, body) => {
      const starting: ProviderStatusItem = {
        ...mixed.providers.find((p) => p.vendor === vendor)!,
        authFlow: {
          flowId: "flow-remote-2",
          methodId: body.methodId,
          phase: "starting",
          authorizeUrl: null,
          verificationUrl: null,
          userCode: null,
          manualInput: "code_or_callback",
          ownedByOtherClient: false,
          error: null,
          expiresAt: Date.now() + 300_000,
        },
      };
      mixed = { ...mixed, providers: mixed.providers.map((p) => (p.vendor === vendor ? starting : p)) };
      return { status: 200, body: starting };
    };

    await openProvider(user, v1);
    const detail2 = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(detail2).getByRole("button", { name: "Open sign-in page" }));
    expect(openSpy).not.toHaveBeenCalled();

    mixed = {
      ...mixed,
      providers: mixed.providers.map((p) =>
        p.vendor === v1
          ? {
              ...p,
              authFlow: {
                ...p.authFlow!,
                phase: "waiting_browser",
                authorizeUrl: "https://claude.ai/oauth/authorize?z-polled",
              },
            }
          : p,
      ),
    };
    await act(() => vi.advanceTimersByTimeAsync(PROVIDER_ACTIVE_POLL_MS + 50));
    await waitFor(() =>
      expect(openSpy).toHaveBeenCalledExactlyOnceWith(
        "https://claude.ai/oauth/authorize?z-polled",
        "_blank",
        "noopener,noreferrer",
      ),
    );
  });

  it("shows a device code when a browser_oauth flow transitions to waiting_device_code", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    let mixed = makeMixedProviders();
    const v3 = AGENT_VENDORS[3]!;
    api.providersStatus = () => ({ status: 200, body: mixed });
    api.providerAuthStart = (vendor, body) => {
      const updated: ProviderStatusItem = {
        ...mixed.providers.find((p) => p.vendor === vendor)!,
        authFlow: {
          flowId: "flow-pi-device",
          methodId: body.methodId,
          phase: "waiting_device_code",
          authorizeUrl: null,
          verificationUrl: "https://auth.openai.com/codex/device",
          userCode: "EXI1-C76YA",
          manualInput: "code_or_callback",
          ownedByOtherClient: false,
          error: null,
          expiresAt: Date.now() + 300_000,
        },
      };
      mixed = { ...mixed, providers: mixed.providers.map((p) => (p.vendor === vendor ? updated : p)) };
      return { status: 200, body: updated };
    };
    api.install();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    const devices: DeviceSettings = {
      devices: [makeDeviceView(macInfo), makeDeviceView(tokyoInfo)],
      onChanged: vi.fn(),
    };
    render(
      <SettingsDialogFixture
        open
        section="providers"
        device={TOKYO_ID}
        onOpenChange={() => {}}
        notify={notify}
        devices={devices}
      />,
    );
    await waitFor(() => expect(api.callsTo("GET", new RegExp(`^/d/${TOKYO_ID}/api/providers$`))).toHaveLength(1));

    await openProvider(user, v3);
    const detail = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v3)}` });

    await user.click(within(detail).getByRole("combobox", { name: "Model provider" }));
    await user.click(await screen.findByRole("option", { name: "OpenAI Codex (Configured)" }));

    await selectMethod(user, "Browser");
    await user.click(within(detail).getByRole("button", { name: "Open sign-in page" }));

    expect(await within(detail).findByText("EXI1-C76YA")).toBeVisible();
    expect(within(detail).getByRole("button", { name: "Copy code" })).toBeVisible();
    expect(within(detail).getByRole("button", { name: "Open verification page" })).toBeVisible();
    expect(within(detail).queryByPlaceholderText("Code or redirect URL")).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("supports multi-target Add in the header, inline Remove confirmation, Switch account back navigation, and layered Escape", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    const api = new FakeApi(makeSnapshot({}));
    const v0 = AGENT_VENDORS[0]!;
    const v3 = AGENT_VENDORS[3]!;
    let status = makeMixedProviders();
    status = {
      ...status,
      providers: status.providers.map((item) =>
        item.vendor === v3
          ? {
              ...item,
              availability: "available",
              accountSummary: "2 model providers",
              canSignOut: true,
              authMethods: [
                {
                  id: "api_key",
                  kind: "api_key",
                  label: "API key",
                  placeholder: "sk-...",
                  targets: [
                    { id: "deepseek", label: "DeepSeek", configured: true },
                    { id: "openai-codex", label: "OpenAI Codex", configured: true, supportsOauth: true },
                  ],
                },
                { id: "browser", kind: "browser_oauth", label: "Browser", manualInput: "code_or_callback", targetIds: ["openai-codex"] },
              ],
            }
          : item,
      ),
    };
    api.providersStatus = () => ({ status: 200, body: status });
    api.providerAuthLogout = (vendor, body) => {
      const targetId = body.targetId;
      const updated = status.providers.find((p) => p.vendor === vendor)!;
      const next: ProviderStatusItem = targetId
        ? {
            ...updated,
            accountSummary: "1 model provider",
            authMethods: updated.authMethods.map((m) =>
              m.kind === "api_key" && m.targets
                ? { ...m, targets: m.targets.map((t) => (t.id === targetId ? { ...t, configured: false } : t)) }
                : m,
            ),
          }
        : { ...updated, availability: "signed_out", accountSummary: null, canSignOut: false };
      status = { ...status, providers: status.providers.map((p) => (p.vendor === vendor ? next : p)) };
      return { status: 200, body: next };
    };
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={onOpenChange} notify={notify} />);

    await openProvider(user, v3);
    const multiPane = await screen.findByRole("region", { name: vendorLabel(v3) });
    expect(within(multiPane).getByText("Model providers")).toBeVisible();
    expect(within(multiPane).getAllByRole("button", { name: /^Remove / })).toHaveLength(2);
    expect(within(multiPane).getByRole("button", { name: "Add" })).toBeVisible();
    expect(within(multiPane).queryByRole("button", { name: "Switch account" })).toBeNull();

    await user.click(within(multiPane).getByRole("button", { name: "Remove DeepSeek" }));
    expect(within(multiPane).getByRole("button", { name: "Cancel" })).toBeVisible();
    await answer("Remove");
    await waitFor(() =>
      expect(api.callsTo("POST", new RegExp(`^/api/providers/${v3}/auth/logout$`))[0]!.body).toEqual({ targetId: "deepseek" }),
    );
    expect(within(multiPane).getAllByRole("button", { name: /^Remove / })).toHaveLength(1);

    await user.click(within(multiPane).getByRole("button", { name: "Add" }));
    const addPane = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v3)}` });
    await user.click(within(addPane).getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("region", { name: vendorLabel(v3) })).toBeVisible();

    await openProvider(user, v0);
    const singlePane = await screen.findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(singlePane).getByRole("button", { name: "Sign out" }));
    expect(within(singlePane).getByText(`Sign out of ${vendorLabel(v0)}?`)).toBeVisible();

    await user.keyboard("{Escape}");
    expect(within(singlePane).queryByText(`Sign out of ${vendorLabel(v0)}?`)).toBeNull();
    expect(screen.getByRole("region", { name: vendorLabel(v0) })).toBeVisible();
    expect(onOpenChange).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("region", { name: vendorLabel(v0) })).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("cancels an active owned sign-in flow when returning to the account or switching computers", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const v0 = AGENT_VENDORS[0]!;
    let status = makeMixedProviders();
    let seq = 0;
    api.providersStatus = () => ({ status: 200, body: status });
    api.providerAuthStart = (vendor, body) => {
      seq += 1;
      const updated: ProviderStatusItem = {
        ...status.providers.find((p) => p.vendor === vendor)!,
        authFlow: {
          flowId: `flow-cancel-${seq}`,
          methodId: body.methodId,
          phase: "waiting_browser",
          authorizeUrl: "https://accounts.example.com/oauth",
          verificationUrl: null,
          userCode: null,
          manualInput: "code_or_callback",
          ownedByOtherClient: false,
          error: null,
          expiresAt: Date.now() + 300_000,
        },
      };
      status = { ...status, providers: status.providers.map((p) => (p.vendor === vendor ? updated : p)) };
      return { status: 200, body: updated };
    };
    api.providerAuthCancel = (vendor) => {
      const updated: ProviderStatusItem = { ...status.providers.find((p) => p.vendor === vendor)!, authFlow: null };
      status = { ...status, providers: status.providers.map((p) => (p.vendor === vendor ? updated : p)) };
      return { status: 200, body: updated };
    };
    api.install();
    vi.spyOn(window, "open").mockImplementation(() => null);

    const devices: DeviceSettings = {
      devices: [makeDeviceView(macInfo), makeDeviceView(tokyoInfo)],
      onChanged: vi.fn(),
    };
    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} devices={devices} />);
    await openProvider(user, v0);
    await user.click(within(await screen.findByRole("region", { name: vendorLabel(v0) })).getByRole("button", { name: "Switch account" }));
    const signIn = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    await user.click(within(signIn).getByRole("button", { name: "Continue in browser" }));
    await within(signIn).findByPlaceholderText("Code or redirect URL");

    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("region", { name: vendorLabel(v0) })).toBeVisible();
    await waitFor(() => expect(api.callsTo("POST", new RegExp(`^/api/providers/${v0}/auth/cancel$`))).toHaveLength(1));

    await user.click(within(screen.getByRole("region", { name: vendorLabel(v0) })).getByRole("button", { name: "Switch account" }));
    const signIn2 = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    await user.click(within(signIn2).getByRole("button", { name: "Continue in browser" }));
    await within(signIn2).findByPlaceholderText("Code or redirect URL");

    await backToProviders(user);
    await user.click(screen.getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: "Tokyo" }));
    expect(api.callsTo("POST", new RegExp(`^/api/providers/${v0}/auth/cancel$`)).map((c) => c.body)).toEqual([
      { flowId: "flow-cancel-1", onlyIfWaiting: true },
      { flowId: "flow-cancel-2", onlyIfWaiting: true },
    ]);
  });

  it("keeps update progress inline and restores focus after Escape", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const v0 = AGENT_VENDORS[0]!;
    let status = makeMixedProviders();
    api.providersStatus = () => ({ status: 200, body: status });
    api.providerUpdate = (vendor) => {
      const updated: ProviderStatusItem = {
        ...status.providers.find((p) => p.vendor === vendor)!,
        job: {
          jobId: "upd-1",
          kind: "update",
          phase: "running",
          progressLine: "Updating CLI…",
          error: null,
          logTail: "Fetching release tarball",
          startedAt: 1_000,
          finishedAt: null,
        },
      };
      status = { ...status, providers: status.providers.map((p) => (p.vendor === vendor ? updated : p)) };
      return { status: 200, body: updated };
    };
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    await openProvider(user, v0);

    expect(screen.getByRole("button", { name: "Back" })).toBeVisible();
    const accountPane = screen.getByRole("region", { name: vendorLabel(v0) });
    await user.click(within(accountPane).getByRole("button", { name: "Update" }));
    expect(await within(accountPane).findByText("Updating CLI…")).toBeVisible();
    expect(within(accountPane).getByRole("button", { name: "Cancel " + vendorLabel(v0) })).toBeVisible();
    await backToProviders(user);
    expect(screen.queryByRole("region", { name: vendorLabel(v0) })).toBeNull();

    const v1 = AGENT_VENDORS[1]!;
    const v1Btn = await providerButton(v1);
    await user.click(v1Btn);
    expect(screen.getByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull());
    expect(await providerButton(v1)).toHaveFocus();
  });

  it("preserves update and cancellation beside long labels", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const v0 = AGENT_VENDORS[0]!;
    const base = makeMixedProviders();
    const longVersion = "2026.11.10-731fb78";
    let status: ProvidersStatusResponse = {
      ...base,
      providers: base.providers.map((item) => (item.vendor === v0 ? { ...item, version: longVersion } : item)),
    };
    api.providersStatus = () => ({ status: 200, body: status });
    api.providerUpdate = (vendor) => {
      const updated: ProviderStatusItem = {
        ...status.providers.find((p) => p.vendor === vendor)!,
        job: {
          jobId: "upd-wrap-1",
          kind: "update",
          phase: "running",
          progressLine: "Downloading release archive…",
          error: null,
          logTail: "Fetching archive",
          startedAt: 1_000,
          finishedAt: null,
        },
      };
      status = { ...status, providers: status.providers.map((p) => (p.vendor === vendor ? updated : p)) };
      return { status: 200, body: updated };
    };
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    await openProvider(user, v0);
    const accountPane = await screen.findByRole("region", { name: vendorLabel(v0) });

    const versionEl = within(accountPane).getByText(longVersion);
    expect(versionEl).toHaveClass("t-set-value");
    const updateBtn = within(accountPane).getByRole("button", { name: "Update" });
    expect(updateBtn).toBeVisible();

    await user.click(updateBtn);
    const progressEl = await within(accountPane).findByText("Downloading release archive…");
    const runningRow = screen.getByRole("group", { name: "Version" });
    expect(runningRow).toContainElement(progressEl);
    expect(within(runningRow).getByRole("button", { name: "Cancel " + vendorLabel(v0) })).toBeVisible();
    expect(within(accountPane).getByRole("button", { name: "Switch account" })).toHaveAttribute("aria-disabled", "true");
  });

  it("ignores stale async sign-out, target-remove, API key, OAuth submit, and OAuth start completions after switching providers or computers", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const v0 = AGENT_VENDORS[0]!;
    const v1 = AGENT_VENDORS[1]!;
    const v2 = AGENT_VENDORS[2]!;
    const v3 = AGENT_VENDORS[3]!;

    const makeStatus = (): ProvidersStatusResponse => {
      const base = makeMixedProviders();
      return {
        ...base,
        providers: base.providers.map((item) => {
          if (item.vendor === v2) {
            return { ...item, availability: "available", accountSummary: "bob@example.com", canSignOut: true };
          }
          if (item.vendor === v3) {
            return {
              ...item,
              availability: "available",
              accountSummary: "1 model provider",
              canSignOut: true,
              authMethods: [
                {
                  id: "api_key",
                  kind: "api_key",
                  label: "API key",
                  placeholder: "sk-...",
                  targets: [{ id: "deepseek", label: "DeepSeek", configured: true }],
                },
              ],
            };
          }
          return item;
        }),
      };
    };

    const statusByDevice: Record<string, ProvidersStatusResponse> = {
      "": makeStatus(),
      [TOKYO_ID]: makeStatus(),
    };
    api.providersStatus = (opts) => ({ status: 200, body: statusByDevice[opts?.device ?? ""]! });

    const logoutGate1 = deferred<{ status: number; body: ProviderStatusItem }>();
    const removeTargetGate = deferred<{ status: number; body: ProviderStatusItem }>();
    const apiKeyGate = deferred<{ status: number; body: ProviderStatusItem }>();
    const switchApiKeyGate = deferred<{ status: number; body: ProviderStatusItem }>();
    const submitGate = deferred<{ status: number; body: ProviderStatusItem }>();
    const startSuccessGate = deferred<{ status: number; body: ProviderStatusItem }>();
    const startBrowserGate = deferred<{ status: number; body: ProviderStatusItem }>();
    const crossDeviceLogoutGate = deferred<{ status: number; body: ProviderStatusItem }>();

    let logoutCount = 0;
    api.providerAuthLogout = (vendor, body) => {
      if (body.targetId) return removeTargetGate.promise;
      logoutCount += 1;
      if (logoutCount === 1) return logoutGate1.promise;
      return crossDeviceLogoutGate.promise;
    };
    let apiKeyCount = 0;
    api.providerAuthApiKey = () => {
      apiKeyCount += 1;
      return apiKeyCount === 1 ? apiKeyGate.promise : switchApiKeyGate.promise;
    };
    api.providerAuthSubmit = () => submitGate.promise;
    api.providerAuthCancel = (vendor) => {
      const active = statusByDevice[""]!.providers.find((p) => p.vendor === vendor)!;
      return { status: 200, body: { ...active, authFlow: { ...active.authFlow!, phase: "verifying" } } };
    };
    let startCount = 0;
    api.providerAuthStart = (vendor, body) => {
      startCount += 1;
      if (startCount === 1) {
        const active: ProviderStatusItem = {
          ...statusByDevice[""]!.providers.find((p) => p.vendor === vendor)!,
          availability: "signed_out",
          accountSummary: null,
          canSignOut: false,
          authFlow: {
            flowId: "flow-submit-race",
            methodId: body.methodId,
            phase: "waiting_browser",
            authorizeUrl: "https://example.test/oauth",
            verificationUrl: null,
            userCode: null,
            manualInput: "code_or_callback",
            ownedByOtherClient: false,
            error: null,
            expiresAt: Date.now() + 300_000,
          },
        };
        statusByDevice[""] = {
          ...statusByDevice[""]!,
          providers: statusByDevice[""]!.providers.map((p) => (p.vendor === vendor ? active : p)),
        };
        return { status: 200, body: active };
      }
      if (startCount === 2) return startSuccessGate.promise;
      return startBrowserGate.promise;
    };
    api.install();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    const devices: DeviceSettings = {
      devices: [makeDeviceView(macInfo), makeDeviceView(tokyoInfo)],
      onChanged: vi.fn(),
    };
    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} devices={devices} />);

    await openProvider(user, v0);
    let pane = await screen.findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(pane).getByRole("button", { name: "Sign out" }));
    await answer("Sign out");
    await openProvider(user, v2);
    expect(await screen.findByRole("region", { name: vendorLabel(v2) })).toBeVisible();
    await act(async () => {
      logoutGate1.resolve({
        status: 200,
        body: { ...statusByDevice[""]!.providers.find((p) => p.vendor === v0)!, availability: "signed_out", accountSummary: null, canSignOut: false },
      });
      await logoutGate1.promise;
    });
    expect(screen.getByRole("region", { name: vendorLabel(v2) })).toBeVisible();

    await openProvider(user, v3);
    pane = await screen.findByRole("region", { name: vendorLabel(v3) });
    await user.click(within(pane).getByRole("button", { name: "Remove DeepSeek" }));
    await answer("Remove");
    await openProvider(user, v2);
    expect(await screen.findByRole("region", { name: vendorLabel(v2) })).toBeVisible();
    await act(async () => {
      removeTargetGate.resolve({
        status: 200,
        body: { ...statusByDevice[""]!.providers.find((p) => p.vendor === v3)!, availability: "signed_out", accountSummary: null, canSignOut: false },
      });
      await removeTargetGate.promise;
    });
    expect(screen.getByRole("region", { name: vendorLabel(v2) })).toBeVisible();

    await openProvider(user, v1);
    let signInPane = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await selectMethod(user, "API key");
    await user.type(within(signInPane).getByPlaceholderText("AIza..."), "AIza-test");
    await user.click(within(signInPane).getByRole("button", { name: "Save" }));
    await openProvider(user, v2);
    expect(await screen.findByRole("region", { name: vendorLabel(v2) })).toBeVisible();
    await act(async () => {
      apiKeyGate.resolve({
        status: 200,
        body: { ...statusByDevice[""]!.providers.find((p) => p.vendor === v1)!, availability: "available", accountSummary: "API key", canSignOut: true },
      });
      await apiKeyGate.promise;
    });
    expect(screen.getByRole("region", { name: vendorLabel(v2) })).toBeVisible();

    await user.click(within(screen.getByRole("region", { name: vendorLabel(v2) })).getByRole("button", { name: "Switch account" }));
    signInPane = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v2)}` });
    await selectMethod(user, "API key");
    await user.type(within(signInPane).getByPlaceholderText("sk-..."), "sk-switch");
    await user.click(within(signInPane).getByRole("button", { name: "Save" }));
    await openProvider(user, v0);
    expect(await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` })).toBeVisible();
    await act(async () => {
      switchApiKeyGate.resolve({
        status: 200,
        body: { ...statusByDevice[""]!.providers.find((p) => p.vendor === v2)!, availability: "available", accountSummary: "switched", canSignOut: true },
      });
      await switchApiKeyGate.promise;
    });
    expect(screen.getByRole("region", { name: `Sign in to ${vendorLabel(v0)}` })).toBeVisible();

    signInPane = screen.getByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    await user.click(within(signInPane).getByRole("button", { name: "Continue in browser" }));
    const paste = await within(signInPane).findByPlaceholderText("Code or redirect URL");
    await user.type(paste, "auth-code-123");
    await user.click(within(signInPane).getByRole("button", { name: "Submit" }));
    await openProvider(user, v2);
    expect(await screen.findByRole("region", { name: vendorLabel(v2) })).toBeVisible();
    await act(async () => {
      submitGate.resolve({
        status: 200,
        body: {
          ...statusByDevice[""]!.providers.find((p) => p.vendor === v0)!,
          availability: "available",
          accountSummary: "ok@example.com",
          canSignOut: true,
          authFlow: {
            flowId: "flow-submit-race",
            methodId: "browser",
            phase: "succeeded",
            authorizeUrl: null,
            verificationUrl: null,
            userCode: null,
            manualInput: "none",
            ownedByOtherClient: false,
            error: null,
            expiresAt: Date.now() + 300_000,
          },
        },
      });
      await submitGate.promise;
    });
    expect(screen.getByRole("region", { name: vendorLabel(v2) })).toBeVisible();

    await openProvider(user, v0);
    await user.click(within(screen.getByRole("region", { name: vendorLabel(v0) })).getByRole("button", { name: "Switch account" }));
    signInPane = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    await user.click(within(signInPane).getByRole("button", { name: "Continue in browser" }));
    await openProvider(user, v2);
    expect(await screen.findByRole("region", { name: vendorLabel(v2) })).toBeVisible();
    await act(async () => {
      startSuccessGate.resolve({
        status: 200,
        body: {
          ...statusByDevice[""]!.providers.find((p) => p.vendor === v0)!,
          availability: "available",
          accountSummary: "ok@example.com",
          canSignOut: true,
          authFlow: {
            flowId: "flow-instant-ok",
            methodId: "browser",
            phase: "succeeded",
            authorizeUrl: null,
            verificationUrl: null,
            userCode: null,
            manualInput: "none",
            ownedByOtherClient: false,
            error: null,
            expiresAt: Date.now() + 300_000,
          },
        },
      });
      await startSuccessGate.promise;
    });
    expect(screen.getByRole("region", { name: vendorLabel(v2) })).toBeVisible();

    openSpy.mockClear();
    await openProvider(user, v0);
    await user.click(within(screen.getByRole("region", { name: vendorLabel(v0) })).getByRole("button", { name: "Switch account" }));
    signInPane = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    await user.click(within(signInPane).getByRole("button", { name: "Continue in browser" }));
    await openProvider(user, v2);
    await act(async () => {
      startBrowserGate.resolve({
        status: 200,
        body: {
          ...statusByDevice[""]!.providers.find((p) => p.vendor === v0)!,
          authFlow: {
            flowId: "flow-abandoned",
            methodId: "browser",
            phase: "waiting_browser",
            authorizeUrl: "https://example.test/abandoned",
            verificationUrl: null,
            userCode: null,
            manualInput: "none",
            ownedByOtherClient: false,
            error: null,
            expiresAt: Date.now() + 300_000,
          },
        },
      });
      await startBrowserGate.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: vendorLabel(v2) })).toBeVisible();

    pane = screen.getByRole("region", { name: vendorLabel(v2) });
    await user.click(within(pane).getByRole("button", { name: "Sign out" }));
    await answer("Sign out");
    await backToProviders(user);
    await user.click(screen.getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: "Tokyo" }));
    await openProvider(user, v2);
    expect(await screen.findByRole("region", { name: vendorLabel(v2) })).toBeVisible();
    await act(async () => {
      crossDeviceLogoutGate.resolve({
        status: 200,
        body: { ...statusByDevice[""]!.providers.find((p) => p.vendor === v2)!, availability: "signed_out", accountSummary: null, canSignOut: false },
      });
      await crossDeviceLogoutGate.promise;
    });
    expect(screen.getByRole("region", { name: vendorLabel(v2) })).toBeVisible();
  });

  it("cancels in-flight and active OAuth flows without opening the browser after leaving Providers or closing Settings", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const v1 = AGENT_VENDORS[1]!;
    let status = makeMixedProviders();
    const makeFlowItem = (flowId: string, authorizeUrl: string): ProviderStatusItem => ({
      ...status.providers.find((p) => p.vendor === v1)!,
      authFlow: {
        flowId,
        methodId: "browser",
        phase: "waiting_browser",
        authorizeUrl,
        verificationUrl: null,
        userCode: null,
        manualInput: "code_or_callback",
        ownedByOtherClient: false,
        error: null,
        expiresAt: Date.now() + 300_000,
      },
    });
    const gates = [
      deferred<{ status: number; body: ProviderStatusItem }>(),
      deferred<{ status: number; body: ProviderStatusItem }>(),
      deferred<{ status: number; body: ProviderStatusItem }>(),
      deferred<{ status: number; body: ProviderStatusItem }>(),
      deferred<{ status: number; body: ProviderStatusItem }>(),
    ];
    let startCall = 0;
    api.providersStatus = () => ({ status: 200, body: status });
    api.providerAuthStart = () => {
      startCall += 1;
      if (startCall <= gates.length) return gates[startCall - 1]!.promise;
      const immediate = makeFlowItem("flow-active-leave", "https://example.test/active-leave");
      status = { ...status, providers: status.providers.map((p) => (p.vendor === v1 ? immediate : p)) };
      return { status: 200, body: immediate };
    };
    api.providerAuthCancel = (vendor) => {
      const cleared: ProviderStatusItem = { ...status.providers.find((p) => p.vendor === vendor)!, authFlow: null };
      status = { ...status, providers: status.providers.map((p) => (p.vendor === vendor ? cleared : p)) };
      return { status: 200, body: cleared };
    };
    api.install();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    let setDialogOpen!: (next: boolean) => void;
    let setDialogSection!: (next: SettingsDialogSection) => void;
    function Harness() {
      const [open, setOpen] = useState(true);
      const [section, setSection] = useState<SettingsDialogSection>("providers");
      setDialogOpen = setOpen;
      setDialogSection = setSection;
      return (
        <SettingsDialogFixture
          open={open}
          section={section}
          onOpenChange={setOpen}
          onSectionChange={setSection}
          notify={notify}
        />
      );
    }

    render(<Harness />);
    const startBrowserSignIn = async () => {
      const panel = await screen.findByRole("dialog", { name: "Settings" });
      await openProvider(user, v1);
      const detail = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
      await user.click(within(detail).getByRole("button", { name: "Continue in browser" }));
      return { panel, detail };
    };
    const cancelBodies = () =>
      api.callsTo("POST", new RegExp(`^/api/providers/${v1}/auth/cancel$`)).map((call) => call.body);

    await startBrowserSignIn();
    await user.click(screen.getByRole("button", { name: "General" }));
    await screen.findByRole("region", { name: "General" });
    await act(async () => {
      gates[0]!.resolve({ status: 200, body: makeFlowItem("flow-leave-tab", "https://example.test/leave-tab") });
      await gates[0]!.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelBodies()).toContainEqual({ flowId: "flow-leave-tab", onlyIfWaiting: true }));

    await user.click(screen.getByRole("button", { name: "Providers" }));
    await startBrowserSignIn();
    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    await act(async () => {
      gates[1]!.resolve({ status: 200, body: makeFlowItem("flow-close-x", "https://example.test/close-x") });
      await gates[1]!.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelBodies()).toContainEqual({ flowId: "flow-close-x", onlyIfWaiting: true }));

    act(() => {
      setDialogOpen(true);
      setDialogSection("providers");
    });
    await startBrowserSignIn();
    act(() => setDialogOpen(false));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    await act(async () => {
      gates[2]!.resolve({ status: 200, body: makeFlowItem("flow-close-ext", "https://example.test/close-ext") });
      await gates[2]!.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelBodies()).toContainEqual({ flowId: "flow-close-ext", onlyIfWaiting: true }));

    act(() => {
      setDialogOpen(true);
      setDialogSection("providers");
    });
    await startBrowserSignIn();
    await user.click(screen.getByRole("button", { name: "General" }));
    await user.click(screen.getByRole("button", { name: "Providers" }));
    await screen.findByRole("region", { name: "Providers" });
    await act(async () => {
      gates[3]!.resolve({ status: 200, body: makeFlowItem("flow-reopen", "https://example.test/reopen") });
      await gates[3]!.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelBodies()).toContainEqual({ flowId: "flow-reopen", onlyIfWaiting: true }));

    const { detail: detail5 } = await startBrowserSignIn();
    await selectMethod(user, "API key");
    await act(async () => {
      gates[4]!.resolve({ status: 200, body: makeFlowItem("flow-method-switch", "https://example.test/method-switch") });
      await gates[4]!.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelBodies()).toContainEqual({ flowId: "flow-method-switch", onlyIfWaiting: true }));

    await selectMethod(user, "Google Account");
    await user.click(within(detail5).getByRole("button", { name: "Continue in browser" }));
    await within(detail5).findByPlaceholderText("Code or redirect URL");
    expect(openSpy).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "General" }));
    await waitFor(() => expect(cancelBodies()).toContainEqual({ flowId: "flow-active-leave", onlyIfWaiting: true }));
  });

  it("cancels abandoned in-flight OAuth starts after closing or stepping back and reopening the same provider", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const v0 = AGENT_VENDORS[0]!;
    const v1 = AGENT_VENDORS[1]!;
    let status = makeMixedProviders();
    const makeFlowItem = (
      vendor: (typeof AGENT_VENDORS)[number],
      flowId: string,
      phase: "waiting_browser" | "succeeded",
      authorizeUrl: string | null,
    ): ProviderStatusItem => ({
      ...status.providers.find((p) => p.vendor === vendor)!,
      ...(phase === "succeeded" ? { availability: "available" as const, accountSummary: "done@example.com", canSignOut: true } : {}),
      authFlow: {
        flowId,
        methodId: "browser",
        phase,
        authorizeUrl,
        verificationUrl: null,
        userCode: null,
        manualInput: "code_or_callback",
        ownedByOtherClient: false,
        error: null,
        expiresAt: Date.now() + 300_000,
      },
    });
    const gateDirectApiKey = deferred<{ status: number; body: ProviderStatusItem }>();
    const gateDirectBrowser = deferred<{ status: number; body: ProviderStatusItem }>();
    const gateSwitchAccount = deferred<{ status: number; body: ProviderStatusItem }>();
    let v1StartCount = 0;
    api.providersStatus = () => ({ status: 200, body: status });
    api.providerAuthStart = (vendor) => {
      if (vendor === v0) return gateSwitchAccount.promise;
      v1StartCount += 1;
      if (v1StartCount === 1) return gateDirectApiKey.promise;
      if (v1StartCount === 2) return gateDirectBrowser.promise;
      const fresh = makeFlowItem(v1, "flow-fresh-browser", "waiting_browser", "https://example.test/fresh-browser");
      status = { ...status, providers: status.providers.map((p) => (p.vendor === v1 ? fresh : p)) };
      return { status: 200, body: fresh };
    };
    api.providerAuthCancel = (vendor) => {
      const cleared: ProviderStatusItem = { ...status.providers.find((p) => p.vendor === vendor)!, authFlow: null };
      status = { ...status, providers: status.providers.map((p) => (p.vendor === vendor ? cleared : p)) };
      return { status: 200, body: cleared };
    };
    api.install();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    const cancelBodiesFor = (vendor: (typeof AGENT_VENDORS)[number]) =>
      api.callsTo("POST", new RegExp(`^/api/providers/${vendor}/auth/cancel$`)).map((call) => call.body);

    const openV1SignIn = async () => {
      await openProvider(user, v1);
      return screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    };

    const first = await openV1SignIn();
    await user.click(within(first).getByRole("button", { name: "Continue in browser" }));
    await user.click(within(first).getByRole("button", { name: "Back" }));
    const reopenedApiKey = await openV1SignIn();
    await selectMethod(user, "API key");
    await act(async () => {
      gateDirectApiKey.resolve({
        status: 200,
        body: makeFlowItem(v1, "flow-direct-reopen-apikey", "waiting_browser", "https://example.test/stale-direct-apikey"),
      });
      await gateDirectApiKey.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelBodiesFor(v1)).toContainEqual({ flowId: "flow-direct-reopen-apikey", onlyIfWaiting: true }));
    expect(screen.getByRole("combobox", { name: "Sign in with" })).toHaveTextContent("API key");

    await user.click(within(reopenedApiKey).getByRole("button", { name: "Back" }));
    const second = await openV1SignIn();
    await user.click(within(second).getByRole("button", { name: "Continue in browser" }));
    await user.click(within(second).getByRole("button", { name: "Back" }));
    const reopenedBrowser = await openV1SignIn();
    await act(async () => {
      gateDirectBrowser.resolve({
        status: 200,
        body: makeFlowItem(v1, "flow-direct-reopen-browser", "waiting_browser", "https://example.test/stale-direct-browser"),
      });
      await gateDirectBrowser.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelBodiesFor(v1)).toContainEqual({ flowId: "flow-direct-reopen-browser", onlyIfWaiting: true }));

    await user.click(await within(reopenedBrowser).findByRole("button", { name: "Continue in browser" }));
    expect(openSpy).toHaveBeenCalledExactlyOnceWith("https://example.test/fresh-browser", "_blank", "noopener,noreferrer");
    status = {
      ...status,
      providers: status.providers.map((p) => (p.vendor === v1 ? makeFlowItem(v1, "flow-fresh-browser", "succeeded", null) : p)),
    };
    await act(async () => { await queryClient.invalidateQueries({ queryKey: PROVIDERS_QUERY_KEY("") }); });
    await waitFor(() => expect(screen.queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull());

    openSpy.mockClear();
    await openProvider(user, v0);
    const accountPane = await screen.findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(accountPane).getByRole("button", { name: "Switch account" }));
    const switchPane1 = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    await user.click(within(switchPane1).getByRole("button", { name: "Continue in browser" }));
    await user.click(within(switchPane1).getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("region", { name: vendorLabel(v0) })).toBeVisible();
    await switchProviderAccount(user);
    const switchPane2 = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    await selectMethod(user, "API key");
    const keyField = within(switchPane2).getByPlaceholderText("sk-ant-...");
    expect(keyField).toBeDisabled();
    await user.click(within(switchPane2).getByRole("button", { name: "Save" }));
    expect(api.callsTo("POST", /auth\/api-key$/)).toHaveLength(0);
    await act(async () => {
      gateSwitchAccount.resolve({
        status: 200,
        body: makeFlowItem(v0, "flow-switch-back-reopen", "waiting_browser", "https://example.test/stale-switch"),
      });
      await gateSwitchAccount.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelBodiesFor(v0)).toContainEqual({ flowId: "flow-switch-back-reopen", onlyIfWaiting: true }));
    expect(screen.getByRole("combobox", { name: "Sign in with" })).toHaveTextContent("API key");

    await waitFor(() => expect(keyField).toBeEnabled());
    const stale = deferred<{ status: number; body: ProviderStatusItem }>();
    api.providerAuthStart = () => stale.promise;
    await selectMethod(user, "Browser");
    await user.click(within(switchPane2).getByRole("button", { name: "Continue in browser" }));
    await user.click(within(switchPane2).getByRole("button", { name: "Back" }));
    await switchProviderAccount(user);
    const fresh = makeFlowItem(v0, "replacement", "waiting_browser", null);
    status = { ...status, providers: status.providers.map((p) => p.vendor === v0 ? { ...fresh, authFlow: { ...fresh.authFlow!, phase: "verifying" } } : p) };
    await act(async () => { await queryClient.invalidateQueries({ queryKey: PROVIDERS_QUERY_KEY("") }); });
    expect(await screen.findByText("Verifying…")).toBeVisible();
    api.providerAuthCancel = () => ({ status: 404, body: { error: "Active sign-in session not found" } });
    await act(async () => {
      stale.resolve({ status: 200, body: makeFlowItem(v0, "replaced", "waiting_browser", null) });
    });
    await waitFor(() => expect(cancelBodiesFor(v0)).toContainEqual({ flowId: "replaced", onlyIfWaiting: true }));
    expect(screen.getByText("Verifying…")).toBeVisible();
  });

  it("cancels abandoned in-flight OAuth starts across vendor or computer round-trips and ignores stale completions on reopened sheets", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const v0 = AGENT_VENDORS[0]!;
    const v1 = AGENT_VENDORS[1]!;
    const v2 = AGENT_VENDORS[2]!;
    const statusByDevice: Record<string, ProvidersStatusResponse> = {
      "": makeMixedProviders(),
      [TOKYO_ID]: makeMixedProviders(),
    };
    const makeFlowItem = (flowId: string, authorizeUrl: string): ProviderStatusItem => ({
      ...statusByDevice[""]!.providers.find((p) => p.vendor === v1)!,
      authFlow: {
        flowId,
        methodId: "browser",
        phase: "waiting_browser",
        authorizeUrl,
        verificationUrl: null,
        userCode: null,
        manualInput: "code_or_callback",
        ownedByOtherClient: false,
        error: null,
        expiresAt: Date.now() + 300_000,
      },
    });
    const gateVendorRoundTrip = deferred<{ status: number; body: ProviderStatusItem }>();
    const gateComputerRoundTrip = deferred<{ status: number; body: ProviderStatusItem }>();
    const gateVendorSyncInterrupt = deferred<{ status: number; body: ProviderStatusItem }>();
    const gateStaleApiKey = deferred<{ status: number; body: ProviderStatusItem }>();
    const gateStaleLogout = deferred<{ status: number; body: ProviderStatusItem }>();
    let startCount = 0;
    api.providersStatus = (opts) => ({ status: 200, body: statusByDevice[opts?.device ?? ""]! });
    api.providerAuthStart = () => {
      startCount += 1;
      if (startCount === 1) return gateVendorRoundTrip.promise;
      if (startCount === 2) return gateComputerRoundTrip.promise;
      return gateVendorSyncInterrupt.promise;
    };
    api.vendorSyncPreview = () => ({
      status: 200,
      body: { scannedAt: 1, truncated: false, mcpServers: [], skills: [], nonSyncable: [] },
    });
    api.providerAuthCancel = (vendor, _body, device) => {
      const deviceKey = device ?? "";
      const cleared: ProviderStatusItem = { ...statusByDevice[deviceKey]!.providers.find((p) => p.vendor === vendor)!, authFlow: null };
      statusByDevice[deviceKey] = {
        ...statusByDevice[deviceKey]!,
        providers: statusByDevice[deviceKey]!.providers.map((p) => (p.vendor === vendor ? cleared : p)),
      };
      return { status: 200, body: cleared };
    };
    api.providerAuthApiKey = () => gateStaleApiKey.promise;
    api.providerAuthLogout = () => gateStaleLogout.promise;
    api.install();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    const devices: DeviceSettings = {
      devices: [makeDeviceView(macInfo), makeDeviceView(tokyoInfo)],
      onChanged: vi.fn(),
    };
    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} devices={devices} />);
    const localCancelBodies = () =>
      api.callsTo("POST", new RegExp(`^/api/providers/${v1}/auth/cancel$`)).map((call) => call.body);

    await openProvider(user, v1);
    const v1Pane = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(v1Pane).getByRole("button", { name: "Continue in browser" }));
    await openProvider(user, v2);
    expect(await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v2)}` })).toBeVisible();
    await openProvider(user, v1);
    const v1Reopened = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await selectMethod(user, "API key");
    await act(async () => {
      gateVendorRoundTrip.resolve({
        status: 200,
        body: makeFlowItem("flow-vendor-roundtrip", "https://example.test/stale-vendor-roundtrip"),
      });
      await gateVendorRoundTrip.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(localCancelBodies()).toContainEqual({ flowId: "flow-vendor-roundtrip", onlyIfWaiting: true }));

    await selectMethod(user, "Google Account");
    await user.click(within(v1Reopened).getByRole("button", { name: "Continue in browser" }));
    await backToProviders(user);
    await user.click(screen.getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: "Tokyo" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull());
    await user.click(screen.getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: "Mac" }));
    expect(screen.queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull();
    await openProvider(user, v1);
    const v1AfterComputer = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await selectMethod(user, "API key");
    await act(async () => {
      gateComputerRoundTrip.resolve({
        status: 200,
        body: makeFlowItem("flow-computer-roundtrip", "https://example.test/stale-computer-roundtrip"),
      });
      await gateComputerRoundTrip.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(localCancelBodies()).toContainEqual({ flowId: "flow-computer-roundtrip", onlyIfWaiting: true }));
    expect(api.callsTo("POST", new RegExp(`^/d/${TOKYO_ID}/api/providers/${v1}/auth/cancel$`))).toHaveLength(0);

    await user.type(within(v1AfterComputer).getByPlaceholderText("AIza..."), "AIza-stale");
    await user.click(within(v1AfterComputer).getByRole("button", { name: "Save" }));
    await user.click(within(v1AfterComputer).getByRole("button", { name: "Back" }));
    await openProvider(user, v1);
    expect(await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeVisible();
    await act(async () => {
      gateStaleApiKey.resolve({
        status: 200,
        body: { ...statusByDevice[""]!.providers.find((p) => p.vendor === v1)!, availability: "available", accountSummary: "API key", canSignOut: true },
      });
      await gateStaleApiKey.promise;
    });
    expect(screen.getByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeVisible();

    await openProvider(user, v0);
    const v0Account = await screen.findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(v0Account).getByRole("button", { name: "Sign out" }));
    await answer("Sign out");
    await user.click(within(v0Account).getByRole("button", { name: "Back" }));
    await openProvider(user, v0);
    expect(await screen.findByRole("region", { name: vendorLabel(v0) })).toBeVisible();
    await act(async () => {
      gateStaleLogout.resolve({
        status: 200,
        body: { ...statusByDevice[""]!.providers.find((p) => p.vendor === v0)!, availability: "signed_out", accountSummary: null, canSignOut: false },
      });
      await gateStaleLogout.promise;
    });
    expect(screen.getByRole("region", { name: vendorLabel(v0) })).toBeVisible();

    await openProvider(user, v1);
    await user.click(within(await screen.findByRole("region", { name: vendorLabel(v1) })).getByRole("button", { name: "Switch account" }));
    const v1BeforeSwitch = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(v1BeforeSwitch).getByRole("button", { name: "Continue in browser" }));
    await openProvider(user, v0);
    expect(await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` })).toBeVisible();
    await act(async () => {
      gateVendorSyncInterrupt.resolve({
        status: 200,
        body: makeFlowItem("flow-vendor-sync-interrupt", "https://example.test/stale-vendor-sync"),
      });
      await gateVendorSyncInterrupt.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(localCancelBodies()).toContainEqual({ flowId: "flow-vendor-sync-interrupt", onlyIfWaiting: true }));
  });

  it("Device code primary button says Get device code initially and after cancelling", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    let mixed = makeMixedProviders();
    const v2 = AGENT_VENDORS[2]!;
    const start = api.providerAuthStart;
    const cancel = api.providerAuthCancel;
    api.providerAuthStart = async (...args) => {
      const reply = await start(...args);
      const updated = reply.body as ProviderStatusItem;
      mixed = { ...mixed, providers: mixed.providers.map((p) => (p.vendor === updated.vendor ? updated : p)) };
      return reply;
    };
    api.providerAuthCancel = async (...args) => {
      const reply = await cancel(...args);
      const updated = reply.body as ProviderStatusItem;
      mixed = { ...mixed, providers: mixed.providers.map((p) => (p.vendor === updated.vendor ? updated : p)) };
      return reply;
    };
    api.providersStatus = () => ({ status: 200, body: mixed });
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    await openProvider(user, v2);
    const detail = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v2)}` });

    await selectMethod(user, "Device code");
    expect(within(detail).getByRole("button", { name: "Get device code" })).toBeVisible();
    expect(within(detail).queryByRole("button", { name: "Continue in browser" })).toBeNull();

    await user.click(within(detail).getByRole("button", { name: "Get device code" }));
    expect(await within(detail).findByRole("button", { name: "Copy code" })).toBeVisible();
    await user.click(within(detail).getByRole("button", { name: "Cancel" }));
    expect(await within(detail).findByRole("button", { name: "Get device code" })).toBeVisible();
    expect(within(detail).queryByRole("button", { name: "Continue in browser" })).toBeNull();
  });

  it("Back cancels active sign-in and an incomplete press does not change the page", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    let mixed = makeMixedProviders();
    const v1 = AGENT_VENDORS[1]!;
    const start = api.providerAuthStart;
    api.providerAuthStart = async (...args) => {
      const reply = await start(...args);
      const updated = reply.body as ProviderStatusItem;
      mixed = { ...mixed, providers: mixed.providers.map((p) => (p.vendor === updated.vendor ? updated : p)) };
      return reply;
    };
    api.providersStatus = () => ({ status: 200, body: mixed });
    api.install();
    vi.spyOn(window, "open").mockImplementation(() => null);

    const devices: DeviceSettings = {
      devices: [makeDeviceView(macInfo), makeDeviceView(tokyoInfo)],
      onChanged: vi.fn(),
    };

    function StatefulSettings() {
      const [section, setSection] = useState<SettingsDialogSection>("providers");
      return (
        <SettingsDialogFixture
          open
          section={section}
          onSectionChange={setSection}
          onOpenChange={() => {}}
          notify={notify}
          devices={devices}
        />
      );
    }

    render(<StatefulSettings />);
    await openProvider(user, v1);
    const signInDetail = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(signInDetail).getByRole("button", { name: "Continue in browser" }));
    expect(await within(signInDetail).findByPlaceholderText("Code or redirect URL")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull());
    await waitFor(() => expect(api.callsTo("POST", new RegExp(`^/api/providers/${v1}/auth/cancel$`))).toHaveLength(1));

    await user.click(screen.getByRole("button", { name: "Computers" }));
    expect(await screen.findByRole("region", { name: "Computers" })).toBeVisible();

    const providersTab = screen.getByRole("button", { name: "Providers" });
    fireEvent.mouseDown(providersTab);
    fireEvent.mouseUp(document.body);
    expect(screen.getByRole("region", { name: "Computers" })).toBeVisible();
    await user.click(providersTab);
    expect(await providerButton(v1)).toBeVisible();

    await openProvider(user, v1);
    expect(await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull());
  });

  it("keeps Computers drafts across section changes and clears them on close", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const v0 = AGENT_VENDORS[0]!;
    api.providersStatus = () => ({ status: 200, body: makeMixedProviders() });
    api.account = () => ({ status: 200, body: { state: "signed_out", lastError: null } });
    api.install();

    const devices: DeviceSettings = {
      devices: [makeDeviceView(macInfo)],
      onChanged: vi.fn(),
    };

    let setDialogOpen!: (open: boolean) => void;
    function StatefulSettings() {
      const [open, setOpen] = useState(true);
      const [section, setSection] = useState<SettingsDialogSection>("providers");
      setDialogOpen = setOpen;
      return (
        <SettingsDialogFixture
          open={open}
          section={section}
          onSectionChange={setSection}
          onOpenChange={setOpen}
          notify={notify}
          devices={devices}
        />
      );
    }

    render(<StatefulSettings />);
    await openProvider(user, v0);
    expect(await screen.findByRole("region", { name: vendorLabel(v0) })).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Computers" }));
    const computersPanel = await screen.findByRole("region", { name: "Computers" });
    await user.click(await within(computersPanel).findByRole("button", { name: "Use my own relay" }));
    await user.type(within(computersPanel).getByLabelText("Relay URL"), "https://relay.draft.test");
    await user.click(within(computersPanel).getByRole("button", { name: "More for Mac" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const renameInput = within(computersPanel).getByRole("textbox", { name: "Computer name" });
    await user.clear(renameInput);
    await user.type(renameInput, "Studio MacBook");

    await user.click(screen.getByRole("button", { name: "Providers" }));
    expect(await providerButton(v0)).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Computers" }));
    const computersBack = await screen.findByRole("region", { name: "Computers" });
    expect(within(computersBack).getByRole("textbox", { name: "Computer name" })).toHaveValue("Studio MacBook");
    expect(within(computersBack).getByLabelText("Relay URL")).toHaveValue("https://relay.draft.test");

    act(() => setDialogOpen(false));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    act(() => setDialogOpen(true));

    await user.click(await screen.findByRole("button", { name: "Providers" }));
    expect(await providerButton(v0)).toBeVisible();
    expect(screen.queryByRole("region", { name: vendorLabel(v0) })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Computers" }));
    const computersFresh = await screen.findByRole("region", { name: "Computers" });
    expect(within(computersFresh).queryByRole("textbox", { name: "Computer name" })).toBeNull();
    expect(within(computersFresh).queryByLabelText("Relay URL")).toBeNull();
  });

  it("P1-6: surfaces specific English 400 API-key errors and English unknown-computer error without Chinese fallback", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const v1 = AGENT_VENDORS[1]!;
    api.providersStatus = (opts) =>
      opts?.device === TOKYO_ID
        ? { status: 404, body: { code: "device_not_found", error: "没有这台设备" } }
        : { status: 200, body: makeMixedProviders() };
    let attempt = 0;
    api.providerAuthApiKey = () => {
      attempt += 1;
      return attempt === 1
        ? { status: 400, body: { error: "API key must start with sk-" } }
        : { status: 400, body: { code: "invalid", error: "DeepSeek rejected the API key" } };
    };
    api.install();

    const devices: DeviceSettings = {
      devices: [makeDeviceView(macInfo), makeDeviceView(tokyoInfo)],
      onChanged: vi.fn(),
    };
    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} devices={devices} />);

    await openProvider(user, v1);
    const detail = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await selectMethod(user, "API key");
    const input = within(detail).getByLabelText("API key", { selector: "input" });
    await user.type(input, "bad");
    await user.click(within(detail).getByRole("button", { name: "Save" }));
    const alert1 = await within(detail).findByRole("alert");
    expect(alert1).toHaveTextContent("API key must start with sk-");
    expect(alert1.textContent).not.toMatch(/[\u4e00-\u9fff]/);

    await user.click(within(detail).getByRole("button", { name: "Save" }));
    const alert2 = await within(detail).findByRole("alert");
    expect(alert2).toHaveTextContent("DeepSeek rejected the API key");
    expect(alert2.textContent).not.toMatch(/[\u4e00-\u9fff]/);

    await backToProviders(user);
    await user.click(screen.getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: "Tokyo" }));
    const computerAlert = await screen.findByRole("alert");
    expect(computerAlert).toHaveTextContent(/Computer not found/i);
    expect(computerAlert.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("defaults Add to an unconfigured target, puts Cancel before Remove and normalizes account summaries", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const v0 = AGENT_VENDORS[0]!;
    const v3 = AGENT_VENDORS[3]!;
    const mixed = makeMixedProviders();
    const status: ProvidersStatusResponse = {
      ...mixed,
      providers: mixed.providers.map((item) => {
        if (item.vendor === v0) {
          return { ...item, accountSummary: "alex.chen@acme-studio.dev \u00b7 Max" };
        }
        if (item.vendor === v3) {
          return {
            ...item,
            availability: "available",
            accountSummary: "2 configured",
            canSignOut: true,
            authMethods: [
              {
                id: "api_key",
                kind: "api_key",
                label: "API key",
                placeholder: "sk-...",
                targets: [
                  { id: "deepseek", label: "DeepSeek", configured: true },
                  { id: "anthropic", label: "Anthropic", configured: true },
                  { id: "google", label: "Google", configured: false },
                ],
              },
            ],
          };
        }
        return item;
      }),
    };
    api.providersStatus = () => ({ status: 200, body: status });
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);

    await openProvider(user, v0);
    const v0Pane = await screen.findByRole("region", { name: vendorLabel(v0) });
    expect(v0Pane.textContent).toContain("alex.chen@acme-studio.dev");
    expect(v0Pane.textContent).toContain("Max");
    expect.soft(v0Pane.textContent).not.toContain("\u00b7");
    for (const el of v0Pane.querySelectorAll("[title]")) {
      expect.soft(el.getAttribute("title")).not.toContain("\u00b7");
    }

    await openProvider(user, v3);
    const multiPane = await screen.findByRole("region", { name: vendorLabel(v3) });

    await user.click(within(multiPane).getByRole("button", { name: "Remove DeepSeek" }));
    const confirmRemove = within(multiPane).getByRole("button", { name: "Remove" });
    const cancelRemove = within(multiPane).getByRole("button", { name: "Cancel" });
    expect(cancelRemove.compareDocumentPosition(confirmRemove) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await answer("Cancel");
    await user.click(within(multiPane).getByRole("button", { name: "Add" }));
    const addPane = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v3)}` });
    expect(within(addPane).getByRole("heading", { name: "Sign in to " + vendorLabel(v3) })).toBeVisible();
    expect(within(addPane).getByRole("combobox", { name: "Model provider" })).toHaveTextContent("Google");
  });

  it("in-flight OAuth cancelAuth never triggers a second window.open after switching tabs back to Providers", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    let mixed = makeMixedProviders();
    const v1 = AGENT_VENDORS[1]!;
    const gateCancel = deferred<{ status: number; body: ProviderStatusItem }>();
    const start = api.providerAuthStart;
    api.providerAuthStart = async (...args) => {
      const reply = await start(...args);
      const updated = reply.body as ProviderStatusItem;
      mixed = { ...mixed, providers: mixed.providers.map((p) => (p.vendor === updated.vendor ? updated : p)) };
      return reply;
    };
    api.providerAuthCancel = async () => gateCancel.promise;
    api.providersStatus = () => ({ status: 200, body: mixed });
    api.install();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    const devices: DeviceSettings = {
      devices: [makeDeviceView(macInfo)],
      onChanged: vi.fn(),
    };
    function StatefulSettings() {
      const [section, setSection] = useState<SettingsDialogSection>("providers");
      return (
        <SettingsDialogFixture
          open
          section={section}
          onSectionChange={setSection}
          onOpenChange={() => {}}
          notify={notify}
          devices={devices}
        />
      );
    }

    render(<StatefulSettings />);
    await openProvider(user, v1);
    const detail = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(detail).getByRole("button", { name: "Continue in browser" }));
    expect(await within(detail).findByPlaceholderText("Code or redirect URL")).toBeVisible();
    expect(openSpy).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Computers" }));
    expect(await screen.findByRole("region", { name: "Computers" })).toBeVisible();
    await waitFor(() => expect(api.callsTo("POST", new RegExp(`^/api/providers/${v1}/auth/cancel$`))).toHaveLength(1));

    await user.click(screen.getByRole("button", { name: "Providers" }));
    await openProvider(user, v1);
    const detailBack = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(await within(detailBack).findByRole("button", { name: "Cancel" })).toBeEnabled();

    const clearedItem: ProviderStatusItem = {
      ...mixed.providers.find((p) => p.vendor === v1)!,
      authFlow: null,
    };
    mixed = { ...mixed, providers: mixed.providers.map((p) => (p.vendor === v1 ? clearedItem : p)) };
    await act(async () => {
      gateCancel.resolve({ status: 200, body: clearedItem });
      await gateCancel.promise;
    });
    expect(await within(detailBack).findByRole("button", { name: "Continue in browser" })).toBeEnabled();
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it("in-flight OAuth cancelAuth never triggers a second window.open after Back and immediate reopen, and stale cancel does not clobber a newer flow", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    let mixed = makeMixedProviders();
    const v1 = AGENT_VENDORS[1]!;
    let startCount = 0;
    const gateCancel = deferred<{ status: number; body: ProviderStatusItem }>();
    const makeFlowItem = (flowId: string, authorizeUrl: string): ProviderStatusItem => ({
      ...mixed.providers.find((p) => p.vendor === v1)!,
      authFlow: {
        flowId,
        methodId: "browser",
        phase: "waiting_browser",
        authorizeUrl,
        verificationUrl: null,
        userCode: null,
        manualInput: "code_or_callback",
        error: null,
        ownedByOtherClient: false,
        expiresAt: Date.now() + 300_000,
      },
    });
    api.providerAuthStart = async () => {
      startCount += 1;
      const updated = makeFlowItem(`flow-reopen-${startCount}`, `https://example.test/oauth-${startCount}`);
      mixed = { ...mixed, providers: mixed.providers.map((p) => (p.vendor === v1 ? updated : p)) };
      return { status: 200, body: updated };
    };
    api.providerAuthCancel = async () => gateCancel.promise;
    api.providersStatus = () => ({ status: 200, body: mixed });
    api.install();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    await openProvider(user, v1);
    const detail = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(detail).getByRole("button", { name: "Continue in browser" }));
    expect(await within(detail).findByPlaceholderText("Code or redirect URL")).toBeVisible();
    expect(openSpy).toHaveBeenCalledTimes(1);

    await user.click(within(detail).getByRole("button", { name: "Back" }));
    await waitFor(() => expect(api.callsTo("POST", new RegExp(`^/api/providers/${v1}/auth/cancel$`))).toHaveLength(1));

    await openProvider(user, v1);
    const reopened = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(within(reopened).getByRole("button", { name: "Cancel" })).toBeEnabled();
    const staleCleared: ProviderStatusItem = { ...mixed.providers.find((p) => p.vendor === v1)!, authFlow: null };
    mixed = { ...mixed, providers: mixed.providers.map((p) => (p.vendor === v1 ? staleCleared : p)) };
    await act(async () => { await queryClient.invalidateQueries({ queryKey: PROVIDERS_QUERY_KEY("") }); });
    expect(await within(reopened).findByRole("button", { name: "Continue in browser" })).toBeVisible();

    await user.click(within(reopened).getByRole("button", { name: "Continue in browser" }));
    expect(await within(reopened).findByPlaceholderText("Code or redirect URL")).toBeVisible();
    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(openSpy).toHaveBeenLastCalledWith("https://example.test/oauth-2", "_blank", "noopener,noreferrer");

    await act(async () => {
      gateCancel.resolve({ status: 200, body: staleCleared });
      await gateCancel.promise;
    });
    expect(within(reopened).getByPlaceholderText("Code or redirect URL")).toBeVisible();
    expect(openSpy).toHaveBeenCalledTimes(2);
  });

  it("restores focus to the provider row after completeSignIn and completeAccountClose following a tab-switch remount", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    let mixed = makeMixedProviders();
    const v0 = AGENT_VENDORS[0]!;
    const v1 = AGENT_VENDORS[1]!;
    api.providersStatus = () => ({ status: 200, body: mixed });
    api.providerAuthApiKey = () => {
      const updated: ProviderStatusItem = {
        ...mixed.providers.find((p) => p.vendor === v1)!,
        availability: "available",
        accountSummary: "API key",
        canSignOut: true,
      };
      mixed = { ...mixed, providers: mixed.providers.map((p) => (p.vendor === v1 ? updated : p)) };
      return { status: 200, body: updated };
    };
    api.providerAuthLogout = () => {
      const updated: ProviderStatusItem = {
        ...mixed.providers.find((p) => p.vendor === v0)!,
        availability: "signed_out",
        accountSummary: null,
        canSignOut: false,
      };
      mixed = { ...mixed, providers: mixed.providers.map((p) => (p.vendor === v0 ? updated : p)) };
      return { status: 200, body: updated };
    };
    api.install();

    const devices: DeviceSettings = {
      devices: [makeDeviceView(macInfo)],
      onChanged: vi.fn(),
    };
    function StatefulSettings() {
      const [section, setSection] = useState<SettingsDialogSection>("providers");
      return (
        <SettingsDialogFixture
          open
          section={section}
          onSectionChange={setSection}
          onOpenChange={() => {}}
          notify={notify}
          devices={devices}
        />
      );
    }

    render(<StatefulSettings />);
    await openProvider(user, v1);
    expect(await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Computers" }));
    expect(await screen.findByRole("region", { name: "Computers" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Providers" }));
    await openProvider(user, v1);
    const signInDetail = await screen.findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await selectMethod(user, "API key");
    await user.type(within(signInDetail).getByPlaceholderText("AIza..."), "AIza-ok");
    await user.click(within(signInDetail).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull());
    const v1Button = await providerButton(v1);
    expect.soft(v1Button).toHaveFocus();

    await openProvider(user, v0);
    expect(await screen.findByRole("region", { name: vendorLabel(v0) })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Computers" }));
    expect(await screen.findByRole("region", { name: "Computers" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Providers" }));
    await openProvider(user, v0);
    const accountDetail = await screen.findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(accountDetail).getByRole("button", { name: "Sign out" }));
    await answer("Sign out");
    await waitFor(() => expect(screen.queryByRole("region", { name: vendorLabel(v0) })).toBeNull());
    const v0Button = await providerButton(v0);
    expect(v0Button).toHaveFocus();
  });
});
