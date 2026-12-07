import { WIN_MXC_DETAIL_MAX_CHARS } from "./limits.ts";
import type { ReadonlySandboxFallbackInfo } from "./server-info.ts";

export const WIN32_MXC_UNAVAILABLE_REASONS = [
  "ok",
  "non_win32",
  "node_version_too_old",
  "sdk_load_failed",
  "probe_failed",
  "dacl_tier_excluded",
  "denied_paths_unsupported",
] as const;

export type Win32MxcUnavailableReason = (typeof WIN32_MXC_UNAVAILABLE_REASONS)[number];

export interface Win32MxcStatusSummary {
  available: boolean;
  reason: Win32MxcUnavailableReason;
  detail?: string;
  nodeVersion?: string;
}

export const WIN32_MXC_UNAVAILABLE_PREFIX = "当前 Windows 环境无法启用 MXC ProcessContainer 全盘只读沙箱";

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_AND_WS_RE = /[\u0000-\u001f\u007f\s]+/g;
const SNAKE_CASE_CODE_RE = /^[a-z0-9_]+$/;
const MIDDLE_DOT_RE = /\u00b7/g;

export function isWin32MxcUnavailableReason(value: string): value is Win32MxcUnavailableReason {
  return (WIN32_MXC_UNAVAILABLE_REASONS as readonly string[]).includes(value);
}

export function sanitizeWin32MxcDetail(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(MIDDLE_DOT_RE, " ")
    .replace(CONTROL_AND_WS_RE, " ")
    .trim();
  if (cleaned === "" || SNAKE_CASE_CODE_RE.test(cleaned)) return undefined;
  const chars = [...cleaned];
  if (chars.length <= WIN_MXC_DETAIL_MAX_CHARS) return cleaned;
  return `${chars.slice(0, Math.max(1, WIN_MXC_DETAIL_MAX_CHARS - 1)).join("").trimEnd()}…`;
}

export function formatWin32MxcReasonZh(
  status?: Pick<Win32MxcStatusSummary, "reason" | "nodeVersion"> | null,
): string {
  switch (status?.reason) {
    case "node_version_too_old":
      return `Node 版本过低（当前 ${status.nodeVersion?.trim() || "未知"}，MXC 原生 stdio 需要 Node >= 24.21.0 且 < 25，或 >= 26.8.0）`;
    case "sdk_load_failed":
      return "加载 @microsoft/mxc-sdk 原生组件失败";
    case "probe_failed":
      return "Windows ProcessContainer 容器探测失败（常见于 Win10、Win11 家庭版或未安装对应系统更新）";
    case "dacl_tier_excluded":
      return "当前系统仅支持需修改宿主文件权限（appcontainer-dacl）的旧容器模式，已排除";
    case "denied_paths_unsupported":
      return "当前系统的 ProcessContainer 不支持按路径禁读（filesystemDeniedPaths）";
    default:
      return "未检测到可用的 Windows 11 24H2+ ProcessContainer 支持";
  }
}

export function formatWin32MxcUnavailableMessage(
  status?: Win32MxcStatusSummary | null,
  options?: { suffix?: string },
): string {
  const effective = status && !status.available && status.reason !== "non_win32" ? status : null;
  const reasonZh = formatWin32MxcReasonZh(effective);
  const detail = effective ? sanitizeWin32MxcDetail(effective.detail) : undefined;
  const detailPart = detail !== undefined ? `（探测详情：${detail}）` : "";
  const suffix = options?.suffix?.trim() ? `。${options.suffix.trim()}` : "";
  return `${WIN32_MXC_UNAVAILABLE_PREFIX}：${reasonZh}${detailPart}${suffix}`;
}

export function win32MxcReasonLabelEn(reason: Win32MxcUnavailableReason): string {
  switch (reason) {
    case "node_version_too_old":
      return "Node version unsupported";
    case "sdk_load_failed":
      return "MXC SDK unavailable";
    case "probe_failed":
      return "ProcessContainer unsupported";
    case "dacl_tier_excluded":
      return "Legacy DACL container excluded";
    case "denied_paths_unsupported":
      return "Path deny unsupported";
    default:
      return "ProcessContainer unavailable";
  }
}

export function buildReadonlySandboxFallbackInfo(
  status: Win32MxcStatusSummary | null | undefined,
): ReadonlySandboxFallbackInfo | undefined {
  if (!status || status.available || status.reason === "non_win32" || status.reason === "ok") return undefined;
  const detail = sanitizeWin32MxcDetail(status.detail);
  return {
    mode: "fallback",
    reason: status.reason,
    label: win32MxcReasonLabelEn(status.reason),
    ...(detail === undefined ? {} : { detail }),
  };
}
