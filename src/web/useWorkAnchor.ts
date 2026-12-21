import { useLayoutEffect, useRef } from "react";
import { WORK_PAGE_EDGE_PX } from "./limits.ts";
import type { WorkResult } from "./useWorkPage.ts";
import type { WorkAccess, WorkAnchor } from "./work-visit.ts";

function rowsIn(body: HTMLElement) {
  return Array.from(body.querySelectorAll<HTMLElement>("[data-work-row]"));
}

function remember(body: HTMLElement, target?: HTMLElement): WorkAnchor | undefined {
  if (target?.closest('[data-control="disclosure"]')) return;
  const rows = rowsIn(body);
  const top = body.getBoundingClientRect().top;
  const row = target?.closest<HTMLElement>("[data-work-row]") ?? rows.find(el => el.getBoundingClientRect().bottom > top);
  if (!row) return;
  const i = rows.indexOf(row);
  return { key: row.dataset.workRow!, control: target?.closest<HTMLElement>("[data-control]")?.dataset.control ?? (target ? "title" : ""),
    openGroup: row.closest<HTMLElement>("[data-open-group]")?.dataset.openGroup,
    offset: row.getBoundingClientRect().top - top, next: rows[i + 1]?.dataset.workRow, prev: rows[i - 1]?.dataset.workRow };
}

export function useWorkAnchor(access: WorkAccess | null, ready: boolean, list?: WorkResult) {
  const ref = useRef<HTMLDivElement>(null);
  const pending = useRef(true);
  const paging = useRef<WorkAnchor | undefined>(undefined);
  const visit = access?.visit;
  const version = list?.version ?? access?.revision;
  useLayoutEffect(() => {
    // Restore the live group on return, but never replay its focus on a background revision.
    const anchor = visit?.anchor;
    if (anchor?.control && (anchor.openGroup || anchor.control === "details")) return;
    pending.current = true;
    paging.current = undefined;
  }, [version, visit]);
  useLayoutEffect(() => {
    const body = ref.current;
    if (!body || !visit || !access?.visible || !ready || list?.loading || (!pending.current && !paging.current)) return;
    const anchor = paging.current ?? visit.anchor;
    const focus = !paging.current;
    pending.current = false;
    paging.current = undefined;
    if (list?.more && !list.loading && !list.failed && body.clientHeight > 0 &&
        body.scrollHeight - body.clientHeight < WORK_PAGE_EDGE_PX) {
      pending.current = true;
      list.next();
      return;
    }
    if (!anchor) return;
    const rows = rowsIn(body);
    const row = [anchor.key, anchor.next, anchor.prev].map(key => rows.find(el => el.dataset.workRow === key)).find(Boolean);
    if (!row) {
      if (focus && anchor.control) body.closest(".work-panel")?.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
      return;
    }
    body.scrollTop += row.getBoundingClientRect().top - body.getBoundingClientRect().top - anchor.offset;
    if (focus && anchor.control) {
      const control = row.querySelector<HTMLElement>('[data-control="' + anchor.control + '"]') ?? row.querySelector<HTMLElement>("button");
      control?.focus({ preventScroll: true });
    }
  });
  const cancel = () => { pending.current = false; paging.current = undefined; };
  function load(next: boolean) {
    if (!list || !ref.current || list.loading || list.failed || !(next ? list.more : list.newer)) return;
    paging.current = remember(ref.current);
    if (next) list.next();
    else list.previous();
  }
  return {
    ref, onWheel: cancel, onKeyDown: cancel, onPointerDown: cancel,
    onClickCapture(e: React.MouseEvent<HTMLDivElement>) {
      visit?.remember(remember(e.currentTarget, e.target as HTMLElement));
    },
    onScroll(e: React.UIEvent<HTMLDivElement>) {
      if (!visit || pending.current) return;
      const body = e.currentTarget;
      visit.remember(remember(body));
      if (body.scrollHeight - body.scrollTop - body.clientHeight < WORK_PAGE_EDGE_PX) load(true);
      else if (body.scrollTop < WORK_PAGE_EDGE_PX) load(false);
    },
  };
}
