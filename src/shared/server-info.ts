import type { Win32MxcUnavailableReason } from "./win32-mxc.ts";

export interface ReadonlySandboxFallbackInfo {
  mode: "fallback";
  reason: Win32MxcUnavailableReason;
  label: string;
  detail?: string;
}

export interface ServerInfo {
  platform: string;
  folderPicker: boolean;
  fileActions: boolean;
  repoDir?: string;
  currentQuota?: true;
  /** The create endpoint accepts a Code Mode request, independent of vendor availability. */
  pmCodeMode?: true;
  /** This computer's proxy sends `upstream.open`, so an unconfirmed remote stream needs no separate probe. */
  confirmsUpstream?: true;
  readonlySandbox?: ReadonlySandboxFallbackInfo;
}

export function serverInfoFor(platform: string, options?: { supervised?: boolean }): ServerInfo {
  if (platform === "darwin") return { platform, folderPicker: true, fileActions: true };
  if (platform === "win32") {
    return { platform, folderPicker: options?.supervised === true, fileActions: true };
  }
  return { platform, folderPicker: false, fileActions: false };
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  return address === "::1" || /^(::ffff:)?127\./i.test(address);
}

export function serverInfoForClient(info: ServerInfo, remoteAddress: string | undefined): ServerInfo {
  const sameMachine = isLoopbackAddress(remoteAddress);
  const { repoDir, ...rest } = info;
  return {
    ...rest,
    fileActions: info.fileActions && sameMachine,
    ...(sameMachine && repoDir !== undefined ? { repoDir } : {}),
  };
}
