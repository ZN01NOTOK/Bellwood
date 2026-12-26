import type { MessageId, SessionId } from "../../shared/index.ts";
import { REPLY_PLAY } from "../limits.ts";
import type { Step } from "./cover.ts";
import type { BlockShape, Columns } from "./lines.ts";
import { settledLength } from "./settled.ts";

/** Names one reply to the player. Where messages of several computers stand together, their numbers alone would not do. */
export type ReplyKey = MessageId | string;

/** The page elements that show one reply while it plays. */
export interface RunView {
  readonly outer: HTMLElement;
  readonly blocks: () => HTMLElement[];
}

/** The height looks a line ahead at this many points, which turns steps of one line into one slow movement. */
const HEIGHT_POINTS = 10;

/** One reply that is being shown. It lives outside React, so that it goes on when the stream becomes a message. */
export class Run {
  readonly sessionId: SessionId | null;
  messageId: ReplyKey | null = null;
  /** What it shows. A Worker's report has one text for each of its parts. */
  parts: readonly string[] = [];
  /** How much of the last part can be drawn. */
  settled = 0;
  whole = false;
  hurried = false;
  finished = false;
  /** Some of the message is not in `parts`, since it goes above text that already shows. */
  hasMore = false;
  // Wire offsets include text omitted by the reader, such as a Worker report.
  replayed = 0;
  recoveredLength = 0;
  needsPrefix = false;
  readonly firstAt: number;
  leftAt: number | null = null;
  peak = 0;
  /** How far the text has appeared, in em from the start of block `block`. */
  head = 0;
  block = 0;
  height = 0;
  heightSpeed = 0;
  trail: Step[] = [];
  view: RunView | null = null;
  /** The space that the page adds around the text at once, and which opens with its first line instead. */
  gap: { readonly el: HTMLElement; readonly px: number } | null = null;
  shapes: BlockShape[] = [];
  /** The columns of the tables that began before the whole text was here, by block. */
  readonly columns = new Map<number, Columns>();
  version = 0;
  private readonly listeners = new Set<() => void>();

  constructor(sessionId: SessionId | null, now: number) {
    this.sessionId = sessionId;
    this.firstAt = now;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  snapshot = (): number => this.version;

  changed(): void {
    this.version++;
    for (const fn of [...this.listeners]) fn();
  }

  get text(): string { return this.parts.at(-1) ?? ""; }
  get hasShown(): boolean { return this.head > 0 || this.block > 0; }
  // Measure the recovered prefix on its own even if React batches it with new text.
  get drawLength(): number { return this.needsPrefix ? this.recoveredLength : this.settled; }

  recover(): void {
    if (!this.settled) return;
    this.recoveredLength = this.settled;
    this.needsPrefix = true;
    this.changed();
  }

  prefixMeasured(): void {
    if (!this.needsPrefix) return;
    this.needsPrefix = false;
    if (this.recoveredLength < this.settled) this.changed();
  }

  put(parts: readonly string[], whole: boolean): void {
    this.parts = parts;
    this.whole ||= whole;
    const settled = this.whole ? this.text.length : Math.max(this.settled, settledLength(this.text));
    if (settled === this.settled && !whole) return;
    this.settled = settled;
    this.changed();
  }

  restart(): void {
    this.settled = this.head = this.block = this.height = this.heightSpeed = this.peak = 0;
    this.trail = [];
    this.shapes = [];
    this.columns.clear();
  }

  measured(shapes: BlockShape[]): void {
    this.remap(shapes);
    this.shapes = shapes;
  }

  // A saved reply can resolve references, remove file links and merge pictures in the same layout.
  private remap(shapes: BlockShape[]): void {
    const joined = shapes.length === 1 && this.shapes.length > 1;
    const target = joined ? 0 : this.block;
    const shape = shapes[target];
    const previous = this.shapes[target];
    if (!shape || !previous) return;
    const changed = joined || previous.sections.length !== shape.sections.length || previous.sections.some((old, i) => {
      const next = shape.sections[i];
      return old.start !== next?.start || old.s0 !== next.s0 || old.s1 !== next.s1;
    });
    if (!changed) return;
    const position = (s: number) => {
      let i = this.block;
      while (joined && i < this.shapes.length - 1 && s >= this.shapes[i]!.length) {
        s -= this.shapes[i]!.length;
        i++;
      }
      const before = this.shapes[i]?.sections.findLast((section) => section.s0 <= s);
      const passed = before ?? this.shapes.slice(0, i).findLast((block) => block.sections.length)?.sections.at(-1);
      if (!passed) return 0;
      const index = shape.sections.findLastIndex((section) => section.start <= passed.start);
      const after = shape.sections[index];
      if (!after) return 0;
      if (after.start < passed.start) return after.s1;
      // A generated tail can move past new prose without changing the preceding section.
      if (!joined && before && before.s0 === after.s0 && before.s1 === after.s1) return Math.min(s, shape.sections[index + 1]?.s0 ?? s);
      const complete = !before || s >= before.s1 - 1e-3;
      if (complete && after.end <= passed.end) return after.s1;
      return Math.min(after.s1, after.s0 + Math.max(0, Math.min(s, passed.s1) - passed.s0));
    };
    this.head = position(this.head);
    this.trail = this.trail.map(({ t, s }) => ({ t, s: position(s) }));
    this.block = target;
  }

  /** The text that is laid out and has not appeared, in em. */
  get ready(): number {
    let sum = -this.head;
    for (let i = this.block; i < this.shapes.length; i++) sum += this.shapes[i]!.length;
    const last = this.shapes.at(-1);
    // The pause after the last line is no text.
    return Math.max(0, last ? sum - (last.length - (last.lines.at(-1)?.s1 ?? 0)) : 0);
  }

  private topOf(block: number): number {
    let top = 0;
    for (let i = 0; i < Math.min(block, this.shapes.length); i++) top += this.shapes[i]!.height;
    return top;
  }

  private heightAt(s: number): number {
    let at = this.block;
    let top = this.topOf(at);
    let left = s;
    while (at < this.shapes.length - 1 && left > this.shapes[at]!.length) {
      left -= this.shapes[at]!.length;
      top += this.shapes[at]!.height;
      at++;
    }
    const shape = this.shapes[at];
    if (!shape) return top;
    const { lines } = shape;
    const bottomOf = (i: number) => (i >= lines.length - 1 ? shape.height : Math.max(0, lines[i]!.bottom));
    const i = lines.findIndex((_, n) => left < (lines[n + 1]?.s0 ?? shape.length));
    if (i < 0) return top + shape.height;
    const next = i < lines.length - 1 ? bottomOf(i + 1) : shape.height + (this.shapes[at + 1]?.lines[0]?.bottom ?? 0);
    const done = (left - lines[i]!.s0) / ((lines[i + 1]?.s0 ?? shape.length) - lines[i]!.s0);
    const part = Math.min(1, Math.max(0, (done - REPLY_PLAY.opensAt) / (1 - REPLY_PLAY.opensAt)));
    return top + bottomOf(i) + (next - bottomOf(i)) * part;
  }

  /** The room that the text needs soon. */
  get heightGoal(): number {
    const all = this.topOf(this.shapes.length);
    if (this.block >= this.shapes.length) return all;
    let sum = 0;
    for (let i = 0; i < HEIGHT_POINTS; i++) sum += this.heightAt(this.head + (REPLY_PLAY.lookAheadEm * i) / (HEIGHT_POINTS - 1));
    return Math.min(sum / HEIGHT_POINTS, all);
  }

  get firstLine(): number { return Math.min(this.shapes[0]?.lines[0]?.bottom ?? 0, this.shapes[0]?.height ?? 0); }

  /** Text that came while nobody looked is simply there. */
  skip(): void {
    this.head += this.ready;
    this.trail = [];
    this.height = this.heightGoal;
    this.heightSpeed = 0;
  }

  /** Moves the height one moment on. A critically damped spring starts and lands softly. */
  grow(dtS: number): void {
    const omega = REPLY_PLAY.heightOmega;
    this.heightSpeed += (omega * omega * (this.heightGoal - this.height) - 2 * omega * this.heightSpeed) * dtS;
    this.height = Math.max(0, this.height + this.heightSpeed * dtS);
  }
}
