import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { SETTLE_MS } from "../limits.ts";
import { TargetIconButton } from "./button.tsx";
import { X, PanelRight } from "./target-icons.ts";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import type { ComponentProps } from "react";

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
  items: readonly { key: string; title: string; mark?: ReactNode }[];
  selected: string;
  onPick: (key: string) => void;
  onRemove: (key: string) => void;
  onHide: () => void;
  leading?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const bar = useRef<HTMLDivElement>(null);
  const picked = useRef({ key: "", at: -Infinity });
  const focus = useRef(false);
  const active = items.findIndex(item => item.key === selected);
  useLayoutEffect(() => {
    const tab = bar.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!tab) return;
    tab.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (focus.current || document.activeElement?.matches('[data-place="chat"] textarea')) queueMicrotask(() => tab.focus({ preventScroll: true }));
    focus.current = false;
  }, [active, selected, items.length]);
  function remove(key: string) {
    if (key === "work") return;
    focus.current = true;
    onRemove(key);
  }
  function item({ key, title, mark }: typeof items[number], i: number) {
    const on = selected === key;
    return (
      <div key={key} className="t-tab" data-on={on || undefined} data-fixed={key === "work" || undefined}
        onMouseDown={e => { if (e.button === 1) e.preventDefault(); }}
        onAuxClick={e => { if (e.button === 1) remove(key); }}>
        <button type="button" role="tab" id={id + i} aria-controls={id} aria-selected={on} tabIndex={on ? 0 : -1} title={title}
          onKeyDown={e => {
            const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: items.length - 1 }[e.key];
            if (next === undefined && e.key !== "Delete") return;
            e.preventDefault();
            if (next === undefined) remove(key);
            else bar.current?.querySelectorAll<HTMLElement>('[role="tab"]')[(next + items.length) % items.length]?.focus();
          }}
          onClick={e => {
            if (on) return;
            picked.current = { key, at: e.detail ? performance.now() : -Infinity };
            onPick(key);
          }}>
          {mark}<span className="t-cut">{title}</span>
        </button>
        {on && key !== "work" && (
          <TargetIconButton size="tiny" tabIndex={-1} aria-label={`Close ${title}`} onClick={e => {
            if (!e.detail || picked.current.key !== key || performance.now() - picked.current.at >= SETTLE_MS) remove(key);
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
          <div className="t-tabs-scroll">{items.map((entry, i) => fixed && !i ? null : item(entry, i))}</div>
        </div>
        <TargetIconButton aria-label="Hide side panel" onClick={onHide}><PanelRight /></TargetIconButton>
      </header>
      <div id={id} role="tabpanel" aria-labelledby={id + active} className="flex min-h-0 flex-1 flex-col">{children}</div>
    </>
  );
}
