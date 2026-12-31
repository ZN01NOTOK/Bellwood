import { STREAM_FORMULA_WAIT_MS, STREAM_PACER_DRAIN_MS, STREAM_PACER_FLUSH_MS, STREAM_PACER_MAX_DT_MS, STREAM_PACER_MIN_CHARS_PER_MS } from "./limits.ts";
import type { FormulasAhead } from "./stream-formulas.ts";
export interface RevealStepInput {
  readonly backlogChars: number;
  readonly dtMs: number;
  readonly ewmaCharsPerMs: number;
  readonly draining: boolean;
}

export interface StreamPacerOptions {
  readonly initialText?: string;
  /** How much of the initial text shows at once, whatever it holds. The rest of it stops at a formula that cannot be drawn yet. All of it by default. */
  readonly shownAtOnce?: number;
  readonly reducedMotion?: () => boolean;
  readonly isHidden?: () => boolean;
  readonly requestFrame?: (cb: (nowMs: number) => void) => number;
  readonly cancelFrame?: (id: number) => void;
  readonly now?: () => number;
  readonly formulasAhead?: (text: string, shown: number) => FormulasAhead | null;
  readonly onUpdate: (revealedText: string) => void;
}

export interface StreamPacer {
  setTarget(text: string, draining?: boolean): void;

  flush(): void;

  reset(): void;

  currentText(): string;

  dispose(): void;
}

export function computeRevealStep({ backlogChars, dtMs, ewmaCharsPerMs, draining }: RevealStepInput): number {
  const rate = Math.max(ewmaCharsPerMs, STREAM_PACER_MIN_CHARS_PER_MS, backlogChars / (draining ? STREAM_PACER_FLUSH_MS : STREAM_PACER_DRAIN_MS));
  return Math.min(backlogChars, Math.max(1, Math.ceil(rate * Math.min(dtMs, STREAM_PACER_MAX_DT_MS))));
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export function advanceGraphemes(text: string, fromIndex: number, count: number): number {
  let end = fromIndex;
  for (const { segment } of segmenter.segment(text.slice(fromIndex))) {
    if (count-- <= 0) break;
    end += segment.length;
  }
  return end;
}

export function createStreamPacer(options: StreamPacerOptions): StreamPacer {
  const now = options.now ?? (() => performance.now());
  const request = options.requestFrame ?? ((cb) => requestAnimationFrame(cb));
  const cancel = options.cancelFrame ?? ((id) => cancelAnimationFrame(id));
  const media = typeof window !== "undefined" ? window.matchMedia?.("(prefers-reduced-motion: reduce)") : undefined;
  const reduced = options.reducedMotion ?? (() => media?.matches ?? false);
  const hidden = options.isHidden ?? (() => document.hidden);
  let frame: number | undefined;
  let target = options.initialText ?? "";
  let visible = target.slice(0, options.shownAtOnce);
  let lastFrame = now();
  let lastArrival = lastFrame;
  let rate = STREAM_PACER_MIN_CHARS_PER_MS;
  let draining = false;
  let heldSince: number | undefined;
  function stop() {
    if (frame !== undefined) cancel(frame);
    frame = undefined;
  }
  function show(text: string) {
    if (visible === text) return;
    visible = text;
    heldSince = undefined;
    options.onUpdate(text);
  }
  function flush() { stop(); show(target); }
  const isTired = (time: number) => heldSince !== undefined && time - heldSince >= STREAM_FORMULA_WAIT_MS;
  /** Formulas appear as a whole. One that has not ended yet stops the text for a moment. */
  function aroundFormulas(end: number, time: number): number {
    const ahead = options.formulasAhead?.(target, visible.length);
    if (!ahead) return end;
    const isWaiting = visible.length <= ahead.wait && !isTired(time);
    const stop = ahead.stopAt(end, isWaiting ? Math.min(ahead.wait, target.length) : target.length);
    if (stop < end) heldSince ??= time;
    return Math.max(visible.length, stop);
  }
  function tick(time: number) {
    frame = undefined;
    if (hidden()) return flush();
    const n = reduced() ? target.length : computeRevealStep({ backlogChars: target.length - visible.length, dtMs: time - lastFrame, ewmaCharsPerMs: rate, draining: draining || time - lastArrival >= STREAM_PACER_DRAIN_MS });
    lastFrame = time;
    show(target.slice(0, aroundFormulas(advanceGraphemes(target, visible.length, n), time)));
    if (visible !== target && !isTired(time)) frame = request(tick);
  }
  visible = target.slice(0, aroundFormulas(target.length, lastFrame));
  return {
    setTarget(text, finish = false) {
      const time = now();
      if (!text.startsWith(target)) { stop(); show(""); rate = STREAM_PACER_MIN_CHARS_PER_MS; }
      if (text.length > target.length && target && time > lastArrival) rate = 0.8 * rate + 0.2 * (text.length - target.length) / (time - lastArrival);
      lastArrival = time;
      target = text;
      draining = finish;
      if (!text || hidden()) return flush();
      if (reduced()) { stop(); return tick(time); }
      if (target !== visible && frame === undefined) { lastFrame = time; frame = request(tick); }
    },
    currentText: () => visible,
    flush,
    reset() { target = ""; flush(); },
    dispose: stop,
  };
}
