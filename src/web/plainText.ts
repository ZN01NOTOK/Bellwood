import { readMath } from "../shared/remark-math.ts";
import type { Formula } from "../shared/remark-math.ts";

/** Text whose formulas are known. A string in here is no formula, whatever it looks like. */
export type Words = readonly (string | Formula)[];

export const textOf = (words: Words): string => words.map((part) => (typeof part === "string" ? part : part.raw.replace(/\s+/g, " "))).join("");

/** Text as it was written, with its formulas. */
export function wordsOf(text: string): Words {
  const words: (string | Formula)[] = [];
  let at = 0;
  for (const formula of readMath(text).formulas) {
    words.push(text.slice(at, formula.start), formula);
    at = formula.end;
  }
  return [...words, text.slice(at)];
}

function plain(text: string, isByLine: boolean): Words[] {
  const kept: (string | Formula)[] = [];
  const keep = (part: string | Formula) => `\u0000${kept.push(part) - 1}\u0000`;
  const source = wordsOf(text).map((part) => (typeof part === "string" ? part : keep(part))).join("");
  return (isByLine ? source.split("\n") : [source]).map((line) => stripMarks(line, keep).split(/\u0000(\d+)\u0000/).map((part, i) => (i % 2 ? kept[Number(part)] ?? "" : part)));
}

function stripMarks(text: string, keep: (code: string) => string): string {
  return text
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*$/gm, "")
    .replace(/`+([^`]*)`+/g, (_, inner: string) => keep(inner))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^ {0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
    .replace(/\*(?=\S)([^*\n]*?\S)\*/g, "$1")
    .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** The words of each line of Markdown. */
export const plainLines = (text: string): Words[] => plain(text, true);
export const plainWords = (text: string): Words => plain(text, false)[0]!;

/** The words of Markdown. Code and formulas keep every character. */
export const stripMarkdown = (text: string): string => textOf(plainWords(text));
