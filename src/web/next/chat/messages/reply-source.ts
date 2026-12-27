import type { MdNode } from "../../../../shared/index.ts";

interface Token {
  type: string;
  start: { offset: number };
  end: { offset: number };
}

interface Context { stack: MdNode[] }
type Decoded = Map<number, { start: number; length: number }>;

const isDecoded = (token: Token) => token.type === "characterReference" || token.type === "characterEscape";

function textLength(context: Context) {
  const tail = context.stack.at(-1)?.children?.at(-1);
  return tail?.type === "text" ? tail.value?.length ?? 0 : 0;
}

// Observe the parser's actual output, including references that produce multiple UTF-16 units.
export function remarkReplySource(this: { data: () => unknown }) {
  const data = this.data() as { fromMarkdownExtensions?: unknown[] };
  const decoded: Decoded = new Map();
  let before = 0;
  (data.fromMarkdownExtensions ??= []).push({
    beforeEnter(this: Context, token: Token) {
      if (isDecoded(token)) before = textLength(this);
    },
    afterExit(this: Context, token: Token) {
      if (!isDecoded(token)) return;
      const length = textLength(this) - before;
      if (length > 0) decoded.set(token.end.offset, { start: token.start.offset, length });
    },
  });
  return (tree: MdNode, file: object) => {
    const source = String(file);
    tree.children?.forEach((node) => markSection(node, source, decoded));
    decoded.clear();
  };
}

function textStart(end: number, length: number, decoded: Decoded, skips?: number[]) {
  if (!decoded.size) return end - length;
  let cursor = end;
  while (length > 0) {
    const token = decoded.get(cursor);
    if (token) {
      skips?.push(end - token.start, cursor - token.start - token.length);
      cursor = token.start;
      length -= token.length;
    } else {
      cursor--;
      length--;
    }
  }
  return cursor;
}

interface Positioned extends MdNode {
  position?: { start: { offset?: number }; end: { offset?: number } };
}

function markSection(node: Positioned, source: string, decoded: Decoded, unwrapped = false) {
  if (node.type === "footnoteDefinition") return;
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return;
  // A reference label omits its brackets and optional project prefix. Keep the whole marker as one range.
  const children: Positioned[] = node.data?.markerLength ? [] : node.children ?? [];
  const only = children.length === 1 ? children[0] : undefined;
  const text = !unwrapped && only?.type === "text" && node.type !== "link" && node.type !== "linkReference" ? only.position : undefined;
  let cursor = end;
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i]!;
    // Soft breaks split text into unpositioned siblings. Walk back from the next parser boundary.
    const markerLength = child.data?.markerLength;
    if (!child.position && typeof markerLength === "number") {
      child.position = { start: { offset: cursor - markerLength }, end: { offset: cursor } };
    } else if (!child.position && child.type === "break") {
      cursor = source.lastIndexOf("\n", cursor - 1);
      if (source[cursor - 1] === "\r") cursor--;
    } else if (!child.position && child.type === "text" && child.value && cursor >= start + child.value.length) {
      child.position = { start: { offset: textStart(cursor, child.value.length, decoded) }, end: { offset: cursor } };
    }
    cursor = child.position?.start.offset ?? cursor;
    if (text || (child.type === "text" && !child.value?.trim())) continue;
    // Tight lists unwrap paragraphs and discard their attributes.
    markSection(child, source, decoded, node.type === "listItem" && child.type === "paragraph");
  }
  const from = text?.start.offset ?? start;
  const to = text?.end.offset ?? end;
  const value = text ? only?.value : node.type === "text" ? node.value : undefined;
  const skips: number[] = [];
  if (value && to - from !== value.length) textStart(to, value.length, decoded, skips);
  const props = { ...node.data?.hProperties as object, "data-source": `${from}:${to}`, ...(skips.length ? { "data-skips": skips.join(":") } : {}) };
  node.data = { ...node.data, hProperties: props };
  if (node.type === "text") node.data.hName = "span";
}
