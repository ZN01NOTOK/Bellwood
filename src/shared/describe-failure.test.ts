// 出错的说法：按通用类型分，厂商的错误特征在 shared/vendors.ts。
import { describe, expect, it } from "vitest";
import { DriverError } from "./driver.ts";
import {
  describeFailure,
  isNestedMacOsSandboxError,
  MACOS_NESTED_SANDBOX_MESSAGE,
  WIN32_READONLY_NEEDS_MXC_MESSAGE,
  WORKER_NEEDS_OS_SANDBOX_MESSAGE,
} from "./errors.ts";
import { WIN_MXC_DETAIL_MAX_CHARS } from "./limits.ts";
import { AGENT_VENDORS, VENDOR_FAILURE_SIGNS } from "./vendors.ts";
import {
  WIN32_MXC_UNAVAILABLE_PREFIX,
  WIN32_MXC_UNAVAILABLE_REASONS,
  formatWin32MxcUnavailableMessage,
  sanitizeWin32MxcDetail,
} from "./win32-mxc.ts";

describe("describeFailure：错误分类", () => {
  it("服务繁忙：529 / overloaded / 5xx", () => {
    for (const raw of ["error_during_execution: API Error: 529 Overloaded", 'API Error: 500 {"type":"api_error"}', "overloaded_error"]) {
      expect(describeFailure(raw)).toMatchObject({ kind: "busy", text: "服务繁忙，稍后重试", raw });
    }
  });

  it("额度用完", () => {
    expect(describeFailure("Claude AI usage limit reached|1762300000").text).toBe("Claude 额度用完了");
    for (const raw of ["API Error: 429 rate_limit_error", "Credit balance is too low"]) {
      expect(describeFailure(raw)).toMatchObject({ kind: "quota", text: "额度用完了" });
    }
  });

  it("网络断了：通用的网络错误，不分厂商", () => {
    for (const raw of [
      "fetch failed: ECONNRESET",
      "getaddrinfo ENOTFOUND api.anthropic.com",
      "socket hang up",
      "API Error: Connection error.",
      "terminated: other side closed (UND_ERR_SOCKET)",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_HEADERS_TIMEOUT",
      "UND_ERR_BODY_TIMEOUT",
      "UND_ERR_CLOSED",
      "other side closed",
      "read ECONNABORTED",
    ]) {
      expect(describeFailure(raw, { vendor: "pi" }), raw).toEqual({
        kind: "network",
        text: "网络断了，稍后重试",
        raw,
      });
    }
    for (const raw of ["write EPIPE", "UND_ERR_ABORT", "UND_ERR_ABORTED"]) {
      expect(describeFailure(raw, { vendor: "pi" }), raw).toEqual({ kind: "unknown", text: "出错了", raw });
    }
  });

  it("没能启动：驱动层的启动错误码", () => {
    expect(describeFailure("spawn_failed: x", { vendor: "codex" })).toMatchObject({ kind: "start", text: "Codex 没能启动" });
    expect(describeFailure("start_timeout")).toMatchObject({ kind: "start" });
  });

  it("找不到程序：按错误码里的厂商说“找不到 X”，不是一律 claude", () => {
    expect(describeFailure("claude_not_found: spawn claude ENOENT")).toMatchObject({ kind: "missing", text: "找不到 Claude" });
    expect(describeFailure("codex_not_found: /x/codex: spawn ENOENT")).toMatchObject({ kind: "missing", text: "找不到 Codex" });
    expect(describeFailure("agy_not_found: /x/agy: spawn ENOENT", { vendor: "agy" })).toMatchObject({ kind: "missing", text: "找不到 Antigravity" });
  });

  it("未知：默认写“出错了”；要原样的（已经是给人看的话）传 raw，认不出的 JSON 原文仍写“出错了”", () => {
    expect(describeFailure("disk full: /tmp")).toEqual({ kind: "unknown", text: "出错了", raw: "disk full: /tmp" });
    expect(describeFailure("被停止了", { unknown: "raw" })).toEqual({ kind: "unknown", text: "被停止了", raw: "被停止了" });
    expect(describeFailure('{"type":"error","message":"mystery"}', { unknown: "raw" })).toEqual({
      kind: "unknown",
      text: "出错了",
      raw: '{"type":"error","message":"mystery"}',
    });
    expect(describeFailure('  {"error":"weird"}', { unknown: "raw" })).toEqual({
      kind: "unknown",
      text: "出错了",
      raw: '  {"error":"weird"}',
    });
    expect(describeFailure("")).toMatchObject({ kind: "unknown", text: "出错了" });
  });

  it("acceptance S2/S11/S12: classifies macOS nested sandbox-exec exit 71 with actionable message across all vendors without false positives", () => {
    expect(isNestedMacOsSandboxError("sandbox-exec: sandbox_apply: Operation not permitted", 71)).toBe(true);
    expect(isNestedMacOsSandboxError("spawn_failed: claude exited before system/init (exit code 71): sandbox-exec: sandbox_apply: Operation not permitted")).toBe(true);
    expect(isNestedMacOsSandboxError("ACP process exited before initialization (code=71, signal=null): sandbox_apply: Operation not permitted")).toBe(true);
    expect(isNestedMacOsSandboxError("process exited with exit code 71: unrelated os error", 71)).toBe(false);
    expect(isNestedMacOsSandboxError("bwrap: setting up uid map: Permission denied", 1)).toBe(false);

    for (const vendor of AGENT_VENDORS) {
      const raw = `spawn_failed: ${vendor} exited before init (exit code 71): sandbox-exec: sandbox_apply: Operation not permitted`;
      expect(describeFailure(raw, { vendor }), vendor).toEqual({
        kind: "start",
        text: MACOS_NESTED_SANDBOX_MESSAGE,
        raw,
      });
    }
  });

  it("classifies 403/account_blocked and auth errors ahead of busy even when api_error or 5xx text appears", () => {
    for (const raw of [
      "API Error: 403 PERMISSION_DENIED",
      'API Error: 403 {"type":"api_error","error":{"type":"permission_error"}}',
      "VALIDATION_REQUIRED: account verification needed",
      "Your account has been banned",
      "Account suspended by administrator",
      "auth_failed: HTTP 403 Forbidden",
    ]) {
      expect(describeFailure(raw, { vendor: "agy" }), raw).toEqual({
        kind: "account_blocked",
        text: "Antigravity 账号受限或无权限（403）",
        raw,
      });
    }
    expect(describeFailure("HTTP 403 PERMISSION_DENIED")).toEqual({
      kind: "account_blocked",
      text: "账号受限或无权限（403）",
      raw: "HTTP 403 PERMISSION_DENIED",
    });
    expect(describeFailure('API Error: 401 {"type":"api_error"}', { vendor: "claude" })).toMatchObject({
      kind: "auth",
      text: "Claude 未登录或鉴权失败",
    });
    expect(describeFailure("auth_failed: credentials expired", { vendor: "codex" })).toMatchObject({
      kind: "auth",
      text: "Codex 未登录或鉴权失败",
    });
    expect(describeFailure("401 token revoked", { vendor: "agy" })).toMatchObject({
      kind: "auth",
      text: "Antigravity 未登录或鉴权失败",
    });
    expect(describeFailure("bwrap: setting up uid map: Permission denied", { vendor: "claude" })).toMatchObject({
      kind: "unknown",
      text: "出错了",
    });
    expect(describeFailure("account_blocked: Your organization does not have access to this model", { vendor: "claude" })).toEqual({
      kind: "account_blocked",
      text: "Claude 账号受限或无权限（403）",
      raw: "account_blocked: Your organization does not have access to this model",
    });
  });

  it("preserves Windows MXC and OS sandbox rejection messages across all 8 vendors without degrading to generic start or unknown text", () => {
    for (const vendor of AGENT_VENDORS) {
      const mxcInputs = [
        new DriverError("win32_mxc_unavailable", WIN32_READONLY_NEEDS_MXC_MESSAGE, vendor).message,
        "win32_mxc_unavailable",
        new DriverError("spawn_failed", WIN32_READONLY_NEEDS_MXC_MESSAGE, vendor).message,
        `spawn_failed: prepareLaunch failed: spawn_failed: ${WIN32_READONLY_NEEDS_MXC_MESSAGE}`,
        WIN32_READONLY_NEEDS_MXC_MESSAGE,
      ];
      for (const raw of mxcInputs) {
        for (const unknown of [undefined, "generic", "raw"] as const) {
          const described = describeFailure(raw, { vendor, ...(unknown ? { unknown } : {}) });
          expect(described, `${vendor} (${unknown ?? "default"})`).toEqual({
            kind: "sandbox",
            text: WIN32_READONLY_NEEDS_MXC_MESSAGE,
            raw,
          });
          expect(described.text, vendor).not.toContain("没能启动");
          expect(described.text, vendor).not.toBe("出错了");
          expect(described.text, vendor).not.toMatch(/codex/iu);
        }
      }

      const osSandboxInputs = [
        new DriverError("sandbox_unavailable", WORKER_NEEDS_OS_SANDBOX_MESSAGE, vendor).message,
        "sandbox_unavailable",
        new DriverError("spawn_failed", WORKER_NEEDS_OS_SANDBOX_MESSAGE, vendor).message,
        WORKER_NEEDS_OS_SANDBOX_MESSAGE,
      ];
      for (const raw of osSandboxInputs) {
        for (const unknown of [undefined, "generic", "raw"] as const) {
          const described = describeFailure(raw, { vendor, ...(unknown ? { unknown } : {}) });
          expect(described, `${vendor} (${unknown ?? "default"})`).toEqual({
            kind: "sandbox",
            text: WORKER_NEEDS_OS_SANDBOX_MESSAGE,
            raw,
          });
          expect(described.text, vendor).not.toContain("没能启动");
          expect(described.text, vendor).not.toBe("出错了");
        }
      }

      for (const genericSpawnRaw of [
        "spawn_failed: process exited (code=1)",
        "spawn_failed: EACCES",
        "spawn_failed: ACP process exited before initialization (code=1, signal=null)",
      ]) {
        expect(describeFailure(genericSpawnRaw, { vendor }), `${vendor}: ${genericSpawnRaw}`).toEqual({
          kind: "start",
          text: `${VENDOR_FAILURE_SIGNS[vendor].serviceName} 没能启动`,
          raw: genericSpawnRaw,
        });
      }
    }
  });

  it("formats all 6 Windows MXC unavailable reasons in Chinese, truncates detail at WIN_MXC_DETAIL_MAX_CHARS, and handles secondary wrapping without leaking bare snake_case", () => {
    const longDetail = `HCS failed:\n${"x".repeat(WIN_MXC_DETAIL_MAX_CHARS + 80)}`;
    const truncated = sanitizeWin32MxcDetail(longDetail);
    expect(truncated).toBeDefined();
    expect(truncated!.length).toBeLessThanOrEqual(WIN_MXC_DETAIL_MAX_CHARS);
    expect(truncated).not.toContain("\n");

    for (const reason of WIN32_MXC_UNAVAILABLE_REASONS) {
      const msg = formatWin32MxcUnavailableMessage({
        available: false,
        reason,
        detail: reason === "non_win32" ? "platform is darwin" : "probe error 0x5",
      });
      expect(msg.startsWith(WIN32_MXC_UNAVAILABLE_PREFIX), reason).toBe(true);
      expect(msg, reason).not.toContain(reason);
      if (reason === "non_win32") {
        expect(msg).not.toContain("darwin");
      } else {
        expect(msg).toContain("探测详情：probe error 0x5");
      }

      const wrapped = `spawn_failed: prepareLaunch failed: win32_mxc_unavailable: ${msg}`;
      const described = describeFailure(wrapped, { vendor: "pi" });
      expect(described, reason).toEqual({
        kind: "sandbox",
        text: msg,
        raw: wrapped,
      });
    }

    for (const reason of [
      "probe_failed",
      "dacl_tier_excluded",
      "sdk_load_failed",
      "denied_paths_unsupported",
      "node_version_too_old",
    ] as const) {
      const expected = formatWin32MxcUnavailableMessage({ available: false, reason });
      for (const raw of [
        `win32_mxc_unavailable: ${reason}`,
        `spawn_failed: prepareLaunch failed: win32_mxc_unavailable: ${reason}`,
      ]) {
        const described = describeFailure(raw, { vendor: "codex" });
        expect(described, `${reason} (${raw})`).toEqual({
          kind: "sandbox",
          text: expected,
          raw,
        });
        expect(described.text, reason).not.toContain(reason);
      }
    }
  });
});
