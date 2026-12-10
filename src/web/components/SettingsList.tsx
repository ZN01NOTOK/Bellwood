import { ChevronDown } from "../ui/icons.ts";
import { useId, useState, type ComponentProps, type ReactNode } from "react";
import { errorLine, errorTitle, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.tsx";

export const INFO_ROW = "info-row min-h-8 pointer-coarse:min-h-11";

export const SETTINGS_CLOSE = "settings-close";

/** The fixed bar over a Settings page: its lead lines up with the page column, Close sits at the sheet's right edge. */
export function SettingsTopBar({ close, children }: { close: ReactNode; children: ReactNode }) {
  return (
    <header data-window-drag className="settings-topbar">
      <div className="settings-topbar-lead">{children}</div>
      {close}
    </header>
  );
}

/** `meta` is smaller text that shares the title's baseline; `children` are controls centered in the bar. */
export function SettingsPageHeader({ title, meta, close, children }: { title: string; meta?: ReactNode; close: ReactNode; children?: ReactNode }) {
  return (
    <SettingsTopBar close={close}>
      <div className="flex min-w-0 flex-1 items-baseline gap-3">
        <h2 className="type-page-title min-w-0 flex-1 truncate text-foreground">{title}</h2>
        {meta}
      </div>
      {children}
    </SettingsTopBar>
  );
}

export function SettingsGroup({
  title,
  titleIcon,
  badge,
  label,
  action,
  bare = false,
  className,
  children,
}: {
  title?: string;
  titleIcon?: ReactNode;
  /** Sits right after the title, such as a count of items that wait on the user. */
  badge?: ReactNode;
  label?: string;
  action?: ReactNode;
  /** Skips the list card so the group can lay out tiles of its own. */
  bare?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const name = label ?? title;
  const body = (
    <>
      {(title || action) && (
        <div className={cn("info-heading", titleIcon && "min-h-8 pointer-coarse:min-h-11", title ? "justify-between" : "justify-end")}>
          {title && (
            <h2 className={cn("min-w-0", titleIcon || badge ? "flex items-center gap-2 [overflow-wrap:anywhere]" : "truncate")}>
              {titleIcon}
              {title}
              {badge}
            </h2>
          )}
          {action}
        </div>
      )}
      {bare ? children : <div className="info-card">{children}</div>}
    </>
  );
  return name === undefined ? (
    <div className={cn("info-sec", className)}>{body}</div>
  ) : (
    <section aria-label={name} className={cn("info-sec", className)}>
      {body}
    </section>
  );
}

export function CollapsibleGroup({
  title,
  summary,
  defaultOpen = false,
  children,
}: {
  title: string;
  summary?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [prevDefaultOpen, setPrevDefaultOpen] = useState(defaultOpen);
  if (defaultOpen !== prevDefaultOpen) {
    setPrevDefaultOpen(defaultOpen);
    if (defaultOpen) setOpen(true);
  }
  return (
    <section aria-label={title}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <h2>
          <CollapsibleTrigger className={cn("group", INFO_ROW, "h-8")}>
            <span className="info-label type-row min-w-0 flex-1 truncate text-foreground">{title}</span>
            {summary !== undefined && <span className="info-val type-row shrink-0 tabular-nums">{summary}</span>}
            <ChevronDown
              className="info-chevron size-4 shrink-0 transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none"
              aria-hidden="true"
            />
          </CollapsibleTrigger>
        </h2>
        <CollapsibleContent className="collapsible-content pl-4">{children}</CollapsibleContent>
      </Collapsible>
    </section>
  );
}

export function SettingsRow({
  label,
  badge,
  detail,
  icon,
  error,
  selected,
  wide,
  stacked,
  children,
}: {
  label: string;
  badge?: ReactNode;
  detail?: ReactNode;
  icon?: ReactNode;
  error?: ErrorLike | null;
  selected?: boolean;
  wide?: boolean;
  stacked?: boolean;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  const labelText = (
    <label htmlFor={id} title={label} className="info-label type-row truncate text-foreground">
      {label}
    </label>
  );
  return (
    <div
      data-slot="settings-row"
      data-selected={selected || undefined}
      className={cn(
        INFO_ROW,
        "flex-wrap justify-between gap-x-4",
        stacked ? "flex-col items-stretch gap-y-2 py-2" : detail ? "min-h-10 py-2" : undefined,
      )}
    >
      <div className={cn("info-lead flex items-center gap-2", wide ? "min-w-0 shrink-0" : "min-w-28 flex-1")}>
        {icon && <span className="info-icon flex shrink-0 text-muted-foreground [&_svg]:size-4">{icon}</span>}
        <div className="flex min-w-0 flex-1 flex-col">
          {badge === undefined ? labelText : <div className="flex min-w-0 items-center gap-2">{labelText}{badge}</div>}
          {detail && <div className="info-detail type-meta mt-0.5 text-muted-foreground">{detail}</div>}
        </div>
      </div>
      <div className={cn("flex max-w-full items-center gap-2", stacked ? "w-full" : cn("justify-end", wide ? "min-w-0 flex-1" : "ml-auto shrink-0"))}>{children(id)}</div>
      {error && (
        <div className="min-w-0 basis-full">
          <RowError error={error} />
        </div>
      )}
    </div>
  );
}

export function InfoAction({ danger = false, className, ...props }: ComponentProps<"button"> & { danger?: boolean }) {
  return <button type="button" className={cn("info-action touch-target", danger && "info-action-danger", className)} {...props} />;
}

export function ReadonlyValue({ id, title, children }: { id?: string; title?: string; children: ReactNode }) {
  return (
    <span id={id} title={title} className="info-val type-row truncate tabular-nums">
      {children}
    </span>
  );
}

export function RowError({ error, children }: { error?: ErrorLike; children?: ReactNode }) {
  return (
    <p role="alert" title={error === undefined ? undefined : errorTitle(error)} className="type-meta-wrap mt-1 mb-1 text-danger [overflow-wrap:anywhere]">
      {error === undefined ? children : errorLine(error)}
    </p>
  );
}
