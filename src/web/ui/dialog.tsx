import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "./icons.ts";
import type * as React from "react";
import { useCallback, useRef } from "react";
import { useMobileShell } from "../shell-layout.ts";
import { cn } from "../lib/utils.ts";
import { useAreaMark } from "./area.tsx";
import { Button } from "./button.tsx";
import { useScrollArea } from "./scroll-area.ts";

export const Dialog = DialogPrimitive.Root;

export const ZOOM_DIALOG = "h-auto max-h-[90dvh] w-fit max-w-[min(96vw,1400px)] min-w-[min(96vw,26rem)]";
export const DialogClose = DialogPrimitive.Close;

export function DialogContent({
  className,
  children,
  title,
  titleClassName,
  fullScreen = false,
  lightbox = false,
  header,
  headerActions,
  workspace,
  returnFocusRef,
  ...props
}: Omit<React.ComponentProps<typeof DialogPrimitive.Content>, "title"> & {
  title: string;
  titleClassName?: string;
  fullScreen?: boolean;
  /** A frameless layer over the whole window on a deep scrim; the caller draws everything, including the close control. */
  lightbox?: boolean;
  header?: React.ReactNode;
  /** Centered dialogs only: a compact one-row header with a truncating title, these controls, then Close. */
  headerActions?: React.ReactNode;
  workspace?: "settings" | "drawer";
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}) {
  const desktop = !useMobileShell();
  const opener = useRef<HTMLElement | null>(null);
  // The overlay mounts before a child's autoFocus can move focus ahead of Radix's open event.
  const rememberOpener = useCallback((overlay: HTMLDivElement | null) => {
    if (overlay && desktop && !props.onCloseAutoFocus) {
      const active = returnFocusRef?.current ?? document.activeElement;
      opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
    }
  }, [desktop, props.onCloseAutoFocus, returnFocusRef]);
  const content = (
    <>
      <DialogPrimitive.Overlay
        ref={rememberOpener}
        data-slot="dialog-overlay"
        className={cn(
          "fixed inset-x-0 bottom-0 z-50",
          workspace === "drawer" && "top-0 bg-transparent drawer-scrim",
          workspace === "settings" && "top-0 bg-[rgb(28_25_23_/_0.46)] dark:bg-[rgb(0_0_0_/_0.58)] settings-scrim",
          lightbox && "top-0 bg-[rgb(20_17_15_/_0.82)]",
          workspace !== "drawer" && workspace !== "settings" && !lightbox && "top-0 bg-[rgb(28_25_23_/_0.3)]",
        )}
      >
        {workspace === "settings" && (
          <div aria-hidden="true" data-window-drag className="settings-window-strip window-controls-space" />
        )}
      </DialogPrimitive.Overlay>
      <DialogPrimitive.Content
        data-slot="dialog-content"
        data-desktop={desktop || undefined}
        data-fullscreen={fullScreen || undefined}
        data-lightbox={lightbox || undefined}
        data-page={workspace}
        aria-describedby={undefined}
        className={cn(
          fullScreen
            ? "fixed inset-0 z-50 flex flex-col overflow-hidden bg-panel pt-[var(--safe-top)] pb-[max(var(--safe-bottom),var(--kb-inset))] outline-none"
            : lightbox
              ? "fixed inset-0 z-50 overflow-hidden outline-none"
              : workspace === "drawer"
                ? "shell-group fixed inset-y-0 left-0 z-50 flex w-[min(16.25rem,100%)] flex-col bg-list shadow-[var(--shadow-dialog)] outline-none"
                : workspace === "settings"
                  ? "settings-workspace fixed z-50 flex flex-col overflow-hidden outline-none"
                  : "fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100%-3rem)] w-[calc(100%-3rem)] max-w-120 -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-hidden rounded-panel border border-border bg-background p-5 shadow-[var(--shadow-dialog)] outline-none",
          className,
        )}
        {...props}
        onCloseAutoFocus={props.onCloseAutoFocus ?? (() => {
          const target = opener.current;
          opener.current = null;
          if (desktop && document.activeElement === document.body && target?.isConnected) target.focus({ preventScroll: true });
        })}
      >
        {workspace || lightbox ? (
          <>
            <DialogPrimitive.Title className={cn("sr-only", titleClassName)}>{title}</DialogPrimitive.Title>
            {children}
          </>
        ) : fullScreen ? (
          <>
            {header ? <><DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>{header}</> : <header className="flex h-16 shrink-0 items-center justify-between gap-3 border-b border-border bg-background px-4">
              <DialogPrimitive.Title title={title} className={cn("min-w-0 truncate type-page-title", titleClassName)}>{title}</DialogPrimitive.Title>
              <DialogPrimitive.Close asChild>
                <Button type="button" variant="ghost" size="icon" className="shrink-0" aria-label="Close">
                  <X aria-hidden="true" />
                </Button>
              </DialogPrimitive.Close>
            </header>}
            {children}
          </>
        ) : headerActions !== undefined ? (
          <>
            <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border pr-[var(--header-pad-icon-edge)] pl-[var(--header-pad-start)]">
              <DialogPrimitive.Title title={title} className={cn("min-w-0 flex-1 truncate type-panel-title text-foreground", titleClassName)}>{title}</DialogPrimitive.Title>
              <div className="flex shrink-0 items-center gap-1">
                {headerActions}
                <DialogPrimitive.Close asChild>
                  <Button type="button" variant="ghost" size="icon" aria-label="Close" title="Close" className="shrink-0">
                    <X className="size-4" strokeWidth={1.75} aria-hidden="true" />
                  </Button>
                </DialogPrimitive.Close>
              </div>
            </header>
            {children}
          </>
        ) : (
          <>
            <DialogPrimitive.Title className={cn("shrink-0 pr-8 type-page-title", titleClassName)}>{title}</DialogPrimitive.Title>
            {children}
            <DialogPrimitive.Close asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Close"
                className="absolute top-4 right-3 text-muted-foreground focus-visible:outline-offset-[-2px]"
              >
                <X aria-hidden="true" />
              </Button>
            </DialogPrimitive.Close>
          </>
        )}
      </DialogPrimitive.Content>
    </>
  );
  return <DialogPrimitive.Portal>{content}</DialogPrimitive.Portal>;
}

export function DialogBody({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-body"
      // Extend 16px into the footer gap so scrolled content fades out instead of being cut off.
      className={cn("dialog-body-fade -mx-5 -mt-1 -mb-4 grid min-h-0 flex-1 content-start gap-4 overflow-x-hidden overflow-y-auto overscroll-y-contain px-5 pt-1 pb-4", className)}
      {...props}
    />
  );
}

export function DialogForm({ className, ...props }: React.ComponentProps<"form">) {
  return <form className={cn("flex min-h-0 flex-1 flex-col gap-4", className)} {...props} />;
}

export function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="dialog-footer" className={cn("flex shrink-0 items-center justify-end gap-2", className)} {...props} />;
}

/** The control that opened a window. A menu is gone by the time the window closes, so its row stands for the button of the menu. */
function openerOf(active: Element | null): HTMLElement | null {
  const trigger = active?.closest("[role='menu']")?.getAttribute("aria-labelledby");
  const target = trigger ? document.getElementById(trigger) : active;
  return target instanceof HTMLElement && target !== document.body ? target : null;
}

/** Going back from the window itself would leave it, and the focus trap would return there. Goes to its last control instead. */
function goToLastControl(event: React.KeyboardEvent<HTMLElement>) {
  if (event.key !== "Tab" || !event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.target !== event.currentTarget) return;
  const last = [...event.currentTarget.querySelectorAll<HTMLElement>("*")].findLast((element) => {
    if (element.tabIndex < 0) return false;
    element.focus();
    return document.activeElement === element;
  });
  if (last) event.preventDefault();
}

/** Target look: a window over a scrim, or a sheet from the bottom on the phone. While locked, nothing closes it. */
export function TargetWindow({ open, onClose, label, alert = false, width = "confirm", side, locked = false, firstFocus, onEscape, onOutside, onKeyDown, children }: {
  open: boolean;
  onClose: () => void;
  /** Its name for a screen reader. A window with a visible name renders it as well. */
  label: string;
  alert?: boolean;
  /** settings has a fixed height as well, and its content scrolls inside. */
  width?: "confirm" | "form" | "settings" | "image";
  /** The column of categories at the start of the Settings window. */
  side?: React.ReactNode;
  locked?: boolean;
  /** What takes the focus first. Without it the first control does. */
  firstFocus?: () => HTMLElement | null | undefined;
  /** Runs before Escape closes the window. Prevent the event to keep it open. */
  onEscape?: (event: KeyboardEvent) => void;
  /** Runs before a press outside closes the window. Prevent the event to keep it open. */
  onOutside?: (event: Event) => void;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  children: React.ReactNode;
}) {
  const phone = useMobileShell();
  const mark = useAreaMark();
  const opener = useRef<HTMLElement | null>(null);
  const log = useRef<HTMLElement | null>(null);
  const scroll = useScrollArea<HTMLDivElement>();
  const rememberOpener = useCallback((overlay: HTMLDivElement | null) => {
    if (!overlay) return;
    opener.current = openerOf(document.activeElement);
    // The virtual list can unmount the picture while its window is open.
    log.current = width === "image" ? opener.current?.closest<HTMLElement>('[role="log"]') ?? null : null;
  }, [width]);
  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => {
      if (!next && !locked) onClose();
    }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay {...mark} ref={rememberOpener} className="t-scrim" />
        <DialogPrimitive.Content
          {...mark}
          role={alert ? "alertdialog" : "dialog"}
          aria-describedby={undefined}
          className="t-window"
          data-width={width}
          data-phone={phone || undefined}
          onKeyDown={(event) => {
            goToLastControl(event);
            if (!event.defaultPrevented) onKeyDown?.(event);
          }}
          onEscapeKeyDown={(event) => {
            // A row that asks something takes Escape for its own way out.
            if (event.target instanceof Element && event.target.closest("[data-asks]")) event.preventDefault();
            else onEscape?.(event);
          }}
          onPointerDownOutside={onOutside}
          onOpenAutoFocus={(event) => {
            const first = firstFocus?.();
            if (!first) return;
            event.preventDefault();
            first.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
            else if (log.current?.isConnected) log.current.focus({ preventScroll: true });
          }}
        >
          <DialogPrimitive.Title className="sr-only">{label}</DialogPrimitive.Title>
          {side !== undefined ? <><div className="t-window-side"><div ref={scroll}>{side}</div></div><div className="t-window-main">{children}</div></>
            : width === "confirm" ? <div ref={scroll}>{children}</div> : children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
