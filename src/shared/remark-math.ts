import { markdownParser } from "./markdown.ts";
import { mathBlockAt, mathInlineAt } from "./math.ts";
import type { MathPlace, MathSpan } from "./math.ts";

/** Holds the MathPlace of a formula. */
export const MATH_ATTR = "data-math";
export const MATH_TEX_ATTR = "data-tex";
/** Holds on the root where a standalone formula starts that has not ended yet. */
export const MATH_OPEN = "mathOpen";
/** Holds on the root where the first formula in a paragraph starts that the next characters may still end or change. */
export const MATH_WAIT = "mathWait";

type Code = number | null;
type State = (code: Code) => State | undefined;
interface Effects {
  enter(type: string): void;
  exit(type: string): void;
  consume(code: Code): void;
  attempt(construct: Construct, ok: State, nok: State): State;
}
interface TokenizeContext {
  interrupt?: boolean;
  parser: { lazy: Record<number, boolean> };
  now(): { offset: number; line: number };
}
interface Construct {
  name?: string;
  add?: "after";
  concrete?: boolean;
  partial?: boolean;
  previous?(code: Code): boolean;
  tokenize(this: TokenizeContext, effects: Effects, ok: State, nok: State): State;
}
interface CompileContext {
  enter(node: object, token: object): void;
  exit(token: object): void;
  sliceSerialize(token: object): string;
  stack: { value?: string; data?: object }[];
}
interface Node { type: string; value?: string; data?: object; children?: Node[]; position?: { start: { offset: number }; end: { offset: number } } }
type Parse = (doc: string, file: unknown) => Node;
interface Processor {
  parser?: Parse;
  data(): { micromarkExtensions?: object[]; fromMarkdownExtensions?: object[] };
}

const DOLLAR = 36;
const BACKSLASH = 92;
const BACKTICK = 96;
/** The rest of the width of a tab, which has no place of its own in the source. */
const VIRTUAL_SPACE = -1;
const isLineEnding = (code: Code) => code !== null && code < -2;

/** Goes to the next line, unless that line belongs to no container that holds the formula. */
const NEXT_LINE: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    return (code) => {
      effects.enter("lineEnding");
      effects.consume(code);
      effects.exit("lineEnding");
      return (next) => {
        const { lazy: outside } = this.parser;
        return (outside[this.now().line] ? nok : ok)(next);
      };
    };
  },
};
const LINE_ENDING: Construct = { ...NEXT_LINE, tokenize: (effects, ok) => (code) => {
  effects.enter("lineEnding");
  effects.consume(code);
  effects.exit("lineEnding");
  return ok;
} };

function construct(type: "mathBlock" | "mathInline", spanAt: (at: number) => MathSpan | null): Construct {
  const isBlock = type === "mathBlock";
  return {
    name: type,
    // Lists and quotes cannot start inside of a formula.
    concrete: isBlock,
    tokenize(effects, ok, nok) {
      const span = spanAt(this.now().offset);
      if (span === null) return nok;
      if (isBlock && this.interrupt) return ok;
      const { end } = span;
      const line: State = (code) => {
        if (this.now().offset >= end && code !== VIRTUAL_SPACE) {
          effects.exit(type);
          return ok(code);
        }
        // A list, a quote or a table cell ended first.
        if (code === null) return nok(code);
        if (isLineEnding(code)) return effects.attempt(isBlock ? NEXT_LINE : LINE_ENDING, line, nok)(code);
        effects.enter("mathData");
        return data(code);
      };
      const data: State = (code) => {
        if (code === null || isLineEnding(code) || (this.now().offset >= end && code !== VIRTUAL_SPACE)) {
          effects.exit("mathData");
          return line(code);
        }
        effects.consume(code);
        return data;
      };
      return (code) => {
        effects.enter(type);
        return line(code);
      };
    },
  };
}

function enter(this: CompileContext, token: object) {
  this.enter({ type: "math", value: "" }, token);
}

const exit = (isBlock: boolean) => function exitMath(this: CompileContext, token: object) {
  const node = this.stack.at(-1)!;
  const raw = this.sliceSerialize(token).trim();
  const size = raw.startsWith("$") && raw[1] !== "$" ? 1 : 2;
  const place: MathPlace = isBlock ? "block" : size === 1 || raw.startsWith("\\(") ? "inline" : "display";
  node.value = raw;
  node.data = { hName: "math", hProperties: { [MATH_ATTR]: place, [MATH_TEX_ATTR]: raw.slice(size, -size).trim() }, hChildren: [{ type: "text", value: raw }] };
  this.exit(token);
};

/** Reads `$…$`, `$$…$$`, `\(…\)` and `\[…\]` as formulas. What ends a formula depends on text that the tokenizer has not seen, so it asks the source. */
export function remarkMath(this: unknown): void {
  const processor = this as Processor;
  const data = processor.data();
  const parse = processor.parser!;
  let source = "";
  let open = -1;
  let wait = -1;
  let tick = -1;
  processor.parser = (doc, file) => {
    // The parser drops a byte order mark without counting it.
    source = doc.startsWith("\ufeff") ? doc.slice(1) : doc;
    open = wait = tick = -1;
    try {
      const tree = parse(source, file);
      if (open >= 0) tree.data = { ...tree.data, [MATH_OPEN]: open };
      if (wait >= 0) tree.data = { ...tree.data, [MATH_WAIT]: wait };
      return tree;
    } finally {
      source = "";
    }
  };
  const block = construct("mathBlock", (at) => {
    const span = mathBlockAt(source, at);
    if (span !== "open") return span;
    if (open < 0) open = at;
    return null;
  });
  const isInOpenCode = (at: number) => tick >= 0 && tick < at && !/\n[ \t>]*\r?\n/.test(source.slice(tick, at));
  const inline = construct("mathInline", (at) => {
    const span = mathInlineAt(source, at);
    // A digit or a letter after a closing dollar sign, also behind a dot, can still turn the formula into text.
    const isUndecided = span === "open" ? !isInOpenCode(at) : (span !== null && source[span.end - 1] === "$" && /^\.?$/.test(source.slice(span.end)));
    if (isUndecided && wait < 0) wait = at;
    return span === "open" ? null : span;
  });
  // The parser comes here only for a backtick that starts no code, or none so far.
  const backtick: Construct = { add: "after", previous: (code) => code !== BACKTICK, tokenize(_, __, nok) {
    tick = this.now().offset;
    return nok;
  } };
  (data.micromarkExtensions ??= []).push({ flow: { [DOLLAR]: block, [BACKSLASH]: block }, text: { [DOLLAR]: inline, [BACKSLASH]: inline, [BACKTICK]: backtick } });
  (data.fromMarkdownExtensions ??= []).push({ enter: { mathBlock: enter, mathInline: enter }, exit: { mathBlock: exit(true), mathInline: exit(false) } });
}

export const mathParser = markdownParser().use(remarkMath);
