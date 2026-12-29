import { useCallback, useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";
import { activityBounds } from "../activity-scroll.ts";
import type { LogPlace } from "../useMessageLog.ts";
import type { ReplyKey } from "./run.ts";

/** The line and the list under work that runs, the line over work that is done, and what only comes when a reply is complete. */
export type WorkMark = "now" | "list" | "done" | "late";

/** Marks an element that a finished piece of work moves, so that the view itself writes no attributes. */
export function useWorkMark(mark: WorkMark, ref?: RefObject<HTMLElement | null>): (node: HTMLElement | null) => void {
  return useCallback((node) => {
    if (ref) ref.current = node;
    if (node) node.dataset.work = mark;
  }, [mark, ref]);
}

export interface Stage {
  /** The turn that has the line of what runs now, or null when no line shows. */
  readonly line: string | null;
  /** The message that plays. */
  readonly message: ReplyKey | null;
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

interface Before {
  readonly readingWork: Element | null;
  readonly activity: HTMLElement | null;
  readonly tops: ReadonlyMap<string | Element, number>;
  /** The lines and the Copy of work that was done before. */
  readonly settled: ReadonlySet<Element>;
  readonly place: LogPlace | null;
}

const ROWS = "[data-index]";
const PARTS = '[data-message-id], [data-work="now"], [data-work="list"]';
const nameOf = (el: HTMLElement): string | Element => el.dataset.messageId ?? el.dataset.work ?? el;
const all = (log: HTMLElement, selector: string) => [...log.querySelectorAll<HTMLElement>(selector)];
const topIn = (log: HTMLElement, el: Element) => el.getBoundingClientRect().top - log.getBoundingClientRect().top;

/** Keeps what the middle of the view shows, since a line that comes over a reply would push away the text being read. */
function steadyPlace(log: HTMLElement, place: LogPlace, tops: Before["tops"]): LogPlace {
  // The log is still on its way to a place that it was asked for.
  if (Math.abs((tops.get(String(place.id)) ?? Infinity) - place.top) > 1) return place;
  const { top, height } = log.getBoundingClientRect();
  const read = all(log, "[data-message-id]").map((el) => ({ id: Number(el.dataset.messageId), box: el.getBoundingClientRect() })).find(({ box }) => box.top <= top + height / 2 && box.bottom > top + height / 2);
  return read ? { id: read.id, top: read.box.top - top } : place;
}

function look(log: HTMLElement, place: LogPlace | null, owner: string | undefined): Before {
  const tops = new Map(all(log, `${ROWS}, ${PARTS}`).map((el) => [nameOf(el), topIn(log, el)]));
  const now = log.querySelector<HTMLElement>('[data-work="now"]');
  const area = now?.nextElementSibling;
  const view = activityBounds(log);
  const visible = (el: Element) => {
    const box = el.getBoundingClientRect();
    return box.bottom > view.top && box.top < view.bottom;
  };
  const panel = owner && log.ownerDocument.getElementById(owner);
  const activity = panel && log.contains(panel) && visible(panel) ? panel : null;
  const reading = owner ? area?.id === owner : now?.matches(":focus-within") || area?.matches('[role="region"]:focus-within');
  const readingWork = now && reading && visible(now) ? now.closest(ROWS) : null;
  return { readingWork, activity, tops, settled: new Set(all(log, '[data-work="done"], [data-work="late"]')), place: place && steadyPlace(log, place, tops) };
}

/** Something new waits this share of the time, until what was in its place has made way. */
const MAKE_WAY = 0.4;
/** The line over finished work waits longer, since the text under it starts in its place. */
const LINE_WAITS = 0.8;

/** A build may write 440ms as .44s. */
export const msOf = (time: string): number => (parseFloat(time) || 0) * (time.trim().endsWith("ms") ? 1 : 1000);

/** What moves as one: a row, or each part of a row that is new or in which the work runs or ended just now. */
function movers(log: HTMLElement, before: Before): HTMLElement[] {
  if (before.readingWork?.querySelector('[data-work="done"]')) return [];
  const isChanged = (row: HTMLElement) => !before.tops.has(row) || all(row, "[data-work]").some((el) => !before.settled.has(el));
  const rows = all(log, ROWS);
  return [...rows.filter((row) => !isChanged(row)), ...all(log, PARTS).filter((el) => { const row = el.closest<HTMLElement>(ROWS); return row === null || isChanged(row); })];
}

/** Moves everything from where it was to where it is. Returns what ends the moves at once. What fades in goes on, or it would show all of a sudden. */
function play(log: HTMLElement, before: Before, playing: ReplyKey | null, { time, ease }: Tempo): (() => void)[] {
  if (typeof log.animate !== "function") return [];
  const stops: (() => void)[] = [];
  const styles = getComputedStyle(log);
  const options = { duration: msOf(styles.getPropertyValue(time)), easing: styles.getPropertyValue(ease).trim() };
  const start = (el: HTMLElement, frames: PropertyIndexedKeyframes, delay = 0) => el.animate(frames, { ...options, delay, fill: "backwards" });
  const view = log.getBoundingClientRect();
  const column = log.firstElementChild as HTMLElement;
  let hasMoved = false;
  for (const el of movers(log, before)) {
    const was = before.tops.get(nameOf(el));
    const isNews = el.dataset.work === "list" || (el.dataset.messageId !== undefined && el.dataset.messageId !== String(playing));
    if (was === undefined && isNews) start(el, { opacity: [0, 0, 1], offset: [0, MAKE_WAY, 1] });
    const top = topIn(log, el);
    if (was === undefined || Math.abs(was - top) < 0.5 || Math.min(was, top) > view.height) continue;
    const way = start(el, { translate: [`0 ${was - top}px`, "0 0"] });
    stops.push(() => way.cancel());
    hasMoved = true;
    if (was < top) continue;
    // What starts under its place would make the page longer, and the log would follow that end.
    column.style.overflowY = "clip";
    const release = () => { column.style.overflowY = ""; };
    way.onfinish = release;
    stops.push(release);
  }
  const isNew = (el: HTMLElement) => !before.settled.has(el);
  for (const el of all(log, '[data-work="late"]').filter(isNew)) start(el, { opacity: [0, 1] });
  for (const el of all(log, '[data-work="done"]').filter(isNew)) start(el, { opacity: [0, 1] }, hasMoved ? options.duration * LINE_WAITS : 0);
  return stops;
}

function revealWork(log: HTMLElement, done: Element, disengage: () => void) {
  const inset = parseFloat(getComputedStyle(log.firstElementChild!).paddingTop) || 0;
  const delta = topIn(log, done) - inset;
  if (delta >= 0) return;
  disengage();
  log.scrollTop += delta;
}

/** Moves what a finished reply rearranges from where it was. What the reader looks at keeps its place, and the page never scrolls away. */
export function useGlide(log: { readonly activity: { readonly current: string | undefined }; readonly logRef: RefObject<HTMLElement | null>; readonly place: RefObject<() => LogPlace | null>; readonly hold: (place: LogPlace | null) => void; readonly disengage: () => void }, stage: Stage, tempo: Tempo): void {
  const last = useRef(stage);
  const before = useRef<Before | null>(null);
  const moving = useRef<(() => void)[]>([]);
  const was = last.current;
  if (was.line !== stage.line || was.message !== stage.message || was.isPlaying !== stage.isPlaying || was.news !== stage.news || was.rev !== stage.rev || was.wasAway !== stage.wasAway) {
    last.current = stage;
    const isOver = (was.line !== null && was.line !== stage.line) || (was.isPlaying && was.message !== null && was.message !== stage.message) || (was.line !== null && was.news !== stage.news);
    // Only here is the page still as it was. The update that is being drawn follows at once.
    const recovering = stage.wasAway && !was.wasAway;
    before.current = (isOver || recovering) && was.rev === stage.rev && log.logRef.current ? look(log.logRef.current, log.place.current(), log.activity.current) : null;
  }
  useLayoutEffect(() => {
    const taken = before.current;
    before.current = null;
    if (!taken || !log.logRef.current) return;
    // Where things are now is known. Where they belong shows only without what still moves them.
    for (const stop of moving.current.splice(0)) stop();
    const el = log.logRef.current;
    const done = taken.readingWork?.querySelector('[data-work="done"]');
    // The activity reader already holds the log. A second adjustment for the reply would displace it.
    const held = taken.activity && el.contains(taken.activity) && taken.activity.id === log.activity.current;
    log.hold(done || held ? null : taken.place);
    if (done) revealWork(el, done, log.disengage);
    if (stage.wasAway || document.hidden || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    moving.current = play(el, taken, stage.message, tempo);
  });
}
