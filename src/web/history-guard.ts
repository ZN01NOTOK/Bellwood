import { HISTORY_IDLE_MS } from "./limits.ts";
import type { UnsavedGuardValue } from "./unsaved-guard.tsx";

export function historyGuard(restore: (hash: string, state: unknown) => void) {
  let origin = { hash: location.hash, state: history.state };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let destination: number | undefined;
  let approved: number | undefined;
  let returning = false;
  function numberEntry() {
    if (!Number.isSafeInteger(history.state?.panelIndex)) history.replaceState({ ...history.state, panelIndex: (origin.state?.panelIndex ?? -1) + 1 }, "");
  }
  function accept() {
    clearTimeout(timer);
    returning = false;
    approved = destination = undefined;
    origin = { hash: location.hash, state: history.state };
  }
  function intercept(check: UnsavedGuardValue | null, changed: boolean) {
    const index = history.state?.panelIndex;
    const start = origin.state?.panelIndex;
    if (approved !== undefined && index === approved) return false;
    if (!returning && (!changed || !check?.dirty?.())) return false;
    clearTimeout(timer);
    if (!Number.isSafeInteger(index) || !Number.isSafeInteger(start) || (index === start && location.hash !== origin.hash)) {
      numberEntry();
      restore(origin.hash, origin.state);
      accept();
      check?.guard(() => { approved = history.state.panelIndex - 1; history.back(); });
      return true;
    }
    if (!returning) destination = index;
    timer = setTimeout(() => {
      const delta = start - history.state.panelIndex;
      if (delta) {
        returning = true;
        history.go(delta);
        return;
      }
      returning = false;
      if (approved !== undefined) {
        history.go(approved - start);
        return;
      }
      const target = destination;
      destination = undefined;
      if (target === undefined || target === start) return;
      check?.guard(() => {
        approved = target;
        if (!returning && history.state.panelIndex === start) history.go(target - start);
      });
    }, HISTORY_IDLE_MS);
    return true;
  }
  return { numberEntry, accept, intercept, cancel: () => clearTimeout(timer) };
}
