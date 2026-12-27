import { LRUCache } from "lru-cache";
import { useEffect, useState } from "react";
import { terminalTargetOf } from "../../../../shared/index.ts";
import type { DesignTarget, PmId, TerminalId, TerminalSessionSummary, TerminalTarget } from "../../../../shared/index.ts";
import type { ShellModel } from "../../../components/WorkPanelShell.tsx";
import type { DeviceKey } from "../../../devices.ts";
import { TERMINAL_PROJECTS_MAX } from "../../../limits.ts";
import { onReadScopeRemoved, scopeCovers } from "../../../read-scope.ts";

interface Entry {
  device: DeviceKey;
  pmId: PmId;
  last: { id: TerminalId | null; target: TerminalTarget; design?: DesignTarget; clientId?: string } | null;
}

export class TerminalHistory {
  private entries = new LRUCache<string, Entry>({ max: TERMINAL_PROJECTS_MAX });

  last(device: DeviceKey, pmId: PmId) {
    return this.entries.get(`${device}:${pmId}`)?.last ?? null;
  }

  // A late reply can update its own entry after the page closes, never one that replaced it.
  claim(device: DeviceKey, pmId: PmId, pending?: { design: DesignTarget; clientId: string }) {
    const last = pending ? { ...pending, id: null, target: { kind: "folder", folderId: pending.design.folderId } as const } : this.last(device, pmId);
    const entry: Entry = { device, pmId, last };
    this.entries.set(`${device}:${pmId}`, entry);
    return (shell: TerminalSessionSummary) => {
      entry.last = { id: shell.id, target: terminalTargetOf(shell), design: shell.design ? shell.designTarget : undefined };
    };
  }

  forget(device: DeviceKey, pmId: PmId, id: TerminalId) {
    const entry = this.entries.peek(`${device}:${pmId}`);
    if (entry?.last?.id === id) entry.last = null;
  }

  removeWhere(matches: (entry: Entry) => boolean) {
    for (const [key, entry] of this.entries) if (matches(entry)) this.entries.delete(key);
  }
}

export function useTerminalHistory(devices: ShellModel["fleet"]["devices"]) {
  const [history] = useState(() => new TerminalHistory());
  useEffect(() => onReadScopeRemoved((scope) => history.removeWhere((entry) => scopeCovers(scope, entry))), [history]);
  useEffect(() => {
    history.removeWhere(({ device, pmId }) => {
      const computer = devices.find((item) => item.key === device);
      return !computer || (computer.state.phase === "ready" && !computer.state.pms.some((pm) => pm.id === pmId && pm.archivedAt == null));
    });
  }, [devices, history]);
  return history;
}
