import type { ConversationId, Message } from "../../shared/index.ts";
import { REPLY_PLAY } from "../limits.ts";
import { checkPlaybackGap, onPlaybackRecovery, playbackHidden } from "../playback-recovery.ts";
import type { LiveStreamEntry, LiveStreamStore } from "../stream-store.ts";
import { cover, frontOf, uncover } from "./cover.ts";
import { holdColumns, shapeOf } from "./lines.ts";
import { nextSpeed } from "./pace.ts";
import { Run } from "./run.ts";
import type { ReplyKey, RunView } from "./run.ts";

/** What the page draws differently while replies play. It stays the same object until something of it changes. */
export interface PlayNow {
  readonly isBusy: boolean;
  /** The message that plays. What came after it waits. */
  readonly message: ReplyKey | null;
  /** The reply that no message on the page shows yet. */
  readonly live: Run | null;
  /** The last reply ended while nobody looked, so nothing moves for it. */
  readonly wasAway: boolean;
}

/** Splits a text into what the page shows of it, one after another. */
export interface ReplyReader {
  readonly stream: (text: string) => string;
  readonly message: (message: Message) => readonly string[];
}

/** `still` holds the text where it is, since the reader is about to press something under it. With `whole` every text is simply there. */
export type Pace = "even" | "still" | "whole";

const IDLE: PlayNow = { isBusy: false, message: null, live: null, wasAway: false };
const isReduced = (): boolean => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** Shows the replies of one visit to a conversation one after another at an even speed. Only what arrives during the visit plays. */
export class ReplyPlayer {
  private readonly reader: ReplyReader;
  private runs: Run[] = [];
  private readonly byMessage = new Map<ReplyKey, Run>();
  /** Runs that a message on the page has taken over. */
  private readonly owned = new WeakSet<Run>();
  private readonly listeners = new Set<() => void>();
  private readonly growing = new Set<() => void>();
  private orphan: ReturnType<typeof setTimeout> | undefined;
  private now: PlayNow = IDLE;
  private speed = 0;
  private frame: number | undefined;
  private last = 0;
  private lastDraw = 0;
  private isResting = true;
  private wasAway = false;
  private isStopping = false;
  private pace: Pace = "even";
  private held = 0;

  constructor(reader: ReplyReader) {
    this.reader = reader;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  snapshot = (): PlayNow => this.now;
  /** Tells in the same frame that the reply has another height, so that the page is never drawn in between. */
  onGrow = (fn: () => void): (() => void) => {
    this.growing.add(fn);
    return () => this.growing.delete(fn);
  };

  private changed(): void {
    const run = this.runs[0];
    const isLive = run !== undefined && (run.messageId === null || (run.view !== null && !this.owned.has(run)));
    const next: PlayNow = { isBusy: run !== undefined, message: run?.messageId ?? null, live: isLive ? run : null, wasAway: this.wasAway };
    if (next.isBusy === this.now.isBusy && next.message === this.now.message && next.live === this.now.live && next.wasAway === this.now.wasAway) return;
    this.now = next;
    for (const fn of [...this.listeners]) fn();
  }

  /** Follows what arrives in a conversation until the reader leaves it. */
  follow(streams: LiveStreamStore, id: ConversationId): () => void {
    this.stream(streams.getSnapshot(id), true);
    const read = () => this.stream(streams.getSnapshot(id));
    const leave = [
      onPlaybackRecovery(streams, this.recover),
      streams.subscribe(id, read),
      streams.onMessage(id, (message, isLive) => this.message(message, isLive)),
    ];
    return () => {
      for (const fn of leave) fn();
      this.dispose();
    };
  }

  dispose(): void {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    clearTimeout(this.orphan);
    this.held = this.speed = 0;
    this.isResting = true;
    this.wasAway = false;
    for (const run of this.runs) this.release(run);
    this.runs = [];
    this.changed();
  }

  private get open(): Run | undefined { return this.runs.find((run) => run.messageId === null); }

  recover = (): void => {
    this.finishBacklog();
    if (this.pace !== "still") this.open?.recover();
  };

  private finishBacklog(count = this.runs.length, saved?: Message): void {
    if (this.pace === "still") {
      this.held = count;
      return;
    }
    this.speed = 0;
    this.wasAway = true;
    this.runs = this.runs.filter((run, index) => {
      if (index >= count || (!run.whole && run.sessionId !== saved?.sessionId)) return true;
      this.release(run);
      return false;
    });
    this.changed();
  }

  private stream({ sessionId, text, active, replayLength = 0 }: LiveStreamEntry, joining = false): void {
    clearTimeout(this.orphan);
    if (sessionId === null) {
      if (this.open) this.drop(this.open);
      return;
    }
    if (!active) return this.streamEnded();
    let run = this.open;
    const shown = this.reader.stream(text);
    if (run && (run.sessionId !== sessionId || !shown.startsWith(run.text.slice(0, run.settled)))) {
      this.drop(run);
      run = undefined;
    }
    run ??= this.begin(sessionId);
    const prefix = joining ? text.length : replayLength;
    if (prefix > run.replayed) {
      const before = prefix === text.length ? shown : this.reader.stream(text.slice(0, prefix));
      run.replayed = prefix;
      if (shown.startsWith(before)) {
        run.put([before], false);
        run.recover();
      }
    }
    if (shown !== run.text) run.put([shown], false);
    this.wake();
    this.changed();
  }

  /** Its message has come already or comes in a moment. The text stays until then, so that it never goes and comes back. */
  private streamEnded(): void {
    const run = this.open;
    if (!run) return;
    this.orphan = setTimeout(() => {
      if (run.messageId === null) this.drop(run);
    }, REPLY_PLAY.orphanMs);
  }

  private message(message: Message, isLive: boolean): void {
    const run = this.open;
    if (run && run.sessionId === message.sessionId) clearTimeout(this.orphan);
    if (!isLive) return this.finishBacklog(this.runs.length, message);
    const parts = this.reader.message(message);
    if (!run || run.sessionId !== message.sessionId) this.arrive(message.id, parts, message.sessionId);
    else {
      const seen = run.text.slice(0, run.settled).trimEnd();
      const at = parts.findIndex((part) => part.startsWith(seen));
      const shown = run.hasShown || run.recoveredLength > 0;
      if ((shown && at < 0) || !canPlay(parts)) return this.drop(run);
      if (run.recoveredLength > 0 && parts[at]!.length <= run.recoveredLength) return this.drop(run);
      if (!shown && (at !== 0 || parts.length > 1)) run.restart();
      run.hasMore = shown && parts.length > 1;
      this.play(run, message.id, run.hasMore ? [parts[at]!] : parts);
    }
  }

  /** Plays a reply that comes whole. */
  arrive(key: ReplyKey, parts: readonly string[], sessionId: Run["sessionId"] = null): void {
    if (this.isWhole || !canPlay(parts)) return;
    this.play(this.begin(sessionId), key, parts);
  }

  private play(run: Run, key: ReplyKey, parts: readonly string[]): void {
    this.wasAway = false;
    run.messageId = key;
    run.put(parts, true);
    this.byMessage.set(key, run);
    this.wake();
    this.changed();
  }

  runOf(id: ReplyKey): Run | null { return this.byMessage.get(id) ?? null; }

  private begin(sessionId: Run["sessionId"]): Run {
    this.wasAway = false;
    const run = new Run(sessionId, performance.now());
    run.hurried = this.isStopping;
    this.runs.push(run);
    return run;
  }

  /** The reader is done waiting for the texts that are already whole. */
  hurry(): void {
    for (const run of this.runs) run.hurried ||= run.whole;
  }

  /** While the work stops, nothing that is still to come takes its time. */
  setStopping(isStopping: boolean): void {
    this.isStopping = isStopping;
    if (isStopping) for (const run of this.runs) run.hurried = true;
  }

  setPace(pace: Pace): void {
    this.pace = pace;
    if (pace !== "still" && this.held) {
      this.finishBacklog(this.held);
      this.held = 0;
    }
    if (this.runs.length > 0) this.wake();
  }

  private get isWhole(): boolean { return this.pace === "whole" || isReduced(); }

  private drop(run: Run): void {
    this.runs = this.runs.filter((r) => r !== run);
    this.changed();
  }

  attach(run: Run, view: RunView, isMessage: boolean): void {
    // The page can draw the stream again in the same commit that brings the message. The message keeps the text.
    if (!isMessage && this.owned.has(run)) return hide(view);
    if (run.view && run.view !== view) hide(run.view);
    run.view = view;
    run.gap = gapAround(view.outer);
    const returning = run.leftAt !== null && performance.now() - run.leftAt > REPLY_PLAY.awayMs;
    run.leftAt = null;
    if (isMessage && !this.owned.has(run)) {
      this.owned.add(run);
      queueMicrotask(() => this.changed());
    }
    this.lay(run, returning, true);
  }

  detach(run: Run, view: RunView): void {
    if (run.view !== view) return;
    run.view = null;
    run.leftAt = performance.now();
  }

  /** Reads the text again after more of it was laid out or its size changed. */
  lay(run: Run, returning = false, attached = false): void {
    if (playbackHidden()) return;
    const blocks = run.view?.blocks() ?? [];
    const joined = blocks.length === 1 && run.shapes.length > 1;
    if (joined) run.columns.clear();
    blocks.forEach((block, i) => {
      const known = run.columns.get(i);
      if (known || (!run.whole && i === blocks.length - 1)) run.columns.set(i, holdColumns(block, known));
    });
    const em = parseFloat(getComputedStyle(blocks[0] ?? document.body).fontSize) || 16;
    const shapes = blocks.map((block, i) => {
      const known = !attached && !joined && i < run.block ? run.shapes[i] : undefined;
      return known ? { ...known, height: block.getBoundingClientRect().height } : shapeOf(block, em);
    });
    run.measured(shapes);
    if ((returning || run.needsPrefix || this.isWhole) && this.pace !== "still") run.skip();
    const now = performance.now();
    if (run.height === 0) this.lastDraw = now;
    this.draw(run, now);
    run.prefixMeasured();
    this.wake();
  }

  private wake(): void {
    if (this.pace === "still" || playbackHidden()) return;
    if (this.isResting) {
      const now = performance.now();
      this.speed *= Math.exp(-(now - this.last) / 1000 / REPLY_PLAY.easeS);
      this.last = now;
      this.isResting = false;
    }
    this.frame ??= requestAnimationFrame(this.tick);
  }

  private rest(now: number): void {
    this.isResting = true;
    this.last = now;
  }

  private tick = (now: number): void => {
    this.frame = undefined;
    checkPlaybackGap();
    const run = this.runs[0];
    if (!run || this.pace === "still" || playbackHidden()) return this.rest(now);
    if (!run.view) {
      if (run.messageId === null) return this.rest(now);
      // Its row is far out of view, or an old part of the conversation is open.
      if (now - (run.leftAt ??= now) > REPLY_PLAY.awayMs) this.finish(run, true);
      this.last = now;
      this.frame ??= requestAnimationFrame(this.tick);
      return;
    }
    if (run.needsPrefix) return this.rest(now);
    const passed = now - this.last;
    this.last = now;
    if (this.isWhole) run.skip();
    else this.advance(run, Math.min(Math.max(passed, 0), REPLY_PLAY.maxFrameMs) / 1000, now);
    this.draw(run, now);
    if (run.whole && run.block >= run.shapes.length && Math.abs(run.height - run.heightGoal) < 0.3) this.finish(run, false);
    this.frame ??= requestAnimationFrame(this.tick);
  };

  private advance(run: Run, dtS: number, now: number): void {
    if (!run.whole && !run.hasShown && now - run.firstAt < REPLY_PLAY.gatherMs) return;
    const { ready } = run;
    const queued = this.runs.slice(1).reduce((sum, r) => sum + r.settled * REPLY_PLAY.emPerChar, 0);
    this.speed = nextSpeed({ speed: this.speed, dtS, ready, queued, whole: run.whole, peak: run.peak, hurried: run.hurried });
    if (run.whole) run.peak = Math.max(run.peak, this.speed);
    // The space for the first line opens before its text comes.
    if (run.block === 0 && run.head < (run.shapes[0]?.lines[0]?.s1 ?? 0) && run.height < run.firstLine * REPLY_PLAY.firstLineOpen) return;
    // A block without text, such as an empty chart, still has to be passed.
    if (ready > 0) run.head += Math.min(this.speed * dtS, ready);
    else if (run.whole) run.head += this.speed * dtS;
  }

  private draw(run: Run, now: number): void {
    const { view } = run;
    if (!view) return;
    const dtS = Math.min(REPLY_PLAY.maxFrameMs, Math.max(0, now - this.lastDraw)) / 1000;
    this.lastDraw = now;
    const last = run.trail.at(-1);
    if (!last || last.t < now) run.trail.push({ t: now, s: run.head });
    while (run.trail.length > 2 && run.trail[1]!.t < now - REPLY_PLAY.fadeMs) run.trail.shift();
    const blocks = view.blocks();
    let start = 0;
    for (let i = run.block; i < blocks.length; i++) {
      const shape = run.shapes[i];
      if (!shape) break;
      cover(blocks[i]!, shape, frontOf(run.trail, now, start, run.head));
      start += shape.length;
    }
    for (const block of blocks.slice(0, run.block)) uncover(block);
    this.passBlocks(run, now, blocks);
    if (this.pace !== "still") run.grow(dtS);
    // Pages scroll by whole pixels, and what is under the text would tremble on parts of one.
    const height = `${Math.round(run.height)}px`;
    const { gap } = run;
    const open = run.firstLine * REPLY_PLAY.firstLineOpen;
    const margin = gap && run.block === 0 && run.height < open ? `${-Math.round(gap.px * (1 - run.height / open))}px` : "";
    const isSame = view.outer.style.height === height && (!gap || gap.el.style.marginTop === margin);
    view.outer.style.height = height;
    if (gap) gap.el.style.marginTop = margin;
    if (!isSame) for (const fn of [...this.growing]) fn();
  }

  /** Blocks that have fully appeared leave the count, so that a long reply costs no more than a short one. */
  private passBlocks(run: Run, now: number, blocks: HTMLElement[]): void {
    for (let shape = run.shapes[run.block]; shape; shape = run.shapes[run.block]) {
      const { length } = shape;
      const isLast = run.block === run.shapes.length - 1;
      const { tail } = frontOf(run.trail, now, 0, run.head);
      if (tail < (shape.lines.at(-1)?.s1 ?? 0) - 1e-3 || (isLast && (!run.whole || run.needsPrefix)) || (!isLast && run.head < length)) return;
      uncover(blocks[run.block]!);
      run.block++;
      run.head = Math.max(0, run.head - length);
      run.trail = run.trail.map(({ t, s }) => ({ t, s: s - length }));
    }
  }

  private finish(run: Run, isAway: boolean): void {
    this.runs.shift();
    this.wasAway = isAway;
    this.release(run);
    this.changed();
  }

  private release(run: Run): void {
    run.finished = true;
    if (run.view) {
      run.view.outer.style.height = "";
      if (run.gap) run.gap.el.style.marginTop = "";
      for (const block of run.view.blocks()) uncover(block);
    }
    if (run.messageId !== null) this.byMessage.delete(run.messageId);
    run.changed();
  }
}

function canPlay(parts: readonly string[]): boolean {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  return length > 0 && length <= REPLY_PLAY.maxChars;
}

function hide({ outer }: RunView): void { outer.style.display = "none"; }

/** An empty element in a column still adds one gap. This finds whose margin can take it back until the text has its first line. */
function gapAround(outer: HTMLElement): Run["gap"] {
  let el = outer;
  for (let slot = outer; slot.parentElement && !slot.parentElement.matches("[data-index]"); slot = slot.parentElement) {
    const column = slot.parentElement;
    if (getComputedStyle(column).display === "contents" && !slot.previousElementSibling) continue;
    const rowGap = parseFloat(getComputedStyle(column).rowGap) || 0;
    // What stands close under a text was as close to the text before this one.
    if (slot.previousElementSibling?.querySelector(".t-prose")) return { el, px: rowGap };
    const below = slot.nextElementSibling;
    if (below) return { el, px: rowGap + (parseFloat(getComputedStyle(below).marginTop) || 0) };
    if (slot.previousElementSibling) return { el, px: rowGap };
    el = column;
  }
  return null;
}
