import { useCallback, useEffect, useRef, useState } from "react";
import { saveEveryDraft } from "./auto-reload.ts";
import { saveDesktopLook, type DesktopLook } from "./desktop-start.ts";
import type { DeviceView } from "./devices.ts";
import { holdsLeaving, registerLeaveCheck, type LeaveReason } from "./leave-checks.ts";
import { leaveAnswered, useUnsavedGuard } from "./unsaved-guard.tsx";

const FINISH_FIRST: readonly (readonly [LeaveReason, string])[] = [
  ["sending", "Something is still being sent. Try again when it is done."],
  ["sign-in", "Finish or cancel the sign-in first."],
  ["files", "Send or remove the attached files first."],
];

function staysFor(): string | null {
  const unfinished = FINISH_FIRST.find(([reason]) => holdsLeaving(reason));
  if (unfinished) return unfinished[1];
  return saveEveryDraft() ? null : "This window can't keep your unsent text. Send or shorten it first.";
}

function loadAgain(): void {
  leaveAnswered();
  window.location.reload();
}

/** Changes the desktop of this window by loading it again at the same address. `problem` says why it stayed. */
export function useDesktopSwitch(load: () => void = loadAgain): { readonly problem: string | null; readonly switchTo: (look: DesktopLook) => void; readonly dismiss: () => void } {
  const { register, guard } = useUnsavedGuard();
  const [problem, setProblem] = useState<string | null>(null);
  const switchTo = useCallback((look: DesktopLook) => {
    const change = () => {
      const stays = staysFor() ?? (saveDesktopLook(look) ? null : "This window can't save the choice, so nothing changed.");
      setProblem(stays);
      if (stays === null) load();
    };
    if (staysFor() !== null) return change();
    const release = register(() => holdsLeaving("unsaved"));
    guard(change);
    release();
  }, [register, guard, load]);
  const dismiss = useCallback(() => setProblem(null), []);
  return { problem, switchTo, dismiss };
}

/** A message that failed to send waits in this window only. */
export function useUnsentCheck(devices: readonly DeviceView[]): void {
  const latest = useRef(devices);
  latest.current = devices;
  useEffect(() => registerLeaveCheck("unsaved", () => latest.current.some(({ state }) => state.pending.some(({ phase }) => phase === "failed"))), []);
}
