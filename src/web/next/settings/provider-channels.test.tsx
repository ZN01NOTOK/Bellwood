import { vendorLabel } from "../../../shared/index.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import type { FeishuStatusView } from "../../../shared/feishu.ts";
import { localClient } from "../../client.ts";
import type { DeviceRead } from "../../devices.ts";
import { DeviceReadsProvider } from "../../read-view.ts";
import { FakeApi, makeSnapshot } from "../../test-utils.ts";
import { ChannelsPage } from "./ChannelsPage.tsx";
import { ProvidersPage } from "./ProvidersPage.tsx";

const link = (writable: boolean) => new Map<string, DeviceRead>([["", { writable, status: writable ? "online" : "offline", lastOnlineAt: null }]]);
const reads = createStore(() => link(true));
const qc = new QueryClient();
const wrapper = ({ children }: { children: React.ReactNode }) =>
  <QueryClientProvider client={qc}><DeviceReadsProvider value={reads}>{children}</DeviceReadsProvider></QueryClientProvider>;
const providers = <ProvidersPage device="" computers={[]} escape={{ current: null }} onClose={() => {}} />;
const channels = <ChannelsPage computers={[]} onClose={() => {}} />;
const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));

afterEach(() => {
  vi.restoreAllMocks();
  qc.clear();
  reads.setState(link(true), true);
});

it("cancels a sign-in on leaving Providers and ignores a late browser URL", async () => {
  const api = new FakeApi(makeSnapshot({}));
  const start = api.providerAuthStart;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  api.providerAuthStart = vi.fn(async (...args: Parameters<typeof start>) => {
    await pending;
    return start(...args);
  });
  api.providerAuthCancel = vi.fn(api.providerAuthCancel);
  api.install();
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const first = render(providers, { wrapper });
  await press(vendorLabel("claude"));
  await press("Switch account");
  await press("Continue in browser");
  await waitFor(() => expect(api.providerAuthStart).toHaveBeenCalledOnce());
  first.unmount();
  release();
  await waitFor(() => expect(api.providerAuthCancel).toHaveBeenCalledOnce());
  expect(open).not.toHaveBeenCalled();
});

it("keeps the account after going offline and blocks a second update", async () => {
  const api = new FakeApi(makeSnapshot({}));
  api.providerUpdate = vi.fn(async () => { throw new Error("Try again"); });
  api.install();
  render(providers, { wrapper });
  await press(vendorLabel("claude"));
  await press("Update");
  await waitFor(() => expect(api.providerUpdate).toHaveBeenCalledOnce());
  act(() => reads.setState(link(false), true));
  await screen.findByText("Computer offline");
  expect(screen.getByText("Account")).toBeVisible();
  await press("Update");
  expect(api.providerUpdate).toHaveBeenCalledOnce();
});

it("never renders an expired QR and replaces it once", async () => {
  let status: FeishuStatusView = {
    state: "registering", brand: null, appId: null, botName: null, ownerName: null, ownerOpenId: null, missing: [], lastError: null,
    chats: [], registration: { url: "https://example.test/old", expiresAt: Date.now() - 1 },
  };
  vi.spyOn(localClient, "fetchFeishuStatus").mockImplementation(async () => status);
  const renew = vi.spyOn(localClient, "postFeishuRegistration").mockImplementation(async () => {
    expect(screen.queryByRole("img", { name: "Feishu registration QR code" })).toBeNull();
    status = { ...status, registration: { url: "https://example.test/new", expiresAt: Date.now() + 60000 } };
    return status;
  });
  render(channels, { wrapper });
  await screen.findByRole("img", { name: "Feishu registration QR code" });
  expect(renew).toHaveBeenCalledOnce();
});

it("replaces a code that expired away from Channels even if the server already cleared it", async () => {
  const empty: FeishuStatusView = {
    state: "unconfigured", brand: null, appId: null, botName: null, ownerName: null, ownerOpenId: null, missing: [], lastError: null,
    chats: [], registration: null,
  };
  let now = Date.now();
  const old = { ...empty, state: "registering", registration: { url: "https://example.test/old", expiresAt: now + 60000 } } as const;
  const fresh = { ...old, registration: { url: "https://example.test/new", expiresAt: now + 180000 } };
  vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValueOnce(old).mockResolvedValueOnce(empty).mockResolvedValue(fresh);
  const renew = vi.spyOn(localClient, "postFeishuRegistration").mockResolvedValue(fresh);
  const first = render(channels, { wrapper });
  await screen.findByRole("img", { name: "Feishu registration QR code" });
  first.unmount();
  now += 90000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  render(channels, { wrapper });
  expect(screen.queryByRole("img", { name: "Feishu registration QR code" })).toBeNull();
  await screen.findByRole("img", { name: "Feishu registration QR code" });
  expect(renew).toHaveBeenCalledOnce();
});
