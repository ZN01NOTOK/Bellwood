// 项目经理的颜色表（docs/ui-standard.md 第 4 条）：头像颜色和强调色共用一份，强调色按 WCAG 2.x AA 的文字对比度 4.5:1 配好。
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { JELLY_COLOR_IDS, jellyColorOf } from "../../shared/slimes.ts";
import { CONTRAST_PAIRS, SOLID_COLOR_TOKENS } from "../../shared/ui-tokens.ts";
import { WORK_STATUS_META, type WorkStatus } from "../work-status.ts";
import { accentStyleOf, avatarTileFillOf, CHART_CATEGORY_COLORS, contrastRatio, ROUTER_SEND_COLORS, sendColorsOf } from "./palette.ts";

const WHITE = SOLID_COLOR_TOKENS["--background"];

/** 全部颜色（20 种水果原色 + 新加的），每种带上名字。 */
const PALETTE = JELLY_COLOR_IDS.map((id) => ({ name: id, ...jellyColorOf(id) }));

describe("颜色表", () => {
  it.each(PALETTE.map((c) => [c.name, c] as const))("%s：强调色上的文字、白底上的链接和状态词，对比度都 ≥ 4.5:1（WCAG 1.4.3 AA）", (_name, c) => {
    expect(contrastRatio(c.accentForeground, c.accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(c.accent, WHITE)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(PALETTE.map((c) => [c.name, c] as const))("%s：按钮悬停（变深一点）之后对比度也不低于 4.5:1", (_name, c) => {
    expect(contrastRatio(c.accentForeground, darken(c.accent, 0.9))).toBeGreaterThanOrEqual(4.5);
  });

  it("accentStyleOf：换颜色，--primary 和 --primary-foreground 跟着换；同一种颜色两次返回同一个对象", () => {
    const a = accentStyleOf("grapefruit") as Record<string, string>;
    const b = accentStyleOf("sky") as Record<string, string>;
    expect(a["--primary"]).toBe(jellyColorOf("grapefruit").accent);
    expect(a["--primary-foreground"]).toBe(jellyColorOf("grapefruit").accentForeground);
    expect(b["--primary"]).toBe(jellyColorOf("sky").accent);
    expect([a["--send"], a["--send-hover"], a["--send-press"], a["--send-ink"]]).toEqual(Object.values(sendColorsOf("grapefruit")));
    for (const fn of [accentStyleOf, sendColorsOf]) expect(fn("teal")).toBe(fn("teal"));
  });

  it.each(PALETTE.map((c) => [c.name, c] as const))("%s: the pastel send button steps darker on hover and press, and its arrow keeps 7:1 on the pressed fill", (_name, c) => {
    const send = sendColorsOf(c.id);
    const toBlack = (hex: string) => contrastRatio(hex, "#000000");
    expect(toBlack(send.rest)).toBeGreaterThan(toBlack(send.hover));
    expect(toBlack(send.hover)).toBeGreaterThan(toBlack(send.press));
    expect(contrastRatio(send.ink, send.press)).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(send.ink, send.rest)).toBeGreaterThanOrEqual(8);
  });

  it("matches the reviewed pastels: grapefruit and sky, and lemon lifted out of mustard", () => {
    expect(sendColorsOf("grapefruit")).toEqual({ rest: "#fdb9a9", hover: "#f6ac9b", press: "#eea190", ink: "#4f1409" });
    expect(sendColorsOf("sky").rest).toBe("#95d6fa");
    expect(sendColorsOf("lemon").rest).toBe("#f2dd83");
  });

  it("avatarTileFillOf: every tile stands at least 4:1 above the year rings and stays darker than the cream selected band; the same color returns the same value", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    const rings = /\n {2}--rings-top: (#[0-9a-f]{6});/.exec(css)![1]!;
    const band = /\n {2}--row-selected: (#[0-9a-f]{6});/.exec(css)![1]!;
    const darker = (a: string, b: string) => contrastRatio(a, "#000000") < contrastRatio(b, "#000000");
    for (const id of JELLY_COLOR_IDS) {
      const fill = avatarTileFillOf(id);
      expect(fill, id).toMatch(/^#[0-9a-f]{6}$/);
      expect(contrastRatio(fill, rings), id).toBeGreaterThanOrEqual(4);
      expect(darker(fill, band), id).toBe(true);
      expect(contrastRatio(fill, band), id).toBeGreaterThanOrEqual(1.5);
    }
    expect(avatarTileFillOf("lemon")).toBe(avatarTileFillOf("lemon"));
  });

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

/** 悬停：按钮用 brightness(0.9) 变深，这里按各通道乘 0.9 近似。 */
function darken(hex: string, f: number): string {
  const ch = [1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * f).toString(16).padStart(2, "0"));
  return `#${ch.join("")}`;
}

/** sRGB 里把 hex 颜色按 percent% 掺进 base，和 CSS 的 `color-mix(in srgb, <hex> <percent>%, <base>)` 一样。 */
function mix(hex: string, percent: number, base: string): string {
  const p = percent / 100;
  const ch = (h: string, i: number) => parseInt(h.slice(i, i + 2), 16);
  const out = [1, 3, 5].map((i) => Math.round(ch(hex, i) * p + ch(base, i) * (1 - p)));
  return `#${out.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

describe("zone palette and contrast (styles.css, docs/ui-standard.md sections 2.4 and 4)", () => {
  const css = readFileSync("src/web/styles.css", "utf8");
  const token = (name: string) => new RegExp(`\\n  --${name}: (#[0-9a-f]{6});`).exec(css)![1]!;
  const mixOf = (name: string) => Number(new RegExp(`--mix-${name}: ([0-9.]+)%;`).exec(css)?.[1]);
  const foreground = token("foreground");
  const sheets = (): Array<[string, string]> => (["background", "panel", "hover", "open", "send-disabled"] as const).map((name) => [name, token(name)]);
  const grain = readFileSync("src/web/assets/wood-grain.svg", "utf8");
  const sheen = /stroke="(#[0-9a-f]{6})"[^>]*stroke-opacity="([0-9.]+)"/.exec(grain)!;
  // The lightest wood a text sits on: the frame under the grain's light sheen, the rings under a row's hover fill.
  const frameLightest = mix(sheen[1]!, Number(sheen[2]) * 100, token("wood-top"));
  const railHoverLightest = mix("#fff4e4", 10, frameLightest);
  const ringsLightest = mix("#fff0dc", 7, token("rings-top"));
  const translucent = (name: string, base = token("rings-top")) => {
    const [, r, g, b, alpha] = new RegExp(`\\n  --${name}: rgb\\((\\d+) (\\d+) (\\d+) / ([0-9.]+)\\);`).exec(css)!;
    const hex = `#${[r, g, b].map((v) => Number(v).toString(16).padStart(2, "0")).join("")}`;
    return mix(hex, Number(alpha) * 100, base);
  };

  it("已删除水果混底和果冻选中底，只保留分区色板", () => {
    expect(css).not.toMatch(/--mix-(chat|sidebar|line)|--color-(surface-chat|surface-sidebar|line|jelly)/);
    expect(css).not.toContain(".tint-fade");
  });

  it.each(PALETTE.map((c) => [c.name, c] as const))("%s：用户气泡浅底上，前景色字对比度 ≥ 4.5:1", (_name, c) => {
    expect(contrastRatio(foreground, mix(c.accent, mixOf("bubble-me"), WHITE))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(sheets())("secondary text on %s stays at 4.5:1 or more", (_name, surface) => {
    expect(contrastRatio(token("muted-foreground"), surface)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(sheets())("amber status words on %s stay at 4.5:1 or more", (_name, surface) => {
    expect(contrastRatio(token("warn-foreground"), surface)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the wood text at or above the reviewed contrast at the lightest point of each texture", () => {
    expect(contrastRatio(token("rail-ink"), frameLightest)).toBeGreaterThanOrEqual(8.72);
    expect(contrastRatio(token("rail-ink"), railHoverLightest)).toBeGreaterThanOrEqual(6.5);
    expect(contrastRatio(token("rail-ink-soft"), frameLightest)).toBeGreaterThanOrEqual(4.6);
    expect(contrastRatio(token("list-ink"), ringsLightest)).toBeGreaterThanOrEqual(5.95);
    expect(contrastRatio(token("list-ink-soft"), ringsLightest)).toBeGreaterThanOrEqual(4.63);
    expect(contrastRatio(token("row-selected-ink"), token("row-selected"))).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(token("row-selected-ink-soft"), token("row-selected"))).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the soft ink at 4.6:1 or more on the fills under text on the year rings, the search field's placeholder included", () => {
    // `.wood-rings` points the placeholder color (--muted-foreground) at the soft ink, so the field's fill sits under it.
    expect(css).toMatch(/\.wood-rings \{[^}]*--muted-foreground: var\(--list-ink-soft\);/);
    expect(contrastRatio(token("list-ink-soft"), token("list-field")), "list-field").toBeGreaterThanOrEqual(4.6);
    expect(contrastRatio(token("list-ink"), token("list-field")), "list-field").toBeGreaterThanOrEqual(5.95);
    expect(contrastRatio(token("list-ink-soft"), translucent("list-hover")), "list-hover").toBeGreaterThanOrEqual(4.6);
  });

  it("keeps the top-bar Router input a solid field readable at rest and on hover, and white while focused", () => {
    for (const fill of ["topbar-field", "topbar-field-hover"]) {
      const surface = token(fill);
      expect(contrastRatio(token("list-ink-soft"), surface), fill).toBeGreaterThanOrEqual(4.6);
      expect(contrastRatio(token("rail-ink"), surface), fill).toBeGreaterThanOrEqual(5.5);
    }
    expect(css).toMatch(/\.topbar-router input::placeholder \{\s*color: var\(--list-ink-soft\);/);
    expect(css).toMatch(/\.topbar-router:focus-within \{[^}]*background-color: var\(--background\);[^}]*color: var\(--foreground\);/);
    expect(contrastRatio(token("muted-foreground"), token("background"))).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the hourglass sand, warning, and full colors readable on the frame wood", () => {
    for (const name of ["sand", "rail-warn", "rail-danger"]) expect(contrastRatio(token(name), frameLightest), name).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps a 1.34:1 step from the frame to the year rings, as reviewed", () => {
    expect(contrastRatio(token("rings-top"), token("wood-top"))).toBeCloseTo(1.34, 1);
  });

  it("sets the send colors outside a PM from the Router bell's honey", () => {
    const rootSend = ["send", "send-hover", "send-press", "send-ink"].map(token);
    expect(rootSend).toEqual([ROUTER_SEND_COLORS.rest, ROUTER_SEND_COLORS.hover, ROUTER_SEND_COLORS.press, ROUTER_SEND_COLORS.ink]);
    expect(contrastRatio(token("brand-ink"), WHITE)).toBeGreaterThanOrEqual(7);
  });

  it("琥珀色的填充色（--caution）对白底不到 3:1，只能当方块指示和用量条颜色，组件里不拿它当字色", () => {
    expect(contrastRatio(token("caution"), WHITE)).toBeLessThan(3);
    const sources = readdirSync("src/web", { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx") && !f.includes(".test."));
    for (const file of sources) expect(readFileSync(`src/web/${file}`, "utf8"), file).not.toContain("text-caution");
  });

  it("keeps muted brick --danger readable on white, paper, and all opaque destructive button surfaces", () => {
    const danger = token("danger");
    expect(danger).toBe(SOLID_COLOR_TOKENS["--danger"]);
    expect(token("danger-soft")).toBe(SOLID_COLOR_TOKENS["--danger-soft"]);
    for (const pair of CONTRAST_PAIRS) {
      expect(
        contrastRatio(SOLID_COLOR_TOKENS[pair.fg], SOLID_COLOR_TOKENS[pair.bg]),
        `${pair.fg} on ${pair.bg}`,
      ).toBeGreaterThanOrEqual(pair.minRatio);
    }
  });
});

function parseCssCustomProps(blockBody: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const match of blockBody.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    props[match[1]!] = match[2]!.trim();
  }
  return props;
}

function splitTopLevelArgs(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(input.slice(start).trim());
  return parts;
}

function resolveCssHex(expr: string, vars: Readonly<Record<string, string>>, seen = new Set<string>()): string {
  const trimmed = expr.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
  const varMatch = /^var\((--[a-z0-9-]+)\)$/.exec(trimmed);
  if (varMatch !== null) {
    const name = varMatch[1]!;
    if (seen.has(name)) throw new Error(`Cyclic CSS var: ${name}`);
    const target = vars[name];
    if (target === undefined) throw new Error(`Missing CSS var: ${name}`);
    const nextSeen = new Set(seen);
    nextSeen.add(name);
    return resolveCssHex(target, vars, nextSeen);
  }
  if (trimmed.startsWith("color-mix(") && trimmed.endsWith(")")) {
    const args = splitTopLevelArgs(trimmed.slice("color-mix(".length, -1));
    if (args.length !== 3 || args[0] !== "in srgb") {
      throw new Error(`Unsupported color-mix syntax: ${trimmed}`);
    }
    const pctMatch = /^(.+?)\s+([0-9.]+)%$/.exec(args[1]!);
    if (pctMatch === null) throw new Error(`Missing percentage in color-mix: ${trimmed}`);
    const hexA = resolveCssHex(pctMatch[1]!, vars, seen);
    const hexB = resolveCssHex(args[2]!, vars, seen);
    return mix(hexA, Number(pctMatch[2]), hexB);
  }
  throw new Error(`Unsupported CSS color expression: ${trimmed}`);
}

describe("PM send-pastel chat waiting tokens and Task Graph mineral palette (24 PM colors + Router)", () => {
  const css = readFileSync("src/web/styles.css", "utf8");
  const rootMatch = /\n:root \{([\s\S]*?)\n\}/.exec(css);
  const scopedMatch = /\n\[style\*="--send"\] \{([\s\S]*?)\n\}/.exec(css);
  const rootVars = parseCssCustomProps(rootMatch?.[1]?.replace(/&\[data-ui-theme="[^"]+"\]\s*\{[^}]*\}/g, "") ?? "");
  const scopedVars = parseCssCustomProps(scopedMatch?.[1] ?? "");

  const DERIVED_CHAT_SEND_TOKENS = [
    "--chat-wait-bg",
    "--chat-wait-border",
    "--chat-wait-reply-bg",
    "--chat-chosen-bg",
  ] as const;

  const ALL_25_PALETTES = [
    ...JELLY_COLOR_IDS.map((id) => [id, sendColorsOf(id)] as const),
    ["router", ROUTER_SEND_COLORS] as const,
  ];

  it("re-declares every --send-derived chat token inside [style*='--send'] and deletes all obsolete sticky-note CSS", () => {
    expect(rootMatch).not.toBeNull();
    expect(scopedMatch).not.toBeNull();
    for (const prop of DERIVED_CHAT_SEND_TOKENS) {
      expect(rootVars[prop], `:root ${prop}`).toBeDefined();
      expect(scopedVars[prop], `[style*="--send"] ${prop}`).toBe(rootVars[prop]);
    }
    for (const themeProp of ["--color-flagged", "--color-chat-wait", "--color-chat-wait-line", "--color-chat-chosen"]) {
      expect(css, themeProp).toContain(`${themeProp}:`);
    }
    expect(css).not.toContain("--sticky-");
    expect(css).not.toContain(".sticky-");
    expect(css).not.toContain(".router-tray-scroll");
  });

  it("keeps Task Graph Overview fills and status pills on the Settings palette, high-contrast, non-red on flagged, and free of #d92d20", () => {
    const hex = (prop: string) => resolveCssHex(`var(${prop})`, rootVars);
    const white = hex("--background");

    expect(WORK_STATUS_META.done.minimapFill).toBe(hex("--control-positive"));
    expect(WORK_STATUS_META.running.minimapFill).toBe(hex("--control-selected"));
    expect(WORK_STATUS_META.flagged.minimapFill).toBe(hex("--tag-plum-ink"));
    expect(WORK_STATUS_META.failed.minimapFill).toBe(hex("--danger"));
    expect(WORK_STATUS_META.waiting.minimapFill).toBe("#d39a2a");
    expect(WORK_STATUS_META.waiting_pm.minimapFill).toBe("#9b86bd");
    expect(WORK_STATUS_META.pending.minimapFill).toBe("#dadada");
    expect(WORK_STATUS_META.skipped.minimapFill).toBe("#bdbdbd");
    expect(WORK_STATUS_META.cancelled.minimapFill).toBe("#cacaca");
    const neutral = (h: string) => h.slice(1, 3) === h.slice(3, 5) && h.slice(3, 5) === h.slice(5, 7);
    for (const status of ["pending", "skipped", "cancelled"] as const) {
      expect(neutral(WORK_STATUS_META[status].minimapFill), `${status} Overview fill is a pure neutral gray`).toBe(true);
      expect(neutral(hex(`--graph-${status}-bg`)), `${status} pill background is a pure neutral gray`).toBe(true);
    }

    const allStatuses: WorkStatus[] = ["done", "skipped", "running", "waiting", "flagged", "waiting_pm", "failed", "pending", "cancelled"];
    for (const status of allStatuses) {
      expect(WORK_STATUS_META[status].minimapFill).toMatch(/^#[0-9a-f]{6}$/);
      expect(WORK_STATUS_META[status].minimapFill.toLowerCase()).not.toBe("#d92d20");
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
    expect(contrastRatio(WORK_STATUS_META.flagged.minimapFill, white)).toBeGreaterThanOrEqual(4.5);

    const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
    const [fmR, , fmB] = rgb(WORK_STATUS_META.flagged.minimapFill);
    const [fiR, , fiB] = rgb(hex("--graph-flagged-ink"));
    expect(fmB).toBeGreaterThan(fmR);
    expect(fiB).toBeGreaterThan(fiR);
    expect(WORK_STATUS_META.flagged.minimapFill).not.toBe(WORK_STATUS_META.failed.minimapFill);
  });

  it("enforces 100% solid opaque Task Graph tokens, CSS rules, and SVG icons with zero opacity dimming or transparent mixes", () => {
    for (const [name, value] of [...Object.entries(rootVars), ...Object.entries(scopedVars)]) {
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

  it.each(ALL_25_PALETTES)(
    "%s: passes WCAG contrast across chat waiting cards and settled selections",
    (_id, send) => {
      const vars: Record<string, string> = {
        ...rootVars,
        ...scopedVars,
        "--send": send.rest,
        "--send-hover": send.hover,
        "--send-press": send.press,
        "--send-ink": send.ink,
      };
      const hex = (prop: string) => resolveCssHex(`var(${prop})`, vars);

      const fg = hex("--foreground");
      const muted = hex("--muted-foreground");
      const chatWaitBg = hex("--chat-wait-bg");
      const chatWaitReplyBg = hex("--chat-wait-reply-bg");
      const chatChosenBg = hex("--chat-chosen-bg");

      expect(contrastRatio(fg, chatWaitBg)).toBeGreaterThanOrEqual(10.0);
      expect(contrastRatio(muted, chatWaitBg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(fg, chatWaitReplyBg)).toBeGreaterThanOrEqual(12.0);
      expect(contrastRatio(muted, chatWaitReplyBg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(fg, chatChosenBg)).toBeGreaterThanOrEqual(10.0);
      expect(hex("--chat-wait-border")).toMatch(/^#[0-9a-f]{6}$/);
    },
  );
});
