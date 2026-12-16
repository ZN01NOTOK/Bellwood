import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import {
  OBSERVED_QUOTA_FALLBACK_TTL_MS,
  QUOTA_FRESH_TTL_MS,
  QUOTA_REFRESH_MIN_INTERVAL_MS,
  VENDOR_LIST,
  type AgentVendor,
  type DriverEvent,
  type QuotaResponse,
  type RateLimitInfo,
  type RateLimitWindow,
  type SessionId,
} from "../../shared/index.ts";
import { resolveHubPaths } from "../../shared/paths.ts";
import { prepareModelQuotas } from "../agent-api/model-quotas.ts";
import { removeTreeWithRetry } from "../platform/index.ts";
import { createManagedProviderSecrets, createVendorRuntimeResolver } from "../provider-manager/index.ts";
import { createDriverQuotaObserver } from "./driver-observer.ts";
import { createObservedQuotaStore, type ObservedQuotaStore } from "./observed-quota.ts";
import { createProviderQuota, type ProviderQuota } from "./provider-quota.ts";

// The login marker sits outside every vendor config directory, like the macOS keychain item that a Claude Code re-login
// rewrites: the daemon cannot see the login change through any file it watches.
interface Login {
  readonly status?: string;
  readonly fail?: boolean;
  readonly used: number;
  /** Claude and Codex report it as the seven-day window, Antigravity as its other group. */
  readonly week?: number;
  readonly slowMs?: number;
  /** The fake CLI answers only after a later login drops this flag. */
  readonly hold?: boolean;
}

interface Fixture {
  readonly script: (marker: string, calls: string, resetIso: string) => string;
}

const preamble = (vendor: string, marker: string, calls: string) => `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(calls)}, ${JSON.stringify(`${vendor}\n`)});
const readLogin = () => fs.existsSync(${JSON.stringify(marker)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(marker)}, "utf8")) : null;
const login = readLogin();
const answer = (fn) => {
  const current = readLogin();
  if (current?.hold) setTimeout(answer, 20, fn);
  else if (current?.fail) process.exit(1);
  else fn();
};
const later = (fn) => login && login.slowMs ? setTimeout(fn, login.slowMs) : answer(fn);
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
    : { rate_limits_available: true, rate_limits: { five_hour: { utilization: login.used, status: login.status, resets_at: ${JSON.stringify(resetIso)} }, seven_day: login.week === undefined ? null : { utilization: login.week, resets_at: ${JSON.stringify(resetIso)} } } }));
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
    : { id, result: { rateLimits: { limitId: "codex", primary: { usedPercent: login.used, windowDurationMins: 300, resetsAt: ${Math.floor(Date.parse(resetIso) / 1000)} }, secondary: login.week === undefined ? null : { usedPercent: login.week, windowDurationMins: 10080, resetsAt: ${Math.floor(Date.parse(resetIso) / 1000)} } } } })));
});
`,
  },
  agy: {
    script: (marker, calls, resetIso) => `${preamble("agy", marker, calls)}
if (process.argv.slice(2).join(" ") !== "-p /usage") process.exit(1);
later(() => {
  if (login === null) return;
  console.log("Gemini Models\\tWeekly Limit Remaining\\t" + (100 - login.used) + "%\\t${resetIso}");
  if (login.week !== undefined) console.log("Claude and GPT models\\tWeekly Limit Remaining\\t" + (100 - login.week) + "%\\t${resetIso}");
});
`,
  },
};

const QUOTA_VENDORS: readonly AgentVendor[] = VENDOR_LIST.filter((v) => v.quota !== undefined).map((v) => v.id);

type EventBody = DriverEvent extends infer E ? E extends DriverEvent ? Omit<E, "at"> : never : never;

const TURN_OK: EventBody = { type: "turn.ended", ok: true, interrupted: false, messageIds: [], durationMs: 1 };
const LIMIT_ERROR = "You've reached your limit";

const turnFailed = (message: string): EventBody => ({ type: "turn.ended", ok: false, interrupted: false, messageIds: [], durationMs: 1, error: { subtype: "error", message } });

const limitInfo = (windows: RateLimitInfo["windows"], status = Object.values(windows).some((w) => w.status === "rejected") ? "rejected" : "allowed"): RateLimitInfo =>
  ({ status, resetsAt: null, windows });

interface Rig {
  readonly service: ProviderQuota;
  readonly observed: ObservedQuotaStore;
  now(): number;
  window(utilization: number): RateLimitWindow;
  /** Delivers one driver event at the current clock through the daemon's quota observer. */
  emit(sessionId: SessionId, event: EventBody, model?: string): void;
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
  const observed: ObservedQuotaStore = createObservedQuotaStore({ now: () => now });
  const service: ProviderQuota = createProviderQuota(runtime, {
    now: () => now,
    evidence: observed.usageEvidence,
    onFetched: (v, response, probedAt) => void observed.reconcileFetched(v, response, probedAt, now),
  });
  services.push(service);
  const models = new Map<SessionId, string | null>();
  const observe = createDriverQuotaObserver({
    sessions: { get: (id) => ({ vendor, model: models.get(id) ?? null }) },
    models: { current: () => null, report: () => undefined },
    observedQuota: observed,
  });
  const login = (next: Login | null) => {
    if (next === null) rmSync(marker, { force: true });
    else writeFileSync(marker, JSON.stringify(next));
  };
  login(initial);
  return {
    service,
    observed,
    now: () => now,
    window: (utilization) => ({ utilization, resetsAt: Date.parse(resetIso) / 1000, status: utilization >= 1 ? "rejected" : "allowed" }),
    emit(sessionId, event, model) {
      models.set(sessionId, model ?? null);
      observe(sessionId, { ...event, at: now } as DriverEvent);
    },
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

function windowsOf(response: QuotaResponse): Record<string, Record<string, number>> {
  return Object.fromEntries(response.groups.map((g) => [g.id, Object.fromEntries(Object.entries(g.windows).map(([key, w]) => [key, Math.round(w.utilization * 100)]))]));
}

/** What `hub models` reports without forcing a probe. */
const hubQuota = async (t: Rig, vendor: AgentVendor) =>
  (await prepareModelQuotas({ observed: t.observed, getSnapshot: t.service.getSnapshot, now: t.now }, vendor, false, new AbortController().signal))?.[vendor];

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
    const week = { status: "rejected", utilization: 1, resetsAt: t.now() / 1000 + 8 };
    t.emit(1, { type: "rate_limit", info: limitInfo({ five_hour: { ...week, resetsAt: t.now() / 1000 + 3 }, seven_day: week }) });
    t.advance(4000);
    t.emit(1, { type: "rate_limit", info: limitInfo({ five_hour: t.window(0) }) });
    expect(windowsOf(t.service.snapshot())).toEqual({ codex: { five_hour: 0, seven_day: 100 } });
    t.advance(5000);
    expect(windowsOf(t.service.snapshot())).toEqual({ codex: { five_hour: 0 } });
  });

  it("requires a strictly later reading to recover from a limit", () => {
    const t = rig("claude", null);
    const allowed: EventBody = { type: "rate_limit", info: limitInfo({ five_hour: t.window(0.88) }) };
    t.emit(1, allowed);
    t.emit(1, turnFailed(LIMIT_ERROR));
    t.emit(1, allowed);
    expect(windowsOf(t.service.snapshot())).toEqual({ claude: { unscoped: 100 } });
    t.advance(1);
    t.emit(1, allowed);
    expect(windowsOf(t.service.snapshot())).toEqual({ claude: { five_hour: 88 } });
  });

  it("keeps the fresh secondary window when a turn error confirms the primary limit", () => {
    const t = rig("claude", null);
    t.emit(1, { type: "rate_limit", info: limitInfo({ five_hour: t.window(1), seven_day: t.window(0.18) }) });
    t.emit(1, turnFailed(LIMIT_ERROR));
    expect(windowsOf(t.service.snapshot())).toEqual({ claude: { five_hour: 100, seven_day: 18 } });
  });

  it("has a login fixture for every vendor that declares quota", () => {
    expect(Object.keys(FIXTURES).sort()).toEqual([...QUOTA_VENDORS].sort());
  });

  it("publishes live usage before the next probe and forgets it with the probe when the account changes", async () => {
    const t = rig("claude", { used: 40, week: 10 });
    await t.service.requestRefresh();
    t.advance(1000);
    t.emit(1, { type: "rate_limit", info: limitInfo({ five_hour: t.window(0.88) }) });
    expect(windowsOf(t.service.snapshot())).toEqual({ claude: { five_hour: 88, seven_day: 10 } });
    expect((await t.service.getSnapshot()).response.groups[0]?.windows.five_hour?.utilization).toBe(0.4);
    t.observed.clearVendor("claude");
    expect(windowsOf(t.service.snapshot())).toEqual({ claude: { five_hour: 40, seven_day: 10 } });
    t.service.clearVendor("claude");
    expect(t.service.snapshot().groups).toEqual([]);
  });

  it("expires a live reading and probes again when a window resets early", async () => {
    const t = rig("claude", { used: 5 });
    t.emit(1, { type: "rate_limit", info: limitInfo({ five_hour: { ...t.window(0.8), resetsAt: t.now() / 1000 + 1 } }) });
    t.advance(2000);
    expect(t.service.snapshot().groups).toEqual([]);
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

describe("Usage projects probe readings, live readings and the limit gate at read time", () => {
  it.each(["claude", "codex"] as const)("keeps %s's full window when the turn that filled it succeeds", async (vendor) => {
    const t = rig(vendor, { used: 88, week: 18 });
    await t.service.requestRefresh();
    t.emit(1, { type: "message.processing", messageIds: [1] });
    t.advance(1000);
    t.emit(1, { type: "rate_limit", info: limitInfo({ five_hour: t.window(1), seven_day: t.window(0.18) }) });
    t.advance(1000);
    t.emit(1, TURN_OK);
    expect(usedOf(t.service.snapshot(), vendor)).toEqual([100, 18]);
    expect(t.observed.getActive(vendor)).toBeNull();
  });

  it("keeps another session's newer limit when an older turn succeeds", async () => {
    const t = rig("claude", null);
    t.emit(1, { type: "message.processing", messageIds: [1] });
    t.advance(1000);
    t.emit(2, { type: "message.processing", messageIds: [2] });
    t.emit(2, { type: "rate_limit", info: limitInfo({ five_hour: t.window(1) }) });
    t.advance(1000);
    t.emit(1, TURN_OK);
    expect(usedOf(t.service.snapshot(), "claude")).toEqual([100]);
  });

  it("drops a full probe once a later turn succeeds, probes again, and never revives the cleared gate", async () => {
    const t = rig("claude", { used: 100 });
    await t.service.requestRefresh();
    expect(usedOf(t.service.snapshot(), "claude")).toEqual([100]);
    t.advance(1000);
    t.emit(1, { type: "turn.started" });
    t.advance(1000);
    t.emit(1, TURN_OK);
    expect(t.service.snapshot().groups).toEqual([]);
    t.login({ used: 3, hold: true });
    expect(await t.service.getSnapshot({ vendor: "claude", timeoutMs: 0 })).toEqual({ response: { groups: [] }, probedAt: {} });
    t.login({ used: 3 });
    await hubQuota(t, "claude");
    expect(t.observed.getActive("claude")).toBeNull();
    expect(usedOf(t.service.snapshot(), "claude")).toEqual([3]);
    expect(t.calls("claude")).toBe(2);
  });

  it("limits only the failing Antigravity group and clears only the recovered one", async () => {
    const t = rig("agy", { used: 40, week: 30 });
    await t.service.requestRefresh();
    t.advance(1000);
    t.emit(1, turnFailed("Third-party quota reached"), "claude-opus-5-5");
    expect(windowsOf(t.service.snapshot())).toEqual({ gemini: { seven_day: 40 }, claude_gpt: { unscoped: 100 } });
    t.emit(2, turnFailed("Individual quota reached"), "gemini-3-pro");
    expect(windowsOf(t.service.snapshot())).toEqual({ gemini: { unscoped: 100 }, claude_gpt: { unscoped: 100 } });
    t.advance(1000);
    t.emit(2, { type: "turn.started" }, "gemini-3-pro");
    t.emit(2, TURN_OK, "gemini-3-pro");
    expect(windowsOf(t.service.snapshot())).toEqual({ claude_gpt: { unscoped: 100 } });
  });

  it("applies a vendor-wide Antigravity limit to every group", () => {
    const t = rig("agy", null);
    t.emit(1, turnFailed("Individual quota reached"));
    expect(windowsOf(t.service.snapshot())).toEqual({ gemini: { unscoped: 100 }, claude_gpt: { unscoped: 100 } });
  });

  it("replaces every percentage with one limit after an error that names no window, then probes on open", async () => {
    const t = rig("claude", { used: 88, week: 18 });
    await t.service.requestRefresh();
    t.advance(1000);
    t.emit(1, turnFailed(LIMIT_ERROR));
    expect(windowsOf(t.service.snapshot())).toEqual({ claude: { unscoped: 100 } });
    t.login({ used: 7, week: 8 });
    t.advance(1000);
    await t.service.requestRefresh();
    expect(t.calls("claude")).toBe(2);
    expect(windowsOf(t.service.snapshot())).toEqual({ claude: { five_hour: 7, seven_day: 8 } });
  });

  it("never falls back to the percentage read before a windowless limit that the same turn survived", async () => {
    const t = rig("claude", { used: 88 });
    await t.service.requestRefresh();
    t.emit(1, { type: "message.processing", messageIds: [1] });
    t.advance(1000);
    t.emit(1, { type: "rate_limit", info: limitInfo({}, "rejected") });
    t.emit(1, TURN_OK);
    expect(t.service.snapshot().groups).toEqual([]);
    t.advance(1);
    await t.service.requestRefresh();
    expect(t.calls("claude")).toBe(2);
  });

  it("ignores a lower percentage from a probe that started before the limit", async () => {
    const t = rig("claude", { used: 88, hold: true });
    const pending = t.service.requestRefresh();
    await expect.poll(() => t.calls("claude")).toBe(1);
    t.advance(1000);
    t.emit(1, turnFailed(LIMIT_ERROR));
    t.login({ used: 88 });
    await pending;
    expect(windowsOf(t.service.snapshot())).toEqual({ claude: { unscoped: 100 } });
    expect(t.observed.getActive("claude")).not.toBeNull();
  });

  it("shows an active limit while a probe runs and after it fails, for at most the gate's own lifetime", async () => {
    const t = rig("claude", { used: 88, hold: true });
    t.emit(1, turnFailed(LIMIT_ERROR));
    t.advance(QUOTA_FRESH_TTL_MS + 1000);
    const pending = t.service.requestRefresh();
    await expect.poll(() => t.calls("claude")).toBe(1);
    const running = t.service.snapshot();
    expect(windowsOf(running)).toEqual({ claude: { unscoped: 100 } });
    expect(statusOf(running, "claude")).toMatchObject({ refreshing: true, fetchedAt: t.now() });
    t.login({ used: 88, fail: true });
    await pending;
    const failed = t.service.snapshot();
    expect(statusOf(failed, "claude")).toMatchObject({ refreshing: false, lastAttempt: { outcome: "failed" } });
    expect(windowsOf(failed)).toEqual({ claude: { unscoped: 100 } });
    t.advance(OBSERVED_QUOTA_FALLBACK_TTL_MS);
    expect(t.service.snapshot().groups).toEqual([]);
  });

  it("shows an unexpired persisted limit right after a restart, without its old percentages", () => {
    const t = rig("claude", null);
    const at = t.now();
    t.observed.hydrateFromRateLimits([{ vendor: "claude", updatedAt: at - 60_000, rateLimit: limitInfo({ five_hour: t.window(1), seven_day: t.window(0.18) }) }], at);
    expect(windowsOf(t.service.snapshot())).toEqual({ claude: { five_hour: 100 } });
  });

  it.each(["claude", "codex"] as const)("voids %s's slow full probe once a later reading and turn contradict it", async (vendor) => {
    const t = rig(vendor, { used: 100, week: 18, hold: true });
    const pending = t.service.requestRefresh();
    await expect.poll(() => t.calls(vendor)).toBe(1);
    t.advance(1000);
    t.emit(1, { type: "message.processing", messageIds: [1] });
    t.emit(1, { type: "rate_limit", info: limitInfo({ five_hour: t.window(0.08), seven_day: t.window(0.18) }) });
    t.emit(1, TURN_OK);
    t.login({ used: 9, week: 18 });
    await pending;
    expect.soft(usedOf(t.service.snapshot(), vendor)).toEqual([8, 18]);
    expect.soft(t.observed.getActive(vendor)).toBeNull();
    const models = await hubQuota(t, vendor);
    expect(models).toMatchObject({ status: "ok", windows: [{ utilization: 0.08 }, { utilization: 0.18 }] });
    expect(t.observed.getActive(vendor)).toBeNull();
  });

  it("keeps a slow full probe out of the dispatch gate on a later reading alone", async () => {
    const t = rig("claude", { used: 100, hold: true });
    const pending = t.service.requestRefresh();
    await expect.poll(() => t.calls("claude")).toBe(1);
    t.advance(1000);
    t.emit(1, { type: "rate_limit", info: limitInfo({ five_hour: t.window(0.08) }) });
    t.login({ used: 9 });
    await pending;
    expect(t.observed.getActive("claude")).toBeNull();
  });

  it("still gates dispatch on a slow full probe that a later reading confirms", async () => {
    const t = rig("claude", { used: 100, hold: true });
    const pending = t.service.requestRefresh();
    await expect.poll(() => t.calls("claude")).toBe(1);
    t.emit(1, { type: "message.processing", messageIds: [1] });
    t.advance(1000);
    t.emit(1, { type: "rate_limit", info: limitInfo({ five_hour: t.window(1) }) });
    t.emit(1, TURN_OK);
    t.login({ used: 100 });
    await pending;
    expect(t.observed.getActive("claude")).toMatchObject({ kind: "limited", rejectedWindows: ["five_hour"] });
    expect(usedOf(t.service.snapshot(), "claude")).toEqual([100]);
  });

  it("probes once more when a turn that succeeded during a full probe leaves nothing to show", async () => {
    const t = rig("agy", { used: 100, hold: true });
    const pending = t.service.requestRefresh();
    await expect.poll(() => t.calls("agy")).toBe(1);
    t.advance(1000);
    t.emit(1, { type: "turn.started" }, "gemini-3-pro");
    t.emit(1, TURN_OK, "gemini-3-pro");
    t.login({ used: 3 });
    await pending;
    expect(t.observed.getActiveBuckets("agy")).toEqual([]);
    expect(usedOf(t.service.snapshot(), "agy")).toEqual([3]);
    expect(t.calls("agy")).toBe(2);
  });

  it("never returns to a slow probe's older percentage after the later live reading expires", async () => {
    const t = rig("claude", { used: 40, hold: true });
    const pending = t.service.requestRefresh();
    await expect.poll(() => t.calls("claude")).toBe(1);
    t.advance(2000);
    t.emit(1, { type: "rate_limit", info: limitInfo({ five_hour: t.window(0.88) }) });
    t.advance(2000);
    t.login({ used: 90 });
    await pending;
    expect(usedOf(t.service.snapshot(), "claude")).toEqual([88]);
    t.advance(QUOTA_FRESH_TTL_MS - 1900);
    expect(t.service.snapshot().groups).toEqual([]);
    await t.service.requestRefresh();
    expect(t.calls("claude")).toBe(2);
    expect(usedOf(t.service.snapshot(), "claude")).toEqual([90]);
  });

  it("never returns to the live reading that a probe replaced after the next probe fails", async () => {
    const t = rig("claude", { used: 5 });
    t.emit(1, { type: "rate_limit", info: limitInfo({ five_hour: t.window(0.88) }) });
    t.advance(1000);
    await t.service.requestRefresh({ force: true });
    expect(usedOf(t.service.snapshot(), "claude")).toEqual([5]);
    t.login({ used: 5, fail: true });
    await t.service.requestRefresh({ force: true });
    expect(t.service.snapshot().groups).toEqual([]);
  });

  it("forgets a failed turn's start so the next success cannot date from it", () => {
    const t = rig("claude", null);
    t.emit(2, { type: "rate_limit", info: limitInfo({ five_hour: t.window(1) }) });
    t.advance(1000);
    t.emit(1, { type: "turn.started" });
    t.emit(1, turnFailed("boom"));
    t.advance(1000);
    t.emit(1, TURN_OK);
    expect(usedOf(t.service.snapshot(), "claude")).toEqual([100]);
  });
});
