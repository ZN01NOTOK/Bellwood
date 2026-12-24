import { type ProvidersStatusResponse, type ProviderStatusItem, vendorLabel } from "../../../shared/index.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

const working = (kind: "install" | "update", progressLine: string | null, phase: "running" | "failed" = "running") => ({
  jobId: "j1", kind, phase, progressLine, error: phase === "failed" ? "No space left" : null, logTail: "", startedAt: 1, finishedAt: phase === "failed" ? 2 : null,
});
const withJobs = (change: (status: ProvidersStatusResponse) => ProvidersStatusResponse) => {
  qc.clear();
  const api = new FakeApi(makeSnapshot({}));
  const read = api.providersStatus;
  api.providersStatus = async (...args) => {
    const reply = await read(...args);
    return { ...reply, body: change(reply.body as ProvidersStatusResponse) };
  };
  api.install();
  return api;
};
const claudeWith = (over: Partial<ProviderStatusItem>) => withJobs(status => ({
  ...status, providers: status.providers.map(p => (p.vendor === "claude" ? { ...p, ...over } : p)),
}));
const claudeRow = async (name = vendorLabel("claude")) => within(await screen.findByRole("group", { name }));

it("shows what an install is doing beside its loader and Cancel", async () => {
  claudeWith({ installed: false, version: null, job: working("install", "Downloading installer…") });
  render(providers, { wrapper });
  const row = await claudeRow();
  expect(row.getByText("Downloading installer…")).toHaveClass("t-set-value", "t-cut");
  expect(row.getAllByRole("img", { name: "Loading" })).toHaveLength(1);
  expect(row.getByRole("button", { name: `Cancel ${vendorLabel("claude")}` })).toBeEnabled();
});

it("shows what an update is doing in the list, under the name of the provider", async () => {
  claudeWith({ version: "2.0.1", job: working("update", "Updating CLI…") });
  render(providers, { wrapper });
  expect((await claudeRow()).getByText("Updating CLI…")).toBeVisible();
  expect(screen.queryByText("2.0.1")).toBeNull();
});

it("keeps the row of an update on the sign-in page, where the server allows no second one", async () => {
  let job: ProviderStatusItem["job"] = null;
  const signedOut = (item: ProviderStatusItem): ProviderStatusItem =>
    ({ ...item, availability: "signed_out", accountSummary: null, canSignOut: false, canUpdate: !job, job });
  const api = withJobs(status => ({ ...status, providers: status.providers.map(p => (p.vendor === "claude" ? signedOut(p) : p)) }));
  api.providerUpdate = async () => {
    job = working("update", "Running installer…");
    const status = await api.providersStatus({ refresh: false, device: null });
    return { status: 200, body: (status.body as ProvidersStatusResponse).providers.find(p => p.vendor === "claude")! };
  };
  render(providers, { wrapper });
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${vendorLabel("claude")}.*Signed out`) }));
  await screen.findByText("Sign in with");
  await press("Update");
  const row = await claudeRow("Version");
  expect(await row.findByText("Running installer…")).toBeVisible();
  expect(row.getByRole("button", { name: `Cancel ${vendorLabel("claude")}` })).toBeEnabled();
});

it("shows what the Git install is doing", async () => {
  withJobs(status => ({ ...status, gitInstalled: false, canInstallGit: true, gitJob: working("install", "Installing Git via WinGet…") }));
  render(providers, { wrapper });
  expect((await claudeRow("Git")).getByText("Installing Git via WinGet…")).toHaveClass("t-set-value");
});

it("keeps only the loader when there is no text yet, and the same error when the install failed", async () => {
  claudeWith({ installed: false, version: null, job: working("install", null) });
  const first = render(providers, { wrapper });
  const row = await claudeRow();
  expect(row.getAllByRole("img", { name: "Loading" })).toHaveLength(1);
  expect(screen.getByRole("group", { name: vendorLabel("claude") }).textContent).toBe(vendorLabel("claude"));
  first.unmount();
  withJobs(status => ({ ...status, gitInstalled: false, canInstallGit: true, gitJob: working("install", "Installing Git via WinGet…", "failed") }));
  render(providers, { wrapper });
  const git = await claudeRow("Git");
  expect(git.queryByText("Installing Git via WinGet…")).toBeNull();
  expect(await screen.findByRole("alert")).toHaveTextContent("No space left");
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
