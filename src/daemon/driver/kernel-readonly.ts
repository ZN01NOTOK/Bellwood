// Invariant: outer read-only enforcement on Windows requires MXC ProcessContainer and never degrades to tool-layer checks.
import { DriverError, type SandboxDriverErrorCode } from "../../shared/driver.ts";
import { WIN32_READONLY_NEEDS_MXC_MESSAGE } from "../../shared/errors.ts";
export { WIN32_READONLY_NEEDS_MXC_MESSAGE } from "../../shared/errors.ts";
import { vendorSpec, type AgentVendor } from "../../shared/vendors.ts";
import {
  WORKER_NEEDS_OS_SANDBOX_MESSAGE,
  osSandboxAvailable,
  win32MxcReadonlyAvailable,
  type OsSandboxWrapOptions,
} from "./write-scope.ts";

export type ReadonlySandboxEnforcement = "vendor_native" | "outer_os_sandbox";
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
      return { ok: false, code: "win32_mxc_unavailable", message: WIN32_READONLY_NEEDS_MXC_MESSAGE };
    }
    return { ok: false, code: "sandbox_unavailable", message: WORKER_NEEDS_OS_SANDBOX_MESSAGE };
  }
  return { ok: true, enforcement: "outer_os_sandbox" };
}

export function readonlySandboxUnavailableCode(platform: NodeJS.Platform = process.platform): ReadonlySandboxRejectCode {
  return platform === "win32" ? "win32_mxc_unavailable" : "sandbox_unavailable";
}

export function readonlySandboxUnavailableMessage(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? WIN32_READONLY_NEEDS_MXC_MESSAGE : WORKER_NEEDS_OS_SANDBOX_MESSAGE;
}

export function readonlySandboxUnavailableError(
  vendor: AgentVendor,
  platform: NodeJS.Platform = process.platform,
): DriverError {
  return new DriverError(
    readonlySandboxUnavailableCode(platform),
    readonlySandboxUnavailableMessage(platform),
    vendor,
  );
}
