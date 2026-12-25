import { useCallback, useEffect, useRef, useState } from "react";
import { saveEveryDraft } from "./auto-reload.ts";
import { saveDesktopLook, type DesktopLook } from "./desktop-start.ts";
import type { DeviceView } from "./devices.ts";
import { WAY_OUT_AFTER_MS } from "./limits.ts";
import { holdsLeaving, registerLeaveCheck, type LeaveReason } from "./leave-checks.ts";
import { leaveAnswered, useUnsavedGuard } from "./unsaved-guard.tsx";

const FINISH_FIRST: readonly (readonly [LeaveReason, string])[] = [
  ["sending", "Something is still being sent. Try again when it is done."],
  ["sign-in", "Finish or cancel the sign-in first."],
  ["reading", "A folder is still being added. Try again when it is done."],
  ["files", "Send or remove the attached files first."],
];

function staysFor(): string | null {
  const unfinished = FINISH_FIRST.find(([reason]) => holdsLeaving(reason));
  if (unfinished) return unfinished[1];
  return saveEveryDraft() ? null : "This window can't keep your unsent text. Send or shorten it first.";
}

function loadAgain(isAnswered: boolean): void {
  if (isAnswered) leaveAnswered();
  window.location.reload();
}

/** Changes the desktop of this window by loading it again at the same address. `problem` says why it stayed. */
export function useDesktopSwitch(load: (isAnswered: boolean) => void = loadAgain): { readonly problem: string | null; readonly switchTo: (look: DesktopLook) => void; readonly dismiss: () => void } {
  const { register, guard } = useUnsavedGuard();
  const [problem, setProblem] = useState<string | null>(null);
  const switchTo = useCallback((look: DesktopLook) => {
    // One answer for the whole press: a second look could find the way free and go past the question.
    const stays = staysFor();
    setProblem(stays);
    if (stays !== null) return;
    let isAsked = false;
    const release = register(() => holdsLeaving("unsaved"));
    guard(() => {
      // Only a question takes time, in which something else may have begun.
      const reason = (isAsked ? staysFor() : null) ?? (saveDesktopLook(look) ? null : "This window can't save the choice, so nothing changed.");
      setProblem(reason);
      if (reason === null) load(isAsked);
    });
    isAsked = true;
    release();
  }, [register, guard, load]);
  const dismiss = useCallback(() => setProblem(null), []);
  return { problem, switchTo, dismiss };
}

/** Whether what waits here has waited so long that the user may want out. */
export function useLongWait(waits = true): boolean {
  const [isLong, setLong] = useState(false);
  useEffect(() => {
    if (!waits) return;
    const timer = setTimeout(() => setLong(true), WAY_OUT_AFTER_MS);
    return () => {
      clearTimeout(timer);
      setLong(false);
    };
  }, [waits]);
  return isLong;
}

/** A message that failed to send waits in this window only. */
export function useUnsentCheck(devices: readonly DeviceView[]): void {
  const latest = useRef(devices);
  latest.current = devices;
  useEffect(() => registerLeaveCheck("unsaved", () => latest.current.some(({ state }) => state.pending.some(({ phase }) => phase === "failed"))), []);
}
