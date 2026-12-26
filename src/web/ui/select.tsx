import * as SelectPrimitive from "@radix-ui/react-select";
import * as React from "react";
import { cn } from "../lib/utils.ts";
import { useMobileShell } from "../shell-layout.ts";
import { usePopupNavigation } from "../use-popup-navigation.ts";
import { useAreaMark } from "./area.tsx";
import { Check, ChevronDown, ChevronUp } from "./icons.ts";
import { Check as TargetCheck, ChevronDown as TargetChevronDown } from "./target-icons.ts";
import { useScrollArea } from "./scroll-area.ts";
import { TruncatedText } from "./truncated-text.tsx";

// Radix Select treats value="" as cleared/placeholder, so map empty option values transparently.
const EMPTY_VALUE = "__bellwood_empty_select__";
const encodeValue = (v: string | undefined) => (v === "" ? EMPTY_VALUE : v);
const decodeValue = (v: string) => (v === EMPTY_VALUE ? "" : v);

export function Select({
  value,
  defaultValue,
  onValueChange,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Root>) {
  return (
    <SelectPrimitive.Root
      data-slot="select"
      {...(value !== undefined ? { value: encodeValue(value) } : {})}
      {...(defaultValue !== undefined ? { defaultValue: encodeValue(defaultValue) } : {})}
      {...(onValueChange !== undefined ? { onValueChange: (next) => onValueChange(decodeValue(next)) } : {})}
      {...props}
    />
  );
}

export function SelectValue(props: React.ComponentProps<typeof SelectPrimitive.Value>) {
  return <SelectPrimitive.Value data-slot="select-value" {...props} />;
}

export function SelectTrigger({
  className,
  variant = "field",
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Trigger> & { variant?: "field" | "plain" }) {
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      data-variant={variant}
      className={cn(
        "group touch-target inline-flex h-8 min-w-0 cursor-pointer items-center justify-between gap-2 type-row text-foreground transition-colors disabled:cursor-default pointer-coarse:h-11 *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:truncate [&_svg]:pointer-events-none [&_svg]:shrink-0",
        variant === "plain"
          ? "info-select rounded-pill h-8 w-auto max-w-56 gap-1 border-0 bg-transparent px-2 type-row tabular-nums disabled:text-disabled-foreground"
          : "w-full rounded-pill border-0 bg-panel px-3 hover:bg-hover-strong focus-visible:field-focus data-[state=open]:bg-hover-strong aria-invalid:ring-1 aria-invalid:ring-danger disabled:bg-disabled disabled:text-disabled-foreground",
        className,
      )}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon asChild>
        <ChevronDown
          className={variant === "plain" ? "info-chevron size-3 group-disabled:text-disabled-foreground" : "size-3 text-muted-foreground group-disabled:text-disabled-foreground"}
          aria-hidden="true"
        />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

export function SelectScrollUpButton({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.ScrollUpButton>) {
  return (
    <SelectPrimitive.ScrollUpButton
      data-slot="select-scroll-up-button"
      className={cn("flex cursor-default items-center justify-center py-1 text-muted-foreground", className)}
      {...props}
    >
      <ChevronUp className="size-3" aria-hidden="true" />
    </SelectPrimitive.ScrollUpButton>
  );
}

export function SelectScrollDownButton({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.ScrollDownButton>) {
  return (
    <SelectPrimitive.ScrollDownButton
      data-slot="select-scroll-down-button"
      className={cn("flex cursor-default items-center justify-center py-1 text-muted-foreground", className)}
      {...props}
    >
      <ChevronDown className="size-3" aria-hidden="true" />
    </SelectPrimitive.ScrollDownButton>
  );
}

const DesktopMenu = React.createContext(false);

export function SelectContent({
  className,
  children,
  position = "popper",
  sideOffset = 4,
  collisionPadding = 12,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Content>) {
  const desktop = !useMobileShell();
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        data-slot="select-content"
        position={position}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          desktop && "desktop-menu",
          "pointer-events-auto relative z-50 max-h-(--radix-select-content-available-height) min-w-[var(--radix-select-trigger-width)] max-w-[min(22.5rem,var(--radix-select-content-available-width))] wrap-anywhere overflow-x-hidden overflow-y-auto rounded-menu bg-[var(--menu)] text-foreground shadow-[var(--shadow-overlay)] outline-none",
          className,
        )}
        {...props}
      >
        <SelectScrollUpButton />
        <SelectPrimitive.Viewport className={desktop ? undefined : "p-1"}>
          <DesktopMenu value={desktop}>{children}</DesktopMenu>
        </SelectPrimitive.Viewport>
        <SelectScrollDownButton />
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

export function SelectSeparator({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.Separator>) {
  const desktop = React.useContext(DesktopMenu);
  return (
    <SelectPrimitive.Separator
      data-slot="select-separator"
      className={cn("my-1 h-px bg-border", !desktop && "-mx-1", className)}
      {...props}
    />
  );
}

export function SelectItem({ className, children, value, detail, title, ...props }: React.ComponentProps<typeof SelectPrimitive.Item> & { detail?: React.ReactNode }) {
  const desktop = React.useContext(DesktopMenu);
  let itemTitle = title;
  if (desktop && typeof children === "string" && !title?.includes(children)) {
    itemTitle = title ? `${children}\n${title}` : children;
  }
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      value={encodeValue(value) ?? ""}
      title={itemTitle}
      className={cn(
        "relative flex min-h-8 w-full cursor-pointer items-center gap-2 py-1 type-row select-none data-[disabled]:pointer-events-none data-[disabled]:text-disabled-foreground focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-[-2px] pointer-coarse:min-h-11",
        desktop ? "pr-9 pl-4 data-[highlighted]:bg-hover-strong" : "rounded-pill pr-8 pl-3 hover:bg-hover-strong",
        className,
      )}
      {...props}
    >
      <span data-slot="select-item-indicator" className={cn("absolute flex size-4 items-center justify-center", desktop ? "right-3" : "right-2")}>
        <SelectPrimitive.ItemIndicator>
          <Check className="size-4 text-brand-ink" aria-hidden="true" />
        </SelectPrimitive.ItemIndicator>
      </span>
      {detail === undefined ? (
        <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      ) : (
        <span className="flex min-w-0 flex-col">
          <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
          <span className="type-meta text-muted-foreground">{detail}</span>
        </span>
      )}
    </SelectPrimitive.Item>
  );
}

export interface TargetSelectOption {
  value: string;
  label: string;
  /** Why it cannot be picked now, such as Offline. */
  end?: string;
  disabled?: boolean;
}

/** Target look: the value in gray with a chevron, which opens a list with the current one checked. */
export function TargetSelect({ onOpenChange, label, value, options, onValueChange, disabled = false }: {
  onOpenChange?: (open: boolean) => void;
  /** What is being chosen, for a screen reader. In a table it names the row and the column. */
  label: string;
  value: string;
  options: readonly TargetSelectOption[];
  onValueChange: (value: string) => void;
  disabled?: boolean;
}) {
  const mark = useAreaMark();
  const navigation = usePopupNavigation("listbox");
  const scroll = useScrollArea<HTMLDivElement>();
  const shown = options.find((option) => option.value === value)?.label ?? value;
  return (
    <SelectPrimitive.Root {...(onOpenChange ? { onOpenChange } : {})} value={encodeValue(value) ?? ""} onValueChange={(next) => onValueChange(decodeValue(next))} disabled={disabled}>
      <SelectPrimitive.Trigger aria-label={label} className="t-select">
        <TruncatedText><SelectPrimitive.Value>{shown}</SelectPrimitive.Value></TruncatedText>
        <TargetChevronDown />
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content {...mark} {...navigation} position="popper" align="end" alignOffset={-4} sideOffset={8} collisionPadding={12} className="t-float t-menu">
          <SelectPrimitive.Viewport ref={scroll}>
            {options.map((option) => (
              <SelectPrimitive.Item key={option.value} value={encodeValue(option.value) ?? ""} disabled={option.disabled ?? false} className="t-menu-row">
                <TruncatedText className="t-menu-name"><SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText></TruncatedText>
                {option.end && <span className="t-menu-end">{option.end}</span>}
                <SelectPrimitive.ItemIndicator><TargetCheck /></SelectPrimitive.ItemIndicator>
              </SelectPrimitive.Item>
            ))}
          </SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}
