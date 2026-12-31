import { readMarkdown } from "../../shared/read-markdown.ts";
import { isChartLanguage } from "../charts/registry.ts";
import { REPLY_PLAY } from "../limits.ts";
import { heldFrom, maskFormulas, splitMarkdownBlocks } from "../streaming-markdown.ts";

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
  const { formulas: all, fences, open: openFormula, wait } = readMarkdown(text);
  let lineStart = text.lastIndexOf("\n") + 1;
  const fence = fences.at(-1);
  if (fence?.end === Infinity) {
    const lines = text.slice(fence.start).split("\n").length - 1;
    return isChartLanguage(fence.language) || lines < 2 ? fence.start : lineStart;
  }
  const last = all.at(-1);
  // Words after its closing mark would put a standalone formula into their sentence.
  const isLastOpen = last?.place === "block" && last.end === text.length;
  const held = heldFrom(text, isLastOpen ? text.lastIndexOf("\n", last.start - 1) + 1 : openFormula);
  if (held < text.length) return held;
  text = text.slice(0, wait);
  lineStart = text.lastIndexOf("\n") + 1;
  const formulas = all.filter(({ end }) => end <= text.length);
  // The last block starts after a block of code or an empty line.
  const codeEnd = fence ? text.indexOf("\n", fence.end) + 1 : 0;
  const blank = [...text.slice(codeEnd).matchAll(/^[^\S\n]*\n/gm)].at(-1);
  const start = codeEnd + (blank ? blank.index + blank[0].length : 0);
  const masked = maskFormulas(text, formulas).slice(start);
  const table = /^[ \t]*\|/m.exec(masked);
  if (table) {
    const rows = masked.slice(table.index).split("\n").length - 1;
    return rows >= REPLY_PLAY.tableLinesFirst ? lineStart : start + table.index;
  }
  let end = masked.length;
  if (/^\s*(?:[-+*>#=|]+|\d+[.)]?)?\s*$/.test(text.slice(lineStart))) end = lineStart - start;
  const settled = masked.slice(0, end).replace(/(?:[A-Za-z0-9_./:#?=&%@+\-*`~[\]!\\\ud800-\udfff]|\u200d|\ufe0f)+$/, "");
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
