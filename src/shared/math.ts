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

// A formula holds no backtick.
const TOKEN = /\\[^\n]|\$+|`|\n[ \t>]*(?=\n)/g;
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

/** A word before any sign, as in `$5, then`, or an amount in a table or for a unit, such as `$5 |` and `$5/month`. */
const PLAIN = /^[^\\^_=+<>{]*\s\(?[A-Za-z]{2}|^\d[\d.,]*\w?(?:\s*\||\/[A-Za-z]{2})/;
const TWO_WORDS = /(?:\s\(?[A-Za-z]{2,}){2}/;

/** Whether text after an opening mark still looks like a common formula in one line, so that a reply can hold it back until it ends. Once it does not, more text never changes that. */
function isWorthWait(opening: Opening, body: string): boolean {
  if (body.length > MATH_WAIT_CHARS || body.includes("\n")) return false;
  if (opening[0] === "$" && PLAIN.test(body)) return false;
  // Words in braces belong to a formula, as in `\text{if x is even}`.
  const bare = body.replace(/\{[^{}]*\}?/g, "{}");
  return !CJK.test(bare) && !TWO_WORDS.test(bare);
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
    if (token === opening || token === "`") return null;
    if (token[0] === "\n" && !isBlock) return null;
    if (token[0] === "$" && (opening === "$" || token.length > 1)) return null;
  }
  return (isBlock ? source.length - from <= MATH_MAX_CHARS : isWorthWait(opening, source.slice(from))) ? "open" : null;
}

/** The formula that takes whole lines and starts at `at`, where a block of Markdown starts. It is "open" when the text ends before the formula, or its opening mark, does. */
export function mathBlockAt(source: string, at: number): MathSpan | "open" | null {
  if (at === source.length - 1) return "open";
  const opening = openingAt(source, at);
  return opening === "$$" || opening === "\\[" ? scan(source, at, opening, true) : null;
}

/** The formula in a paragraph that starts at `at`. It is "open" while the text ends before it does and it is worth the wait. */
export function mathInlineAt(source: string, at: number): MathSpan | "open" | null {
  if (source[at] === "\\" && at === source.length - 1) return "open";
  const opening = openingAt(source, at);
  return opening && scan(source, at, opening, false);
}
