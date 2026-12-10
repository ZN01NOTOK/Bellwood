import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import type { QuotaResponse } from "../../shared/api.ts";
import { DriverError } from "../../shared/driver.ts";
import type { HubVendorModels } from "../../shared/hub.ts";
import { MODEL_CATALOG_FINGERPRINT_COOLDOWN_MS, OBSERVED_AUTH_FALLBACK_TTL_MS } from "../../shared/limits.ts";
import {
  AGENT_VENDORS,
  WILDCARD_QUOTA_BUCKET,
  bundledModelCatalog,
  fetchedGroupBucket,
  resolveQuotaBucket,
  vendorFailureOf,
  vendorStatusScope,
  type AgentVendor,
  type ModelCatalog,
  type VendorAvailability,
} from "../../shared/vendors.ts";
import { createModelCatalogs } from "../driver/model-catalog.ts";
import { workerOpsFixture } from "../ledger/test-helpers.ts";
import { removeTreeWithRetry } from "../platform/index.ts";
import { createSessionStore } from "../store/session-store.ts";
import { createDriverQuotaObserver } from "./driver-observer.ts";
import {
  createObservedQuotaStore,
  loadPersistedSessionRateLimits,
  mergeVendorQuota,
  observeDriverQuota,
  parseQuotaResetAt,
} from "./observed-quota.ts";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const CLAUDE_GPT_RESET = Date.parse("2026-12-02T14:20:00Z") / 1000;
const GEMINI_RESET = Date.parse("2026-12-01T15:00:00Z") / 1000;

describe("model-level quota buckets regression", () => {
  let f: ReturnType<typeof workerOpsFixture>;
  beforeEach(() => { f = workerOpsFixture(); });
  afterEach(() => f.close());

  it("parses relative reset durations including days, hours, minutes, and seconds", () => {
    expect(
      parseQuotaResetAt("⚠️ Third-party quota reached. Please switch to Gemini models. Resets in 2h15m30s.", NOW),
    ).toBe(NOW / 1000 + 2 * 3600 + 15 * 60 + 30);
    expect(
      parseQuotaResetAt("⚠️ Individual quota reached. Resets in 1d4h20m.", NOW),
    ).toBe(NOW / 1000 + 86_400 + 4 * 3600 + 20 * 60);
    expect(parseQuotaResetAt("Resets in 45m.", NOW)).toBe(NOW / 1000 + 45 * 60);
    expect(parseQuotaResetAt("Resets in 30s.", NOW)).toBe(NOW / 1000 + 30);
    expect(parseQuotaResetAt("Resets in 0s.", NOW)).toBeNull();
  });

  it("scans past earlier non-timestamp reset and try-again mentions across relative, ISO, epoch, calendar, and clock formats", () => {
    const agyNotice = "⚠️ Third-party quota reached. Please switch to Gemini models or wait for quota reset. Resets in 1d4h20m.";
    const agySpacedNotice = "⚠️ Third-party quota reached. Please switch to Gemini models or wait for quota reset. Resets in 1d 4h 20m.";
    const expectedAgyReset = NOW / 1000 + 86_400 + 4 * 3600 + 20 * 60;
    expect(parseQuotaResetAt(agyNotice, NOW)).toBe(expectedAgyReset);
    expect(parseQuotaResetAt(agySpacedNotice, NOW)).toBe(expectedAgyReset);

    const store = createObservedQuotaStore({ now: () => NOW });
    expect(
      store.observeTurnError("agy", agyNotice, { subtype: "quota_exceeded", model: "claude-opus-5-5", at: NOW }),
    ).toMatchObject({
      vendor: "agy",
      bucket: "claude_gpt",
      kind: "limited",
      resetsAt: expectedAgyReset,
      expiresAt: expectedAgyReset * 1000,
    });

    expect(parseQuotaResetAt("Quota will reset automatically. Resets at 2026-12-02T14:20:00Z", NOW)).toBe(CLAUDE_GPT_RESET);
    expect(parseQuotaResetAt("Quota will reset soon. Resets 7:10pm (Asia/Shanghai)", NOW)).toBe(
      Date.parse("2026-12-01T11:10:00Z") / 1000,
    );
    expect(parseQuotaResetAt(`Limit reset pending. reset_at: ${CLAUDE_GPT_RESET}`, NOW)).toBe(CLAUDE_GPT_RESET);
    expect(parseQuotaResetAt("Waiting for quota reset. Resets Dec 2nd, 2026 10:19 AM (Asia/Shanghai)", NOW)).toBe(
      Date.parse("2026-12-02T02:19:00Z") / 1000,
    );
    expect(parseQuotaResetAt("Please try again later or try again in 45m.", NOW)).toBe(NOW / 1000 + 45 * 60);
    expect(
      parseQuotaResetAt("Request rejected; try again later. You can try again at Dec 2nd, 2026 10:19 AM.", NOW, "Asia/Shanghai"),
    ).toBe(Date.parse("2026-12-02T02:19:00Z") / 1000);
  });

  it("clears stale bucket auth on newer same-bucket quota or rate-limit events while guarding late events and sibling buckets", async () => {
    const observed = createObservedQuotaStore({ now: f.now });
    const t0 = f.now();
    const t1 = t0 + 60_000;
    const expectedReset = t1 / 1000 + 2 * 3600;

    observed.observeTurnError("pi", "HTTP 401 invalid_api_key", { model: "anthropic/claude-sonnet-5-5", at: t0 });

    observed.observeTurnError("pi", "HTTP 429 quota exceeded. Resets in 2h.", { model: "anthropic/claude-sonnet-5-5", at: t0 - 5_000 });
    expect(observed.getActive("pi", { bucket: "anthropic", at: t0 + 1_000 })?.kind).toBe("auth_failed");
    observed.observeRateLimit(
      "pi",
      { status: "rejected", resetsAt: expectedReset, windows: { five_hour: { utilization: 1, resetsAt: expectedReset, status: "rejected" } } },
      { model: "anthropic/claude-sonnet-5-5", at: t0 - 2_000 },
    );
    expect(observed.getActive("pi", { bucket: "anthropic", at: t0 + 1_000 })?.kind).toBe("auth_failed");
    observed.observeRateLimit("pi", { status: "allowed", resetsAt: null, windows: {} }, { model: "anthropic/claude-sonnet-5-5", at: t0 - 1_000 });
    expect(observed.getActive("pi", { bucket: "anthropic", at: t0 + 1_000 })?.kind).toBe("auth_failed");

    observed.observeTurnError("pi", "HTTP 429 quota exceeded. Resets in 1h.", { model: "deepseek/deepseek-v4-pro", at: t1 });
    observed.observeRateLimit("pi", { status: "allowed", resetsAt: null, windows: {} }, { model: "deepseek/deepseek-v4-pro", at: t1 + 1_000 });
    expect(observed.getActive("pi", { bucket: "anthropic", at: t1 + 1_000 })?.kind).toBe("auth_failed");

    const limited = observed.observeTurnError("pi", "HTTP 429 quota exceeded. Resets in 2h.", {
      model: "anthropic/claude-sonnet-5-5",
      at: t1,
    });
    expect(limited).toMatchObject({ bucket: "anthropic", kind: "limited", resetsAt: expectedReset });
    expect(observed.getActive("pi", { bucket: "anthropic", at: t1 + 1_000 })).toMatchObject({
      bucket: "anthropic",
      kind: "limited",
      resetsAt: expectedReset,
    });

    const api = f.api({
      quota: { observed, now: () => t1 + 1_000, getSnapshot: async () => ({ response: { groups: [] }, probedAt: {} }) },
    });
    const res = (await api("models", { vendor: "pi" })).json() as { ok: true; text: string };
    const anthropicLine = res.text.split("\n").find((l) => l.includes("anthropic/claude-sonnet-5-5"));
    expect(anthropicLine).toContain("，状态: 限额已用完");
    expect(anthropicLine).not.toContain("鉴权失败");

    observed.observeTurnError("pi", "HTTP 401 invalid_api_key", { model: "anthropic/claude-sonnet-5-5", at: t1 - 10_000 });
    expect(observed.getActive("pi", { bucket: "anthropic", at: t1 + 2_000 })?.kind).toBe("limited");

    const winStore = createObservedQuotaStore({ now: () => NOW });
    winStore.observeRateLimit(
      "pi",
      {
        status: "rejected",
        resetsAt: CLAUDE_GPT_RESET,
        windows: { five_hour: { utilization: 1, resetsAt: CLAUDE_GPT_RESET, status: "rejected" } },
      },
      { model: "anthropic/claude-sonnet-5-5", at: NOW },
    );
    winStore.observeTurnError("pi", "HTTP 401 invalid_api_key", { model: "anthropic/claude-sonnet-5-5", at: NOW + 10_000 });
    expect(winStore.getActive("pi", { bucket: "anthropic", at: NOW + 11_000 })?.kind).toBe("auth_failed");
    const inherited = winStore.observeTurnError("pi", "HTTP 429 quota exceeded", {
      model: "anthropic/claude-sonnet-5-5",
      at: NOW + 20_000,
    });
    expect(inherited).toMatchObject({
      bucket: "anthropic",
      kind: "limited",
      resetsAt: CLAUDE_GPT_RESET,
      expiresAt: CLAUDE_GPT_RESET * 1000,
    });

    const rlStore = createObservedQuotaStore({ now: () => NOW });
    rlStore.observeTurnError("pi", "HTTP 401 invalid_api_key", { model: "anthropic/claude-sonnet-5-5", at: NOW });
    rlStore.observeRateLimit(
      "pi",
      {
        status: "rejected",
        resetsAt: CLAUDE_GPT_RESET,
        windows: { five_hour: { utilization: 1, resetsAt: CLAUDE_GPT_RESET, status: "rejected" } },
      },
      { model: "anthropic/claude-sonnet-5-5", at: NOW },
    );
    expect(rlStore.getActive("pi", { bucket: "anthropic", at: NOW + 1_000 })).toMatchObject({
      bucket: "anthropic",
      kind: "limited",
      resetsAt: CLAUDE_GPT_RESET,
    });

    rlStore.observeTurnError("pi", "HTTP 401 invalid_api_key", { model: "deepseek/deepseek-v4-pro", at: NOW });
    rlStore.observeRateLimit(
      "pi",
      { status: "allowed", resetsAt: null, windows: {} },
      { model: "deepseek/deepseek-v4-pro", at: NOW + 5_000 },
    );
    expect(rlStore.getActive("pi", { bucket: "deepseek", at: NOW + 6_000 })).toBeNull();
  });

  it("classifies auth_required and auth required strings as auth failures", () => {
    expect(vendorFailureOf("auth_required: token expired", "pi")).toEqual({ kind: "auth", serviceName: "Pi" });
    expect(vendorFailureOf("Auth required for provider", "opencode")).toEqual({ kind: "auth", serviceName: "OpenCode" });
  });

  it("reports agy partial status when only claude_gpt group is exhausted and keeps Gemini models clean", async () => {
    const observed = createObservedQuotaStore({ now: f.now });
    const fetched: QuotaResponse = {
      groups: [
        { vendor: "agy", id: "gemini", windows: { five_hour: { utilization: 0.1, resetsAt: GEMINI_RESET, status: "allowed" } } },
        { vendor: "agy", id: "claude_gpt", windows: { five_hour: { utilization: 1, resetsAt: CLAUDE_GPT_RESET, status: "rejected" } } },
      ],
    };
    const api = f.api({
      quota: {
        observed,
        now: f.now,
        getSnapshot: async () => ({ response: fetched, probedAt: { agy: f.now() } }),
      },
    });

    const result = (await api("models", { vendor: "agy" })).json() as {
      ok: true;
      text: string;
      data: { vendors: HubVendorModels[] };
    };

    expect(result.data.vendors[0]?.quota?.status).toBe("partial");
    const lines = result.text.split("\n");
    expect(lines[0]).toContain("状态: 部分受限");
    expect(lines.find((l) => l.includes("claude-opus-5-5"))).toContain("，状态: 限额已用完（重置：2026-12-02T14:20:00.000Z）");
    expect(lines.find((l) => l.includes("claude-sonnet-5-5"))).toContain("，状态: 限额已用完");
    expect(lines.find((l) => l.includes("gemini-4-neon"))).not.toContain("限额已用完");
    expect(lines.find((l) => l.includes("gemini-4-carbon"))).not.toContain("限额已用完");
    expect(lines.find((l) => l.includes("gemini-4-hydrogen"))).not.toContain("限额已用完");
  });

  it("isolates agy runtime errors and successes across claude_gpt and gemini buckets and resolves third-party errorPattern", () => {
    const store = createObservedQuotaStore({ now: () => NOW });
    const thirdPartyMsg = "⚠️ Third-party quota reached. Please switch to Gemini models. Resets in 2h.";
    const obs = store.observeTurnError("agy", thirdPartyMsg, { subtype: "quota_exceeded", model: "claude-opus-5-5-high", at: NOW });
    expect(obs).toMatchObject({
      vendor: "agy",
      bucket: "claude_gpt",
      kind: "limited",
      resetsAt: NOW / 1000 + 7200,
    });

    // Succeeding on Gemini must not clear claude_gpt.
    store.observeTurnSuccess("agy", { model: "gemini-4-neon" });
    expect(store.getActive("agy", { bucket: "claude_gpt", at: NOW + 1_000 })).not.toBeNull();
    expect(store.getActive("agy", { bucket: "gemini", at: NOW + 1_000 })).toBeNull();

    // Succeeding on another claude_gpt model clears claude_gpt.
    store.observeTurnSuccess("agy", { model: "claude-sonnet-5-5" });
    expect(store.getActive("agy", { bucket: "claude_gpt", at: NOW + 2_000 })).toBeNull();

    // Even when model is null, errorPattern resolves Third-party quota reached to claude_gpt.
    expect(store.observeTurnError("agy", thirdPartyMsg, { subtype: "quota_exceeded", model: null, at: NOW })?.bucket).toBe("claude_gpt");

    // GPT and unknown custom models map to their expected quota buckets.
    expect(resolveQuotaBucket("agy", "gpt-oss-120b")).toBe("claude_gpt");
    expect(resolveQuotaBucket("agy", "Custom-Model-X-high")).toBe("custom-model-x");
  });

  it("isolates cursor plan-limited models via subtype quota_exceeded and normalizes model family variants", async () => {
    const observed = createObservedQuotaStore({ now: f.now });
    observeDriverQuota(
      observed,
      "cursor",
      {
        type: "turn.ended",
        ok: false,
        interrupted: false,
        at: f.now(),
        messageIds: [],
        durationMs: 1,
        error: { subtype: "quota_exceeded", message: "Upgrade your plan to continue." },
      },
      { model: "claude-opus-5-5-thinking" },
    );

    expect(observed.getActive("cursor", { bucket: "claude-opus-5-5", at: f.now() })).toMatchObject({
      bucket: "claude-opus-5-5",
      kind: "limited",
      reason: "Upgrade your plan to continue.",
    });

    const api = f.api({
      quota: { observed, now: f.now, getSnapshot: async () => ({ response: { groups: [] }, probedAt: {} }) },
    });
    const res = (await api("models", { vendor: "cursor" })).json() as {
      ok: true;
      text: string;
      data: { vendors: HubVendorModels[] };
    };
    const lines = res.text.split("\n");
    expect(lines[0]).toContain("状态: 部分受限");
    expect(lines.find((l) => l.includes("claude-opus-5-5"))).toContain("，状态: 限额已用完（Upgrade your plan to continue.）");
    expect(lines.find((l) => l.includes("composer-2.5"))).not.toContain("限额已用完");
    expect(lines.find((l) => l.includes("gemini-3.8-flash"))).not.toContain("限额已用完");

    // Succeeding on the same model family clears the bucket.
    observed.observeTurnSuccess("cursor", { model: "claude-opus-5-5-fast" });
    expect(observed.getActive("cursor", { bucket: "claude-opus-5-5", at: f.now() })).toBeNull();

    // Unlisted default auto bucket surfaces in the header note.
    observed.observeTurnError("cursor", "Upgrade your plan to continue.", { subtype: "quota_exceeded", model: "default[]", at: f.now() });
    const autoRes = (await api("models", { vendor: "cursor" })).json() as { ok: true; text: string };
    expect(autoRes.text.split("\n")[0]).toContain("状态: 部分受限（auto 限额已用完）");
  });

  it("isolates pi and opencode multi-upstream auth_failed and quota buckets and surfaces unlisted buckets in header", async () => {
    const observed = createObservedQuotaStore({ now: f.now });
    observed.observeTurnError("pi", "HTTP 401 invalid_api_key", { model: "anthropic/claude-sonnet-5-5", at: f.now() });
    observed.observeTurnError("pi", "auth_required: missing token", { subtype: "auth_required", model: "magpie/foo-1", at: f.now() });
    observed.observeTurnError("opencode", "HTTP 429 quota exceeded", { model: "anthropic/claude-opus-5-5", at: f.now() });

    const api = f.api({
      quota: { observed, now: f.now, getSnapshot: async () => ({ response: { groups: [] }, probedAt: {} }) },
    });

    const piRes = (await api("models", { vendor: "pi" })).json() as { ok: true; text: string; data: { vendors: HubVendorModels[] } };
    const piLines = piRes.text.split("\n");
    expect(piLines[0]).toContain("状态: 部分受限（magpie 鉴权失败）");
    expect(piLines.find((l) => l.includes("anthropic/claude-sonnet-5-5"))).toContain("，状态: 鉴权失败（HTTP 401 invalid_api_key）");
    expect(piLines.find((l) => l.includes("anthropic/claude-opus-5-5"))).toContain("，状态: 鉴权失败");
    expect(piLines.find((l) => l.includes("deepseek/deepseek-v4-pro"))).not.toContain("鉴权失败");
    expect(piLines.find((l) => l.includes("openai/gpt-5.4"))).not.toContain("鉴权失败");

    // Auth failure expires after OBSERVED_AUTH_FALLBACK_TTL_MS.
    expect(observed.getActive("pi", { bucket: "anthropic", at: f.now() + OBSERVED_AUTH_FALLBACK_TTL_MS - 1 })?.kind).toBe("auth_failed");
    expect(observed.getActive("pi", { bucket: "anthropic", at: f.now() + OBSERVED_AUTH_FALLBACK_TTL_MS })).toBeNull();

    // OpenCode anthropic quota does not pollute opencode/big-pickle.
    const ocRes = (await api("models", { vendor: "opencode" })).json() as { ok: true; text: string };
    expect(ocRes.text.split("\n")[0]).toContain("状态: 部分受限（anthropic 限额已用完）");
    expect(ocRes.text.split("\n").find((l) => l.includes("opencode/big-pickle"))).not.toContain("限额已用完");
  });

  it("clears pi bucket auth failures via onProbeStateChanged when auth.json changes without clearing quota limits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-probe-state-"));
    onTestFinished(async () => { await removeTreeWithRetry(dir); });
    const modelsFile = join(dir, "models.json");
    const authFile = join(dir, "auth.json");
    writeFileSync(modelsFile, "{}");
    writeFileSync(authFile, JSON.stringify({ anthropic: { key: "old" } }));

    let now = NOW;
    const observed = createObservedQuotaStore({ now: () => now });
    observed.observeTurnError("pi", "401 invalid_api_key", { model: "anthropic/claude-sonnet-5-5", at: now });
    observed.observeTurnError("pi", "HTTP 429 rate limit", { model: "deepseek/deepseek-v4-pro", at: now });

    const probeStateChanges: AgentVendor[] = [];
    const catalogs = createModelCatalogs({
      now: () => now,
      sources: {
        pi: {
          query: async () => ({ ok: true }),
          parse: (): ModelCatalog => ({ ...bundledModelCatalog("pi"), source: "vendor" }),
          fingerprint: () => ({
            inputs: `models:${modelsFile}`,
            probeState: `auth:${writeStateVersion}`,
          }),
        },
      },
      onInputsChanged: (v) => observed.clearVendor(v),
      onProbeStateChanged: (v) => {
        probeStateChanges.push(v);
        observed.clearVendorAuth(v);
      },
    });
    onTestFinished(() => catalogs.close());

    let writeStateVersion = 1;
    await catalogs.list({ vendor: "pi" });
    expect(observed.getActive("pi", { bucket: "anthropic", at: now })?.kind).toBe("auth_failed");
    expect(observed.getActive("pi", { bucket: "deepseek", at: now })?.kind).toBe("limited");

    // Simulate user updating ~/.pi/agent/auth.json (probeState only).
    writeStateVersion = 2;
    writeFileSync(authFile, JSON.stringify({ anthropic: { key: "new" } }));
    now += MODEL_CATALOG_FINGERPRINT_COOLDOWN_MS;
    await catalogs.list({ vendor: "pi" });

    expect(probeStateChanges).toEqual(["pi"]);
    expect(observed.getActive("pi", { bucket: "anthropic", at: now })).toBeNull();
    expect(observed.getActive("pi", { bucket: "deepseek", at: now })?.kind).toBe("limited");
  });

  it("buckets deepseek and kimi by provider prefix and collapses uniform listed limits to header", async () => {
    expect(resolveQuotaBucket("deepseek", "deepseek-v4-pro")).toBe("deepseek-official");
    expect(resolveQuotaBucket("deepseek", null)).toBe("deepseek-official");
    expect(resolveQuotaBucket("deepseek", '["openrouter","deepseek-v4"]')).toBe("openrouter");
    expect(resolveQuotaBucket("deepseek", "openrouter/deepseek-v4")).toBe("openrouter");
    expect(resolveQuotaBucket("kimi", "kimi-code/k3")).toBe("kimi-code");
    expect(resolveQuotaBucket("kimi", "k3")).toBe(WILDCARD_QUOTA_BUCKET);

    const observed = createObservedQuotaStore({ now: f.now });
    observed.observeTurnError("deepseek", "HTTP 429 quota exceeded", { model: "deepseek-v4-pro", at: f.now() });
    const api = f.api({
      quota: { observed, now: f.now, getSnapshot: async () => ({ response: { groups: [] }, probedAt: {} }) },
    });
    // Bundled deepseek models all share deepseek-official, so the header displays the limit without repeating per model.
    const dsRes = (await api("models", { vendor: "deepseek" })).json() as { ok: true; text: string };
    const dsLines = dsRes.text.split("\n");
    expect(dsLines[0]).toContain("状态: 限额已用完");
    expect(dsLines.slice(1).every((line) => !line.includes("限额已用完"))).toBe(true);
  });

  it("tracks default models from session.started and catalog fallback, cleans up on exit, and scopes vendor vs bucket auth", () => {
    const observed = createObservedQuotaStore({ now: () => NOW });
    const reported: Array<{ vendor: AgentVendor; availability: VendorAvailability }> = [];
    const sessionMap = new Map<number, { vendor: AgentVendor; model: string | null }>([
      [1, { vendor: "agy", model: null }],
      [2, { vendor: "pi", model: null }],
      [3, { vendor: "claude", model: null }],
    ]);
    const observer = createDriverQuotaObserver({
      sessions: { get: (id) => sessionMap.get(id) ?? null },
      models: {
        current: (v) => (v === "pi" ? { defaultModelId: "anthropic/claude-sonnet-5-5" } : null),
        report: (vendor, availability) => reported.push({ vendor, availability }),
      },
      observedQuota: observed,
    });

    // Session 1 (agy, session.model === null) reports claude-opus-5-5 via session.started.
    observer(1, { type: "session.started", resumed: false, model: "claude-opus-5-5", tools: [], at: NOW });
    observer(1, {
      type: "turn.ended",
      ok: false,
      interrupted: false,
      messageIds: [],
      durationMs: 1,
      at: NOW + 100,
      error: { subtype: "quota_exceeded", message: "limit reached" },
    });
    expect(observed.getActive("agy", { bucket: "claude_gpt", at: NOW + 200 })).not.toBeNull();
    expect(observed.getActive("agy", { bucket: "gemini", at: NOW + 200 })).toBeNull();

    // Session exit cleans up tracked active model.
    observer(1, { type: "session.exited", reason: "idle", exitCode: 0, signal: null, hadResult: true, messageIds: [], at: NOW + 300 });

    // Session 2 (pi, bucket-scoped auth) falls back to catalog defaultModelId and does NOT mark vendor signed_out.
    observer(2, {
      type: "turn.ended",
      ok: false,
      interrupted: false,
      messageIds: [],
      durationMs: 1,
      at: NOW + 400,
      error: { subtype: "auth_required", message: "token expired" },
    });
    expect(observed.getActive("pi", { bucket: "anthropic", at: NOW + 500 })?.kind).toBe("auth_failed");
    expect(reported.some((r) => r.vendor === "pi" && r.availability === "signed_out")).toBe(false);

    // Session 3 (claude, vendor-scoped auth) reports signed_out on subtype auth_required and does not store bucket auth.
    observer(3, {
      type: "turn.ended",
      ok: false,
      interrupted: false,
      messageIds: [],
      durationMs: 1,
      at: NOW + 600,
      error: { subtype: "auth_required", message: "please re-authenticate" },
    });
    expect(reported).toContainEqual({ vendor: "claude", availability: "signed_out" });
    expect(observed.getActiveBuckets("claude", NOW + 700)).toEqual([]);

    // 403 account_blocked must NOT mark vendor signed_out or record bucket auth_failed.
    reported.length = 0;
    observed.clearVendorAuth("pi");
    observer(3, {
      type: "turn.ended",
      ok: false,
      interrupted: false,
      messageIds: [],
      durationMs: 1,
      at: NOW + 800,
      error: { subtype: "account_blocked", message: "API Error: 403 PERMISSION_DENIED" },
    });
    observer(2, {
      type: "turn.ended",
      ok: false,
      interrupted: false,
      messageIds: [],
      durationMs: 1,
      at: NOW + 850,
      error: { subtype: "account_blocked", message: "HTTP 401 unauthorized for organization" },
    });
    expect(reported.some((r) => r.availability === "signed_out")).toBe(false);
    expect(observed.getActive("claude", { at: NOW + 900 })).toBeNull();
    expect(observed.getActive("pi", { bucket: "anthropic", at: NOW + 900 })).toBeNull();

    // Startup/send call errors (observeCallError) write through missing, vendor auth, bucket auth, and quota while keeping 403 account_blocked safe.
    sessionMap.set(4, { vendor: "codex", model: null });
    sessionMap.set(5, { vendor: "cursor", model: "gpt-5" });
    observer.observeCallError(4, new DriverError("codex_not_found", "/usr/bin/codex: ENOENT", "codex"), NOW + 1_000);
    expect(reported).toContainEqual({ vendor: "codex", availability: "not_installed" });

    reported.length = 0;
    observer.observeCallError(3, new DriverError("auth_failed", "claude exited before system/init: HTTP 403 PERMISSION_DENIED", "claude"), NOW + 1_100);
    observer.observeCallError(3, new DriverError("auth_failed", "account_blocked: workspace disabled", "claude"), NOW + 1_150);
    expect(reported).toEqual([]);
    expect(observed.getActive("claude", { at: NOW + 1_200 })).toBeNull();

    observer.observeCallError(3, new DriverError("auth_failed", "claude exited before system/init: Not logged in", "claude"), NOW + 1_300);
    expect(reported).toEqual([{ vendor: "claude", availability: "signed_out" }]);

    reported.length = 0;
    observer.observeCallError(2, new DriverError("auth_failed", "pi get_state failed: 401 invalid_api_key", "pi"), NOW + 1_400);
    expect(reported).toEqual([]);
    expect(observed.getActive("pi", { bucket: "anthropic", at: NOW + 1_450 })?.kind).toBe("auth_failed");

    observer.observeCallError(5, new DriverError("quota_exceeded", "cursor exited before init: 429 usage limit reached, resets in 30m", "cursor"), NOW + 1_500);
    expect(observed.getActive("cursor", { bucket: "gpt-5", at: NOW + 1_600 })).toMatchObject({
      kind: "limited",
      resetsAt: (NOW + 1_500) / 1000 + 1800,
    });
  });

  it("hydrates and clears SQLite persisted rate limits per bucket without cross-contaminating sibling buckets", () => {
    const sessions = createSessionStore(f.db, { now: () => NOW });
    const insertAgy = (model: string, tag: string) =>
      Number(
        f.db.run(
          `INSERT INTO agent_sessions (role, vendor, model, vendor_session_id, cwd, add_dirs, generation, status, created_at, updated_at)
           VALUES ('worker', 'agy', ?, ?, ?, '[]', 1, 'idle', ?, ?)`,
          model, tag, f.folder, NOW, NOW,
        ).lastInsertRowid,
      );
    const claudeSess = insertAgy("claude-opus-5-5", "agy-claude-1");
    const geminiSess = insertAgy("gemini-4-neon", "agy-gemini-1");
    sessions.update(claudeSess, {
      rateLimit: {
        status: "rejected",
        resetsAt: CLAUDE_GPT_RESET,
        windows: { five_hour: { utilization: 1, resetsAt: CLAUDE_GPT_RESET, status: "rejected" } },
      },
    });
    sessions.update(geminiSess, {
      rateLimit: {
        status: "allowed",
        resetsAt: GEMINI_RESET,
        windows: { five_hour: { utilization: 0.1, resetsAt: GEMINI_RESET, status: "allowed" } },
      },
    });

    const store = createObservedQuotaStore({ now: () => NOW, db: f.db });
    expect(store.hydrateFromRateLimits(loadPersistedSessionRateLimits(f.db), NOW)).toBe(1);
    expect(store.getActive("agy", { bucket: "claude_gpt", at: NOW })).toMatchObject({ resetsAt: CLAUDE_GPT_RESET });
    expect(store.getActive("agy", { bucket: "gemini", at: NOW })).toBeNull();

    // Succeeding on Gemini must not clear claude_gpt in memory or SQLite.
    store.observeTurnSuccess("agy", { model: "gemini-4-neon" });
    const restarted = createObservedQuotaStore({ now: () => NOW + 1_000, db: f.db });
    expect(restarted.hydrateFromRateLimits(loadPersistedSessionRateLimits(f.db), NOW + 1_000)).toBe(1);
    expect(restarted.getActive("agy", { bucket: "claude_gpt", at: NOW + 1_000 })).toMatchObject({ resetsAt: CLAUDE_GPT_RESET });
  });

  it("covers all AGENT_VENDORS with valid statusScope, bucket resolution, and mergeVendorQuota invariants", () => {
    for (const vendor of AGENT_VENDORS) {
      const scope = vendorStatusScope(vendor);
      expect(["vendor", "groups", "provider_prefix", "model"]).toContain(scope.quota);
      expect(["vendor", "bucket"]).toContain(scope.auth);
      expect(fetchedGroupBucket(vendor, vendor)).toBe(WILDCARD_QUOTA_BUCKET);
      expect(typeof resolveQuotaBucket(vendor, null)).toBe("string");
      expect(resolveQuotaBucket(vendor, null)).not.toBe("");

      const catalog = bundledModelCatalog(vendor);
      for (const m of catalog.models) {
        const bucket = resolveQuotaBucket(vendor, m.id);
        expect(bucket.length).toBeGreaterThan(0);
      }

      const store = createObservedQuotaStore({ now: () => NOW });
      const obs = store.observeTurnError(vendor, "HTTP 429: quota exceeded", {
        model: catalog.models[0]?.id ?? null,
        at: NOW,
      });
      expect(obs).not.toBeNull();
      const merged = mergeVendorQuota(vendor, store.getActiveBuckets(vendor, NOW), null, NOW);
      expect(merged).toBeDefined();
      expect(["limited", "partial"]).toContain(merged!.status);
    }
  });
});
