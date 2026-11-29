import { describe, expect, it } from "vitest";
import { healthEntryKey, normalizeHealthVendor, type HealthModule } from "./domain.ts";
import { describeFailure, MACOS_NESTED_SANDBOX_MESSAGE } from "./errors.ts";
import { AGENT_VENDORS, notFoundCode, VENDOR_FAILURE_SIGNS, vendorFailureOf, type AgentVendor } from "./vendors.ts";

const GENERIC_UNATTRIBUTED_CASES = [
  { raw: "spawn_failed: ACP process exited before initialization (code=1, signal=null)", kind: "start", expectedText: "服务没能启动" },
  { raw: "start_timeout: timed out waiting for ACP session initialization (12)", kind: "start", expectedText: "服务没能启动" },
  { raw: "error_during_execution: API Error: 529 Overloaded", kind: "busy", expectedText: "服务繁忙，稍后重试" },
  { raw: 'API Error: 500 {"type":"api_error"}', kind: "busy", expectedText: "服务繁忙，稍后重试" },
  { raw: "API Error: 429 rate_limit_error", kind: "quota", expectedText: "额度用完了" },
  { raw: "Credit balance is too low", kind: "quota", expectedText: "额度用完了" },
  { raw: "HTTP 401 unauthorized: not logged in", kind: "auth", expectedText: "未登录或鉴权失败" },
  { raw: "context_length_exceeded: prompt is too long", kind: "context", expectedText: "上下文超长" },
] as const;

describe("vendor error attribution (shared acceptance)", () => {
  it("never attributes unattributed generic failures (undefined or null vendor) to Claude or any single vendor", () => {
    for (const { raw, kind, expectedText } of GENERIC_UNATTRIBUTED_CASES) {
      expect(vendorFailureOf(raw), raw).toEqual({ kind, serviceName: null });
      for (const opts of [{ unknown: "raw" as const }, { unknown: "raw" as const, vendor: null }]) {
        const described = describeFailure(raw, opts);
        expect(described, raw).toEqual({ kind, text: expectedText, raw });
        expect(described.text).not.toMatch(/claude|antigravity|codex|cursor|deepseek|opencode|kimi|\bpi\b/i);
      }
    }
  });

  it("normalizes health vendor scope and builds deterministic composite health keys", () => {
    for (const vendor of AGENT_VENDORS) {
      expect(normalizeHealthVendor("driver", vendor)).toBe(vendor);
      expect(healthEntryKey({ module: "driver", vendor })).toBe(`driver:${vendor}`);
    }
    expect(normalizeHealthVendor("driver", null)).toBeNull();
    expect(normalizeHealthVendor("driver", undefined)).toBeNull();
    expect(normalizeHealthVendor("driver", "")).toBeNull();
    expect(normalizeHealthVendor("driver", "bogus")).toBeNull();
    expect(healthEntryKey({ module: "driver", vendor: null })).toBe("driver");
    expect(healthEntryKey({ module: "driver", vendor: "bogus" as unknown as AgentVendor })).toBe("driver");

    const systemModules: readonly HealthModule[] = ["store", "actions", "ui-server", "agent-api"];
    for (const mod of systemModules) {
      expect(normalizeHealthVendor(mod, "agy")).toBeNull();
      expect(healthEntryKey({ module: mod, vendor: "agy" })).toBe(mod);
      expect(healthEntryKey({ module: mod })).toBe(mod);
    }
  });

  describe("unchanged existing rules (regression baseline)", () => {
    it("attributes every registered vendor across all failure kinds when explicit vendor is supplied", () => {
      for (const vendor of AGENT_VENDORS) {
        const { serviceName } = VENDOR_FAILURE_SIGNS[vendor];
        expect(describeFailure(`${notFoundCode(vendor)}: spawn ENOENT`, { vendor })).toMatchObject({
          kind: "missing",
          text: `找不到 ${serviceName}`,
        });
        expect(describeFailure("spawn_failed: process exited (code=1)", { vendor })).toMatchObject({
          kind: "start",
          text: `${serviceName} 没能启动`,
        });
        expect(describeFailure("start_timeout: 60s", { vendor })).toMatchObject({
          kind: "start",
          text: `${serviceName} 没能启动`,
        });
        expect(describeFailure("API Error: 529 Overloaded", { vendor })).toMatchObject({
          kind: "busy",
          text: `${serviceName} 服务繁忙，稍后重试`,
        });
        expect(describeFailure("API Error: 429 rate_limit_error", { vendor })).toMatchObject({
          kind: "quota",
          text: `${serviceName} 额度用完了`,
        });
        expect(describeFailure("HTTP 401 not logged in", { vendor })).toMatchObject({
          kind: "auth",
          text: `${serviceName} 未登录或鉴权失败`,
        });
        expect(describeFailure("context_length_exceeded", { vendor })).toMatchObject({
          kind: "context",
          text: `${serviceName} 上下文超长`,
        });
      }

      // Multi-model vendors mentioning Claude or Anthropic models still attribute to the running vendor.
      for (const vendor of ["agy", "cursor", "opencode", "pi"] as const) {
        const { serviceName } = VENDOR_FAILURE_SIGNS[vendor];
        const raw = "API Error: 429 rate_limit for anthropic/claude-opus-5-5";
        expect(vendorFailureOf(raw, vendor), vendor).toEqual({ kind: "quota", serviceName });
        expect(describeFailure(raw, { vendor }).text, vendor).toBe(`${serviceName} 额度用完了`);
      }
    });

    it("lets explicit <vendor>_not_found codes override a mismatched caller vendor", () => {
      expect(vendorFailureOf("codex_not_found: C:\\Users\\dev\\codex.cmd: spawn ENOENT", "agy")).toEqual({
        kind: "missing",
        serviceName: "Codex",
      });
      expect(describeFailure("codex_not_found: /usr/local/bin/codex: spawn ENOENT", { vendor: "agy" })).toMatchObject({
        kind: "missing",
        text: "找不到 Codex",
      });
    });
    it("keeps network errors vendor-neutral regardless of vendor", () => {
      for (const vendor of [undefined, ...AGENT_VENDORS] as const) {
        expect(describeFailure("fetch failed: ECONNRESET", vendor ? { vendor } : {})).toMatchObject({
          kind: "network",
          text: "网络断了，稍后重试",
        });
      }
    });

    it("keeps macOS nested sandbox-exec exit 71 actionable across all vendors", () => {
      for (const vendor of AGENT_VENDORS) {
        const raw = `spawn_failed: ${vendor} exited before init (exit code 71): sandbox-exec: sandbox_apply: Operation not permitted`;
        expect(describeFailure(raw, { vendor })).toEqual({
          kind: "start",
          text: MACOS_NESTED_SANDBOX_MESSAGE,
          raw,
        });
      }
    });

    it("keeps explicit claude vendor and <vendor>_not_found attribution intact", () => {
      expect(describeFailure("spawn_failed: EACCES", { vendor: "claude" })).toMatchObject({
        kind: "start",
        text: "Claude 没能启动",
      });
      for (const vendor of AGENT_VENDORS) {
        expect(describeFailure(`${notFoundCode(vendor)}: spawn ENOENT`)).toMatchObject({
          kind: "missing",
          text: `找不到 ${VENDOR_FAILURE_SIGNS[vendor].serviceName}`,
        });
      }
    });

    it("keeps unrecognized raw JSON formatted as generic error text", () => {
      expect(describeFailure('{"type":"error","message":"mystery"}', { unknown: "raw" })).toEqual({
        kind: "unknown",
        text: "出错了",
        raw: '{"type":"error","message":"mystery"}',
      });
    });
  });
});
