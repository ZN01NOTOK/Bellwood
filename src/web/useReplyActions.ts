import { useEffect, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

const REPLY = '.t-message[data-from="agent"]';
const ACTIONS = ":scope > .t-message-actions";

/**
 * Opens the line of actions under the reply that the pointer moves onto, and closes it so that nothing under the pointer moves.
 * While the pointer is on something further down, the line stays, because closing it would pull that away from under a press.
 * Returns whether a line is open. `heldEnd` gets the scroll height up to which a log that follows its end stays where it is.
 */
export function useReplyActions(logRef: RefObject<HTMLElement | null>, heldEnd: RefObject<number>): boolean {
  const [isOpen, setOpen] = useState(false);
  useEffect(() => {
    const log = logRef.current;
    if (!log) return;
    const controller = new AbortController();
    const options = { passive: true, signal: controller.signal };
    let open: readonly HTMLElement[] = [];
    let last = { x: Number.NaN, y: Number.NaN };

    const show = (next: readonly HTMLElement[]) => {
      const closing = open.filter((reply) => !next.includes(reply));
      const opening = next.filter((reply) => !open.includes(reply));
      open = next;
      if (closing.length === 0 && opening.length === 0) return;
      // The rows must know that they are held before they measure the new height.
      flushSync(() => setOpen(next.length > 0));
      const changing = [...closing, ...opening];
      const heights = () => changing.reduce((sum, reply) => sum + reply.offsetHeight, 0);
      const end = Math.max(heldEnd.current, log.scrollHeight);
      const before = heights();
      for (const reply of closing) delete reply.dataset.open;
      for (const reply of opening) reply.dataset.open = "";
      heldEnd.current = next.length === 0 ? 0 : end + heights() - before;
    };
    const point = ({ target, clientX: x, clientY: y }: PointerEvent) => {
      // Rows that scroll or resize under a pointer at rest also report a move.
      if (!(target instanceof Element) || (x === last.x && y === last.y)) return;
      last = { x, y };
      const reply = target.closest<HTMLElement>(REPLY);
      const isOnRow = target.closest("[data-index]") !== null;
      const kept = open.filter((other) => other.isConnected && (other === reply || (isOnRow && y >= other.getBoundingClientRect().bottom)));
      show(reply?.querySelector(ACTIONS) && !kept.includes(reply) ? [...kept, reply] : kept);
    };
    log.addEventListener("pointermove", (event) => {
      if (event.pointerType !== "touch" && event.buttons === 0) point(event);
    }, options);
    log.addEventListener("pointerdown", (event) => {
      if (event.pointerType === "touch") point(event);
    }, options);
    log.addEventListener("pointerleave", (event) => {
      last = { x: Number.NaN, y: Number.NaN };
      if (event.pointerType !== "touch") show([]);
    }, options);
    return () => {
      controller.abort();
      heldEnd.current = 0;
    };
  }, [logRef, heldEnd]);
  return isOpen;
}
