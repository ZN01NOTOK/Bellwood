import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "./icons.ts";
import { useRef } from "react";
import type * as React from "react";
import { AccentScope, useAccentColor } from "../lib/accent-scope.tsx";
import { cn } from "../lib/utils.ts";
import { Button } from "./button.tsx";

export const Dialog = DialogPrimitive.Root;

export const ZOOM_DIALOG = "h-auto max-h-[90dvh] w-fit max-w-[min(96vw,1400px)] min-w-[min(96vw,26rem)]";
export const DialogClose = DialogPrimitive.Close;

type PointerDownOutside = NonNullable<React.ComponentProps<typeof DialogPrimitive.Content>["onPointerDownOutside"]>;

// A press on blank window chrome drags or zooms the native window, so it never dismisses a page; a control in the chrome
// (such as the top-bar Router input) still does, and keeps the focus the press gave it.
const keepWindowChrome: PointerDownOutside = (event) => {
  const target = event.detail.originalEvent.target;
  if (target instanceof Element && target.closest("[data-window-drag]") && !target.closest("[data-no-drag]")) event.preventDefault();
};

function chromeControlOf(target: EventTarget | null): HTMLElement | null {
  const control = target instanceof Element ? target.closest<HTMLElement>("[data-window-drag] [data-no-drag]") : null;
  if (control === null || control.matches("input, textarea, button")) return control;
  return control.querySelector<HTMLElement>("input, textarea, button");
}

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
  onPointerDownOutside,
  onCloseAutoFocus,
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
  workspace?: "page" | "drawer";
}) {
  const accent = useAccentColor();
  const pressedChrome = useRef<HTMLElement | null>(null);
  const content = (
    <>
      <DialogPrimitive.Overlay
        data-slot="dialog-overlay"
        className={cn(
          "fixed inset-x-0 bottom-0 z-50",
          workspace ? "top-[var(--topbar-height)] bg-transparent" : lightbox ? "top-0 bg-[rgb(20_17_15_/_0.82)]" : "top-0 bg-[rgb(28_25_23_/_0.3)]",
          workspace === "drawer" && "drawer-scrim",
        )}
      />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        data-fullscreen={fullScreen || undefined}
        data-lightbox={lightbox || undefined}
        data-page={workspace}
        aria-describedby={undefined}
        onPointerDownOutside={
          workspace
            ? (event) => {
                onPointerDownOutside?.(event);
                keepWindowChrome(event);
                pressedChrome.current = event.defaultPrevented ? null : chromeControlOf(event.detail.originalEvent.target);
              }
            : onPointerDownOutside
        }
        onCloseAutoFocus={
          workspace
            ? (event) => {
                const control = pressedChrome.current;
                pressedChrome.current = null;
                if (control) {
                  event.preventDefault();
                  control.focus();
                } else onCloseAutoFocus?.(event);
              }
            : onCloseAutoFocus
        }
        className={cn(
          fullScreen
            ? "fixed inset-0 z-50 flex flex-col overflow-hidden bg-panel pt-[var(--safe-top)] pb-[max(var(--safe-bottom),var(--kb-inset))] outline-none"
            : lightbox
              ? "fixed inset-0 z-50 overflow-hidden outline-none"
              : workspace === "drawer"
                ? "shell-group fixed top-[var(--topbar-height)] bottom-[var(--frame-inset)] left-18 z-50 flex w-[min(20rem,calc(100%-4.5rem-var(--frame-inset)))] flex-col bg-list shadow-[var(--shadow-dialog)] outline-none"
                : workspace === "page"
                  ? "wood shell-frame fixed top-[var(--topbar-height)] right-0 bottom-0 left-18 z-50 flex flex-col overflow-hidden outline-none"
                  : "fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100%-3rem)] w-[calc(100%-3rem)] max-w-120 -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-hidden rounded-panel border border-border bg-background p-5 shadow-[var(--shadow-dialog)] outline-none",
          className,
        )}
        {...props}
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
                  <Button type="button" variant="ghost" size="icon" embedded aria-label="Close" title="Close" className="shrink-0">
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
  return <DialogPrimitive.Portal>{accent === null ? content : <AccentScope color={accent}>{content}</AccentScope>}</DialogPrimitive.Portal>;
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
