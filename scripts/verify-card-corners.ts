// Invariant: inspects computed corner radii and clipping bounds for edge controls inside overflow-hidden rounded containers without mutating page state or spawning child processes.
import type { Page } from "playwright";

export type CornerName = "topLeft" | "topRight" | "bottomRight" | "bottomLeft";

export interface CornerRadii {
  topLeft: number;
  topRight: number;
  bottomRight: number;
  bottomLeft: number;
}

export interface EdgeFlags {
  top: boolean;
  right: boolean;
  bottom: boolean;
  left: boolean;
}

export interface BorderWidths {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface ClippedCornerCheckInput {
  label: string;
  containerRadius: CornerRadii;
  containerBorder: BorderWidths;
  childRadius: CornerRadii;
  touchesEdges: EdgeFlags;
  hasInsetStroke: boolean;
}

export interface CornerClippingIssue {
  label: string;
  corner: CornerName;
  expectedMinRadiusPx: number;
  actualRadiusPx: number;
}

const CORNERS: ReadonlyArray<{ corner: CornerName; edges: readonly [keyof EdgeFlags, keyof EdgeFlags] }> = [
  { corner: "topLeft", edges: ["top", "left"] },
  { corner: "topRight", edges: ["top", "right"] },
  { corner: "bottomRight", edges: ["bottom", "right"] },
  { corner: "bottomLeft", edges: ["bottom", "left"] },
];

const RADIUS_TOLERANCE_PX = 0.5;

/**
 * Precondition: all radii and border widths in `input` are finite non-negative pixel values.
 * Postcondition: returns an empty array when `hasInsetStroke` is false or when every corner where both adjacent edges touch the clipping container satisfies `childRadius[corner] >= max(0, containerRadius[corner] - max(adjacentBorderA, adjacentBorderB)) - 0.5`; otherwise returns one `CornerClippingIssue` per clipped corner in clockwise order (`topLeft`, `topRight`, `bottomRight`, `bottomLeft`).
 */
export function checkConcentricCornerGeometry(input: ClippedCornerCheckInput): CornerClippingIssue[] {
  if (!input.hasInsetStroke) return [];
  const issues: CornerClippingIssue[] = [];
  for (const { corner, edges } of CORNERS) {
    const [edgeA, edgeB] = edges;
    if (!input.touchesEdges[edgeA] || !input.touchesEdges[edgeB]) continue;
    const expectedMinRadiusPx = Math.max(
      0,
      input.containerRadius[corner] - Math.max(input.containerBorder[edgeA], input.containerBorder[edgeB]),
    );
    const actualRadiusPx = input.childRadius[corner];
    if (actualRadiusPx < expectedMinRadiusPx - RADIUS_TOLERANCE_PX) {
      issues.push({ label: input.label, corner, expectedMinRadiusPx, actualRadiusPx });
    }
  }
  return issues;
}

interface DomRectLike {
  top: number;
  right: number;
  bottom: number;
  left: number;
  width: number;
  height: number;
}

interface StyleLike {
  display: string;
  visibility: string;
  overflowX: string;
  overflowY: string;
  outlineWidth: string;
  outlineOffset: string;
  borderTopLeftRadius: string;
  borderTopRightRadius: string;
  borderBottomRightRadius: string;
  borderBottomLeftRadius: string;
  borderTopWidth: string;
  borderRightWidth: string;
  borderBottomWidth: string;
  borderLeftWidth: string;
}

interface ElementLike {
  parentElement: ElementLike | null;
  disabled?: boolean;
  getBoundingClientRect(): DomRectLike;
  getAttribute(name: string): string | null;
  matches(selector: string): boolean;
}

interface BrowserGlobal {
  document: { querySelectorAll(selector: string): Iterable<ElementLike> };
  getComputedStyle(el: ElementLike): StyleLike;
}

interface PageCornerAudit {
  checks: ClippedCornerCheckInput[];
  extraViolations: string[];
}

export async function verifyCardCorners(page: Page): Promise<void> {
  const copy = page.locator("#chat .t-code-head").getByRole("button", { name: "Copy", exact: true });
  await copy.waitFor();
  await copy.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  const audit = await page.evaluate((): PageCornerAudit => {
    const g = globalThis as unknown as BrowserGlobal;
    const checks: ClippedCornerCheckInput[] = [];
    const extraViolations: string[] = [];
    const edgeTol = 2;

    const isVisible = (el: ElementLike): boolean => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const st = g.getComputedStyle(el);
      return st.display !== "none" && st.visibility !== "hidden";
    };

    const parsePx = (raw: string): number => Number.parseFloat(raw) || 0;

    const readRadii = (st: StyleLike): CornerRadii => ({
      topLeft: parsePx(st.borderTopLeftRadius),
      topRight: parsePx(st.borderTopRightRadius),
      bottomRight: parsePx(st.borderBottomRightRadius),
      bottomLeft: parsePx(st.borderBottomLeftRadius),
    });

    const readBorders = (st: StyleLike): BorderWidths => ({
      top: parsePx(st.borderTopWidth),
      right: parsePx(st.borderRightWidth),
      bottom: parsePx(st.borderBottomWidth),
      left: parsePx(st.borderLeftWidth),
    });

    const findClipContainer = (el: ElementLike): ElementLike | null => {
      let cur = el.parentElement;
      while (cur !== null) {
        const st = g.getComputedStyle(cur);
        if (st.overflowX === "hidden" || st.overflowY === "hidden" || st.overflowX === "clip" || st.overflowY === "clip") {
          return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    };

    const inspectRow = (el: ElementLike, label: string, hasInsetStroke: boolean): void => {
      const container = findClipContainer(el);
      if (container === null) return;
      const cStyle = g.getComputedStyle(container);
      const rStyle = g.getComputedStyle(el);
      const cRect = container.getBoundingClientRect();
      const rRect = el.getBoundingClientRect();
      const containerBorder = readBorders(cStyle);
      checks.push({
        label,
        containerRadius: readRadii(cStyle),
        containerBorder,
        childRadius: readRadii(rStyle),
        touchesEdges: {
          top: Math.abs(rRect.top - (cRect.top + containerBorder.top)) <= edgeTol,
          right: Math.abs(rRect.right - (cRect.right - containerBorder.right)) <= edgeTol,
          bottom: Math.abs(rRect.bottom - (cRect.bottom - containerBorder.bottom)) <= edgeTol,
          left: Math.abs(rRect.left - (cRect.left + containerBorder.left)) <= edgeTol,
        },
        hasInsetStroke,
      });
    };

    for (const [idx, row] of [...g.document.querySelectorAll(".t-answer")].entries()) {
      if (!isVisible(row)) continue;
      const label = `t-answer#${idx}`;
      inspectRow(row, label, true);
    }

    for (const [idx, trigger] of [...g.document.querySelectorAll("button.t-quiet")].entries()) {
      if (!isVisible(trigger) || trigger.disabled === true) continue;
      const state = trigger.getAttribute("aria-expanded") ?? "row";
      inspectRow(trigger, `t-quiet#${idx}(${state})`, true);
    }

    for (const btn of g.document.querySelectorAll("#chat .t-code-head button")) {
      if (!isVisible(btn)) continue;
      const clip = findClipContainer(btn);
      if (!clip) throw new Error("Missing code block clip");
      const r = btn.getBoundingClientRect();
      const bounds = clip.getBoundingClientRect();
      const style = g.getComputedStyle(btn);
      const extent = parsePx(style.outlineWidth) + parsePx(style.outlineOffset);
      if (!btn.matches(":focus-visible") || extent <= 0 || r.right + extent > bounds.right || r.top - extent < bounds.top) {
        extraViolations.push("The code Copy button has a missing or clipped focus ring");
      }
      inspectRow(btn, "code copy", true);
    }

    return { checks, extraViolations };
  });

  const violations = [
    ...audit.checks.flatMap((input) =>
      checkConcentricCornerGeometry(input).map(
        (issue) =>
          `${issue.label} (${issue.corner}): radius ${issue.actualRadiusPx}px < expected concentric ${issue.expectedMinRadiusPx}px`,
      ),
    ),
    ...audit.extraViolations,
  ];
  if (violations.length > 0) {
    throw new Error(`Concentric corner geometry violations:\n${violations.join("\n")}`);
  }
}
