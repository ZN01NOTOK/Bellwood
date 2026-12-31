import { markdownParser } from "./markdown.ts";
import { mathBlockAt, mathInlineAt } from "./math.ts";
import type { MathPlace, MathSpan } from "./math.ts";

/** Holds the MathPlace of a formula. */
export const MATH_ATTR = "data-math";
export const MATH_TEX_ATTR = "data-tex";
const OPEN = "mathOpen";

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
  concrete?: boolean;
  partial?: boolean;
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
  processor.parser = (doc, file) => {
    // The parser drops a byte order mark without counting it.
    source = doc.startsWith("\ufeff") ? doc.slice(1) : doc;
    open = -1;
    try {
      const tree = parse(source, file);
      if (open >= 0) tree.data = { ...tree.data, [OPEN]: open };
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
  const inline = construct("mathInline", (at) => mathInlineAt(source, at));
  (data.micromarkExtensions ??= []).push({ flow: { [DOLLAR]: block, [BACKSLASH]: block }, text: { [DOLLAR]: inline, [BACKSLASH]: inline } });
  (data.fromMarkdownExtensions ??= []).push({ enter: { mathBlock: enter, mathInline: enter }, exit: { mathBlock: exit(true), mathInline: exit(false) } });
}

export const mathParser = markdownParser().use(remarkMath);

export interface Formula { start: number; end: number; raw: string; tex: string; place: MathPlace }

const MAY_HOLD_MATH = /\$|\\(?:[([]|$)/;

/**
 * The formulas of a Markdown text, and where the line starts with a standalone one that has not ended yet, or -1.
 * Only the parser knows what is code, a quote or a list, so nothing else looks for formulas.
 */
export function readMath(text: string): { formulas: Formula[]; open: number } {
  const formulas: Formula[] = [];
  if (!MAY_HOLD_MATH.test(text)) return { formulas, open: -1 };
  const tree = mathParser.parse(text) as Node;
  const visit = ({ type, value = "", data, position, children = [] }: Node) => {
    if (type === "math") {
      const { [MATH_ATTR]: place, [MATH_TEX_ATTR]: tex } = (data as { hProperties: { [MATH_ATTR]: MathPlace; [MATH_TEX_ATTR]: string } }).hProperties;
      formulas.push({ start: position!.start.offset, end: position!.end.offset, raw: value, tex, place });
    }
    children.forEach(visit);
  };
  visit(tree);
  const open = (tree.data as { [OPEN]?: number } | undefined)?.[OPEN];
  return { formulas, open: open === undefined ? -1 : text.lastIndexOf("\n", open - 1) + 1 };
}
