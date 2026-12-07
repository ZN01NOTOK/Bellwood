// Outer read-only enforcement prefers MXC ProcessContainer on Windows and degrades vendor Workers to fusa-run.exe + tool guard when MXC is absent; shell-only launches (watch, mcp-probe) remain MXC-only.
import { DriverError, type SandboxDriverErrorCode } from "../../shared/driver.ts";
import { formatWin32MxcUnavailableMessage, type Win32MxcStatusSummary } from "../../shared/win32-mxc.ts";
import { vendorSpec, type AgentVendor } from "../../shared/vendors.ts";
import {
  WORKER_NEEDS_OS_SANDBOX_MESSAGE,
  getWin32MxcSupportStatus,
  osSandboxAvailable,
  win32MxcReadonlyAvailable,
  type OsSandboxWrapOptions,
} from "./write-scope.ts";

export type ReadonlySandboxEnforcement = "vendor_native" | "outer_os_sandbox" | "win32_fusa_fallback";
export type ReadonlySandboxRejectCode = SandboxDriverErrorCode;

export interface ReadonlyWorkerSandboxCheckInput {
  vendor: AgentVendor;
  platform?: NodeJS.Platform;
  osSandboxed: boolean;
  readonlyKernelSandboxed: boolean;
}

export type ReadonlyWorkerSandboxCheckResult =
  | { ok: true; enforcement: ReadonlySandboxEnforcement }
  | { ok: false; code: ReadonlySandboxRejectCode; message: string };

/**
 * Whether a read-only sandbox that the OS enforces in full can be built here, for a launch with no vendor tool layer behind
 * it. On Windows that needs MXC: without MXC, full-disk read-only and external credential read denial cannot be enforced at the OS layer.
 */
export function kernelReadonlySandboxAvailable(platform: NodeJS.Platform = process.platform, options?: OsSandboxWrapOptions): boolean {
  if (!(options?.available ?? osSandboxAvailable(platform))) return false;
  return platform !== "win32" || win32MxcReadonlyAvailable(options);
}

export function vendorNeedsOuterReadonlySandbox(
  vendor: AgentVendor,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "win32") return true;
  return vendorSpec(vendor).capabilities.readonly === "os_sandbox";
}

export function checkReadonlyWorkerSandbox(
  input: ReadonlyWorkerSandboxCheckInput,
): ReadonlyWorkerSandboxCheckResult {
  const platform = input.platform ?? process.platform;
  if (!input.osSandboxed) {
    return { ok: false, code: "sandbox_unavailable", message: WORKER_NEEDS_OS_SANDBOX_MESSAGE };
  }
  if (!vendorNeedsOuterReadonlySandbox(input.vendor, platform)) {
    return { ok: true, enforcement: "vendor_native" };
  }
  if (!input.readonlyKernelSandboxed) {
    if (platform === "win32") {
      return { ok: true, enforcement: "win32_fusa_fallback" };
    }
    return { ok: false, code: "sandbox_unavailable", message: WORKER_NEEDS_OS_SANDBOX_MESSAGE };
  }
  return { ok: true, enforcement: "outer_os_sandbox" };
}

export interface ReadonlySandboxUnavailableOptions {
  fusaFallback?: boolean;
  mxcStatus?: Win32MxcStatusSummary | null;
  wrapOptions?: OsSandboxWrapOptions;
}

export function readonlySandboxUnavailableCode(
  platform: NodeJS.Platform = process.platform,
  options?: Pick<ReadonlySandboxUnavailableOptions, "fusaFallback">,
): ReadonlySandboxRejectCode {
  if (platform === "win32") {
    return options?.fusaFallback ? "sandbox_unavailable" : "win32_mxc_unavailable";
  }
  return "sandbox_unavailable";
}

export function readonlySandboxUnavailableMessage(
  platform: NodeJS.Platform = process.platform,
  options?: ReadonlySandboxUnavailableOptions,
): string {
  if (platform !== "win32" || options?.fusaFallback) return WORKER_NEEDS_OS_SANDBOX_MESSAGE;
  const status = options?.mxcStatus !== undefined ? options.mxcStatus : getWin32MxcSupportStatus(options?.wrapOptions);
  return formatWin32MxcUnavailableMessage(status);
}

export function readonlySandboxUnavailableError(
  vendor: AgentVendor,
  platform: NodeJS.Platform = process.platform,
  options?: ReadonlySandboxUnavailableOptions,
): DriverError {
  return new DriverError(
    readonlySandboxUnavailableCode(platform, options),
    readonlySandboxUnavailableMessage(platform, options),
    vendor,
  );
}
