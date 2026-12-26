import type { BlockShape, Line } from "./lines.ts";

export interface Section {
  start: number;
  end: number;
  s0: number;
  s1: number;
  text?: WeakRef<Text>;
}

export function sourceOf(node: Node, offset: number): Pick<Section, "start" | "end"> | undefined {
  const parent = node instanceof Element ? node : node.parentElement;
  const mark = parent?.closest<HTMLElement>("[data-source]");
  if (!mark || mark.closest("[data-footnotes]")) return;
  const [start, end] = mark.dataset.source!.split(":").map(Number);
  return { start: offset + start!, end: offset + end! };
}

function distance(line: Line, x: number) {
  for (const part of line.stretches) {
    if (x < part.x0) return part.s0;
    if (x <= part.x1) return part.s0 + (part.s1 - part.s0) * (x - part.x0) / (part.x1 - part.x0);
  }
  return line.s1;
}

// Each pair counts back from the end of the source span and gives the number of skipped units.
function decodedOffsets(text: Text, size: number) {
  const skips = text.parentElement?.dataset.skips?.split(":").map(Number);
  if (!skips) return;
  const offsets = new Uint32Array(size + 1);
  for (let i = 0; i < skips.length; i += 2) {
    const from = size - skips[i]! + 1;
    offsets.fill(1, from, from + skips[i + 1]!);
  }
  for (let i = 1; i <= size; i++) offsets[i] = offsets[i - 1]! + 1 - offsets[i]!;
  if (offsets[size] === text.length) return offsets;
}

// Read only glyphs touched by the moving edge, before React replaces the text and after it lays out again.
function ruler(shape: BlockShape, section: Section) {
  const text = section.text?.deref();
  const block = shape.block.deref();
  if (!text || !block?.contains(text)) return;
  const size = section.end - section.start;
  const offsets = text.length === size ? undefined : decodedOffsets(text, size);
  if (!offsets && text.length !== size) return;
  const box = block.getBoundingClientRect();
  const range = document.createRange();
  const points = new Map([[section.start, section.s0], [section.end, section.s1]]);
  return (offset: number) => {
    const known = points.get(offset);
    if (known !== undefined) return known;
    const end = offsets?.[offset - section.start] ?? offset - section.start;
    if (!end) return section.s0;
    range.setStart(text, end - 1);
    range.setEnd(text, end);
    const rect = range.getClientRects()[0];
    if (!rect) return section.s0;
    const y = rect.top + rect.height / 2 - box.top;
    let lo = 0;
    let hi = shape.lines.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (shape.lines[mid]!.bottom <= y) lo = mid + 1;
      else hi = mid;
    }
    const line = shape.lines[lo]!;
    const s = distance(line, rect.right - box.left);
    points.set(offset, s);
    return s;
  };
}

export function sourcePositions(shapes: BlockShape[], block: number) {
  const rulers = new Map<Section, ReturnType<typeof ruler>>();
  function measure(shape: BlockShape, section: Section) {
    if (!rulers.has(section)) rulers.set(section, ruler(shape, section));
    return rulers.get(section);
  }
  function offsetAt(s: number) {
    if (s <= 0 && block === 0) return 0;
    let i = block;
    while (i < shapes.length - 1 && s >= shapes[i]!.length) s -= shapes[i++]!.length;
    const shape = shapes[i];
    const part = shape?.sections.findLast((p) => p.s0 <= s);
    if (!shape || !part) {
      for (let j = i - 1; j >= 0; j--) {
        const last = shapes[j]?.sections.at(-1);
        if (last) return last.end;
      }
      return 0;
    }
    if (s >= part.s1 - 1e-3) return part.end;
    if (s <= part.s0) return part.start;
    const at = measure(shape, part);
    let lo = part.start;
    let hi = part.end;
    if (at) {
      while (hi - lo > 1) {
        const mid = (lo + hi) >>> 1;
        if (at(mid) <= s) lo = mid;
        else hi = mid;
      }
      return lo + (s - at(lo)) / Math.max(1e-6, at(hi) - at(lo));
    }
    return lo + (hi - lo) * (s - part.s0) / (part.s1 - part.s0);
  }
  function distanceAt(offset: number) {
    let start = 0;
    let passed = 0;
    for (let i = block; i < shapes.length; i++) {
      const shape = shapes[i]!;
      const last = shape.sections.at(-1);
      if (!last || last.end <= offset) {
        if (last) passed = start + last.s1;
        start += shape.length;
        continue;
      }
      const part = shape.sections.findLast((p) => p.start < offset);
      if (!part) return passed;
      if (part.end <= offset) return start + part.s1;
      const at = measure(shape, part);
      if (!at) return start + part.s0 + (part.s1 - part.s0) * (offset - part.start) / (part.end - part.start);
      const lo = Math.floor(offset);
      return start + at(lo) + (at(Math.ceil(offset)) - at(lo)) * (offset - lo);
    }
    return passed;
  }
  return { offsetAt, distanceAt };
}
