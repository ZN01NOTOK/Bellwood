import { UI_TARGET } from "../shared/ui-target.ts";
import { ACTIVITY_HEIGHT_RATIO, ACTIVITY_HEIGHT_REM } from "./limits.ts";
import { readRootRemPx } from "./shell-layout.ts";

export function createActivityNavigation(setReading: (active: boolean) => void) {
  let owner: { id: string; top: number; resume: boolean } | null = null;
  let generation = Symbol();
  let restoring = false;
  function navigate() {
    generation = Symbol();
    owner = null;
    setReading(false);
  }
  return {
    navigate,
    get generation() { return generation; },
    get current() { return owner?.id; },
    get restoring() { return restoring; },
    restoreFocus(target: HTMLElement) {
      restoring = true;
      try { target.focus({ preventScroll: true }); }
      finally { restoring = false; }
    },
    hold(area: HTMLElement, following: boolean) {
      if (owner?.id === area.id) return;
      generation = Symbol();
      owner = { id: area.id, top: area.getBoundingClientRect().top, resume: owner?.resume ?? following };
      setReading(true);
    },
    top(id: string) {
      return owner?.id === id ? owner.top : undefined;
    },
    align(id: string, top: number) {
      if (owner?.id === id) owner.top = top;
    },
    release(id: string) {
      if (owner?.id !== id) return false;
      const { resume } = owner;
      navigate();
      return resume;
    },
  };
}

export function observeActivityEntry(button: HTMLElement, area: HTMLElement, resume: () => void) {
  button.addEventListener("focusin", resume);
  area.addEventListener("focusin", resume);
  return () => {
    button.removeEventListener("focusin", resume);
    area.removeEventListener("focusin", resume);
  };
}

export function activityBounds(log: HTMLElement) {
  const box = log.getBoundingClientRect();
  const column = getComputedStyle(log.firstElementChild!);
  const top = box.top + (parseFloat(column.paddingTop) || 0);
  // The scrollport can extend under the rounded composer.
  const bottom = box.bottom - (parseFloat(getComputedStyle(log).paddingBottom) || 0) - (parseFloat(column.paddingBottom) || 0);
  return { top, bottom };
}

export function measureActivity(area: HTMLElement, log: HTMLElement, heldTop?: number, reveal = false) {
  const rem = readRootRemPx();
  const { top, bottom } = activityBounds(log);
  const available = bottom - top - UI_TARGET.rhythmRem.scroll.fade * rem;
  const list = area.parentElement?.previousElementSibling;
  const reserved = list?.matches('[data-work="list"]') ? list.clientHeight : 0;
  const line = parseFloat(getComputedStyle(area.querySelector(".t-step") ?? area).lineHeight) || rem;
  const room = heldTop === undefined || reveal ? available : Math.floor(bottom - heldTop);
  const limit = Math.min(ACTIVITY_HEIGHT_REM * rem, available * ACTIVITY_HEIGHT_RATIO, Math.max(line, Math.min(room, available - reserved - 4 * line)));
  if (!(limit > 0)) return;
  let height = limit;
  if (area.firstElementChild?.matches(".t-steps") && area.childElementCount === 1) {
    const last = area.querySelector(".t-step:last-child")?.getBoundingClientRect();
    if (last) {
      for (let row = area.firstElementChild.lastElementChild; row; row = row.previousElementSibling) {
        const size = last.bottom - row.getBoundingClientRect().top;
        if (size > limit) break;
        height = Math.ceil(size);
      }
    }
  }
  area.style.maxHeight = height + "px";
  if (heldTop !== undefined) return Math.min(heldTop, bottom - area.clientHeight);
}

