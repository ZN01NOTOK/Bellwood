import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import { QUOTA_FRESH_TTL_MS, QUOTA_REFRESH_MIN_INTERVAL_MS, VENDOR_LIST, type AgentVendor, type QuotaResponse } from "../../shared/index.ts";
import { resolveHubPaths } from "../../shared/paths.ts";
import { removeTreeWithRetry } from "../platform/index.ts";
import { createManagedProviderSecrets, createVendorRuntimeResolver } from "../provider-manager/index.ts";
import { createProviderQuota, type ProviderQuota } from "./provider-quota.ts";
import { createObservedQuotaStore } from "./observed-quota.ts";

// The login marker sits outside every vendor config directory, like the macOS keychain item that a Claude Code re-login
// rewrites: the daemon cannot see the login change through any file it watches.
interface Login {
  readonly status?: string;
  readonly fail?: boolean;
  readonly used: number;
  readonly slowMs?: number;
}

interface Fixture {
  readonly script: (marker: string, calls: string, resetIso: string) => string;
}

const preamble = (vendor: string, marker: string, calls: string) => `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(calls)}, ${JSON.stringify(`${vendor}\n`)});
const login = fs.existsSync(${JSON.stringify(marker)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(marker)}, "utf8")) : null;
const later = (fn) => login && login.slowMs ? setTimeout(fn, login.slowMs) : fn();
if (login?.fail) process.exit(1);
`;

const FIXTURES: Readonly<Record<string, Fixture>> = {
  claude: {
    script: (marker, calls, resetIso) => `${preamble("claude", marker, calls)}
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { request_id, request } = JSON.parse(line);
  const reply = (response) => console.log(JSON.stringify({ type: "control_response", response: { request_id, subtype: "success", response } }));
  if (request.subtype !== "get_usage") return reply({});
  later(() => reply(login === null
    ? { subscription_type: null, rate_limits_available: false, rate_limits: null }
    : { rate_limits_available: true, rate_limits: { five_hour: { utilization: login.used, status: login.status, resets_at: ${JSON.stringify(resetIso)} }, seven_day: null } }));
});
`,
  },
  codex: {
    script: (marker, calls, resetIso) => `${preamble("codex", marker, calls)}
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") return console.log(JSON.stringify({ id, result: {} }));
  if (method !== "account/rateLimits/read") return;
  later(() => console.log(JSON.stringify(login === null
    ? { id, error: { code: -32600, message: "chatgpt authentication required to read rate limits" } }
    : { id, result: { rateLimits: { limitId: "codex", primary: { usedPercent: login.used, windowDurationMins: 300, resetsAt: ${Math.floor(Date.parse(resetIso) / 1000)} }, secondary: null } } })));
});
`,
  },
  agy: {
    script: (marker, calls, resetIso) => `${preamble("agy", marker, calls)}
if (process.argv.slice(2).join(" ") !== "-p /usage") process.exit(1);
later(() => { if (login !== null) console.log("Gemini Models\\tWeekly Limit Remaining\\t" + (100 - login.used) + "%\\t${resetIso}"); });
`,
  },
};

const QUOTA_VENDORS: readonly AgentVendor[] = VENDOR_LIST.filter((v) => v.quota !== undefined).map((v) => v.id);

interface Rig {
  readonly service: ProviderQuota;
  login(next: Login | null): void;
  calls(vendor: AgentVendor): number;
  advance(ms: number): void;
}

let roots: string[] = [];
let services: ProviderQuota[] = [];

beforeEach(() => {
  roots = [];
  services = [];
});

afterEach(async () => {
  await Promise.allSettled(services.map((s) => s.close()));
  for (const root of roots) await removeTreeWithRetry(root);
});

function rig(vendor: AgentVendor, initial: Login | null): Rig {
  const fixture = FIXTURES[vendor];
  if (fixture === undefined) throw new Error(`No quota fixture for ${vendor}`);
  const root = mkdtempSync(join(tmpdir(), "quota-refresh-"));
  roots.push(root);
  const home = join(root, "home");
  const outside = join(root, "keychain");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(outside);
  const marker = join(outside, "login.json");
  const calls = join(root, "calls.log");
  writeFileSync(calls, "");
  const resetIso = new Date(Date.now() + 3 * 3600_000).toISOString();
  const binaries = Object.fromEntries(VENDOR_LIST.map(({ id, cli }) => [
    cli.envVar,
    id === vendor ? writeExecutableNodeScript(join(root, `fake-${id}`), fixture.script(marker, calls, resetIso)) : join(root, `missing-${id}`),
  ]));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: join(home, ".codex"),
    CLAUDE_CONFIG_DIR: home,
    AGENT_HUB_HOME: join(root, "hub"),
    ...binaries,
  };
  const paths = resolveHubPaths(env, home, { platform: process.platform });
  const runtime = createVendorRuntimeResolver({ paths, userHome: home, baseEnv: env, secrets: createManagedProviderSecrets(paths.providerSecretsFile) });
  let now = Date.now();
  const service = createProviderQuota(runtime, { now: () => now });
  services.push(service);
  const login = (next: Login | null) => {
    if (next === null) rmSync(marker, { force: true });
    else writeFileSync(marker, JSON.stringify(next));
  };
  login(initial);
  return {
    service,
    login,
    calls: (v) => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter((line) => line === v).length : 0),
    advance: (ms) => void (now += ms),
  };
}

function usedOf(response: QuotaResponse, vendor: AgentVendor): number[] {
  return response.groups
    .filter((g) => g.vendor === vendor)
    .flatMap((g) => Object.values(g.windows).map((w) => Math.round((w?.utilization ?? NaN) * 100)));
}

function statusOf(response: QuotaResponse, vendor: AgentVendor) {
  return response.vendors?.find((v) => v.vendor === vendor);
}

describe("every quota-capable vendor recovers its usage after a login change without a daemon restart", () => {
  it.each([14_600, 15_600])("keeps a successful %ims probe fresh from settlement through the next poll", async (duration) => {
    const t = rig("agy", { used: 40 });
    const pending = t.service.requestRefresh();
    t.advance(duration);
    await pending;
    t.advance(1000);
    const response = t.service.snapshot();
    expect(usedOf(response, "agy")).toEqual([40]);
    expect(response.snapshotAt).toBe(statusOf(response, "agy")!.fetchedAt! + 1000);
    t.advance(QUOTA_FRESH_TTL_MS - 1000);
    expect(t.service.snapshot().groups).toEqual([]);
  });

  it("keeps a rejected week across a short-window recovery until its reset", () => {
    const t = rig("codex", null);
    const observed = createObservedQuotaStore({ provider: () => t.service });
    const at = Date.now();
    const week = { status: "rejected", utilization: 1, resetsAt: at / 1000 + 8 } as const;
    observed.observeRateLimit("codex", { status: "rejected", resetsAt: null, windows: {
      five_hour: { ...week, resetsAt: at / 1000 + 3 }, seven_day: week,
    } }, { at });
    t.advance(4000);
    observed.observeRateLimit("codex", { status: "allowed", resetsAt: null, windows: {
      five_hour: { status: "allowed", utilization: 0, resetsAt: 0 },
    } }, { at: at + 4000 });
    expect(t.service.snapshot().groups[0]?.windows).toMatchObject({ five_hour: { utilization: 0 }, seven_day: week });
    t.advance(5000);
    expect(usedOf(t.service.snapshot(), "codex")).toEqual([0]);
  });

  it("requires a strictly later reading to recover from rejection", () => {
    const t = rig("claude", null);
    const observed = createObservedQuotaStore({ provider: () => t.service });
    const at = Date.now();
    const allowed = { status: "allowed", resetsAt: null, windows: {
      five_hour: { status: "allowed", utilization: 0.88, resetsAt: 0 },
    } } as const;
    observed.observeRateLimit("claude", allowed, { at });
    observed.observeTurnError("claude", "You've reached your limit", { at });
    observed.observeRateLimit("claude", allowed, { at });
    expect(usedOf(t.service.snapshot(), "claude")).toEqual([100]);
    observed.observeRateLimit("claude", allowed, { at: at + 1 });
    expect(usedOf(t.service.snapshot(), "claude")).toEqual([88]);
  });

  it("keeps the fresh secondary window when a turn error confirms the primary limit", () => {
    const t = rig("claude", null);
    const observed = createObservedQuotaStore({ provider: () => t.service });
    const at = Date.now();
    observed.observeRateLimit("claude", { status: "rejected", resetsAt: null, windows: {
      five_hour: { status: "rejected", utilization: 1, resetsAt: at / 1000 + 300 },
      seven_day: { status: "allowed", utilization: 0.18, resetsAt: at / 1000 + 600 },
    } }, { at });
    observed.observeTurnError("claude", "You've reached your limit", { at: at + 1 });
    expect(usedOf(t.service.snapshot(), "claude")).toEqual([100, 18]);
  });

  it("clears the unscoped live rejection on turn success", () => {
    const t = rig("claude", null);
    const observed = createObservedQuotaStore({ provider: () => t.service });
    observed.observeTurnError("claude", "You've reached your limit");
    expect(usedOf(t.service.snapshot(), "claude")).toEqual([100]);
    observed.observeTurnSuccess("claude");
    expect(t.service.snapshot().groups).toEqual([]);
  });

  it("has a login fixture for every vendor that declares quota", () => {
    expect(Object.keys(FIXTURES).sort()).toEqual([...QUOTA_VENDORS].sort());
  });

  it("publishes live usage, exhaustion and credential invalidation before the next probe", async () => {
    const t = rig("claude", { used: 40 });
    const observed = createObservedQuotaStore({ provider: () => t.service });
    await t.service.requestRefresh();
    observed.observeRateLimit("claude", { status: "allowed", resetsAt: null, windows: {
      five_hour: { utilization: 0.88, resetsAt: 0, status: "allowed" },
    } });
    expect.soft(usedOf(t.service.snapshot(), "claude")).toEqual([88]);
    observed.observeTurnError("claude", "You've reached your limit");
    expect.soft(usedOf(t.service.snapshot(), "claude")).toEqual([100]);
    observed.clearVendor("claude");
    expect.soft(t.service.snapshot().groups).toEqual([]);
    t.login({ used: 3 });
    await t.service.requestRefresh();
    expect(usedOf(t.service.snapshot(), "claude")).toEqual([3]);
  });

  it("discards an in-flight probe after a live limit and never invents a window for an unscoped error", async () => {
    const t = rig("claude", { used: 88, slowMs: 30_000 });
    const observed = createObservedQuotaStore({ provider: () => t.service });
    const pending = t.service.requestRefresh();
    await expect.poll(() => t.calls("claude")).toBe(1);
    observed.observeTurnError("claude", "You've reached your limit");
    await pending;
    expect(t.service.snapshot().groups[0]?.windows).toEqual({ unscoped: { utilization: 1, status: "rejected", resetsAt: 0 } });
    expect((await t.service.getSnapshot()).probedAt).toEqual({});
  });

  it("expires a live reading and bypasses the cooldown when a window resets early", async () => {
    const t = rig("claude", { used: 5 });
    const at = Date.now();
    t.service.observe("claude", "*", { status: "allowed", resetsAt: null, windows: {
      five_hour: { status: "allowed", utilization: 0.8, resetsAt: (at + 1000) / 1000 },
    } }, at);
    t.advance(2000);
    await t.service.requestRefresh();
    expect(usedOf(t.service.snapshot(), "claude")).toEqual([5]);
    t.advance(QUOTA_FRESH_TTL_MS);
    expect(t.service.snapshot().groups).toEqual([]);
  });

  it("drops a reading after a failed probe", async () => {
    const t = rig("claude", { used: 55 });
    await t.service.requestRefresh();
    t.login({ used: 0, fail: true });
    await t.service.requestRefresh({ force: true });
    expect(statusOf(t.service.snapshot(), "claude")?.lastAttempt?.outcome).toBe("failed");
    expect(t.service.snapshot().groups).toEqual([]);
  });

  it("preserves Claude's rejected status and infers rejection at 100%", async () => {
    const t = rig("claude", { used: 88, status: "rejected" });
    await t.service.requestRefresh();
    expect.soft(t.service.snapshot().groups[0]?.windows.five_hour?.status).toBe("rejected");
    t.login({ used: 100 });
    await t.service.requestRefresh({ force: true });
    expect(t.service.snapshot().groups[0]?.windows.five_hour?.status).toBe("rejected");
  });

  describe.each(QUOTA_VENDORS)("%s", (vendor) => {
    it("shows the new login's usage on the next refresh after a logged-out answer", async () => {
      const t = rig(vendor, null);
      await t.service.requestRefresh();
      const before = t.service.snapshot();
      expect(usedOf(before, vendor)).toEqual([]);
      expect(statusOf(before, vendor)).toMatchObject({ refreshing: false, fetchedAt: null, lastAttempt: { outcome: "unavailable" } });

      t.login({ used: 2 });
      t.advance(QUOTA_REFRESH_MIN_INTERVAL_MS);
      await t.service.requestRefresh();
      const after = t.service.snapshot();
      expect(usedOf(after, vendor)).toEqual([2]);
      expect(statusOf(after, vendor)).toMatchObject({ refreshing: false, lastAttempt: { outcome: "ok" } });
      expect(statusOf(after, vendor)?.fetchedAt).toEqual(expect.any(Number));
    });

    it("drops the last reading when a later refresh answers logged out", async () => {
      const t = rig(vendor, { used: 40 });
      await t.service.requestRefresh();
      const fetchedAt = statusOf(t.service.snapshot(), vendor)?.fetchedAt;
      expect(fetchedAt).toEqual(expect.any(Number));

      t.login(null);
      t.advance(QUOTA_REFRESH_MIN_INTERVAL_MS);
      await t.service.requestRefresh();
      const after = t.service.snapshot();
      expect(usedOf(after, vendor)).toEqual([]);
      expect(statusOf(after, vendor)).toMatchObject({ fetchedAt: null, lastAttempt: { outcome: "unavailable" } });
    });

    it("replaces the reading when the user signs in to another account", async () => {
      const t = rig(vendor, { used: 10 });
      await t.service.requestRefresh();
      t.login({ used: 70 });
      t.advance(QUOTA_REFRESH_MIN_INTERVAL_MS);
      await t.service.requestRefresh();
      expect(usedOf(t.service.snapshot(), vendor)).toEqual([70]);
    });

    it("starts at most one probe per minimum interval unless forced", async () => {
      const t = rig(vendor, { used: 5 });
      await t.service.requestRefresh();
      await t.service.requestRefresh();
      t.advance(QUOTA_REFRESH_MIN_INTERVAL_MS - 1);
      await t.service.requestRefresh();
      expect(t.calls(vendor)).toBe(1);

      await t.service.requestRefresh({ vendor, force: true });
      expect(t.calls(vendor)).toBe(2);
      t.advance(QUOTA_REFRESH_MIN_INTERVAL_MS);
      await t.service.requestRefresh();
      expect(t.calls(vendor)).toBe(3);
    });

    it("reports refreshing while a probe runs and never lets a superseded probe overwrite a newer login", async () => {
      const t = rig(vendor, { used: 11, slowMs: 30_000 });
      const slow = t.service.requestRefresh();
      await expect.poll(() => t.calls(vendor), { timeout: 15_000 }).toBe(1);
      expect(statusOf(t.service.snapshot(), vendor)).toMatchObject({ refreshing: true, fetchedAt: null });

      t.login({ used: 22 });
      await t.service.requestRefresh({ vendor, force: true });
      await slow;
      const after = t.service.snapshot();
      expect(usedOf(after, vendor)).toEqual([22]);
      expect(statusOf(after, vendor)).toMatchObject({ refreshing: false, lastAttempt: { outcome: "ok" } });
    }, 30_000);

    it("answers a snapshot without starting a probe", async () => {
      const t = rig(vendor, { used: 3 });
      const first = t.service.snapshot();
      expect(first.groups).toEqual([]);
      expect(statusOf(first, vendor)).toEqual({ vendor, fetchedAt: null, refreshing: false, lastAttempt: null });
      expect(t.calls(vendor)).toBe(0);
    });
  });

  it("lists only vendors whose CLI is installed", async () => {
    const [vendor] = QUOTA_VENDORS;
    const t = rig(vendor!, { used: 1 });
    await t.service.requestRefresh();
    expect(t.service.snapshot().vendors?.map((v) => v.vendor)).toEqual([vendor]);
  });
});
