import { ChevronRight, FileText } from "../ui/icons.ts";
import { useLayoutEffect, useRef } from "react";
import type { MenuItem, MenuKind, MenuState } from "../composer-suggest.ts";
import { cn } from "../lib/utils.ts";
import { VendorMark } from "../ui/vendor-marks.tsx";
import { Avatar } from "./Avatar.tsx";

const KIND_TEXT: Readonly<Record<MenuKind, { label: string; empty: string }>> = {
  command: { label: "Commands", empty: "No matching commands" },
  file: { label: "Files", empty: "No matching files" },
  target: { label: "Projects", empty: "No matching projects" },
  vendor: { label: "Providers", empty: "No matching providers" },
  model: { label: "Models", empty: "No matching models" },
  effort: { label: "Effort", empty: "No matching effort" },
};

const keepFocus = (e: { preventDefault: () => void }) => e.preventDefault();

export function ComposerMenu({
  id,
  menu,
  onSelect,
  onHighlight,
}: {
  id: string;
  menu: MenuState;
  onSelect: (item: MenuItem) => void;
  onHighlight: (index: number) => void;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const text = KIND_TEXT[menu.kind];

  useLayoutEffect(() => {
    listRef.current?.children[menu.activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [menu.activeIndex, menu.items]);

  return (
    <div className="mb-2 rounded-sm border border-border bg-background p-1.5 shadow-[var(--shadow-overlay)]">
      {menu.items.length === 0 ? (
        <p className="flex h-9 items-center px-3 text-minor text-muted-foreground">{text.empty}</p>
      ) : (
        <ul ref={listRef} id={id} role="listbox" aria-label={text.label} className="max-h-[calc(8*2.25rem)] overflow-y-auto pointer-coarse:max-h-[calc(8*2.75rem)]">
          {menu.items.map((item, index) => {
            const isAction = item.action === "add_provider";
            return (
              <li
                key={item.id}
                id={optionId(id, index)}
                role="option"
                aria-selected={index === menu.activeIndex}
                aria-disabled={item.disabled || undefined}
                className={cn(
                  "flex h-9 cursor-pointer items-center gap-3 px-3 pointer-coarse:min-h-11",
                  isAction && index > 0 && "mt-1 border-t border-border",
                  index === menu.activeIndex && "bg-hover",
                  item.disabled && "cursor-default",
                )}
                onPointerDown={keepFocus}
                onMouseDown={keepFocus}
                onMouseMove={() => index !== menu.activeIndex && onHighlight(index)}
                onClick={() => onSelect(item)}
              >
                {menu.kind === "file" && <FileText className="size-pixel shrink-0 text-muted-foreground" aria-hidden="true" />}
                {menu.kind === "target" && item.look !== undefined && <Avatar look={item.look} size={20} />}
                <span
                  title={item.label}
                  className={cn(
                    "min-w-0 truncate font-medium",
                    isAction
                      ? "flex-1 text-minor text-brand-ink"
                      : menu.kind === "file"
                        ? "max-w-[60%] shrink-0"
                        : "max-w-[45%] shrink-0",
                    item.disabled && "text-muted-foreground",
                  )}
                >
                  {item.label}
                </span>
                {menu.kind === "vendor" && !isAction && <VendorMark vendor={item.id.slice("worker:vendor:".length)} className="order-first" />}
                {item.detail !== "" && <span title={item.detail} className="min-w-0 flex-1 truncate text-minor text-muted-foreground">{item.detail}</span>}
                {isAction && <ChevronRight className="size-pixel-sm shrink-0 text-brand-ink" aria-hidden="true" />}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function optionId(listId: string, index: number): string {
  return `${listId}-${index}`;
}
