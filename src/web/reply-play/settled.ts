import { mathBlockInLine } from "../../shared/math.ts";
import { isChartLanguage } from "../charts/registry.ts";
import { REPLY_PLAY } from "../limits.ts";
import { maskMath } from "../streaming-markdown.ts";

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*(\S*)/;

interface LastBlock { start: number; fence: { mark: string; language: string } | null; isMath: boolean }

/** Where the last block starts, and the fence that is still open in it or the formula that may still go on. */
function lastBlock(text: string): LastBlock {
  let start = 0;
  let at = 0;
  let mathEnd = 0;
  let fence: LastBlock["fence"] = null;
  const mathAt = (line: number) => (fence === null && line >= mathEnd ? mathBlockInLine(text, line) : null);
  for (const [line] of text.matchAll(/[^\n]*\n/g)) {
    const math = mathAt(at);
    // Words after its closing mark would put it into their sentence.
    if (math === "open" || math?.end === text.length) return { start: at, fence, isMath: true };
    if (math) start = mathEnd = text.indexOf("\n", math.end) + 1;
    const found = at < mathEnd ? null : FENCE.exec(line);
    if (fence === null && found) {
      fence = { mark: found[1]!, language: found[2]! };
      start = at;
    } else if (fence !== null && found && found[1]!.startsWith(fence.mark) && line.trim() === found[1]) {
      fence = null;
      start = at + line.length;
    } else if (fence === null && at >= mathEnd && line.trim() === "") start = at + line.length;
    at += line.length;
  }
  if (fence === null) {
    const found = FENCE.exec(text.slice(at));
    if (found) return { start: at, fence: { mark: found[1]!, language: found[2]! }, isMath: false };
  }
  return mathAt(at) ? { start: at, fence, isMath: true } : { start, fence, isMath: false };
}

/** The first mark in a paragraph that still waits for its other half, or -1. */
function openMark(text: string): number {
  const stack: { token: string; at: number }[] = [];
  for (const match of text.matchAll(/\\.|`+|\*\*|\*|~~|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])|\[|\]\([^)\n]*\)|\](?!\()/gu)) {
    const token = match[0];
    const at = match.index;
    const top = stack.at(-1);
    if (token.startsWith("\\") || (top?.token.startsWith("`") && token !== top.token)) continue;
    if (token.startsWith("]")) {
      const i = stack.findLastIndex((open) => open.token === "[");
      if (i >= 0) stack.length = i;
      continue;
    }
    if (token === "*" && /(?:^|\n)\s*$/.test(text.slice(0, at)) && /\s/.test(text[at + 1] ?? " ")) continue;
    const i = token === "[" ? -1 : stack.findLastIndex((open) => open.token === token);
    if (i >= 0) stack.length = i;
    else if (/\S/.test(text[at + token.length] ?? " ")) stack.push({ token, at });
  }
  return stack[0]?.at ?? -1;
}

/**
 * How much of an unfinished reply can be drawn so that nothing in it changes when the rest arrives.
 * Words, marks, links, lines of code and small tables wait until they are whole.
 */
export function settledLength(text: string): number {
  const { start, fence, isMath } = lastBlock(text);
  if (isMath) return start;
  const tail = text.slice(start);
  const lineStart = text.lastIndexOf("\n") + 1;
  if (fence !== null) {
    const lines = tail.split("\n").length - 1;
    return isChartLanguage(fence.language) || lines < 2 ? start : lineStart;
  }
  const table = /^[ \t]*\|/m.exec(tail);
  if (table) {
    const rows = tail.slice(table.index).split("\n").length - 1;
    return rows >= REPLY_PLAY.tableLinesFirst ? lineStart : start + table.index;
  }
  let end = text.length;
  if (/^\s*(?:[-+*>#=|]+|\d+[.)]?)?\s*$/.test(text.slice(lineStart))) end = lineStart;
  end = start + text.slice(start, end).replace(/(?:[A-Za-z0-9_./:#?=&%@+\-*`~[\]!\\\ud800-\udfff]|\u200d|\ufe0f)+$/, "").length;
  // A digit after its second dollar sign would make it an amount of money.
  if (text[end - 1] === "$" && end === text.length) end--;
  const { masked, open: math } = maskMath(text.slice(start, end));
  const open = openMark(masked);
  if (open >= 0) return start + open;
  return math < 0 ? end : start + math;
}
