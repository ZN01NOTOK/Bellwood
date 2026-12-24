import { useCallback, useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";
import type { MessageId } from "../../shared/index.ts";
import type { LogPlace } from "../useMessageLog.ts";

/** The line and the list under work that runs, the line over work that is done, and what only comes when a reply is complete. */
export type WorkMark = "now" | "list" | "done" | "late";

/** Marks an element that a finished piece of work moves, so that the view itself writes no attributes. */
export function useWorkMark(mark: WorkMark): (node: HTMLElement | null) => void {
  return useCallback((node) => {
    if (node) node.dataset.work = mark;
  }, [mark]);
}

export interface Stage {
  /** The turn that has the line of what runs now, or null when no line shows. */
  readonly line: string | null;
  /** The message that plays. */
  readonly message: MessageId | null;
  readonly isPlaying: boolean;
  /** How many cards, notices and checklists the turn has. */
  readonly news: number;
  /** The page was read again as a whole, so nothing on it is a change to follow. */
  readonly rev: number;
  /** It ended while nobody looked. */
  readonly wasAway: boolean;
}

/** The names of the tokens that say how long a move takes and how it starts and ends. */
export interface Tempo { readonly time: string; readonly ease: string }

interface Ghost { readonly el: HTMLElement; readonly mark: WorkMark; readonly box: DOMRect }

interface Before {
  readonly tops: ReadonlyMap<string | Element, number>;
  /** The lines and the Copy of work that was done before. */
  readonly settled: ReadonlySet<Element>;
  readonly ghosts: readonly Ghost[];
  readonly place: LogPlace | null;
}

const ROWS = "[data-index]";
const PARTS = '[data-message-id], [data-work="now"], [data-work="list"]';
const nameOf = (el: HTMLElement): string | Element => el.dataset.messageId ?? el.dataset.work ?? el;
const all = (log: HTMLElement, selector: string) => [...log.querySelectorAll<HTMLElement>(selector)];
const topIn = (log: HTMLElement, el: Element) => el.getBoundingClientRect().top - log.getBoundingClientRect().top;

function look(log: HTMLElement, place: LogPlace | null): Before {
  return {
    tops: new Map(all(log, `${ROWS}, ${PARTS}`).map((el) => [nameOf(el), topIn(log, el)])),
    settled: new Set(all(log, '[data-work="done"], [data-work="late"]')),
    ghosts: all(log, '[data-work="now"], [data-work="list"]').map((el) => ({ el: el.cloneNode(true) as HTMLElement, mark: el.dataset.work as WorkMark, box: el.getBoundingClientRect() })),
    place,
  };
}

/** The share of the way in which the words of the line change, and how faint it gets over the text that it passes. */
const SWAP = 0.3;
const PASSING = 0.35;
/** Something new waits this share of the time, until what was in its place has made way. */
const MAKE_WAY = 0.4;

/** A build may write 440ms as .44s. */
export const msOf = (time: string): number => (parseFloat(time) || 0) * (time.trim().endsWith("ms") ? 1 : 1000);

/** What moves as one: a row, or each part of a row that is new or in which the work runs or ended just now. */
function movers(log: HTMLElement, before: Before): HTMLElement[] {
  const isChanged = (row: HTMLElement) => !before.tops.has(row) || all(row, "[data-work]").some((el) => !before.settled.has(el));
  const rows = all(log, ROWS);
  return [...rows.filter((row) => !isChanged(row)), ...all(log, PARTS).filter((el) => { const row = el.closest<HTMLElement>(ROWS); return row === null || isChanged(row); })];
}

/** Moves everything from where it was to where it is. Returns what ends that at once. */
function play(log: HTMLElement, before: Before, playing: MessageId | null, { time, ease }: Tempo): (() => void)[] {
  if (typeof log.animate !== "function") return [];
  const stops: (() => void)[] = [];
  const styles = getComputedStyle(log);
  const options: KeyframeAnimationOptions = { duration: msOf(styles.getPropertyValue(time)), easing: styles.getPropertyValue(ease).trim() };
  const move = (el: HTMLElement, frames: PropertyIndexedKeyframes): Animation => {
    const animation = el.animate(frames, options);
    stops.push(() => animation.cancel());
    return animation;
  };
  const view = log.getBoundingClientRect();
  const column = log.firstElementChild as HTMLElement;
  for (const el of movers(log, before)) {
    const was = before.tops.get(nameOf(el));
    const isNews = el.dataset.work === "list" || (el.dataset.messageId !== undefined && el.dataset.messageId !== String(playing));
    if (was === undefined && isNews) move(el, { opacity: [0, 0, 1], offset: [0, MAKE_WAY, 1] });
    const top = topIn(log, el);
    if (was === undefined || Math.abs(was - top) < 0.5 || Math.min(was, top) > view.height) continue;
    const way = move(el, { translate: [`0 ${was - top}px`, "0 0"] });
    if (was < top) continue;
    // What starts under its place would make the page longer, and the log would follow that end.
    column.style.overflowY = "clip";
    const release = () => { column.style.overflowY = ""; };
    way.onfinish = release;
    stops.push(release);
  }
  const isNew = (el: HTMLElement) => !before.settled.has(el);
  for (const el of all(log, '[data-work="late"]').filter(isNew)) move(el, { opacity: [0, 1] });
  const ghosts = before.ghosts.filter(({ mark }) => !log.querySelector(`[data-work="${mark}"]`));
  const now = ghosts.find(({ mark }) => mark === "now");
  const done = all(log, '[data-work="done"]').findLast(isNew);
  const isSeen = ({ top, bottom }: DOMRect) => top >= view.top && bottom <= view.bottom;
  const goal = done?.getBoundingClientRect();
  const way = now && goal && isSeen(goal) && isSeen(now.box) ? goal.top - now.box.top : 0;
  if (done && way !== 0) {
    move(done, { translate: [`0 ${-way}px`, "0 0"] });
    const isPassing = way < -now!.box.height;
    move(done, isPassing ? { opacity: [0, 1, PASSING, 1, 1], offset: [0, SWAP, 0.5, 1 - SWAP / 2, 1] } : { opacity: [0, 1, 1], offset: [0, SWAP, 1] });
  } else if (done) move(done, { opacity: [0, 1] });
  for (const ghost of ghosts) {
    const el = placed(column, ghost);
    stops.push(() => el.remove());
    if (ghost === now) move(el, { translate: ["0 0", `0 ${way}px`] });
    move(el, { opacity: [1, 0, 0], offset: [0, SWAP, 1] }).onfinish = () => el.remove();
  }
  return stops;
}

/** Puts a copy of an element that is gone back where it was. */
function placed(parent: Element, { el, box }: Ghost): HTMLElement {
  delete el.dataset.work;
  el.inert = true;
  Object.assign(el.style, { position: "absolute", width: `${box.width}px`, margin: "0", pointerEvents: "none", top: "0", left: "0" });
  parent.append(el);
  const at = el.getBoundingClientRect();
  Object.assign(el.style, { top: `${box.top - at.top}px`, left: `${box.left - at.left}px` });
  return el;
}

/** Moves what a finished reply rearranges from where it was. What the reader looks at keeps its place, and the page never scrolls away. */
export function useGlide(log: { readonly logRef: RefObject<HTMLElement | null>; readonly place: RefObject<() => LogPlace | null>; readonly hold: (place: LogPlace | null) => void }, stage: Stage, tempo: Tempo): void {
  const last = useRef(stage);
  const before = useRef<Before | null>(null);
  const moving = useRef<(() => void)[]>([]);
  const was = last.current;
  if (was.line !== stage.line || was.message !== stage.message || was.isPlaying !== stage.isPlaying || was.news !== stage.news || was.rev !== stage.rev) {
    last.current = stage;
    const isOver = (was.line !== null && was.line !== stage.line) || (was.isPlaying && was.message !== null && was.message !== stage.message) || (was.line !== null && was.news !== stage.news);
    // Only here is the page still as it was. The update that is being drawn follows at once.
    before.current = isOver && was.rev === stage.rev && log.logRef.current ? look(log.logRef.current, log.place.current()) : null;
  }
  useLayoutEffect(() => {
    const taken = before.current;
    before.current = null;
    if (!taken || !log.logRef.current) return;
    // Where things are now is known. Where they belong shows only without what still moves them.
    for (const stop of moving.current.splice(0)) stop();
    log.hold(taken.place);
    if (stage.wasAway || document.hidden || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    moving.current = play(log.logRef.current, taken, stage.message, tempo);
  });
}
