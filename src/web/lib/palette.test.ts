import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { JELLY_COLOR_IDS, jellyColorOf } from "../../shared/slimes.ts";
import { DARK_COLORS, SOLID_COLOR_TOKENS } from "../../shared/ui-tokens.ts";
import { WORK_STATUS_META, type WorkStatus } from "../work-status.ts";
import { CHART_CATEGORY_COLORS, contrastRatio } from "./palette.ts";

const WHITE = SOLID_COLOR_TOKENS["--background"];

/** 全部颜色（20 种水果原色 + 新加的），每种带上名字。 */
const PALETTE = JELLY_COLOR_IDS.map((id) => ({ name: id, ...jellyColorOf(id) }));

describe("颜色表", () => {
  it("图表分类色：颜色表 accent 里的 6 种，互不重复", () => {
    expect(CHART_CATEGORY_COLORS).toHaveLength(6);
    expect(new Set(CHART_CATEGORY_COLORS).size).toBe(6);
    for (const color of CHART_CATEGORY_COLORS) expect(PALETTE.map((c) => c.accent)).toContain(color);
  });

  it.each(CHART_CATEGORY_COLORS.map((c) => [c] as const))("图表分类色 %s：对白底 ≥ 4.5:1（同时满足 WCAG 1.4.3 与 1.4.11）", (color) => {
    expect(contrastRatio(color, WHITE)).toBeGreaterThanOrEqual(4.5);
  });

  it("对比度公式：黑白 21:1，同色 1:1", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#777777", "#777777")).toBeCloseTo(1, 5);
  });
});
describe("Graph status colors", () => {
  const css = readFileSync("src/web/styles.css", "utf8");
  const rootVars = SOLID_COLOR_TOKENS;
  it("uses themed Task Graph fills and high-contrast status pills, preserving non-red flagged states", () => {
    const hex = (prop: keyof typeof rootVars) => rootVars[prop];
    const white = hex("--background");

    expect(hex("--graph-paper")).toBe("#f5f5f5");
    expect(hex("--graph-action")).toBe("#e4e4e4");
    expect(DARK_COLORS["--graph-paper"]).toBe("#2f2f2f");
    expect(hex(WORK_STATUS_META.done.minimapToken)).toBe("#30a46c");
    expect(hex(WORK_STATUS_META.running.minimapToken)).toBe("#3b82f6");
    expect(hex(WORK_STATUS_META.flagged.minimapToken)).toBe(hex("--tag-plum-ink"));
    expect(hex(WORK_STATUS_META.failed.minimapToken)).toBe(hex("--danger"));
    expect(hex(WORK_STATUS_META.waiting.minimapToken)).toBe("#dd9a1f");
    expect(hex(WORK_STATUS_META.waiting_pm.minimapToken)).toBe("#bf8421");
    expect(hex(WORK_STATUS_META.pending.minimapToken)).toBe("#d6d6d6");
    expect(hex(WORK_STATUS_META.skipped.minimapToken)).toBe("#bdbdbd");
    expect(hex(WORK_STATUS_META.cancelled.minimapToken)).toBe("#cacaca");
    const neutral = (h: string) => h.slice(1, 3) === h.slice(3, 5) && h.slice(3, 5) === h.slice(5, 7);
    for (const status of ["pending", "skipped", "cancelled"] as const) {
      expect(neutral(hex(WORK_STATUS_META[status].minimapToken)), `${status} Overview fill is a pure neutral gray`).toBe(true);
      expect(neutral(hex(`--graph-${status}-bg`)), `${status} pill background is a pure neutral gray`).toBe(true);
    }

    const allStatuses: WorkStatus[] = ["done", "skipped", "running", "waiting", "flagged", "waiting_pm", "failed", "pending", "cancelled"];
    for (const status of allStatuses) {
      const token = WORK_STATUS_META[status].minimapToken;
      expect(DARK_COLORS[token]).not.toBe(hex(token));
      expect(contrastRatio(DARK_COLORS[token], DARK_COLORS["--graph-paper"])).toBeGreaterThan(2);
      expect(hex(WORK_STATUS_META[status].minimapToken)).toMatch(/^#[0-9a-f]{6}$/);
      expect(hex(WORK_STATUS_META[status].minimapToken).toLowerCase()).not.toBe("#d92d20");
    }

    expect(contrastRatio(hex("--graph-done-ink"), hex("--graph-done-bg"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(hex("--graph-skipped-ink"), hex("--graph-skipped-bg"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(hex("--graph-running-ink"), hex("--graph-running-bg"))).toBeGreaterThanOrEqual(7.0);
    expect(contrastRatio(hex("--graph-waiting-ink"), hex("--graph-waiting-bg"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(hex("--graph-flagged-ink"), hex("--graph-flagged-bg"))).toBeGreaterThanOrEqual(7.0);
    expect(contrastRatio(hex("--graph-pm-ink"), hex("--graph-pm-bg"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(hex("--graph-failed-ink"), hex("--graph-failed-bg"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(hex("--graph-pending-ink"), hex("--graph-pending-bg"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(hex("--graph-cancelled-ink"), hex("--graph-cancelled-bg"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(hex(WORK_STATUS_META.flagged.minimapToken), white)).toBeGreaterThanOrEqual(4.5);

    const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
    const [fmR, , fmB] = rgb(hex(WORK_STATUS_META.flagged.minimapToken));
    const [fiR, , fiB] = rgb(hex("--graph-flagged-ink"));
    expect(fmB).toBeGreaterThan(fmR);
    expect(fiB).toBeGreaterThan(fiR);
    expect(hex(WORK_STATUS_META.flagged.minimapToken)).not.toBe(hex(WORK_STATUS_META.failed.minimapToken));
  });

  it("keeps desktop pending blocks and both contextual and ordinary connections readable against the diagram", () => {
    for (const colors of [SOLID_COLOR_TOKENS, DARK_COLORS]) {
      expect(contrastRatio(colors["--graph-muted-mark"], colors["--graph-paper"])).toBeGreaterThanOrEqual(3);
    }
    expect(contrastRatio(SOLID_COLOR_TOKENS["--graph-caption"], SOLID_COLOR_TOKENS["--graph-paper"])).toBeGreaterThanOrEqual(3);
    expect(css).toMatch(/\.work-graph-paper\[data-desktop-graph\]\s*\{\s*--overview-pending: var\(--graph-muted-mark\)/);
    expect(css).toMatch(/html:not\(\[data-ui-theme="dark"\]\) \.work-graph-paper\[data-desktop-graph\]\s*\{\s*--graph-edge: var\(--graph-caption\);\s*--graph-edge-context: var\(--graph-muted-mark\)/);
  });

  it("keeps dark Overview paths visible even when a different branch is focused", () => {
    for (const token of ["--graph-edge", "--graph-edge-context", "--graph-edge-path"] as const) {
      const value = DARK_COLORS[token];
      expect(contrastRatio(value, DARK_COLORS["--graph-paper"]), token).toBeGreaterThanOrEqual(3);
      expect(value.slice(1, 3)).toBe(value.slice(3, 5));
      expect(value.slice(3, 5)).toBe(value.slice(5));
    }
    expect(contrastRatio(DARK_COLORS["--graph-edge-path"], DARK_COLORS["--graph-paper"]))
      .toBeGreaterThan(contrastRatio(DARK_COLORS["--graph-edge-context"], DARK_COLORS["--graph-paper"]));
    expect(SOLID_COLOR_TOKENS["--graph-edge"]).toBe("#d4d4d4");
  });

  it("enforces 100% solid opaque Task Graph tokens, CSS rules, and SVG icons with zero opacity dimming or transparent mixes", () => {
    for (const [name, value] of Object.entries(rootVars)) {
      if (!/^--(graph|chat-wait)-/.test(name)) continue;
      expect(value, `${name} must not mix with transparent`).not.toMatch(/\btransparent\b/i);
      expect(value, `${name} must not use alpha rgb/rgba/hsl/hsla`).not.toMatch(/(?:rgba|hsla)\(|(?:rgb|hsl)\([^)]*\//i);
    }
    expect(css).not.toContain("data-dimmed");
    expect(css).not.toContain(".work-inspector");
    expect(css).not.toContain(".work-jump-chip");
    expect(css).not.toMatch(/\.work-(?:minimap|live|overview)[^{]*\{[^}]*\bopacity\s*:\s*0?\.\d+/);
    expect(css).not.toMatch(/\.work-(?:minimap|live|overview)[^{]*\{[^}]*(?:(?:rgba|hsla)\(|(?:rgb|hsl)\([^)]*\/)/i);
    expect(css).not.toMatch(/\[data-testid="peel-gate-card"\]\s+\.card-reply-row\s*\{[^}]*(?:(?:rgba|hsla)\(|(?:rgb|hsl)\([^)]*\/)/i);

    for (const file of [
      "src/web/components/GraphCanvas.tsx",
      "src/web/components/WorkStatusIcon.tsx",
    ]) {
      const source = readFileSync(file, "utf8");
      expect(source, `${file} must not use fillOpacity`).not.toMatch(/\bfillOpacity\b/);
      expect(source, `${file} must not use stopOpacity`).not.toMatch(/\bstopOpacity\b/);
      expect(source, `${file} must not use data-dimmed`).not.toContain("data-dimmed");
      expect(source, `${file} must not dim SVG edges with opacity`).not.toMatch(/\bopacity=\{/);
      expect(source.toLowerCase(), `${file} must not use #d92d20`).not.toContain("#d92d20");
    }
  });

});
