import { formulasIn, readMarkdown } from "../shared/read-markdown.ts";
import type { Formula } from "../shared/read-markdown.ts";

export interface MarkdownBlockSplit {
  readonly frozen: readonly string[];
  readonly tail: string;
}

export interface CodeHighlightRefreshInput {
  readonly nowMs: number;
  readonly lastRunAtMs: number;
  readonly throttleMs: number;
  readonly pendingTimer: boolean;
}

export type CodeHighlightRefreshPlan =
  | { readonly action: "run_now" }
  | { readonly action: "schedule"; readonly delayMs: number }
  | { readonly action: "keep_pending" };

const LIST_OR_INDENTED_CODE = /^(?: {0,3}(?:[-+*]|\d+[.)])\s| {4}|\t)/;
const POSSIBLE_CONTINUATION = /^(?:\s|$|(?:[-+*]|\d+[.)])(?:\s|$)|\d+$)/;

export function splitMarkdownBlocks(source: string): MarkdownBlockSplit {
  const frozen: string[] = [];
  const { formulas, fences, open } = readMarkdown(source);
  const wholes = [...formulas, ...fences];
  const isInside = (at: number) => (open >= 0 && at > open) || wholes.some(({ start, end }) => start < at && at < end);
  let start = 0;
  let cursor = 0;
  for (const match of source.matchAll(/[^\n]*\n/g)) {
    const line = match[0];
    cursor += line.length;
    if (line.trim() === "" && cursor > start + line.length && !isInside(cursor)) {
      const block = source.slice(start, cursor);
      if (LIST_OR_INDENTED_CODE.test(block) && POSSIBLE_CONTINUATION.test(source.slice(cursor))) continue;
      frozen.push(block);
      start = cursor;
    }
  }
  return { frozen, tail: source.slice(start) };
}

/** Hides formulas, so that their signs do not read as marks of Markdown. */
export function maskFormulas(text: string, formulas: readonly Formula[]): string {
  let masked = "";
  for (const { start, end } of formulas) masked += text.slice(masked.length, start) + "\ufffc".repeat(end - start);
  return masked + text.slice(masked.length);
}

/** Where a standalone formula starts that is still being written, or the end. An empty line shows it as it was written, so one that never ends holds back no more than its paragraph. */
export function heldFrom(text: string, open: number): number {
  return open < 0 || /\n[ \t>]*\r?\n/.test(text.slice(open)) ? text.length : open;
}

/**
 * How much of a part of a text can show without a formula that the text does not have. The page reads only the part, and what follows a closing mark decides what it closes: `$A$` is a formula, `$A$B` is not.
 */
export function sureLength(part: string, formulas: readonly Formula[]): number {
  while (/(?:\$\.?|\\\])[ \t]*$/.test(part)) {
    const stray = formulasIn(part).find((a) => !formulas.some((b) => a.start === b.start && a.end === b.end && a.place === b.place));
    if (!stray) break;
    part = part.slice(0, stray.start);
  }
  return part.length;
}

export function stabilizeStreamingTail(tail: string): string {
  const { formulas, fences, open } = readMarkdown(tail);
  const end = heldFrom(tail, open);
  const masked = maskFormulas(tail, formulas).slice(0, end);
  tail = tail.slice(0, end);
  if (fences.length > 0) return tail;
  const stack: string[] = [];
  for (const match of masked.matchAll(/\\.|`+|\*\*|~~|__/g)) {
    const token = match[0];
    if (token === stack.at(-1)) stack.pop();
    else if (!token.startsWith("\\") && !stack.at(-1)?.startsWith("`")) stack.push(token);
  }
  if (!stack.at(-1)?.startsWith("`")) tail = tail.replace(/!?\[([^\]\n]*)\]\([^()\n]*$/, "$1");
  return tail + stack.reverse().join("");
}

export function planCodeHighlightRefresh(input: CodeHighlightRefreshInput): CodeHighlightRefreshPlan {
  if (input.pendingTimer) return { action: "keep_pending" };
  const delayMs = input.lastRunAtMs + input.throttleMs - input.nowMs;
  return delayMs <= 0 ? { action: "run_now" } : { action: "schedule", delayMs };
}
