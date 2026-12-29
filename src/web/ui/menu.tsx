import * as MenuPrimitive from "@radix-ui/react-dropdown-menu";
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type * as React from "react";
import { flushSync } from "react-dom";
import { UI_TARGET } from "../../shared/ui-target.ts";
import { readRootRemPx, useMobileShell } from "../shell-layout.ts";
import { usePopupNavigation } from "../use-popup-navigation.ts";
import { usePressScope } from "../use-press-guard.ts";
import { useAreaMark } from "./area.tsx";
import type { Icon } from "./icons.ts";
import { useScrollArea } from "./scroll-area.ts";
import { Check, ChevronRight } from "./target-icons.ts";
import { TruncatedText } from "./truncated-text.tsx";

/** A menu on the button passed as trigger. Arrows, Home, End, letters and Escape work, and the focus goes back to the button. */
export function Menu({ trigger, children, side = "bottom", align = "start", open, onOpenChange }: {
  trigger: React.ReactElement;
  children: React.ReactNode;
  side?: "top" | "bottom";
  align?: "start" | "center" | "end";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  return (
    <MenuPrimitive.Root {...(open === undefined ? {} : { open })} {...(onOpenChange === undefined ? {} : { onOpenChange })}>
      <MenuPrimitive.Trigger asChild>{trigger}</MenuPrimitive.Trigger>
      <MenuFloat side={side} align={align}>{children}</MenuFloat>
    </MenuPrimitive.Root>
  );
}

function MenuFloat({ children, onCloseAutoFocus, ...props }: React.ComponentProps<typeof MenuPrimitive.Content>) {
  const mark = useAreaMark();
  const { onCloseAutoFocus: clearSearch, ...navigation } = usePopupNavigation("menu");
  const scroll = useScrollArea<HTMLDivElement>();
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Content {...mark} {...navigation} sideOffset={8} collisionPadding={12} loop className="t-float t-menu" {...props}
        onCloseAutoFocus={(event) => {
          clearSearch();
          onCloseAutoFocus?.(event);
        }}
      >
        <div ref={scroll}>{children}</div>
      </MenuPrimitive.Content>
    </MenuPrimitive.Portal>
  );
}

const BRANCH_GAP_PX = 4;

/** Rows that each open their choices beside them, inside a window that stays open. Arrows, Home, End and letters move between them. */
export function MenuBranches({ label, children }: { label: string; children: React.ReactNode }) {
  const { onKeyDownCapture } = usePopupNavigation("menu");
  return <div role="menu" aria-label={label} className="t-menu-list" onKeyDownCapture={onKeyDownCapture}>{children}</div>;
}

/**
 * One row of MenuBranches: a name, the value it has and an arrow. Its choices open beside it at the one that is checked.
 * Right opens them, Left and Escape go back to the row.
 */
export function MenuBranch({ name, value, disabled = false, onClosed, children }: {
  name: string;
  value?: string | undefined;
  disabled?: boolean;
  /** Before the row gets the focus back. preventDefault leaves the focus to the caller. */
  onClosed?: (event: Event) => void;
  children: React.ReactNode;
}) {
  const phone = useMobileShell();
  const [open, setOpen] = useState(false);
  const pad = UI_TARGET.rhythmRem.menu.pad * readRootRemPx();
  // Or it would open again by itself once the row can be used.
  if (open && disabled) setOpen(false);
  return (
    <MenuPrimitive.Root modal={false} open={open} onOpenChange={setOpen}>
      <MenuPrimitive.Trigger
        role="menuitem"
        aria-label={value === undefined ? name : `${name}: ${value}`}
        aria-disabled={disabled || undefined}
        disabled={disabled}
        className="t-menu-row"
        data-phone={phone || undefined}
        onKeyDown={(event) => {
          if (event.key !== "ArrowRight") return;
          event.preventDefault();
          setOpen(true);
        }}
      >
        <span className="t-menu-name">{name}</span>
        {value !== undefined && <TruncatedText className="t-menu-end">{value}</TruncatedText>}
        <span className="t-menu-turn"><ChevronRight /></span>
      </MenuPrimitive.Trigger>
      <MenuFloat
        side={phone ? "bottom" : "right"}
        align="start"
        // The row stands inside its window, and the first choice inside its own.
        sideOffset={pad + BRANCH_GAP_PX}
        alignOffset={-pad}
        data-branch=""
        {...(onClosed && { onCloseAutoFocus: onClosed })}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft") return;
          event.preventDefault();
          setOpen(false);
        }}
      >
        <StartAtChecked />
        {children}
      </MenuFloat>
    </MenuPrimitive.Root>
  );
}

/** Puts the checked row in the middle of what shows and gives it the focus, once, as soon as the rows are there. */
function StartAtChecked() {
  const here = useRef<HTMLSpanElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const list = here.current?.parentElement;
    const row = done.current ? null : list?.querySelector<HTMLElement>("[aria-checked='true']");
    if (!list || !row) return;
    done.current = true;
    // scrollIntoView would also move what is behind the list.
    list.scrollTop = row.offsetTop - (list.clientHeight - row.offsetHeight) / 2;
    row.focus({ preventScroll: true });
  });
  return <span ref={here} hidden />;
}

function RowParts({ icon: RowIcon, name, end, checked }: { icon?: Icon | undefined; name: string; end?: string | undefined; checked?: boolean | undefined }) {
  return (
    <>
      {RowIcon && <span className="t-slot"><RowIcon /></span>}
      <TruncatedText className="t-menu-name">{name}</TruncatedText>
      {end && <span className="t-menu-end">{end}</span>}
      {checked && <Check />}
    </>
  );
}

interface MenuRowProps {
  name: string;
  icon?: Icon;
  /** Why the row cannot be picked, or the value it has. */
  end?: string | undefined;
  disabled?: boolean;
  onSelect: () => void;
}

export function MenuItem({ name, icon, end, disabled = false, onSelect }: MenuRowProps) {
  const phone = useMobileShell();
  return (
    <MenuPrimitive.Item className="t-menu-row" data-phone={phone || undefined} disabled={disabled} onSelect={onSelect}>
      <RowParts icon={icon} name={name} end={end} />
    </MenuPrimitive.Item>
  );
}

/** A row that saves a file under its own name. It is a link, so the browser does the rest. */
export function MenuDownload({ name, file }: { name: string; file: { readonly url: string; readonly name: string } }) {
  const phone = useMobileShell();
  return (
    <MenuPrimitive.Item asChild>
      <a className="t-menu-row" data-phone={phone || undefined} href={file.url} download={file.name}><RowParts name={name} /></a>
    </MenuPrimitive.Item>
  );
}

/** A row of a menu that picks one of several. */
export function MenuChoice({ checked, name, icon, end, title, wrap, disabled = false, onSelect }: MenuRowProps & {
  checked: boolean;
  wrap?: boolean;
  /** More about it, under the pointer. */
  title?: string | undefined;
}) {
  const phone = useMobileShell();
  return (
    <MenuPrimitive.CheckboxItem className="t-menu-row" role="menuitemradio" data-wrap={wrap || undefined} title={title} data-phone={phone || undefined} checked={checked} disabled={disabled} onSelect={onSelect}>
      <RowParts icon={icon} name={name} end={end} checked={checked} />
    </MenuPrimitive.CheckboxItem>
  );
}

export function MenuLine() {
  return <div role="separator" className="t-menu-line" />;
}

export interface CommandItem {
  id: string;
  actionId?: string;
  name: string;
  icon?: Icon;
}

/** What a command list needs on the text box that keeps the focus while the list is open. */
export function commandListProps(listId: string, active: string | null): React.AriaAttributes & { role: "combobox" } {
  return { role: "combobox", "aria-expanded": true, "aria-controls": listId, "aria-autocomplete": "list", ...(active === null ? {} : { "aria-activedescendant": `${listId}-${active}` }) };
}

/** Where an arrow key takes the marked row, or null for any other key. */
export function moveCommand(items: readonly CommandItem[], active: string | null, key: string): string | null {
  if (items.length === 0 || (key !== "ArrowDown" && key !== "ArrowUp")) return null;
  const at = items.findIndex((item) => item.id === active);
  const to = key === "ArrowDown" ? (at + 1) % items.length : (Math.max(at, 0) - 1 + items.length) % items.length;
  return items[to]!.id;
}

/** The list that / and @ open over the message box. The box keeps the focus and moves the marked row. */
export function CommandList({ id, label, items, active, onActive, onPick, fileState }: {
  id?: string;
  fileState?: "ready" | "waiting" | undefined;
  label: string;
  items: readonly CommandItem[];
  active: string | null;
  onActive: (id: string) => void;
  onPick: (id: string) => void;
}) {
  const own = useId();
  const listId = id ?? own;
  const list = useRef<HTMLDivElement>(null);
  const scroll = useScrollArea(list);
  const area = useRef<HTMLDivElement>(null);
  const height = useRef(0);
  const entry = useRef<{ pointerId: number; clientX: number; clientY: number } | null>(null);
  const guard = usePressScope(fileState ?? JSON.stringify(items.map((item) => item.actionId ?? item.id)));
  useLayoutEffect(() => {
    const el = area.current!;
    // A tap meant for the old list must not reach the conversation underneath.
    if (fileState === "ready") height.current = el.offsetHeight;
    if (fileState === "waiting") el.style.height = `${height.current}px`;
  }, [fileState]);
  useEffect(() => {
    const box = list.current;
    const row = box?.querySelector<HTMLElement>("[aria-selected='true']");
    if (!box || !row) return;
    // scrollIntoView would also move the conversation behind the list.
    box.scrollTop = Math.min(Math.max(box.scrollTop, row.offsetTop + row.offsetHeight - box.clientHeight), row.offsetTop);
  }, [active]);
  if (fileState === "waiting") {
    return <div key="waiting" ref={area} aria-hidden="true" onPointerDown={(event) => event.preventDefault()} {...guard} />;
  }
  return (
    <div ref={area} id={listId} role="listbox" aria-label={label} className="t-float t-menu" data-wide="" {...guard}>
      <div ref={scroll}>
        {items.length === 0 && <div className="t-menu-none" role="status">No matches</div>}
        {items.map((item) => (
          <div
            key={item.id}
            id={`${listId}-${item.id}`}
            role="option"
            aria-selected={item.id === active}
            className="t-menu-row"
            onPointerEnter={({ pointerId, clientX, clientY }) => {
              entry.current = { pointerId, clientX, clientY };
            }}
            onPointerMove={({ pointerId, clientX, clientY, pointerType, buttons }) => {
              const start = entry.current;
              entry.current = null;
              // Opening or scrolling under a still pointer fires enter without a move at that point.
              if (start?.pointerId !== pointerId || start.clientX !== clientX || start.clientY !== clientY || pointerType === "touch" || buttons) return;
              if (item.id !== active) flushSync(() => onActive(item.id));
            }}
            // The text box must not lose the focus to the list.
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => onPick(item.id)}
          >
            <RowParts icon={item.icon} name={item.name} />
          </div>
        ))}
      </div>
    </div>
  );
}

export function MenuFacts({ rows }: { rows: readonly { label: string; value: string }[] }) {
  return <dl className="t-menu-facts">{rows.map(({ label, value }) => <Fragment key={label}><dt>{label}</dt><dd>{value}</dd></Fragment>)}</dl>;
}

export function MenuPress({ name, end, disabled, onSelect, arrow }: MenuRowProps & { arrow?: boolean }) {
  return (
    <button type="button" role="menuitem" disabled={disabled} aria-disabled={disabled || undefined} className="t-menu-row" onClick={onSelect}>
      <span className="t-menu-name">{name}</span>
      {end && <TruncatedText className="t-menu-end">{end}</TruncatedText>}
      {arrow && <span className="t-menu-turn"><ChevronRight /></span>}
    </button>
  );
}
