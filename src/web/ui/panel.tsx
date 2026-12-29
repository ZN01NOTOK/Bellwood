import { PopoverTrigger } from "./popover.tsx";
import { StatusShimmer } from "../components/StatusShimmer.tsx";
import { createContext, forwardRef, use, type ReactNode, type Ref } from "react";
import type * as React from "react";
import { cn } from "../lib/utils.ts";
import { Button, TargetIconButton } from "./button.tsx";
import { ArrowLeft, X } from "./icons.ts";
import { Menu } from "./menu.tsx";
import { StateMark, type TargetState } from "./status-glyphs.tsx";
import { ArrowLeft as TargetArrowLeft, ChevronDown as TargetChevronDown, X as TargetX } from "./target-icons.ts";
import { useScrollArea } from "./scroll-area.ts";
import { TruncatedText } from "./truncated-text.tsx";

export interface PanelHeaderProps {
  variant?: "tabs" | "detail";
  leading?: React.ReactNode;
  title?: React.ReactNode;
  actions?: React.ReactNode;
  onBack?: (() => void) | undefined;
  backLabel?: string | undefined;
  onClose?: (() => void) | undefined;
  closeLabel?: string | undefined;
  className?: string | undefined;
}

export function PanelHeader({
  variant = "detail",
  leading,
  title,
  actions,
  onBack,
  backLabel = "Back",
  onClose,
  closeLabel = "Close work panel",
  className,
}: PanelHeaderProps): React.ReactElement {
  const hasBack = onBack !== undefined;
  const startPad = hasBack ? "pl-[var(--header-pad-icon-edge)]" : "pl-[var(--header-pad-start)]";
  const endPad = "pr-[var(--header-pad-icon-edge)]";

  if (variant === "tabs") {
    return (
      <header
        data-window-drag
        data-panel-header="tabs"
        className={cn("work-panel-header flex h-11 shrink-0 items-center justify-between gap-2", startPad, endPad, className)}
      >
        <div className="flex h-full min-w-0 items-center gap-2">
          {hasBack && (
            <Button variant="ghost" size="icon" className="shrink-0" aria-label={backLabel} title={backLabel} onClick={onBack}>
              <ArrowLeft className="size-4" strokeWidth={1.75} aria-hidden="true" />
            </Button>
          )}
          {leading}
        </div>
        {actions}
        {onClose !== undefined && !hasBack && (
          <Button
            variant="ghost"
            size="icon"

            className="shrink-0"
            aria-label={closeLabel}
            title={closeLabel}
            onClick={onClose}
          >
            <X className="size-4" strokeWidth={1.75} aria-hidden="true" />
          </Button>
        )}
      </header>
    );
  }

  return (
    <header
      data-window-drag
      data-panel-header="detail"
      className={cn("work-panel-header flex h-11 shrink-0 items-center gap-2", startPad, endPad, className)}
    >
      {hasBack && (
        <Button data-panel-back variant="ghost" size="icon" className="shrink-0" aria-label={backLabel} title={backLabel} onClick={onBack}>
          <ArrowLeft className="size-4" strokeWidth={1.75} aria-hidden="true" />
        </Button>
      )}
      <div className="min-w-0 flex-1">{title}</div>
      {actions !== undefined && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
      {onClose !== undefined && (
        <Button
          variant="ghost"
          size="icon"

          className="shrink-0"
          aria-label={closeLabel}
          title={closeLabel}
          onClick={onClose}
        >
          <X className="size-4" strokeWidth={1.75} aria-hidden="true" />
        </Button>
      )}
    </header>
  );
}

export interface PanelBodyProps extends React.ComponentProps<"div"> {
  mode: "scroll" | "virtual" | "edge";
  paddedTop?: boolean | undefined;
}

export const PanelBody = forwardRef<HTMLDivElement, PanelBodyProps>(function PanelBody(
  { mode, paddedTop = false, className, ...props },
  ref,
) {
  if (mode === "edge") {
    return <div ref={ref} data-panel-body="edge" className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", className)} {...props} />;
  }
  if (mode === "virtual") {
    return (
      <div
        ref={ref}
        data-panel-body="virtual"
        className={cn(
          "right-rail-scroll work-panel-scroll-virtual min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain [contain:layout_style]",
          paddedTop && "pt-[var(--panel-pad-top)]",
          className,
        )}
        {...props}
      />
    );
  }
  return (
    <div
      ref={ref}
      data-panel-body="scroll"
      className={cn(
        "right-rail-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain [contain:layout_style]",
        paddedTop && "pt-[var(--panel-pad-top)]",
        className,
      )}
      {...props}
    />
  );
});

export interface PanelSectionProps extends React.ComponentProps<"section"> {
  density?: "default" | "lg" | undefined;
  borderless?: boolean | undefined;
}

export function PanelSection({
  density = "default",
  borderless = false,
  className,
  ...props
}: PanelSectionProps): React.ReactElement {
  return (
    <section
      data-panel-section={density}
      className={cn(borderless && "border-b-0", className)}
      {...props}
    />
  );
}

export function PanelSectionHeader({
  label,
  count,
  action,
  className,
}: {
  label: React.ReactNode;
  count?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <div
      data-panel-section-header
      className={cn("mb-2 flex items-center justify-between gap-2 text-muted-foreground", className)}
    >
      <span className="type-section-label min-w-0 truncate">{label}</span>
      {action !== undefined ? (
        <div className="flex shrink-0 items-center gap-2">{action}</div>
      ) : count !== undefined ? (
        <span className="type-row shrink-0 tabular-nums">{count}</span>
      ) : null}
    </div>
  );
}

export interface PanelRowProps extends React.ComponentProps<"button"> {
  density?: "standard" | "comfortable" | undefined;
  bleed?: "flow" | "virtual" | "none" | undefined;
  selected?: boolean | undefined;
}

export function PanelRow({
  density = "standard",
  bleed = "flow",
  selected = false,
  className,
  type = "button",
  ...props
}: PanelRowProps): React.ReactElement {
  return (
    <button
      type={type}
      data-panel-row={density}
      data-selected={selected || undefined}
      className={cn(
        "touch-target flex cursor-pointer items-center gap-2 rounded-sm text-left type-row text-foreground transition-colors hover:bg-hover active:bg-hover-strong focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-[-2px] disabled:cursor-not-allowed disabled:text-disabled-foreground pointer-coarse:min-h-11",
        density === "standard" ? "h-8" : "min-h-10 py-2",
        bleed === "flow" && "panel-row-bleed",
        bleed === "virtual" && "w-full px-[var(--row-bleed-x)]",
        bleed === "none" && "w-full px-2",
        selected && "bg-hover-strong",
        className,
      )}
      {...props}
    />
  );
}

export interface PanelStateProps {
  variant: "empty" | "loading" | "error";
  message?: string | undefined;
  title?: string | undefined;
  onRetry?: (() => void) | undefined;
  retryLabel?: string | undefined;
  className?: string | undefined;
}

export function PanelState({
  variant,
  message,
  title,
  onRetry,
  retryLabel = "Retry",
  className,
}: PanelStateProps): React.ReactElement {
  if (variant === "loading") {
    return (
      <div
        role="status"
        data-panel-state="loading"
        className={cn(
          "flex flex-1 items-center justify-center gap-2 px-[var(--panel-pad-x)] py-8 type-row text-muted-foreground",
          className,
        )}
      >
        <StatusShimmer text={message ?? "Loading…"} />
      </div>
    );
  }
  if (variant === "error") {
    return (
      <div
        data-panel-state="error"
        className={cn(
          "flex flex-1 flex-col items-center justify-center gap-3 px-[var(--panel-pad-x)] py-8 text-center",
          className,
        )}
      >
        <p role="alert" title={title} className="type-row text-danger">
          {message ?? "Something went wrong"}
        </p>
        {onRetry !== undefined && (
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {retryLabel}
          </Button>
        )}
      </div>
    );
  }
  return (
    <div
      role="status"
      data-panel-state="empty"
      className={cn(
        "flex flex-1 items-center justify-center px-[var(--panel-pad-x)] py-8 text-center type-row text-muted-foreground",
        className,
      )}
    >
      {message}
    </div>
  );
}

/** With neither one the title is plain text. */
type PanelTitlePress =
  | {
      /** Pressing the title opens another place. */
      onTitle?: (() => void) | undefined;
      titleMenu?: undefined;
    }
  | {
      onTitle?: undefined;
      /** The rows of the menu that the title opens, such as MenuChoice, MenuLine and MenuItem. */
      titleMenu?: ReactNode;
    };

export const PanelNotice = createContext<{ side: boolean; notice: ReactNode } | null>(null);

/** Target look: a column or a page with its name at the top. The body scrolls, unless the caller fills it. */
export function TargetPanel({ title, subtitle, hideHeading, titlePopup, onTitle, titleMenu, titleMenuRef, state, place = "side", mode = "scroll", terminal, onBack, backKey, backLabel = "Back", onClose, closeLabel = "Close", actions, strip, hasNotice = !!strip, foot, bodyRef, children }: {
  hideHeading?: boolean;
  title: string;
  subtitle?: { name: string; open: () => void } | undefined;
  titlePopup?: ((trigger: ReactNode) => ReactNode) | undefined;
  titleMenuRef?: Ref<HTMLButtonElement>;
  /** The state of the Worker that the panel is about. */
  state?: TargetState;
  /** side is a column beside the conversation, chat is the conversation, and settings is a page of the Settings window. */
  place?: "side" | "chat" | "settings";
  /** scroll has padding of its own, virtual scrolls a list that measures itself, and fill neither scrolls nor pads. */
  mode?: "scroll" | "virtual" | "fill";
  terminal?: boolean;
  onBack?: () => void;
  /** A dialog must not restore focus to a different page's Back button. */
  backKey?: string;
  backLabel?: string;
  onClose?: () => void;
  closeLabel?: string;
  /** Icon buttons before the cross. */
  actions?: ReactNode;
  /** The error or the news of this panel, right under its header. */
  strip?: ReactNode;
  hasNotice?: boolean;
  /** What stays at the bottom, such as a message box. */
  foot?: ReactNode;
  /** The element that scrolls. */
  bodyRef?: Ref<HTMLDivElement>;
  children: ReactNode;
} & PanelTitlePress) {
  const scroll = useScrollArea(bodyRef, "list");
  const fallback = use(PanelNotice);
  const name = <>{state && <StateMark state={state} />}{place === "side" ? title : <TruncatedText>{title}</TruncatedText>}</>;
  return (
    <section aria-label={title} className="t-panel" data-place={place}>
      {!hideHeading && <header data-window-drag data-shell-header={place === "side" ? undefined : ""} className="t-panel-head" data-back={onBack ? "" : undefined} data-terminal={terminal || undefined}>
        {onBack && <TargetIconButton key={backKey} aria-label={backLabel} onClick={onBack}><TargetArrowLeft /></TargetIconButton>}
        <h2 className="t-panel-title">
          {titlePopup ? titlePopup(<PopoverTrigger asChild><button type="button" className="t-panel-press">{name}<TargetChevronDown /></button></PopoverTrigger>) : titleMenu ? (
            <Menu align="end" trigger={<button ref={titleMenuRef} type="button" className="t-panel-press">{name}<TargetChevronDown /></button>}>{titleMenu}</Menu>
          ) : onTitle ? (
            <button type="button" className="t-panel-press" onClick={onTitle}>{name}</button>
          ) : name}
        </h2>
        {actions}
        {place !== "side" && onClose && <TargetIconButton quiet aria-label={closeLabel} onClick={onClose}><TargetX /></TargetIconButton>}
      </header>}
      {hideHeading && actions && <div className="t-panel-tools">{actions}</div>}
      {!hasNotice && fallback && place === (fallback.side ? "side" : "chat") && fallback.notice}
      {subtitle && <button type="button" className="t-panel-group" onClick={subtitle.open}>{subtitle.name}</button>}
      {strip}
      <div ref={mode === "fill" ? bodyRef : scroll} className="t-panel-body" data-mode={mode}>{children}</div>
      {foot && <div className="t-panel-foot">{foot}</div>}
    </section>
  );
}
