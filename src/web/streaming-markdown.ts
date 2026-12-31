import { mathBlockInLine, mathIn } from "../shared/math.ts";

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

/** The fence that is open after a line, or an empty text. */
function fenceAfter(line: string, fence: string): string {
  const marker = fenceOf(line);
  if (!fence) return marker ?? "";
  return marker?.startsWith(fence) && line.trim() === marker ? "" : fence;
}

export function splitMarkdownBlocks(source: string): MarkdownBlockSplit {
  const frozen: string[] = [];
  let start = 0;
  let cursor = 0;
  let fence = "";
  let mathEnd = 0;
  for (const match of source.matchAll(/[^\n]*\n/g)) {
    const line = match[0];
    if (!fence && cursor >= mathEnd) {
      const math = mathBlockInLine(source, cursor);
      if (math) mathEnd = math === "open" ? source.length : math.end;
    }
    cursor += line.length;
    if (cursor <= mathEnd) continue;
    fence = fenceAfter(line, fence);
    if (!fence && line.trim() === "" && cursor > start + line.length) {
      const block = source.slice(start, cursor);
      if (LIST_OR_INDENTED_CODE.test(block) && POSSIBLE_CONTINUATION.test(source.slice(cursor))) continue;
      frozen.push(block);
      start = cursor;
    }
  }
  return { frozen, tail: source.slice(start) };
}

/** Hides the formulas of a text, so that their signs do not read as marks of Markdown. The text ends where a formula starts that is still being written, at `open`. */
export function maskMath(text: string): { masked: string; open: number } {
  const { found, open } = mathIn(text);
  const end = open < 0 ? text.length : open;
  let masked = "";
  let at = 0;
  for (const formula of found) {
    if (formula.start > end) break;
    masked += text.slice(at, formula.start) + ".".repeat(formula.end - formula.start);
    at = formula.end;
  }
  return { masked: masked + text.slice(at, end), open };
}

export function stabilizeStreamingTail(tail: string): string {
  let fence = "";
  let codeEnd = 0;
  let at = 0;
  for (const [line] of tail.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const before = fence;
    fence = fenceAfter(line, fence);
    at += line.length;
    if (before && !fence) codeEnd = at;
  }
  if (fence) return tail;
  return tail.slice(0, codeEnd) + stabilizeText(tail.slice(codeEnd));
}

function stabilizeText(tail: string): string {
  const { masked, open } = maskMath(tail);
  if (open >= 0) tail = tail.slice(0, open);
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
