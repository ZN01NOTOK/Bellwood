import { MATH_ATTR, MATH_OPEN, MATH_TEX_ATTR, MATH_WAIT, mathParser } from "./remark-math.ts";
import type { MathPlace } from "./math.ts";

export interface Formula { start: number; end: number; raw: string; tex: string; place: MathPlace }

/** A fenced block of code from the start of its first line. It ends at Infinity while its closing fence may still come. */
interface Fence { start: number; end: number; language: string }

interface MarkdownRead {
  formulas: Formula[];
  fences: Fence[];
  /** Where the line starts with a standalone formula that has not ended yet, or -1. */
  open: number;
  /** Where the first formula starts that the next characters may still end or change, or Infinity. A standalone formula that has not ended is `open` instead. */
  wait: number;
}

interface Data { fenceMarks?: number; [MATH_OPEN]?: number; [MATH_WAIT]?: number; hProperties?: { [MATH_ATTR]: MathPlace; [MATH_TEX_ATTR]: string } }
interface Node { type: string; value?: string; lang?: string | null; data?: Data; children?: Node[]; position?: { start: { offset: number }; end: { offset: number } } }

/** Notes the opening and closing fence of each block of code, which the tree leaves out. */
function remarkFenceMarks(this: unknown): void {
  const data = (this as { data(): { fromMarkdownExtensions?: object[] } }).data();
  (data.fromMarkdownExtensions ??= []).push({ enter: { codeFencedFence(this: { stack: Node[] }) {
    const code = this.stack.findLast(({ type }) => type === "code")!;
    code.data = { ...code.data, fenceMarks: (code.data?.fenceMarks ?? 0) + 1 };
  } } });
}

const parser = mathParser().use(remarkFenceMarks);
export const MAY_HOLD_MATH = /\$|\\(?:[([]|$)/;
const MAY_HOLD_FENCE = /`{3}|~{3}/;

/** The formulas and the blocks of code of a text. Only the parser knows what is code, a quote or a list, so nothing else looks for them. */
export function readMarkdown(source: string): MarkdownRead {
  const read: MarkdownRead = { formulas: [], fences: [], open: -1, wait: Infinity };
  if (!MAY_HOLD_MATH.test(source) && !MAY_HOLD_FENCE.test(source)) return read;
  // The parser drops a byte order mark without counting it.
  const shift = source.startsWith("\ufeff") ? 1 : 0;
  const lineStart = (at: number) => source.lastIndexOf("\n", at - 1) + 1;
  const visit = ({ type, value = "", lang, data, position, children = [] }: Node) => {
    const start = (position?.start.offset ?? 0) + shift;
    const end = (position?.end.offset ?? 0) + shift;
    if (type === "math") {
      const { [MATH_ATTR]: place, [MATH_TEX_ATTR]: tex } = data!.hProperties!;
      read.formulas.push({ start, end, raw: value, tex, place });
    } else if (data?.fenceMarks) {
      // More marks may follow a closing fence in the last line and turn it into code.
      const isOpen = data.fenceMarks === 1 ? source.slice(end).trim() === "" : end === source.length;
      read.fences.push({ start: lineStart(start), end: isOpen ? Infinity : end, language: lang ?? "" });
    }
    children.forEach(visit);
  };
  const tree = parser.parse(source) as unknown as Node;
  visit(tree);
  read.wait = (tree.data?.[MATH_WAIT] ?? Infinity) + shift;
  const open = tree.data?.[MATH_OPEN];
  if (open !== undefined) read.open = lineStart(open + shift);
  const last = read.formulas.at(-1);
  // Words after its closing mark would put a standalone formula into their sentence.
  if (last?.place === "block" && last.end === source.length) read.wait = Math.min(read.wait, lineStart(last.start));
  return read;
}

export const formulasIn = (text: string): Formula[] => (MAY_HOLD_MATH.test(text) ? readMarkdown(text).formulas : []);
