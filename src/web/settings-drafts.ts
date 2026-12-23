import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentVendor } from "../shared/index.ts";
import type { DeviceKey } from "./devices.ts";
import { useLeaveCheck } from "./leave-checks.ts";
import type { DeviceSettings } from "./settings-model.ts";

export interface ProviderSheetTarget {
  readonly id: number;
  readonly deviceKey: DeviceKey;
  readonly vendor: AgentVendor;
  readonly mode?: ProviderSheet["mode"];
}

type ProviderSheetInput =
  | {
      deviceKey: DeviceKey;
      vendor: AgentVendor;
      mode: "account";
    }
  | {
      deviceKey: DeviceKey;
      vendor: AgentVendor;
      mode: "signin";
      returnToAccount: boolean;
    };

type ProviderSheet =
  | {
      readonly id: number;
      deviceKey: DeviceKey;
      vendor: AgentVendor;
      mode: "account";
    }
  | {
      readonly id: number;
      deviceKey: DeviceKey;
      vendor: AgentVendor;
      mode: "signin";
      returnToAccount: boolean;
    };

export function matchesProviderSheet(sheet: ProviderSheet | null, target: ProviderSheetTarget): boolean {
  return (
    sheet !== null &&
    sheet.id === target.id &&
    sheet.deviceKey === target.deviceKey &&
    sheet.vendor === target.vendor &&
    (target.mode === undefined || sheet.mode === target.mode)
  );
}

export function useProviderSheet() {
  const [sheet, setSheet] = useState<ProviderSheet | null>(null);
  const sheetRef = useRef<ProviderSheet | null>(null);
  const nextIdRef = useRef(0);

  const commit = useCallback((next: ProviderSheet | null): ProviderSheet | null => {
    sheetRef.current = next;
    setSheet(next);
    return next;
  }, []);

  const open = useCallback(
    (next: ProviderSheetInput): ProviderSheet => {
      const id = nextIdRef.current + 1;
      nextIdRef.current = id;
      const created: ProviderSheet = { ...next, id };
      commit(created);
      return created;
    },
    [commit],
  );

  const setMode = useCallback(
    (mode: ProviderSheet["mode"], returnToAccount = false, target?: ProviderSheetTarget): ProviderSheet | null => {
      const current = sheetRef.current;
      if (current === null) return null;
      if (target !== undefined && !matchesProviderSheet(current, target)) return current;
      if (mode === "account") {
        if (current.mode === "account") return current;
        const id = nextIdRef.current + 1;
        nextIdRef.current = id;
        return commit({ id, deviceKey: current.deviceKey, vendor: current.vendor, mode: "account" });
      }
      if (current.mode === "signin" && current.returnToAccount === returnToAccount) return current;
      const id = nextIdRef.current + 1;
      nextIdRef.current = id;
      return commit({ id, deviceKey: current.deviceKey, vendor: current.vendor, mode: "signin", returnToAccount });
    },
    [commit],
  );

  const close = useCallback(
    (target?: ProviderSheetTarget): ProviderSheet | null => {
      const current = sheetRef.current;
      if (current === null) return null;
      if (target !== undefined && !matchesProviderSheet(current, target)) return current;
      return commit(null);
    },
    [commit],
  );

  const getCurrent = useCallback(() => sheetRef.current, []);

  return useMemo(() => ({ sheet, getCurrent, open, setMode, close }), [sheet, getCurrent, open, setMode, close]);
}

export type ProviderSheetApi = ReturnType<typeof useProviderSheet>;

interface ComputerRename {
  deviceKey: DeviceKey;
  name: string;
}

export function useComputerRename() {
  const [rename, setRename] = useState<ComputerRename | null>(null);
  const start = useCallback((deviceKey: DeviceKey, name: string) => setRename({ deviceKey, name }), []);
  const setName = useCallback((name: string) => {
    setRename((current) => current === null || current.name === name ? current : { ...current, name });
  }, []);
  const finish = useCallback(() => setRename(null), []);
  return useMemo(() => ({ rename, start, setName, finish }), [rename, start, setName, finish]);
}

export type ComputerRenameApi = ReturnType<typeof useComputerRename>;

export function useRelayDraft() {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const reset = useCallback(() => {
    setOpen(false);
    setUrl("");
  }, []);
  return useMemo(() => ({ open, url, setOpen, setUrl, reset }), [open, url, reset]);
}

export type RelayDraftApi = ReturnType<typeof useRelayDraft>;

/** What Settings is editing about the computers. It ends when they are off the screen, which is null, and when the computer itself is gone. */
export function useComputersDrafts(shown: DeviceSettings | null): { readonly rename: ComputerRenameApi; readonly relayDraft: RelayDraftApi; readonly isUnsaved: boolean } {
  const rename = useComputerRename();
  const relayDraft = useRelayDraft();
  const renamed = shown?.devices.find((device) => device.key === rename.rename?.deviceKey);
  const isUnsaved = (renamed !== undefined && rename.rename?.name !== renamed.info.name) || relayDraft.url.trim() !== "";
  useLeaveCheck("unsaved", isUnsaved);
  useEffect(() => {
    if (shown === null) {
      rename.finish();
      relayDraft.reset();
    } else if (rename.rename !== null && renamed === undefined) {
      rename.finish();
    }
  }, [shown, renamed, rename, relayDraft]);
  return { rename, relayDraft, isUnsaved };
}
