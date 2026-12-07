import { parseSync } from "oxc-parser";
import {
  AST_EXPRESSION_WRAPPERS,
  isAstNode,
  objectPropertyKeyName,
  staticStringValue,
  templateElementText,
  unwrapExpression,
  type AstNode,
} from "./ast-guard.ts";
import {
  lineNumberAt,
  splitCssBlocksAndDeclarations,
  stripCssComments,
  type CssBlockSegment,
} from "./css-guard.ts";

export interface HigGuardHit {
  readonly file: string;
  readonly check:
    | "css-physical-px"
    | "css-no-text-body-hijack"
    | "css-motion-token"
    | "tsx-off-grid-spacing"
    | "tsx-button-icon";
  readonly line: number;
  readonly detail: string;
}

// Transitional Stage 3 allowlist: only these two legacy selectors may override --text-body until PR 3/PR 4 migrate chat/router to type-prose.
export const TRANSITIONAL_TEXT_BODY_OVERRIDE_SELECTORS: readonly string[] = [
  '[data-shell="desktop"] .chat-text',
  "[data-router-quick]",
];

const LAYOUT_PX_PROPERTIES = new Set([
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "padding-inline",
  "padding-inline-start",
  "padding-inline-end",
  "padding-block",
  "padding-block-start",
  "padding-block-end",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "margin-inline",
  "margin-inline-start",
  "margin-inline-end",
  "margin-block",
  "margin-block-start",
  "margin-block-end",
  "gap",
  "row-gap",
  "column-gap",
  "width",
  "min-width",
  "max-width",
  "height",
  "min-height",
  "max-height",
  "top",
  "right",
  "bottom",
  "left",
  "inset",
  "inset-inline",
  "inset-block",
]);

const MOTION_DURATION_PROPERTIES = new Set([
  "transition",
  "transition-duration",
  "animation",
  "animation-duration",
]);

const CSS_PX_TOKEN_RE = /(?<![a-z0-9_-])(-?\d+(?:\.\d+)?)px\b/gi;
const CSS_TIME_TOKEN_RE = /(?<![a-z0-9_-])(\d+(?:\.\d+)?)(ms|s)\b/gi;

// Closed 4 optical 2px micro-gaps allowed by ui:rem-4px-spatial-grid (all other *.5 layout tokens are off-grid).
const ALLOWED_HALF_STEP_TOKENS = new Set(["mt-0.5", "gap-y-0.5", "py-0.5", "pr-0.5"]);

const LAYOUT_UTILITY_PREFIX =
  "-?(?:p[xytrblse]?|m[xytrblse]?|gap(?:-[xy])?|space-[xy]|(?:min-|max-)?[wh]|size|inset(?:-[xy])?|top|right|bottom|left|start|end|translate-[xyz]|scroll-[pm][xytrblse]?)";
const HALF_STEP_LAYOUT_RE = new RegExp(`^${LAYOUT_UTILITY_PREFIX}-\\d+\\.5$`);
const ARBITRARY_PX_LAYOUT_RE = new RegExp(`^(${LAYOUT_UTILITY_PREFIX})-\\[(-?\\d+(?:\\.\\d+)?)px\\]$`);
const SIZE_PIXEL_TOKEN_RE = /^size-pixel(?:-(?:sm|md|lg))?$/;
const RAW_DURATION_TOKEN_RE = /^duration-(?:[1-9]\d*|\[(?!var\(--motion-)(?!0m?s\])[^\]]+\])$/;
const HAIRLINE_PREFIXES = new Set(["w", "h", "top", "right", "bottom", "left", "inset", "inset-x", "inset-y"]);

const TOPBAR_SELECTOR_RE = /^(?:html\[data-macos-app="true"\]\s+)?(?:\.shell-topbar|\.topbar-router)(?:[:[][^\s>+~]*)?(?:\s+\[data-topbar-send\])?$/;
const PANE_HANDLE_SELECTOR_RE = /^(?:\.pane-handle(?:[:[][^\s>+~]*)?\s+)?\.pane-handle(?:-(?:bar|grip|dot))?(?:[:[][^\s>+~]*)?$/;
const SCROLLBAR_SELECTOR_RE = /^[^,]+::-webkit-scrollbar(?:-(?:track|thumb))?(?::(?:hover|active))?$/;
const TURN_PROGRESS_ITEM_SELECTOR_RE = /^(?:\.turn-progress-list(?:[:[][^\s>+~]*)?\s+)?\.turn-progress-item(?:[:[][^\s>+~]*)*$/;

function isOffGridTailwindToken(core: string): boolean {
  if (SIZE_PIXEL_TOKEN_RE.test(core)) return true;
  if (RAW_DURATION_TOKEN_RE.test(core)) return true;
  if (HALF_STEP_LAYOUT_RE.test(core)) return !ALLOWED_HALF_STEP_TOKENS.has(core);
  const pxMatch = ARBITRARY_PX_LAYOUT_RE.exec(core);
  if (pxMatch !== null) {
    const pxAbs = Math.abs(Number(pxMatch[2]));
    if (pxAbs === 0) return false;
    const prefix = pxMatch[1]!.replace(/^-/, "");
    if (pxAbs <= 2 && HAIRLINE_PREFIXES.has(prefix)) return false;
    return true;
  }
  return false;
}

function splitSelectorList(header: string): string[] {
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
      const part = header.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
  }
  const tail = header.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function allSelectorsMatch(header: string, pattern: RegExp): boolean {
  const selectors = splitSelectorList(header);
  return selectors.length > 0 && selectors.every((sel) => pattern.test(sel));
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

function isAllowedPhysicalPxContext(header: string, ancestors: readonly string[], prop: string, pxAbs: number): boolean {
  if (pxAbs === 0) return true;
  if (header === ":root" || header === "@theme" || header === "@theme inline") return true;
  if (ancestors.some((a) => a === ":root" || a === "@theme" || a === "@theme inline")) return true;
  if (ancestors.some((a) => /pointer\s*:\s*coarse/i.test(a))) return true;
  if (ancestors.some((a) => /^@(?:-\w+-)?keyframes\b/i.test(a.trim()))) return true;
  if (allSelectorsMatch(header, TOPBAR_SELECTOR_RE)) return true;
  if (allSelectorsMatch(header, PANE_HANDLE_SELECTOR_RE)) return true;
  if (allSelectorsMatch(header, SCROLLBAR_SELECTOR_RE)) return true;
  // Hairlines, focus/tab indicators, checklist rail, and 1-2px optical offsets on pseudo-elements or inset lines.
  if ((pxAbs === 1 || pxAbs === 2) && (prop === "top" || prop === "right" || prop === "bottom" || prop === "left" || prop === "height" || prop === "width")) {
    return true;
  }
  if (pxAbs === 1.35 && prop === "width" && allSelectorsMatch(header, TURN_PROGRESS_ITEM_SELECTOR_RE)) return true;
  if (pxAbs === 0.675 && prop === "left" && allSelectorsMatch(header, TURN_PROGRESS_ITEM_SELECTOR_RE)) return true;
  return false;
}

export function findCssPhysicalPxViolations(file: string, rawCss: string): HigGuardHit[] {
  const css = stripCssComments(rawCss);
  const parsed = splitCssBlocksAndDeclarations(css);
  const hits: HigGuardHit[] = [];

  walkCssBlocks(parsed.blocks, [], (block, ancestors) => {
    const header = block.header.replace(/\s+/g, " ").trim();
    for (const decl of block.declarations) {
      if (!LAYOUT_PX_PROPERTIES.has(decl.prop)) continue;
      const valueWithoutSafeEnv = decl.value.replace(/env\([^)]*\)/gi, "");
      CSS_PX_TOKEN_RE.lastIndex = 0;
      const offending: string[] = [];
      let match: RegExpExecArray | null;
      while ((match = CSS_PX_TOKEN_RE.exec(valueWithoutSafeEnv)) !== null) {
        const pxAbs = Math.abs(Number(match[1]));
        if (!isAllowedPhysicalPxContext(header, ancestors, decl.prop, pxAbs)) {
          offending.push(match[0]);
        }
      }
      if (offending.length > 0) {
        hits.push({
          file,
          check: "css-physical-px",
          line: lineNumberAt(css, decl.offset),
          detail: `${header} { ${decl.prop}: ${decl.value} } (${offending.join(", ")})`,
        });
      }
    }
  });

  return hits;
}

export function findCssNoTextBodyHijack(
  file: string,
  rawCss: string,
  allowedSelectors: readonly string[] = TRANSITIONAL_TEXT_BODY_OVERRIDE_SELECTORS,
): HigGuardHit[] {
  const css = stripCssComments(rawCss);
  const parsed = splitCssBlocksAndDeclarations(css);
  const allowed = new Set(allowedSelectors.map((s) => s.replace(/\s+/g, " ").trim()));
  const hits: HigGuardHit[] = [];

  walkCssBlocks(parsed.blocks, [], (block, ancestors) => {
    const header = block.header.replace(/\s+/g, " ").trim();
    if (header === "@theme" || header === "@theme inline" || ancestors.some((a) => a === "@theme" || a === "@theme inline")) {
      return;
    }
    for (const decl of block.declarations) {
      if (decl.prop !== "--text-body") continue;
      if (ancestors.length === 0 && allowed.has(header)) continue;
      hits.push({
        file,
        check: "css-no-text-body-hijack",
        line: lineNumberAt(css, decl.offset),
        detail: `${header} overrides --text-body: ${decl.value}`,
      });
    }
  });

  return hits;
}

export function findCssMotionViolations(file: string, rawCss: string): HigGuardHit[] {
  const css = stripCssComments(rawCss);
  const parsed = splitCssBlocksAndDeclarations(css);
  const hits: HigGuardHit[] = [];

  walkCssBlocks(parsed.blocks, [], (block, ancestors) => {
    const header = block.header.replace(/\s+/g, " ").trim();
    if (header === ":root" || ancestors.includes(":root")) return;
    for (const decl of block.declarations) {
      if (!MOTION_DURATION_PROPERTIES.has(decl.prop)) continue;
      CSS_TIME_TOKEN_RE.lastIndex = 0;
      const rawTimes: string[] = [];
      let match: RegExpExecArray | null;
      while ((match = CSS_TIME_TOKEN_RE.exec(decl.value)) !== null) {
        if (Number(match[1]) === 0) continue;
        rawTimes.push(match[0]);
      }
      if (rawTimes.length > 0) {
        hits.push({
          file,
          check: "css-motion-token",
          line: lineNumberAt(css, decl.offset),
          detail: `${header} { ${decl.prop}: ${decl.value} } (raw duration: ${rawTimes.join(", ")})`,
        });
      }
    }
  });

  return hits;
}

function stripVariants(token: string): string {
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

export function findTsxOffGridSpacing(file: string, source: string): HigGuardHit[] {
  const normalized = file.replaceAll("\\", "/");
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file} parse failed: ${errors[0]!.message}`);
  const hits: HigGuardHit[] = [];

  const scanText = (text: string, line: number): void => {
    for (const raw of text.split(/\s+/)) {
      const cleaned = raw.replace(/^["'`]+|["'`]+$/g, "");
      if (!cleaned) continue;
      const core = stripVariants(cleaned);
      if (isOffGridTailwindToken(core)) {
        hits.push({ file: normalized, check: "tsx-off-grid-spacing", line, detail: cleaned });
      }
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

const LEGACY_BUTTON_ICON_SIZES = new Set(["icon-sm", "icon-lg"]);
const DEFAULT_BUTTON_ICON_RULE = "[&_svg:not([class*='size-'])]:size-4";
const XS_BUTTON_ICON_RULE = "[&_svg:not([class*='size-'])]:size-3";

function collectBranchStrings(node: unknown, out: { value: string; start: number }[]): void {
  const expr = unwrapExpression(node);
  if (!expr) return;
  const staticVal = staticStringValue(expr);
  if (staticVal !== null) {
    out.push({ value: staticVal, start: expr.start });
    return;
  }
  if (expr.type === "ConditionalExpression") {
    collectBranchStrings(expr.consequent, out);
    collectBranchStrings(expr.alternate, out);
    return;
  }
  if (expr.type === "LogicalExpression") {
    collectBranchStrings(expr.left, out);
    collectBranchStrings(expr.right, out);
    return;
  }
  if (expr.type === "ArrayExpression") {
    for (const el of (expr.elements as unknown[] | undefined) ?? []) collectBranchStrings(el, out);
  }
}

function findObjectProperty(obj: AstNode | undefined, keyName: string): AstNode | undefined {
  if (!obj || obj.type !== "ObjectExpression") return undefined;
  for (const prop of (obj.properties as unknown[] | undefined) ?? []) {
    if (isAstNode(prop) && objectPropertyKeyName(prop) === keyName) return prop;
  }
  return undefined;
}

export function checkButtonIconInvariant(buttonSource: string, allWebFiles: readonly { file: string; source: string }[]): HigGuardHit[] {
  const hits: HigGuardHit[] = [];
  const { program: btnProgram, errors: btnErrors } = parseSync("src/web/ui/button.tsx", buttonSource);
  if (btnErrors.length > 0) throw new Error(`src/web/ui/button.tsx parse failed: ${btnErrors[0]!.message}`);

  let hasDefaultIconRule = false;
  let hasXsIconRule = false;

  const visitButton = (raw: unknown): void => {
    if (Array.isArray(raw)) {
      for (const item of raw) visitButton(item);
      return;
    }
    if (!isAstNode(raw)) return;
    if (raw.type === "ImportDeclaration" || raw.type === "ExportAllDeclaration") return;
    if (raw.type.startsWith("TS") && !AST_EXPRESSION_WRAPPERS.has(raw.type)) return;

    if (raw.type === "CallExpression") {
      const callee = unwrapExpression(raw.callee);
      if (callee?.type === "Identifier" && callee.name === "cva") {
        const args = (raw.arguments as unknown[] | undefined) ?? [];
        const baseStrings: { value: string; start: number }[] = [];
        collectBranchStrings(args[0], baseStrings);
        if (baseStrings.some((s) => s.value.split(/\s+/).includes(DEFAULT_BUTTON_ICON_RULE))) {
          hasDefaultIconRule = true;
        }
        const configObj = unwrapExpression(args[1]);
        const variantsProp = findObjectProperty(configObj, "variants");
        const sizeProp = findObjectProperty(unwrapExpression(variantsProp?.value), "size");
        const sizeObj = unwrapExpression(sizeProp?.value);
        if (sizeObj?.type === "ObjectExpression") {
          for (const prop of (sizeObj.properties as unknown[] | undefined) ?? []) {
            if (!isAstNode(prop)) continue;
            const key = objectPropertyKeyName(prop);
            if (key !== null && LEGACY_BUTTON_ICON_SIZES.has(key)) {
              hits.push({
                file: "src/web/ui/button.tsx",
                check: "tsx-button-icon",
                line: lineNumberAt(buttonSource, prop.start),
                detail: `"${key}" (button.tsx must not reintroduce legacy icon-sm/icon-lg aliases)`,
              });
            }
            if (key === "icon-xs") {
              const xsStrings: { value: string; start: number }[] = [];
              collectBranchStrings(prop.value, xsStrings);
              if (xsStrings.some((s) => s.value.split(/\s+/).includes(XS_BUTTON_ICON_RULE))) {
                hasXsIconRule = true;
              }
            }
          }
        }
      }
    }

    const staticVal =
      raw.type === "Literal" && typeof raw.value === "string"
        ? raw.value
        : raw.type === "TemplateLiteral" || (raw.type === "BinaryExpression" && raw.operator === "+")
          ? staticStringValue(raw)
          : null;
    if (staticVal !== null) {
      for (const tok of staticVal.split(/\s+/)) {
        const core = stripVariants(tok.replace(/^["'`]+|["'`]+$/g, ""));
        if (SIZE_PIXEL_TOKEN_RE.test(core)) {
          hits.push({
            file: "src/web/ui/button.tsx",
            check: "tsx-button-icon",
            line: lineNumberAt(buttonSource, raw.start),
            detail: `${core} (button.tsx must never regress to size-pixel*)`,
          });
        }
      }
      if (LEGACY_BUTTON_ICON_SIZES.has(staticVal)) {
        hits.push({
          file: "src/web/ui/button.tsx",
          check: "tsx-button-icon",
          line: lineNumberAt(buttonSource, raw.start),
          detail: `"${staticVal}" (button.tsx must not reintroduce legacy icon-sm/icon-lg aliases)`,
        });
      }
      return;
    }

    for (const [k, v] of Object.entries(raw)) {
      if (k === "type" || k === "start" || k === "end" || k === "typeAnnotation" || k === "typeParameters" || k === "returnType") continue;
      visitButton(v);
    }
  };
  visitButton(btnProgram);

  if (!hasDefaultIconRule) {
    hits.push({
      file: "src/web/ui/button.tsx",
      check: "tsx-button-icon",
      line: 1,
      detail: `missing default ${DEFAULT_BUTTON_ICON_RULE} icon invariant`,
    });
  }
  if (!hasXsIconRule) {
    hits.push({
      file: "src/web/ui/button.tsx",
      check: "tsx-button-icon",
      line: 1,
      detail: `missing icon-xs ${XS_BUTTON_ICON_RULE} icon invariant`,
    });
  }

  for (const entry of allWebFiles) {
    const normalized = entry.file.replaceAll("\\", "/");
    if (normalized === "src/web/ui/button.tsx") continue;
    const { program, errors } = parseSync(entry.file, entry.source);
    if (errors.length > 0) throw new Error(`${entry.file} parse failed: ${errors[0]!.message}`);

    const visitFile = (raw: unknown): void => {
      if (Array.isArray(raw)) {
        for (const item of raw) visitFile(item);
        return;
      }
      if (!isAstNode(raw)) return;
      if (raw.type === "ImportDeclaration" || raw.type === "ExportAllDeclaration") return;
      if (raw.type.startsWith("TS") && !AST_EXPRESSION_WRAPPERS.has(raw.type)) return;

      if (raw.type === "JSXAttribute" && isAstNode(raw.name) && raw.name.type === "JSXIdentifier" && raw.name.name === "size") {
        const attrVal = isAstNode(raw.value) && raw.value.type === "JSXExpressionContainer" ? raw.value.expression : raw.value;
        const values: { value: string; start: number }[] = [];
        collectBranchStrings(attrVal, values);
        for (const item of values) {
          if (LEGACY_BUTTON_ICON_SIZES.has(item.value)) {
            hits.push({
              file: normalized,
              check: "tsx-button-icon",
              line: lineNumberAt(entry.source, item.start),
              detail: `size="${item.value}" (use size="icon" or size="icon-xs")`,
            });
          }
        }
      }

      if (raw.type === "ObjectExpression") {
        for (const prop of (raw.properties as unknown[] | undefined) ?? []) {
          if (!isAstNode(prop) || objectPropertyKeyName(prop) !== "size") continue;
          const values: { value: string; start: number }[] = [];
          collectBranchStrings(prop.value, values);
          for (const item of values) {
            if (LEGACY_BUTTON_ICON_SIZES.has(item.value)) {
              hits.push({
                file: normalized,
                check: "tsx-button-icon",
                line: lineNumberAt(entry.source, item.start),
                detail: `size: "${item.value}" (use size="icon" or size="icon-xs")`,
              });
            }
          }
        }
      }

      for (const [k, v] of Object.entries(raw)) {
        if (k === "type" || k === "start" || k === "end" || k === "typeAnnotation" || k === "typeParameters" || k === "returnType") continue;
        visitFile(v);
      }
    };
    visitFile(program);
  }
  return hits;
}

/**
 * Zero-slack monotonic baseline evaluator for Stage 2 -> Stage 4 transition.
 * Fails if actual count exceeds baseline (regression) OR drops below baseline (stale slack — must ratchet down).
 */
export function evaluateTightBaseline(
  hits: readonly HigGuardHit[],
  baseline: Readonly<Record<string, number>>,
): string[] {
  const grouped = new Map<string, HigGuardHit[]>();
  for (const hit of hits) {
    const key = `${hit.file}#${hit.check}`;
    const list = grouped.get(key) ?? [];
    list.push(hit);
    grouped.set(key, list);
  }

  const errors: string[] = [];
  const allKeys = new Set([...Object.keys(baseline), ...grouped.keys()]);
  for (const key of [...allKeys].sort()) {
    const expected = baseline[key] ?? 0;
    const list = grouped.get(key) ?? [];
    const actual = list.length;
    if (actual > expected) {
      const sample = list
        .slice(0, 5)
        .map((h) => `L${h.line}:${h.detail}`)
        .join(", ");
      const extra = actual > 5 ? ` (+${actual - 5} more)` : "";
      errors.push(`${key}: found ${actual} > baseline ${expected} (new violation) [${sample}${extra}]`);
    } else if (actual < expected) {
      errors.push(`${key}: found ${actual} < baseline ${expected} (ratchet baseline down to ${actual} with zero slack)`);
    }
  }
  return errors;
}

// Transitional Stage 3 baselines (zero slack, monotonic ratchet to 0 in PR 2-PR 6).
export const TRANSITIONAL_CSS_BASELINE: Readonly<Record<string, number>> = {
  "src/web/styles.css#css-physical-px": 55,
  "src/web/styles.css#css-motion-token": 3,
};

export const TRANSITIONAL_TSX_SPACING_BASELINE: Readonly<Record<string, number>> = {
  "src/web/WorkbenchSurfaces.tsx#tsx-off-grid-spacing": 1,
  "src/web/components/AccountSettings.tsx#tsx-off-grid-spacing": 10,
  "src/web/components/ActiveTab.tsx#tsx-off-grid-spacing": 5,
  "src/web/components/AgentRows.tsx#tsx-off-grid-spacing": 1,
  "src/web/components/AppApprovalCard.tsx#tsx-off-grid-spacing": 4,
  "src/web/components/AppRail.tsx#tsx-off-grid-spacing": 11,
  "src/web/components/AskCard.tsx#tsx-off-grid-spacing": 2,
  "src/web/components/Attachments.tsx#tsx-off-grid-spacing": 7,
  "src/web/components/BrowserSessions.tsx#tsx-off-grid-spacing": 7,
  "src/web/components/CapabilitiesPanel.tsx#tsx-off-grid-spacing": 6,
  "src/web/components/CapabilityScopeSwitch.tsx#tsx-off-grid-spacing": 6,
  "src/web/components/ChartBlock.tsx#tsx-off-grid-spacing": 5,
  "src/web/components/ChoiceRows.tsx#tsx-off-grid-spacing": 4,
  "src/web/components/CodeBlock.tsx#tsx-off-grid-spacing": 1,
  "src/web/components/CompletedTab.tsx#tsx-off-grid-spacing": 5,
  "src/web/components/Composer.tsx#tsx-off-grid-spacing": 15,
  "src/web/components/ComposerMenu.tsx#tsx-off-grid-spacing": 3,
  "src/web/components/ComputerSwitcher.tsx#tsx-off-grid-spacing": 5,
  "src/web/components/Conversation.tsx#tsx-off-grid-spacing": 6,
  "src/web/components/Deliverables.tsx#tsx-off-grid-spacing": 16,
  "src/web/components/DeviceBadges.tsx#tsx-off-grid-spacing": 1,
  "src/web/components/DeviceSettings.tsx#tsx-off-grid-spacing": 6,
  "src/web/components/FeishuForms.tsx#tsx-off-grid-spacing": 2,
  "src/web/components/FileViewerBody.tsx#tsx-off-grid-spacing": 3,
  "src/web/components/ForwardReply.tsx#tsx-off-grid-spacing": 2,
  "src/web/components/GateDecisionCard.tsx#tsx-off-grid-spacing": 6,
  "src/web/components/GraphCanvas.tsx#tsx-off-grid-spacing": 4,
  "src/web/components/GraphDeliveryRow.tsx#tsx-off-grid-spacing": 3,
  "src/web/components/GraphSlotQueueRows.tsx#tsx-off-grid-spacing": 1,
  "src/web/components/InfoTab.tsx#tsx-off-grid-spacing": 11,
  "src/web/components/Markdown.tsx#tsx-off-grid-spacing": 1,
  "src/web/components/MemoryEditor.tsx#tsx-off-grid-spacing": 29,
  "src/web/components/MemoryEnvEditor.tsx#tsx-off-grid-spacing": 8,
  "src/web/components/MemoryFileTree.tsx#tsx-off-grid-spacing": 9,
  "src/web/components/Messages.tsx#tsx-off-grid-spacing": 13,
  "src/web/components/NewPmDialog.tsx#tsx-off-grid-spacing": 4,
  "src/web/components/Notices.tsx#tsx-off-grid-spacing": 1,
  "src/web/components/OptionRow.tsx#tsx-off-grid-spacing": 4,
  "src/web/components/ProjectFilesPanel.tsx#tsx-off-grid-spacing": 3,
  "src/web/components/ProjectList.tsx#tsx-off-grid-spacing": 11,
  "src/web/components/ProjectTerminalPane.tsx#tsx-off-grid-spacing": 5,
  "src/web/components/ProviderDetailPanels.tsx#tsx-off-grid-spacing": 19,
  "src/web/components/ProvidersSettings.tsx#tsx-off-grid-spacing": 24,
  "src/web/components/QuotaPopover.tsx#tsx-off-grid-spacing": 8,
  "src/web/components/ResourcesSettings.tsx#tsx-off-grid-spacing": 11,
  "src/web/components/RetryNotice.tsx#tsx-off-grid-spacing": 2,
  "src/web/components/RouterDecisionCard.tsx#tsx-off-grid-spacing": 1,
  "src/web/components/RouterModelPicker.tsx#tsx-off-grid-spacing": 7,
  "src/web/components/RouterStream.tsx#tsx-off-grid-spacing": 4,
  "src/web/components/RouterTopBar.tsx#tsx-off-grid-spacing": 2,
  "src/web/components/RouterTopBarPopover.tsx#tsx-off-grid-spacing": 3,
  "src/web/components/RouterTurnRow.tsx#tsx-off-grid-spacing": 6,
  "src/web/components/RouterWorkbench.tsx#tsx-off-grid-spacing": 14,
  "src/web/components/SandboxApprovalCard.tsx#tsx-off-grid-spacing": 1,
  "src/web/components/ScheduleGroup.tsx#tsx-off-grid-spacing": 6,
  "src/web/components/SearchField.tsx#tsx-off-grid-spacing": 1,
  "src/web/components/SettingsDialog.tsx#tsx-off-grid-spacing": 2,
  "src/web/components/SettingsList.tsx#tsx-off-grid-spacing": 6,
  "src/web/components/SideChatDraftPane.tsx#tsx-off-grid-spacing": 2,
  "src/web/components/SideChatTriggers.tsx#tsx-off-grid-spacing": 1,
  "src/web/components/SlimePicker.tsx#tsx-off-grid-spacing": 1,
  "src/web/components/TaskGraphExpandedPane.tsx#tsx-off-grid-spacing": 2,
  "src/web/components/ThreadCard.tsx#tsx-off-grid-spacing": 6,
  "src/web/components/TurnProgress.tsx#tsx-off-grid-spacing": 10,
  "src/web/components/UpdateSettings.tsx#tsx-off-grid-spacing": 2,
  "src/web/components/UserBlockerCard.tsx#tsx-off-grid-spacing": 5,
  "src/web/components/VendorSyncSettings.tsx#tsx-off-grid-spacing": 16,
  "src/web/components/WorkPanel.tsx#tsx-off-grid-spacing": 2,
  "src/web/components/WorkerConversation.tsx#tsx-off-grid-spacing": 6,
  "src/web/components/WorkerDetail.tsx#tsx-off-grid-spacing": 7,
  "src/web/components/WorkerPickTag.tsx#tsx-off-grid-spacing": 1,
  "src/web/components/WorkerReportText.tsx#tsx-off-grid-spacing": 2,
  "src/web/components/WorkerRolesRow.tsx#tsx-off-grid-spacing": 11,
  "src/web/limits.ts#tsx-off-grid-spacing": 1,
  "src/web/mobile/TabBar.tsx#tsx-off-grid-spacing": 7,
  "src/web/mobile/settings/BrowsersPage.tsx#tsx-off-grid-spacing": 1,
  "src/web/mobile/settings/MobileSettings.tsx#tsx-off-grid-spacing": 5,
  "src/web/mobile/settings/SettingsNavRow.tsx#tsx-off-grid-spacing": 3,
  "src/web/mobile/settings/SettingsPage.tsx#tsx-off-grid-spacing": 3,
  "src/web/mobile/settings/SignInPage.tsx#tsx-off-grid-spacing": 1,
};
