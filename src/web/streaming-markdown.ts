import { readMath } from "../shared/remark-math.ts";
import type { Formula } from "../shared/remark-math.ts";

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

function fenceOf(line: string): string | undefined {
  return /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
}

export function splitMarkdownBlocks(source: string): MarkdownBlockSplit {
  const frozen: string[] = [];
  const { formulas, open } = readMath(source);
  const isInFormula = (at: number) => (open >= 0 && at > open) || formulas.some(({ start, end }) => start < at && at < end);
  let start = 0;
  let cursor = 0;
  let fence = "";
  for (const match of source.matchAll(/[^\n]*\n/g)) {
    const line = match[0];
    cursor += line.length;
    const marker = fenceOf(line);
    if (marker && !fence) fence = marker;
    else if (marker && marker.startsWith(fence) && line.trim() === marker) fence = "";
    if (!fence && line.trim() === "" && cursor > start + line.length && !isInFormula(cursor)) {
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

export function stabilizeStreamingTail(tail: string): string {
  const { formulas, open } = readMath(tail);
  const end = heldFrom(tail, open);
  const masked = maskFormulas(tail, formulas).slice(0, end);
  tail = tail.slice(0, end);
  if (/^ {0,3}(`{3,}|~{3,})/m.test(tail)) return tail;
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
