import * as RadioGroup from "@radix-ui/react-radio-group";
import type { ComponentProps, ReactNode } from "react";
import type { AgentVendor } from "../../shared/index.ts";
import { cn } from "../lib/utils.ts";
import { Bot, Check } from "../ui/icons.ts";
import { PopoverContent } from "../ui/popover.tsx";
import { VendorMark } from "../ui/vendor-marks.tsx";
import "./composer-popovers.css";

export function ComposerPopoverContent({ className, ...props }: ComponentProps<typeof PopoverContent>) {
  return (
    <PopoverContent
      className={cn("composer-popover w-88 min-w-0 max-w-(--radix-popover-content-available-width) p-0", className)}
      {...props}
    />
  );
}

export function ComposerPopoverHeading({ title, action, className }: { title: string; action?: ReactNode; className?: string }) {
  return (
    <header className={cn("flex min-h-10 shrink-0 items-center justify-between gap-3 px-4", className)}>
      <h2 className="type-panel-title min-w-0 truncate text-foreground">{title}</h2>
      {action}
    </header>
  );
}

export const COMPOSER_MENU_ACTION = "touch-slot flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-panel px-4 text-left type-control text-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus";

export function composerFieldMenu(mobile: boolean): string {
  return cn("composer-field-menu min-w-0", !mobile && "desktop-model-choices");
}

export function ComposerProviderOption({
  value,
  vendor,
  label,
  detail,
  checked,
  disabled,
  onClick,
}: {
  value: string;
  vendor?: AgentVendor;
  label: string;
  detail: string | null;
  checked: boolean;
  disabled?: boolean;
  onClick?: () => void;
}) {
  return (
    <RadioGroup.Item
      value={value}
      disabled={disabled}
      onClick={onClick}
      className="composer-provider-option grid min-h-8 w-full cursor-pointer items-center rounded-panel px-3 text-left type-row text-foreground hover:enabled:bg-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus data-[state=checked]:bg-hover-strong disabled:cursor-default disabled:text-disabled-foreground pointer-coarse:min-h-11"
    >
      <span className="composer-provider-name flex min-w-0 items-center gap-2">
        {vendor === undefined ? <Bot className="size-4 shrink-0 text-muted-foreground" /> : <VendorMark vendor={vendor} />}
        <span className={cn("min-w-0 truncate", checked && "font-medium")} title={label}>{label}</span>
      </span>
      {detail !== null && <span className="composer-provider-detail type-meta min-w-0 truncate text-muted-foreground" title={detail}>{detail}</span>}
      <span className="composer-provider-check flex size-4 items-center justify-center" aria-hidden="true">
        {checked && <Check className="size-4" />}
      </span>
    </RadioGroup.Item>
  );
}
