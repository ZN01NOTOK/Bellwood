import { UI_TARGET } from "../shared/ui-target.ts";
import { ACTIVITY_HEIGHT_RATIO, ACTIVITY_HEIGHT_REM } from "./limits.ts";
import { readRootRemPx } from "./shell-layout.ts";

export function measureActivity(area: HTMLElement, log: HTMLElement) {
  const rem = readRootRemPx();
  const column = getComputedStyle(log.firstElementChild!);
  const available = log.clientHeight - parseFloat(column.paddingBottom) - parseFloat(column.paddingTop) - UI_TARGET.rhythmRem.scroll.fade * rem;
  const list = area.parentElement?.previousElementSibling;
  const reserved = list?.matches('[data-work="list"]') ? list.clientHeight : 0;
  const line = parseFloat(getComputedStyle(area.querySelector(".t-step") ?? area).lineHeight) || rem;
  const limit = Math.min(ACTIVITY_HEIGHT_REM * rem, available * ACTIVITY_HEIGHT_RATIO, Math.max(line, available - reserved - 4 * line));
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
}

