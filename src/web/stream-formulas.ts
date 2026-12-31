import { MAY_HOLD_MATH, readMarkdown } from "../shared/read-markdown.ts";
import { cutAt, heldFrom, splitMarkdownBlocks } from "./streaming-markdown.ts";
import { isMathReady, loadMath } from "./ui/formula.tsx";

export interface FormulasAhead {
  /** Where a formula starts that cannot be drawn yet, or Infinity. */
  readonly wait: number;
  /** Where the text can stop near `from`, but not after `limit`. */
  readonly stopAt: (from: number, limit: number) => number;
}

/** Finds the formulas that a growing text is about to show. It reads whole blocks only once. */
export function createFormulaLookout(): (text: string, shown: number) => FormulasAhead | null {
  let done = "";
  let known = "";
  let starts: readonly number[] = [];
  let ahead: FormulasAhead | null = null;
  function look(text: string, shown: number): FormulasAhead | null {
    if (!text.startsWith(done)) done = "";
    if (!MAY_HOLD_MATH.test(text.slice(done.length))) return null;
    done += splitMarkdownBlocks(text.slice(done.length, shown)).frozen.join("");
    const before = done.length;
    const rest = text.slice(before);
    const read = readMarkdown(rest);
    const block = heldFrom(rest, read.open);
    starts = read.formulas.map(({ start }) => start + before);
    return {
      wait: Math.min(read.wait, block < rest.length ? block : Infinity) + before,
      stopAt: (from, limit) => cutAt(rest, read, from - before, limit - before) + before,
    };
  }
  return (text, shown) => {
    if (text !== known) {
      known = text;
      ahead = look(text, shown);
    }
    if (!ahead) return null;
    const next = starts.find((start) => start >= shown) ?? Infinity;
    if (next < Infinity || ahead.wait < Infinity) loadMath();
    return isMathReady() ? ahead : { ...ahead, wait: Math.min(ahead.wait, next) };
  };
}
