// Usage popover: every open asks the daemon for a real probe and shows the last reading as Loading until the probe lands.
// A failed probe takes the old numbers away, and a vendor known to have no usage never appears.
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FETCHED_QUOTA_TIMEOUT_MS } from "../shared/index.ts";
import type { QuotaRefreshOutcome, QuotaResponse, RateLimitWindow, StateSnapshot, VendorQuotaStatus } from "../shared/index.ts";
import { App } from "./App.tsx";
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
let hold: ReturnType<FakeApi["quota"]> | null = null;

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
    return hold ?? { status: 200, body: reply() };
  };
  api.install();
  installFakeWebSocket();
  await act(async () => { render(<App />); });
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  await screen.findByRole("navigation", { name: "Projects" });
  await waitFor(() => expect(quotaCalls()).toHaveLength(1));
}

function deferredReply() {
  let resolve!: (value: Awaited<ReturnType<FakeApi["quota"]>>) => void;
  const promise = new Promise<Awaited<ReturnType<FakeApi["quota"]>>>((r) => { resolve = r; });
  return { promise, resolve };
}

const quotaCalls = () => api.calls.filter((c) => c.path === "/api/quota");
const refreshCalls = () => quotaCalls().filter((c) => c.query.get("refresh") === "1");
const railNav = () => screen.getByRole("navigation", { name: "Projects" });
const openUsage = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await within(railNav()).findByRole("button", { name: /usage/i }));
  return screen.findByRole("dialog", { name: "Usage" });
};
const settle = (next: Partial<FakeClaudeQuota>) => {
  daemon = { ...daemon, refreshing: false, ...next };
};
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeAll(async () => { await import("./next/index.tsx"); });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"], shouldAdvanceTime: true, now: NOW });
  legacy = false;
  hold = null;
  daemon = { used: 10, fetchedAt: NOW - 60_000, refreshing: false, lastAttempt: { at: NOW - 60_000, outcome: "ok" } };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const claudeSection = () => screen.queryByRole("region", { name: "Claude" });
const shownPercent = () => screen.queryByRole("progressbar", { name: /^Used in 5 hours/ })?.getAttribute("aria-valuenow") ?? null;
const startUser = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

describe("opening Usage probes again and shows only what the probes answered", () => {
  it("shows the last reading as Loading before the daemon replies, then swaps in the new reading and stops polling", async () => {
    const user = startUser();
    await boot();
    expect(refreshCalls()).toHaveLength(0);

    const answer = deferredReply();
    hold = answer.promise;
    await openUsage(user);
    expect(refreshCalls()).toHaveLength(1);
    expect(shownPercent()).toBe("10");
    expect(within(claudeSection()!).getByRole("img", { name: "Loading" })).toBeVisible();

    hold = null;
    await act(async () => answer.resolve({ status: 200, body: reply() }));
    expect(shownPercent()).toBe("10");
    expect(within(claudeSection()!).getByRole("img", { name: "Loading" })).toBeVisible();

    settle({ used: 2, fetchedAt: NOW, lastAttempt: { at: NOW, outcome: "ok" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    await waitFor(() => expect(shownPercent()).toBe("2"));
    expect(within(screen.getByRole("dialog", { name: "Usage" })).queryByRole("img", { name: "Loading" })).not.toBeInTheDocument();

    const settledCalls = quotaCalls().length;
    await tick(20 * QUOTA_REFRESHING_POLL_MS);
    expect(quotaCalls()).toHaveLength(settledCalls);
  });

  it("asks for a fresh probe on every open and none while Usage stays closed", async () => {
    const user = startUser();
    await boot();
    await openUsage(user);
    settle({ lastAttempt: { at: NOW, outcome: "ok" }, fetchedAt: NOW });
    await user.keyboard("{Escape}");
    await tick(10 * 60_000);
    expect(refreshCalls()).toHaveLength(1);

    await openUsage(user);
    expect(refreshCalls()).toHaveLength(2);
  });

  it("keeps Loading until a probe near its timeout lands, even when Usage closes before that", async () => {
    const user = startUser();
    await boot();
    await openUsage(user);
    await tick(FETCHED_QUOTA_TIMEOUT_MS - 1_000);
    expect(shownPercent()).toBe("10");
    expect(within(claudeSection()!).getByRole("img", { name: "Loading" })).toBeVisible();

    await user.keyboard("{Escape}");
    settle({ used: 2, fetchedAt: NOW, lastAttempt: { at: NOW, outcome: "ok" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    expect(refreshCalls()).toHaveLength(1);
    hold = deferredReply().promise;
    await openUsage(user);
    expect(shownPercent()).toBe("2");
  });

  it("takes the old numbers away after a failed probe and keeps them away on reopen", async () => {
    const user = startUser();
    await boot();
    await openUsage(user);
    settle({ lastAttempt: { at: NOW, outcome: "failed" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    await waitFor(() => expect(screen.getByText("Couldn’t update Claude")).toBeVisible());
    expect(shownPercent()).toBeNull();

    await user.keyboard("{Escape}");
    await openUsage(user);
    expect(within(claudeSection()!).getByRole("img", { name: "Loading" })).toBeVisible();
    expect(shownPercent()).toBeNull();
    settle({ used: 7, fetchedAt: NOW, lastAttempt: { at: NOW, outcome: "ok" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    await waitFor(() => expect(shownPercent()).toBe("7"));
  });

  it("takes the old numbers away when the refresh request itself fails", async () => {
    const user = startUser();
    await boot();
    hold = { status: 503, body: { error: "unavailable" } };
    await openUsage(user);
    await waitFor(() => expect(screen.getByText("Couldn’t update Claude")).toBeVisible());
    expect(shownPercent()).toBeNull();
  });

  it("shows a failed poll after refresh acknowledgement and recovers on the next poll", async () => {
    const user = startUser();
    await boot();
    await openUsage(user);
    expect(refreshCalls()).toHaveLength(1);
    expect(within(claudeSection()!).getByRole("img", { name: "Loading" })).toBeVisible();

    hold = { status: 503, body: { error: "unavailable" } };
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    await waitFor(() => expect(screen.getByText("Couldn’t update Claude")).toBeVisible());
    expect(shownPercent()).toBeNull();
    hold = null;
    settle({ used: 7, fetchedAt: NOW, lastAttempt: { at: NOW, outcome: "ok" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    await waitFor(() => expect(shownPercent()).toBe("7"));
    expect(refreshCalls()).toHaveLength(1);
  });

  it("shows Loading until the first reading arrives", async () => {
    daemon = { used: null, fetchedAt: null, refreshing: false, lastAttempt: null };
    const user = startUser();
    await boot();
    await openUsage(user);
    expect(await within(await screen.findByRole("dialog", { name: "Usage" })).findByRole("img", { name: "Loading" })).toBeVisible();
    expect(shownPercent()).toBeNull();

    settle({ used: 2, fetchedAt: NOW, lastAttempt: { at: NOW, outcome: "ok" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    await waitFor(() => expect(shownPercent()).toBe("2"));
    expect(within(screen.getByRole("dialog", { name: "Usage" })).queryByRole("img", { name: "Loading" })).not.toBeInTheDocument();
  });

  it.each(["unavailable", "failed"] as const)("never shows a vendor whose last probe was %s without any reading, also while it is probed again", async (outcome) => {
    daemon = { used: null, fetchedAt: null, refreshing: false, lastAttempt: { at: NOW - 60_000, outcome } };
    const user = startUser();
    await boot();
    await openUsage(user);
    expect(claudeSection()).not.toBeInTheDocument();
    if (outcome === "unavailable") expect(within(screen.getByRole("dialog", { name: "Usage" })).queryByRole("img", { name: "Loading" })).not.toBeInTheDocument();
    settle({});
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    expect(claudeSection()).not.toBeInTheDocument();
    expect(screen.getByText("No usage available")).toBeVisible();
  });

  it("hides a vendor that answers without usage after it had a reading", async () => {
    const user = startUser();
    await boot();
    await openUsage(user);
    settle({ lastAttempt: { at: NOW, outcome: "unavailable" } });
    await tick(QUOTA_REFRESHING_POLL_MS + 50);
    await waitFor(() => expect(claudeSection()).not.toBeInTheDocument());
    await user.keyboard("{Escape}");
    await openUsage(user);
    expect(refreshCalls()).toHaveLength(2);
    expect(claudeSection()).not.toBeInTheDocument();
    expect(within(screen.getByRole("dialog", { name: "Usage" })).queryByRole("img", { name: "Loading" })).not.toBeInTheDocument();
  });

  it("marks a daemon without vendor status as Loading only until its one reply arrives", async () => {
    legacy = true;
    const user = startUser();
    await boot();
    const answer = deferredReply();
    hold = answer.promise;
    await openUsage(user);
    expect(shownPercent()).toBe("10");
    expect(within(claudeSection()!).getByRole("img", { name: "Loading" })).toBeVisible();

    daemon.used = 2;
    await act(async () => answer.resolve({ status: 200, body: reply() }));
    await waitFor(() => expect(shownPercent()).toBe("2"));
    expect(within(screen.getByRole("dialog", { name: "Usage" })).queryByRole("img", { name: "Loading" })).not.toBeInTheDocument();
  });
});
