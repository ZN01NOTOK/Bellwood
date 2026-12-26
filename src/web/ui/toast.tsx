import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type * as React from "react";
import { TOAST_MS } from "../limits.ts";
import { usePressGuard } from "../use-press-guard.ts";
import { TargetButton, TargetIconButton } from "./button.tsx";
import { Loader } from "./loader.tsx";
import { PageTurner, Strip, type NoticeBody, type Pages } from "./strip.tsx";
import { X } from "./target-icons.ts";

/** Under the header, over the content, in the middle. The parent is positioned. */
export function ToastPlace({ children }: { children: React.ReactNode }) {
  return <div className="t-toast-place">{children}</div>;
}

interface ToastProps extends NoticeBody {
  /** Which notice this is: where it comes from and what happened. A new id is a new notice with its own time, and a press that began on the last one does nothing. */
  id: string;
  kind: "error" | "done" | "busy";
}

/** error stays until you close it, done leaves by itself, and busy leaves when its work is over. */
export function Toast(props: ToastProps) {
  return <Notice key={props.id} {...props} />;
}

function Notice({ id, kind, children, action, onDismiss, pages, bodies, dismissing }: ToastProps & Paging) {
  const guard = usePressGuard(JSON.stringify([id, action?.label]), 0);
  const root = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  const [focused, setFocused] = useState(false);
  const held = over || focused;
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  const acts = action !== undefined;
  const cross = kind === "error" && onDismiss !== undefined;
  // A button that goes away with the focus sends no blur.
  useEffect(() => {
    if (focused && !root.current?.contains(document.activeElement)) setFocused(false);
  }, [focused, acts, cross]);
  useEffect(() => {
    if (kind !== "done" || held) return;
    const timer = setTimeout(() => dismiss.current?.(), TOAST_MS);
    return () => clearTimeout(timer);
  }, [kind, held]);
  const body = ({ children: text, action: button }: NoticeBody, index: number) => {
    const hidden = index !== (pages?.at ?? 1) - 1;
    return (
      <div className="t-toast-body" key={index} inert={hidden} aria-hidden={hidden}>
        <span className="t-toast-text">
          {kind === "busy" ? <span className="t-toast-busy"><Loader label="Working" />{text}</span> : text}
        </span>
        {button && <TargetButton size="small" busy={button.busy ?? false} {...guard("action", button.onClick, !button.busy)}>{button.label}</TargetButton>}
      </div>
    );
  };
  return (
    <div
      ref={root}
      role={kind === "error" ? "alert" : "status"}
      className="t-toast"
      data-ends={action || cross || pages ? "" : undefined}
      data-reserve={!cross && bodies?.some(body => body.onDismiss) ? "" : undefined}
      // React sends no enter to a notice that replaces another one under a resting mouse.
      onPointerOver={() => setOver(true)}
      onPointerLeave={() => setOver(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      {bodies ? <div className="t-toast-bodies">{bodies.map(body)}</div> : body({ children, action }, 0)}
      <PageTurner subject={id} pages={pages} notice />
      {cross && <TargetIconButton quiet aria-label="Dismiss" disabled={!!dismissing} {...guard("dismiss", onDismiss, !dismissing)}><X /></TargetIconButton>}
    </div>
  );
}

interface Paging {
  pages?: Pages | undefined;
  bodies?: readonly ToastProps[] | undefined;
  dismissing?: boolean | undefined;
}

export interface NoticeItem extends ToastProps {
  dismissing?: boolean;
}

function useHeaderRoom(place: React.RefObject<HTMLDivElement | null>, subject: string) {
  const [placement, setPlacement] = useState<"toast" | "strip" | "occupied">("toast");
  useLayoutEffect(() => {
    const toast = place.current?.firstElementChild;
    const header = place.current?.previousElementSibling;
    if (!header?.hasAttribute("data-shell-header") || !toast) return;
    const measure = () => {
      if (header.querySelector(".t-toast")) return setPlacement("occupied");
      const box = toast.getBoundingClientRect();
      const gap = parseFloat(getComputedStyle(place.current!).left) || 0;
      const controls = header.querySelectorAll("button, h2 > *");
      const covered = Array.from(controls).some(control => {
        const rect = control.getBoundingClientRect();
        return rect.width > 0 && rect.left < box.right + gap && rect.right > box.left - gap;
      });
      setPlacement(covered ? "strip" : "toast");
    };
    const observer = new ResizeObserver(measure);
    const watch = () => {
      observer.disconnect();
      observer.observe(header);
      observer.observe(toast);
      header.querySelectorAll("button, h2 > *").forEach(control => observer.observe(control));
      measure();
    };
    watch();
    const changes = new MutationObserver(watch);
    changes.observe(header, { childList: true, subtree: true });
    return () => {
      changes.disconnect();
      observer.disconnect();
    };
  }, [place, subject]);
  return placement;
}

export function HeaderNotice({ items, pages, side }: { items: readonly NoticeItem[]; pages?: Pages | undefined; side: boolean }) {
  const place = useRef<HTMLDivElement>(null);
  const item = items[(pages?.at ?? 1) - 1]!;
  const { kind, action, onDismiss, children, dismissing } = item;
  const id = JSON.stringify([item.id, items.map(other => other.id)]);
  const placement = useHeaderRoom(place, id);
  useEffect(() => {
    if (!side || kind !== "done" || !onDismiss) return;
    const timer = setTimeout(onDismiss, TOAST_MS);
    return () => clearTimeout(timer);
  }, [side, kind, onDismiss, id]);
  const strip = side || placement === "strip";
  const error = kind === "error";
  return (
    <>
      {!side && (
        <div ref={place} className="t-toast-place" data-header="" inert={placement !== "toast"} aria-hidden={placement !== "toast"}>
          <Notice key={error ? "error" : id} {...item} id={id} pages={pages} bodies={pages ? items : undefined} />
        </div>
      )}
      {strip && <Strip id={id} news={!error} pages={pages} bodies={items} dismissing={dismissing}
        {...(action && { action })} {...(error && onDismiss && { onDismiss })}>
        {kind === "busy" ? <span className="t-toast-busy"><Loader label="Working" />{children}</span> : children}
      </Strip>}
    </>
  );
}
