// 网页扫描守卫：防止 src/web 非测试代码里回潮“直接写定时器数字字面量”“写死单家厂商名”“用标准外的圆角档”或“用 styles.css 没定义的底色”。
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vitest";
import {
  AST_EXPRESSION_WRAPPERS,
  isAstNode,
  memberPropertyName,
  objectPropertyKeyName,
  staticStringValue,
  templateElementText,
  unwrapExpression,
  type AstNode,
} from "../../test/ast-guard.ts";
import { lineNumberAt, splitCssBlocksAndDeclarations, stripCssComments, type CssBlockSegment } from "../../test/css-guard.ts";
import {
  OWN_PART_BASELINE,
  TRANSITIONAL_TSX_SPACING_BASELINE,
  checkButtonIconInvariant,
  evaluateTightBaseline,
  findTsxOffGridSpacing,
  findTsxOwnParts,
} from "../../test/ui-hig-guard.ts";
import { readUiFiles } from "../../test/ui-graph.ts";
import { targetImplementations } from "../../test/ui-legacy-guard.ts";
import { checkUiViews, formatViewIssue } from "../../test/ui-view-guard.ts";
import { UI_PART_EXPORTS } from "../shared/ui-target.ts";
import { ALLOWED_TAILWIND_RADII, FORBIDDEN_SCARLET_HEXES } from "../shared/ui-tokens.ts";
import { VENDOR_LIST } from "../vendors/registry.ts";
import { buttonVariants } from "./ui/button.tsx";

const WEB_DIR = resolve("src/web");
const ownPartsOutsideTargets = (file: string, source: string) => findTsxOwnParts(file, source, (program) => targetImplementations(file, program, UI_PART_EXPORTS));
// Common CSS/UI terms (`cursor`, `pi`) would false-positive unquoted, so they are guarded when quoted.
const UI_COLLISION_WORDS = new Set(["pi", "cursor"]);
const EXTRA_VENDOR_BRAND_WORDS = ["gemini"] as const;

interface VendorTermSource {
  id: string;
  label: string;
  cli: { command: string };
}

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function buildVendorPatterns(specs: readonly VendorTermSource[]): { vendorPattern: RegExp; quotedVendorIdPattern: RegExp } {
  const quotedTerms = [...new Set(specs.flatMap((s) => [s.id, s.cli.command]))];
  const wordTerms = [
    ...new Set([
      ...specs.flatMap((s) => [s.id, s.cli.command, s.label]).filter((term) => !UI_COLLISION_WORDS.has(term.toLowerCase())),
      ...EXTRA_VENDOR_BRAND_WORDS,
    ]),
  ];
  return {
    vendorPattern: new RegExp(`\\b(${wordTerms.map(escapeRe).join("|")})\\b`, "i"),
    quotedVendorIdPattern: new RegExp(`["'\`](${quotedTerms.map(escapeRe).join("|")})["'\`]`),
  };
}

function collectFiles(dir: string, predicate: (name: string) => boolean): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(full, predicate));
    } else if (predicate(entry.name)) {
      files.push(full);
    }
  }
  return files.sort();
}

function collectSourceFiles(dir: string): string[] {
  return collectFiles(dir, (name) => /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name));
}

function collectCssFiles(dir: string): string[] {
  return collectFiles(dir, (name) => /\.css$/.test(name));
}

/** 去掉块注释和行注释（保留换行，方便报出行号）。 */
function stripComments(source: string): string {
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));
  return withoutBlock
    .split("\n")
    .map((line) => line.replace(/(^|\s)\/\/.*$/, ""))
    .join("\n");
}

/**
 * 用 oxc-parser 的语法树找 setTimeout/setInterval（含 window./globalThis. 前缀）的调用，
 * 返回第二个参数是数字字面量（含 -1、`as` 断言、括号包裹）的位置。按调用节点切范围，不会像正则那样跨调用误吞。
 */
function findNumericTimerCalls(fileName: string, source: string): { line: number; text: string }[] {
  const { program, errors } = parseSync(fileName, source);
  if (errors.length > 0) throw new Error(`${fileName} 解析失败：${errors[0]!.message}`);
  const hits: { line: number; text: string }[] = [];
  const timerName = (rawCallee: AstNode): string => {
    const callee = unwrapExpression(rawCallee);
    if (!callee) return "";
    if (callee.type === "Identifier") return callee.name as string;
    return memberPropertyName(callee) ?? "";
  };
  const isNumeric = (rawNode: AstNode): boolean => {
    const node = unwrapExpression(rawNode);
    if (!node) return false;
    if (node.type === "Literal") return typeof node.value === "number";
    if (node.type === "UnaryExpression") return isNumeric(node.argument as AstNode);
    return false;
  };
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!isAstNode(node)) return;
    if (node.type === "CallExpression") {
      const name = timerName(node.callee as AstNode);
      const second = (node.arguments as AstNode[])[1];
      if ((name === "setTimeout" || name === "setInterval") && second !== undefined && isNumeric(second)) {
        hits.push({ line: source.slice(0, node.start).split("\n").length, text: source.slice(node.start, node.end).replace(/\s+/g, " ") });
      }
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(program);
  return hits;
}

const ALLOWED_INFINITE_KEYFRAME_PROPS = new Set(["transform", "opacity", "animation-timing-function"]);
const CSS_ANIMATION_KEYWORDS = new Set([
  "none",
  "infinite",
  "normal",
  "reverse",
  "alternate",
  "alternate-reverse",
  "forwards",
  "backwards",
  "both",
  "running",
  "paused",
  "ease",
  "ease-in",
  "ease-out",
  "ease-in-out",
  "linear",
  "step-start",
  "step-end",
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
]);
const CSS_TIME_OR_NUMBER_RE = /^[+-]?(?:\d+|\d*\.\d+)(?:m?s|%)?$/i;

interface KeyframePropEntry {
  prop: string;
  line: number;
}

interface KeyframeBlock {
  file: string;
  props: KeyframePropEntry[];
}

interface InfiniteAnimRef {
  file: string;
  line: number;
  name: string;
}

function stripCssFunctionCalls(text: string): string {
  let out = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      if (depth === 0) out = out.replace(/[A-Za-z_-][\w-]*$/, "");
      depth += 1;
      continue;
    }
    if (ch === ")" && depth > 0) {
      depth -= 1;
      if (depth === 0) out += " ";
      continue;
    }
    if (depth === 0) out += ch;
  }
  return out;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")" && depth > 0) {
      depth -= 1;
    } else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function unquoteCssIdent(token: string): string {
  if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
    return token.slice(1, -1);
  }
  return token;
}

function extractKeyframeNamesFromAnimationValue(value: string, requireInfiniteKeyword: boolean): string[] {
  const names: string[] = [];
  for (const layer of splitTopLevelCommas(value)) {
    if (requireInfiniteKeyword && !/\binfinite\b/i.test(layer)) continue;
    const stripped = stripCssFunctionCalls(layer).trim();
    if (stripped === "" || /\bnone\b/i.test(stripped)) continue;
    const tokens = stripped.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [];
    const candidates = tokens
      .map(unquoteCssIdent)
      .filter((tok) => tok !== "" && !CSS_ANIMATION_KEYWORDS.has(tok.toLowerCase()) && !CSS_TIME_OR_NUMBER_RE.test(tok));
    if (candidates.length === 0) {
      names.push("<unresolved>");
    } else {
      names.push(...candidates);
    }
  }
  return names;
}

function extractKeyframeNamesFromAnimationNameValue(value: string): string[] {
  const names: string[] = [];
  for (const layer of splitTopLevelCommas(value)) {
    const trimmed = unquoteCssIdent(layer.trim());
    if (trimmed === "" || CSS_ANIMATION_KEYWORDS.has(trimmed.toLowerCase())) continue;
    names.push(trimmed);
  }
  return names;
}

function parseCssAnimations(file: string, rawCss: string): { keyframes: Map<string, KeyframeBlock>; infiniteRefs: InfiniteAnimRef[] } {
  const css = stripCssComments(rawCss);
  const keyframes = new Map<string, KeyframeBlock>();
  const infiniteRefs: InfiniteAnimRef[] = [];

  const walk = (start: number, end: number): void => {
    const { blocks } = splitCssBlocksAndDeclarations(css, start, end);
    for (const block of blocks) {
      const kfMatch = /^@(?:-\w+-)?keyframes\s+([A-Za-z_][\w-]*|"[^"]+"|'[^']+')$/i.exec(block.header);
      if (kfMatch !== null) {
        const name = unquoteCssIdent(kfMatch[1]!);
        const stopBlocks = splitCssBlocksAndDeclarations(css, block.bodyStartOffset, block.bodyStartOffset + block.body.length).blocks;
        const props: KeyframePropEntry[] = [];
        for (const stop of stopBlocks) {
          for (const decl of stop.declarations) {
            if (decl.prop !== "") props.push({ prop: decl.prop, line: lineNumberAt(css, decl.offset) });
          }
        }
        keyframes.set(name, { file, props });
        continue;
      }

      if (block.header.startsWith("@")) {
        walk(block.bodyStartOffset, block.bodyStartOffset + block.body.length);
        continue;
      }

      // Check animation declarations directly on this rule, then recurse in case CSS nesting is used.
      const hasInfiniteIterationCount = block.declarations.some(
        (d) => d.prop === "animation-iteration-count" && /\binfinite\b/i.test(d.value),
      );
      const animNameDecls = block.declarations.filter((d) => d.prop === "animation-name");
      const animShorthandDecls = block.declarations.filter((d) => d.prop === "animation");

      for (const decl of animShorthandDecls) {
        const names = extractKeyframeNamesFromAnimationValue(decl.value, !hasInfiniteIterationCount);
        for (const name of names) {
          infiniteRefs.push({ file, line: lineNumberAt(css, decl.offset), name });
        }
      }

      if (hasInfiniteIterationCount) {
        let foundName = animShorthandDecls.length > 0;
        for (const decl of animNameDecls) {
          const names = extractKeyframeNamesFromAnimationNameValue(decl.value);
          if (names.length > 0) foundName = true;
          for (const name of names) {
            infiniteRefs.push({ file, line: lineNumberAt(css, decl.offset), name });
          }
        }
        if (!foundName) {
          const iterDecl = block.declarations.find((d) => d.prop === "animation-iteration-count" && /\binfinite\b/i.test(d.value))!;
          infiniteRefs.push({ file, line: lineNumberAt(css, iterDecl.offset), name: "<unresolved>" });
        }
      }

      walk(block.bodyStartOffset, block.bodyStartOffset + block.body.length);
    }
  };

  walk(0, css.length);
  return { keyframes, infiniteRefs };
}

function findInfiniteAnimationsInScript(file: string, source: string): InfiniteAnimRef[] {
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file} parse failed: ${errors[0]!.message}`);
  const refs: InfiniteAnimRef[] = [];

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!isAstNode(node)) return;

    if (node.type === "ObjectExpression") {
      const props = node.properties as AstNode[];
      let animVal: { value: string; start: number } | null = null;
      let animNameVal: { value: string; start: number } | null = null;
      let iterInfiniteStart: number | null = null;

      for (const prop of props) {
        const key = objectPropertyKeyName(prop);
        if (key === null) continue;
        const val = staticStringValue(prop.value);
        if (key === "animation" && val !== null) animVal = { value: val, start: prop.start };
        if (key === "animationName" && val !== null) animNameVal = { value: val, start: prop.start };
        if (key === "animationIterationCount" && val !== null && /\binfinite\b/i.test(val)) {
          iterInfiniteStart = prop.start;
        }
      }

      if (animVal !== null) {
        for (const name of extractKeyframeNamesFromAnimationValue(animVal.value, iterInfiniteStart === null)) {
          refs.push({ file, line: lineNumberAt(source, animVal.start), name });
        }
      }
      if (iterInfiniteStart !== null) {
        if (animNameVal !== null) {
          for (const name of extractKeyframeNamesFromAnimationNameValue(animNameVal.value)) {
            refs.push({ file, line: lineNumberAt(source, animNameVal.start), name });
          }
        } else if (animVal === null) {
          refs.push({ file, line: lineNumberAt(source, iterInfiniteStart), name: "<unresolved>" });
        }
      }
    }

    const stringVal =
      node.type === "Literal" && typeof node.value === "string"
        ? node.value
        : node.type === "TemplateElement"
          ? ((node.value as { cooked?: string; raw: string }).cooked ?? (node.value as { raw: string }).raw)
          : null;
    if (stringVal !== null) {
      for (const match of stringVal.matchAll(/\banimate-\[([^\]]+)\]/g)) {
        const raw = match[1]!.replace(/_/g, " ");
        if (/\binfinite\b/i.test(raw)) {
          for (const name of extractKeyframeNamesFromAnimationValue(raw, true)) {
            refs.push({ file, line: lineNumberAt(source, node.start), name });
          }
        }
      }
    }

    for (const value of Object.values(node)) visit(value);
  };

  visit(program);
  return refs;
}

function checkInfiniteAnimations(
  cssInputs: readonly { file: string; content: string }[],
  scriptInputs: readonly { file: string; content: string }[],
): { infiniteRefs: InfiniteAnimRef[]; violations: string[] } {
  const allKeyframes = new Map<string, KeyframeBlock>();
  const allRefs: InfiniteAnimRef[] = [];

  for (const css of cssInputs) {
    const parsed = parseCssAnimations(css.file, css.content);
    for (const [name, block] of parsed.keyframes) allKeyframes.set(name, block);
    allRefs.push(...parsed.infiniteRefs);
  }
  for (const script of scriptInputs) {
    allRefs.push(...findInfiniteAnimationsInScript(script.file, script.content));
  }

  const checked = new Set<string>();
  const violations: string[] = [];
  for (const ref of allRefs) {
    if (ref.name === "<unresolved>") {
      violations.push(`${ref.file}:${ref.line}: infinite animation is missing a statically resolvable @keyframes name`);
      continue;
    }
    const kf = allKeyframes.get(ref.name);
    if (kf === undefined) {
      violations.push(`${ref.file}:${ref.line}: infinite animation references unknown @keyframes "${ref.name}"`);
      continue;
    }
    if (checked.has(ref.name)) continue;
    checked.add(ref.name);
    const seenDisallowed = new Set<string>();
    for (const entry of kf.props) {
      if (!ALLOWED_INFINITE_KEYFRAME_PROPS.has(entry.prop) && !seenDisallowed.has(entry.prop)) {
        seenDisallowed.add(entry.prop);
        violations.push(
          `${kf.file}:${entry.line}: @keyframes ${ref.name} (infinite) animates "${entry.prop}" (only transform, opacity, animation-timing-function allowed)`,
        );
      }
    }
  }
  return { infiniteRefs: allRefs, violations };
}

function findOutlineFocusConflicts(file: string, source: string): { line: number; reason: string }[] {
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file} parse failed: ${errors[0]!.message}`);
  const hits: { line: number; reason: string }[] = [];
  const reported = new Set<number>();
  const OUTLINE_SUPPRESS_RE = /(?:^|\s)(?:(?:focus|focus-visible):)?outline-(?:none|hidden)(?=$|\s)/;
  const FOCUS_VISIBLE_WIDTH_RE = /(?:^|\s)focus-visible:outline-(?:[1-9]\d*|\[[^\]]+\])(?=$|\s)/;
  const FOCUS_VISIBLE_SOLID_RE = /(?:^|\s)focus-visible:outline-solid(?=$|\s)/;

  const collectStrings = (node: unknown, out: string[]): void => {
    if (Array.isArray(node)) {
      for (const item of node) collectStrings(item, out);
      return;
    }
    if (!isAstNode(node)) return;
    if (AST_EXPRESSION_WRAPPERS.has(node.type)) {
      collectStrings(node.expression, out);
      return;
    }
    if (node.type === "Literal" && typeof node.value === "string") {
      out.push(node.value);
      return;
    }
    if (node.type === "TemplateElement") {
      out.push((node.value as { cooked?: string; raw: string }).cooked ?? (node.value as { raw: string }).raw);
      return;
    }
    if (node.type === "TemplateLiteral") {
      for (const q of node.quasis as AstNode[]) collectStrings(q, out);
      for (const expr of node.expressions as AstNode[]) collectStrings(expr, out);
      return;
    }
    if (node.type === "CallExpression") {
      for (const arg of node.arguments as AstNode[]) collectStrings(arg, out);
      return;
    }
    if (node.type === "ConditionalExpression") {
      collectStrings(node.consequent, out);
      collectStrings(node.alternate, out);
      return;
    }
    if (node.type === "LogicalExpression") {
      collectStrings(node.right, out);
    }
  };

  const checkText = (start: number, text: string): void => {
    const line = lineNumberAt(source, start);
    if (reported.has(line)) return;
    if (FOCUS_VISIBLE_SOLID_RE.test(text)) {
      reported.add(line);
      hits.push({ line, reason: "redundant focus-visible:outline-solid workaround; remove outline-none instead" });
      return;
    }
    if (OUTLINE_SUPPRESS_RE.test(text) && FOCUS_VISIBLE_WIDTH_RE.test(text)) {
      reported.add(line);
      hits.push({ line, reason: "outline-none/outline-hidden sets --tw-outline-style: none and hides focus-visible:outline-<width>" });
    }
  };

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!isAstNode(node)) return;
    if (node.type === "JSXAttribute" && isAstNode(node.name) && node.name.name === "className") {
      const parts: string[] = [];
      const value = node.value as AstNode | null;
      if (value !== null) collectStrings(value.type === "JSXExpressionContainer" ? value.expression : value, parts);
      if (parts.length > 0) checkText(node.start, parts.join(" "));
      return;
    }
    if (node.type === "Literal" && typeof node.value === "string") {
      checkText(node.start, node.value);
      return;
    }
    if (node.type === "TemplateLiteral") {
      const parts: string[] = [];
      collectStrings(node, parts);
      checkText(node.start, parts.join(" "));
      return;
    }
    for (const value of Object.values(node)) visit(value);
  };

  visit(program);
  return hits;
}

// Rendered Markdown keeps the conventional neutral quote rule; it marks quoted content, not a status.
const SIDE_BAR_SELECTOR_ALLOWLIST = new Set([".markdown blockquote"]);
const BLOCKQUOTE_ALLOWED_PROPS = new Set(["border-left", "border-left-width", "border-inline-start", "border-inline-start-width"]);
const SIDE_BORDER_PROPS = new Set([
  "border-left",
  "border-left-width",
  "border-right",
  "border-right-width",
  "border-inline-start",
  "border-inline-start-width",
  "border-inline-end",
  "border-inline-end-width",
  "border-inline",
  "border-inline-width",
]);
const INLINE_STYLE_PROP_MAP = new Map<string, string>([
  ["borderLeft", "border-left"],
  ["border-left", "border-left"],
  ["borderLeftWidth", "border-left-width"],
  ["border-left-width", "border-left-width"],
  ["borderRight", "border-right"],
  ["border-right", "border-right"],
  ["borderRightWidth", "border-right-width"],
  ["border-right-width", "border-right-width"],
  ["borderInlineStart", "border-inline-start"],
  ["border-inline-start", "border-inline-start"],
  ["borderInlineStartWidth", "border-inline-start-width"],
  ["border-inline-start-width", "border-inline-start-width"],
  ["borderInlineEnd", "border-inline-end"],
  ["border-inline-end", "border-inline-end"],
  ["borderInlineEndWidth", "border-inline-end-width"],
  ["border-inline-end-width", "border-inline-end-width"],
  ["borderInline", "border-inline"],
  ["border-inline", "border-inline"],
  ["borderInlineWidth", "border-inline-width"],
  ["border-inline-width", "border-inline-width"],
  ["borderWidth", "border-width"],
  ["border-width", "border-width"],
  ["boxShadow", "box-shadow"],
  ["box-shadow", "box-shadow"],
]);
const CSS_LENGTH_UNIT_PX: Readonly<Record<string, number>> = {
  px: 1,
  rem: 16,
  em: 16,
  pt: 96 / 72,
  pc: 16,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  in: 96,
  q: 96 / 101.6,
};
const CSS_ZERO_RE = /^[+-]?(?:0+(?:\.0*)?|\.0+)$/;
const CSS_LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|rem|em|pt|pc|cm|mm|in|q)$/i;
const CSS_MATH_FN_RE = /^(?:calc|min|max|clamp)\(/i;
const CSS_INNER_LENGTH_RE = /([+-]?(?:\d+\.?\d*|\.\d+))(px|rem|em|pt|pc|cm|mm|in|q)\b/gi;
const CSS_FIRST_LENGTH_RE = /([+-]?(?:\d+\.?\d*|\.\d+))(px|rem|em|pt|pc|cm|mm|in|q)\b/i;
const TW_SIDE_BORDER_NUM_RE = /^border-(?:l|r|s|e|x)-(\d+(?:\.\d+)?)$/;
const TW_SIDE_BORDER_ARB_RE = /^border-(?:l|r|s|e|x)-\[(.+)\]$/;
const TW_SHADOW_ARB_RE = /^(inset-)?shadow-\[(.+)\]$/;
const TW_ARB_PROP_RE = /^\[([a-z-]+):(.+)\]$/i;

function cssLengthToPx(token: string): number | null {
  if (CSS_ZERO_RE.test(token)) return 0;
  const m = CSS_LENGTH_RE.exec(token);
  if (!m) return null;
  const factor = CSS_LENGTH_UNIT_PX[m[2]!.toLowerCase()];
  return factor === undefined ? null : Number(m[1]) * factor;
}

function tokenizeCssValue(value: string): string[] {
  const cleaned = value.replace(/!\s*important\s*$/i, "").trim();
  const tokens: string[] = [];
  let start = -1;
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < cleaned.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (start === -1) start = i;
      quote = ch;
    } else if (ch === "(") {
      if (start === -1) start = i;
      depth += 1;
    } else if (ch === ")" && depth > 0) {
      depth -= 1;
    } else if (/\s/.test(ch) && depth === 0) {
      if (start !== -1) {
        tokens.push(cleaned.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) tokens.push(cleaned.slice(start));
  return tokens;
}

function isWideBorderToken(token: string): boolean {
  const low = token.toLowerCase();
  if (low === "medium" || low === "thick") return true;
  const px = cssLengthToPx(token);
  if (px !== null) return Math.abs(px) > 1;
  if (CSS_MATH_FN_RE.test(token)) {
    for (const m of token.matchAll(CSS_INNER_LENGTH_RE)) {
      const factor = CSS_LENGTH_UNIT_PX[m[2]!.toLowerCase()];
      if (factor !== undefined && Math.abs(Number(m[1]) * factor) > 1) return true;
    }
  }
  return false;
}

function isWideBorderValue(value: string): boolean {
  return tokenizeCssValue(value).some(isWideBorderToken);
}

function isSideBarBorderWidthShorthand(value: string): boolean {
  const tokens = tokenizeCssValue(value);
  if (tokens.length === 2) return isWideBorderToken(tokens[1]!) && !isWideBorderToken(tokens[0]!);
  if (tokens.length === 3) return isWideBorderToken(tokens[1]!) && (!isWideBorderToken(tokens[0]!) || !isWideBorderToken(tokens[2]!));
  if (tokens.length === 4) {
    return (isWideBorderToken(tokens[1]!) || isWideBorderToken(tokens[3]!)) && (!isWideBorderToken(tokens[0]!) || !isWideBorderToken(tokens[2]!));
  }
  return false;
}

function findInsetSideBarShadows(value: string, implicitInset = false): string[] {
  const hits: string[] = [];
  for (const rawLayer of splitTopLevelCommas(value)) {
    const tokens = tokenizeCssValue(rawLayer);
    const hasInset = implicitInset || tokens.some((t) => t.toLowerCase() === "inset");
    if (!hasInset) continue;
    const lengths: number[] = [];
    for (const tok of tokens) {
      if (tok.toLowerCase() === "inset") continue;
      const px = cssLengthToPx(tok);
      if (px !== null) {
        lengths.push(px);
      } else if (CSS_MATH_FN_RE.test(tok)) {
        const inner = CSS_FIRST_LENGTH_RE.exec(tok);
        if (inner) lengths.push(Number(inner[1]) * CSS_LENGTH_UNIT_PX[inner[2]!.toLowerCase()]!);
      }
    }
    if (lengths.length < 2) continue;
    const offsetX = lengths[0]!;
    const offsetY = lengths[1]!;
    const blur = lengths[2] ?? 0;
    if (Math.abs(offsetX) > 1 && Math.abs(offsetY) <= 1 && Math.abs(blur) <= 1) {
      hits.push(rawLayer.trim());
    }
  }
  return hits;
}

function checkCssSideBarDeclaration(prop: string, value: string): string[] {
  if (SIDE_BORDER_PROPS.has(prop)) {
    return isWideBorderValue(value) ? [`${prop}: ${value.trim()}`] : [];
  }
  if (prop === "border-width") {
    return isSideBarBorderWidthShorthand(value) ? [`${prop}: ${value.trim()}`] : [];
  }
  if (prop === "box-shadow" || (prop.startsWith("--") && /\binset\b(?!\s*\()/i.test(value))) {
    return findInsetSideBarShadows(value).map((layer) => `${prop}: ${layer}`);
  }
  return [];
}

function splitCssSelectorList(header: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < header.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      const part = header.slice(start, i).replace(/\s+/g, " ").trim();
      if (part) parts.push(part);
      start = i + 1;
    }
  }
  const tail = header.slice(start).replace(/\s+/g, " ").trim();
  if (tail) parts.push(tail);
  return parts;
}

function isAllowlistedSideBarBlock(header: string, ancestors: readonly string[]): boolean {
  if (ancestors.some((a) => !a.startsWith("@"))) return false;
  const selectors = splitCssSelectorList(header);
  return selectors.length > 0 && selectors.every((sel) => SIDE_BAR_SELECTOR_ALLOWLIST.has(sel));
}

function findAccentSideBarsInCss(file: string, rawCss: string): string[] {
  const css = stripCssComments(rawCss);
  const parsed = splitCssBlocksAndDeclarations(css);
  const hits: string[] = [];

  const checkDecls = (header: string, ancestors: readonly string[], decls: readonly { prop: string; value: string; offset: number }[]): void => {
    const allowlisted = header !== "" && isAllowlistedSideBarBlock(header, ancestors);
    const steps = file.replaceAll("\\", "/") === "ui/target.css" && ancestors.length === 0 && header === ".t-steps";
    for (const decl of decls) {
      if (allowlisted && BLOCKQUOTE_ALLOWED_PROPS.has(decl.prop)) continue;
      if (steps && decl.prop === "border-left" && decl.value === "1.5px solid var(--t-hairline)") continue;
      if (steps && (decl.prop.startsWith("border") || decl.prop === "--t-hairline")) {
        hits.push(`${file}:${lineNumberAt(css, decl.offset)}: ${header} ${decl.prop}: ${decl.value}`);
        continue;
      }
      for (const detail of checkCssSideBarDeclaration(decl.prop, decl.value)) {
        hits.push(`${file}:${lineNumberAt(css, decl.offset)}: ${header ? `${header} ` : ""}${detail}`);
      }
    }
  };

  const walk = (blocks: readonly CssBlockSegment[], ancestors: readonly string[]): void => {
    for (const block of blocks) {
      const header = block.header.replace(/\s+/g, " ").trim();
      checkDecls(header, ancestors, block.declarations);
      walk(block.blocks, [...ancestors, header]);
    }
  };

  checkDecls("", [], parsed.declarations);
  walk(parsed.blocks, []);
  return hits;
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
  return token.slice(lastColon + 1).replace(/^!/, "").replace(/!$/, "");
}

function decodeTailwindArbitrary(text: string): string {
  return text.replace(/\\_|_/g, (m) => (m === "\\_" ? "_" : " "));
}

function checkTailwindSideBarToken(rawToken: string): string | null {
  const cleaned = rawToken.replace(/^["'`]+|["'`]+$/g, "");
  if (!cleaned) return null;
  const core = stripTailwindVariants(cleaned);
  const numMatch = TW_SIDE_BORDER_NUM_RE.exec(core);
  if (numMatch) return Number(numMatch[1]) > 1 ? cleaned : null;

  const arbBorderMatch = TW_SIDE_BORDER_ARB_RE.exec(core);
  if (arbBorderMatch) {
    const inner = decodeTailwindArbitrary(arbBorderMatch[1]!).replace(/^length:/i, "");
    return isWideBorderValue(inner) ? cleaned : null;
  }

  const shadowMatch = TW_SHADOW_ARB_RE.exec(core);
  if (shadowMatch) {
    const inner = decodeTailwindArbitrary(shadowMatch[2]!).replace(/^shadow:/i, "");
    return findInsetSideBarShadows(inner, Boolean(shadowMatch[1])).length > 0 ? cleaned : null;
  }

  const propMatch = TW_ARB_PROP_RE.exec(core);
  if (propMatch) {
    const prop = propMatch[1]!.toLowerCase();
    const val = decodeTailwindArbitrary(propMatch[2]!);
    return checkCssSideBarDeclaration(prop, val).length > 0 ? cleaned : null;
  }

  return null;
}

function staticNumberValue(rawNode: unknown): number | null {
  const expr = unwrapExpression(rawNode);
  if (!expr) return null;
  if (expr.type === "Literal" && typeof expr.value === "number") return expr.value;
  if (expr.type === "UnaryExpression" && (expr.operator === "+" || expr.operator === "-")) {
    const inner = staticNumberValue(expr.argument);
    return inner === null ? null : expr.operator === "-" ? -inner : inner;
  }
  return null;
}

function reconstructDynamicString(rawNode: unknown): string | null {
  const expr = unwrapExpression(rawNode);
  if (!expr) return null;
  const exact = staticStringValue(expr);
  if (exact !== null) return exact;
  if (expr.type === "TemplateLiteral") {
    const quasis = (expr.quasis as unknown[] | undefined) ?? [];
    const expressions = (expr.expressions as unknown[] | undefined) ?? [];
    let out = "";
    for (let i = 0; i < quasis.length; i++) {
      const chunk = templateElementText(quasis[i]);
      if (chunk === null) return null;
      out += chunk;
      if (i < expressions.length) out += staticStringValue(expressions[i]) ?? "var(--dyn)";
    }
    return out;
  }
  if (expr.type === "BinaryExpression" && expr.operator === "+") {
    const left = reconstructDynamicString(expr.left);
    const right = reconstructDynamicString(expr.right);
    if (left !== null || right !== null) return `${left ?? "var(--dyn)"}${right ?? "var(--dyn)"}`;
  }
  return null;
}

type StyleCandidate = { kind: "string"; value: string } | { kind: "number"; value: number };

function collectStyleValues(rawNode: unknown, bindings: ReadonlyMap<string, readonly AstNode[]>, seen: Set<string>, out: StyleCandidate[]): void {
  const expr = unwrapExpression(rawNode);
  if (!expr) return;
  const exactStr = staticStringValue(expr);
  if (exactStr !== null) {
    out.push({ kind: "string", value: exactStr });
    return;
  }
  const num = staticNumberValue(expr);
  if (num !== null) {
    out.push({ kind: "number", value: num });
    return;
  }
  if (expr.type === "TemplateLiteral") {
    const approx = reconstructDynamicString(expr);
    if (approx !== null) out.push({ kind: "string", value: approx });
    for (const part of (expr.expressions as unknown[] | undefined) ?? []) collectStyleValues(part, bindings, seen, out);
    return;
  }
  if (expr.type === "BinaryExpression" && expr.operator === "+") {
    const approx = reconstructDynamicString(expr);
    if (approx !== null) out.push({ kind: "string", value: approx });
    collectStyleValues(expr.left, bindings, seen, out);
    collectStyleValues(expr.right, bindings, seen, out);
    return;
  }
  if (expr.type === "ConditionalExpression") {
    collectStyleValues(expr.consequent, bindings, seen, out);
    collectStyleValues(expr.alternate, bindings, seen, out);
    return;
  }
  if (expr.type === "LogicalExpression") {
    collectStyleValues(expr.left, bindings, seen, out);
    collectStyleValues(expr.right, bindings, seen, out);
    return;
  }
  if (expr.type === "Identifier" && typeof expr.name === "string" && !seen.has(expr.name)) {
    const bound = bindings.get(expr.name);
    if (!bound) return;
    seen.add(expr.name);
    for (const rhs of bound) collectStyleValues(rhs, bindings, seen, out);
  }
}

function findAccentSideBarsInScript(file: string, source: string): string[] {
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file} parse failed: ${errors[0]!.message}`);
  const root = program as unknown as AstNode;
  const bindings = new Map<string, AstNode[]>();
  const hits: string[] = [];

  const recordBinding = (id: unknown, rhs: unknown): void => {
    const target = unwrapExpression(id);
    const val = unwrapExpression(rhs);
    if (!target || target.type !== "Identifier" || typeof target.name !== "string" || !val) return;
    const list = bindings.get(target.name) ?? [];
    list.push(val);
    bindings.set(target.name, list);
  };

  const indexBindings = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) indexBindings(item);
      return;
    }
    if (!isAstNode(node) || node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration") return;
    if (node.type === "VariableDeclarator") recordBinding(node.id, node.init);
    else if (node.type === "AssignmentExpression" && node.operator === "=") recordBinding(node.left, node.right);
    else if (node.type === "AssignmentPattern") recordBinding(node.left, node.right);
    for (const [k, v] of Object.entries(node)) {
      if (k !== "type" && k !== "start" && k !== "end") indexBindings(v);
    }
  };
  indexBindings(root);

  const checkStyleProp = (label: string, cssProp: string, rawVal: unknown, offset: number): void => {
    const candidates: StyleCandidate[] = [];
    collectStyleValues(rawVal, bindings, new Set(), candidates);
    const line = lineNumberAt(source, offset);
    for (const candidate of candidates) {
      if (candidate.kind === "number") {
        if (SIDE_BORDER_PROPS.has(cssProp) && Math.abs(candidate.value) > 1) {
          hits.push(`${file}:${line}: ${label}: ${candidate.value}`);
        }
      } else {
        for (const detail of checkCssSideBarDeclaration(cssProp, candidate.value)) {
          hits.push(`${file}:${line}: ${label}: ${detail}`);
        }
      }
    }
  };

  const scanClassText = (text: string, offset: number): void => {
    const line = lineNumberAt(source, offset);
    for (const tok of text.split(/\s+/)) {
      const hit = checkTailwindSideBarToken(tok);
      if (hit !== null) hits.push(`${file}:${line}: ${hit}`);
    }
  };

  const visit = (raw: unknown): void => {
    if (Array.isArray(raw)) {
      for (const item of raw) visit(item);
      return;
    }
    if (!isAstNode(raw) || raw.type === "ImportDeclaration" || raw.type === "ExportAllDeclaration") return;
    if (raw.type.startsWith("TS") && !AST_EXPRESSION_WRAPPERS.has(raw.type)) return;
    if (AST_EXPRESSION_WRAPPERS.has(raw.type)) {
      visit(raw.expression);
      return;
    }

    if (raw.type === "ObjectExpression") {
      for (const prop of (raw.properties as unknown[] | undefined) ?? []) {
        if (!isAstNode(prop)) continue;
        const key = objectPropertyKeyName(prop);
        const cssProp = key !== null ? INLINE_STYLE_PROP_MAP.get(key) : undefined;
        if (cssProp !== undefined) checkStyleProp(key!, cssProp, prop.value, prop.start);
      }
    } else if (raw.type === "AssignmentExpression" && raw.operator === "=") {
      const left = unwrapExpression(raw.left);
      if (left?.type === "MemberExpression") {
        const key = memberPropertyName(left);
        const cssProp = key !== null ? INLINE_STYLE_PROP_MAP.get(key) : undefined;
        if (cssProp !== undefined) checkStyleProp(key!, cssProp, raw.right, raw.start);
      }
    } else if (raw.type === "CallExpression") {
      const callee = unwrapExpression(raw.callee);
      const args = (raw.arguments as unknown[] | undefined) ?? [];
      if (callee?.type === "MemberExpression" && memberPropertyName(callee) === "setProperty" && args.length >= 2) {
        const propName = staticStringValue(args[0])?.trim().toLowerCase();
        const cssProp = propName ? INLINE_STYLE_PROP_MAP.get(propName) : undefined;
        if (cssProp !== undefined) checkStyleProp(propName!, cssProp, args[1], raw.start);
      }
    } else if (raw.type === "BinaryExpression" && raw.operator === "+") {
      const combined = staticStringValue(raw);
      if (combined !== null) {
        scanClassText(combined, raw.start);
        return;
      }
    } else if (raw.type === "Literal" && typeof raw.value === "string") {
      scanClassText(raw.value, raw.start);
      return;
    } else if (raw.type === "TemplateLiteral") {
      const exact = staticStringValue(raw);
      if (exact !== null) {
        scanClassText(exact, raw.start);
        return;
      }
      const approx = reconstructDynamicString(raw);
      if (approx !== null) scanClassText(approx, raw.start);
      for (const expr of (raw.expressions as unknown[] | undefined) ?? []) {
        if (staticStringValue(expr) === null) visit(expr);
      }
      return;
    }

    for (const [k, v] of Object.entries(raw)) {
      if (k !== "type" && k !== "start" && k !== "end") visit(v);
    }
  };

  visit(root);
  return hits;
}

function findAccentSideBars(file: string, source: string, css: boolean): string[] {
  return css ? findAccentSideBarsInCss(file, source) : findAccentSideBarsInScript(file, source);
}

const FORBIDDEN_BRIGHT_RED_RE = new RegExp(
  `#(?:${FORBIDDEN_SCARLET_HEXES.join("|")})(?![0-9a-f])|\\b(?:bg|text|border|ring|fill|stroke|from|to|via|outline|decoration)-red-\\d{2,3}\\b|\\bbtn-solid\\b|\\bbg-danger\\b[^\\n"'\`]*\\btext-(?:white|primary-foreground)\\b|\\btext-(?:white|primary-foreground)\\b[^\\n"'\`]*\\bbg-danger\\b`,
  "i",
);

const RENDER_DATE_NOW_ALLOWLIST = new Set(["useNow.ts", "useRerenderAt.ts"]);
const FUNC_NODE_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const HOOK_NAME_RE = /^use[A-Z0-9]/u;
const COMPONENT_NAME_RE = /^[A-Z]/u;
const REACT_COMPONENT_WRAPPERS = new Set(["memo", "forwardRef"]);
const SYNC_RENDER_ARRAY_METHODS = new Set([
  "map",
  "flatMap",
  "filter",
  "reduce",
  "reduceRight",
  "find",
  "findIndex",
  "some",
  "every",
  "forEach",
]);
const WEB_GLOBAL_OBJS = new Set(["globalThis", "window", "self"]);

function collectReactHelperBindings(root: AstNode): { useMemoNames: Set<string>; wrapperNames: Set<string> } {
  const reactNamespaces = new Set<string>(["React"]);
  const useMemoNames = new Set<string>(["useMemo"]);
  const wrapperNames = new Set<string>(REACT_COMPONENT_WRAPPERS);

  for (const stmt of (root.body as AstNode[] | undefined) ?? []) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    const spec = (stmt.source as { value?: string } | undefined)?.value;
    if (spec !== "react") continue;
    for (const item of (stmt.specifiers as AstNode[] | undefined) ?? []) {
      if ((item.type === "ImportNamespaceSpecifier" || item.type === "ImportDefaultSpecifier") && isAstNode(item.local)) {
        reactNamespaces.add(item.local.name as string);
      } else if (item.type === "ImportSpecifier" && item.importKind !== "type" && isAstNode(item.imported) && isAstNode(item.local)) {
        const imported = (item.imported.name ?? item.imported.value) as string | undefined;
        if (imported === "default") reactNamespaces.add(item.local.name as string);
        else if (imported === "useMemo") useMemoNames.add(item.local.name as string);
        else if (imported && REACT_COMPONENT_WRAPPERS.has(imported)) wrapperNames.add(item.local.name as string);
      }
    }
  }

  const isReactNsExpr = (rawNode: unknown): boolean => {
    const expr = unwrapExpression(rawNode);
    if (!expr) return false;
    if (expr.type === "Identifier") return reactNamespaces.has(expr.name as string);
    if (expr.type === "MemberExpression") {
      return memberPropertyName(expr) === "default" && isReactNsExpr(expr.object);
    }
    return false;
  };

  const recordReactNsPattern = (pattern: AstNode): void => {
    for (const prop of (pattern.properties as AstNode[] | undefined) ?? []) {
      if (prop.type !== "Property") continue;
      const key = objectPropertyKeyName(prop);
      const val = isAstNode(prop.value) ? prop.value : undefined;
      const target = val?.type === "AssignmentPattern" ? (val.left as AstNode | undefined) : val;
      if (!target) continue;
      if (key === "useMemo" && target.type === "Identifier") {
        useMemoNames.add(target.name as string);
      } else if (key && REACT_COMPONENT_WRAPPERS.has(key) && target.type === "Identifier") {
        wrapperNames.add(target.name as string);
      } else if (key === "default") {
        if (target.type === "Identifier") reactNamespaces.add(target.name as string);
        else if (target.type === "ObjectPattern") recordReactNsPattern(target);
      }
    }
  };

  const recordBinding = (id: unknown, initNode: unknown): void => {
    const init = unwrapExpression(initNode);
    if (!isAstNode(id) || !init) return;
    if (id.type === "Identifier") {
      const local = id.name as string;
      if (init.type === "Identifier") {
        if (useMemoNames.has(init.name as string)) useMemoNames.add(local);
        if (wrapperNames.has(init.name as string)) wrapperNames.add(local);
        if (reactNamespaces.has(init.name as string)) reactNamespaces.add(local);
      } else if (isReactNsExpr(init)) {
        reactNamespaces.add(local);
      } else if (init.type === "MemberExpression") {
        const prop = memberPropertyName(init);
        if (prop === "useMemo" && isReactNsExpr(init.object)) useMemoNames.add(local);
        else if (prop && REACT_COMPONENT_WRAPPERS.has(prop) && isReactNsExpr(init.object)) wrapperNames.add(local);
      }
    } else if (id.type === "ObjectPattern" && isReactNsExpr(init)) {
      recordReactNsPattern(id);
    }
  };

  const scan = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) scan(item);
      return;
    }
    if (!isAstNode(node) || node.type === "ImportDeclaration") return;
    if (node.type === "VariableDeclarator") recordBinding(node.id, node.init);
    else if (node.type === "AssignmentExpression" && node.operator === "=") recordBinding(node.left, node.right);
    else if (node.type === "AssignmentPattern") recordBinding(node.left, node.right);
    for (const [key, value] of Object.entries(node)) {
      if (key !== "type" && key !== "start" && key !== "end") scan(value);
    }
  };

  for (let pass = 0; pass < 6; pass++) {
    const before = reactNamespaces.size + useMemoNames.size + wrapperNames.size;
    scan(root);
    if (reactNamespaces.size + useMemoNames.size + wrapperNames.size === before) break;
  }

  return { useMemoNames, wrapperNames };
}

function isReactWrapperCall(node: AstNode, wrapperNames: ReadonlySet<string>): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = unwrapExpression(node.callee);
  if (!callee) return false;
  if (callee.type === "Identifier") return wrapperNames.has(callee.name as string);
  if (callee.type === "MemberExpression") return REACT_COMPONENT_WRAPPERS.has(memberPropertyName(callee) ?? "");
  return false;
}

function isUseMemoCall(node: AstNode, useMemoNames: ReadonlySet<string>): boolean {
  const callee = unwrapExpression(node.callee);
  if (!callee) return false;
  if (callee.type === "Identifier") return useMemoNames.has(callee.name as string);
  if (callee.type === "MemberExpression") return memberPropertyName(callee) === "useMemo";
  return false;
}

function isSyncArrayIterationCall(node: AstNode): boolean {
  const callee = unwrapExpression(node.callee);
  return callee?.type === "MemberExpression" && SYNC_RENDER_ARRAY_METHODS.has(memberPropertyName(callee) ?? "");
}

function containsDirectJsx(node: unknown, useMemoNames: ReadonlySet<string>): boolean {
  if (Array.isArray(node)) return node.some((item) => containsDirectJsx(item, useMemoNames));
  if (!isAstNode(node) || FUNC_NODE_TYPES.has(node.type)) return false;
  if (node.type === "JSXElement" || node.type === "JSXFragment") return true;
  if (node.type === "CallExpression") {
    const callee = unwrapExpression(node.callee);
    const args = (node.arguments as unknown[] | undefined) ?? [];
    if (callee && FUNC_NODE_TYPES.has(callee.type)) {
      return containsDirectJsx(callee.body, useMemoNames) || containsDirectJsx(args, useMemoNames);
    }
    if ((isUseMemoCall(node, useMemoNames) || isSyncArrayIterationCall(node)) && args.length > 0) {
      const cb = unwrapExpression(args[0]);
      if (cb && FUNC_NODE_TYPES.has(cb.type)) {
        if (containsDirectJsx(node.callee, useMemoNames) || containsDirectJsx(cb.body, useMemoNames)) return true;
        for (let i = 1; i < args.length; i++) if (containsDirectJsx(args[i], useMemoNames)) return true;
        return false;
      }
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (containsDirectJsx(value, useMemoNames)) return true;
  }
  return false;
}

function findRenderDateNowCalls(file: string, source: string): { line: number; text: string }[] {
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file} parse failed: ${errors[0]!.message}`);
  const root = program as unknown as AstNode;
  const isTsx = file.endsWith(".tsx");
  const { useMemoNames, wrapperNames } = collectReactHelperBindings(root);
  const hits: { line: number; text: string }[] = [];
  const reportedOffsets = new Set<number>();

  const isGlobalObj = (rawNode: unknown, globalAliases: ReadonlySet<string>): boolean => {
    const expr = unwrapExpression(rawNode);
    if (!expr) return false;
    if (expr.type === "Identifier") return globalAliases.has(expr.name as string);
    if (expr.type === "MemberExpression") {
      const prop = memberPropertyName(expr);
      return prop !== null && WEB_GLOBAL_OBJS.has(prop) && isGlobalObj(expr.object, globalAliases);
    }
    return false;
  };
  const isDateRef = (rawNode: unknown, globalAliases: ReadonlySet<string>, dateAliases: ReadonlySet<string>): boolean => {
    const expr = unwrapExpression(rawNode);
    if (!expr) return false;
    if (expr.type === "Identifier") return expr.name === "Date" || dateAliases.has(expr.name as string);
    if (expr.type === "MemberExpression") {
      return isGlobalObj(expr.object, globalAliases) && memberPropertyName(expr) === "Date";
    }
    return false;
  };
  const isDateNowRef = (
    rawNode: unknown,
    globalAliases: ReadonlySet<string>,
    dateAliases: ReadonlySet<string>,
    nowAliases: ReadonlySet<string>,
  ): boolean => {
    const expr = unwrapExpression(rawNode);
    if (!expr) return false;
    if (expr.type === "Identifier") return nowAliases.has(expr.name as string);
    if (expr.type === "MemberExpression") {
      return isDateRef(expr.object, globalAliases, dateAliases) && memberPropertyName(expr) === "now";
    }
    if (expr.type === "CallExpression") {
      const callee = unwrapExpression(expr.callee);
      return callee?.type === "MemberExpression" && memberPropertyName(callee) === "bind"
        && isDateNowRef(callee.object, globalAliases, dateAliases, nowAliases);
    }
    return false;
  };
  const isDateNowCallee = (
    rawNode: unknown,
    globalAliases: ReadonlySet<string>,
    dateAliases: ReadonlySet<string>,
    nowAliases: ReadonlySet<string>,
  ): boolean => {
    if (isDateNowRef(rawNode, globalAliases, dateAliases, nowAliases)) return true;
    const expr = unwrapExpression(rawNode);
    if (expr?.type === "MemberExpression") {
      const method = memberPropertyName(expr);
      if ((method === "call" || method === "apply") && isDateNowRef(expr.object, globalAliases, dateAliases, nowAliases)) return true;
    }
    return false;
  };

  const recordDatePattern = (pattern: AstNode, nowAliases: Set<string>): void => {
    for (const prop of (pattern.properties as AstNode[] | undefined) ?? []) {
      if (prop.type !== "Property") continue;
      const key = objectPropertyKeyName(prop);
      const val = isAstNode(prop.value) ? prop.value : undefined;
      const target = val?.type === "AssignmentPattern" ? (val.left as AstNode | undefined) : val;
      if (key === "now" && target?.type === "Identifier") nowAliases.add(target.name as string);
    }
  };

  const recordClockAlias = (
    id: unknown,
    initNode: unknown,
    globalAliases: Set<string>,
    dateAliases: Set<string>,
    nowAliases: Set<string>,
  ): void => {
    const init = unwrapExpression(initNode);
    if (!isAstNode(id) || !init) return;
    if (id.type === "Identifier") {
      const local = id.name as string;
      if (isDateNowRef(init, globalAliases, dateAliases, nowAliases)) nowAliases.add(local);
      else if (isDateRef(init, globalAliases, dateAliases)) dateAliases.add(local);
      else if (isGlobalObj(init, globalAliases)) globalAliases.add(local);
    } else if (id.type === "ObjectPattern") {
      const fromDate = isDateRef(init, globalAliases, dateAliases);
      const fromGlobal = isGlobalObj(init, globalAliases);
      if (fromDate) {
        recordDatePattern(id, nowAliases);
        return;
      }
      if (!fromGlobal) return;
      for (const prop of (id.properties as AstNode[] | undefined) ?? []) {
        if (prop.type !== "Property") continue;
        const key = objectPropertyKeyName(prop);
        const val = isAstNode(prop.value) ? prop.value : undefined;
        const target = val?.type === "AssignmentPattern" ? (val.left as AstNode | undefined) : val;
        if (!target || key !== "Date") continue;
        if (target.type === "Identifier") dateAliases.add(target.name as string);
        else if (target.type === "ObjectPattern") recordDatePattern(target, nowAliases);
      }
    }
  };

  const scanRenderBody = (
    node: unknown,
    globalAliases: Set<string>,
    dateAliases: Set<string>,
    nowAliases: Set<string>,
  ): void => {
    if (Array.isArray(node)) {
      for (const item of node) scanRenderBody(item, globalAliases, dateAliases, nowAliases);
      return;
    }
    if (!isAstNode(node) || (node.type.startsWith("TS") && !AST_EXPRESSION_WRAPPERS.has(node.type))) return;
    if (AST_EXPRESSION_WRAPPERS.has(node.type)) return scanRenderBody(node.expression, globalAliases, dateAliases, nowAliases);
    if (FUNC_NODE_TYPES.has(node.type)) return;

    if (node.type === "VariableDeclarator") {
      recordClockAlias(node.id, node.init, globalAliases, dateAliases, nowAliases);
    } else if (node.type === "AssignmentExpression" && node.operator === "=") {
      recordClockAlias(node.left, node.right, globalAliases, dateAliases, nowAliases);
    } else if (node.type === "AssignmentPattern") {
      recordClockAlias(node.left, node.right, globalAliases, dateAliases, nowAliases);
    }

    if (node.type === "CallExpression") {
      if (isDateNowCallee(node.callee, globalAliases, dateAliases, nowAliases) && !reportedOffsets.has(node.start)) {
        reportedOffsets.add(node.start);
        hits.push({
          line: lineNumberAt(source, node.start),
          text: source.slice(node.start, node.end).replace(/\s+/g, " "),
        });
      }
      const callee = unwrapExpression(node.callee);
      const args = (node.arguments as unknown[] | undefined) ?? [];
      if (callee && FUNC_NODE_TYPES.has(callee.type)) {
        scanRenderBody(callee.params, new Set(globalAliases), new Set(dateAliases), new Set(nowAliases));
        scanRenderBody(callee.body, new Set(globalAliases), new Set(dateAliases), new Set(nowAliases));
        scanRenderBody(args, globalAliases, dateAliases, nowAliases);
        return;
      }
      if ((isUseMemoCall(node, useMemoNames) || isSyncArrayIterationCall(node)) && args.length > 0) {
        const cb = unwrapExpression(args[0]);
        if (cb && FUNC_NODE_TYPES.has(cb.type)) {
          scanRenderBody(node.callee, globalAliases, dateAliases, nowAliases);
          scanRenderBody(cb.params, new Set(globalAliases), new Set(dateAliases), new Set(nowAliases));
          scanRenderBody(cb.body, new Set(globalAliases), new Set(dateAliases), new Set(nowAliases));
          for (let i = 1; i < args.length; i++) scanRenderBody(args[i], globalAliases, dateAliases, nowAliases);
          return;
        }
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (key !== "type" && key !== "start" && key !== "end") {
        scanRenderBody(value, globalAliases, dateAliases, nowAliases);
      }
    }
  };

  const fileGlobalAliases = new Set<string>(WEB_GLOBAL_OBJS);
  const fileDateAliases = new Set<string>();
  const fileNowAliases = new Set<string>();
  const topLevelFns = new Map<string, AstNode>();
  for (const stmt of (root.body as AstNode[] | undefined) ?? []) {
    const inner = stmt.type === "ExportNamedDeclaration" && isAstNode(stmt.declaration) ? stmt.declaration : stmt;
    if (inner.type === "FunctionDeclaration" && isAstNode(inner.id) && typeof inner.id.name === "string") {
      topLevelFns.set(inner.id.name, inner);
    } else if (inner.type === "VariableDeclaration") {
      for (const decl of (inner.declarations as AstNode[] | undefined) ?? []) {
        recordClockAlias(decl.id, decl.init, fileGlobalAliases, fileDateAliases, fileNowAliases);
        const init = unwrapExpression(decl.init);
        if (isAstNode(decl.id) && decl.id.type === "Identifier" && init && FUNC_NODE_TYPES.has(init.type)) {
          topLevelFns.set(decl.id.name as string, init);
        }
      }
    } else if (inner.type === "ExpressionStatement") {
      const expr = unwrapExpression(inner.expression);
      if (expr?.type === "AssignmentExpression" && expr.operator === "=") {
        recordClockAlias(expr.left, expr.right, fileGlobalAliases, fileDateAliases, fileNowAliases);
      }
    }
  }

  const visitedWrappedFns = new Set<AstNode>();
  const walkForComponentsAndHooks = (node: unknown, inferredName: string | null, wrappedInReactHelper: boolean): void => {
    if (Array.isArray(node)) {
      for (const item of node) walkForComponentsAndHooks(item, null, false);
      return;
    }
    if (!isAstNode(node) || node.type === "ImportDeclaration" || (node.type.startsWith("TS") && !AST_EXPRESSION_WRAPPERS.has(node.type))) return;
    if (AST_EXPRESSION_WRAPPERS.has(node.type)) {
      walkForComponentsAndHooks(node.expression, inferredName, wrappedInReactHelper);
      return;
    }

    if (node.type === "VariableDeclarator") {
      const name = isAstNode(node.id) && node.id.type === "Identifier" ? (node.id.name as string) : null;
      walkForComponentsAndHooks(node.init, name, false);
      return;
    }
    if (node.type === "ExportDefaultDeclaration") {
      walkForComponentsAndHooks(node.declaration, null, false);
      return;
    }
    if (node.type === "CallExpression" && isReactWrapperCall(node, wrapperNames)) {
      const args = (node.arguments as unknown[] | undefined) ?? [];
      if (args.length > 0) {
        const arg0 = unwrapExpression(args[0]);
        if (arg0?.type === "Identifier") {
          const fn = topLevelFns.get(arg0.name as string);
          if (fn && !visitedWrappedFns.has(fn)) {
            visitedWrappedFns.add(fn);
            walkForComponentsAndHooks(fn, inferredName, true);
          }
        } else {
          walkForComponentsAndHooks(args[0], inferredName, true);
        }
      }
      for (let i = 1; i < args.length; i++) walkForComponentsAndHooks(args[i], null, false);
      return;
    }

    if (FUNC_NODE_TYPES.has(node.type)) {
      const ownName = isAstNode(node.id) && typeof node.id.name === "string" ? node.id.name : null;
      const name = ownName ?? inferredName;
      const isHook = name !== null && HOOK_NAME_RE.test(name);
      const isComponent = wrappedInReactHelper || (isTsx && ((name !== null && COMPONENT_NAME_RE.test(name)) || containsDirectJsx(node.body, useMemoNames)));
      if (isHook || isComponent) {
        const g = new Set(fileGlobalAliases);
        const d = new Set(fileDateAliases);
        const n = new Set(fileNowAliases);
        scanRenderBody(node.params, g, d, n);
        scanRenderBody(node.body, g, d, n);
      }
      walkForComponentsAndHooks(node.body, null, false);
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      if (key !== "type" && key !== "start" && key !== "end") {
        walkForComponentsAndHooks(value, null, false);
      }
    }
  };

  walkForComponentsAndHooks(root, null, false);
  return hits.sort((a, b) => a.line - b.line);
}

function findForbiddenBrightRed(file: string, source: string, isCss: boolean): string[] {
  const cleaned = isCss ? stripCssComments(source) : stripComments(source);
  const hits: string[] = [];
  cleaned.split("\n").forEach((line, index) => {
    const match = FORBIDDEN_BRIGHT_RED_RE.exec(line);
    if (match !== null) hits.push(`${file}:${index + 1}: ${match[0]}`);
  });
  return hits;
}

describe("web-guard：src/web 代码守卫", () => {
  const files = collectSourceFiles(WEB_DIR);
  const cssFiles = collectCssFiles(WEB_DIR);

  it("非测试、非注释代码里不直接写 setTimeout/setInterval 数字字面量（必须用具名常量）", () => {
    const hits: string[] = [];
    for (const file of files) {
      for (const hit of findNumericTimerCalls(file, readFileSync(file, "utf8"))) {
        hits.push(`${relative(WEB_DIR, file)}:${hit.line}: ${hit.text}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("定时器守卫按调用切范围：具名常量不误报，后面别处的数字也不被吞进来；数字字面量照样抓", () => {
    const ok = `
      const t = setTimeout(() => { run(); }, DEBOUNCE_MS);
      const f = (from: number, step: 1 | -1) => { for (let i = 0; i < 3; i++) g(from, 1); };
      setInterval(tick, POLL_MS);
      window.setTimeout(() => {}, DELAY_MS /* 100 */);
    `;
    expect(findNumericTimerCalls("a.ts", ok)).toEqual([]);
    const bad = `
      setTimeout(() => {}, 100);
      window.setInterval(tick, 1_000);
      setTimeout(fn, -1);
      setTimeout(() => { inner(); }, 5 as number);
      ((setTimeout as <T>(...args: unknown[]) => number)<void>)(fn, 25);
      (window?.setTimeout)(fn, 25);
      window["setTimeout"](fn, 25);
      globalThis["set" + "Interval"](fn, 50);
    `;
    expect(findNumericTimerCalls("a.ts", bad).map((h) => h.line)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("非测试、非注释代码里不写死单家厂商名（含全部已接入厂商字面量）", () => {
    const hits: string[] = [];
    const { vendorPattern, quotedVendorIdPattern } = buildVendorPatterns(VENDOR_LIST);
    const vendorMarkAssetLines = new Set(
      VENDOR_LIST.flatMap(({ id }) => [
        `import ${id}Url from "../assets/vendor-marks/${id}.svg";`,
        `  ${id}: ${id}Url,`,
      ]),
    );
    for (const file of files) {
      const allowVendorMarkAssetLine = relative(WEB_DIR, file) === "ui/vendor-marks.tsx";
      const lines = stripComments(readFileSync(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        if (allowVendorMarkAssetLine && vendorMarkAssetLines.has(line)) return;
        if (vendorPattern.test(line) || quotedVendorIdPattern.test(line)) {
          hits.push(`${relative(WEB_DIR, file)}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(hits).toEqual([]);
  });

  it("厂商正则从 VENDOR_LIST 动态生成：覆盖名单每家且自动拦住新接入厂商", () => {
    const { vendorPattern, quotedVendorIdPattern } = buildVendorPatterns(VENDOR_LIST);
    for (const spec of VENDOR_LIST) {
      expect(quotedVendorIdPattern.test(`vendor === "${spec.id}"`), spec.id).toBe(true);
      expect(quotedVendorIdPattern.test(`cmd = '${spec.cli.command}'`), spec.cli.command).toBe(true);
      if (!UI_COLLISION_WORDS.has(spec.id.toLowerCase())) {
        expect(vendorPattern.test(`const x = ${spec.id}Model;`), spec.id).toBe(false);
        expect(vendorPattern.test(`title: "${spec.label}"`), spec.label).toBe(true);
      }
    }
    expect(vendorPattern.test('className="cursor-pointer"')).toBe(false);
    const withAcme = buildVendorPatterns([...VENDOR_LIST, { id: "acme", label: "Acme Code", cli: { command: "acme-cli" } }]);
    expect(withAcme.vendorPattern.test("open acme-cli now")).toBe(true);
    expect(withAcme.vendorPattern.test("Acme Code settings")).toBe(true);
    expect(withAcme.quotedVendorIdPattern.test('vendor === "acme"')).toBe(true);
    expect(vendorPattern.test('vendor === "acme"')).toBe(false);
  });

  it("radius tokens only: src/web/ code uses harmonic 4/8/12px radii (rounded-xs, rounded-sm, rounded-t-sm, rounded-panel, rounded-t-panel, rounded-b-panel), rounded-full, and rounded-none", () => {
    const hits: string[] = [];
    const radius = /(?:^|[\s"'`:!])(rounded(?:-[a-z0-9[\]._/%-]+)?)(?=$|[\s"'`])/g;
    const allowed = new Set<string>(ALLOWED_TAILWIND_RADII);
    for (const file of files) {
      const lines = stripComments(readFileSync(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        for (const match of line.matchAll(radius)) if (!allowed.has(match[1]!)) hits.push(`${relative(WEB_DIR, file)}:${index + 1}: ${match[1]}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it("线一律 1px：src/web/ 非测试代码不写 border-2 及更粗的边和分隔线；只有拖放文件的虚线框是 2px", () => {
    const hits: string[] = [];
    const thick = /(?:^|[\s"'`:!])((?:border(?:-[xytrbles])?|divide-[xy])-(?:[2-9]|\[\d))/;
    for (const file of files) {
      const rel = relative(WEB_DIR, file).replaceAll("\\", "/");
      const lines = stripComments(readFileSync(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        if (rel === "components/FileDropZone.tsx" && line.includes("border-dashed")) return;
        if (thick.test(line)) hits.push(`${rel}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it("permits only the approved neutral step line in the target stylesheet", () => {
    const line = ".t-steps { border-left: 1.5px solid var(--t-hairline); }";
    const scan = (css: string) => findAccentSideBars("ui/target.css", css, true);
    expect(scan(line)).toEqual([]);
    expect(findAccentSideBars("styles.css", line, true)).toHaveLength(1);
    for (const css of [
      line.replace("hairline", "action"),
      line.replace("1.5px", "2px"),
      line.replace("left", "right"),
      line.replace(".t-steps", ".t-row"),
      line.replace(".t-steps", ".t-steps, .t-row"),
      `.t-row { ${line} }`,
      line.replace("}", "border-left-color: var(--t-action); }"),
      line.replace("}", "box-shadow: inset 3px 0 var(--t-action); }"),
    ]) expect(scan(css), css).toHaveLength(1);
  });

  it("bans accent side bars: no card, row, or list marks status with a colored left or right bar (thick side border or inset side shadow)", () => {
    const hits: string[] = [];
    for (const file of files) hits.push(...findAccentSideBars(relative(WEB_DIR, file), readFileSync(file, "utf8"), false));
    for (const file of cssFiles) hits.push(...findAccentSideBars(relative(WEB_DIR, file), readFileSync(file, "utf8"), true));
    expect(hits).toEqual([]);

    const okCss = [
      ".split { border-left: 1px solid var(--border); }",
      ".split-rem { border-inline-start: 0.0625rem solid var(--border); }",
      ".split-thin { border-right: thin solid var(--border-medium); }",
      ".split-detail { border-left-color: var(--settings-border); }",
      ".ring { box-shadow: inset 0 0 0 1px var(--border); }",
      ".groove { box-shadow: inset 0 1px 0 var(--groove-light); }",
      ".divider { box-shadow: inset -1px 0 0 var(--groove-dark); }",
      ".outer-dot { box-shadow: 3px 0 0 var(--rail); }",
      ".markdown blockquote { border-left: 3px solid var(--border-strong); }",
      "@layer components { .markdown blockquote { border-left: 3px solid var(--border-strong); } }",
      "/* .commented { border-left: 3px solid var(--warn); box-shadow: inset 3px 0 0 var(--warn); } */",
    ].join("\n");
    expect(findAccentSideBars("ok.css", okCss, true)).toEqual([]);

    const badCssCases: readonly [string, string][] = [
      ["direct inset 3-length", ".card[data-attention] { box-shadow: inset 3px 0 0 var(--warn); }"],
      ["negative inset offset", ".card { box-shadow: inset -3px 0 0 var(--warn); }"],
      ["trailing inset keyword", ".card { box-shadow: 3px 0 0 var(--warn) inset; }"],
      ["2-length inset shadow", ".card { box-shadow: inset 3px 0 var(--warn); }"],
      ["2-length trailing negative inset", ".card { box-shadow: -3px 0 var(--warn) inset; }"],
      ["4-length inset with 0px spread", ".card { box-shadow: inset 3px 0 0 0px var(--warn); }"],
      ["4-length rem negative with 0 spread", ".card { box-shadow: inset -0.1875rem 0rem 0px 0 #f59e0b; }"],
      ["color before lengths", ".card { box-shadow: var(--warn) inset 3px 0 0; }"],
      ["multi-layer comma shadow", ".card { box-shadow: 0 1px 2px rgb(0 0 0 / 0.1), inset 3px 0 0 var(--warn); }"],
      ["border-left rem", ".row { border-left: 0.1875rem solid var(--brand); }"],
      ["border-inline-start-width", ".item { border-inline-start-width: 2px; }"],
      ["border-inline-end", ".item { border-inline-end: 2px solid var(--warn); }"],
      ["border-right thick", ".side { border-right: thick solid var(--danger); }"],
      ["border-left medium", ".side { border-left: medium solid var(--warn); }"],
      ["asymmetric border-width shorthand", ".side { border-width: 1px 1px 1px 3px; }"],
      ["parent rule with nested &:hover", ".card { border-left: 3px solid var(--warn); &:hover { opacity: 1; } }"],
      ["nested &:hover rule", ".card { &:hover { border-left: 3px solid var(--warn); } }"],
      ["@media with nested rule", "@media (min-width: 720px) { .card { border-inline-start: 2px solid var(--brand); &:hover { opacity: 1; } } }"],
      ["@layer with inset shadow", "@layer components { .card { box-shadow: 3px 0 0 0px var(--warn) inset; } }"],
      ["blockquote comma bypass (after)", ".markdown blockquote, .card { border-left: 3px solid var(--warn); }"],
      ["blockquote comma bypass (before)", ".card, .markdown blockquote { border-left: 3px solid var(--warn); }"],
      ["blockquote nested child bypass", ".markdown blockquote { .card { border-left: 3px solid var(--warn); } }"],
      ["blockquote inset shadow disallowed", ".markdown blockquote { box-shadow: inset 3px 0 0 var(--warn); }"],
      ["comment brace before rule", "/* { */ .card { border-left: 3px solid var(--warn); }"],
    ];
    for (const [label, cssSnippet] of badCssCases) {
      expect(findAccentSideBars("bad.css", cssSnippet, true), label).toHaveLength(1);
    }

    const okTsx = [
      "// border-l-2 border-s-[3px] shadow-[inset_3px_0_0_var(--warn)] borderLeft: '3px solid red'",
      'export const Ok = () => (',
      '  <div',
      '    className="border-l border-l-0 border-l-1 border-l-[1px] border-l-[0.0625rem] border-l-border border-l-[var(--border)] border-separate border-spacing-0 shadow-[inset_0_0_0_1px_var(--border)] shadow-[inset_0_1px_0_var(--groove-light)] shadow-[0_0_0_2px_var(--dot-ring)]"',
      '    style={{ borderLeft: "1px solid var(--border)", borderRightWidth: 1, borderInlineStartWidth: 0, boxShadow: "inset 0 0 0 1px var(--border)" }}',
      '  />',
      ');',
    ].join("\n");
    expect(findAccentSideBars("ok.tsx", okTsx, false)).toEqual([]);

    const badTsxCases: readonly [string, string][] = [
      ["tw shadow leading inset", 'export const A = () => <div className="shadow-[inset_3px_0_0_var(--warn)]" />;'],
      ["tw shadow 4-len 0px negative", 'export const A = () => <div className="shadow-[inset_-3px_0_0_0px_var(--warn)]" />;'],
      ["tw shadow 2-len trailing inset", 'export const A = () => <div className="shadow-[3px_0_var(--warn)_inset]" />;'],
      ["tw shadow modifier + multi-layer", 'export const A = () => <div className="hover:shadow-[0_1px_2px_rgb(0_0_0/0.1),inset_3px_0_0_var(--warn)]" />;'],
      ["tw inset-shadow arbitrary", 'export const A = () => <div className="inset-shadow-[3px_0_0_var(--warn)]" />;'],
      ["tw arbitrary border-left property", 'export const A = () => <div className="hover:[border-left:3px_solid_var(--warn)]" />;'],
      ["tw arbitrary box-shadow property", 'export const A = () => <div className="[box-shadow:inset_3px_0_0_0px_var(--warn)]" />;'],
      ["tw border-l-2", 'export const A = () => <div className="border-l-2 border-warn" />;'],
      ["tw border-r-4", 'export const A = () => <div className="hover:border-r-4" />;'],
      ["tw border-s-[3px]", 'export const A = () => <div className="border-s-[3px]" />;'],
      ["tw arbitrary media variant", 'export const A = () => <div className="[@media(min-width:720px)]:border-s-[3px]" />;'],
      ["tw dynamic template shadow", 'export const A = ({ c }: { c: string }) => <div className={`card shadow-[inset_3px_0_0_${c}]`} />;'],
      ["tw static template interpolation dedup", 'export const A = ({ c }: { c: string }) => <div className={`card ${"border-l-2"} ${c}`} />;'],
      ["tw border-e-[0.1875rem]", 'export const A = () => <div className="data-[attention]:border-e-[0.1875rem]" />;'],
      ["tw border-l-[length:2px]", 'export const A = () => <div className="border-l-[length:2px]" />;'],
      ["tw border-l-[thick]", 'export const A = () => <div className="!border-l-[thick]" />;'],
      ["tw border-x-2", 'export const A = () => <div className="border-x-2" />;'],
      ["inline style borderLeft", 'export const A = () => <div style={{ borderLeft: "3px solid var(--warn)" }} />;'],
      ["inline style borderRight thick", 'export const A = () => <div style={{ borderRight: "thick solid var(--danger)" }} />;'],
      ["inline style borderInlineStart", 'export const A = () => <div style={{ borderInlineStart: "0.1875rem solid var(--brand)" }} />;'],
      ["inline style borderInlineEnd", 'export const A = () => <div style={{ borderInlineEnd: "2px solid var(--warn)" }} />;'],
      ["inline style borderLeftWidth number", "export const A = () => <div style={{ borderLeftWidth: 3 }} />;"],
      ["inline style borderRightWidth string", 'export const A = () => <div style={{ borderRightWidth: "2px" }} />;'],
      ["inline style borderInlineStartWidth number", "export const A = () => <div style={{ borderInlineStartWidth: 2 }} />;"],
      ["inline style borderInlineEndWidth medium", 'export const A = () => <div style={{ borderInlineEndWidth: "medium" }} />;'],
      ["inline style boxShadow 4-len", 'export const A = () => <div style={{ boxShadow: "inset 3px 0 0 0px var(--warn)" }} />;'],
      ["inline style boxShadow multi-layer trailing", 'export const A = () => <div style={{ boxShadow: "0 1px 2px #000, -3px 0 var(--warn) inset" }} />;'],
      ["inline style wrapped computed key", 'export const A = () => <div style={{ ["borderLeft" as const]: ("3px solid var(--warn)" as string) }} />;'],
      ["inline style conditional template", 'export const A = ({ on, c }: { on: boolean; c: string }) => <div style={{ borderLeft: on ? `3px solid ${c}` : "1px solid var(--border)" }} />;'],
      ["inline style aliased const", 'const bar = "inset 3px 0 0 var(--warn)"; export const A = () => <div style={{ boxShadow: bar }} />;'],
      ["inline style default param alias", 'export const A = ({ bar = "3px solid var(--warn)" }: { bar?: string }) => <div style={{ borderLeft: bar }} />;'],
      ["DOM style assignment", 'export const apply = (el: HTMLElement) => { el.style.borderLeft = "3px solid var(--warn)"; };'],
      ["DOM style setProperty", 'export const apply = (el: HTMLElement) => { el.style.setProperty("box-shadow", "3px 0 0 var(--warn) inset"); };'],
    ];
    for (const [label, tsxSnippet] of badTsxCases) {
      expect(findAccentSideBars("bad.tsx", tsxSnippet, false), label).toHaveLength(1);
    }
  });

  it("keeps desktop views on registered parts and desktop-only parts out of mobile and shared code", () => {
    const sources = readUiFiles(resolve("."));
    const app = sources.get("src/web/App.tsx")!;
    const imports = parseSync("App.tsx", app).module.dynamicImports;
    expect(imports.map(({ moduleRequest: { start, end } }) => app.slice(start + 1, end - 1))).toContain("./next/index.tsx");
    expect(checkUiViews(sources).map(formatViewIssue)).toEqual([]);
  });

  it("takes controls, drawings and alerts from src/web/ui: what a screen still draws for itself only goes down", () => {
    const hits = files.flatMap((file) =>
      ownPartsOutsideTargets(`src/web/${relative(WEB_DIR, file).replaceAll("\\", "/")}`, readFileSync(file, "utf8")),
    );
    expect(evaluateTightBaseline(hits, OWN_PART_BASELINE)).toEqual([]);

    const own = `
      export const Own = ({ failed }: { failed: boolean }) => (
        <form role={failed ? "alert" : undefined}>
          <button type="button" /><input type="text" /><select /><textarea /><dialog /><svg /><p role="alert" />
        </form>
      );
    `;
    expect(findTsxOwnParts("src/web/Own.tsx", own).map((hit) => hit.detail)).toEqual([
      '"alert"',
      "<button>",
      "<input>",
      "<select>",
      "<textarea>",
      "<dialog>",
      "<svg>",
      '"alert"',
    ]);
    expect(findTsxOwnParts("src/web/ui/own.tsx", own).map((hit) => hit.detail)).toEqual(["<select>"]);
    expect(findTsxOwnParts("src/web/ui/select.tsx", own)).toEqual([]);
    const shared = `export const Shared = () => <form role="status"><Button /><Input /><input type="file" hidden /></form>;`;
    expect(findTsxOwnParts("src/web/Shared.tsx", shared)).toEqual([]);
  });

  it("lets only a registered target export draw for itself in a file that also has old exports", () => {
    const scan = (code: string, file = "src/web/components/SettingsList.tsx") => ownPartsOutsideTargets(file, code).map((hit) => hit.detail);
    const draws = '() { return <p role="alert"><button type="button" /></p>; }';
    expect(scan(`export function TargetSettingsRow${draws}`)).toEqual([]);
    expect(scan(`export const TargetSettingsRow = () => <button type="button" />;`)).toEqual([]);
    for (const code of [`export function SettingsRow${draws}`, `function Helper${draws}`, `function TargetSettingsRow${draws}`, `export function TargetSelect${draws}`]) {
      expect(scan(code), code).toEqual(['"alert"', "<button>"]);
    }
    expect(scan(`export function TargetSettingsRow${draws}`, "src/web/components/InfoTab.tsx")).toEqual(['"alert"', "<button>"]);
    expect(scan("export function TargetSettingsRow() { return <select />; }")).toEqual(["<select>"]);
  });

  it("counts each kind of own part apart, so one kind never pays for another", () => {
    const parts = { button: "<button />", svg: "<svg />", textarea: "<textarea />", select: "<select />", alert: '<p role="alert" />' };
    const scan = (jsx: string) => findTsxOwnParts("src/web/Own.tsx", `export const Own = () => <div>${jsx}</div>;`);
    for (const [from, before] of Object.entries(parts)) {
      const baseline = Object.fromEntries(scan(before).map((hit) => [`${hit.file}#${hit.check}`, 1]));
      expect(evaluateTightBaseline(scan(before), baseline)).toEqual([]);
      for (const [to, after] of Object.entries(parts)) {
        if (to === from) continue;
        expect(evaluateTightBaseline(scan(after), baseline), `${from} -> ${to}`).toContainEqual(
          expect.stringContaining(`src/web/Own.tsx#tsx-own-${to}: found 1 > baseline 0`),
        );
      }
    }
  });

  it("lets a file input pass only when it is fixed as a hidden file input, in JSX and in createElement alike", () => {
    const scan = (code: string) => findTsxOwnParts("src/web/Own.tsx", `export const Own = () => ${code};`).map((hit) => hit.detail);
    for (const [jsx, props] of [
      ['type="file" hidden', '{ type: "file", hidden: true }'],
      ['ref={picker} hidden={true} type={"file"} multiple onChange={pick}', '{ ref: picker, "hidden": true, ["type"]: "file", multiple: true, onChange: pick }'],
      ['{...rest} type="file" hidden', '{ ...rest, type: "file", hidden: true }'],
    ] as const) {
      expect(scan(`<input ${jsx} />`), jsx).toEqual([]);
      expect(scan(`React.createElement("input", ${props})`), props).toEqual([]);
    }
    for (const [jsx, props] of [
      ['type="file"', '{ type: "file" }'],
      ['type="file" hidden={false}', '{ type: "file", hidden: false }'],
      ['type="file" hidden={closed}', '{ type: "file", hidden: closed }'],
      ['type="file" hidden=""', '{ type: "file", hidden: "" }'],
      ['type="file" hidden="until-found"', '{ type: "file", hidden: "until-found" }'],
      ['type="file" className="hidden"', '{ type: "file", className: "hidden" }'],
      ['type={disabled ? "file" : "text"} hidden', '{ type: disabled ? "file" : "text", hidden: true }'],
      ['type={kind} hidden', '{ type: kind, hidden: true }'],
      ['type="file" hidden {...rest}', '{ type: "file", hidden: true, ...rest }'],
      ['type="file" {...rest} hidden', '{ type: "file", ...rest, hidden: true }'],
      ['type="file" hidden type="text"', '{ type: "file", hidden: true, type: "text" }'],
      ['type="file" hidden hidden={false}', '{ type: "file", hidden: true, hidden: false }'],
    ] as const) {
      expect(scan(`<input ${jsx} />`), jsx).toEqual(["<input>"]);
      expect(scan(`React.createElement("input", ${props})`), props).toEqual(["<input>"]);
    }
    for (const props of ["null", "props", 'open ? { type: "file", hidden: true } : null', '{ type: "file", hidden: true, [key]: value }']) {
      expect(scan(`createElement("input", ${props})`), props).toEqual(["<input>"]);
    }
    expect(scan('<button type="file" hidden />')).toEqual(["<button>"]);
    expect(scan('createElement("button", { type: "file", hidden: true })')).toEqual(["<button>"]);
  });

  it("counts own parts made with createElement", () => {
    const scan = (code: string) => findTsxOwnParts("src/web/Own.tsx", code).map((hit) => hit.detail);
    expect(scan('createElement("select", null);')).toEqual(["<select>"]);
    expect(scan('React.createElement(open ? "button" : "div", { role: "alert" });')).toEqual(["<button>", '"alert"']);
    expect(scan('document.createElement("textarea"); createElement(Button, { role: "status" });')).toEqual([]);
  });

  it.each([
    ["attribute on any component", '<Panel.Body role="alert" />'],
    ["conditional attribute", '<p role={failed ? "alert" : undefined} />'],
    ["template literal", "<p role={`alert`} />"],
    ["createElement", 'createElement("p", { role: "alert" })'],
    ["conditional spread", '<div {...(failed ? { role: "alert" } : {})} />'],
    ["logical spread", '<div {...(failed && { role: "alert" })} />'],
    ["object spread", '<div {...{ role: "alert" }} />'],
    ["props in a variable", '<div {...props} />; const props = { role: "alert" }'],
    ["role in a variable", '<p role={ROLE} />; const ROLE = "alert" as const'],
    ["cloneElement", 'cloneElement(child, { role: "alert" })'],
    ["helper that returns props", '<p {...errorProps()} />; const errorProps = () => ({ role: "alert" })'],
  ])("counts an alert by its word: %s", (_form, code) => {
    const source = `export const Own = () => ${code};`;
    expect(findTsxOwnParts("src/web/Own.tsx", source).map((hit) => hit.check)).toEqual(["tsx-own-alert"]);
    expect(findTsxOwnParts("src/web/ui/own.tsx", source)).toEqual([]);
  });

  it.each([
    ["another role", '<p role="status" />'],
    ["alertdialog", '<div role="alertdialog" />'],
    ["the word in copy", '<p title="Turn on alerts" className="alert-row">alert</p>'],
    ["a name", "<Alert alert={alert} />"],
    ["a comment", '<p /* role="alert" */ />'],
  ])("does not take %s for an alert", (_form, code) => {
    expect(findTsxOwnParts("src/web/Own.tsx", `export const Own = () => ${code};`)).toEqual([]);
  });

  it("底色 bg-<名字> 只用 styles.css 定义了 --color-<名字> 的颜色（或 Tailwind 自带的色板），没定义的会渲染成透明", () => {
    const defined = new Set([...readFileSync(join(WEB_DIR, "styles.css"), "utf8").matchAll(/--color-([a-z0-9-]+)\s*:/g)].map((m) => m[1]!));
    const builtin = /^(?:transparent|current|inherit|black|white|(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d{2,3})$/;
    const bgColor = /(?:^|[\s"'`:])bg-([a-z][a-z0-9-]*)/g;
    const hits: string[] = [];
    for (const file of files) {
      const lines = stripComments(readFileSync(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        for (const [, name] of line.matchAll(bgColor)) {
          if (!defined.has(name!) && !builtin.test(name!)) hits.push(`${relative(WEB_DIR, file)}:${index + 1}: bg-${name}`);
        }
      });
    }
    expect(hits).toEqual([]);
  });

  it("infinite animations in src/web only animate compositor-safe properties (transform, opacity, animation-timing-function)", () => {
    const cssInputs = cssFiles.map((file) => ({ file: relative(WEB_DIR, file), content: readFileSync(file, "utf8") }));
    const scriptInputs = files.map((file) => ({ file: relative(WEB_DIR, file), content: readFileSync(file, "utf8") }));
    const result = checkInfiniteAnimations(cssInputs, scriptInputs);
    expect(result.infiniteRefs.map((ref) => ref.name)).toEqual(
      expect.arrayContaining(["status-shimmer", "status-shimmer-counter"]),
    );
    expect(result.violations).toEqual([]);
  });

  it("infinite animation guard catches disallowed keyframe properties, split animationIterationCount, TSX inline styles, and unknown keyframes", () => {
    const okCss = `
      .good { animation: pulse-op 2s ease-in-out infinite; }
      @keyframes pulse-op {
        0%, 100% { opacity: 1; animation-timing-function: ease-out; }
        50% { opacity: 0.4; transform: translateY(-2px); }
      }
    `;
    expect(checkInfiniteAnimations([{ file: "styles.css", content: okCss }], []).violations).toEqual([]);

    const badCss = `
      .shimmer { animation: bg-slide 2s linear infinite; }
      .split { animation-name: box-grow; animation-iteration-count: infinite; }
      @keyframes bg-slide { 0% { background-position: 0 0; } 100% { background-position: 100% 0; } }
      @keyframes box-grow { from { width: 10px; } to { width: 20px; } }
    `;
    expect(checkInfiniteAnimations([{ file: "styles.css", content: badCss }], []).violations).toEqual([
      'styles.css:4: @keyframes bg-slide (infinite) animates "background-position" (only transform, opacity, animation-timing-function allowed)',
      'styles.css:5: @keyframes box-grow (infinite) animates "width" (only transform, opacity, animation-timing-function allowed)',
    ]);

    const tsxBad = `
      export const A = () => <div style={{ animation: "bad-tsx 1s infinite" }} />;
      export const B = () => <div style={{ animationName: "bad-tsx-2", animationIterationCount: "infinite" }} />;
      export const C = () => <div style={{ ["animation" as const]: ("bad-tsx-3 1s infinite" as string) }} />;
    `;
    const tsxCss = `
      @keyframes bad-tsx { to { color: red; } }
      @keyframes bad-tsx-2 { to { box-shadow: 0 0 8px #000; } }
      @keyframes bad-tsx-3 { to { border-color: blue; } }
    `;
    expect(
      checkInfiniteAnimations([{ file: "styles.css", content: tsxCss }], [{ file: "App.tsx", content: tsxBad }]).violations,
    ).toEqual([
      'styles.css:2: @keyframes bad-tsx (infinite) animates "color" (only transform, opacity, animation-timing-function allowed)',
      'styles.css:3: @keyframes bad-tsx-2 (infinite) animates "box-shadow" (only transform, opacity, animation-timing-function allowed)',
      'styles.css:4: @keyframes bad-tsx-3 (infinite) animates "border-color" (only transform, opacity, animation-timing-function allowed)',
    ]);

    const missingKf = `.ghost { animation: unknown-spin 1s linear infinite; }`;
    expect(checkInfiniteAnimations([{ file: "styles.css", content: missingKf }], []).violations).toEqual([
      'styles.css:1: infinite animation references unknown @keyframes "unknown-spin"',
    ]);
  });

  it("vendor pickers in src/web must use pickableVendorCatalogs and never call isListed or filter catalogs by availability directly", () => {
    const isListedHits: string[] = [];
    const directAvailabilityFilterHits: string[] = [];
    const isListedRe = /\bisListed\b/;
    const directFilterRe = /\.filter\([^)]*\.availability\b/;
    const allowedAvailabilityFilter = new Set(["components/ProvidersSettings.tsx", "settings-model.ts"]);
    for (const file of files) {
      const rel = relative(WEB_DIR, file).replaceAll("\\", "/");
      const lines = stripComments(readFileSync(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        if (isListedRe.test(line)) isListedHits.push(`${rel}:${index + 1}: ${line.trim()}`);
        if (!allowedAvailabilityFilter.has(rel) && directFilterRe.test(line)) {
          directAvailabilityFilterHits.push(`${rel}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(isListedHits).toEqual([]);
    expect(directAvailabilityFilterHits).toEqual([]);
  });

  it("no user-facing Piece/Pieces wording remains in non-test src/web files", () => {
    const pieceWord = /\bpieces?\b/i;
    const hits: string[] = [];
    for (const file of files) {
      const rel = relative(WEB_DIR, file).replaceAll("\\", "/");
      const lines = stripComments(readFileSync(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        if (pieceWord.test(line)) hits.push(`${rel}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it("never pairs outline-none or outline-hidden with focus-visible:outline-<width> in Tailwind 4, and leaves no focus-visible:outline-solid patch", () => {
    const hits: string[] = [];
    for (const file of files) {
      const rel = relative(WEB_DIR, file).replaceAll("\\", "/");
      for (const hit of findOutlineFocusConflicts(file, readFileSync(file, "utf8"))) {
        hits.push(`${rel}:${hit.line}: ${hit.reason}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("focus-ring outline guard catches conflicting outline-none pairs and focus-visible:outline-solid patches while allowing clean focus-visible outlines and input outline-none", () => {
    const ok = `
      const btn = "inline-flex focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-1";
      const input = "w-full outline-none focus:field-focus";
      const rail = <button className="group outline-none"><span className="group-focus-visible:outline-2 group-focus-visible:outline-border-focus" /></button>;
      export const View = () => <button className={cn(btn, "h-9")} />;
    `;
    expect(findOutlineFocusConflicts("ok.tsx", ok)).toEqual([]);

    const bad = `
      const a = "outline-none focus-visible:outline-2 focus-visible:outline-border-focus";
      const b = "outline-hidden focus-visible:outline-2";
      const c = "focus:outline-none focus-visible:outline-[2px]";
      const d = <button className={cn("outline-none", "focus-visible:outline-2")} />;
      const e = <button className="focus-visible:outline-solid focus-visible:outline-2" />;
    `;
    expect(findOutlineFocusConflicts("bad.tsx", bad).map((h) => h.line)).toEqual([2, 3, 4, 5, 6]);
  });

  it("uses the shared destructive variant and bans ad hoc scarlet, Tailwind red utilities and error fills behind white labels", () => {
    const hits: string[] = [];
    for (const file of files) {
      hits.push(...findForbiddenBrightRed(relative(WEB_DIR, file), readFileSync(file, "utf8"), false));
    }
    for (const file of cssFiles) {
      hits.push(...findForbiddenBrightRed(relative(WEB_DIR, file), readFileSync(file, "utf8"), true));
    }
    expect(hits).toEqual([]);

    const destructiveClasses = buttonVariants({ variant: "destructive" }).split(/\s+/);
    expect(destructiveClasses).toContain("btn-destructive");
    const css = readFileSync(join(WEB_DIR, "styles.css"), "utf8");
    expect(destructiveClasses).toEqual(expect.arrayContaining(["bg-danger-soft", "text-foreground", "hover:bg-danger-hover", "active:bg-danger-press"]));
    expect(css).toMatch(/\.settings-ui button\.info-action-danger:not\(:disabled\)\s*\{[^}]*background: var\(--danger-soft\);[^}]*color: var\(--foreground\);/);
    const desktopCss = readFileSync(join(WEB_DIR, "ui/target.css"), "utf8");
    expect(desktopCss).toMatch(/\.t-button\[data-kind="stop"\]\s*\{[^}]*background: var\(--t-ink\);[^}]*color: var\(--t-base\);/);
    expect(destructiveClasses).not.toContain("bg-danger");
    expect(destructiveClasses).not.toContain("btn-solid");
    expect(destructiveClasses).not.toContain("text-primary-foreground");
    expect(destructiveClasses).not.toContain("text-white");

    expect(findForbiddenBrightRed("ok.css", "--danger: #9c3b2e;\n--danger-soft: #f6ebe7;", true)).toEqual([]);
    expect(
      findForbiddenBrightRed(
        "bad.tsx",
        [
          'const a = "#D92D20";',
          'const b = "#feeeec";',
          'const c = "#dc2626";',
          'const d = "#ef4444";',
          'const e = "#b91c1c";',
          'const f = "bg-red-600 text-white";',
          'const g = "btn-solid bg-danger";',
          'const h = "bg-danger text-white";',
          'const i = "text-primary-foreground bg-danger";',
        ].join("\n"),
        false,
      ),
    ).toEqual([
      "bad.tsx:1: #D92D20",
      "bad.tsx:2: #feeeec",
      "bad.tsx:3: #dc2626",
      "bad.tsx:4: #ef4444",
      "bad.tsx:5: #b91c1c",
      "bad.tsx:6: bg-red-600",
      "bad.tsx:7: btn-solid",
      "bad.tsx:8: bg-danger text-white",
      "bad.tsx:9: text-primary-foreground bg-danger",
    ]);
  });

  it("forbids direct Date.now() calls during React component render or custom use* hook bodies outside useNow.ts and useRerenderAt.ts", () => {
    const hits: string[] = [];
    for (const file of files) {
      const rel = relative(WEB_DIR, file).replaceAll("\\", "/");
      if (RENDER_DATE_NOW_ALLOWLIST.has(rel)) continue;
      for (const hit of findRenderDateNowCalls(file, readFileSync(file, "utf8"))) {
        hits.push(`${rel}:${hit.line}: ${hit.text}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("catches render-body and hook-body Date.now() calls across wrappers, aliases, useMemo, and JSX maps while allowing effects, event handlers, mutations, and plain helpers", () => {
    const okTsx = [
      'import { memo, useCallback, useEffect, useState } from "react";',
      "function makeClientId() { return `id-${Date.now()}`; }",
      "function makeRenderer() { const t = Date.now(); return () => <span>{t}</span>; }",
      "export const Card = memo(function Card({ items }: { items: number[] }) {",
      "  const [ts, setTs] = useState(() => Date.now());",
      "  useEffect(() => { setTs(Date.now()); }, []);",
      "  const onClick = useCallback(() => setTs(Date.now()), []);",
      "  const mutation = { mutationFn: async () => ({ at: Date.now() }) };",
      "  return <button onClick={() => setTs(Date.now())}>{ts + items.length + Number(Boolean(onClick && mutation && makeClientId))}</button>;",
      "});",
      "export function usePolling() {",
      "  useEffect(() => { const t = Date.now(); console.log(t); }, []);",
      "  return () => Date.now();",
      "}",
    ].join("\n");
    expect(findRenderDateNowCalls("Ok.tsx", okTsx)).toEqual([]);

    const badTsx = [
      'import React, { forwardRef as fr, memo as m, useMemo as um } from "react";',
      'import * as ReactNs from "react";',
      "export const clock = Date.now;",
      "const localMemo = React.useMemo;",
      "const { memo: nsMemo } = ReactNs.default;",
      "export function DirectComp({ fallback = Date.now() }: { fallback?: number }) {",
      "  const a = Date.now();",
      '  const b = globalThis?.Date?.["no" + "w"]();',
      "  const c = ((Date.now as <T>() => number)<void>)();",
      "  const d = um(() => clock(), []);",
      "  const d2 = localMemo(() => Date.now(), []);",
      "  const { now: getNow } = Date;",
      "  const e = [1].map(() => getNow());",
      "  return <div>{fallback + a + b + c + d + d2 + e[0]!}</div>;",
      "}",
      "export const MemoComp = m(() => <span>{Date.now()}</span>);",
      "export const NsMemoComp = nsMemo(() => Date.now());",
      "export const ForwardComp = fr((_p, _r) => Date.now());",
      "export function useBadHook() { return Date.now(); }",
      "export default ({ items }: { items: number[] }) => {",
      "  const now = Date.now();",
      "  return items.map((x) => <p key={x}>{now}</p>);",
      "};",
    ].join("\n");
    expect(findRenderDateNowCalls("Bad.tsx", badTsx).map((h) => h.line)).toEqual([6, 7, 8, 9, 10, 11, 13, 16, 17, 18, 19, 21]);
    expect(
      findRenderDateNowCalls("Iife.tsx", "export default () => <p>{(() => Date.now())()}</p>;").map((h) => h.line),
    ).toEqual([1]);
    expect(
      findRenderDateNowCalls(
        "MemoDefault.tsx",
        'import { useMemo as um } from "react";\nexport default () => {\n  const now = Date.now();\n  return um(() => <span>{now}</span>, [now]);\n};',
      ).map((h) => h.line),
    ).toEqual([3]);
    expect(
      findRenderDateNowCalls(
        "MemoRef.tsx",
        'import { memo as m } from "react";\nfunction renderRow() { return Date.now(); }\nexport const Row = m(renderRow);',
      ).map((h) => h.line),
    ).toEqual([2]);
  });

  it("tsx-button-icon-guard: locks button.tsx to size-4/size-3 SVG defaults and bans size-pixel* and legacy icon-sm/icon-lg aliases across src/web/", () => {
    const buttonSource = readFileSync(join(WEB_DIR, "ui/button.tsx"), "utf8");
    const webSources = files.map((file) => ({
      file: `src/web/${relative(WEB_DIR, file).replaceAll("\\", "/")}`,
      source: readFileSync(file, "utf8"),
    }));
    expect(checkButtonIconInvariant(buttonSource, webSources)).toEqual([]);

    const badButton = buttonSource.replace("[&_svg:not([class*='size-'])]:size-4", "[&_svg:not([class*='size-'])]:size-pixel");
    const commentBypassButton = `// [&_svg:not([class*='size-'])]:size-4\n// [&_svg:not([class*='size-'])]:size-3\n${badButton.replace("[&_svg:not([class*='size-'])]:size-3", "[&_svg:not([class*='size-'])]:size-5")}`;
    expect(
      checkButtonIconInvariant(commentBypassButton, [
        { file: "src/web/Demo.tsx", source: 'export const A = () => <Button size="icon-sm" />;' },
        { file: "src/web/JsxExpr.tsx", source: 'export const B = ({ s }: { s: boolean }) => <Button size={s ? "icon-sm" : ("icon-" + "lg")} />;' },
        { file: "src/web/CallExpr.tsx", source: 'export const cls = buttonVariants({ size: "icon-sm" }); export const cls2 = buttonVariants({ size: ("icon-lg" as const) });' },
        { file: "src/web/CommentOnly.tsx", source: '// legacy size="icon-sm" buttonVariants({ size: "icon-lg" })\nexport const Ok = () => <Button size="icon" />;' },
      ]),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: "src/web/ui/button.tsx", detail: expect.stringContaining("size-4") }),
        expect.objectContaining({ file: "src/web/ui/button.tsx", detail: expect.stringContaining("size-3") }),
        expect.objectContaining({ file: "src/web/Demo.tsx", check: "tsx-button-icon" }),
        expect.objectContaining({ file: "src/web/JsxExpr.tsx", check: "tsx-button-icon" }),
        expect.objectContaining({ file: "src/web/CallExpr.tsx", check: "tsx-button-icon" }),
      ]),
    );
    expect(
      checkButtonIconInvariant(
        `// old size-pixel and icon-sm notes\n${buttonSource}`,
        [{ file: "src/web/CommentOnly.tsx", source: '// legacy size="icon-sm" buttonVariants({ size: "icon-lg" })\nexport const Ok = () => <Button size="icon" />;' }],
      ),
    ).toEqual([]);
  });

  it("tsx-off-grid-spacing-guard: locks unmigrated Stage 3 off-grid spacing/size-pixel tokens to zero-slack monotonic baselines (zero tolerance in src/web/ui/)", () => {
    const hits = files.flatMap((file) => {
      const rel = `src/web/${relative(WEB_DIR, file).replaceAll("\\", "/")}`;
      return findTsxOffGridSpacing(rel, readFileSync(file, "utf8"));
    });
    expect(evaluateTightBaseline(hits, TRANSITIONAL_TSX_SPACING_BASELINE)).toEqual([]);

    const badTsx = `
      export const Bad = () => (
        <div className="gap-1.5 px-2.5 h-6.5 size-3.5 duration-150 translate-x-4.5 space-y-1.5 mx-1.5 my-2.5 w-6.5 p-3.5 h-8.5 size-2.5 duration-200 px-[10px] p-[14px] gap-[6px] gap-0.5 px-0.5">
          <svg className="size-pixel" />
        </div>
      );
    `;
    expect(findTsxOffGridSpacing("src/web/Bad.tsx", badTsx).map((h) => h.detail)).toEqual([
      "gap-1.5",
      "px-2.5",
      "h-6.5",
      "size-3.5",
      "duration-150",
      "translate-x-4.5",
      "space-y-1.5",
      "mx-1.5",
      "my-2.5",
      "w-6.5",
      "p-3.5",
      "h-8.5",
      "size-2.5",
      "duration-200",
      "px-[10px]",
      "p-[14px]",
      "gap-[6px]",
      "gap-0.5",
      "px-0.5",
      "size-pixel",
    ]);
    expect(
      findTsxOffGridSpacing(
        "src/web/Ok.tsx",
        `export const Ok = () => <div className="gap-2 px-3 h-8 size-4 mt-0.5 gap-y-0.5 py-0.5 pr-0.5 duration-[var(--motion-press)] h-[1px]" />;`,
      ),
    ).toEqual([]);
  });
});
