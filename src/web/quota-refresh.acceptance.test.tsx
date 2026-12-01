// Usage popover: every open asks the daemon for a real refresh, shows the last reading at once, and tells the user
// whether that reading is updating, could not be updated, or has never arrived.
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QuotaRefreshOutcome, QuotaResponse, RateLimitWindow, StateSnapshot, VendorQuotaStatus } from "../shared/index.ts";
import { App } from "./App.tsx";
import { formatQuotaReset } from "./format.ts";
import { QUOTA_REFRESHING_POLL_MS } from "./limits.ts";
import { FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makePm, makeSnapshot, openFirstConversation } from "./test-utils.ts";

const NOW = Date.parse("2026-12-01T03:20:00Z");
const RESET = NOW / 1000 + 3 * 3600;
const CURRENT_QUOTA_SERVER = { platform: "darwin", folderPicker: true, fileActions: true, currentQuota: true } as const;

const win = (used: number): RateLimitWindow => ({ utilization: used / 100, resetsAt: RESET, status: "allowed" });

interface FakeClaudeQuota {
  used: number | null;
  fetchedAt: number | null;
  refreshing: boolean;
  lastAttempt: { at: number; outcome: QuotaRefreshOutcome } | null;
}

let api: FakeApi;
let daemon: FakeClaudeQuota;
let legacy = false;

function reply(): QuotaResponse {
  const groups = daemon.used === null ? [] : [{ vendor: "claude" as const, id: "claude", windows: { five_hour: win(daemon.used) } }];
  if (legacy) return { groups };
  const status: VendorQuotaStatus = { vendor: "claude", fetchedAt: daemon.fetchedAt, refreshing: daemon.refreshing, lastAttempt: daemon.lastAttempt };
  return { groups, vendors: [status] };
}

function snapshot(): StateSnapshot {
  const snap = makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" })],
    conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "小林" } })],
    sessions: [],
    server: CURRENT_QUOTA_SERVER,
  });
  openFirstConversation(snap);
  return snap;
}

async function boot() {
  api = new FakeApi(snapshot());
  api.quota = () => {
    if (api.calls.at(-1)?.query.get("refresh") === "1" && !legacy) {
      daemon.refreshing = true;
    }
    return { status: 200, body: reply() };
  };
  api.install();
  installFakeWebSocket();
  render(<App />);
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
}

const quotaCalls = () => api.calls.filter((c) => c.path === "/api/quota");
const refreshCalls = () => quotaCalls().filter((c) => c.query.get("refresh") === "1");
const railNav = () => screen.getByRole("navigation", { name: "Workspace" });
const openUsage = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await within(railNav()).findByRole("button", { name: /usage/i }));
  return screen.findByRole("dialog", { name: "Usage" });
};
const settle = (next: Partial<FakeClaudeQuota>) => {
  daemon = { ...daemon, refreshing: false, ...next };
};
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"], shouldAdvanceTime: true, now: NOW });
  legacy = false;
  daemon = { used: 10, fetchedAt: NOW - 60_000, refreshing: false, lastAttempt: { at: NOW - 60_000, outcome: "ok" } };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("opening Usage refreshes every quota vendor through one path", () => {
  it("shows the last reading marked Updating at once, then swaps in the new reading and stops polling", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await within(railNav()).findByRole("button", { name: /5h usage 10%/ });
    expect(refreshCalls()).toHaveLength(0);

    await openUsage(user);
    expect(refreshCalls()).toHaveLength(1);
    const claude = await screen.findByRole("region", { name: "Claude" });
    expect(within(claude).getByRole("progressbar", { name: "5h usage" })).toHaveAttribute("aria-valuenow", "10");
    expect(within(claude).getByText("Updating…")).toBeVisible();

    settle({ used: 2, fetchedAt: NOW, lastAttempt: { at: NOW, outcome: "ok" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    await waitFor(() => expect(within(claude).getByRole("progressbar", { name: "5h usage" })).toHaveAttribute("aria-valuenow", "2"));
    expect(within(claude).queryByText("Updating…")).not.toBeInTheDocument();

    const settledCalls = quotaCalls().length;
    await tick(20 * QUOTA_REFRESHING_POLL_MS);
    expect(quotaCalls()).toHaveLength(settledCalls);
  });

  it("asks for a fresh refresh on every open and none while Usage stays closed", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await openUsage(user);
    settle({ lastAttempt: { at: NOW, outcome: "ok" }, fetchedAt: NOW });
    await user.keyboard("{Escape}");
    await tick(10 * 60_000);
    expect(refreshCalls()).toHaveLength(1);

    await openUsage(user);
    expect(refreshCalls()).toHaveLength(2);
  });

  it("keeps the last reading and shows when it was last updated after a failed refresh", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await openUsage(user);
    settle({ lastAttempt: { at: NOW, outcome: "failed" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    const claude = screen.getByRole("region", { name: "Claude" });
    await waitFor(() => expect(within(claude).getByText(`Not updated since ${formatQuotaReset((NOW - 60_000) / 1000)}`)).toBeVisible());
    expect(within(claude).getByRole("progressbar", { name: "5h usage" })).toHaveAttribute("aria-valuenow", "10");
  });

  it("shows the vendor as Loading until its first reading arrives", async () => {
    daemon = { used: null, fetchedAt: null, refreshing: false, lastAttempt: null };
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await openUsage(user);
    const claude = await screen.findByRole("region", { name: "Claude" });
    expect(within(claude).getByText("Loading…")).toBeVisible();
    expect(within(claude).queryByRole("progressbar")).not.toBeInTheDocument();

    settle({ used: 2, fetchedAt: NOW, lastAttempt: { at: NOW, outcome: "ok" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    expect(await within(claude).findByRole("progressbar", { name: "5h usage" })).toHaveAttribute("aria-valuenow", "2");
    expect(within(claude).queryByText("Loading…")).not.toBeInTheDocument();
  });

  it("names a vendor that answered without usage instead of dropping it", async () => {
    daemon = { used: null, fetchedAt: null, refreshing: false, lastAttempt: null };
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await openUsage(user);
    settle({ lastAttempt: { at: NOW, outcome: "unavailable" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    const claude = await screen.findByRole("region", { name: "Claude" });
    await waitFor(() => expect(within(claude).getByText("No usage reported")).toBeVisible());
  });

  it("renders a daemon without vendor status the same as before", async () => {
    legacy = true;
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await openUsage(user);
    const claude = await screen.findByRole("region", { name: "Claude" });
    expect(within(claude).getByRole("progressbar", { name: "5h usage" })).toHaveAttribute("aria-valuenow", "10");
    for (const text of ["Updating…", "Loading…", "No usage reported"]) expect(within(claude).queryByText(text)).not.toBeInTheDocument();
    expect(within(claude).queryByText(/Not updated since/)).not.toBeInTheDocument();
  });
});
