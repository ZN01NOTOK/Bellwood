import { MATH_MAX_CHARS, MATH_WAIT_CHARS } from "./limits.ts";

/** A formula in text. `end` is the offset after its closing mark. */
export interface MathSpan {
  end: number;
  tex: string;
  /** Alone on its lines, set large in the line, or as part of the sentence. */
  place: MathPlace;
}
export type MathPlace = "block" | "display" | "inline";

const CLOSING = { $: "$", $$: "$$", "\\(": "\\)", "\\[": "\\]" } as const;
type Opening = keyof typeof CLOSING;

// A formula holds no backtick, and NUL stands for code that was taken out.
const TOKEN = /\\[^\n]|\$+|[`\0]|\n[ \t>]*(?=\n)/g;
const LINE_START = /^[ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*$/;
const CJK = /[\u3000-\u303f\u3040-\u30ff\u4e00-\u9fff\uff00-\uffef]/;
const SIGN = /[\\^_=+<>]/;
const WORDS = /\s\(?[A-Za-z]{2,}|[A-Za-z]{2,}\s/;

function openingAt(source: string, at: number): Opening | null {
  if (source[at] === "\\") {
    const mark = source.slice(at, at + 2);
    return mark === "\\(" || mark === "\\[" ? mark : null;
  }
  if (source[at] !== "$" || source[at - 1] === "$") return null;
  if (source[at + 1] !== "$") return "$";
  return source[at + 2] === "$" ? null : "$$";
}

/** Words between two amounts or variables, such as `$100 (about HK$ 780)`. */
const isProse = (body: string) => !SIGN.test(body) && (CJK.test(body) || (!/[*/|]/.test(body) && WORDS.test(body)));

const canOpenDollar = (source: string, at: number) => !/\w/.test(source[at - 1] ?? "") && !/[\s@#?!"']/.test(source[at + 1] ?? "");

function canCloseDollar(source: string, from: number, at: number): boolean {
  const body = source.slice(from, at);
  const rest = source.slice(at + 1, at + 3);
  if (/\s$/.test(body) || /^\d/.test(rest)) return false;
  if (!/^(?:[A-Za-z_{(]|\.[A-Za-z])/.test(rest)) return true;
  // `$n$th` ends a formula in front of a word. `$HOME/$USER`, `$HOME$PATH` and `${A}${B}` do not.
  return /[\w)}\]'!|]$/.test(body) && !/^[A-Za-z_]\w+$/.test(body) && rest[0] !== body[0];
}

const isBlank = (body: string) => !/\S/.test(body);

function scan(source: string, at: number, opening: Opening, isBlock: boolean): MathSpan | "open" | null {
  const from = at + opening.length;
  if (opening === "$" && !canOpenDollar(source, at)) return null;
  const closing = CLOSING[opening];
  const accept = (to: number): MathSpan | null => {
    const body = source.slice(from, to);
    if (isBlank(body) || (opening[0] === "$" && isProse(body))) return null;
    if (opening === "$" && !canCloseDollar(source, from, to)) return null;
    const end = to + closing.length;
    if (!isBlock) return { end, tex: body.trim(), place: closing === "$" || closing === "\\)" ? "inline" : "display" };
    const blank = /^[ \t]*(?=\r?\n|$)/.exec(source.slice(end, source.indexOf("\n", end) + 1 || undefined));
    return blank && { end: end + blank[0].length, tex: body.trim(), place: "block" };
  };
  TOKEN.lastIndex = from;
  for (let match = TOKEN.exec(source); match; match = TOKEN.exec(source)) {
    const [token] = match;
    if (match.index - from > MATH_MAX_CHARS) return null;
    if (token === closing) return accept(match.index);
    // Stopping at a second opening mark also keeps a long run of unclosed ones linear.
    if (token === opening || token === "`" || token === "\0") return null;
    if (token[0] === "\n" && !isBlock) return null;
    if (token[0] === "$" && (opening === "$" || token.length > 1)) return null;
    // A single dollar sign in front of another formula is an amount of money.
    if (opening === "$" && (token === "\\(" || token === "\\[")) return null;
  }
  const rest = source.slice(from, from + MATH_MAX_CHARS + 1);
  if (rest.length > MATH_MAX_CHARS) return null;
  // Words in front of the first sign have been shown already, so a later sign does not take them back.
  if (opening === "$" && (rest.length > MATH_WAIT_CHARS || isProse(rest.split(SIGN, 1)[0]!))) return null;
  // The first line after `$$` is whole, and it only says something about the shell.
  if (opening === "$$" && rest.includes("\n") && isProse(rest.slice(0, rest.indexOf("\n")))) return null;
  return "open";
}

/** The formula that takes whole lines and starts at `at`, where a block of Markdown starts. */
export function mathBlockAt(source: string, at: number): MathSpan | "open" | null {
  const opening = openingAt(source, at);
  return opening === "$$" || opening === "\\[" ? scan(source, at, opening, true) : null;
}

/** The formula in a paragraph that starts at `at`. It is "open" when the text ends before the formula does. */
export function mathInlineAt(source: string, at: number): MathSpan | "open" | null {
  const opening = openingAt(source, at);
  return opening && scan(source, at, opening, false);
}

const isLineStart = (source: string, at: number) => LINE_START.test(source.slice(source.lastIndexOf("\n", at - 1) + 1, at));

const mathAt = (source: string, at: number) => (isLineStart(source, at) ? mathBlockAt(source, at) : null) ?? mathInlineAt(source, at);

/** The formula that takes whole lines and starts in the line at `lineStart`. */
export function mathBlockInLine(source: string, lineStart: number): MathSpan | "open" | null {
  const lead = /^[ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*/.exec(source.slice(lineStart, source.indexOf("\n", lineStart) + 1 || undefined))![0];
  return mathBlockAt(source, lineStart + lead.length);
}

export interface MathPiece extends MathSpan { start: number }

/** The formulas of a text outside of its code, and where the first one starts that may still end in text to come, or -1. */
export function mathIn(source: string): { found: MathPiece[]; open: number } {
  const found: MathPiece[] = [];
  let open = -1;
  const marks = /\\(?:[^\n]|$)|\$+|`+/g;
  for (let match = marks.exec(source); match; match = marks.exec(source)) {
    const [token] = match;
    if (token[0] === "`") {
      const close = new RegExp(`(?<!\`)${token}(?!\`)`, "g");
      close.lastIndex = marks.lastIndex;
      // The code goes on to the end.
      if (!close.exec(source)) break;
      marks.lastIndex = close.lastIndex;
      continue;
    }
    // A last backslash may be half of an opening mark.
    const span = token === "\\" ? "open" : mathAt(source, match.index);
    if (span === "open" && open < 0) open = match.index;
    if (span === "open" || span === null) continue;
    found.push({ start: match.index, ...span });
    marks.lastIndex = span.end;
  }
  return { found, open };
}

/** Replaces every formula. */
export function replaceMath(source: string, replace: (piece: MathPiece, raw: string) => string): string {
  let out = "";
  let at = 0;
  for (const piece of mathIn(source).found) {
    out += source.slice(at, piece.start) + replace(piece, source.slice(piece.start, piece.end));
    at = piece.end;
  }
  return out + source.slice(at);
}
