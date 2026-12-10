import { describe, expect, it } from "vitest";
import { AGENT_VENDORS, bundledModelCatalog, type AgentVendor, type VendorAvailability } from "../../shared/vendors.ts";
import { createLedgerContext } from "../ledger/context.ts";
import { migrate, openDatabase } from "../store/index.ts";
import { createObservedQuotaStore } from "./observed-quota.ts";
import { checkVendorModelHealth, isRetryableVendorSwitchFailure } from "./vendor-health.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");

describe("checkVendorModelHealth & LedgerContext health queries", () => {
  it("unifies availability, wildcard '*', and scoped bucket quota/auth across all AGENT_VENDORS without hardcoded vendor lists", () => {
    for (const vendor of AGENT_VENDORS) {
      const store = createObservedQuotaStore({ now: () => NOW });
      const catalog = bundledModelCatalog(vendor);
      const firstModel = catalog.models[0]?.id ?? null;

      expect(
        checkVendorModelHealth({ availability: () => "not_installed", observedQuota: store, now: () => NOW }, vendor, firstModel),
      ).toEqual({ healthy: false, reason: "not_installed", availability: "not_installed" });

      expect(
        checkVendorModelHealth({ availability: () => "signed_out", observedQuota: store, now: () => NOW }, vendor, firstModel),
      ).toEqual({ healthy: false, reason: "signed_out", availability: "signed_out" });

      expect(
        checkVendorModelHealth({ availability: () => "available", observedQuota: store, now: () => NOW }, vendor, firstModel),
      ).toEqual({ healthy: true, availability: "available" });

      store.observeTurnError(vendor, "HTTP 429 rate_limit", { model: firstModel, at: NOW });
      const blocked = checkVendorModelHealth(
        { availability: () => "available", observedQuota: store, now: () => NOW + 1_000 },
        vendor,
        firstModel,
      );
      expect(blocked.healthy).toBe(false);
      if (!blocked.healthy) expect(blocked.reason).toBe("limited");
    }
  });

  it("dual-checks wildcard '*' and scoped model buckets (including defaultModelId fallback) and exposes queries on LedgerContext", () => {
    const db = openDatabase(":memory:");
    migrate(db);
    let now = NOW;
    const observedQuota = createObservedQuotaStore({ now: () => now });
    const availabilities = new Map<AgentVendor, VendorAvailability>([
      ["agy", "available"],
      ["pi", "available"],
    ]);

    const ctx = createLedgerContext(db, {
      now: () => now,
      observedQuota,
      models: {
        availability: (v) => availabilities.get(v) ?? "unknown",
        current: (v) =>
          v === "pi"
            ? { ...bundledModelCatalog("pi"), defaultModelId: "anthropic/claude-sonnet-5-5" }
            : bundledModelCatalog(v),
      },
    });

    // Scoped bucket limit on agy claude_gpt blocks Claude models on agy while leaving Gemini models healthy.
    observedQuota.observeTurnError("agy", "429 third-party quota reached", { model: "claude-opus-5-5", at: now });
    expect(ctx.vendorModelHealth("agy", "claude-sonnet-5-5")).toMatchObject({ healthy: false, reason: "limited" });
    expect(ctx.vendorModelHealth("agy", "gemini-4-neon")).toEqual({ healthy: true, availability: "available" });

    // Wildcard '*' limit on agy also blocks Gemini models even though 'gemini' bucket itself has no entry.
    observedQuota.observeTurnError("agy", "429 global quota exceeded", { model: null, at: now + 100 });
    expect(ctx.vendorModelHealth("agy", "gemini-4-neon")).toMatchObject({ healthy: false, reason: "limited" });

    // Bucket-scoped auth failure on pi's defaultModelId blocks model=null while leaving openai/* healthy.
    observedQuota.observeTurnError("pi", "401 invalid_api_key", {
      subtype: "auth_required",
      model: "anthropic/claude-sonnet-5-5",
      at: now + 200,
    });
    expect(ctx.vendorModelHealth("pi", null)).toMatchObject({ healthy: false, reason: "auth_failed" });
    expect(ctx.vendorQuotaBlock("pi", null)?.bucket).toBe("anthropic");
    expect(ctx.vendorModelHealth("pi", "openai/gpt-5")).toEqual({ healthy: true, availability: "available" });
    expect(ctx.vendorQuotaBlock("pi", "openai/gpt-5")).toBeNull();

    db.close();
  });

  it("classifies only auth, quota, and missing (excluding 403 account_blocked and sandbox failures) as retryable vendor switch failures", () => {
    expect(isRetryableVendorSwitchFailure("quota_exceeded: 429 rate_limit", "claude")).toBe(true);
    expect(isRetryableVendorSwitchFailure("auth_failed: 401 unauthorized", "codex")).toBe(true);
    expect(isRetryableVendorSwitchFailure("claude_not_found: spawn claude ENOENT", "claude")).toBe(true);
    expect(isRetryableVendorSwitchFailure("auth_failed: 403 PERMISSION_DENIED", "agy")).toBe(false);
    expect(isRetryableVendorSwitchFailure("spawn_failed: exited with code 1", "claude")).toBe(false);
    expect(isRetryableVendorSwitchFailure("sandbox-exec: sandbox_apply: Operation not permitted", "claude")).toBe(false);
    expect(isRetryableVendorSwitchFailure("sandbox_unavailable: no os sandbox", "pi")).toBe(false);
  });
});
