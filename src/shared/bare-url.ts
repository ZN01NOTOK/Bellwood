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
interface TextNode {
  type: string;
  value?: string;
  children?: TextNode[];
}
const decoded = new WeakMap<TextNode, number[]>();

// A decoded bracket or digit is indistinguishable from literal text once Markdown joins adjacent tokens.
function markDecoded(this: { stack: TextNode[] }) {
  const node = this.stack.at(-1);
  if (node?.type !== "text") return;
  const offsets = decoded.get(node) ?? [];
  offsets.push(node.value?.length ?? 0);
  decoded.set(node, offsets);
}

export function literalText(node: TextNode, text: string): string {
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
function splitAtMarks(node: TextNode): void {
  if (node.children === undefined || node.type === "link" || node.type === "linkReference") return;
  node.children = node.children.flatMap((child) => {
    if (child.type === "text" && child.value !== undefined && MAY_HOLD_ADDRESS.test(child.value) && MARK.test(child.value)) {
      return child.value.split(MARKS).filter((value) => value !== "").map((value) => ({ type: "text", value }));
    }
    splitAtMarks(child);
    return [child];
  });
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
  data.fromMarkdownExtensions?.unshift({ enter: { characterEscapeValue: markDecoded, characterReferenceValue: markDecoded }, transforms: [splitAtMarks] });
}
