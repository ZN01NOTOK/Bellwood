import { MAY_HOLD_MATH, readMarkdown } from "../shared/read-markdown.ts";
import { heldFrom, splitMarkdownBlocks } from "./streaming-markdown.ts";
import { isMathReady, loadMath } from "./ui/formula.tsx";

export interface FormulasAhead {
  readonly formulas: readonly { readonly start: number; readonly end: number }[];
  /** Where a formula starts that cannot be drawn yet, or Infinity. */
  readonly wait: number;
}

/** Finds the formulas that a growing text is about to show. It reads whole blocks only once. */
export function createFormulaLookout(): (text: string, shown: number) => FormulasAhead | null {
  let done = "";
  let known = "";
  let ahead: FormulasAhead | null = null;
  function read(text: string, shown: number): FormulasAhead | null {
    if (!MAY_HOLD_MATH.test(text.slice(shown))) return null;
    if (!text.startsWith(done)) done = "";
    done += splitMarkdownBlocks(text.slice(done.length, shown)).frozen.join("");
    const rest = text.slice(done.length);
    const { formulas, open, wait } = readMarkdown(rest);
    const block = heldFrom(rest, open);
    const held = Math.min(wait, block < rest.length ? block : Infinity);
    return { formulas: formulas.map(({ start, end }) => ({ start: start + done.length, end: end + done.length })), wait: held + done.length };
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
