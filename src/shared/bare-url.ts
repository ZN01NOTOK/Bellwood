import type { MdNode } from "./sent-files.ts";

/**
 * Full-width marks end a bare address, and so do the curly quotes, ellipsis and dash that Chinese shares with English.
 * The middle dot and the en dash stay out because real page addresses contain them.
 */
const FULL_WIDTH_MARK = "(?:[“”‘’…—]|(?=[\\p{P}\\p{S}\\p{Zs}])[\\u3000-\\u303f\\ufe10-\\ufe1f\\ufe30-\\ufe6f\\uff00-\\uffef])";
export const MARK = new RegExp(FULL_WIDTH_MARK, "u");
const MARKS = new RegExp(`(${FULL_WIDTH_MARK})`, "u");
const MAY_HOLD_ADDRESS = /https?:\/\/|www\./iu;

type Code = number | null;
type State = (code: Code) => State | undefined;
type Previous = (this: TokenizeContext, code: Code) => boolean;
type Try = (construct: Construct, ok: State, nok?: State) => State;
interface TokenizeContext {
  previous: Code;
}
interface Effects {
  attempt: Try;
  check: Try;
}
interface Construct {
  name?: string;
  previous?: Previous;
  tokenize: (this: TokenizeContext, effects: Effects, ok: State, nok: State) => State;
}
type ConstructMap = Record<string, Construct | Construct[]>;
interface Point { line: number; column: number; offset: number }
interface TextNode extends MdNode {
  children?: TextNode[];
  position?: { start: Point; end: Point };
}

interface Boundary { index: number; point: Point }
const boundaries = new WeakMap<TextNode, Boundary[]>();

// Record where decoded characters or omitted line prefixes change the distance to the source.
function rememberBoundary(this: { stack: TextNode[] }, token: { type: string; start: Point; end: Point }) {
  if (token.type !== "data" && token.type !== "characterReference" && token.type !== "characterEscape") return;
  const node = this.stack.at(-1)?.children?.at(-1);
  if (node?.type !== "text" || !node.position || !node.value) return;
  const index = node.value.length;
  if (token.type === "data" && token.start.line === node.position.start.line) return;
  const points = boundaries.get(node) ?? [];
  if (token.type === "data") {
    if (points.at(-1)?.point.line === token.start.line) return;
    points.push({ index: index - (token.end.offset - token.start.offset), point: token.start });
  } else points.push({ index, point: node.position.end });
  boundaries.set(node, points);
}

const decoded = new WeakMap<MdNode, number[]>();

// A decoded bracket or digit is indistinguishable from literal text once Markdown joins adjacent tokens.
function markDecoded(this: { stack: TextNode[] }) {
  const node = this.stack.at(-1);
  if (node?.type !== "text") return;
  const offsets = decoded.get(node) ?? [];
  offsets.push(node.value?.length ?? 0);
  decoded.set(node, offsets);
}

export function literalText(node: MdNode, text: string): string {
  const offsets = decoded.get(node);
  if (!offsets) return text;
  const chars = text.split("");
  for (const offset of offsets) chars[offset] = "\u0000";
  return chars.join("");
}

interface ParserData {
  micromarkExtensions?: { text?: ConstructMap }[];
  fromMarkdownExtensions?: unknown[];
}

const isMark = (code: Code) => code !== null && code > 127 && MARK.test(String.fromCharCode(code));

const SPACE = 32;
const spaceForMark = (code: Code) => (isMark(code) ? SPACE : code);

/** Shows the parser a space where a mark stands before the address and the end of the text where one stands after it. */
function endAtMark(construct: Construct): Construct {
  return {
    ...construct,
    previous(code) {
      return construct.previous?.call(this, spaceForMark(code)) ?? true;
    },
    tokenize(effects, ok, nok) {
      let actual: Code = null;
      let left = false;
      // The tokenizer itself must get the real character back, or its own checks fail.
      const real = (state: State): State => () => state(actual);
      const leave = (state: State): State => () => {
        left = true;
        return state(actual);
      };
      const part = (inner: Construct): Construct => ({
        ...inner,
        tokenize(partEffects, partOk, partNok) {
          return inner.tokenize.call(this, within(partEffects), real(partOk), real(partNok));
        },
      });
      const within = (outer: Effects): Effects => ({
        ...outer,
        attempt: (inner, ...states) => outer.attempt(part(inner), ...states),
        check: (inner, ...states) => outer.check(part(inner), ...states),
      });
      const step = (state: State): State => (code) => {
        actual = code;
        const next = state(isMark(code) ? null : code);
        return left || next === undefined ? next : step(next);
      };
      // The address rules check the character before them again when they start.
      const context = Object.create(this, { previous: { value: spaceForMark(this.previous) } }) as TokenizeContext;
      return step(construct.tokenize.call(context, within(effects), leave(ok), leave(nok)));
    },
  };
}

const bounded = (construct: Construct) =>
  construct.name === "protocolAutolink" || construct.name === "wwwAutolink" ? endAtMark(construct) : construct;

/** remark-gfm searches text the tokenizer passed over, such as after an unclosed bracket, one text node at a time. */
function splitAtMarks(node: TextNode, parents: Set<TextNode>): void {
  if (node.children === undefined || node.type === "link" || node.type === "linkReference") return;
  node.children = node.children.flatMap((child) => {
    if (child.type === "text" && child.value && (MAY_HOLD_ADDRESS.test(child.value) || child.value.includes("@"))) {
      const split = MAY_HOLD_ADDRESS.test(child.value) && MARK.test(child.value);
      const preserve = child.value.includes("[[") || child.value.includes("]]");
      if (!split && !preserve) return [child];
      const pieces = split ? child.value.split(MARKS) : [child.value];
      const parts = pieces.filter(Boolean).map(value => ({ type: "text", value }));
      if (!preserve) return parts;
      // Keep the original text and offsets together while GFM replaces its parts with links.
      parents.add(node);
      child.type = "bareUrlParts";
      child.children = parts;
      return [child];
    }
    splitAtMarks(child, parents);
    return [child];
  });
}

function restoreParts(node: TextNode): TextNode[] {
  if (node.type !== "bareUrlParts") return [node];
  const parts = node.children ?? [];
  const text = node.value ?? "";
  const points = boundaries.get(node) ?? [];
  const offsets = decoded.get(node) ?? [];
  let boundary = 0;
  let escape = 0;
  let from = 0;
  let start = node.position?.start;
  const result: TextNode[] = [];
  function append(part: TextNode, to: number) {
    if (start && node.position) {
      while (boundary < points.length && points[boundary]!.index <= to) boundary++;
      const { point, index } = points[boundary - 1] ?? { point: node.position.start, index: 0 };
      const end = to === text.length ? node.position.end : { line: point.line, column: point.column + to - index, offset: point.offset + to - index };
      part.position = { start, end };
      if (part.type === "link" && part.children?.[0]) part.children[0].position = part.position;
      start = end;
    }
    const local: number[] = [];
    while (escape < offsets.length && offsets[escape]! < to) local.push(offsets[escape++]! - from);
    if (local.length) decoded.set(part, local);
    result.push(part);
    from = to;
  }
  let cursor = 0;
  for (const part of parts) {
    if (part.type === "link") {
      if (cursor > from) append({ type: "text", value: text.slice(from, cursor) }, cursor);
      cursor += part.children?.[0]?.value?.length ?? 0;
      append(part, cursor);
    } else cursor += part.value?.length ?? 0;
  }
  if (from < text.length) append({ type: "text", value: text.slice(from) }, text.length);
  return result;
}

/** Ends bare addresses at full-width punctuation. Must run after remarkGfm, whose address rules it narrows. */
export function remarkBareUrls(this: { data: () => unknown }): void {
  const data = this.data() as ParserData;
  for (const extension of data.micromarkExtensions ?? []) {
    if (extension.text === undefined) continue;
    extension.text = Object.fromEntries(
      Object.entries(extension.text).map(([code, constructs]) => [code, Array.isArray(constructs) ? constructs.map(bounded) : bounded(constructs)]),
    );
  }
  const pending = new WeakMap<TextNode, Set<TextNode>>();
  data.fromMarkdownExtensions?.unshift({
    enter: { characterEscapeValue: markDecoded, characterReferenceValue: markDecoded },
    afterExit: rememberBoundary,
    transforms: [(tree: TextNode) => {
      const parents = new Set<TextNode>();
      splitAtMarks(tree, parents);
      if (parents.size) pending.set(tree, parents);
    }],
  });
  data.fromMarkdownExtensions?.push({ transforms: [(tree: TextNode) => {
    for (const parent of pending.get(tree) ?? []) parent.children = parent.children?.flatMap(restoreParts);
    pending.delete(tree);
  }] });
}
