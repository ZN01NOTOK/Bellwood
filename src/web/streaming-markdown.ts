import { formulasIn, readMarkdown } from "../shared/read-markdown.ts";
import type { Formula, MarkdownRead } from "../shared/read-markdown.ts";
import { advanceGraphemes } from "./stream-pacer.ts";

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

type Cuttable = Pick<MarkdownRead, "formulas" | "wait">;

/** The formula that a cut at `at` breaks: one that it runs through, or one that the part before it seems to have but the whole text does not, or not for sure. What follows a closing mark decides what it closes: `$A$` is a formula, `$A$B` is not. */
function brokenAt(text: string, { formulas, wait }: Cuttable, at: number): Formula | undefined {
  const inside = formulas.find(({ start, end }) => start < at && at < end);
  const part = text.slice(0, at);
  if (inside || !/(?:\$\.?|\\\])[ \t]*$/.test(part)) return inside;
  return formulasIn(part).find((a) => !formulas.some((b) => a.start === b.start && a.end === b.end && a.place === b.place && b.end <= wait));
}

/** Where a text can be cut without breaking a formula: the first such place from `from` up to `limit`, or else the last one before it. */
export function cutAt(text: string, read: Cuttable, from: number, limit = from): number {
  const first = Math.min(from, limit);
  for (let at = first; at <= limit;) {
    const broken = brokenAt(text, read, at);
    if (!broken) return at;
    if (at === text.length) break;
    at = at < broken.end ? broken.end : advanceGraphemes(text, at, 1);
  }
  let at = first;
  for (let broken = brokenAt(text, read, at); broken; broken = brokenAt(text, read, at)) at = broken.start;
  return at;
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
