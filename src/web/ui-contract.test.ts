import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vitest";
import { readUiFiles } from "../../test/ui-graph.ts";
import { legacyFindings } from "../../test/ui-legacy-guard.ts";
import {
  ALLOWED_LINE_HEIGHTS,
  ALLOWED_TAILWIND_RADII,
  DARK_COLORS,
  CONCENTRIC_RADIUS_TOLERANCE_PX,
  CONTRAST_PAIRS,
  CONTROL_HEIGHT_REM,
  DEFAULT_UI_SCALE,
  FONT_STACKS,
  FONT_WEIGHTS,
  FORBIDDEN_SCARLET_HEXES,
  ICON_SIZE_REM,
  MOTION_EASING,
  MOTION_MS,
  OPTICAL_ALPHA_ALLOWLIST,
  PHYSICAL_PX_ALLOWLIST,
  RADII_PX,
  SEMANTIC_SPACING_REM,
  SHELL_GEOMETRY_PX,
  SOLID_COLOR_TOKENS,
  SPACE_REM,
  STROKE_PX,
  TYPE_ROLES,
  TYPE_SCALE_REM,
  UI_SCALE_LABELS,
  UI_SCALE_ROOT_PX,
  UI_SCALES,
  type ContrastPair,
  type OpticalAlphaEntry,
  type SemanticSpacingToken,
  type SolidColorToken,
  type SpaceToken,
  type TypeRole,
  type TypeTier,
} from "../shared/ui-tokens.ts";
import {
  ACTION_HIERARCHY,
  CONFIRMATION_TIERS,
  CONTAINMENT_MATRIX,
  INTERACTION_STATES,
  UI_RULE_ID_SET,
  UI_RULE_IDS,
  UI_RULES,
  type UiRule,
} from "../shared/ui-rules.ts";
import {
  LEGACY_UI_PARTS,
  TARGET_ERROR_PLACES,
  TARGET_RULES,
  UI_PART_EXPORTS,
  UI_PARTS,
  UI_PARTS_TO_BUILD, UI_ROW_CONTROLS,
  UI_TARGET,
  type TargetColor,
} from "../shared/ui-target.ts";
import {
  AST_EXPRESSION_WRAPPERS,
  isAstNode,
  objectPropertyKeyName,
  staticStringValue,
  templateElementText,
  unwrapExpression,
  type AstNode,
} from "../../test/ast-guard.ts";
import {
  lineNumberAt,
  splitCssBlocksAndDeclarations,
  stripCssComments,
  type CssBlockSegment,
} from "../../test/css-guard.ts";
import {
  TRANSITIONAL_CSS_BASELINE,
  evaluateTightBaseline,
  findCssMotionViolations,
  findCssNoTextBodyHijack,
  findCssPhysicalPxViolations,
} from "../../test/ui-hig-guard.ts";
import { contrastRatio } from "./lib/palette.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const WEB_DIR = resolve(REPO_ROOT, "src/web");

// Static palette/graphic/manifest data modules whose hex literals are data tables rather than component styling.
const STATIC_HEX_DATA_FILES = new Set([
  "src/web/highlight.ts",
  "src/web/lib/palette.ts",
  "src/web/pwa-manifest.ts",
  "src/web/terminal-model.ts",
  "src/web/ui/icons.ts",
  "src/web/work-status.ts",
]);

interface ContractHit {
  readonly file: string;
  readonly check: string;
  readonly line: number;
  readonly detail: string;
}

function collectWebProductionFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "bench") continue;
      out.push(...collectWebProductionFiles(full));
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.test\.(ts|tsx)$/.test(entry.name) &&
      !/^(?:test|fake)-/.test(entry.name) &&
      !/fixture/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

function parseCssDurationMs(raw: string): number | null {
  const trimmed = raw.trim();
  const ms = /^([0-9]+(?:\.[0-9]+)?)ms$/i.exec(trimmed);
  if (ms !== null) return Number(ms[1]);
  const sec = /^([0-9]+(?:\.[0-9]+)?)s$/i.exec(trimmed);
  if (sec !== null) return Math.round(Number(sec[1]) * 1000);
  return null;
}

function camelToKebab(name: string): string {
  return name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
}

function walkCssBlocks(
  blocks: readonly CssBlockSegment[],
  ancestors: readonly string[],
  visit: (block: CssBlockSegment, ancestors: readonly string[]) => void,
): void {
  for (const block of blocks) {
    visit(block, ancestors);
    walkCssBlocks(block.blocks, [...ancestors, block.header], visit);
  }
}

function checkCssTokenSync(stylesCss: string, limitsSource: string, swiftSource: string): string[] {
  const css = stripCssComments(stylesCss);
  const parsed = splitCssBlocksAndDeclarations(css);
  const errors: string[] = [];

  const rootDecls = new Map<string, string>();
  const themeDecls = new Map<string, string>();
  const typeUtilityDecls = new Map<string, Map<string, string>>();
  const scalePercents = new Map<string, number>();
  let hasDefaultScaleSelector = false;

  walkCssBlocks(parsed.blocks, [], (block, ancestors) => {
    const header = block.header.replace(/\s+/g, " ").trim();
    if (ancestors.length === 0 && header === ":root") {
      for (const decl of block.declarations) rootDecls.set(decl.prop, decl.value);
    }
    if (ancestors.length === 0 && header === "@theme") {
      for (const decl of block.declarations) themeDecls.set(decl.prop, decl.value);
    }
    const utilMatch = /^@utility\s+(type-[a-z0-9-]+)$/.exec(header);
    if (ancestors.length === 0 && utilMatch !== null) {
      const map = new Map<string, string>();
      for (const decl of block.declarations) map.set(decl.prop, decl.value);
      typeUtilityDecls.set(utilMatch[1]!, map);
    }
    const defaultMatch = new RegExp(`^html\\s*,\\s*html\\[data-ui-scale="${DEFAULT_UI_SCALE}"\\]$`).test(header);
    if (defaultMatch) hasDefaultScaleSelector = true;
    for (const scale of UI_SCALES) {
      if (header.includes(`html[data-ui-scale="${scale}"]`)) {
        const fontDecl = block.declarations.find((d) => d.prop === "font-size");
        const pct = fontDecl ? /^([0-9.]+)%$/.exec(fontDecl.value)?.[1] : undefined;
        if (pct !== undefined) scalePercents.set(scale, Number(pct));
      }
    }
  });

  // 1. Bidirectional SOLID_COLOR_TOKENS sync against :root
  for (const [token, expectedHex] of Object.entries(SOLID_COLOR_TOKENS) as [SolidColorToken, string][]) {
    const actual = rootDecls.get(token);
    if (actual === undefined) {
      errors.push(`styles.css :root is missing ${token} (expected ${expectedHex})`);
    } else if (actual.toLowerCase() !== expectedHex.toLowerCase()) {
      errors.push(`styles.css :root ${token} is "${actual}", expected "${expectedHex}"`);
    }
  }
  for (const [prop, value] of rootDecls) {
    if (/^#[0-9a-f]{3,8}$/i.test(value) && !(prop in SOLID_COLOR_TOKENS)) {
      errors.push(`styles.css :root declares solid hex ${prop}: ${value} missing from SOLID_COLOR_TOKENS`);
    }
  }

  // 2. Font stacks
  if (rootDecls.get("--font-ui") !== FONT_STACKS.ui) {
    errors.push(`styles.css :root --font-ui does not match FONT_STACKS.ui`);
  }
  if (rootDecls.get("--font-code") !== FONT_STACKS.code) {
    errors.push(`styles.css :root --font-code does not match FONT_STACKS.code`);
  }

  // 3. Radii in @theme
  for (const [key, px] of Object.entries(RADII_PX)) {
    const prop = `--radius-${key}`;
    const actual = themeDecls.get(prop);
    if (actual !== `${px}px`) {
      errors.push(`styles.css @theme ${prop} is "${actual ?? "<missing>"}", expected "${px}px"`);
    }
  }
  for (const [prop, value] of themeDecls) {
    const m = /^--radius-([a-z0-9-]+)$/.exec(prop);
    if (m !== null && !(m[1]! in RADII_PX)) {
      errors.push(`styles.css @theme declares ${prop}: ${value} missing from RADII_PX`);
    }
  }

  // 4. Bidirectional type scale in @theme (xs is Tailwind's built-in 0.75rem)
  const themeTiers: readonly TypeTier[] = (Object.keys(TYPE_SCALE_REM) as TypeTier[]).filter((tier) => tier !== "xs");
  const allowedThemeTextProps = new Set(themeTiers.map((tier) => `--text-${tier}`));
  for (const tier of themeTiers) {
    const prop = `--text-${tier}`;
    const expected = `${TYPE_SCALE_REM[tier]}rem`;
    const actual = themeDecls.get(prop);
    if (actual !== expected) {
      errors.push(`styles.css @theme ${prop} is "${actual ?? "<missing>"}", expected "${expected}"`);
    }
  }
  for (const [prop, value] of themeDecls) {
    if (prop.startsWith("--text-") && !allowedThemeTextProps.has(prop)) {
      errors.push(`styles.css @theme declares extra ${prop}: ${value} outside TYPE_SCALE_REM`);
    }
  }

  // 4b. Bidirectional SEMANTIC_SPACING_REM and --card-inner-radius sync against :root
  for (const [token, rem] of Object.entries(SEMANTIC_SPACING_REM) as [SemanticSpacingToken, number][]) {
    const expected = `${rem}rem`;
    const actual = rootDecls.get(token);
    if (actual !== expected) {
      errors.push(`styles.css :root ${token} is "${actual ?? "<missing>"}", expected "${expected}"`);
    }
  }
  if (rootDecls.get("--card-inner-radius") !== "calc(var(--radius-panel) - 1px)") {
    errors.push(`styles.css :root --card-inner-radius is "${rootDecls.get("--card-inner-radius") ?? "<missing>"}", expected "calc(var(--radius-panel) - 1px)"`);
  }

  // 4c. Bidirectional @utility type-* sync against TYPE_ROLES
  const expectedTypeUtilities = new Set<string>();
  for (const spec of Object.values(TYPE_ROLES)) {
    expectedTypeUtilities.add(spec.utility);
    const decls = typeUtilityDecls.get(spec.utility);
    if (decls === undefined) {
      errors.push(`styles.css is missing @utility ${spec.utility} declared in TYPE_ROLES`);
      continue;
    }
    const expectedFont = `var(--text-${spec.tier})`;
    if (decls.get("font-size") !== expectedFont) {
      errors.push(`styles.css @utility ${spec.utility} font-size is "${decls.get("font-size") ?? "<missing>"}", expected "${expectedFont}"`);
    }
    if (decls.get("font-weight") !== String(spec.weight)) {
      errors.push(`styles.css @utility ${spec.utility} font-weight is "${decls.get("font-weight") ?? "<missing>"}", expected "${spec.weight}"`);
    }
    if (decls.get("line-height") !== String(spec.lineHeight)) {
      errors.push(`styles.css @utility ${spec.utility} line-height is "${decls.get("line-height") ?? "<missing>"}", expected "${spec.lineHeight}"`);
    }
  }
  for (const utility of typeUtilityDecls.keys()) {
    if (!expectedTypeUtilities.has(utility)) {
      errors.push(`styles.css declares @utility ${utility} missing from TYPE_ROLES`);
    }
  }

  // 5. Shell geometry across styles.css, src/web/limits.ts, and apps/macos/MainWindowController.swift
  const geometryPairs: readonly [string, number][] = [
    ["--topbar-height", SHELL_GEOMETRY_PX.topbarHeight],
    ["--shell-gap", SHELL_GEOMETRY_PX.shellGap],
  ];
  for (const [prop, px] of geometryPairs) {
    if (rootDecls.get(prop) !== `${px}px`) {
      errors.push(`styles.css :root ${prop} is "${rootDecls.get(prop) ?? "<missing>"}", expected "${px}px"`);
    }
  }
  const gapMatch = /SHELL_GAP_PX\s*=\s*SHELL_GEOMETRY_PX\.shellGap\b|SHELL_GAP_PX\s*=\s*(\d+)/.exec(limitsSource);
  if (gapMatch === null || (gapMatch[1] !== undefined && Number(gapMatch[1]) !== SHELL_GEOMETRY_PX.shellGap)) {
    errors.push(`src/web/limits.ts SHELL_GAP_PX does not match SHELL_GEOMETRY_PX.shellGap (${SHELL_GEOMETRY_PX.shellGap})`);
  }
  const swiftMatch = /static let webTopBarHeight:\s*CGFloat\s*=\s*(\d+(?:\.\d+)?)/.exec(swiftSource);
  if (swiftMatch === null || Number(swiftMatch[1]) !== SHELL_GEOMETRY_PX.topbarHeight) {
    errors.push(`apps/macos/MainWindowController.swift webTopBarHeight does not match SHELL_GEOMETRY_PX.topbarHeight (${SHELL_GEOMETRY_PX.topbarHeight})`);
  }

  // 6. Bidirectional MOTION_MS sync against :root
  const expectedMotionProps = new Set<string>();
  for (const [key, ms] of Object.entries(MOTION_MS)) {
    const prop = `--motion-${camelToKebab(key)}`;
    expectedMotionProps.add(prop);
    const actualRaw = rootDecls.get(prop);
    const actualMs = actualRaw !== undefined ? parseCssDurationMs(actualRaw) : null;
    if (actualMs !== ms) {
      errors.push(`styles.css :root ${prop} is "${actualRaw ?? "<missing>"}", expected ${ms}ms`);
    }
  }
  for (const [prop, value] of rootDecls) {
    if (prop.startsWith("--motion-") && !expectedMotionProps.has(prop)) {
      errors.push(`styles.css :root declares ${prop}: ${value} missing from MOTION_MS`);
    }
  }

  // 7. Bidirectional MOTION_EASING sync against :root
  const expectedEaseProps = new Set<string>();
  for (const [key, curve] of Object.entries(MOTION_EASING)) {
    const prop = `--ease-${key}`;
    expectedEaseProps.add(prop);
    const actual = rootDecls.get(prop);
    if (actual === undefined) {
      errors.push(`styles.css :root is missing ${prop} (expected "${curve}")`);
    } else if (actual !== curve) {
      errors.push(`styles.css :root ${prop} is "${actual}", expected "${curve}"`);
    }
  }
  for (const [prop, value] of rootDecls) {
    if (prop.startsWith("--ease-") && !expectedEaseProps.has(prop)) {
      errors.push(`styles.css :root declares ${prop}: ${value} missing from MOTION_EASING`);
    }
  }

  // 8. UI scale percentages
  if (!hasDefaultScaleSelector) {
    errors.push(`styles.css must pair html with html[data-ui-scale="${DEFAULT_UI_SCALE}"]`);
  }
  for (const scale of UI_SCALES) {
    const expectedPct = (UI_SCALE_ROOT_PX[scale] / 16) * 100;
    const actualPct = scalePercents.get(scale);
    if (actualPct !== expectedPct) {
      errors.push(`styles.css html[data-ui-scale="${scale}"] font-size is ${actualPct ?? "<missing>"}%, expected ${expectedPct}%`);
    }
  }

  return errors;
}

// contrastRatio misreads anything but #rrggbb, so such a color never counts as readable.
function meetsContrast(ink: string, ground: string, minRatio: number): boolean {
  return [ink, ground].every((color) => /^#[0-9a-f]{6}$/i.test(color)) && contrastRatio(ink, ground) >= minRatio;
}

function checkContrastPairs(
  tokens: Readonly<Record<SolidColorToken, string>>,
  pairs: readonly ContrastPair[],
  dark = false,
): string[] {
  const errors: string[] = [];
  for (const pair of pairs) {
    const fgHex = tokens[pair.fg];
    const bgHex = tokens[pair.bg];
    const minimum = dark ? pair.darkMinRatio ?? pair.minRatio : pair.minRatio;
    if (!meetsContrast(fgHex, bgHex, minimum)) {
      errors.push(
        `${pair.fg} (${fgHex}) on ${pair.bg} (${bgHex}) [${pair.scope}]: contrast ${contrastRatio(fgHex, bgHex).toFixed(2)}:1, required ${minimum}:1 between #rrggbb colors`,
      );
    }
  }
  return errors;
}

const CSS_HEX_RE = /#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![0-9a-f])/gi;

function findCssBareHex(file: string, rawCss: string): ContractHit[] {
  const css = stripCssComments(rawCss);
  const parsed = splitCssBlocksAndDeclarations(css);
  const hits: ContractHit[] = [];

  walkCssBlocks(parsed.blocks, [], (block, ancestors) => {
    const header = block.header.replace(/\s+/g, " ").trim();
    if (
      header === ":root" ||
      header === "@theme" ||
      header === "@theme inline" ||
      header === '[style*="--send"]' ||
      ancestors.some((a) => a === ":root" || a === "@theme" || a === "@theme inline")
    ) {
      return;
    }
    for (const decl of block.declarations) {
      if (decl.prop === "mask-image" || decl.prop === "-webkit-mask-image") continue;
      const scrubbed = decl.value.replace(/url\([^)]*\)/gi, "");
      for (const match of scrubbed.matchAll(CSS_HEX_RE)) {
        hits.push({
          file,
          check: "css-bare-hex",
          line: lineNumberAt(css, decl.offset),
          detail: `${decl.prop}: ${match[0]} (use a semantic CSS custom property)`,
        });
      }
    }
  });

  return hits;
}

function splitCssRadiusTokens(value: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    if (depth === 0 && (ch === "/" || /\s/.test(ch))) {
      if (cur !== "") {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur !== "") tokens.push(cur);
  return tokens;
}

const ALLOWED_RADIUS_TOKEN_RE =
  /^(?:0(?:px)?|9999px|50%|inherit|initial|unset|var\(--radius-(?:xs|sm|panel|card|menu|bubble|shell|pill)\)|var\(--card-inner-radius\)|calc\(var\(--radius-(?:xs|sm|panel|card|menu|bubble|shell|pill)\)[^)]*\))$/i;

function findCssOffScaleRadius(file: string, rawCss: string): ContractHit[] {
  const css = stripCssComments(rawCss);
  const parsed = splitCssBlocksAndDeclarations(css);
  const hits: ContractHit[] = [];

  walkCssBlocks(parsed.blocks, [], (block) => {
    for (const decl of block.declarations) {
      if (decl.prop !== "border-radius" && !/^border-[a-z-]+-radius$/.test(decl.prop)) continue;
      const cleanValue = decl.value.replace(/\s*!important\s*$/i, "").trim();
      const parts = splitCssRadiusTokens(cleanValue);
      const invalid = parts.filter((part) => !ALLOWED_RADIUS_TOKEN_RE.test(part));
      if (invalid.length > 0) {
        hits.push({
          file,
          check: "css-off-scale-radius",
          line: lineNumberAt(css, decl.offset),
          detail: `${decl.prop}: ${decl.value} (off-scale token: ${invalid.join(", ")})`,
        });
      }
    }
  });

  return hits;
}

const TYPE_TIER_PATTERN = Object.keys(TYPE_SCALE_REM).join("|");
const ALLOWED_FONT_VAR_RE = new RegExp(`^var\\(--text-(?:${TYPE_TIER_PATTERN})\\)$`);

function findCssOffScaleFont(file: string, rawCss: string): ContractHit[] {
  const css = stripCssComments(rawCss);
  const parsed = splitCssBlocksAndDeclarations(css);
  const hits: ContractHit[] = [];

  walkCssBlocks(parsed.blocks, [], (block, ancestors) => {
    const header = block.header.replace(/\s+/g, " ").trim();
    const isScaleRoot = header.includes("html[data-ui-scale=");
    const isCoarseMedia = ancestors.some((a) => /pointer\s*:\s*coarse/i.test(a));
    for (const decl of block.declarations) {
      if (decl.prop !== "font-size") continue;
      const val = decl.value.replace(/\s*!important\s*$/i, "").trim();
      if (ALLOWED_FONT_VAR_RE.test(val) || val === "inherit") continue;
      if (isScaleRoot && /^[0-9.]+%$/.test(val)) continue;
      if (/^[0-9.]+em$/.test(val)) continue;
      if (isCoarseMedia && val === "max(16px, var(--text-body))") continue;
      hits.push({
        file,
        check: "css-off-scale-font",
        line: lineNumberAt(css, decl.offset),
        detail: `font-size: ${decl.value} (use var(--text-${TYPE_TIER_PATTERN}))`,
      });
    }
  });

  return hits;
}

function findCssRawBezier(file: string, rawCss: string): ContractHit[] {
  const css = stripCssComments(rawCss);
  const parsed = splitCssBlocksAndDeclarations(css);
  const hits: ContractHit[] = [];
  const curveHints = Object.keys(MOTION_EASING)
    .map((k) => `--ease-${k}`)
    .join("|");

  walkCssBlocks(parsed.blocks, [], (block, ancestors) => {
    const header = block.header.replace(/\s+/g, " ").trim();
    if (header === ":root" || ancestors.includes(":root")) return;
    for (const decl of block.declarations) {
      for (const match of decl.value.matchAll(/cubic-bezier\([^)]*\)/gi)) {
        hits.push({
          file,
          check: "css-raw-bezier",
          line: lineNumberAt(css, decl.offset),
          detail: `${decl.prop}: ${match[0]} (use var(${curveHints}))`,
        });
      }
    }
  });

  return hits;
}

const PSEUDO_CLASSES_SUFFIX_RE = /^(?::(?!:)[a-z0-9_-]+(?:\([^)]*\))?)*$/i;
const CSS_OPACITY_PROPS = new Set(["opacity", "fill-opacity", "stroke-opacity", "stop-opacity"]);
// Underscore is Tailwind's space escape inside arbitrary values (e.g. shadow-[0_1px_2px_rgb(...)]).
const CSS_COLOR_FN_START_RE = /(?<![a-z0-9-])(rgba|hsla|rgb|hsl|hwb|oklch|oklab|lab|lch|color)\s*\(/gi;

function parseOpacityValue(raw: string): number | null {
  const trimmed = raw.trim();
  if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)%$/.test(trimmed)) {
    return Number(trimmed.slice(0, -1)) / 100;
  }
  if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    return Number(trimmed);
  }
  return null;
}

function splitCssSelectorList(header: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i]!;
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      const trimmed = cur.trim();
      if (trimmed) parts.push(trimmed);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const trimmed = cur.trim();
  if (trimmed) parts.push(trimmed);
  return parts;
}

function extractSubjectSelector(part: string): string {
  let parenDepth = 0;
  let bracketDepth = 0;
  let lastCombinator = -1;
  for (let i = 0; i < part.length; i++) {
    const ch = part[i]!;
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (parenDepth === 0 && bracketDepth === 0 && (ch === " " || ch === ">" || ch === "+" || ch === "~")) {
      lastCombinator = i;
    }
  }
  return part.slice(lastCombinator + 1).trim();
}

function singleSelectorMatchesTarget(part: string, targetSelector: string): boolean {
  if (targetSelector === ":root" || targetSelector === "@utility row-selected") {
    return part === targetSelector;
  }
  const subject = extractSubjectSelector(part);
  if (targetSelector === "[data-scrolling]") {
    return (
      !subject.includes("::") &&
      /^(?:\.[a-z0-9_-]+)?\[data-scrolling\](?::(?!:)[a-z0-9_-]+(?:\([^)]*\))?)*$/i.test(subject)
    );
  }
  if (targetSelector === "::-webkit-scrollbar-thumb") {
    return /::-webkit-scrollbar-thumb(?::(?!:)[a-z0-9_-]+(?:\([^)]*\))?)*$/i.test(subject);
  }
  if (!subject.startsWith(targetSelector)) return false;
  return PSEUDO_CLASSES_SUFFIX_RE.test(subject.slice(targetSelector.length));
}

function isCssAlphaAllowed(
  header: string,
  ancestors: readonly string[],
  prop: string,
  value: string,
  allowlist: readonly OpticalAlphaEntry[],
): boolean {
  const normalized = header.replace(/\s+/g, " ").trim();
  const parts = splitCssSelectorList(normalized);
  const inKeyframes = ancestors.some((a) => /^@(?:-\w+-)?keyframes\b/i.test(a.trim()));

  for (const entry of allowlist) {
    const matchingTargets = entry.cssTargets.filter((t) => t.properties.includes(prop));
    if (matchingTargets.length === 0) continue;

    if (inKeyframes && matchingTargets.some((t) => t.selector === "@keyframes")) {
      return true;
    }

    const nonKeyframeTargets = matchingTargets.filter((t) => t.selector !== "@keyframes");
    if (nonKeyframeTargets.length === 0 || parts.length === 0) continue;
    const allPartsAllowed = parts.every((part) =>
      nonKeyframeTargets.some((t) => singleSelectorMatchesTarget(part, t.selector)),
    );
    if (!allPartsAllowed) continue;

    if (entry.kind === "transient-visibility" && prop === "opacity") {
      const numeric = parseOpacityValue(value);
      if (numeric !== 0 && numeric !== 1) return false;
    }
    return true;
  }
  return false;
}

const CSS_COLOR_MIX_START_RE = /(?<![a-z0-9-])color-mix\s*\(/gi;
const CSS_TRANSPARENT_KEYWORD_RE = /(?<![a-z0-9-])transparent(?![a-z0-9-])/i;

function findTransparentColorMixes(value: string): string[] {
  const found: string[] = [];
  CSS_COLOR_MIX_START_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CSS_COLOR_MIX_START_RE.exec(value)) !== null) {
    const openIdx = match.index + match[0].length - 1;
    let depth = 1;
    let end = openIdx + 1;
    while (end < value.length && depth > 0) {
      const ch = value[end]!;
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      end += 1;
    }
    const slice = value.slice(match.index, end);
    if (CSS_TRANSPARENT_KEYWORD_RE.test(slice)) {
      found.push(slice);
    }
    CSS_COLOR_MIX_START_RE.lastIndex = end;
  }
  return found;
}

function hasTransparentColorMix(value: string): boolean {
  return findTransparentColorMixes(value).length > 0;
}

function findAlphaColorFunctions(value: string): string[] {
  const found: string[] = [];
  CSS_COLOR_FN_START_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CSS_COLOR_FN_START_RE.exec(value)) !== null) {
    const fnName = match[1]!.toLowerCase();
    const openIdx = match.index + match[0].length - 1;
    let depth = 1;
    let end = openIdx + 1;
    let hasTopLevelSlash = false;
    while (end < value.length && depth > 0) {
      const ch = value[end]!;
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      else if (ch === "/" && depth === 1) hasTopLevelSlash = true;
      end += 1;
    }
    if (fnName === "rgba" || fnName === "hsla" || hasTopLevelSlash) {
      found.push(value.slice(match.index, end));
      CSS_COLOR_FN_START_RE.lastIndex = end;
    }
  }
  return found;
}

function findCssDisallowedAlpha(
  file: string,
  rawCss: string,
  allowlist: readonly OpticalAlphaEntry[],
): ContractHit[] {
  const css = stripCssComments(rawCss);
  const parsed = splitCssBlocksAndDeclarations(css);
  const hits: ContractHit[] = [];

  walkCssBlocks(parsed.blocks, [], (block, ancestors) => {
    for (const decl of block.declarations) {
      const cleanVal = decl.value.replace(/\s*!important\s*$/i, "").trim();
      const isNonOneOpacity = CSS_OPACITY_PROPS.has(decl.prop) && parseOpacityValue(cleanVal) !== 1;
      const hasAlphaColor = findAlphaColorFunctions(cleanVal).length > 0 || hasTransparentColorMix(cleanVal);
      if (!isNonOneOpacity && !hasAlphaColor) continue;
      if (isCssAlphaAllowed(block.header, ancestors, decl.prop, cleanVal, allowlist)) continue;
      hits.push({
        file,
        check: "css-disallowed-alpha",
        line: lineNumberAt(css, decl.offset),
        detail: `${block.header.replace(/\s+/g, " ").trim()} { ${decl.prop}: ${decl.value} }`,
      });
    }
  });

  return hits;
}

const TAILWIND_COLOR_UTILITY_RE =
  /^(?:bg|text|border|ring|inset-ring|fill|stroke|outline|divide|decoration|shadow|inset-shadow|drop-shadow|text-shadow|accent|caret|from|via|to|placeholder)-(?:[a-z0-9-]+|(?:[trblxyse]-|bs-|be-|offset-)?(?:\[[^\]]+\]|\([^)]+\)))$/i;
const TAILWIND_TEXT_SIZE_RE =
  /^text-(?:xs|sm|base|lg|[2-9]?xl|minor|body|title)$|^text-\[(?:\d|\.|calc\(|clamp\(|min\(|max\(|length:)/i;
const OPACITY_STYLE_PROPS = new Set([
  "opacity",
  "fillOpacity",
  "strokeOpacity",
  "stopOpacity",
  "fill-opacity",
  "stroke-opacity",
  "stop-opacity",
]);

function allowedTsxTokensForFile(file: string, allowlist: readonly OpticalAlphaEntry[]): Set<string> {
  const normalized = file.replaceAll("\\", "/");
  const out = new Set<string>();
  for (const entry of allowlist) {
    for (const target of entry.tsxTargets) {
      if (target.file === normalized) {
        for (const tok of target.tokens) out.add(tok);
      }
    }
  }
  return out;
}

interface OpacityLiteralHit {
  readonly value: number;
  readonly raw: string;
  readonly start: number;
}

function collectOpacityValues(node: unknown): OpacityLiteralHit[] {
  const expr = unwrapExpression(node);
  if (!expr) return [];
  if (expr.type === "Literal" && typeof expr.value === "number") {
    return [{ value: expr.value, raw: String(expr.value), start: expr.start }];
  }
  if (expr.type === "UnaryExpression" && (expr.operator === "+" || expr.operator === "-")) {
    const inner = unwrapExpression(expr.argument);
    if (inner?.type === "Literal" && typeof inner.value === "number") {
      const val = expr.operator === "-" ? -inner.value : inner.value;
      return [{ value: val, raw: `${expr.operator}${inner.value}`, start: expr.start }];
    }
    return [];
  }
  const strVal = staticStringValue(expr);
  if (strVal !== null) {
    const parsed = parseOpacityValue(strVal);
    if (parsed !== null) {
      return [{ value: parsed, raw: JSON.stringify(strVal), start: expr.start }];
    }
    return [];
  }
  if (expr.type === "TemplateLiteral") {
    const quasis = (expr.quasis as unknown[] | undefined) ?? [];
    const expressions = (expr.expressions as unknown[] | undefined) ?? [];
    if (quasis.length === 2 && expressions.length === 1) {
      const prefix = templateElementText(quasis[0])?.trim() ?? "";
      const suffix = templateElementText(quasis[1])?.trim() ?? "";
      if (prefix === "" && (suffix === "" || suffix === "%")) {
        return collectOpacityValues(expressions[0]).map((hit) =>
          suffix === "%" && !hit.raw.includes("%")
            ? { value: hit.value / 100, raw: `${hit.raw}%`, start: hit.start }
            : hit,
        );
      }
    }
  }
  if (expr.type === "ConditionalExpression") {
    return [...collectOpacityValues(expr.consequent), ...collectOpacityValues(expr.alternate)];
  }
  if (expr.type === "LogicalExpression") {
    return [...collectOpacityValues(expr.left), ...collectOpacityValues(expr.right)];
  }
  if (expr.type === "SequenceExpression" && Array.isArray(expr.expressions) && expr.expressions.length > 0) {
    return collectOpacityValues(expr.expressions[expr.expressions.length - 1]);
  }
  return [];
}

function stripTailwindVariants(token: string): string {
  let bracketDepth = 0;
  let parenDepth = 0;
  let lastColon = -1;
  for (let i = 0; i < token.length; i++) {
    const ch = token[i]!;
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === ":" && bracketDepth === 0 && parenDepth === 0) lastColon = i;
  }
  return token.slice(lastColon + 1);
}

function splitDepthZeroSlash(core: string): [string, string] | null {
  let bracketDepth = 0;
  let parenDepth = 0;
  let lastSlash = -1;
  for (let i = 0; i < core.length; i++) {
    const ch = core[i]!;
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "/" && bracketDepth === 0 && parenDepth === 0) lastSlash = i;
  }
  if (lastSlash <= 0 || lastSlash >= core.length - 1) return null;
  return [core.slice(0, lastSlash), core.slice(lastSlash + 1)];
}

function hasBracketColorAlpha(utility: string): boolean {
  if (!TAILWIND_COLOR_UTILITY_RE.test(utility)) return false;
  const openBracket = utility.indexOf("[");
  if (openBracket === -1 || !utility.endsWith("]")) return false;
  const inner = utility.slice(openBracket + 1, -1);
  return findAlphaColorFunctions(inner).length > 0 || hasTransparentColorMix(inner);
}

function isDisallowedTailwindAlphaToken(token: string): boolean {
  const base = stripTailwindVariants(token);
  const core = base.replace(/^!/, "").replace(/!$/, "");
  if (core === "") return false;

  const arbOpacityProp = /^\[(?:opacity|fill-opacity|stroke-opacity|stop-opacity):([^\]]+)\]$/i.exec(core);
  if (arbOpacityProp !== null) return parseOpacityValue(arbOpacityProp[1]!) !== 1;

  const stdOpacity = /^opacity-(\d+(?:\.\d+)?)$/.exec(core);
  if (stdOpacity !== null) return Number(stdOpacity[1]) !== 100;

  const arbOpacity = /^opacity-\[([^\]]+)\]$/.exec(core);
  if (arbOpacity !== null) return parseOpacityValue(arbOpacity[1]!) !== 1;

  if (/^opacity-\([^)]+\)$/.test(core)) return true;

  const slashParts = splitDepthZeroSlash(core);
  if (slashParts !== null) {
    const [prefix, alpha] = slashParts;
    if (TAILWIND_COLOR_UTILITY_RE.test(prefix) && !TAILWIND_TEXT_SIZE_RE.test(prefix)) {
      if (/^\d+(?:\.\d+)?$/.test(alpha) && Number(alpha) !== 100) return true;
      const arbAlpha = /^\[([^\]]+)\]$/.exec(alpha);
      if (arbAlpha !== null && parseOpacityValue(arbAlpha[1]!) !== 1) return true;
      if (/^\([^)]+\)$/.test(alpha)) return true;
      if (hasBracketColorAlpha(prefix)) return true;
    }
    return false;
  }

  return hasBracketColorAlpha(core);
}

function scanStringForTsxAlpha(
  file: string,
  text: string,
  line: number,
  allowedTokens: ReadonlySet<string>,
  hits: ContractHit[],
): void {
  const unmatchedTokens: string[] = [];
  for (const rawToken of text.split(/\s+/)) {
    const token = rawToken.replace(/^["'`]+|["'`]+$/g, "");
    if (!token) continue;
    if (isDisallowedTailwindAlphaToken(token)) {
      if (!allowedTokens.has(token)) {
        hits.push({ file, check: "tsx-disallowed-alpha", line, detail: token });
      }
      continue;
    }
    unmatchedTokens.push(rawToken);
  }
  const remainder = unmatchedTokens.join(" ");
  for (const snippet of findAlphaColorFunctions(remainder)) {
    if (allowedTokens.has(snippet)) continue;
    hits.push({ file, check: "tsx-disallowed-alpha", line, detail: snippet });
  }
  for (const snippet of findTransparentColorMixes(remainder)) {
    if (allowedTokens.has(snippet)) continue;
    hits.push({ file, check: "tsx-disallowed-alpha", line, detail: snippet });
  }
}

function findTsxDisallowedAlpha(
  file: string,
  source: string,
  allowlist: readonly OpticalAlphaEntry[],
): ContractHit[] {
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file} parse failed: ${errors[0]!.message}`);
  const allowedTokens = allowedTsxTokensForFile(file, allowlist);
  const hits: ContractHit[] = [];

  const visit = (raw: unknown): void => {
    if (Array.isArray(raw)) {
      for (const item of raw) visit(item);
      return;
    }
    if (!isAstNode(raw)) return;
    if (AST_EXPRESSION_WRAPPERS.has(raw.type)) {
      visit(raw.expression);
      return;
    }

    if (raw.type === "JSXAttribute" && isAstNode(raw.name) && typeof raw.name.name === "string" && OPACITY_STYLE_PROPS.has(raw.name.name)) {
      const val = raw.value as AstNode | null;
      const inner = val?.type === "JSXExpressionContainer" ? val.expression : val;
      for (const entry of collectOpacityValues(inner)) {
        if (entry.value !== 1) {
          hits.push({
            file,
            check: "tsx-disallowed-alpha",
            line: lineNumberAt(source, entry.start),
            detail: `${raw.name.name}={${entry.raw}}`,
          });
        }
      }
      visit(raw.value);
      return;
    }

    if (raw.type === "Property" || raw.type === "ObjectProperty") {
      const key = objectPropertyKeyName(raw);
      if (key !== null && OPACITY_STYLE_PROPS.has(key)) {
        for (const entry of collectOpacityValues(raw.value)) {
          if (entry.value !== 1) {
            hits.push({
              file,
              check: "tsx-disallowed-alpha",
              line: lineNumberAt(source, entry.start),
              detail: `${key}: ${entry.raw}`,
            });
          }
        }
      }
    }

    if (raw.type === "BinaryExpression" && raw.operator === "+") {
      const combined = staticStringValue(raw);
      if (combined !== null) {
        scanStringForTsxAlpha(file, combined, lineNumberAt(source, raw.start), allowedTokens, hits);
        return;
      }
    }

    if (raw.type === "Literal" && typeof raw.value === "string") {
      scanStringForTsxAlpha(file, raw.value, lineNumberAt(source, raw.start), allowedTokens, hits);
      return;
    }

    if (raw.type === "TemplateLiteral") {
      const combined = staticStringValue(raw);
      if (combined !== null) {
        scanStringForTsxAlpha(file, combined, lineNumberAt(source, raw.start), allowedTokens, hits);
        return;
      }
      for (const q of (raw.quasis as unknown[] | undefined) ?? []) {
        const chunk = templateElementText(q);
        if (chunk !== null && isAstNode(q)) {
          scanStringForTsxAlpha(file, chunk, lineNumberAt(source, q.start), allowedTokens, hits);
        }
      }
      for (const expr of (raw.expressions as unknown[] | undefined) ?? []) visit(expr);
      return;
    }

    for (const [k, v] of Object.entries(raw)) {
      if (k === "type" || k === "start" || k === "end") continue;
      visit(v);
    }
  };

  visit(program);
  return hits;
}

const TSX_BARE_HEX_RE = /(?<![A-Za-z0-9_/])#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})(?![0-9a-fA-Z_-])/gi;

function findTsxBareHex(file: string, source: string): ContractHit[] {
  const normalized = file.replaceAll("\\", "/");
  if (STATIC_HEX_DATA_FILES.has(normalized)) return [];
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file} parse failed: ${errors[0]!.message}`);
  const hits: ContractHit[] = [];

  const scanText = (text: string, line: number): void => {
    TSX_BARE_HEX_RE.lastIndex = 0;
    for (const match of text.matchAll(TSX_BARE_HEX_RE)) {
      hits.push({ file: normalized, check: "tsx-bare-hex", line, detail: match[0]! });
    }
  };

  const visit = (raw: unknown): void => {
    if (Array.isArray(raw)) {
      for (const item of raw) visit(item);
      return;
    }
    if (!isAstNode(raw)) return;
    if (AST_EXPRESSION_WRAPPERS.has(raw.type)) {
      visit(raw.expression);
      return;
    }
    if (raw.type === "ImportDeclaration" || raw.type === "ExportAllDeclaration") return;
    if (raw.type === "BinaryExpression" && raw.operator === "+") {
      const combined = staticStringValue(raw);
      if (combined !== null) {
        scanText(combined, lineNumberAt(source, raw.start));
        return;
      }
    }
    if (raw.type === "Literal" && typeof raw.value === "string") {
      scanText(raw.value, lineNumberAt(source, raw.start));
      return;
    }
    if (raw.type === "TemplateLiteral") {
      const combined = staticStringValue(raw);
      if (combined !== null) {
        scanText(combined, lineNumberAt(source, raw.start));
        return;
      }
      for (const q of (raw.quasis as unknown[] | undefined) ?? []) {
        const chunk = templateElementText(q);
        if (chunk !== null && isAstNode(q)) scanText(chunk, lineNumberAt(source, q.start));
      }
      for (const expr of (raw.expressions as unknown[] | undefined) ?? []) visit(expr);
      return;
    }
    for (const [k, v] of Object.entries(raw)) {
      if (k === "type" || k === "start" || k === "end") continue;
      visit(v);
    }
  };

  visit(program);
  return hits;
}

function evaluateZeroTolerance(hits: readonly ContractHit[]): string[] {
  const grouped = new Map<string, ContractHit[]>();

  for (const hit of hits) {
    const key = `${hit.file}#${hit.check}`;
    const list = grouped.get(key) ?? [];
    list.push(hit);
    grouped.set(key, list);
  }

  return [...grouped.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, list]) => {
      const sample = list
        .slice(0, 6)
        .map((h) => `L${h.line}:${h.detail}`)
        .join(", ");
      const extra = list.length > 6 ? ` (+${list.length - 6} more)` : "";
      return `${key}: found ${list.length} (zero tolerance) [${sample}${extra}]`;
    });
}

const TARGET_CONTRAST: readonly { ink: TargetColor; on: readonly TargetColor[]; minRatio: number }[] = [
  { ink: "ink", on: ["base", "side", "raised", "own", "hover", "selected", "selectedRow", "press"], minRatio: 7 },
  { ink: "body", on: ["base", "side", "raised", "own", "hover", "selected", "selectedRow", "press"], minRatio: 7 },
  { ink: "link", on: ["base", "raised"], minRatio: 7 },
  { ink: "soft", on: ["base", "side", "raised", "own", "hover"], minRatio: 7 },
  { ink: "softSelected", on: ["selected", "selectedRow"], minRatio: 7 },
  { ink: "softPress", on: ["press"], minRatio: 7 },
  { ink: "onAction", on: ["button", "buttonHover"], minRatio: 7 },
  { ink: "onNeedsYou", on: ["badge"], minRatio: 7 },
  { ink: "disabled", on: ["base", "side"], minRatio: 3 },
  { ink: "needsYou", on: ["base", "side", "hover", "selected"], minRatio: 3 },
  { ink: "onNeedsYou", on: ["needsYou"], minRatio: 4.5 },
  { ink: "onAction", on: ["action", "actionHover"], minRatio: 4.5 },
  { ink: "action", on: ["base"], minRatio: 3 },
];

function checkTargetContrast(palette: Readonly<Record<TargetColor, string>>): string[] {
  return TARGET_CONTRAST.flatMap(({ ink, on, minRatio }) =>
    on
      .filter((ground) => !meetsContrast(palette[ink], palette[ground], minRatio))
      .map((ground) => `${ink} on ${ground} is below ${minRatio}:1 or not a #rrggbb color`),
  );
}

function checkPartFiles(input: {
  parts: Readonly<Record<string, string>>;
  toBuild: Readonly<Record<string, string>>;
  legacy?: Readonly<Record<string, string>>;
  uiFiles: readonly string[];
  exists: (path: string) => boolean;
}): string[] {
  const parts = [...Object.values(input.parts), ...Object.values(input.legacy ?? {})];
  const paths = [...parts, ...Object.values(input.toBuild)];
  return [
    ...paths.filter((path, i) => paths.indexOf(path) !== i).map((path) => `${path} has multiple owners`),
    ...parts.filter((path) => !input.exists(path)).map((path) => `${path} is in UI_PARTS but does not exist`),
    ...Object.values(input.toBuild).filter(input.exists).map((path) => `${path} exists, so move it to UI_PARTS`),
    ...input.uiFiles.filter((path) => !parts.includes(path)).map((path) => `${path} is missing from UI_PARTS`),
  ];
}

function checkPartExports(
  owners: Record<string, (typeof UI_PART_EXPORTS)[keyof typeof UI_PART_EXPORTS]>,
  sources: Record<string, string | null>,
): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const key of new Set([...Object.keys(owners), ...Object.keys(sources)])) {
    const owner = owners[key];
    const source = sources[key];
    if (!owner || source === undefined) {
      errors.push(`${key} needs both a path and an export list`);
      continue;
    }
    const current = [...owner.target ?? [], ...owner.shared ?? [], ...owner.legacy ?? []];
    const planned = [...current, ...owner.pending ?? []];
    if (!planned.length) errors.push(`${key} has no exports`);
    for (const name of planned) {
      if (seen.has(name)) errors.push(`${name} has multiple owners`);
      seen.add(name);
    }
    const parsed = parseSync(`${key}.tsx`, source ?? "");
    if (parsed.errors.length) throw new Error(`${key}: ${parsed.errors[0]!.message}`);
    const actual = parsed.module.staticExports.flatMap(({ entries }) =>
      entries.filter((e) => !e.isType).map((e) => e.exportName.name ?? "*"),
    );
    for (const name of current) if (!actual.includes(name)) errors.push(`${key} does not export ${name}`);
    for (const name of actual) if (!current.includes(name)) errors.push(`${key} has unclassified export ${name}`);
  }
  return errors;
}

describe("UI TypeScript contract and enforcement guards", () => {
  const stylesCss = readFileSync(join(WEB_DIR, "styles.css"), "utf8");
  const limitsSource = readFileSync(join(WEB_DIR, "limits.ts"), "utf8");
  const swiftSource = readFileSync(join(REPO_ROOT, "apps/macos/MainWindowController.swift"), "utf8");
  const webFiles = collectWebProductionFiles(WEB_DIR);

  it("keeps ui-tokens.ts and ui-rules.ts structurally complete, valid, and free of scarlet hexes", () => {
    expect(UI_SCALES).toEqual(["sm", "md", "lg", "xl"]);
    expect(Object.keys(UI_SCALE_LABELS)).toEqual([...UI_SCALES]);
    expect(FONT_WEIGHTS).toEqual([400, 500, 600, 700]);
    expect(STROKE_PX.hairline).toBe(1);
    expect(RADII_PX).toEqual({ xs: 4, sm: 8, panel: 12, card: 16, menu: 20, bubble: 24, shell: 28, pill: 9999 });
    expect(CONCENTRIC_RADIUS_TOLERANCE_PX).toBe(2);
    expect(ALLOWED_TAILWIND_RADII.length).toBeGreaterThanOrEqual(8);
    expect(ALLOWED_TAILWIND_RADII).not.toContain("rounded-tile");
    const spaceKeys = Object.keys(SPACE_REM) as SpaceToken[];
    const typeRoleKeys = Object.keys(TYPE_ROLES) as TypeRole[];
    expect(spaceKeys.length).toBe(13);
    expect(Object.keys(SEMANTIC_SPACING_REM).length).toBe(12);
    expect(PHYSICAL_PX_ALLOWLIST.length).toBe(6);
    expect(Object.keys(ALLOWED_LINE_HEIGHTS).length).toBe(9);
    expect(typeRoleKeys.length).toBe(19);
    expect([TYPE_ROLES.workTitle, TYPE_ROLES.workSection, TYPE_ROLES.workCount, TYPE_ROLES.workLink, TYPE_ROLES.workMeta, TYPE_ROLES.workReference]
      .map(role => [16 * TYPE_SCALE_REM[role.tier], role.weight])).toEqual([[15, 400], [14, 600], [14, 400], [14, 500], [13, 400], [13, 500]]);
    expect(CONTROL_HEIGHT_REM.header).toBe(2.75);
    expect(ICON_SIZE_REM).toEqual({ micro: 0.75, standard: 1, rail: 1.25, hero: 2 });

    const scarletSet = new Set(FORBIDDEN_SCARLET_HEXES.map((h) => h.toLowerCase()));
    const assertValidNonScarletHex = (label: string, hex: string): void => {
      expect(hex, label).toMatch(/^#[0-9a-f]{6}$/);
      expect(scarletSet.has(hex.slice(1).toLowerCase()), `${label} must not be scarlet`).toBe(false);
    };
    for (const [token, hex] of Object.entries(SOLID_COLOR_TOKENS)) {
      assertValidNonScarletHex(token, hex);
    }
    for (const token of ["--graph-edge", "--graph-edge-context", "--graph-edge-path"] as const) {
      assertValidNonScarletHex(`dark ${token}`, DARK_COLORS[token]);
    }

    expect(OPTICAL_ALPHA_ALLOWLIST.map((e) => e.id)).toEqual([
      "elevation-shadows",
      "modal-drawer-scrim",
      "scroll-mask-and-scrollbar",
      "transient-visibility",
    ]);
    const scrollAllowlist = OPTICAL_ALPHA_ALLOWLIST.find((e) => e.id === "scroll-mask-and-scrollbar")!;
    expect(scrollAllowlist.cssTargets).toEqual(
      expect.arrayContaining([
        { selector: "[data-scrolling]", properties: ["scrollbar-color"] },
        { selector: "::-webkit-scrollbar-thumb", properties: ["background"] },
      ]),
    );

    expect(UI_RULES.length).toBeGreaterThanOrEqual(19);
    expect(UI_RULE_ID_SET.size).toBe(UI_RULE_IDS.length);
    for (const rule of UI_RULES as readonly UiRule[]) {
      expect(rule.id).toMatch(/^ui:[a-z][a-z0-9-]*$/);
      expect(rule.rule.trim().length).toBeGreaterThan(0);
      expect(rule.whenToUse.length).toBeGreaterThan(0);
      expect(rule.neverUse.length).toBeGreaterThan(0);
      expect(rule.enforcedBy.length).toBeGreaterThan(0);
    }
    expect(CONTAINMENT_MATRIX.length).toBe(9);
    expect(ACTION_HIERARCHY.length).toBe(6);
    expect(INTERACTION_STATES.length).toBe(8);
    expect(CONFIRMATION_TIERS.map((t) => t.tier)).toEqual([0, 1, 2, 3]);
  });

  it("keeps ui-target.ts readable, on the 2px grid and in step with the part files", () => {
    for (const palette of [...Object.values(UI_TARGET.colors), { ...UI_TARGET.colors.dark, ...UI_TARGET.pictureColors }]) expect(checkTargetContrast(palette)).toEqual([]);
    for (const [part, sizes] of Object.entries(UI_TARGET.rhythmRem)) {
      for (const [name, value] of Object.entries(sizes)) expect(Number.isInteger(value * 8), `${part}.${name}`).toBe(true);
    }
    expect(new Set(TARGET_RULES.map((rule) => rule.id)).size).toBe(TARGET_RULES.length);
    expect(new Set(TARGET_ERROR_PLACES.map((entry) => entry.about)).size).toBe(TARGET_ERROR_PLACES.length);

    const uiFiles = webFiles.map((path) => relative(REPO_ROOT, path).replaceAll("\\", "/")).filter((path) => path.startsWith("src/web/ui/"));
    const exists = (path: string) => existsSync(join(REPO_ROOT, path));
    expect(checkPartFiles({ parts: UI_PARTS, legacy: LEGACY_UI_PARTS, toBuild: UI_PARTS_TO_BUILD, uiFiles, exists })).toEqual([]);
  });

  it("classifies every runtime export once and keeps pending and legacy parts out of the target", () => {
    const sources = Object.fromEntries([
      ...Object.entries(UI_PARTS).map(([key, path]) => [key, readFileSync(join(REPO_ROOT, path), "utf8")]),
      ...Object.keys(UI_PARTS_TO_BUILD).map((key) => [key, null]),
    ]);
    expect(checkPartExports(UI_PART_EXPORTS, sources)).toEqual([]);
    expect(LEGACY_UI_PARTS.icon).toBe("src/web/ui/icons.ts");
    expect(LEGACY_UI_PARTS.taskGraph).toBe("src/web/components/GraphCanvas.tsx");
    expect({ ...UI_PARTS, ...UI_PARTS_TO_BUILD }).not.toHaveProperty("taskGraph");
    expect(UI_PARTS.icon).toBe("src/web/ui/target-icons.ts");
    expect(UI_PART_EXPORTS.icon.target).toHaveLength(65);
    expect(UI_PART_EXPORTS.icon.target).toEqual(expect.arrayContaining(["Maximize2", "Trash2"]));
    expect(UI_PART_EXPORTS.button.legacy).toContain("Button");
    const available = Object.values(UI_PART_EXPORTS).flatMap(({ target = [], shared = [], pending = [] }) => [...target, ...shared, ...pending]);
    expect(available).toEqual(expect.arrayContaining(Object.values(UI_ROW_CONTROLS).flat()));
    const waiting = Object.values(UI_PART_EXPORTS).flatMap(({ pending = [] }) => pending);
    expect(waiting.sort()).toEqual(["TargetDrawer", "TargetTabs"]);
  });

  it("matches legacy appearance and escape routes by file, reachability, kind and snippet", () => {
    const baseline = JSON.parse(readFileSync(join(REPO_ROOT, "test/ui-legacy-baseline.json"), "utf8")) as Record<string, number>;
    const files = [...readUiFiles(REPO_ROOT)].filter(([path]) => /\.tsx?$/.test(path));
    const hits = legacyFindings(files);
    expect(hits.filter(({ check }) => check !== "legacy-renders" && !check.startsWith("legacy-mobile:"))).toEqual([]);
    expect(evaluateTightBaseline(hits, baseline)).toEqual([]);
  });

  const lookFindings = (...args: Parameters<typeof legacyFindings>) => legacyFindings(...args).filter(({ check }) => !/^legacy-(?:(?:unknown|desktop):)?renders$/.test(check));

  it("charges the original TargetButton only until its implementation is activated in the registered file", () => {
    const file = UI_PARTS.button;
    const source = readFileSync(join(REPO_ROOT, file), "utf8");
    const legacy = parseSync(file, source).program.body.find((node) =>
      node.type === "ExportNamedDeclaration" && node.declaration?.type === "FunctionDeclaration" && node.declaration.id?.name === "Button",
    )!;
    const button = source.slice(legacy.start, legacy.end);
    const reference = `export function TargetButton({ kind = "line", size = "default", busy = false, off = false, className, children, onClick, ...props }: TargetButtonProps) {
  const still = busy || off;
  return (
    <button
      data-kind={kind}
      data-size={size}
      data-off={off || undefined}
      aria-busy={busy || undefined}
      aria-disabled={still || undefined}
      className={cn("t-button", className)}
      {...props}
      type="button"
      onClick={(event) => {
        if (still) event.preventDefault();
        else onClick?.(event);
      }}
    >
      <span className="t-button-label"><span className="t-button-text">{children}</span></span>
      {busy && <span className="t-button-busy" aria-hidden="true"><Loader /></span>}
    </button>
  );
}`;
    const pending = { ...UI_PART_EXPORTS, button: { legacy: ["Button"], pending: ["TargetButton"] } };
    const promoted: typeof UI_PART_EXPORTS = { ...UI_PART_EXPORTS, button: { legacy: ["Button"], target: ["TargetButton"] } };
    const scan = (code: string, path: string = file, owners = promoted) =>
      lookFindings([[path, code]], owners).map(({ detail }) => detail);
    const previous = scan(button);
    const additions = scan(reference, file, pending);
    expect(previous).toHaveLength(2);
    expect(additions.map((detail) => detail.split(":")[0])).toEqual(["dynamic-class", "spread", "button"]);
    expect(scan(button + reference)).toEqual(previous);
    expect(scan(reference, "src/web/ui/other.tsx")).toEqual(additions);
    expect(scan(reference.replace("export ", ""))).toEqual(additions);
    expect(scan(reference.replace("TargetButton", "TargetOther"))).toEqual(additions);
    const helper = reference.replace("export function TargetButton", "function helper");
    expect(scan(helper + "\nexport function TargetButton() { return helper(); }")).toEqual(additions);
    expect(scan(helper + "\nexport { helper as TargetButton };")).toEqual(additions);
    const body = reference.slice(reference.indexOf("return ("), -1);
    const changed = button.replace("return <Comp", `if (asChild) ${body}return <Comp`);
    expect(scan(changed + reference)).toEqual([...additions, ...previous]);
    expect(scan('export const TargetButton = () => <button {...props} />, helper = () => <div {...other} />;'))
      .toEqual(["spread:{...other}"]);
  });

  it("follows shared build and runtime entry points and requires a desktop path for desktop ownership", () => {
    const read = (path: string): [string, string] => [path, readFileSync(join(REPO_ROOT, path), "utf8")];
    const manifest = "src/web/pwa-manifest.ts";
    const desktop = "src/web/components/SettingsDialog.tsx";
    const app: [string, string] = ["src/web/App.tsx", 'import "./mobile/m.ts"; import("./next/index.tsx");'];
    const entry: [string, string] = ["src/web/next/index.tsx", 'import "../components/SettingsDialog.tsx";'];
    const dialog: [string, string] = [desktop, 'export const D = <div className="bg-white" />;'];
    const entries = [read("vite.config.ts"), read(manifest), app, entry, dialog];
    const checks = (extra: [string, string][] = []) => lookFindings([...entries, ...extra]).map(({ check }) => check);
    expect(checks()).toEqual(['legacy-mobile:appearance:"#ffffff"', 'legacy-desktop:appearance:"bg-white"']);
    expect(legacyFindings([app, entry, dialog])[0]?.check).toBe("legacy-desktop:renders");
    expect(legacyFindings([["src/web/mobile/Unused.tsx", "export const D = <div />;"]])[0]?.check).toBe("legacy-unknown:renders");
    expect(lookFindings([dialog])[0]?.check).toMatch(/^legacy-unknown:/);
    expect(checks([["src/web/main.tsx", "import(path)"]])).toContain('legacy-unknown:appearance:"bg-white"');
    expect(checks([["src/web/main.tsx", 'export type { D } from "./components/SettingsDialog.tsx";']]))
      .toContain('legacy-desktop:appearance:"bg-white"');
    for (const [entry, code] of [
      ["src/web/main.tsx", 'import("./barrel.ts")'],
      ["src/web/sw.ts", "import(`./barrel.ts`)"],
      ["src/web/mobile/m.ts", 'import("../" + "barrel.ts")'],
    ] as const) {
      expect(checks([
        [entry, code],
        ["src/web/barrel.ts", 'export { D } from "./components/SettingsDialog.tsx";'],
      ])).toContain('legacy-mobile:appearance:"bg-white"');
    }
  });

  it("counts a new icon file as target code, and its old siblings in a mixed file as debt", () => {
    const icons = 'import { createElement } from "react"; const draw = () => createElement("svg"); export const Check = draw();';
    const scan = (path: string, owner: (typeof UI_PART_EXPORTS)["icon"], key: "loader" | "button") =>
      lookFindings([[path, icons]], { ...UI_PART_EXPORTS, [key]: owner }).map(({ detail }) => detail);
    const debt = ['factory:createElement("svg")'];
    expect(scan(UI_PARTS.button, { target: ["Check"] }, "button")).toEqual([]);
    expect(scan(UI_PARTS.button, { target: ["Check"], legacy: ["Button"] }, "button")).toEqual(debt);
    expect(scan(UI_PARTS.button, { pending: ["Check"] }, "button")).toEqual(debt);
    expect(scan("src/web/other.ts", { target: ["Check"] }, "button")).toEqual(debt);
  });

  it("charges renamed factories, raw HTML and every new file that draws, but not data, hooks or providers", () => {
    const scan = (file: string, code: string) => legacyFindings([[file, code]]).map(({ check }) => check);
    expect(scan("src/web/a.ts", 'import { createElement as h } from "react"; export const A = () => h("p");'))
      .toEqual(["legacy-unknown:renders", 'legacy-unknown:factory:h("p")']);
    expect(scan("src/web/a.ts", 'export const put = (el: Element) => { el.innerHTML = "x"; };')).toEqual(["legacy-unknown:html:el.innerHTML"]);
    expect(scan("src/web/a.tsx", "export const A = () => <p>Hi</p>;")).toEqual(["legacy-unknown:renders"]);
    expect(scan("src/web/a.tsx", 'import { createContext } from "react"; const C = createContext(0); export const P = ({ children }) => <C.Provider value={1}>{children}</C.Provider>; export const useC = () => 1;'))
      .toEqual([]);
    expect(scan("src/web/next/chat/A.tsx", 'export const A = () => <p className="bg-red-500">Hi</p>;')).toEqual([]);
  });

  it("does not count what only the desktop reaches as the phone's", () => {
    const app = (loaded: string) => lookFindings([
      ["src/web/App.tsx", `export const open = () => import("${loaded}");`],
      ["src/web/next/index.tsx", 'import { A } from "../a.tsx"; export const Desktop = A;'],
      ["src/web/a.tsx", 'export const A = () => <div className="bg-red-500" />;'],
    ]).map(({ check }) => check);
    expect(app("./next/index.tsx")).toEqual(['legacy-desktop:appearance:"bg-red-500"']);
    expect(app("./a.tsx")).toEqual(['legacy-mobile:appearance:"bg-red-500"']);
  });

  it("never trades legacy hits across paths, kinds, snippets or mobile reachability", () => {
    const style = '<div className="bg-red-500" role="button" />';
    const scan = (jsx: string, file = "a", type = "") => lookFindings([
      ["src/web/App.tsx", `import ${type} { A } from "./${file}.tsx";`],
      [`src/web/${file}.tsx`, `export const A = <>${jsx}</>;`],
    ]);
    const baseline = {
      'src/web/a.tsx#legacy-mobile:appearance:"bg-red-500"': 1,
      'src/web/a.tsx#legacy-mobile:div:role="button"': 1,
    };
    expect(evaluateTightBaseline(scan("\n" + style), baseline)).toEqual([]);
    for (const hits of [
      scan(style, "b"), scan(style, "a", "type"), scan(style + style), scan(style.replace("red", "blue")),
      scan(style.replace('role="button"', "onClick={run}")),
    ]) expect(evaluateTightBaseline(hits, baseline).some((error) => error.includes("new violation"))).toBe(true);
    expect(evaluateTightBaseline(scan(""), baseline)).toHaveLength(2);
  });

  it("keeps the desktop boundary and rule references in sync", () => {
    const boundary = TARGET_RULES.find((r) => r.id === "target:desktop-boundary")!.rule;
    const manual = readFileSync(join(REPO_ROOT, "docs/ui-standard.md"), "utf8");
    expect(manual).toContain(boundary);
    expect(readFileSync(join(REPO_ROOT, "AGENTS.md"), "utf8")).toContain(boundary);
    for (const id of ["target:few-states", "target:rows", "target:settings-rows", "target:buttons", "target:questions", "target:replies"]) {
      expect(manual).toContain(`\`${id}\``);
      expect(TARGET_RULES.some((r) => r.id === id)).toBe(true);
    }
  });

  it("rejects duplicate ownership, missing names, premature exports and unclassified aliases", () => {
    const sources = { a: "export type T = string; export const Button = 1; export { Button as Alias };", b: null };
    expect(checkPartExports({ a: { legacy: ["Button"], shared: ["Alias"] }, b: { pending: ["New"] } }, sources)).toEqual([]);
    expect(checkPartExports({ a: { target: ["Missing"], pending: ["Button"] }, b: { pending: ["Button"] } }, sources)).toEqual([
      "a does not export Missing",
      "a has unclassified export Button",
      "a has unclassified export Alias",
      "Button has multiple owners",
    ]);
    expect(checkPartFiles({ parts: { a: "same" }, legacy: { b: "same" }, toBuild: {}, uiFiles: [], exists: () => true }))
      .toEqual(["same has multiple owners"]);
  });

  it("Check 1: styles.css :root, @theme, scale percentages, limits.ts, and MainWindowController.swift match ui-tokens.ts bidirectionally", () => {
    expect(checkCssTokenSync(stylesCss, limitsSource, swiftSource)).toEqual([]);
  });

  it("Check 2: every CONTRAST_PAIRS combination in SOLID_COLOR_TOKENS meets its WCAG contrast ratio", () => {
    expect(checkContrastPairs(SOLID_COLOR_TOKENS, CONTRAST_PAIRS)).toEqual([]);
  });

  it.each([["dark", DARK_COLORS]] as const)("keeps the %s root palette in sync with its accessible solid colors", (name, palette) => {
    expect(checkContrastPairs(palette, CONTRAST_PAIRS, true)).toEqual([]);
    const root = splitCssBlocksAndDeclarations(stripCssComments(stylesCss));
    const colors = new Map<string, string>();
    walkCssBlocks(root.blocks, [], (block, ancestors) => {
      if (ancestors[0] !== ":root" || block.header.trim() !== `&[data-ui-theme="${name}"]`) return;
      for (const { prop, value } of block.declarations) {
        if (prop in palette || value.startsWith("#")) colors.set(prop, value);
      }
    });
    expect(Object.fromEntries(colors)).toEqual(palette);
  });

  it("Checks 3-8: enforces zero tolerance for bare hex, off-scale radius, off-scale font, raw bezier, and non-allowlisted alpha/opacity", () => {
    const hits: ContractHit[] = [
      ...findCssBareHex("src/web/styles.css", stylesCss),
      ...findCssOffScaleRadius("src/web/styles.css", stylesCss),
      ...findCssOffScaleFont("src/web/styles.css", stylesCss),
      ...findCssRawBezier("src/web/styles.css", stylesCss),
      ...findCssDisallowedAlpha("src/web/styles.css", stylesCss, OPTICAL_ALPHA_ALLOWLIST),
    ];

    for (const absPath of webFiles) {
      const rel = relative(REPO_ROOT, absPath).replaceAll("\\", "/");
      const src = readFileSync(absPath, "utf8");
      hits.push(...findTsxDisallowedAlpha(rel, src, OPTICAL_ALPHA_ALLOWLIST));
      hits.push(...findTsxBareHex(rel, src));
    }

    expect(evaluateZeroTolerance(hits)).toEqual([]);
  });

  it("HIG CSS guards: bans new --text-body hijacks and locks physical px and raw motion durations to zero-slack monotonic baselines", () => {
    expect(findCssNoTextBodyHijack("src/web/styles.css", stylesCss)).toEqual([]);
    const baselineHits = [
      ...findCssPhysicalPxViolations("src/web/styles.css", stylesCss),
      ...findCssMotionViolations("src/web/styles.css", stylesCss),
    ];
    expect(evaluateTightBaseline(baselineHits, TRANSITIONAL_CSS_BASELINE)).toEqual([]);
  });

  describe("isolated negative controls", () => {
    it("Check 1 negative control: catches drifted :root hex, extra undocumented :root hex, wrong @theme radius/font, wrong motion, wrong scale %, and Swift/limits mismatch", () => {
      const mutatedCss = stylesCss
        .replace("--danger: #9c3b2e;", "--danger: #9c3b2f;\n  --undocumented-hex: #112233;")
        .replace("--panel-pad-x: 1.25rem;", "--panel-pad-x: 1rem;")
        .replace("--radius-sm: 8px;", "--radius-sm: 6px;")
        .replace("--text-body: 0.9375rem;", "--text-body: 0.9rem;\n  --text-unregistered: 2.25rem;")
        .replace("--motion-press: 120ms;", "--motion-press: 140ms;")
        .replace("--ease-standard: cubic-bezier(0.4, 0, 0.2, 1);", "--ease-standard: cubic-bezier(0.5, 0, 0.5, 1);\n  --ease-extra: cubic-bezier(0.1, 0.2, 0.3, 1);")
        .replace("font-size: 118.75%;", "font-size: 130%;");
      const mutatedLimits = limitsSource.replace(/SHELL_GAP_PX = [^;]+;/, "SHELL_GAP_PX = 9;");
      const mutatedSwift = swiftSource.replace("webTopBarHeight: CGFloat = 44", "webTopBarHeight: CGFloat = 40");

      const errs = checkCssTokenSync(mutatedCss, mutatedLimits, mutatedSwift);
      expect(errs).toEqual(
        expect.arrayContaining([
          expect.stringContaining("--danger"),
          expect.stringContaining("--undocumented-hex"),
          expect.stringContaining("--panel-pad-x"),
          expect.stringContaining("--radius-sm"),
          expect.stringContaining("--text-body"),
          expect.stringContaining("--text-unregistered"),
          expect.stringContaining("--motion-press"),
          expect.stringContaining("--ease-standard"),
          expect.stringContaining("--ease-extra"),
          expect.stringContaining('html[data-ui-scale="xl"]'),
          expect.stringContaining("SHELL_GAP_PX"),
          expect.stringContaining("webTopBarHeight"),
        ]),
      );
    });

    it("ui-target.ts negative controls: catches unreadable text, a missing part, a part that is already built and an unlisted part", () => {
      expect(checkTargetContrast({ ...UI_TARGET.colors.light, soft: "#666666" })).toContain("soft on base is below 7:1 or not a #rrggbb color");
      expect(checkTargetContrast({ ...UI_TARGET.colors.dark, softPress: "#c0c0c0" })).toContain("softPress on press is below 7:1 or not a #rrggbb color");
      const files = new Set(["src/web/ui/button.tsx", "src/web/ui/toast.tsx", "src/web/ui/extra.tsx"]);
      expect(
        checkPartFiles({
          parts: { button: "src/web/ui/button.tsx", icon: "src/web/ui/icons.ts" },
          toBuild: { toast: "src/web/ui/toast.tsx" },
          uiFiles: ["src/web/ui/button.tsx", "src/web/ui/extra.tsx"],
          exists: (path) => files.has(path),
        }),
      ).toEqual([
        "src/web/ui/icons.ts is in UI_PARTS but does not exist",
        "src/web/ui/toast.tsx exists, so move it to UI_PARTS",
        "src/web/ui/extra.tsx is missing from UI_PARTS",
      ]);
    });

    it.each(["#aaa", "#9a9a9", "#69696980", "rgb(105 105 105)", "gray", ""])("contrast negative control: reports %j, which cannot be measured", (color) => {
      expect(checkTargetContrast({ ...UI_TARGET.colors.light, soft: color })).toContain("soft on base is below 7:1 or not a #rrggbb color");
      const pair: ContrastPair = { fg: "--foreground", bg: "--background", minRatio: 4.5, scope: "text" };
      expect(checkContrastPairs({ ...SOLID_COLOR_TOKENS, "--foreground": color }, [pair])).toHaveLength(1);
      expect(checkContrastPairs({ ...SOLID_COLOR_TOKENS, "--background": color }, [pair])).toHaveLength(1);
    });

    it("Check 2 negative control: catches a contrast pair below its required WCAG threshold", () => {
      const bad = checkContrastPairs(SOLID_COLOR_TOKENS, [
        { fg: "--send-disabled-ink", bg: "--background", minRatio: 4.5, scope: "text" },
      ]);
      expect(bad).toHaveLength(1);
      expect(bad[0]).toContain("--send-disabled-ink");
    });

    it("Check 3 negative control: catches bare hex outside :root/@theme while allowing :root and mask-image", () => {
      const ok = `
        :root { --background: #ffffff; }
        .mask { mask-image: linear-gradient(to bottom, #000, transparent); }
      `;
      expect(findCssBareHex("ok.css", ok)).toEqual([]);

      const bad = `.card { color: #333; border-color: #efeae2; }`;
      expect(findCssBareHex("bad.css", bad).map((h) => h.detail)).toEqual([
        expect.stringContaining("#333"),
        expect.stringContaining("#efeae2"),
      ]);
    });

    it("Check 4 negative control: catches off-scale border-radius while allowing radius tokens, 0, 9999px, and 50%", () => {
      const ok = `
        .ok {
          border-radius: var(--radius-sm);
          border-top-left-radius: var(--card-inner-radius);
          border-end-end-radius: 0;
        }
        .pill { border-radius: 9999px; }
        .dot { border-radius: 50%; }
      `;
      expect(findCssOffScaleRadius("ok.css", ok)).toEqual([]);

      const bad = `
        .a { border-radius: 6px; }
        .b { border-top-right-radius: 3px; }
        .c { border-radius: 10px 0 0 10px; }
      `;
      expect(findCssOffScaleRadius("bad.css", bad).map((h) => h.line)).toEqual([2, 3, 4]);
    });

    it("Check 5 negative control: catches raw font-size while allowing text tokens, scale percentages, relative em, and coarse input floor", () => {
      const ok = `
        html[data-ui-scale="sm"] { font-size: 100%; }
        .ok { font-size: var(--text-minor); }
        code { font-size: 0.88em; }
        @media (pointer: coarse) { input { font-size: max(16px, var(--text-body)); } }
      `;
      expect(findCssOffScaleFont("ok.css", ok)).toEqual([]);

      const bad = `
        .a { font-size: 0.75rem; }
        .b { font-size: 13px; }
      `;
      expect(findCssOffScaleFont("bad.css", bad).map((h) => h.line)).toEqual([2, 3]);
    });

    it("Check 6 negative control: catches raw cubic-bezier outside :root while allowing :root token definitions", () => {
      const ok = `
        :root { --ease-standard: cubic-bezier(0.4, 0, 0.2, 1); }
        .ok { transition: opacity var(--motion-press) var(--ease-standard); }
      `;
      expect(findCssRawBezier("ok.css", ok)).toEqual([]);

      const bad = `.bad { animation: pop 240ms cubic-bezier(0.3, 1.5, 0.6, 1); }`;
      expect(findCssRawBezier("bad.css", bad)).toHaveLength(1);
    });

    it("Check 7a negative control: catches non-allowlisted CSS alpha, modern color functions, percentage/SVG opacity, and selector allowlist bypasses", () => {
      const ok = `
        :root {
          --shadow-dialog: 0 2px 6px rgb(28 25 23 / 0.08);
        }

        .drawer-scrim::before { background-color: rgb(28 25 23 / 0.3); }
        .side-chat-trigger-label { opacity: 0; }
        .side-chat-trigger:hover:not(:disabled) .side-chat-trigger-label { opacity: 1; }
        .messages[data-scrolling] { scrollbar-color: color-mix(in srgb, var(--foreground) 26%, transparent) transparent; }
        .messages[data-scrolling]::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--foreground) 26%, transparent); }
        .messages::-webkit-scrollbar-thumb:hover { background: color-mix(in srgb, var(--foreground) 26%, transparent); }
        .solid { color: oklch(0.5 0.2 240); opacity: 100%; }
        @keyframes fade-in { from { opacity: 0.15; } to { opacity: 1; } }
      `;
      expect(findCssDisallowedAlpha("ok.css", ok, OPTICAL_ALPHA_ALLOWLIST)).toEqual([]);

      const bad = `
        :root { --border: rgb(110 74 0 / 0.14); }
        .btn:disabled { opacity: 0.5; }
        .markdown a { text-decoration-color: color-mix(in srgb, var(--link) 40%, transparent); }
        .side-chat-trigger-label { opacity: 0.5; }
        .card { background: rgba(0, 0, 0, 0.4); }
        .pct { opacity: 50%; }
        .svg-fade { fill-opacity: 0.5; }
        .m1 { color: oklch(0.5 0.2 240 / 0.5); }
        .m2 { color: oklab(0.6 0.1 -0.1 / 50%); }
        .m3 { color: lab(50% 40 59 / 0.4); }
        .m4 { color: lch(50% 40 240 / 0.4); }
        .m5 { color: color(display-p3 1 0.5 0 / 0.5); }
        .m6 { color: oklch(from var(--foreground) l c h / 0.4); }
        .some-card[data-scrolling] { background: rgba(0, 0, 0, 0.5); }
        .messages[data-scrolling] .card { scrollbar-color: rgba(0, 0, 0, 0.5) transparent; }
        .messages::-webkit-scrollbar-track { background: rgba(0, 0, 0, 0.5); }
        .messages::-webkit-scrollbar-thumb .card { background: rgba(0, 0, 0, 0.5); }
        .side-surface .card { --border: rgba(0, 0, 0, 0.5); }
        .side-surface > .card { --border: rgba(0, 0, 0, 0.5); }
        .side-surface.card { --border: rgba(0, 0, 0, 0.5); }
        .side-surface[data-card] { --border: rgba(0, 0, 0, 0.5); }
        .side-surface:hover .card { --border: rgba(0, 0, 0, 0.5); }
        .on-frame .card { --groove-dark: rgba(0, 0, 0, 0.5); }
        .side-chat-trigger-label .child { opacity: 0; }
        .a.b[data-scrolling] { scrollbar-color: rgba(0, 0, 0, 0.5) transparent; }
      `;
      expect(findCssDisallowedAlpha("bad.css", bad, OPTICAL_ALPHA_ALLOWLIST).map((h) => h.line)).toEqual(
        Array.from({ length: 25 }, (_, i) => i + 2),
      );
    });

    it("Check 7b negative control: catches TSX opacity/alpha utilities, Tailwind v4 modifiers, modern color functions, and dynamic JSX/style opacity while honoring exact allowlist", () => {
      const allowedDialog = `export const Overlay = () => <div className="top-0 bg-[rgb(28_25_23_/_0.3)]" />;`;
      expect(findTsxDisallowedAlpha("src/web/ui/dialog.tsx", allowedDialog, OPTICAL_ALPHA_ALLOWLIST)).toEqual([]);

      const disallowedDialogImportant = `export const Overlay = () => <div className="bg-[rgb(28_25_23_/_0.3)]!" />;`;
      expect(findTsxDisallowedAlpha("src/web/ui/dialog.tsx", disallowedDialogImportant, OPTICAL_ALPHA_ALLOWLIST)).toHaveLength(1);

      const allowedInput = `export const Hidden = () => <textarea className="opacity-0" />;`;
      expect(findTsxDisallowedAlpha("src/web/components/ConnectingTerminalInput.tsx", allowedInput, OPTICAL_ALPHA_ALLOWLIST)).toEqual([]);

      const allowedOpaque = `
        export const Solid = () => (
          <div
            className="opacity-100 opacity-100! opacity-[1] opacity-[100%] bg-black/100 bg-black/[1] bg-black/[100%] bg-[color-mix(in_srgb,var(--foreground)_12%,_var(--background))] bg-[color-mix(in_srgb,var(--non-transparent-surface)_50%,_var(--background))] text-xs/5 text-body/6 text-[14px]/5 w-1/2"
            style={{ opacity: 1, color: "oklch(0.5 0.2 240)" }}
          >
            <svg><circle fillOpacity={1} strokeOpacity="100%" style={{ opacity: "100%" }} /></svg>
          </div>
        );
      `;
      expect(findTsxDisallowedAlpha("src/web/components/Solid.tsx", allowedOpaque, OPTICAL_ALPHA_ALLOWLIST)).toEqual([]);

      const bad = `
        export const A = () => <button className={("disabled:opacity-50" as string)} />;
        export const B = () => <div className={("bg-black/55" satisfies string)} />;
        export const C = () => <div className={"bg-" + "background/90"} />;
        export const D = () => <svg><circle fillOpacity={(0.4 as number)} /></svg>;
        export const E = () => <div style={{ ["opacity" as const]: (0.5 as number) }} />;
        export const F = () => <div style={{ backgroundColor: ("rgba(28, 25, 23, 0.5)" as const) }} />;
        export const G = () => <div className="bg-[rgb(28_25_23_/_0.3)]" />;
        export const H = () => <div className="[&_[data-slot=avatar]]:opacity-50" />;
        export const I = () => <div style={{ color: "color-mix(in srgb, var(--link) 40%, transparent)" }} />;
        export const J = () => <div className={(("opacity-0")!)} />;
        export const K = () => <div style={{ opacity: ((0.3 as number)!) }} />;
        export const L = () => <div className={((cn as <T>(x: T) => string)<string>)("opacity-40")} />;
        export const M1 = () => <div className="opacity-[0.5]" />;
        export const M2 = () => <div className="hover:opacity-[.4]" />;
        export const M3 = () => <div className="disabled:opacity-[50%]" />;
        export const M4 = () => <div className="opacity-[var(--dim)]" />;
        export const M5 = () => <div className="opacity-(--dim)" />;
        export const M6 = () => <div className="[opacity:0.5]" />;
        export const N1 = () => <div className="opacity-50!" />;
        export const N2 = () => <div className="hover:!opacity-50" />;
        export const N3 = () => <div className="bg-black/55!" />;
        export const N4 = () => <div className="bg-[rgb(28_25_23_/_0.3)]!" />;
        export const N5 = () => <div className="opacity-[0.5]!" />;
        export const S1 = () => <div className="bg-black/[0.5]" />;
        export const S2 = () => <div className="text-foreground/[50%]" />;
        export const S3 = () => <div className="bg-[#000]/50" />;
        export const S4 = () => <div className="bg-[#1c1917]/[0.4]" />;
        export const S5 = () => <div className="border-t-[#000]/30!" />;
        export const S6 = () => <div className="shadow-black/20" />;
        export const S7 = () => <div className="inset-shadow-black/20" />;
        export const S8 = () => <div className="inset-ring-black/20" />;
        export const S9 = () => <div className="accent-foreground/40" />;
        export const S10 = () => <div className="caret-foreground/40" />;
        export const S11 = () => <div className="from-black/30" />;
        export const S12 = () => <div className="via-background/80" />;
        export const S13 = () => <div className="to-black/[0.5]" />;
        export const S14 = () => <div className="placeholder-foreground/50" />;
        export const S15 = () => <div className="drop-shadow-black/30" />;
        export const S16 = () => <div className="text-shadow-black/30" />;
        export const S17 = () => <div className="bg-(--background)/90" />;
        export const S18 = () => <div className="bg-black/(--alpha)" />;
        export const C1 = () => <div className="bg-[oklch(0.5_0.2_240_/_0.5)]" />;
        export const C2 = () => <div className="border-[oklab(0.6_0.1_-0.1_/_50%)]" />;
        export const C3 = () => <div className="text-[lab(50%_40_59_/_0.4)]" />;
        export const C4 = () => <div className="ring-[lch(50%_40_240_/_0.4)]" />;
        export const C5 = () => <div className="bg-[color(display-p3_1_0.5_0_/_0.5)]" />;
        export const C6 = () => <div style={{ backgroundColor: "oklch(0.5 0.2 240 / 0.5)" }} />;
        export const C7 = () => <div style={{ color: "oklab(0.6 0.1 -0.1 / 0.5)" }} />;
        export const C8 = () => <div style={{ borderColor: "lab(50% 40 59 / 0.5)" }} />;
        export const C9 = () => <div style={{ outlineColor: "lch(50% 40 240 / 0.5)" }} />;
        export const C10 = () => <div style={{ background: "color(display-p3 1 0.5 0 / 0.5)" }} />;
        export const D1 = () => <div style={{ opacity: dimmed ? 0.5 : 1 }} />;
        export const D2 = () => <div style={{ opacity: dimmed ? "50%" : "100%" }} />;
        export const D3 = () => <div style={{ opacity: dimmed && 0.4 }} />;
        export const D4 = () => <div style={{ opacity: custom ?? "60%" }} />;
        export const D5 = () => <div style={{ fillOpacity: (dimmed ? (0.4 as number) : 1)! }} />;
        export const D6 = () => <svg><circle fillOpacity="50%" /></svg>;
        export const D7 = () => <svg><circle strokeOpacity={dimmed ? 0.4 : 1} /></svg>;
        export const D8 = () => <svg><stop stopOpacity={active || "40%"} /></svg>;
        export const D9 = () => <div opacity={cond("opacity-50") ? 1 : 1} />;
        export const D10 = () => <div style={{ opacity: \`\${dimmed ? 50 : 100}%\` }} />;
        export const V1 = () => <div className="opacity-12.5" />;
        export const V2 = () => <div className="bg-black/12.5" />;
        export const V3 = () => <div className="bg-[rgb(0_0_0_/_0.5)]/100" />;
        export const V4 = () => <div className="shadow-[inset_0_0_0_1px_rgb(0_0_0_/_0.12)]" />;
        export const V5 = () => <div className="shadow-[inset_0_0_0_1px_oklch(0.5_0.2_240_/_0.5)]" />;
        export const V6 = () => <div className="bg-[color-mix(in_srgb,var(--foreground)_50%,_transparent)]" />;
        export const V7 = () => <div className="bg-[color-mix(in_srgb,transparent_50%,var(--foreground))]" />;
        export const V8 = () => <div className="[background:color-mix(in_srgb,var(--foreground)_50%,_transparent)]" />;
        export const V9 = () => <div className="shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--foreground)_50%,_transparent)]" />;
        export const V10 = () => <div className="bg-[color-mix(in_srgb,var(--foreground)_50%,_transparent)]/100" />;
      `;
      expect(findTsxDisallowedAlpha("src/web/components/Sample.tsx", bad, OPTICAL_ALPHA_ALLOWLIST).map((h) => h.line)).toEqual(
        Array.from({ length: 71 }, (_, i) => i + 2),
      );

      const multiTransparentMix = `export const Two = () => <div className="[background:color-mix(in_srgb,var(--foreground)_50%,_transparent)] [color:color-mix(in_srgb,transparent_50%,var(--foreground))]" />;`;
      expect(findTsxDisallowedAlpha("src/web/components/Two.tsx", multiTransparentMix, OPTICAL_ALPHA_ALLOWLIST)).toHaveLength(2);

      const subtreeAfterHit = `export const Both = () => <div opacity={cond("bg-black/50") ? 0.5 : 1} />;`;
      expect(findTsxDisallowedAlpha("src/web/components/Both.tsx", subtreeAfterHit, OPTICAL_ALPHA_ALLOWLIST).map((h) => h.detail)).toEqual(
        expect.arrayContaining([expect.stringContaining("0.5"), "bg-black/50"]),
      );
    });

    it("Check 8 negative control: catches bare hex literals in TSX including wrapped and concatenated expressions while ignoring hash routes", () => {
      const ok = `
        export const Link = () => <a href="#/pm/123" className="border-border bg-background" />;
      `;
      expect(findTsxBareHex("src/web/components/Ok.tsx", ok)).toEqual([]);

      const bad = `
        export const A = () => <div className={("border-[#efeae2]" as string)} />;
        export const B = () => <svg><circle fill={"#5a" + "8c6c"} /></svg>;
        export const C = () => <div style={{ color: ("#fff" satisfies string) }} />;
      `;
      expect(findTsxBareHex("src/web/components/Bad.tsx", bad).map((h) => h.line)).toEqual([2, 3, 4]);
    });

    it("Zero-tolerance negative control: rejects any contract violation with file, check, line, and detail, and passes only on zero hits", () => {
      const hits: ContractHit[] = [
        { file: "src/web/a.tsx", check: "tsx-bare-hex", line: 10, detail: "#111" },
        { file: "src/web/a.tsx", check: "tsx-bare-hex", line: 12, detail: "#222" },
      ];
      expect(evaluateZeroTolerance([])).toEqual([]);
      expect(evaluateZeroTolerance(hits)).toEqual([
        "src/web/a.tsx#tsx-bare-hex: found 2 (zero tolerance) [L10:#111, L12:#222]",
      ]);
    });

    it("HIG CSS guards negative controls: catches --text-body hijack, layout physical px, raw motion durations, and loose/exceeded baselines", () => {
      const okCss = `
        :root { --topbar-height: 44px; --motion-press: 120ms; }
        .window-controls-space { height: var(--topbar-height); }
        .pane-handle[data-seam="joint"] { width: 6px; margin-inline: -3px; }
        .panel { padding: var(--panel-pad-top) var(--panel-pad-x); transition: color var(--motion-press) ease-out; }
        @media (pointer: coarse) { .touch-target::after { min-width: 44px; min-height: 44px; } }
        body { font-size: var(--text-minor); }
      `;
      expect(findCssNoTextBodyHijack("ok.css", okCss)).toEqual([]);
      expect(findCssPhysicalPxViolations("ok.css", okCss)).toEqual([]);
      expect(findCssMotionViolations("ok.css", okCss)).toEqual([]);

      expect(findCssPhysicalPxViolations("bad.css", ".pane-handle-grip { width: 11px; height: 32px; }")).toHaveLength(2);
      const overrides = `.pane-handle[data-seam="joint"] { margin-inline: 3px; width: calc(6px + 6px); }`;
      expect(findCssPhysicalPxViolations("bad.css", okCss + overrides)).toHaveLength(2);
      const badCss = `
        [data-shell="desktop"] .chat-text { --text-body: var(--text-minor); }
        [data-router-turn] { --text-body: var(--text-minor); }
        .settings-sheet { --text-body: var(--text-minor); }
        .settings-sheet { [data-router-turn] { --text-body: var(--text-minor); } }
        .panel-box { padding: 12px 20px; width: 28px; }
        .window-controls-space-popover { padding: 12px; }
        .shell-topbar-custom { height: 48px; }
        .pane-handle-custom { width: 12px; }
        .window-controls-space .popover-card { padding: 12px; }
        .turn-progress-item-custom { width: 1.35px; }
        .fade { transition: opacity 150ms ease; animation: pop 240ms linear; }
      `;
      expect(findCssNoTextBodyHijack("bad.css", badCss)).toHaveLength(4);
      expect(findCssPhysicalPxViolations("bad.css", badCss)).toHaveLength(7);
      expect(findCssMotionViolations("bad.css", badCss)).toHaveLength(2);

      const sampleHits = findCssPhysicalPxViolations("bad.css", badCss);
      expect(evaluateTightBaseline(sampleHits, { "bad.css#css-physical-px": 7 })).toEqual([]);
      expect(evaluateTightBaseline(sampleHits, { "bad.css#css-physical-px": 6 })).toEqual([
        expect.stringContaining("found 7 > baseline 6"),
      ]);
      expect(evaluateTightBaseline(sampleHits, { "bad.css#css-physical-px": 8 })).toEqual([
        expect.stringContaining("found 7 < baseline 8"),
      ]);
    });
  });
});
