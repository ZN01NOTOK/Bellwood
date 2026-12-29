import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { WORK_PAGE_EDGE_PX } from "./limits.ts";
import { isBouncing, restingTop } from "./scroll-ends.ts";
import type { WorkResult } from "./useWorkPage.ts";
import type { WorkAccess, WorkAnchor, WorkVisit } from "./work-visit.ts";

/** How a presentation reads a place off its rows and gives one the focus. */
interface Ways {
  readonly remember: (body: HTMLElement, target?: HTMLElement) => WorkAnchor | undefined;
  readonly focus: (body: HTMLElement, row: Element | null | undefined, control: string) => void;
  /** Without buttons for it, the top of a list shows what is new there and asks for newer rows by itself. */
  readonly opensUp: boolean;
}

function rowsIn(body: HTMLElement, live = false) {
  // A finished Worker can already have a different button with the same key in Recent.
  return Array.from(body.querySelectorAll<HTMLElement>(live ? "ul.work-item-list [data-work-row]" : "[data-work-row]"));
}

function remember(body: HTMLElement, target?: HTMLElement): WorkAnchor | undefined {
  if (target?.closest('[data-control="disclosure"]')) return;
  const rows = rowsIn(body);
  const past = isBouncing(body) ? body.scrollTop - restingTop(body) : 0;
  const top = body.getBoundingClientRect().top - past;
  const row = target?.closest<HTMLElement>("[data-work-row]") ?? rows.find(el => el.getBoundingClientRect().bottom > top);
  if (!row) return;
  const i = rows.indexOf(row);
  return { key: row.dataset.workRow!, index: i, control: target?.closest<HTMLElement>("[data-control]")?.dataset.control ?? (target ? "title" : ""),
    openGroup: row.closest<HTMLElement>("[data-open-group]")?.dataset.openGroup,
    offset: row.getBoundingClientRect().top - top, ...(past > 0 && { end: restingTop(body) }), next: rows[i + 1]?.dataset.workRow, prev: rows[i - 1]?.dataset.workRow };
}

function liveGroup(anchor?: WorkAnchor) {
  return !!anchor?.openGroup || anchor?.control === "details";
}

/** The anchor's row, or the closest one left, and where the view rests with it in its place. */
function placeOf(body: HTMLElement, anchor: WorkAnchor | undefined, hasNewer: boolean, original: boolean) {
  const rows = anchor ? rowsIn(body, liveGroup(anchor)) : [];
  const row = anchor && [anchor.key, anchor.next, anchor.prev].map(key => rows.find(el => el.dataset.workRow === key)).find(Boolean);
  const start = row ? body.scrollTop + row.getBoundingClientRect().top - body.getBoundingClientRect().top : 0;
  const offset = row && anchor?.control && !original
    ? Math.max(0, Math.min(anchor.offset, body.clientHeight - row.offsetHeight)) : anchor?.offset ?? 0;
  const atTop = !row || (anchor!.atTop && !hasNewer && start + row.offsetHeight <= body.clientHeight);
  return { row, target: atTop ? 0 : start - offset };
}

function focusRow(body: HTMLElement, row: Element | null | undefined, control: string) {
  const button = row?.querySelector<HTMLButtonElement>('button:enabled[data-control="' + control + '"]')
    ?? row?.querySelector<HTMLButtonElement>("button:enabled");
  (button ?? body.closest(".work-panel")?.querySelector("h2"))?.focus({ preventScroll: true });
}

const MARKED: Ways = { remember, focus: focusRow, opensUp: false };

const buttonsIn = (row: Element | null | undefined) => Array.from(row?.querySelectorAll<HTMLButtonElement>("button:enabled") ?? []);

/** The way back is the first button of a panel, for when no row can take the focus. */
const focusPanel = (body: HTMLElement) => body.closest("section")?.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });

const REGISTERED: Ways = {
  opensUp: true,
  remember(body, target) {
    const button = target?.closest("button");
    const at = button ? buttonsIn(button.closest("[data-work-row]")).indexOf(button) : -1;
    const place = remember(body, at < 0 ? undefined : button!);
    return place && at > 0 ? { ...place, control: String(at) } : place;
  },
  focus(body, row, control) {
    const buttons = buttonsIn(row);
    const button = buttons[Number(control)] ?? buttons[0];
    if (button) button.focus({ preventScroll: true });
    else focusPanel(body);
  },
};

function liveFocus(target: HTMLElement) {
  const item = target.closest("li.work-item");
  if (!item || !target.closest("[data-work-row]")) return;
  const group = item.parentElement?.closest("li.work-item");
  return { target, neighbors: [item.nextElementSibling, item.previousElementSibling,
    group, group?.nextElementSibling, group?.previousElementSibling] };
}

/** What a view knows about its rows that the list it pages does not. */
export interface WorkRows {
  /** The key of the row where the list starts, when other rows stand above it. */
  readonly start?: string | undefined;
  /** Changes when rows on show change places without a new answer. */
  readonly order?: string | undefined;
}
const NO_ROWS: WorkRows = {};

/** True when more rows of the list belong right where the reader is looking. */
function seesStart(body: HTMLElement, start: string | undefined): boolean {
  const row = start === undefined ? undefined : rowsIn(body).find(el => el.dataset.workRow === start);
  if (!row) return body.scrollTop < WORK_PAGE_EDGE_PX;
  const top = row.getBoundingClientRect().top - body.getBoundingClientRect().top;
  return top > -WORK_PAGE_EDGE_PX && top < body.clientHeight + WORK_PAGE_EDGE_PX;
}

function visiblePlace(body: HTMLElement, visit: WorkVisit, anchor = visit.anchor) {
  if (visit.target.view !== "overview" || !anchor) return;
  const rows = rowsIn(body);
  const row = rows.find(el => el.dataset.workRow === anchor.key);
  if (!row) return;
  const rect = row.getBoundingClientRect();
  const panel = body.getBoundingClientRect();
  if (rect.top >= panel.top && rect.bottom <= panel.bottom) return { ...anchor, index: rows.indexOf(row), offset: rect.top - panel.top };
}

function useAnchor(ref: RefObject<HTMLDivElement | null>, access: WorkAccess | null, ready: boolean, list: WorkResult | undefined, ways: Ways, { start: first, order }: WorkRows = NO_ROWS) {
  const pending = useRef<"restore" | WorkAnchor | undefined>("restore");
  const stripRef = useRef<HTMLDivElement>(null);
  const stripFocused = useRef(false);
  const placed = useRef<WorkVisit>(undefined);
  /** The visit whose place waits for the end of a bounce, which a write would break off. Its anchor stays as it is until then. */
  const held = useRef<WorkVisit>(undefined);
  const visit = access?.visit;
  const version = [list?.version ?? access?.revision, order].join();
  useLayoutEffect(() => {
    // Only Back should replay a live group's clicked control.
    if (!visit?.anchor?.control || !liveGroup(visit.anchor)) pending.current = "restore";
  }, [version, visit]);
  function load(next: boolean) {
    if (!list?.canPage || !ref.current || list.failed || !(next ? list.more : list.newer)) return;
    pending.current = held.current ? visit?.anchor : (visit && visiblePlace(ref.current, visit)) ?? ways.remember(ref.current);
    if (next) list.next();
    else list.previous();
  }
  useLayoutEffect(() => {
    const body = ref.current;
    if (stripFocused.current && !stripRef.current) {
      stripFocused.current = false;
      if (body && access?.visible && document.activeElement === document.body) {
        if (visit?.target.view !== "overview") focusPanel(body);
        else if (visit.anchor?.control) pending.current = "restore";
        else {
          // A reader who scrolled away has a position, but no action for Enter to repeat.
          body.tabIndex = -1;
          body.focus({ preventScroll: true });
        }
      }
    }
    if (held.current && (held.current !== visit || !access?.visible)) {
      if (held.current === visit) pending.current = "restore";
      held.current = undefined;
    }
    const request = pending.current;
    if (!body || !visit || !access?.visible || list?.loading || list?.placed === false || !request) return;
    const focus = request === "restore";
    const anchor = focus ? visit.anchor : request;
    const live = liveGroup(anchor);
    // Live rows exist before Recent resolves. Only the final scroll range depends on that response.
    if (!ready && (!live || !focus)) return;
    pending.current = ready ? undefined : anchor;
    // Rows replaced later under a reader who is already here must not take the focus from another field.
    const mayFocus = !(visit.target.view === "group" && document.activeElement?.matches('[role="tab"]')) && (placed.current !== visit || document.activeElement === null || document.activeElement === document.body);
    if (ready) placed.current = visit;
    const { row, target } = placeOf(body, anchor, !!list?.newer, visit.target.view === "original");
    held.current = undefined;
    if (row && isBouncing(body)) {
      if (target !== (anchor!.end ?? restingTop(body))) {
        held.current = visit;
        visit.remember(anchor);
      }
    } else if (row && anchor!.end !== undefined && body.scrollTop > anchor!.end) {
      // A new page moved the end away under the bounce, so the view stays where it got to and only follows its row.
      if (target !== anchor!.end) body.scrollTop += target - anchor!.end;
      visit.remember(ways.remember(body));
    } else if (row && target !== body.scrollTop) body.scrollTop = target;
    const range = body.scrollHeight - body.clientHeight;
    // Too few rows below to put the reader's row back where it was, so the next page comes first.
    if (list?.more && list.canPage && !list.failed && body.clientHeight > 0 && (range < WORK_PAGE_EDGE_PX || target > range + 1)) {
      pending.current = "restore";
      list.next();
      return;
    }
    if (anchor) {
      if (focus && anchor.control && mayFocus) ways.focus(body, row, anchor.control);
      if (live && !held.current && !anchor.control && row?.dataset.workRow !== anchor.key) visit.remember(ways.remember(body));
    }
    // The very top cannot be scrolled up, so nothing else would ask for the rows above it.
    if (ways.opensUp && ready && body.clientHeight > 0 && seesStart(body, first)) load(false);
  });
  return {
    stripRef,
    setStripFocused(focused: boolean) {
      stripFocused.current = focused;
    },
    cancel() {
      pending.current = undefined;
      placed.current = visit;
      if (held.current && ref.current) visit?.remember(ways.remember(ref.current));
      held.current = undefined;
    },
    clicked(body: HTMLElement, target: HTMLElement) {
      const place = ways.remember(body, target);
      held.current = undefined;
      visit?.remember(place && ways.opensUp && body.scrollTop <= 0 ? { ...place, atTop: true } : place);
    },
    scrolled(body: HTMLElement) {
      if (!visit || pending.current === "restore") return;
      const isOver = held.current && !isBouncing(body);
      if (isOver) {
        held.current = undefined;
        const { row, target } = placeOf(body, visit.anchor, !!list?.newer, visit.target.view === "original");
        if (row && target !== body.scrollTop) body.scrollTop = target;
      }
      if (!held.current) {
        const place = visiblePlace(body, visit) ?? (ways.opensUp && body.scrollTop <= 0 && !list?.newer ? undefined : ways.remember(body));
        visit.remember(place);
      }
      // A page asked for during the bounce must not move the view by the same change again.
      if (isOver && pending.current) pending.current = visit.anchor;
      if (body.scrollHeight - body.scrollTop - body.clientHeight < WORK_PAGE_EDGE_PX) load(true);
      else if (seesStart(body, first)) load(false);
    },
  };
}

export function useWorkAnchor(access: WorkAccess | null, ready: boolean, list?: WorkResult) {
  const ref = useRef<HTMLDivElement>(null);
  const focused = useRef<ReturnType<typeof liveFocus>>(undefined);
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
  const { cancel, clicked, scrolled } = useAnchor(ref, access, ready, list, MARKED);
  return {
    ref, onWheel: cancel, onKeyDown: cancel, onPointerDown: cancel,
    onFocusCapture(e: React.FocusEvent<HTMLDivElement>) {
      if (access?.visit.target.view === "overview" && access.visible) focused.current = liveFocus(e.target);
    },
    onBlurCapture(e: React.FocusEvent<HTMLDivElement>) {
      if (focused.current?.target === e.target) focused.current = undefined;
    },
    onClickCapture(e: React.MouseEvent<HTMLDivElement>) {
      clicked(e.currentTarget, e.target as HTMLElement);
    },
    onScroll(e: React.UIEvent<HTMLDivElement>) {
      scrolled(e.currentTarget);
    },
  };
}

interface HeldFocus {
  readonly target: HTMLElement;
  readonly place: WorkAnchor;
}

/** Keeps the focus on the same Worker when its row moves, also to another list, and on a neighbour when the row goes away. */
function useFocusFollows(ref: RefObject<HTMLDivElement | null>, access: WorkAccess | null, placed = true) {
  const held = useRef<HeldFocus>(undefined);
  const hold = (body: HTMLElement, target: HTMLElement) => {
    if (!target.closest("[data-work-row]")) {
      // Try again goes away once it worked, and the row above it is the closest thing left.
      const above = rowsIn(body).findLast(el => el.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING);
      held.current = { target, place: { key: above?.dataset.workRow ?? "", control: "title", offset: 0 } };
      return;
    }
    const place = REGISTERED.remember(body, target);
    held.current = place?.control ? { target, place } : undefined;
  };
  useLayoutEffect(() => {
    const was = held.current;
    const body = ref.current;
    if (!was || !body) return;
    held.current = undefined;
    if (access?.visible === false) return;
    if (document.activeElement === was.target) return hold(body, was.target);
    if (document.activeElement !== document.body) return;
    const visit = access?.visit;
    if (visit?.target.view === "overview" && was.target.closest("[data-work-row]") && (!placed || visit.anchor?.key !== was.place.key)) return;
    const rows = rowsIn(body);
    const row = [was.place.key, was.place.next, was.place.prev].map(key => rows.find(el => el.dataset.workRow === key)).find(el => buttonsIn(el).length > 0);
    REGISTERED.focus(body, row, was.place.control);
  });
  const release = (target: EventTarget | null) => {
    // A row that moves in the page loses the focus too. That happens inside one step, and only a reader who left is still away after it.
    queueMicrotask(() => {
      if (held.current?.target === target && document.activeElement !== target && held.current.target.isConnected) held.current = undefined;
    });
  };
  return { hold, release };
}

/** 32-bit FNV-1a, so that a place in a report holds none of its text. */
function hashOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}

/** Marks each block of a text that occurs once, so that a reader keeps their line when parts come and go around it. */
function markBlocks(text: HTMLElement | null) {
  const blocks = Array.from(text?.firstElementChild?.children ?? []) as HTMLElement[];
  const keys = blocks.map((block) => (block.textContent ? "text:" + block.textContent.length + ":" + hashOf(block.textContent) : ""));
  const seen = new Map<string, number>();
  for (const key of keys) seen.set(key, (seen.get(key) ?? 0) + 1);
  blocks.forEach((block, i) => {
    const key = keys[i]!;
    if (key !== "" && seen.get(key) === 1) block.dataset.workRow = key;
    else delete block.dataset.workRow;
  });
}

/**
 * The same place for a view that writes no attributes and no listeners of its own: `bodyRef` goes to the panel, which has
 * to stay mounted as long as the caller, `rowRef(key)` to every row, and `textRef` around a text.
 */
export function useWorkPlace(access: WorkAccess | null, ready: boolean, list?: WorkResult, rows: WorkRows = NO_ROWS) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [marks] = useState(() => new Map<string, (node: HTMLElement | null) => void>());
  useLayoutEffect(() => markBlocks(textRef.current));
  const { hold, release } = useFocusFollows(bodyRef, access, list?.placed);
  const { cancel, clicked, scrolled, stripRef, setStripFocused } = useAnchor(bodyRef, access, ready, list, REGISTERED, rows);
  const visit = access?.visit;
  const visible = access?.visible;
  useLayoutEffect(() => {
    // Opening a page takes away the row that was pressed, and the focus with it.
    if (bodyRef.current && visit?.from && !visit.anchor && !visit.focusAction && visible && document.activeElement === document.body) focusPanel(bodyRef.current);
  }, [visit, visible]);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !visible || visit?.target.view !== "overview") return;
    return visit.observeRows(key => visiblePlace(body, visit, { key, offset: 0, control: "" }));
  }, [visit, visible]);

  const onWheel = useEffectEvent(cancel);
  const onScroll = useEffectEvent(() => scrolled(bodyRef.current!));
  const onInteraction = useEffectEvent((event: Event) => {
    const body = bodyRef.current!;
    const target = event.target as HTMLElement;
    const overview = visit?.target.view === "overview";
    // Only a row can replace the reader's target. Retry belongs to the pending read.
    if (overview && !target.closest("[data-work-row]")) return;
    if (event.type === "click") return clicked(body, target);
    if (event.type === "focusin") hold(body, target);
    else cancel();
    if (overview && event.type !== "keydown") visit.remember(REGISTERED.remember(body, target));
  });
  const onFocusChange = useEffectEvent((event: FocusEvent) => {
    const body = bodyRef.current!;
    const target = event.target as Element;
    const strip = stripRef.current;
    if (event.type === "focusin") {
      setStripFocused(!!strip?.contains(target));
      if (body.contains(target)) onInteraction(event);
      return;
    }
    release(target);
    const next = event.relatedTarget;
    if (!(next instanceof Element) || body.contains(next) || strip?.contains(next)) return;
    setStripFocused(false);
    if (visit?.target.view === "overview" && (body.contains(target) || strip?.contains(target))) {
      visit.remember(body.scrollTop > 0 ? REGISTERED.remember(body) : undefined);
    }
  });
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const stop = new AbortController();
    const { signal } = stop;
    body.addEventListener("scroll", () => onScroll(), { passive: true, signal });
    body.addEventListener("wheel", () => onWheel(), { passive: true, signal });
    for (const type of ["keydown", "pointerdown"]) body.addEventListener(type, event => onInteraction(event), { signal });
    // Before the row acts on the press, since acting may already leave this page.
    body.addEventListener("click", event => onInteraction(event), { capture: true, signal });
    // The refresh notice and the list share one visit even though only the list scrolls.
    const panel = body.closest("section") ?? body;
    for (const type of ["focusin", "focusout"] as const) panel.addEventListener(type, event => onFocusChange(event), { signal });
    return () => stop.abort();
  }, []);

  const rowRef = useCallback((key: string) => {
    const known = marks.get(key);
    if (known) return known;
    const mark = (node: HTMLElement | null) => {
      if (node) node.dataset.workRow = key;
      else if (marks.get(key) === mark) marks.delete(key);
    };
    marks.set(key, mark);
    return mark;
  }, [marks]);
  return { bodyRef, rowRef, textRef, stripRef };
}
