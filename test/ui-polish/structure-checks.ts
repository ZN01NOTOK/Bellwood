// Structure checks over boxes the page reports (in-page.ts collectStructureInPage): line weight, framed boxes inside
// framed boxes, near-miss left edges in a column, and composers side by side that leave their shared row. Pure functions,
// so they are tested without a browser.
import { UI_TARGET } from "../../src/shared/ui-target.ts";
import { CONCENTRIC_RADIUS_TOLERANCE_PX, TYPE_ROLES, TYPE_SCALE_REM } from "../../src/shared/ui-tokens.ts";
import type { RawHit } from "./checks.ts";
import {
  COMPOSER_ROW_TOLERANCE_PX,
  EDGE_NEAR_MISS_PX,
  HEADER_BUTTON_TOLERANCE_PX,
  HEADER_KEYLINE_TOLERANCE_PX,
  LINE_MAX_PX,
  TYPE_ROLE_TOLERANCE_PX,
} from "./limits.ts";

type Rect = RawHit["rect"];

/** An element that draws a border or a crisp inset ring. sides are visible widths in px: top, right, bottom, left. */
export interface FrameBox {
  label: string;
  rect: Rect;
  sides: readonly [number, number, number, number];
  dashed: boolean;
  /** Widest crisp inset ring (box-shadow inset 0 0 0 Npx), 0 when none. */
  ring: number;
  /** Its radius makes it a circle, such as a status dot with a halo. */
  dot: boolean;
  /** The element is a control or sits inside one: options and fields inside cards are controls, not boxes. */
  control: boolean;
  media: boolean;
  /** A Markdown blockquote, whose 3px bar is the one wide stroke the standard allows. */
  quote: boolean;
  /** Index of the nearest framed ancestor below any overlay root, or -1. */
  frameParent: number;
}

/** The start of something drawn in a navigation column: a text run, an icon, or an avatar. */
export interface EdgeItem {
  column: string;
  label: string;
  left: number;
  top: number;
  bottom: number;
}

/** A composer frame. resting is false while it grows for wrapped text, a newline, or attachments. */
export interface ComposerBox {
  label: string;
  rect: Rect;
  resting: boolean;
}

export interface ConcentricRadiusPair {
  label: string;
  parentLabel: string;
  rect: Rect;
  rOut: number;
  rIn: number;
  minInset: number;
  maxCornerInset: number;
  corner: "topLeft" | "topRight" | "bottomRight" | "bottomLeft";
}

export interface HeaderKeylinePair {
  panel: string;
  headerLabel: string;
  bodyLabel: string;
  rect: Rect;
  headerLeft: number;
  bodyLeft: number;
}

export interface HeaderButtonEntry {
  label: string;
  rect: Rect;
  width: number;
  height: number;
  svgWidth: number;
  svgHeight: number;
}

export interface HeaderButtonGroup {
  headerLabel: string;
  rect: Rect;
  buttons: readonly HeaderButtonEntry[];
}

export interface TypeRoleSample {
  label: string;
  rect: Rect;
  fontSize: number;
  fontWeight: number;
  lineHeight: number;
  isFormField: boolean;
  isBadge: boolean;
}

export interface StatusSyncSample {
  workerId: string;
  source: string;
  status: string;
  label: string;
  rect: Rect;
}

export interface HigGeometrySnapshot {
  rootPx: number;
  radiiPairs: ConcentricRadiusPair[];
  headerKeylines: HeaderKeylinePair[];
  headerGroups: HeaderButtonGroup[];
  typeSamples: TypeRoleSample[];
  statusSamples: StatusSyncSample[];
}

const framed = (box: FrameBox) => box.sides.every((w) => w > 0);

/** Postcondition: one hit per box drawing a solid border side or an inset ring wider than LINE_MAX_PX. */
export function thickLineHits(frames: readonly FrameBox[]): RawHit[] {
  const hits: RawHit[] = [];
  for (const box of frames) {
    const sides = box.quote ? box.sides.slice(0, 3) : box.sides;
    const widest = box.dashed ? 0 : Math.max(...sides);
    const ring = box.dot ? 0 : box.ring;
    if (Math.max(widest, ring) <= LINE_MAX_PX) continue;
    const what = widest >= ring ? `边框 ${widest}px` : `内描边 ${ring}px`;
    hits.push({ check: "thick-line", rect: box.rect, evidence: `${box.label} ${what}` });
  }
  return hits;
}

/** Postcondition: one hit per framed, non-control, non-media box whose nearest framed ancestor is not an overlay. */
export function nestedFrameHits(frames: readonly FrameBox[]): RawHit[] {
  const hits: RawHit[] = [];
  for (const box of frames) {
    if (!framed(box) || box.control || box.media || box.frameParent < 0) continue;
    const parent = frames[box.frameParent];
    if (parent === undefined) continue;
    hits.push({ check: "box-in-box", rect: box.rect, evidence: `${box.label} 套在 ${parent.label.split(" “")[0]} 里` });
  }
  return hits;
}

/**
 * Postcondition: groups each column's items into rows by vertical overlap, takes each row's leftmost start, and reports
 * every pair of distinct starts whose gap falls inside EDGE_NEAR_MISS_PX, once per pair per column.
 */
export function raggedEdgeHits(items: readonly EdgeItem[]): RawHit[] {
  const hits: RawHit[] = [];
  const columns = new Map<string, EdgeItem[]>();
  for (const item of items) columns.set(item.column, [...(columns.get(item.column) ?? []), item]);
  for (const [column, columnItems] of columns) {
    const starts = new Map<number, EdgeItem>();
    for (const row of rowsOf(columnItems)) {
      const first = row.reduce((a, b) => (b.left < a.left ? b : a));
      const key = Math.round(first.left * 2) / 2;
      if (!starts.has(key)) starts.set(key, first);
    }
    const edges = [...starts.keys()].toSorted((a, b) => a - b);
    for (let i = 0; i < edges.length; i++) {
      for (let j = i + 1; j < edges.length; j++) {
        const gap = edges[j]! - edges[i]!;
        if (gap > EDGE_NEAR_MISS_PX.max) break;
        if (gap < EDGE_NEAR_MISS_PX.min) continue;
        const a = starts.get(edges[i]!)!;
        const b = starts.get(edges[j]!)!;
        const rect = { x: a.left, y: Math.min(a.top, b.top), w: gap, h: Math.max(a.bottom, b.bottom) - Math.min(a.top, b.top) };
        hits.push({ check: "ragged-edge", rect, evidence: `${column}：${a.label} 从 ${edges[i]}px 起，${b.label} 从 ${edges[j]}px 起，只差 ${gap}px` });
      }
    }
  }
  return hits;
}

/**
 * Postcondition: one hit per pair of resting composers laid out side by side (no horizontal overlap), such as a
 * conversation and the Worker thread beside it, whose top or bottom edges differ by more than COMPOSER_ROW_TOLERANCE_PX.
 */
export function composerRowHits(composers: readonly ComposerBox[]): RawHit[] {
  const hits: RawHit[] = [];
  const resting = composers.filter((c) => c.resting).toSorted((a, b) => a.rect.x - b.rect.x);
  for (let i = 0; i < resting.length; i++) {
    for (let j = i + 1; j < resting.length; j++) {
      const left = resting[i]!.rect;
      const right = resting[j]!.rect;
      if (left.x + left.w > right.x) continue;
      const top = Math.abs(left.y - right.y);
      const bottom = Math.abs(left.y + left.h - (right.y + right.h));
      if (Math.max(top, bottom) <= COMPOSER_ROW_TOLERANCE_PX) continue;
      const y = Math.min(left.y, right.y);
      const rect = { x: left.x, y, w: right.x + right.w - left.x, h: Math.max(left.y + left.h, right.y + right.h) - y };
      const span = (r: Rect) => `${+r.y.toFixed(2)}–${+(r.y + r.h).toFixed(2)}px`;
      hits.push({
        check: "composer-row",
        rect,
        evidence: `${resting[i]!.label} 在 ${span(left)}，${resting[j]!.label} 在 ${span(right)}，顶边差 ${+top.toFixed(2)}px、底边差 ${+bottom.toFixed(2)}px`,
      });
    }
  }
  return hits;
}

function rowsOf(items: readonly EdgeItem[]): EdgeItem[][] {
  const rows: { top: number; bottom: number; items: EdgeItem[] }[] = [];
  for (const item of items.toSorted((a, b) => a.top - b.top)) {
    const middle = (item.top + item.bottom) / 2;
    const row = rows.find((r) => middle >= r.top && middle <= r.bottom);
    if (row === undefined) rows.push({ top: item.top, bottom: item.bottom, items: [item] });
    else row.items.push(item);
  }
  return rows.map((r) => r.items);
}

/** Postcondition: flags corner-coupled nested rounded elements violating R_in = max(4, R_out - inset) or flush R_out - inset. */
export function concentricRadiusHits(pairs: readonly ConcentricRadiusPair[]): RawHit[] {
  const hits: RawHit[] = [];
  const reported = new Set<string>();
  for (const pair of pairs) {
    if (pair.rOut < 4 || pair.minInset >= pair.rOut) continue;
    const isFlush = pair.minInset <= 2 && pair.maxCornerInset <= 2;
    const expected = isFlush ? Math.max(0, pair.rOut - pair.minInset) : Math.max(4, pair.rOut - pair.minInset);
    const tol = isFlush ? 1 : CONCENTRIC_RADIUS_TOLERANCE_PX;
    const delta = Math.abs(pair.rIn - expected);
    if (delta <= tol) continue;
    const key = `${pair.parentLabel}|${pair.label}`;
    if (reported.has(key)) continue;
    reported.add(key);
    hits.push({
      check: "concentric-radius",
      rect: pair.rect,
      evidence: `${pair.label} 在 ${pair.parentLabel} 内（${pair.corner}，外圆角 ${+pair.rOut.toFixed(1)}px、内距 ${+pair.minInset.toFixed(1)}px，期望 ${+expected.toFixed(1)}px，实测 ${+pair.rIn.toFixed(1)}px）`,
    });
  }
  return hits;
}

/** Postcondition: flags panels whose header start content left edge drifts from body start content left edge by > HEADER_KEYLINE_TOLERANCE_PX. */
export function headerKeylineSyncHits(pairs: readonly HeaderKeylinePair[]): RawHit[] {
  const hits: RawHit[] = [];
  for (const pair of pairs) {
    const delta = Math.abs(pair.headerLeft - pair.bodyLeft);
    if (delta <= HEADER_KEYLINE_TOLERANCE_PX) continue;
    hits.push({
      check: "header-keyline-sync",
      rect: pair.rect,
      evidence: `${pair.panel}：顶栏 ${pair.headerLabel} 左缘 ${+pair.headerLeft.toFixed(2)}px 与正文 ${pair.bodyLabel} 左缘 ${+pair.bodyLeft.toFixed(2)}px 差 ${+delta.toFixed(2)}px`,
    });
  }
  return hits;
}

/** Postcondition: flags headers with >= 2 icon-only buttons whose frame or inner SVG dimensions diverge by > HEADER_BUTTON_TOLERANCE_PX. */
export function headerButtonUniformityHits(groups: readonly HeaderButtonGroup[]): RawHit[] {
  const hits: RawHit[] = [];
  for (const group of groups) {
    if (group.buttons.length < 2) continue;
    const widths = group.buttons.map((b) => b.width);
    const heights = group.buttons.map((b) => b.height);
    const svgWidths = group.buttons.map((b) => b.svgWidth);
    const svgHeights = group.buttons.map((b) => b.svgHeight);
    const spread = (vals: readonly number[]) => Math.max(...vals) - Math.min(...vals);
    const boxSpread = Math.max(spread(widths), spread(heights));
    const svgSpread = Math.max(spread(svgWidths), spread(svgHeights));
    if (boxSpread <= HEADER_BUTTON_TOLERANCE_PX && svgSpread <= HEADER_BUTTON_TOLERANCE_PX) continue;
    const summary = group.buttons
      .map((b) => `${b.label}(${+b.width.toFixed(1)}×${+b.height.toFixed(1)}/svg ${+b.svgWidth.toFixed(1)}×${+b.svgHeight.toFixed(1)})`)
      .join(" vs ");
    hits.push({
      check: "header-button-uniformity",
      rect: group.rect,
      evidence: `${group.headerLabel} 图标键不一致（框极差 ${+boxSpread.toFixed(1)}px、图标极差 ${+svgSpread.toFixed(1)}px）：${summary}`,
    });
  }
  return hits;
}

interface AllowedTypeCombo {
  readonly fontSize: number;
  readonly fontWeight: number;
  readonly lineHeight: number;
  readonly badgeOnly?: boolean;
}

function buildAllowedTypeCombos(rootPx: number): AllowedTypeCombo[] {
  const combos: AllowedTypeCombo[] = [];
  for (const spec of Object.values(TYPE_ROLES)) {
    const fontSize = TYPE_SCALE_REM[spec.tier] * rootPx;
    const lineHeight =
      typeof spec.lineHeight === "number" ? fontSize * spec.lineHeight : Number.parseFloat(spec.lineHeight) * rootPx;
    combos.push({ fontSize, fontWeight: spec.weight, lineHeight });
  }
  // Bold inline prose spans and single-line numeric rail badges.
  const proseSize = TYPE_SCALE_REM.minor * rootPx;
  combos.push({ fontSize: proseSize, fontWeight: 600, lineHeight: proseSize * 1.625 });
  const xsSize = TYPE_SCALE_REM.xs * rootPx;
  combos.push({ fontSize: xsSize, fontWeight: 600, lineHeight: xsSize, badgeOnly: true });
  return combos;
}

/** Postcondition: flags shell text samples whose (fontSize, fontWeight, lineHeight) triple falls outside TYPE_ROLES. */
export function typeRoleComboHits(samples: readonly TypeRoleSample[], rootPx: number, desktop = false): RawHit[] {
  const combos: AllowedTypeCombo[] = desktop
    ? Object.values(UI_TARGET.typeRem).map(role => ({ fontSize: role.size * rootPx, fontWeight: role.weight, lineHeight: role.line * rootPx }))
    : buildAllowedTypeCombos(rootPx);
  const hits: RawHit[] = [];
  for (const sample of samples) {
    if (sample.isFormField && Math.abs(sample.fontSize - 16) < 0.05) continue;
    const matched = combos.some(
      (c) =>
        (!c.badgeOnly || sample.isBadge) &&
        Math.abs(c.fontSize - sample.fontSize) <= TYPE_ROLE_TOLERANCE_PX &&
        c.fontWeight === sample.fontWeight &&
        Math.abs(c.lineHeight - sample.lineHeight) <= TYPE_ROLE_TOLERANCE_PX,
    );
    if (!matched) {
      hits.push({
        check: "type-role-combo",
        rect: sample.rect,
        evidence: `${sample.label} (${+sample.fontSize.toFixed(2)}px / w${sample.fontWeight} / lh ${+sample.lineHeight.toFixed(2)}px) 不在 ${desktop ? "UI_TARGET.typeRem" : "TYPE_ROLES"} 允许组合内`,
      });
    }
  }
  return hits;
}

/** Postcondition: flags any workerId simultaneously rendered with conflicting WorkStatus values across views. */
export function statusIconSyncHits(samples: readonly StatusSyncSample[]): RawHit[] {
  const byWorker = new Map<string, StatusSyncSample[]>();
  for (const sample of samples) {
    const list = byWorker.get(sample.workerId) ?? [];
    list.push(sample);
    byWorker.set(sample.workerId, list);
  }
  const hits: RawHit[] = [];
  for (const [workerId, group] of byWorker) {
    const statuses = [...new Set(group.map((s) => s.status))];
    if (statuses.length <= 1) continue;
    const detail = group.map((s) => `${s.source}=${s.status}`).join(" vs ");
    hits.push({
      check: "status-icon-sync",
      rect: group[0]!.rect,
      evidence: `Worker #${workerId} 跨视图状态不一致：${detail}`,
    });
  }
  return hits;
}
