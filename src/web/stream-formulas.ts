import { MAY_HOLD_MATH, readMarkdown } from "../shared/read-markdown.ts";
import type { Formula } from "../shared/read-markdown.ts";
import { heldFrom, splitMarkdownBlocks, sureLength } from "./streaming-markdown.ts";
import { isMathReady, loadMath } from "./ui/formula.tsx";

export interface FormulasAhead {
  /** The formulas that no further text can change. */
  readonly formulas: readonly Formula[];
  /** Where a formula starts that cannot be drawn yet, or Infinity. */
  readonly wait: number;
  /** How much of the text up to `end` shows no formula that the text does not have. */
  readonly sureEnd: (end: number) => number;
}

/** Finds the formulas that a growing text is about to show. It reads whole blocks only once. */
export function createFormulaLookout(): (text: string, shown: number) => FormulasAhead | null {
  let done = "";
  let known = "";
  let ahead: FormulasAhead | null = null;
  function read(text: string, shown: number): FormulasAhead | null {
    if (!text.startsWith(done)) done = "";
    if (!MAY_HOLD_MATH.test(text.slice(done.length))) return null;
    done += splitMarkdownBlocks(text.slice(done.length, shown)).frozen.join("");
    const start = done.length;
    const rest = text.slice(start);
    const { formulas, open, wait } = readMarkdown(rest);
    const block = heldFrom(rest, open);
    const sure = formulas.filter(({ end }) => end <= wait);
    return {
      formulas: sure.map((formula) => ({ ...formula, start: formula.start + start, end: formula.end + start })),
      wait: Math.min(wait, block < rest.length ? block : Infinity) + start,
      sureEnd: (end) => sureLength(rest.slice(0, end - start), sure) + start,
    };
  }
  return (text, shown) => {
    if (text !== known) {
      known = text;
      ahead = read(text, shown);
    }
    if (!ahead) return null;
    const next = ahead.formulas.find(({ start }) => start >= shown)?.start ?? Infinity;
    if (next < Infinity || ahead.wait < Infinity) loadMath();
    return isMathReady() ? ahead : { ...ahead, wait: Math.min(ahead.wait, next) };
  };
}
