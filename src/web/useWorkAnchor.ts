import { useLayoutEffect, useRef } from "react";
import { WORK_PAGE_EDGE_PX } from "./limits.ts";
import type { WorkResult } from "./useWorkPage.ts";
import type { WorkAccess, WorkAnchor } from "./work-visit.ts";

function rowsIn(body: HTMLElement, live = false) {
  // A finished Worker can already have a different button with the same key in Recent.
  return Array.from(body.querySelectorAll<HTMLElement>(live ? "ul.work-item-list [data-work-row]" : "[data-work-row]"));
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

function liveGroup(anchor?: WorkAnchor) {
  return !!anchor?.openGroup || anchor?.control === "details";
}

function focusRow(body: HTMLElement, row: Element | null | undefined, control: string) {
  const button = row?.querySelector<HTMLButtonElement>('button:enabled[data-control="' + control + '"]')
    ?? row?.querySelector<HTMLButtonElement>("button:enabled");
  (button ?? body.closest(".work-panel")?.querySelector("h2"))?.focus({ preventScroll: true });
}

function liveFocus(target: HTMLElement) {
  const item = target.closest("li.work-item");
  if (!item || !target.closest("[data-work-row]")) return;
  const group = item.parentElement?.closest("li.work-item");
  return { target, neighbors: [item.nextElementSibling, item.previousElementSibling,
    group, group?.nextElementSibling, group?.previousElementSibling] };
}

export function useWorkAnchor(access: WorkAccess | null, ready: boolean, list?: WorkResult) {
  const ref = useRef<HTMLDivElement>(null);
  const pending = useRef<"restore" | WorkAnchor | undefined>("restore");
  const placed = useRef<WorkAccess["visit"]>(undefined);
  const focused = useRef<ReturnType<typeof liveFocus>>(undefined);
  const visit = access?.visit;
  const version = list?.version ?? access?.revision;
  useLayoutEffect(() => {
    // Only Back should replay a live group's clicked control.
    if (!visit?.anchor?.control || !liveGroup(visit.anchor)) pending.current = "restore";
  }, [version, visit]);
  useLayoutEffect(() => {
    const previous = focused.current;
    if (!previous) return;
    focused.current = undefined;
    const body = ref.current;
    if (!body?.isConnected || !access?.visible) return;
    if (previous.target === document.activeElement) {
      focused.current = liveFocus(previous.target);
    } else if (!previous.target.isConnected && document.activeElement === document.body) {
      const neighbor = previous.neighbors.find(row => row && body.contains(row) && row.querySelector("button:enabled"));
      focusRow(body, neighbor, previous.target.dataset.control ?? "title");
    }
  });
  useLayoutEffect(() => {
    const body = ref.current;
    const request = pending.current;
    if (!body || !visit || !access?.visible || list?.loading || list?.placed === false || !request) return;
    const focus = request === "restore";
    const anchor = focus ? visit.anchor : request;
    const live = liveGroup(anchor);
    // Live rows exist before Recent resolves. Only the final scroll range depends on that response.
    if (!ready && (!live || !focus)) return;
    pending.current = ready ? undefined : anchor;
    // Rows replaced later under a reader who is already here must not take the focus from another field.
    const mayFocus = placed.current !== visit || document.activeElement === null || document.activeElement === document.body;
    if (ready) placed.current = visit;
    const rows = anchor ? rowsIn(body, live) : [];
    const row = anchor && [anchor.key, anchor.next, anchor.prev].map(key => rows.find(el => el.dataset.workRow === key)).find(Boolean);
    const target = row ? body.scrollTop + row.getBoundingClientRect().top - body.getBoundingClientRect().top - anchor.offset : 0;
    if (row) body.scrollTop = target;
    const range = body.scrollHeight - body.clientHeight;
    // Too few rows below to put the reader's row back where it was, so the next page comes first.
    if (list?.more && list.canPage && !list.failed && body.clientHeight > 0 && (range < WORK_PAGE_EDGE_PX || target > range + 1)) {
      pending.current = "restore";
      list.next();
      return;
    }
    if (!anchor) return;
    if (focus && anchor.control && mayFocus) focusRow(body, row, anchor.control);
    if (live && !anchor.control && row?.dataset.workRow !== anchor.key) visit.remember(remember(body));
  });
  const cancel = () => {
    pending.current = undefined;
    placed.current = visit;
  };
  function load(next: boolean) {
    if (!list?.canPage || !ref.current || list.failed || !(next ? list.more : list.newer)) return;
    pending.current = remember(ref.current);
    if (next) list.next();
    else list.previous();
  }
  return {
    ref, onWheel: cancel, onKeyDown: cancel, onPointerDown: cancel,
    onFocusCapture(e: React.FocusEvent<HTMLDivElement>) {
      if (visit?.target.view === "overview" && access?.visible) focused.current = liveFocus(e.target);
    },
    onBlurCapture(e: React.FocusEvent<HTMLDivElement>) {
      if (focused.current?.target === e.target) focused.current = undefined;
    },
    onClickCapture(e: React.MouseEvent<HTMLDivElement>) {
      visit?.remember(remember(e.currentTarget, e.target as HTMLElement));
    },
    onScroll(e: React.UIEvent<HTMLDivElement>) {
      if (!visit || pending.current === "restore") return;
      const body = e.currentTarget;
      visit.remember(remember(body));
      if (body.scrollHeight - body.scrollTop - body.clientHeight < WORK_PAGE_EDGE_PX) load(true);
      else if (body.scrollTop < WORK_PAGE_EDGE_PX) load(false);
    },
  };
}
