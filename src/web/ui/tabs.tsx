import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { SETTLE_MS, TAB_CLOSE_GUARD_MS, TAB_POINTER_SLOP } from "../limits.ts";
import { TargetIconButton } from "./button.tsx";
import { ChevronDown, X, PanelRight } from "./target-icons.ts";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import type { ComponentProps } from "react";
import { Menu, MenuChoice } from "./menu.tsx";
import { labels, motion, useSlots, type TabItem } from "./tab-layout.ts";
import { capture } from "./group-flight.ts";
import { UI_TARGET } from "../../shared/ui-target.ts";
import { useUnsavedGuard } from "../unsaved-guard.tsx";

export const Tabs = TabsPrimitive.Root;
export const TabsList = TabsPrimitive.List;
export const TabsContent = TabsPrimitive.Content;

export function TabsTrigger({ onMouseDown, ...props }: ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      {...props}
      onMouseDown={(event) => {
        onMouseDown?.(event);
        // Radix focuses the tab from script on mouse down, which browsers mark as keyboard focus right after typing.
        if (!event.defaultPrevented && props.disabled !== true && event.button === 0 && !event.ctrlKey) {
          event.currentTarget.focus({ focusVisible: false });
        }
      }}
    />
  );
}

export function TargetTabs({ items, selected, onPick, onRemove, onHide, leading, children }: {
  items: readonly TabItem[];
  selected: string;
  onPick: (key: string) => void;
  onRemove: (key: string) => void;
  onHide: () => void;
  leading?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const { bar, slots, width, live } = useSlots(items, selected);
  const captions = labels(slots, width);
  const picked = useRef({ key: "", at: -Infinity });
  const focus = useRef(false);
  const active = items.findIndex(item => item.key === selected);
  const previous = useRef<HTMLElement | null>(null);
  const slide = useRef<Animation | undefined>(undefined);
  const stopFlight = useRef<(() => void) | undefined>(undefined);
  const source = useRef<ReturnType<typeof capture>>(undefined);
  const { dirty } = useUnsavedGuard();
  const hit = useRef({ x: 0, y: 0, at: -Infinity, closing: false });
  const same = (e: React.MouseEvent) => e.detail && (e.clientX || e.clientY) && Math.hypot(hit.current.x - e.clientX, hit.current.y - e.clientY) <= TAB_POINTER_SLOP;
  const record = (e: React.MouseEvent, closing: boolean) => {
    hit.current = { x: e.clientX, y: e.clientY, at: performance.now(), closing };
  };
  useLayoutEffect(() => {
    const root = bar.current!;
    const tab = root.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!tab) return;
    const slot = tab.parentElement!;
    const sheet = slot.querySelector<HTMLElement>(".t-sheet")!;
    const old = previous.current;
    previous.current = sheet;
    const rise = source.current;
    if (rise && selected.startsWith("g:") && width !== slot.offsetWidth) return;
    source.current = undefined;
    if (focus.current) {
      if (rise) tab.focus({ preventScroll: true });
      else queueMicrotask(() => tab.focus({ preventScroll: true }));
    }
    focus.current = false;
    if (rise && selected.startsWith("g:") && motion()) {
      slide.current?.cancel();
      stopFlight.current?.();
      const start = root.clientWidth, height = root.clientHeight;
      const stop = rise(slot);
      stopFlight.current = stop;
      root.removeAttribute("data-rise");
      const observer = new ResizeObserver(([size]) => {
        if (size && (Math.round(size.contentRect.width) !== start || Math.round(size.contentRect.height) !== height)) stop();
      });
      observer.observe(root);
      return () => {
        observer.disconnect();
        queueMicrotask(() => stop(root.isConnected));
      };
    }
    if (old && old !== sheet && old.isConnected && motion()) {
      const from = old.getBoundingClientRect();
      slide.current?.cancel();
      const to = sheet.getBoundingClientRect();
      slide.current = sheet.animate([
        { transform: "translateX(" + (from.x - to.x) + "px)", width: from.width + "px" },
        { transform: "none", width: to.width + "px" },
      ], { duration: UI_TARGET.motionMs.turn, easing: "ease-in-out" });
    }
  }, [active, selected, items.length, width, bar]);
  function pick(key: string, pointer = false) {
    if (selected === key) return;
    picked.current = { key, at: pointer ? performance.now() : -Infinity };
    onPick(key);
  }
  function remove(key: string) {
    if (key === "work") return;
    focus.current = true;
    onRemove(key);
  }
  function item({ key, title, mark, identity, waiting }: TabItem, at: number) {
    const on = selected === key;
    const closing = !live.has(key);
    const i = items.findIndex(t => t.key === key);
    const caption = captions[at]!;
    return (
      <div key={key === "draft" || key.startsWith("w:") ? identity ?? key : key} className="t-tab" data-on={on || undefined} data-fixed={key === "work" || undefined}
        inert={closing} aria-hidden={closing || undefined}
        onMouseDown={e => { if (e.button === 1) e.preventDefault(); }}
        onAuxClick={e => { if (e.button === 1) remove(key); }}>
        <span className="t-sheet" />
        <button type="button" role="tab" id={closing ? undefined : id + i} aria-controls={id} aria-selected={on} tabIndex={on ? 0 : -1} title={title} aria-label={title}
          onKeyDown={e => {
            const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: items.length - 1 }[e.key];
            if (next === undefined && e.key !== "Delete") return;
            e.preventDefault();
            if (next === undefined) { if (!e.repeat) remove(key); }
            else bar.current?.querySelectorAll<HTMLElement>('.t-tab:not([inert]) [role="tab"]')[(next + items.length) % items.length]?.focus();
          }}
          onClick={e => pick(key, !!e.detail)}>
          {mark && <span className="t-slot" data-waiting={waiting || undefined}>{mark}</span>}
          <span className="t-tab-name">{caption.name}{caption.number && <span> {caption.number}</span>}</span>
        </button>
        {key !== "work" && (
          <TargetIconButton size="tiny" tabIndex={-1} aria-label={`Close ${title}`} onClick={e => {
            const now = performance.now();
            if (!on && (e.nativeEvent as PointerEvent).pointerType === "touch") return pick(key, true);
            if (same(e) && hit.current.closing && now - hit.current.at < TAB_CLOSE_GUARD_MS) return;
            if (e.detail && picked.current.key === key && now - picked.current.at < SETTLE_MS) return;
            record(e, true);
            remove(key);
          }}><X /></TargetIconButton>
        )}
      </div>
    );
  }
  const fixed = items[0]?.key === "work";
  return (
    <>
      <header data-window-drag data-shell-header className="t-panel-head t-tabs-head">
        {leading}
        <div ref={bar} className="t-tabs" role="tablist" aria-label="Side panel">
          {fixed && item(items[0]!, 0)}
          <div className="t-tabs-track">
            <div className="t-tabs-scroll" onWheel={e => {
              if (!e.deltaX && e.deltaY) e.currentTarget.scrollLeft += Math.sign(e.deltaY) * width;
            }}>{slots.map((entry, i) => fixed && !i ? null : item(entry, i))}</div>
          </div>
        </div>
        <Menu align="end" trigger={<TargetIconButton aria-label="All tabs"><ChevronDown /></TargetIconButton>}>
          {items.map(({ key, title }) => <MenuChoice wrap key={key} name={title} title={title} checked={key === selected} onSelect={() => pick(key)} />)}
        </Menu>
        <TargetIconButton aria-label="Hide side panel" onClick={onHide}><PanelRight /></TargetIconButton>
      </header>
      <div id={id} role="tabpanel" aria-labelledby={id + active} className="flex min-h-0 flex-1 flex-col"
        onPointerMove={e => { delete e.currentTarget.dataset.still; }}
        onMouseDownCapture={e => {
          if ((e.target as Element).closest("[data-rise]") && document.activeElement?.matches("textarea,[contenteditable=true]")) e.preventDefault();
        }}
        onClickCapture={e => {
          const row = (e.target as Element).closest<HTMLElement>("[data-rise]");
          if (!row) {
            if (selected.startsWith("g:") && !hit.current.closing && same(e) && (performance.now() - hit.current.at < SETTLE_MS || e.detail > 1)) e.stopPropagation();
            return;
          }
          record(e, false);
          if (dirty?.()) return;
          focus.current = !document.activeElement?.matches("textarea,[contenteditable=true]");
          source.current = capture(row, live.has("g:" + row.dataset.rise));
          if (source.current && bar.current) bar.current.setAttribute("data-rise", "");
          e.currentTarget.dataset.still = "";
        }}>{children}</div>
    </>
  );
}
