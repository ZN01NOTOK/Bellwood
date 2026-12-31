import { useCallback } from "react";
import { sourceOf, type Section } from "./source.ts";

export function useSourceMark(name: "start" | "source", value: string | undefined) {
  return useCallback((node: HTMLElement | null) => {
    if (!node) return;
    if (value === undefined) delete node.dataset[name];
    else node.dataset[name] = value;
  }, [name, value]);
}

/** A stretch of text on one line. `x` is in px from the left of the block and `s` in em from its start. */
export interface Stretch { x0: number; x1: number; s0: number; s1: number }
export interface Line {
  /** The band that belongs to the line. Bands of a block touch each other. */
  top: number;
  bottom: number;
  s0: number;
  s1: number;
  stretches: Stretch[];
}
export interface BlockShape { lines: Line[]; length: number; height: number; sections: Section[]; block: WeakRef<HTMLElement> }

const LINE_END = 1;
/** A line takes at least this many em of time for each em of its height, so that short lines of code or a table do not rush the page. */
const HEIGHT_COST = 8;
const PICTURE_MAX = 20;
const GAP_MAX = 1;

interface Bit { node: Node; left: number; right: number; top: number; bottom: number }

// A picture keeps its frame while retries replace or remove the image inside it. The parts of a formula overlap, so it counts as one picture.
const isSkipped = (node: Node): boolean => node.parentNode instanceof SVGSVGElement || (node instanceof Element && node.matches(".t-icon-button, .t-button, [data-source-image] > *, [data-math] > *"));

function bitsOf(block: HTMLElement): Bit[] {
  const box = block.getBoundingClientRect();
  const range = document.createRange();
  const bits: Bit[] = [];
  const add = (node: Node, rects: Iterable<DOMRect>) => {
    for (const r of rects) if (r.width > 0.5 && r.height > 0) bits.push({ node, left: r.left - box.left, right: r.right - box.left, top: r.top - box.top, bottom: r.bottom - box.top });
  };
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => (isSkipped(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT));
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Text) {
      if (!/\S/.test(node.data)) continue;
      range.selectNodeContents(node);
      if (typeof range.getClientRects === "function") add(node, range.getClientRects());
    } else if (node instanceof Element && node.matches("[data-source-image], [data-math], img, hr, input, svg")) add(node, [node.getBoundingClientRect()]);
  }
  return bits;
}

function rowsOf(bits: readonly Bit[]) {
  const rows: { top: number; bottom: number; bits: Bit[] }[] = [];
  for (const bit of bits) {
    const middle = (bit.top + bit.bottom) / 2;
    const row = rows.findLast((r) => (middle > r.top && middle < r.bottom) || ((r.top + r.bottom) / 2 > bit.top && (r.top + r.bottom) / 2 < bit.bottom));
    if (row) {
      row.top = Math.min(row.top, bit.top);
      row.bottom = Math.max(row.bottom, bit.bottom);
      row.bits.push(bit);
    } else rows.push({ top: bit.top, bottom: bit.bottom, bits: [bit] });
  }
  return rows.sort((a, b) => a.top - b.top);
}

/** Reads where every line of a block stands. */
export function shapeOf(block: HTMLElement, em: number): BlockShape {
  const { height } = block.getBoundingClientRect();
  const rows = rowsOf(bitsOf(block));
  const sections: BlockShape["sections"] = [];
  const offset = Number(block.dataset.start ?? 0);
  let s = 0;
  const lines = rows.map((row, i): Line => {
    const next = rows[i + 1];
    const stretches: Stretch[] = [];
    const s0 = s;
    for (const { node, left, right } of row.bits.sort((a, b) => a.left - b.left)) {
      const last = stretches.at(-1);
      const from = last ? s + Math.min(GAP_MAX, Math.max(0, left - last.x1) / em) : s;
      if (last && left - last.x1 < 0.6 * em) {
        s += Math.max(0, right - last.x1) / em;
        last.x1 = Math.max(last.x1, right);
        last.s1 = s;
      } else {
        const width = (right - left) / em;
        s = from + (node instanceof Text ? width : Math.min(PICTURE_MAX, width));
        stretches.push({ x0: left, x1: right, s0: from, s1: s });
      }
      const source = sourceOf(node, offset);
      if (!source) continue;
      const previous = sections.at(-1);
      if (previous && previous.start === source.start && previous.end === source.end) previous.s1 = s;
      else sections.push({ ...source, s0: Math.min(from, s), s1: s, ...(node instanceof Text ? { text: new WeakRef(node) } : {}) });
    }
    const s1 = s;
    const pitch = ((next?.top ?? height + 1.4 * em) - row.top) / em;
    s += Math.max(LINE_END, HEIGHT_COST * Math.min(4, pitch) - (s1 - s0));
    const above = rows[i - 1];
    return { top: above ? above.bottom + 0.6 * Math.max(0, row.top - above.bottom) : -8, bottom: next ? row.bottom + 0.6 * Math.max(0, next.top - row.bottom) : height + 8, s0, s1, stretches };
  });
  return { lines, length: s, height, sections, block: new WeakRef(block) };
}

export function pointOf(line: Line, s: number): number {
  for (const part of line.stretches) {
    if (s < part.s0) return part.x0;
    if (s <= part.s1) return part.x0 + ((s - part.s0) / Math.max(1e-6, part.s1 - part.s0)) * (part.x1 - part.x0);
  }
  return line.stretches.at(-1)?.x1 ?? 0;
}

/** The widths of the columns of each table in a block. */
export type Columns = readonly (readonly number[])[];

/** Keeps the columns of a table where its first rows put them, since every later row could move them all. A table that is drawn again takes the known widths. */
export function holdColumns(block: HTMLElement, known: Columns = []): Columns {
  return [...block.querySelectorAll<HTMLTableElement>("table")].map((table, n) => {
    const heads = [...table.querySelectorAll<HTMLElement>("thead th")];
    const widths = known[n] ?? heads.map((head) => head.offsetWidth);
    if (table.style.tableLayout === "fixed") return widths;
    heads.forEach((head, i) => { head.style.width = `${widths[i]}px`; });
    table.style.tableLayout = "fixed";
    return widths;
  });
}
