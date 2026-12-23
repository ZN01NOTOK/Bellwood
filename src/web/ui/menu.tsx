import * as MenuPrimitive from "@radix-ui/react-dropdown-menu";
import { useEffect, useId, useRef } from "react";
import type * as React from "react";
import { useMobileShell } from "../shell-layout.ts";
import { usePopupNavigation } from "../use-popup-navigation.ts";
import { useAreaMark } from "./area.tsx";
import type { Icon } from "./icons.ts";
import { useScrollArea } from "./scroll-area.ts";
import { Check } from "./target-icons.ts";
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
  const mark = useAreaMark();
  const navigation = usePopupNavigation("menu");
  const scroll = useScrollArea<HTMLDivElement>();
  return (
    <MenuPrimitive.Root {...(open === undefined ? {} : { open })} {...(onOpenChange === undefined ? {} : { onOpenChange })}>
      <MenuPrimitive.Trigger asChild>{trigger}</MenuPrimitive.Trigger>
      <MenuPrimitive.Portal>
        <MenuPrimitive.Content {...mark} {...navigation} side={side} align={align} sideOffset={8} collisionPadding={12} loop className="t-float t-menu">
          <div ref={scroll}>{children}</div>
        </MenuPrimitive.Content>
      </MenuPrimitive.Portal>
    </MenuPrimitive.Root>
  );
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
  end?: string;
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
export function MenuChoice({ checked, name, icon, end, disabled = false, onSelect }: MenuRowProps & { checked: boolean }) {
  const phone = useMobileShell();
  return (
    <MenuPrimitive.CheckboxItem className="t-menu-row" role="menuitemradio" data-phone={phone || undefined} checked={checked} disabled={disabled} onSelect={onSelect}>
      <RowParts icon={icon} name={name} end={end} checked={checked} />
    </MenuPrimitive.CheckboxItem>
  );
}

export function MenuLine() {
  return <div role="separator" className="t-menu-line" />;
}

export interface ChoiceItem {
  id: string;
  name: string;
  end?: string;
  title?: string;
  disabled?: boolean;
  /** An action below a line, not a choice. */
  action?: boolean;
}

/** The rows of a menu inside a window that stays open. Arrows move, Enter picks, and Tab leaves the list. */
export function ChoiceList({ label, items, value, onPick, disabled = false, autoFocus = false }: {
  label: string;
  items: readonly ChoiceItem[];
  value: string | null;
  onPick: (id: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  const phone = useMobileShell();
  const list = useRef<HTMLDivElement>(null);
  const usable = items.filter((item) => item.disabled !== true);
  const stop = (usable.find((item) => item.id === value) ?? usable[0])?.id;
  useEffect(() => {
    if (autoFocus) list.current?.querySelector<HTMLElement>("[tabindex='0']")?.focus({ preventScroll: true });
  }, [autoFocus]);
  const onKeyDown = (event: React.KeyboardEvent) => {
    const rows = [...(list.current?.querySelectorAll<HTMLElement>("[role^='menuitem']:not([aria-disabled='true'])") ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: (at + 1) % rows.length, ArrowUp: (at - 1 + rows.length) % rows.length, Home: 0, End: rows.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    rows[to]?.focus();
  };
  return (
    <div ref={list} role="menu" aria-label={label} className="t-menu-list" onKeyDown={onKeyDown}>
      {items.map((item, i) => (
        <div key={item.id} role="presentation">
          {item.action && i > 0 && <MenuLine />}
          <button
            type="button"
            role={item.action ? "menuitem" : "menuitemradio"}
            aria-checked={item.action ? undefined : item.id === value}
            aria-disabled={disabled || item.disabled || undefined}
            tabIndex={item.id === stop ? 0 : -1}
            title={item.title}
            className="t-menu-row"
            data-phone={phone || undefined}
            onClick={() => {
              if (!disabled && item.disabled !== true) onPick(item.id);
            }}
          >
            <RowParts name={item.name} end={item.end} checked={item.id === value} />
          </button>
        </div>
      ))}
    </div>
  );
}

export interface CommandItem {
  id: string;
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
export function CommandList({ id, label, items, active, onActive, onPick }: {
  id?: string;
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
  useEffect(() => {
    const box = list.current;
    const row = box?.querySelector<HTMLElement>("[aria-selected='true']");
    if (!box || !row) return;
    // scrollIntoView would also move the conversation behind the list.
    box.scrollTop = Math.min(Math.max(box.scrollTop, row.offsetTop + row.offsetHeight - box.clientHeight), row.offsetTop);
  }, [active]);
  return (
    <div id={listId} role="listbox" aria-label={label} className="t-float t-menu" data-wide="">
      <div ref={scroll}>
        {items.length === 0 && <div className="t-menu-none" role="status">No matches</div>}
        {items.map((item) => (
          <div
            key={item.id}
            id={`${listId}-${item.id}`}
            role="option"
            aria-selected={item.id === active}
            className="t-menu-row"
            onPointerMove={() => {
              if (item.id !== active) onActive(item.id);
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
