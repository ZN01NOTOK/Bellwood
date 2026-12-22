// 桌面端 Settings → Providers 一键安装、更新、界面内直接登录、多设备切换与首次 0 家自动引导单测。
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
import { App } from "../App.tsx";
import type { DeviceView } from "../devices.ts";
import type { NotifySettings } from "../notify.ts";
import { resetQueryClient } from "../query-client.ts";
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

function mockSheetResize(initialWidth: number) {
  const observers = new Map<ResizeObserver, { cb: ResizeObserverCallback; targets: Set<Element> }>();
  let currentWidth = initialWidth;
  class MockResizeObserver implements ResizeObserver {
    private targets = new Set<Element>();
    constructor(cb: ResizeObserverCallback) {
      observers.set(this, { cb, targets: this.targets });
    }
    observe(target: Element) {
      this.targets.add(target);
      observers.get(this)?.cb(
        [{ target, contentRect: { width: currentWidth } } as unknown as ResizeObserverEntry],
        this,
      );
    }
    unobserve(target: Element) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
      observers.delete(this);
    }
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  return (nextWidth: number) => {
    currentWidth = nextWidth;
    act(() => {
      for (const [obs, rec] of observers) {
        for (const target of rec.targets) {
          rec.cb([{ target, contentRect: { width: nextWidth } } as unknown as ResizeObserverEntry], obs);
        }
      }
    });
  };
}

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
    const row = await screen.findByTestId(`provider-row-${item.vendor}`);
    await user.click(within(row).getByRole("button"));
    if (switchAccount) await user.click(await screen.findByRole("button", { name: "Switch account" }));
    const pane = await screen.findByRole("region", { name: `Sign in to ${item.label}` });
    if (!switchAccount && !deviceCode) await user.click(within(pane).getByRole("tab", { name: "Browser" }));
    const poll = async (next: ProviderStatusItem["authFlow"]) => {
      item = { ...item, availability: "available", accountSummary: "ready@example.test", authFlow: next };
      await act(() => vi.advanceTimersByTimeAsync(PROVIDER_ACTIVE_POLL_MS + 50));
      await within(row).findByText("ready@example.test");
    };
    const refreshVersion = async () => {
      item = { ...item, version: "new-version" };
      await user.click(screen.getByRole("button", { name: "Refresh" }));
    };
    return { api, user, pane, poll, flow, open, vendor: item.vendor, update, row, refreshVersion };
  }

  async function openFlow(options: Parameters<typeof prepareFlow>[0] = {}) {
    const setup = await prepareFlow(options);
    const { pane, user } = setup;
    await user.click(within(pane).getByRole("button", { name: options.deviceCode ? "Get device code" : "Open sign-in page" }));
    await within(pane).findByText(options.deviceCode ? "ABCD" : "Waiting for browser…");
    return setup;
  }

  it.each(["same", "unrelated", "other client"])("finishes a switch after changing methods only for the displayed verification (%s)", async (result) => {
    const { api, user, pane, flow, update, poll } = await openFlow({ switchAccount: true });
    api.providerAuthCancel = () => update({ ...flow, phase: "verifying" });
    await user.click(within(pane).getByRole("tab", { name: "Device code" }));
    expect(await within(pane).findByText("Verifying…")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Refresh" }));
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
    const { api, user, row, flow, open, update, poll, refreshVersion } = await prepareFlow({ switchAccount, prior: legacy ? "cancelled" : scenario, legacy });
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
    if (!switchAccount) await user.click(screen.getByRole("button", { name: "Done" }));
    await user.click(within(row).getByRole("button"));
    if (switchAccount) await user.click(await screen.findByRole("button", { name: "Switch account" }));
    if (switchAccount && scenario !== "account") await user.click(screen.getByRole("tab", { name: "Device code" }));
    await user.click(await screen.findByRole("button", { name: scenario === "account" ? "Open sign-in page" : "Get device code" }));
    expect(starts).toBe(1);
    if (scenario === "refreshed" || scenario === "empty account") update(null, 1);
    if (legacy || scenario === "refreshed" || scenario === "empty account" || scenario === "cancelled" || scenario === "succeeded") await refreshVersion();
    await act(async () => first.resolve());
    expect(api.callsTo("POST", /auth\/cancel$/).map((call) => call.body)).toEqual([{ flowId: flow.flowId, onlyIfWaiting: true }]);
    expect(starts).toBe(1);
    if (scenario === "expired" || scenario === "cleared" || scenario === "replacement") {
      update(scenario === "replacement" ? next : scenario === "expired" ? { ...flow, phase: "expired" } : null, 4);
      await user.click(screen.getByRole("button", { name: "Refresh" }));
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
    await user.click(screen.getByRole("button", { name: "Refresh" }));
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
    await user.click(within(pane).getByRole("tab", { name: "Device code" }));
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
    expect(within(pane).queryByText(/Copy|Open|ABCD|Waiting/)).toBeNull();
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
    const { api, user, pane, flow, update, vendor } = await openFlow();
    const terminal = { ...flow, phase, error: "Sign-in interrupted", authorizeUrl: null };
    const { body } = update(terminal);
    await act(() => vi.advanceTimersByTimeAsync(PROVIDER_ACTIVE_POLL_MS + 50));
    expect(await within(pane).findByText(terminal.error)).toBeVisible();
    expect(within(pane).getByRole("button", { name: "Open sign-in page" })).toBeEnabled();
    api.providersStatus = () => ({
      status: 200,
      body: { ...makeMixedProviders(), providers: [{ ...body, availability: "available", accountSummary: "ready@example.test" }] },
    });
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await within(screen.getByTestId(`provider-row-${vendor}`)).findByText("ready@example.test");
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
    const { api, user, pane, poll, flow, vendor, update, open } = await openFlow({ switchAccount: true });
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
    expect(within(pane).getByText("Waiting for browser…")).toBeVisible();
    await user.click(within(screen.getByTestId(`provider-row-${vendor}`)).getByRole("button"));
    await user.click(await screen.findByRole("button", { name: "Switch account" }));
    expect(screen.getByText("Waiting for browser…")).toBeVisible();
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
    await user.click(within(pane).getByRole("button", { name: "Done" }));
    await poll(null);
    await act(async () => { cleanup.resolve(); });
    const row = screen.getByTestId(`provider-row-${vendor}`);
    await user.click(within(row).getByRole("button"));
    expect(row).toHaveTextContent("ready@example.test");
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
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    if (newer.authFlow) await user.click(await within(pane).findByRole("button", { name: "Cancel" }));
    await act(async () => { start.resolve(); });
    expect(screen.queryByText("stale@example.test")).toBeNull();
    expect(await within(pane).findByRole("button", { name: "Open sign-in page" })).toBeEnabled();
    expect(within(pane).queryByText("Waiting for browser…")).toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
    if (change === "account") expect(screen.getByText("new@example.test")).toBeVisible();
  });

  it("conditionally cleans up a starting flow and never retries an old daemon rejection", async () => {
    const { api, user, pane, flow } = await openFlow({ starting: true });
    api.providerAuthCancel = () => ({ status: 400, body: { error: "Unknown key onlyIfWaiting" } });
    await user.click(within(pane).getByRole("tab", { name: "Device code" }));
    await user.click(within(pane).getByRole("tab", { name: "Browser" }));
    expect(within(pane).getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(api.callsTo("POST", /auth\/cancel$/).map((c) => c.body)).toEqual([{ flowId: flow.flowId, onlyIfWaiting: true }]);
    expect(screen.queryByRole("alert")).toBeNull();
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
    await user.click(screen.getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: "This computer" }));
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
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText("ready@example.test");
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
    const row = screen.getByTestId(`provider-row-${vendor}`);
    await user.click(within(row).getByRole("button", { name: /Account/ }));
    await user.click(await screen.findByRole("button", { name: "Switch account" }));
    expect(await screen.findByText("Verifying…")).toBeVisible();
    api.providersStatus = () => ({ status: 200, body: { ...mixed, providers: [{ ...ready, authFlow: flow }] } });
    await act(() => vi.advanceTimersByTimeAsync(PROVIDER_ACTIVE_POLL_MS + 50));
    expect(await screen.findByPlaceholderText("Paste code or redirect URL…")).toBeVisible();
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
    expect(await within(pane).findByText("Waiting for browser…")).toBeVisible();
  });
});

describe("桌面端 Settings → Providers", () => {
  it("6 家统一渲染 3 种状态（绿点 Account… / 琥珀点 Sign in… / 灰点 Install），底部无重名 Capabilities/Vendor sync，零 · 拼接", async () => {
    const api = new FakeApi(makeSnapshot({}));
    const mixed = makeMixedProviders();
    api.providersStatus = () => ({ status: 200, body: mixed });
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    await within(panel).findByText("alice@example.com");

    expect(panel.textContent).not.toContain("·");
    expect(within(panel).queryByRole("region", { name: "Capabilities" })).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Scan…" })).toBeNull();
    expect(within(panel).queryByRole("region", { name: "Environment" })).toBeNull();
    expect(within(panel).queryByRole("combobox", { name: "Computer" })).toBeNull();

    const row0 = within(panel).getByTestId(`provider-row-${AGENT_VENDORS[0]}`);
    expect(row0.querySelector("[data-tone='ready']")).not.toBeNull();
    expect(within(row0).getByRole("button", { name: /Account/ })).toBeVisible();

    const row1 = within(panel).getByTestId(`provider-row-${AGENT_VENDORS[1]}`);
    expect(row1.querySelector("[data-tone='caution']")).not.toBeNull();
    expect(within(row1).getByRole("button", { name: /Sign in/ })).toBeVisible();

    const row4 = within(panel).getByTestId(`provider-row-${AGENT_VENDORS[4]}`);
    expect(row4.querySelector("[data-tone='muted']")).not.toBeNull();
    expect(within(row4).getByRole("button", { name: /Install/ })).toBeVisible();
  });

  it("一键 Install → 轮询进度 → 失败时折叠日志按需展开脱敏输出 → Retry 装完自动联动刷新 models 缓存并停止轮询", async () => {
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
    const row = await screen.findByTestId(`provider-row-${targetVendor}`);

    // 初始静止态不轮询
    await act(() => vi.advanceTimersByTimeAsync(PROVIDER_ACTIVE_POLL_MS * 3));
    expect(api.callsTo("GET", /^\/api\/providers$/)).toHaveLength(1);

    // 点击 Install 进入进行中并开启轮询
    fireEvent.click(within(row).getByRole("button", { name: /Install/ }));
    expect(await within(row).findByText("Downloading archive…")).toBeVisible();
    // 进行中的状态只在左边写一遍（流光的进度词），右边不再放一个不能点的 Installing… 胶囊
    expect(within(row).queryByRole("button", { name: "Installing…" })).toBeNull();
    expect(within(row).getByRole("button", { name: new RegExp(`Cancel ${vendorLabel(targetVendor)}`) })).toBeVisible();

    // 模拟任务失败：默认收起日志，点 Show log 才展开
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
    // 行下只写一句人话，进程的原始报错放悬停提示
    const failure = await within(row).findByRole("alert");
    expect(failure).toHaveTextContent(/^Install failed$/);
    expect(failure).toHaveAttribute("title", "Download failed: network timeout");
    expect(within(row).queryByTestId("provider-job-log")).toBeNull();

    fireEvent.click(within(row).getByRole("button", { name: /Show log/ }));
    expect(within(row).getByTestId("provider-job-log")).toHaveTextContent("curl: (28) Connection timed out");
    fireEvent.click(within(row).getByRole("button", { name: /Hide log/ }));
    expect(within(row).queryByTestId("provider-job-log")).toBeNull();

    // 点击 Retry 重新安装并成功完成 → 自动联动刷新 /api/models 且停止轮询
    fireEvent.click(within(row).getByRole("button", { name: /Retry/ }));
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
    expect(await within(row).findByRole("button", { name: /Sign in/ })).toBeVisible();
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/models$/)).toHaveLength(1));

    const providerGetCountAfterDone = api.callsTo("GET", /^\/api\/providers$/).length;
    await act(() => vi.advanceTimersByTimeAsync(PROVIDER_ACTIVE_POLL_MS * 3));
    expect(api.callsTo("GET", /^\/api\/providers$/)).toHaveLength(providerGetCountAfterDone);
  });

  it("多设备 Computer 切换至远端 Tokyo：自动走 /d/<tokyo>/api/providers/*，远端默认选中 Device code，也支持 Browser 回环回调粘贴与多子模型商 API Key", async () => {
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    await waitFor(() =>
      expect(api.callsTo("GET", new RegExp(`^/d/${TOKYO_ID}/api/providers$`))).toHaveLength(1),
    );
    const computerSelect = within(panel).getByRole("combobox", { name: "Computer" });
    expect(computerSelect).toHaveTextContent("Tokyo");

    // 1. 远端打开 preferDeviceCodeWhenRemote 的厂商（v2）→ 默认选中 Device code（页内分栏，无嵌套弹窗）
    const v2 = AGENT_VENDORS[2]!;
    await user.click(within(within(panel).getByTestId(`provider-row-${v2}`)).getByRole("button", { name: /Sign in/ }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    let detail = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v2)}` });
    const methodGroup = within(detail).getByRole("tablist", { name: "Sign-in method" });
    expect(within(methodGroup).getByRole("tab", { name: "Device code" })).toHaveAttribute("aria-selected", "true");

    await user.click(within(detail).getByRole("button", { name: "Get device code" }));
    expect(await within(detail).findByTestId("device-user-code")).toHaveTextContent("WXYZ-5678");
    expect(within(detail).getByRole("button", { name: "Open verification page" })).toBeVisible();
    expect(api.callsTo("POST", new RegExp(`^/d/${TOKYO_ID}/api/providers/${v2}/auth/start$`))[0]!.body).toEqual({
      methodId: "device_code",
      remoteHint: true,
    });

    // 2. 切到 Browser 方式 → 远端常驻粘贴回环回调 URL 输入框，粘贴提交后自动完成收起详情栏且底栏无重复 Back
    await user.click(within(methodGroup).getByRole("tab", { name: "Browser" }));
    await user.click(within(detail).getByRole("button", { name: "Open sign-in page" }));
    const pasteInput = await within(detail).findByPlaceholderText("Paste code or redirect URL…");
    await user.type(pasteInput, "http://127.0.0.1:54321/auth/callback?code=ok_code&state=st1");
    expect(within(detail).queryByRole("button", { name: "Back" })).toBeNull();
    await user.click(within(detail).getByRole("button", { name: "Submit" }));
    await waitFor(() =>
      expect(api.callsTo("POST", new RegExp(`^/d/${TOKYO_ID}/api/providers/${v2}/auth/submit$`))).toHaveLength(1),
    );
    await waitFor(() => expect(within(panel).queryByRole("region", { name: `Sign in to ${vendorLabel(v2)}` })).toBeNull());

    // 3. 多子模型商聚合厂商（v3）→ Model provider 下拉切换子目标并保存 API Key
    const v3 = AGENT_VENDORS[3]!;
    await user.click(within(within(panel).getByTestId(`provider-row-${v3}`)).getByRole("button", { name: /Sign in/ }));
    detail = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v3)}` });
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
    await waitFor(() => expect(within(panel).queryByRole("region", { name: `Sign in to ${vendorLabel(v3)}` })).toBeNull());
  });

  it("Account… 管理窗：支持一键 Update 与 Sign out；Windows 缺 Git 时展示临时 Environment 安装框", async () => {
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    const envRegion = await within(panel).findByRole("region", { name: "Environment" });
    expect(within(envRegion).getByText("Git")).toBeVisible();
    await user.click(within(envRegion).getByRole("button", { name: "Install" }));
    expect(api.callsTo("POST", /^\/api\/providers\/environment\/git\/install$/)).toHaveLength(1);

    // 重新渲染测试页内 Account 分栏：无框选中态 + 行内 Sign out 二次确认与取消 + 确认后退出
    api.providersStatus = () => ({ status: 200, body: makeMixedProviders() });
    resetQueryClient();
    const { unmount } = render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    unmount();
    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    const panel2 = await screen.findByRole("tabpanel", { name: "Providers" });
    const v0 = AGENT_VENDORS[0]!;
    const rowBtn = within(within(panel2).getByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ });
    await user.click(rowBtn);
    expect(rowBtn).toHaveAttribute("data-selected", "true");
    expect(rowBtn.className).not.toContain("tile-open");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    const accountPane = await within(panel2).findByRole("region", { name: vendorLabel(v0) });
    expect(within(accountPane).getByText("Account")).toBeVisible();
    expect(within(accountPane).getByText("alice@example.com")).toBeVisible();
    expect(within(accountPane).getByText("CLI version")).toBeVisible();
    expect(within(accountPane).getByRole("button", { name: "Update" })).toBeVisible();
    expect(within(accountPane).getByRole("button", { name: "Switch account" })).toBeVisible();
    expect(within(accountPane).getByRole("button", { name: "Done" })).toBeVisible();
    const signOutTrigger = within(accountPane).getByRole("button", { name: "Sign out" });
    expect(signOutTrigger).toHaveClass("info-action", "info-action-danger");
    expect(signOutTrigger).not.toHaveClass("info-row");
    await user.click(signOutTrigger);
    expect(within(accountPane).getByText(`Sign out of ${vendorLabel(v0)}?`)).toBeVisible();
    await user.click(within(accountPane).getByRole("button", { name: "Cancel" }));
    expect(within(accountPane).queryByText(`Sign out of ${vendorLabel(v0)}?`)).toBeNull();
    expect(api.callsTo("POST", new RegExp(`^/api/providers/${v0}/auth/logout$`))).toHaveLength(0);
    await user.click(within(accountPane).getByRole("button", { name: "Sign out" }));
    await user.click(within(accountPane).getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(api.callsTo("POST", new RegExp(`^/api/providers/${v0}/auth/logout$`))).toHaveLength(1));
    await waitFor(() => expect(within(panel2).queryByRole("region", { name: vendorLabel(v0) })).toBeNull());
  });

  it("桌面首次打开 0 家可用时（守护进程已建好默认 PM）自动弹出 Settings → Providers，并支持从 NewPmDialog 点 Add provider… 跳转", async () => {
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

    render(<App />);
    const tablist = await screen.findByRole("tablist", { name: "Settings categories" });
    expect(within(tablist).getByRole("tab", { name: "Providers" })).toHaveAttribute("aria-selected", "true");
    expect(localStorage.getItem(PROVIDERS_GUIDED_KEY)).toBe("1");

    // 关掉设置弹窗，在单机常驻的本机格子切出工作区，打开 New project manager：0 家可用时自动展开 More settings，厂商下拉末尾带 Add provider…
    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("tablist", { name: "Settings categories" })).toBeNull());

    act(() => FakeWebSocket.last.open());
    await user.click(screen.getByRole("button", { name: "New project manager" }));
    const newPmDialog = await screen.findByRole("dialog", { name: "New project manager" });
    const providerSelect = await within(newPmDialog).findByRole("combobox", { name: "Provider" });
    await user.click(providerSelect);
    await user.click(await screen.findByRole("option", { name: "Add provider…" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New project manager" })).toBeNull());
    const reopenedTablist = await screen.findByRole("tablist", { name: "Settings categories" });
    expect(within(reopenedTablist).getByRole("tab", { name: "Providers" })).toHaveAttribute("aria-selected", "true");
  });

  it("冷启动 availability 为 unknown 且无本地身份摘要时：显示琥珀点 Not signed in 与 Sign in…，绝不假装绿点已登录", async () => {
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    const row = await within(panel).findByTestId(`provider-row-${v0}`);
    expect(row.querySelector("[data-tone='caution']")).not.toBeNull();
    expect(within(row).getByText("Not signed in")).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: `Sign in to ${vendorLabel(v0!)}` })).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: `Account for ${vendorLabel(v0!)}` })).toBeNull();
  });

  it("keeps Show log when an install fails after the executable is already in place", async () => {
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    const row = await within(panel).findByTestId(`provider-row-${v1}`);
    expect(within(row).getByRole("alert")).toHaveTextContent(/^Install failed$/);
    expect(within(row).getByRole("button", { name: `Sign in to ${vendorLabel(v1)}` })).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: new RegExp(`Retry ${vendorLabel(v1)}`) })).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: `Show log for ${vendorLabel(v1)}` }));
    const jobLog = within(row).getByTestId("provider-job-log");
    expect(jobLog).toHaveTextContent("Error during cleanup");
    expect(jobLog.className).toContain("break-words");
    expect(jobLog.className).not.toContain("break-all");
  });

  it("puts each sign-in form inside the panel its method tab controls and renders Account type as an inline select", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    api.providersStatus = () => ({ status: 200, body: makeMixedProviders() });
    api.install();

    render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    const v1 = AGENT_VENDORS[1]!;
    await user.click(within(await within(panel).findByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    const detail = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    const controlled = (tab: HTMLElement) => {
      const target = document.getElementById(tab.getAttribute("aria-controls") ?? "");
      expect(target).toHaveAttribute("role", "tabpanel");
      expect(target).toHaveAttribute("aria-labelledby", tab.id);
      return target!;
    };
    const methods = within(detail).getByRole("tablist", { name: "Sign-in method" });
    const methodPanel = controlled(within(methods).getByRole("tab", { selected: true }));
    expect(within(methodPanel).queryByRole("tablist")).toBeNull();
    const accountType = within(methodPanel).getByRole("combobox", { name: "Account type" });
    expect(accountType).toHaveTextContent("Personal Google");
    await user.click(accountType);
    await user.click(await screen.findByRole("option", { name: "Gemini Enterprise" }));
    expect(accountType).toHaveTextContent("Gemini Enterprise");
    await user.click(within(methods).getByRole("tab", { name: "API key" }));
    expect(within(controlled(within(methods).getByRole("tab", { selected: true }))).getByPlaceholderText("AIza...")).toBeInTheDocument();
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
    const row = await screen.findByTestId(`provider-row-${vendor}`);
    expect(row.querySelector("[data-tone='caution']")).not.toBeNull();
    expect(within(row).getByText("Not signed in")).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: `Account for ${vendorLabel(vendor)}` })).toBeInTheDocument();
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    const v0 = AGENT_VENDORS[0]!;
    await user.click(within(within(panel).getByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ }));
    const accountPane = await within(panel).findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(accountPane).getByRole("button", { name: "Sign out" }));
    await user.click(within(accountPane).getByRole("button", { name: "Sign out" }));

    const alert = await within(accountPane).findByRole("alert");
    expect(alert).toHaveTextContent("Antigravity sign-out failed: Method not found");
    expect(within(panel).getByRole("region", { name: vendorLabel(v0) })).toBeVisible();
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    await user.click(within(within(panel).getByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ }));
    const accountPane = await within(panel).findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(accountPane).getByRole("button", { name: "Sign out" }));
    await user.click(within(accountPane).getByRole("button", { name: "Sign out" }));

    const alert = await within(accountPane).findByRole("alert");
    expect(alert).toHaveTextContent(/still signed in/i);
    expect(within(panel).getByRole("region", { name: vendorLabel(v0) })).toBeVisible();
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    await waitFor(() => expect(api.callsTo("GET", new RegExp(`^/d/${TOKYO_ID}/api/providers$`))).toHaveLength(1));

    await user.click(within(within(panel).getByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    const detail = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(detail).getByRole("button", { name: "Open sign-in page" }));
    expect(openSpy).toHaveBeenCalledExactlyOnceWith(
      "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback",
      "_blank",
      "noopener,noreferrer",
    );

    openSpy.mockClear();
    await user.click(within(detail).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(within(panel).queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull());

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

    await user.click(within(within(panel).getByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    const detail2 = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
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

  it("renders DeviceCodePanel when a browser_oauth flow transitions to waiting_device_code", async () => {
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    await waitFor(() => expect(api.callsTo("GET", new RegExp(`^/d/${TOKYO_ID}/api/providers$`))).toHaveLength(1));

    await user.click(within(within(panel).getByTestId(`provider-row-${v3}`)).getByRole("button", { name: /Sign in/ }));
    const detail = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v3)}` });

    await user.click(within(detail).getByRole("combobox", { name: "Model provider" }));
    await user.click(await screen.findByRole("option", { name: "OpenAI Codex (Configured)" }));
    const methods = within(detail).getByRole("tablist", { name: "Sign-in method" });
    await user.click(within(methods).getByRole("tab", { name: "Browser" }));
    await user.click(within(detail).getByRole("button", { name: "Open sign-in page" }));

    expect(await within(detail).findByTestId("device-user-code")).toHaveTextContent("EXI1-C76YA");
    expect(within(detail).getByRole("button", { name: "Copy code" })).toBeVisible();
    expect(within(detail).getByRole("button", { name: "Open verification page" })).toBeVisible();
    expect(within(detail).queryByPlaceholderText("Paste code or redirect URL…")).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("supports multi-target Add… in header, inline Remove confirmation, Switch account back navigation, and layered Escape", async () => {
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });

    await user.click(within(await within(panel).findByTestId(`provider-row-${v3}`)).getByRole("button", { name: /Account/ }));
    const multiPane = await within(panel).findByRole("region", { name: vendorLabel(v3) });
    const targetsGroup = within(multiPane).getByRole("region", { name: "Model providers" });
    expect(within(targetsGroup).getByText("2 configured")).toBeVisible();
    expect(within(targetsGroup).getByRole("button", { name: "Add…" })).toBeVisible();
    expect(within(multiPane).queryByRole("button", { name: "Switch account" })).toBeNull();

    await user.click(within(targetsGroup).getByRole("button", { name: "Remove DeepSeek" }));
    expect(within(targetsGroup).getByRole("button", { name: "Cancel" })).toBeVisible();
    await user.click(within(targetsGroup).getByRole("button", { name: "Confirm remove DeepSeek" }));
    await waitFor(() =>
      expect(api.callsTo("POST", new RegExp(`^/api/providers/${v3}/auth/logout$`))[0]!.body).toEqual({ targetId: "deepseek" }),
    );
    expect(await within(targetsGroup).findByText("1 configured")).toBeVisible();

    await user.click(within(targetsGroup).getByRole("button", { name: "Add…" }));
    const addPane = await within(panel).findByRole("region", { name: `Add to ${vendorLabel(v3)}` });
    await user.click(within(addPane).getByRole("button", { name: vendorLabel(v3) }));
    expect(await within(panel).findByRole("region", { name: vendorLabel(v3) })).toBeVisible();

    await user.click(within(within(panel).getByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ }));
    const singlePane = await within(panel).findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(singlePane).getByRole("button", { name: "Sign out" }));
    expect(within(singlePane).getByText(`Sign out of ${vendorLabel(v0)}?`)).toBeVisible();

    await user.keyboard("{Escape}");
    expect(within(singlePane).queryByText(`Sign out of ${vendorLabel(v0)}?`)).toBeNull();
    expect(within(panel).getByRole("region", { name: vendorLabel(v0) })).toBeVisible();
    expect(onOpenChange).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(within(panel).queryByRole("region", { name: vendorLabel(v0) })).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("cancels an active owned sign-in flow when clicking the same master row or switching computers", async () => {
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    const rowBtn = within(await within(panel).findByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ });

    await user.click(rowBtn);
    await user.click(within(await within(panel).findByRole("region", { name: vendorLabel(v0) })).getByRole("button", { name: "Switch account" }));
    const signIn = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    await user.click(within(signIn).getByRole("button", { name: "Continue in browser" }));
    await within(signIn).findByPlaceholderText("Paste code or redirect URL…");

    await user.click(rowBtn);
    expect(await within(panel).findByRole("region", { name: vendorLabel(v0) })).toBeVisible();
    await waitFor(() => expect(api.callsTo("POST", new RegExp(`^/api/providers/${v0}/auth/cancel$`))).toHaveLength(1));

    await user.click(within(within(panel).getByRole("region", { name: vendorLabel(v0) })).getByRole("button", { name: "Switch account" }));
    const signIn2 = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    await user.click(within(signIn2).getByRole("button", { name: "Continue in browser" }));
    await within(signIn2).findByPlaceholderText("Paste code or redirect URL…");

    await user.click(within(panel).getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: "Tokyo" }));
    expect(api.callsTo("POST", new RegExp(`^/api/providers/${v0}/auth/cancel$`)).map((c) => c.body)).toEqual([
      { flowId: "flow-cancel-1", onlyIfWaiting: true },
      { flowId: "flow-cancel-2", onlyIfWaiting: true },
    ]);
  });

  it("degrades to full-sheet drill-down below 48rem sheet width, keeps update progress inline, and restores trigger focus on close", async () => {
    class NarrowSheetObserver implements ResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        this.cb([{ target, contentRect: { width: 640 } } as unknown as ResizeObserverEntry], this);
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", NarrowSheetObserver);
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    await user.click(within(await within(panel).findByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ }));

    expect(panel.querySelector("[data-providers-sheet]")).toHaveAttribute("data-layout", "drill");
    expect(within(panel).getByRole("button", { name: "Providers" })).toBeVisible();
    const accountPane = within(panel).getByRole("region", { name: vendorLabel(v0) });
    await user.click(within(accountPane).getByRole("button", { name: "Update" }));
    expect(await within(accountPane).findByText("Updating CLI…")).toBeVisible();
    await user.click(within(accountPane).getByRole("button", { name: "Show log" }));
    expect(within(accountPane).getByTestId("provider-job-log")).toHaveTextContent("Fetching release tarball");

    await user.click(within(panel).getByRole("button", { name: "Providers" }));
    expect(within(panel).queryByRole("region", { name: vendorLabel(v0) })).toBeNull();

    const v1 = AGENT_VENDORS[1]!;
    const v1Btn = within(within(panel).getByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ });
    await user.click(v1Btn);
    expect(within(panel).getByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(within(panel).queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull());
    expect(document.activeElement).toBe(v1Btn);
  });

  it("switches between split and drill-down by the Providers sheet width in rem across interface scales", async () => {
    const resizeSheet = mockSheetResize(800);
    document.documentElement.dataset.uiScale = "sm";
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    api.providersStatus = () => ({ status: 200, body: makeMixedProviders() });
    api.install();

    try {
      render(<SettingsDialogFixture open section="providers" onOpenChange={() => {}} notify={notify} />);
      const panel = await screen.findByRole("tabpanel", { name: "Providers" });
      const sheetEl = panel.querySelector("[data-providers-sheet]")!;
      const v0 = AGENT_VENDORS[0]!;
      await user.click(within(await within(panel).findByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ }));

      expect(sheetEl).toHaveAttribute("data-layout", "split");
      expect(within(panel).getByRole("button", { name: "Done" })).toBeVisible();
      const pane = within(panel).getByRole("region", { name: vendorLabel(v0) });
      await user.click(within(pane).getByRole("button", { name: "Sign out" }));
      const prompt = within(pane).getByText(`Sign out of ${vendorLabel(v0)}?`);

      act(() => {
        document.documentElement.dataset.uiScale = "xl";
      });
      await waitFor(() => expect(sheetEl).toHaveAttribute("data-layout", "drill"));
      expect(within(panel).getByRole("button", { name: "Providers" })).toBeVisible();
      expect(within(panel).getByRole("region", { name: vendorLabel(v0) })).toBe(pane);
      expect(pane).toContainElement(prompt);

      resizeSheet(1004);
      await waitFor(() => expect(sheetEl).toHaveAttribute("data-layout", "split"));
      expect(within(panel).getByRole("button", { name: "Done" })).toBeVisible();
      expect(within(panel).getByRole("region", { name: vendorLabel(v0) })).toBe(pane);
      expect(pane).toContainElement(prompt);
    } finally {
      delete document.documentElement.dataset.uiScale;
    }
  });

  it("preserves Update and the split navigation controls beside long labels", async () => {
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    await user.click(within(await within(panel).findByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ }));
    const accountPane = await within(panel).findByRole("region", { name: vendorLabel(v0) });

    const versionEl = within(accountPane).getByText(longVersion);
    expect(versionEl).toHaveAttribute("title", longVersion);
    expect(versionEl.className).toContain("min-w-0");
    expect(versionEl.className).toContain("truncate");
    expect(versionEl.className).not.toContain("shrink-0");

    const updateBtn = within(accountPane).getByRole("button", { name: "Update" });
    expect(updateBtn.className).toContain("shrink-0");

    await user.click(updateBtn);
    const progressEl = await within(accountPane).findByText("Downloading release archive…");
    const runningRow = progressEl.closest(".info-row")!;
    expect(runningRow.className).toContain("flex-wrap");
    const cancelBtn = within(runningRow as HTMLElement).getByRole("button", { name: "Cancel" });
    expect(cancelBtn.parentElement!.className).toContain("ml-auto");
    expect(cancelBtn.parentElement!.className).toContain("shrink-0");
    expect(within(runningRow as HTMLElement).getByRole("button", { name: "Show log" })).toBeVisible();

    await user.click(within(accountPane).getByRole("button", { name: "Switch account" }));
    const signInPane = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    const backBtn = within(signInPane).getByRole("button", { name: vendorLabel(v0) });
    const titleHeading = within(signInPane).getByRole("heading", { name: "Sign in" });
    const doneBtn = within(signInPane).getByRole("button", { name: "Done" });
    expect(backBtn).toHaveClass("size-8", "shrink-0");
    expect(backBtn).not.toHaveAttribute("title");
    expect(titleHeading).toHaveClass("type-page-title", "truncate");
    expect(doneBtn.className).toContain("shrink-0");
  });

  it("ignores stale async sign-out, target-remove, API key, OAuth submit, and OAuth start completions after switching providers or computers", async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });

    await user.click(within(await within(panel).findByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ }));
    let pane = await within(panel).findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(pane).getByRole("button", { name: "Sign out" }));
    await user.click(within(pane).getByRole("button", { name: "Sign out" }));
    await user.click(within(within(panel).getByTestId(`provider-row-${v2}`)).getByRole("button", { name: /Account/ }));
    expect(await within(panel).findByRole("region", { name: vendorLabel(v2) })).toBeVisible();
    await act(async () => {
      logoutGate1.resolve({
        status: 200,
        body: { ...statusByDevice[""]!.providers.find((p) => p.vendor === v0)!, availability: "signed_out", accountSummary: null, canSignOut: false },
      });
      await logoutGate1.promise;
    });
    expect(within(panel).getByRole("region", { name: vendorLabel(v2) })).toBeVisible();

    await user.click(within(within(panel).getByTestId(`provider-row-${v3}`)).getByRole("button", { name: /Account/ }));
    pane = await within(panel).findByRole("region", { name: vendorLabel(v3) });
    await user.click(within(pane).getByRole("button", { name: "Remove DeepSeek" }));
    await user.click(within(pane).getByRole("button", { name: "Confirm remove DeepSeek" }));
    await user.click(within(within(panel).getByTestId(`provider-row-${v2}`)).getByRole("button", { name: /Account/ }));
    expect(await within(panel).findByRole("region", { name: vendorLabel(v2) })).toBeVisible();
    await act(async () => {
      removeTargetGate.resolve({
        status: 200,
        body: { ...statusByDevice[""]!.providers.find((p) => p.vendor === v3)!, availability: "signed_out", accountSummary: null, canSignOut: false },
      });
      await removeTargetGate.promise;
    });
    expect(within(panel).getByRole("region", { name: vendorLabel(v2) })).toBeVisible();

    await user.click(within(within(panel).getByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    let signInPane = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(signInPane).getByRole("tab", { name: "API key" }));
    await user.type(within(signInPane).getByPlaceholderText("AIza..."), "AIza-test");
    await user.click(within(signInPane).getByRole("button", { name: "Save" }));
    await user.click(within(within(panel).getByTestId(`provider-row-${v2}`)).getByRole("button", { name: /Account/ }));
    expect(await within(panel).findByRole("region", { name: vendorLabel(v2) })).toBeVisible();
    await act(async () => {
      apiKeyGate.resolve({
        status: 200,
        body: { ...statusByDevice[""]!.providers.find((p) => p.vendor === v1)!, availability: "available", accountSummary: "API key", canSignOut: true },
      });
      await apiKeyGate.promise;
    });
    expect(within(panel).getByRole("region", { name: vendorLabel(v2) })).toBeVisible();

    await user.click(within(within(panel).getByRole("region", { name: vendorLabel(v2) })).getByRole("button", { name: "Switch account" }));
    signInPane = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v2)}` });
    await user.click(within(signInPane).getByRole("tab", { name: "API key" }));
    await user.type(within(signInPane).getByPlaceholderText("sk-..."), "sk-switch");
    await user.click(within(signInPane).getByRole("button", { name: "Save" }));
    await user.click(within(within(panel).getByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Sign in/ }));
    expect(await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` })).toBeVisible();
    await act(async () => {
      switchApiKeyGate.resolve({
        status: 200,
        body: { ...statusByDevice[""]!.providers.find((p) => p.vendor === v2)!, availability: "available", accountSummary: "switched", canSignOut: true },
      });
      await switchApiKeyGate.promise;
    });
    expect(within(panel).getByRole("region", { name: `Sign in to ${vendorLabel(v0)}` })).toBeVisible();

    signInPane = within(panel).getByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    await user.click(within(signInPane).getByRole("button", { name: "Continue in browser" }));
    const paste = await within(signInPane).findByPlaceholderText("Paste code or redirect URL…");
    await user.type(paste, "auth-code-123");
    await user.click(within(signInPane).getByRole("button", { name: "Submit" }));
    await user.click(within(within(panel).getByTestId(`provider-row-${v2}`)).getByRole("button", { name: /Account/ }));
    expect(await within(panel).findByRole("region", { name: vendorLabel(v2) })).toBeVisible();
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
    expect(within(panel).getByRole("region", { name: vendorLabel(v2) })).toBeVisible();

    await user.click(within(within(panel).getByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ }));
    await user.click(within(within(panel).getByRole("region", { name: vendorLabel(v0) })).getByRole("button", { name: "Switch account" }));
    signInPane = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    await user.click(within(signInPane).getByRole("button", { name: "Continue in browser" }));
    await user.click(within(within(panel).getByTestId(`provider-row-${v2}`)).getByRole("button", { name: /Account/ }));
    expect(await within(panel).findByRole("region", { name: vendorLabel(v2) })).toBeVisible();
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
    expect(within(panel).getByRole("region", { name: vendorLabel(v2) })).toBeVisible();

    openSpy.mockClear();
    await user.click(within(within(panel).getByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ }));
    await user.click(within(within(panel).getByRole("region", { name: vendorLabel(v0) })).getByRole("button", { name: "Switch account" }));
    signInPane = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    await user.click(within(signInPane).getByRole("button", { name: "Continue in browser" }));
    await user.click(within(within(panel).getByTestId(`provider-row-${v2}`)).getByRole("button", { name: /Account/ }));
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
    expect(within(panel).getByRole("region", { name: vendorLabel(v2) })).toBeVisible();

    pane = within(panel).getByRole("region", { name: vendorLabel(v2) });
    await user.click(within(pane).getByRole("button", { name: "Sign out" }));
    await user.click(within(pane).getByRole("button", { name: "Sign out" }));
    await user.click(within(panel).getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: "Tokyo" }));
    await user.click(within(await within(panel).findByTestId(`provider-row-${v2}`)).getByRole("button", { name: /Account/ }));
    expect(await within(panel).findByRole("region", { name: vendorLabel(v2) })).toBeVisible();
    await act(async () => {
      crossDeviceLogoutGate.resolve({
        status: 200,
        body: { ...statusByDevice[""]!.providers.find((p) => p.vendor === v2)!, availability: "signed_out", accountSummary: null, canSignOut: false },
      });
      await crossDeviceLogoutGate.promise;
    });
    expect(within(panel).getByRole("region", { name: vendorLabel(v2) })).toBeVisible();
  });

  it("cancels in-flight and active OAuth flows without opening the browser after leaving Providers or closing Settings", async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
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
      const panel = await screen.findByRole("tabpanel", { name: "Providers" });
      await user.click(within(await within(panel).findByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
      const detail = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
      await user.click(within(detail).getByRole("button", { name: "Continue in browser" }));
      return { panel, detail };
    };
    const cancelBodies = () =>
      api.callsTo("POST", new RegExp(`^/api/providers/${v1}/auth/cancel$`)).map((call) => call.body);

    await startBrowserSignIn();
    await user.click(screen.getByRole("tab", { name: "General" }));
    await screen.findByRole("tabpanel", { name: "General" });
    await act(async () => {
      gates[0]!.resolve({ status: 200, body: makeFlowItem("flow-leave-tab", "https://example.test/leave-tab") });
      await gates[0]!.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelBodies()).toContainEqual({ flowId: "flow-leave-tab", onlyIfWaiting: true }));

    await user.click(screen.getByRole("tab", { name: "Providers" }));
    const { panel: panel2 } = await startBrowserSignIn();
    await user.click(within(panel2).getByRole("button", { name: "Close" }));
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
    await user.click(screen.getByRole("tab", { name: "General" }));
    await user.click(screen.getByRole("tab", { name: "Providers" }));
    await screen.findByRole("tabpanel", { name: "Providers" });
    await act(async () => {
      gates[3]!.resolve({ status: 200, body: makeFlowItem("flow-reopen", "https://example.test/reopen") });
      await gates[3]!.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelBodies()).toContainEqual({ flowId: "flow-reopen", onlyIfWaiting: true }));

    const { detail: detail5 } = await startBrowserSignIn();
    await user.click(within(detail5).getByRole("tab", { name: "API key" }));
    await act(async () => {
      gates[4]!.resolve({ status: 200, body: makeFlowItem("flow-method-switch", "https://example.test/method-switch") });
      await gates[4]!.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelBodies()).toContainEqual({ flowId: "flow-method-switch", onlyIfWaiting: true }));

    await user.click(within(detail5).getByRole("tab", { name: "Google Account" }));
    await user.click(within(detail5).getByRole("button", { name: "Continue in browser" }));
    await within(detail5).findByPlaceholderText("Paste code or redirect URL…");
    expect(openSpy).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("tab", { name: "General" }));
    await waitFor(() => expect(cancelBodies()).toContainEqual({ flowId: "flow-active-leave", onlyIfWaiting: true }));
  });

  it("cancels abandoned in-flight OAuth starts after closing or stepping back and reopening the same provider", async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    const cancelBodiesFor = (vendor: (typeof AGENT_VENDORS)[number]) =>
      api.callsTo("POST", new RegExp(`^/api/providers/${vendor}/auth/cancel$`)).map((call) => call.body);

    const openV1SignIn = async () => {
      await user.click(within(await within(panel).findByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
      return within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    };

    const first = await openV1SignIn();
    await user.click(within(first).getByRole("button", { name: "Continue in browser" }));
    await user.click(within(first).getByRole("button", { name: "Done" }));
    const reopenedApiKey = await openV1SignIn();
    await user.click(within(reopenedApiKey).getByRole("tab", { name: "API key" }));
    await act(async () => {
      gateDirectApiKey.resolve({
        status: 200,
        body: makeFlowItem(v1, "flow-direct-reopen-apikey", "waiting_browser", "https://example.test/stale-direct-apikey"),
      });
      await gateDirectApiKey.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelBodiesFor(v1)).toContainEqual({ flowId: "flow-direct-reopen-apikey", onlyIfWaiting: true }));
    expect(within(reopenedApiKey).getByRole("tab", { name: "API key" })).toHaveAttribute("aria-selected", "true");

    await user.click(within(reopenedApiKey).getByRole("button", { name: "Done" }));
    const second = await openV1SignIn();
    await user.click(within(second).getByRole("button", { name: "Continue in browser" }));
    await user.click(within(second).getByRole("button", { name: "Done" }));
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
    await user.click(within(panel).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(within(panel).queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull());

    openSpy.mockClear();
    await user.click(within(await within(panel).findByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ }));
    const accountPane = await within(panel).findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(accountPane).getByRole("button", { name: "Switch account" }));
    const switchPane1 = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    await user.click(within(switchPane1).getByRole("button", { name: "Continue in browser" }));
    await user.click(within(switchPane1).getByRole("button", { name: vendorLabel(v0) }));
    const accountAgain = await within(panel).findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(accountAgain).getByRole("button", { name: "Switch account" }));
    const switchPane2 = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` });
    await user.click(within(switchPane2).getByRole("tab", { name: "API key" }));
    await act(async () => {
      gateSwitchAccount.resolve({
        status: 200,
        body: makeFlowItem(v0, "flow-switch-back-reopen", "waiting_browser", "https://example.test/stale-switch"),
      });
      await gateSwitchAccount.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(cancelBodiesFor(v0)).toContainEqual({ flowId: "flow-switch-back-reopen", onlyIfWaiting: true }));
    expect(within(switchPane2).getByRole("tab", { name: "API key" })).toHaveAttribute("aria-selected", "true");

    const stale = deferred<{ status: number; body: ProviderStatusItem }>();
    api.providerAuthStart = () => stale.promise;
    await user.click(within(switchPane2).getByRole("tab", { name: "Browser" }));
    await user.click(within(switchPane2).getByRole("button", { name: "Continue in browser" }));
    await user.click(within(switchPane2).getByRole("button", { name: vendorLabel(v0) }));
    await user.click(await within(panel).findByRole("button", { name: "Switch account" }));
    const fresh = makeFlowItem(v0, "replacement", "waiting_browser", null);
    status = { ...status, providers: status.providers.map((p) => p.vendor === v0 ? { ...fresh, authFlow: { ...fresh.authFlow!, phase: "verifying" } } : p) };
    await user.click(within(panel).getByRole("button", { name: "Refresh" }));
    expect(await within(panel).findByText("Verifying…")).toBeVisible();
    api.providerAuthCancel = () => ({ status: 404, body: { error: "Active sign-in session not found" } });
    await act(async () => {
      stale.resolve({ status: 200, body: makeFlowItem(v0, "replaced", "waiting_browser", null) });
    });
    await waitFor(() => expect(cancelBodiesFor(v0)).toContainEqual({ flowId: "replaced", onlyIfWaiting: true }));
    expect(within(panel).getByText("Verifying…")).toBeVisible();
  });

  it("cancels abandoned in-flight OAuth starts across vendor or computer round-trips and ignores stale completions on reopened sheets", async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    const localCancelBodies = () =>
      api.callsTo("POST", new RegExp(`^/api/providers/${v1}/auth/cancel$`)).map((call) => call.body);

    await user.click(within(await within(panel).findByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    const v1Pane = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(v1Pane).getByRole("button", { name: "Continue in browser" }));
    await user.click(within(within(panel).getByTestId(`provider-row-${v2}`)).getByRole("button", { name: /Sign in/ }));
    expect(await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v2)}` })).toBeVisible();
    await user.click(within(within(panel).getByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    const v1Reopened = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(v1Reopened).getByRole("tab", { name: "API key" }));
    await act(async () => {
      gateVendorRoundTrip.resolve({
        status: 200,
        body: makeFlowItem("flow-vendor-roundtrip", "https://example.test/stale-vendor-roundtrip"),
      });
      await gateVendorRoundTrip.promise;
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(localCancelBodies()).toContainEqual({ flowId: "flow-vendor-roundtrip", onlyIfWaiting: true }));

    await user.click(within(v1Reopened).getByRole("tab", { name: "Google Account" }));
    await user.click(within(v1Reopened).getByRole("button", { name: "Continue in browser" }));
    await user.click(within(panel).getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: "Tokyo" }));
    await waitFor(() => expect(within(panel).queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull());
    await user.click(within(panel).getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: "This computer" }));
    expect(within(panel).queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull();
    await user.click(within(within(panel).getByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    const v1AfterComputer = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(v1AfterComputer).getByRole("tab", { name: "API key" }));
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
    await user.click(within(v1AfterComputer).getByRole("button", { name: "Done" }));
    await user.click(within(within(panel).getByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    expect(await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeVisible();
    await act(async () => {
      gateStaleApiKey.resolve({
        status: 200,
        body: { ...statusByDevice[""]!.providers.find((p) => p.vendor === v1)!, availability: "available", accountSummary: "API key", canSignOut: true },
      });
      await gateStaleApiKey.promise;
    });
    expect(within(panel).getByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeVisible();

    await user.click(within(within(panel).getByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ }));
    const v0Account = await within(panel).findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(v0Account).getByRole("button", { name: "Sign out" }));
    await user.click(within(v0Account).getByRole("button", { name: "Sign out" }));
    await user.click(within(v0Account).getByRole("button", { name: "Done" }));
    await user.click(within(within(panel).getByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ }));
    expect(await within(panel).findByRole("region", { name: vendorLabel(v0) })).toBeVisible();
    await act(async () => {
      gateStaleLogout.resolve({
        status: 200,
        body: { ...statusByDevice[""]!.providers.find((p) => p.vendor === v0)!, availability: "signed_out", accountSummary: null, canSignOut: false },
      });
      await gateStaleLogout.promise;
    });
    expect(within(panel).getByRole("region", { name: vendorLabel(v0) })).toBeVisible();

    await user.click(within(within(panel).getByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Account/ }));
    await user.click(within(await within(panel).findByRole("region", { name: vendorLabel(v1) })).getByRole("button", { name: "Switch account" }));
    const v1BeforeSwitch = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(v1BeforeSwitch).getByRole("button", { name: "Continue in browser" }));
    await user.click(within(within(panel).getByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Sign in/ }));
    expect(await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v0)}` })).toBeVisible();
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

  it("P1-1: Device code tab primary button says Get device code initially and after cancelling", async () => {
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    await user.click(within(await within(panel).findByTestId(`provider-row-${v2}`)).getByRole("button", { name: /Sign in/ }));
    const detail = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v2)}` });

    await user.click(within(detail).getByRole("tab", { name: "Device code" }));
    expect(within(detail).getByRole("button", { name: "Get device code" })).toBeVisible();
    expect(within(detail).queryByRole("button", { name: "Continue in browser" })).toBeNull();

    await user.click(within(detail).getByRole("button", { name: "Get device code" }));
    expect(await within(detail).findByTestId("device-user-code")).toBeVisible();
    await user.click(within(detail).getByRole("button", { name: "Cancel" }));
    expect(await within(detail).findByRole("button", { name: "Get device code" })).toBeVisible();
    expect(within(detail).queryByRole("button", { name: "Continue in browser" })).toBeNull();
  });

  it("P1-5: narrow desktop left-nav Providers click resets drill-down and cancels active sign-in", async () => {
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
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-providers-sheet")) {
        return { width: 680, height: 700, top: 0, left: 0, bottom: 700, right: 680, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return { width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });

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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    await user.click(within(await within(panel).findByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    const signInDetail = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(signInDetail).getByRole("button", { name: "Continue in browser" }));
    expect(await within(signInDetail).findByPlaceholderText("Paste code or redirect URL…")).toBeVisible();

    await user.click(screen.getByRole("tab", { name: "Providers" }));
    await waitFor(() => expect(within(panel).queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull());
    await waitFor(() => expect(api.callsTo("POST", new RegExp(`^/api/providers/${v1}/auth/cancel$`))).toHaveLength(1));

    await user.click(screen.getByRole("tab", { name: "Computers" }));
    expect(await screen.findByRole("tabpanel", { name: "Computers" })).toBeVisible();

    const providersTab = screen.getByRole("tab", { name: "Providers" });
    fireEvent.mouseDown(providersTab);
    fireEvent.mouseUp(document.body);
    const providersAgain = await screen.findByRole("tabpanel", { name: "Providers" });
    expect(await within(providersAgain).findByTestId(`provider-row-${v1}`)).toBeVisible();

    await user.click(within(within(providersAgain).getByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    expect(await within(providersAgain).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeVisible();
    fireEvent.click(providersTab);
    await waitFor(() => expect(within(providersAgain).queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull());
  });

  it("blind-r2 P1-5: preserves open Provider detail, Computers rename and custom Relay across Settings tab switches, and clears them when Settings closes", async () => {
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
    const providersPanel = await screen.findByRole("tabpanel", { name: "Providers" });
    await user.click(within(await within(providersPanel).findByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ }));
    expect(await within(providersPanel).findByRole("region", { name: vendorLabel(v0) })).toBeVisible();

    await user.click(screen.getByRole("tab", { name: "Computers" }));
    const computersPanel = await screen.findByRole("tabpanel", { name: "Computers" });
    await user.click(await within(computersPanel).findByRole("button", { name: "Relay…" }));
    await user.type(within(computersPanel).getByLabelText("Relay URL"), "https://relay.draft.test");
    await user.click(within(computersPanel).getByRole("button", { name: `Rename ${macInfo.name}` }));
    const renameInput = within(computersPanel).getByRole("textbox", { name: "Device name" });
    await user.clear(renameInput);
    await user.type(renameInput, "Studio MacBook");

    await user.click(screen.getByRole("tab", { name: "Providers" }));
    const providersBack = await screen.findByRole("tabpanel", { name: "Providers" });
    expect(await within(providersBack).findByRole("region", { name: vendorLabel(v0) })).toBeVisible();

    await user.click(screen.getByRole("tab", { name: "Computers" }));
    const computersBack = await screen.findByRole("tabpanel", { name: "Computers" });
    expect(within(computersBack).getByRole("textbox", { name: "Device name" })).toHaveValue("Studio MacBook");
    expect(within(computersBack).getByLabelText("Relay URL")).toHaveValue("https://relay.draft.test");

    act(() => setDialogOpen(false));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    act(() => setDialogOpen(true));

    await user.click(await screen.findByRole("tab", { name: "Providers" }));
    const providersFresh = await screen.findByRole("tabpanel", { name: "Providers" });
    expect(within(providersFresh).queryByRole("region", { name: vendorLabel(v0) })).toBeNull();

    await user.click(screen.getByRole("tab", { name: "Computers" }));
    const computersFresh = await screen.findByRole("tabpanel", { name: "Computers" });
    expect(within(computersFresh).queryByRole("textbox", { name: "Device name" })).toBeNull();
    expect(within(computersFresh).queryByLabelText("Relay URL")).toBeNull();
  });

  it("keeps drill navigation compact, labels sign-in tabs and wraps narrow provider and computer rows", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot({}));
    const v2 = AGENT_VENDORS[2]!;
    api.providersStatus = () => ({ status: 200, body: makeMixedProviders() });
    api.install();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-providers-sheet")) {
        return { width: 300, height: 700, top: 0, left: 0, bottom: 700, right: 300, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return { width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });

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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    const row = await within(panel).findByTestId(`provider-row-${v2}`);
    const rowTrigger = within(row).getByRole("button", { name: /Sign in/ });
    expect(rowTrigger.className.split(/\s+/)).toContain("provider-item-row");
    expect(rowTrigger.querySelector(".provider-item-lead")).not.toBeNull();
    expect(rowTrigger.querySelector(".provider-item-val")).not.toBeNull();
    expect(rowTrigger.querySelector(".provider-item-end")).not.toBeNull();

    await user.click(rowTrigger);
    const header = panel.querySelector("header") as HTMLElement;
    expect(header.className.split(/\s+/)).toContain("settings-topbar");
    const backBtn = within(header).getByRole("button", { name: "Providers" });
    expect(backBtn).toHaveAttribute("aria-label", "Providers");
    expect(backBtn).not.toHaveAttribute("title");
    expect(backBtn).toHaveClass("size-8");
    expect(header).toHaveTextContent(`Sign in to ${vendorLabel(v2)}`);
    expect(header).not.toHaveTextContent("Providers");

    const methods = within(panel).getByRole("tablist", { name: "Sign-in method" });
    expect(methods.closest('[data-slot="settings-row"]')).toHaveTextContent("Sign-in method");
    for (const tab of within(methods).getAllByRole("tab")) {
      expect(tab).not.toHaveAttribute("title");
      expect(tab.className.split(/\s+/)).toEqual(expect.arrayContaining(["shrink-0", "whitespace-nowrap"]));
      expect(tab.querySelector(".truncate")).toBeNull();
    }

    await user.click(screen.getByRole("tab", { name: "Computers" }));
    const computersPanel = await screen.findByRole("tabpanel", { name: "Computers" });
    await user.click(within(computersPanel).getByRole("button", { name: `Rename ${macInfo.name}` }));
    const renameInput = within(computersPanel).getByRole("textbox", { name: "Device name" });
    const renameRow = renameInput.parentElement as HTMLElement;
    expect(renameRow.className.split(/\s+/)).toContain("flex-wrap");
    expect(renameInput.className.split(/\s+/)).toEqual(expect.arrayContaining(["basis-48", "grow", "min-w-0", "max-w-full"]));
    const cancelBtn = within(renameRow).getByRole("button", { name: "Cancel" });
    const saveBtn = within(renameRow).getByRole("button", { name: "Save" });
    expect(cancelBtn.compareDocumentPosition(saveBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });

    await user.click(within(await within(panel).findByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    const detail = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(detail).getByRole("tab", { name: "API key" }));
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

    await user.click(within(panel).getByRole("combobox", { name: "Computer" }));
    await user.click(await screen.findByRole("option", { name: "Tokyo" }));
    const computerAlert = await within(panel).findByRole("alert");
    expect(computerAlert).toHaveTextContent(/Computer not found/i);
    expect(computerAlert.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("P2-1 & P2-5 & zero middle dot: Pi Add defaults to first unconfigured target with Add title, Remove confirm puts Remove left of Cancel, and strips U+00B7 in accountSummary", async () => {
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });

    const v0Row = await within(panel).findByTestId(`provider-row-${v0}`);
    expect(v0Row.textContent).toContain("alex.chen@acme-studio.dev");
    expect(v0Row.textContent).toContain("Max");
    expect(v0Row.textContent).not.toContain("\u00b7");
    await user.click(within(v0Row).getByRole("button", { name: /Account/ }));
    const v0Pane = await within(panel).findByRole("region", { name: vendorLabel(v0) });
    expect(v0Pane.textContent).toContain("alex.chen@acme-studio.dev");
    expect(v0Pane.textContent).toContain("Max");
    expect(v0Pane.textContent).not.toContain("\u00b7");
    for (const el of v0Pane.querySelectorAll("[title]")) {
      expect(el.getAttribute("title")).not.toContain("\u00b7");
    }

    await user.click(within(within(panel).getByTestId(`provider-row-${v3}`)).getByRole("button", { name: /Account/ }));
    const multiPane = await within(panel).findByRole("region", { name: vendorLabel(v3) });
    const targetsGroup = within(multiPane).getByRole("region", { name: "Model providers" });

    await user.click(within(targetsGroup).getByRole("button", { name: "Remove DeepSeek" }));
    const confirmRemove = within(targetsGroup).getByRole("button", { name: "Confirm remove DeepSeek" });
    const cancelRemove = within(targetsGroup).getByRole("button", { name: "Cancel" });
    expect(confirmRemove.compareDocumentPosition(cancelRemove) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await user.click(within(targetsGroup).getByRole("button", { name: "Add…" }));
    const addPane = await within(panel).findByRole("region", { name: `Add to ${vendorLabel(v3)}` });
    expect(within(addPane).getByRole("heading", { name: "Add" })).toBeVisible();
    expect(within(addPane).queryByRole("heading", { name: "Sign in" })).toBeNull();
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    await user.click(within(await within(panel).findByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    const detail = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(detail).getByRole("button", { name: "Continue in browser" }));
    expect(await within(detail).findByPlaceholderText("Paste code or redirect URL…")).toBeVisible();
    expect(openSpy).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("tab", { name: "Computers" }));
    expect(await screen.findByRole("tabpanel", { name: "Computers" })).toBeVisible();
    await waitFor(() => expect(api.callsTo("POST", new RegExp(`^/api/providers/${v1}/auth/cancel$`))).toHaveLength(1));

    await user.click(screen.getByRole("tab", { name: "Providers" }));
    const panelBack = await screen.findByRole("tabpanel", { name: "Providers" });
    const detailBack = await within(panelBack).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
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

  it("in-flight OAuth cancelAuth never triggers a second window.open after Done and immediate reopen, and stale cancel does not clobber a newer flow", async () => {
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    await user.click(within(await within(panel).findByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    const detail = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(detail).getByRole("button", { name: "Continue in browser" }));
    expect(await within(detail).findByPlaceholderText("Paste code or redirect URL…")).toBeVisible();
    expect(openSpy).toHaveBeenCalledTimes(1);

    await user.click(within(detail).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(api.callsTo("POST", new RegExp(`^/api/providers/${v1}/auth/cancel$`))).toHaveLength(1));

    await user.click(within(within(panel).getByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    const reopened = await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(within(reopened).getByRole("button", { name: "Cancel" })).toBeEnabled();
    const staleCleared: ProviderStatusItem = { ...mixed.providers.find((p) => p.vendor === v1)!, authFlow: null };
    mixed = { ...mixed, providers: mixed.providers.map((p) => (p.vendor === v1 ? staleCleared : p)) };
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await within(reopened).findByRole("button", { name: "Continue in browser" })).toBeVisible();

    await user.click(within(reopened).getByRole("button", { name: "Continue in browser" }));
    expect(await within(reopened).findByPlaceholderText("Paste code or redirect URL…")).toBeVisible();
    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(openSpy).toHaveBeenLastCalledWith("https://example.test/oauth-2", "_blank", "noopener,noreferrer");

    await act(async () => {
      gateCancel.resolve({ status: 200, body: staleCleared });
      await gateCancel.promise;
    });
    expect(within(reopened).getByPlaceholderText("Paste code or redirect URL…")).toBeVisible();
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
    const panel = await screen.findByRole("tabpanel", { name: "Providers" });
    await user.click(within(await within(panel).findByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Sign in/ }));
    expect(await within(panel).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeVisible();

    await user.click(screen.getByRole("tab", { name: "Computers" }));
    expect(await screen.findByRole("tabpanel", { name: "Computers" })).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Providers" }));
    const panelAfterSignInRemount = await screen.findByRole("tabpanel", { name: "Providers" });
    const signInDetail = await within(panelAfterSignInRemount).findByRole("region", { name: `Sign in to ${vendorLabel(v1)}` });
    await user.click(within(signInDetail).getByRole("tab", { name: "API key" }));
    await user.type(within(signInDetail).getByPlaceholderText("AIza..."), "AIza-ok");
    await user.click(within(signInDetail).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(within(panelAfterSignInRemount).queryByRole("region", { name: `Sign in to ${vendorLabel(v1)}` })).toBeNull());
    const v1Button = within(within(panelAfterSignInRemount).getByTestId(`provider-row-${v1}`)).getByRole("button", { name: /Account/ });
    expect(document.activeElement).toBe(v1Button);

    await user.click(within(within(panelAfterSignInRemount).getByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Account/ }));
    expect(await within(panelAfterSignInRemount).findByRole("region", { name: vendorLabel(v0) })).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Computers" }));
    expect(await screen.findByRole("tabpanel", { name: "Computers" })).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Providers" }));
    const panelAfterAccountRemount = await screen.findByRole("tabpanel", { name: "Providers" });
    const accountDetail = await within(panelAfterAccountRemount).findByRole("region", { name: vendorLabel(v0) });
    await user.click(within(accountDetail).getByRole("button", { name: "Sign out" }));
    await user.click(within(accountDetail).getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(within(panelAfterAccountRemount).queryByRole("region", { name: vendorLabel(v0) })).toBeNull());
    const v0Button = within(within(panelAfterAccountRemount).getByTestId(`provider-row-${v0}`)).getByRole("button", { name: /Sign in/ });
    expect(document.activeElement).toBe(v0Button);
  });
});
