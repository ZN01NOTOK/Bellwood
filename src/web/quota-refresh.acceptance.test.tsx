import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QuotaRefreshOutcome, QuotaResponse, RateLimitWindow, StateSnapshot, VendorQuotaStatus } from "../shared/index.ts";
import { QUOTA_FRESH_TTL_MS } from "../shared/limits.ts";
import { App } from "./App.tsx";
import { QUOTA_REFRESHING_POLL_MS } from "./limits.ts";
import { FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makePm, makeSnapshot, openFirstConversation } from "./test-utils.ts";

const NOW = Date.parse("2026-12-01T03:20:00Z");
const RESET = NOW / 1000 + 3 * 3600;
const CURRENT_QUOTA_SERVER = { platform: "darwin", folderPicker: true, fileActions: true, currentQuota: true } as const;

const win = (used: number): RateLimitWindow => ({ utilization: used / 100, resetsAt: RESET, status: "allowed" });

interface FakeClaudeQuota {
  used: number | null;
  week?: number;
  fetchedAt: number | null;
  refreshing: boolean;
  lastAttempt: { at: number; outcome: QuotaRefreshOutcome } | null;
}

let api: FakeApi;
let daemon: FakeClaudeQuota;
let legacy = false;
let timestamped = true;
let limited = false;
let clockOffset = 0;

function reply(): QuotaResponse {
  const windows = { ...(daemon.used === null ? {} : { five_hour: win(daemon.used) }), ...(daemon.week === undefined ? {} : { seven_day: win(daemon.week) }), ...(limited ? { unscoped: { utilization: 1, resetsAt: 0, status: "rejected" } } : {}) };
  const groups = Object.keys(windows).length === 0 ? [] : [{ vendor: "claude" as const, id: "claude", windows }];
  if (legacy) return { groups };
  const status: VendorQuotaStatus = { vendor: "claude", fetchedAt: daemon.fetchedAt, refreshing: daemon.refreshing, lastAttempt: daemon.lastAttempt };
  return { groups, vendors: [status], ...(timestamped ? { snapshotAt: Date.now() + clockOffset } : {}) };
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
  timestamped = true;
  limited = false;
  clockOffset = 0;
  daemon = { used: 10, fetchedAt: NOW - 60_000, refreshing: false, lastAttempt: { at: NOW - 60_000, outcome: "ok" } };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("opening Usage refreshes every quota vendor through one path", () => {
  it.each([-60_000, 60_000])("uses remaining freshness with %ims daemon clock skew", async (offset) => {
    clockOffset = offset;
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await openUsage(user);
    settle({ used: 42, fetchedAt: Date.now() + offset - QUOTA_FRESH_TTL_MS + 5000 });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    expect(screen.getByRole("progressbar", { name: "5h usage" })).toHaveAttribute("aria-valuenow", "42");
    await tick(5000);
    expect(refreshCalls()).toHaveLength(2);
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("never leaves an idle vendor loading when the successful reading expired before polling", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await openUsage(user);
    settle({ used: null, fetchedAt: null });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("hides expired readings while loading and stops polling on success", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await waitFor(() => expect(quotaCalls()).toHaveLength(1));
    expect(within(railNav()).queryByRole("button", { name: /5h usage 10%/ })).toBeNull();
    expect(refreshCalls()).toHaveLength(0);

    await openUsage(user);
    expect(refreshCalls()).toHaveLength(1);
    const claude = await screen.findByRole("region", { name: "Claude" });
    expect(within(claude).queryByRole("progressbar")).toBeNull();
    expect(within(claude).getByText("Loading…")).toBeVisible();

    settle({ used: 2, fetchedAt: NOW, lastAttempt: { at: NOW, outcome: "ok" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    await waitFor(() => expect(within(claude).getByRole("progressbar", { name: "5h usage" })).toHaveAttribute("aria-valuenow", "2"));
    expect(within(claude).queryByText("Loading…")).not.toBeInTheDocument();

    const settledCalls = quotaCalls().length;
    await tick(3 * QUOTA_REFRESHING_POLL_MS);
    expect(quotaCalls()).toHaveLength(settledCalls);
    await tick(QUOTA_FRESH_TTL_MS);
    expect(refreshCalls()).toHaveLength(2);
    expect(within(claude).getByText("Loading…")).toBeVisible();
  });

  it.each([true, false])("keeps a fresh reading during a replacement probe only when the daemon projects it (%s)", async (projected) => {
    timestamped = projected;
    settle({ fetchedAt: NOW, lastAttempt: { at: NOW, outcome: "ok" } });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await within(railNav()).findByRole("button", { name: /5h usage 10%/ });
    await openUsage(user);
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    const claude = screen.getByRole("region", { name: "Claude" });
    expect(within(claude).queryAllByRole("progressbar")).toHaveLength(projected ? 1 : 0);
    expect(within(claude).queryAllByText("Loading…")).toHaveLength(projected ? 0 : 1);
  });

  it("keeps an active limit while a probe runs, after it fails, and past the freshness deadline", async () => {
    daemon = { used: null, fetchedAt: NOW, refreshing: false, lastAttempt: null };
    limited = true;
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await openUsage(user);
    const expectLimit = () => {
      expect(screen.getByRole("progressbar", { name: "Limit usage" })).toHaveAttribute("aria-valuenow", "100");
      expect(screen.queryByText("Loading…")).toBeNull();
    };
    await waitFor(() => expect(refreshCalls()).toHaveLength(1));
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    expect(daemon.refreshing).toBe(true);
    expectLimit();
    settle({ fetchedAt: Date.now(), lastAttempt: { at: Date.now(), outcome: "failed" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    expectLimit();
    const quota = api.quota;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    api.quota = () => held.then(() => quota());
    await tick(QUOTA_FRESH_TTL_MS + 1000);
    expect(refreshCalls()).toHaveLength(2);
    expectLimit();
    limited = false;
    release();
    await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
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

  it("drops the old bar after a failed refresh even if returned by an older daemon", async () => {
    timestamped = false;
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await openUsage(user);
    settle({ lastAttempt: { at: NOW, outcome: "failed" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
    expect(screen.queryByText("Loading…")).toBeNull();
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

  it("hides unavailable vendors even on reopen during a new probe", async () => {
    daemon = { used: null, fetchedAt: null, refreshing: false, lastAttempt: null };
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await openUsage(user);
    settle({ lastAttempt: { at: NOW, outcome: "unavailable" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    await waitFor(() => expect(screen.queryByRole("region", { name: "Claude" })).toBeNull());
    await user.keyboard("{Escape}");
    await openUsage(user);
    expect(screen.queryByRole("region", { name: "Claude" })).toBeNull();
  });

  it("shows live usage even though the vendor's own probe answers unavailable", async () => {
    daemon = { used: null, fetchedAt: null, refreshing: false, lastAttempt: { at: NOW, outcome: "unavailable" } };
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await openUsage(user);
    expect(screen.queryByRole("region", { name: "Claude" })).toBeNull();
    const expectLive = () => {
      const claude = screen.getByRole("region", { name: "Claude" });
      expect(within(claude).getByRole("progressbar", { name: "5h usage" })).toHaveAttribute("aria-valuenow", "100");
      expect(within(claude).getByRole("progressbar", { name: "7d usage" })).toHaveAttribute("aria-valuenow", "18");
      expect(screen.queryByText("Loading…")).toBeNull();
    };
    settle({ used: 100, week: 18, fetchedAt: Date.now() });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    expectLive();
    await user.keyboard("{Escape}");
    await openUsage(user);
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    expect(daemon.refreshing).toBe(true);
    expectLive();
    daemon = { used: null, fetchedAt: null, refreshing: false, lastAttempt: { at: Date.now(), outcome: "unavailable" } };
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    expect(screen.queryByRole("region", { name: "Claude" })).toBeNull();
  });

  it("hides the reading that an older daemon keeps after the vendor signs out", async () => {
    timestamped = false;
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await openUsage(user);
    settle({ fetchedAt: Date.now(), lastAttempt: { at: Date.now(), outcome: "unavailable" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    expect(screen.queryByRole("region", { name: "Claude" })).toBeNull();
  });

  it("renders a daemon without vendor status the same as before", async () => {
    legacy = true;
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await boot();
    await openUsage(user);
    const claude = await screen.findByRole("region", { name: "Claude" });
    expect(within(claude).getByRole("progressbar", { name: "5h usage" })).toHaveAttribute("aria-valuenow", "10");
    expect(within(claude).queryByText("Loading…")).not.toBeInTheDocument();
  });
});
