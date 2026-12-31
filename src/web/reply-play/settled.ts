import { readMath } from "../../shared/remark-math.ts";
import { isChartLanguage } from "../charts/registry.ts";
import { REPLY_PLAY } from "../limits.ts";
import { heldFrom, maskFormulas, splitMarkdownBlocks } from "../streaming-markdown.ts";

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*(\S*)/;

/** Where the last block starts, and the fence that is still open in it. */
function lastBlock(text: string): { start: number; fence: { mark: string; language: string } | null } {
  let start = 0;
  let at = 0;
  let fence: { mark: string; language: string } | null = null;
  for (const [line] of text.matchAll(/[^\n]*\n/g)) {
    const found = FENCE.exec(line);
    if (fence === null && found) {
      fence = { mark: found[1]!, language: found[2]! };
      start = at;
    } else if (fence !== null && found && found[1]!.startsWith(fence.mark) && line.trim() === found[1]) {
      fence = null;
      start = at + line.length;
    } else if (fence === null && line.trim() === "") start = at + line.length;
    at += line.length;
  }
  if (fence === null) {
    const found = FENCE.exec(text.slice(at));
    if (found) return { start: at, fence: { mark: found[1]!, language: found[2]! } };
  }
  return { start, fence };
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
  const { start, fence } = lastBlock(text);
  const tail = text.slice(start);
  const lineStart = text.lastIndexOf("\n") + 1;
  if (fence !== null) {
    const lines = tail.split("\n").length - 1;
    return isChartLanguage(fence.language) || lines < 2 ? start : lineStart;
  }
  const { formulas, open: openFormula } = readMath(text);
  const last = formulas.at(-1);
  // Words after its closing mark would put a standalone formula into their sentence.
  const isLastOpen = last?.place === "block" && last.end === text.length;
  const held = heldFrom(text, isLastOpen ? text.lastIndexOf("\n", last.start - 1) + 1 : openFormula);
  if (held < text.length) return held;
  const masked = maskFormulas(text, formulas).slice(start);
  const table = /^[ \t]*\|/m.exec(masked);
  if (table) {
    const rows = tail.slice(table.index).split("\n").length - 1;
    return rows >= REPLY_PLAY.tableLinesFirst ? lineStart : start + table.index;
  }
  let end = masked.length;
  if (/^\s*(?:[-+*>#=|]+|\d+[.)]?)?\s*$/.test(text.slice(lineStart))) end = lineStart - start;
  const settled = masked.slice(0, end).replace(/(?:[A-Za-z0-9_./:#?=&%@+\-*`~[\]!\\$^{}()\ud800-\udfff]|\u200d|\ufe0f)+$/, "");
  const open = openMark(settled);
  return start + (open < 0 ? settled.length : open);
}

/** settledLength for a reply that grows. It reads whole blocks only once. */
export function createSettledLength(): (text: string) => number {
  let done = "";
  return (text) => {
    if (!text.startsWith(done)) done = "";
    done += splitMarkdownBlocks(text.slice(done.length)).frozen.join("");
    return done.length + settledLength(text.slice(done.length));
  };
}
