import { REPLY_PLAY } from "../limits.ts";
import { pointOf } from "./lines.ts";
import type { BlockShape, Line } from "./lines.ts";

/** Where the front of the text was a moment ago. */
export interface Step { readonly t: number; readonly s: number }

interface Front {
  /** Everything after this is still hidden. */
  readonly head: number;
  /** Everything before this has fully appeared. */
  readonly tail: number;
  /** How visible the text at a distance is, from 0 to 1. */
  readonly seen: (s: number) => number;
}

const SOFT_STOPS = 8;

/** What the way of the front so far means for a block that starts at `start`. */
export function frontOf(trail: readonly Step[], now: number, start: number, headNow: number): Front {
  const { fadeMs } = REPLY_PLAY;
  const s = (i: number) => trail[i]!.s - start;
  const n = trail.length;
  const head = headNow - start;
  const at = now - fadeMs;
  let tail = n === 0 ? head : s(0);
  for (let i = 0; i < n - 1; i++) {
    const a = trail[i]!;
    const b = trail[i + 1]!;
    if (a.t <= at && b.t >= at) tail = s(i) + (s(i + 1) - s(i)) * ((at - a.t) / Math.max(1e-6, b.t - a.t));
  }
  if (n > 0 && trail[n - 1]!.t <= at) tail = head;
  const seen = (point: number): number => {
    if (point >= head) return 0;
    if (point <= tail) return 1;
    let i = n - 1;
    while (i > 0 && s(i - 1) > point) i--;
    const t = i === 0 || s(i) - s(i - 1) < 1e-6 ? trail[i]!.t : trail[i - 1]!.t + ((point - s(i - 1)) / (s(i) - s(i - 1))) * (trail[i]!.t - trail[i - 1]!.t);
    const part = Math.min(1, Math.max(0, (now - t) / fadeMs));
    return part * part * (3 - 2 * part);
  };
  return { head, tail, seen };
}

const stop = (alpha: number, x: number) => `rgb(0 0 0/${alpha.toFixed(3)}) ${x.toFixed(2)}px`;

function stopsOf(line: Line, { seen, head, tail }: Front): string {
  // A suffix may already share the last recovered line before the first fade frame.
  if (head === tail) return `black ${pointOf(line, head)}px,transparent 0`;
  const points = new Set<number>(line.stretches.flatMap(({ s0, s1 }) => [s0, s1]));
  for (let i = 0; i <= SOFT_STOPS; i++) {
    const s = tail + ((head - tail) * i) / SOFT_STOPS;
    if (s > line.s0 && s < line.s1) points.add(s);
  }
  return [...points].sort((a, b) => a - b).map((s) => stop(seen(s), pointOf(line, s))).join(",");
}

const SOLID = "linear-gradient(black 0 0)";

/** Covers what has not appeared yet. The text under it is already in its final place. */
export function cover(el: HTMLElement, shape: BlockShape, front: Front): void {
  const { style } = el;
  if (front.tail >= (shape.lines.at(-1)?.s1 ?? shape.length) && front.head > 0) return uncover(el);
  if (front.head <= 0) {
    style.visibility = "hidden";
    return;
  }
  style.visibility = "";
  const snap = (y: number) => Math.round(y * devicePixelRatio) / devicePixelRatio;
  const images: string[] = [];
  const places: string[] = [];
  const sizes: string[] = [];
  const put = (image: string, top: number, bottom: number) => {
    images.push(image);
    places.push(`0 ${snap(top)}px`);
    sizes.push(`100% ${snap(bottom) - snap(top)}px`);
  };
  const first = shape.lines.findIndex((line) => front.seen(line.s1) < 1);
  const from = first < 0 ? shape.lines.length : first;
  const shown = shape.lines[from]?.top ?? shape.height + 8;
  if (shown > 0) put(SOLID, 0, shown);
  for (const line of shape.lines.slice(from)) {
    if (line.s0 >= front.head) break;
    put(`linear-gradient(90deg,${stopsOf(line, front)})`, Math.max(0, line.top), line.bottom);
  }
  if (images.length === 0) {
    style.visibility = "hidden";
    return;
  }
  style.maskRepeat = "no-repeat";
  style.maskImage = images.join(",");
  style.maskPosition = places.join(",");
  style.maskSize = sizes.join(",");
}

export function uncover({ style }: HTMLElement): void {
  if (style.maskImage === "" && style.visibility === "") return;
  style.visibility = style.maskImage = style.maskPosition = style.maskSize = style.maskRepeat = "";
}
