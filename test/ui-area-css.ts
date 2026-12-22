import { UI_AREAS, UI_TARGET } from "../src/shared/ui-target.ts";
import { SPACE_REM } from "../src/shared/ui-tokens.ts";

export interface CssIssue {
  readonly offset: number;
  readonly rule: "css-parse" | "css-selector" | "css-property" | "css-value";
  readonly detail: string;
}

const kebab = (name: string): string => name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
const rhythm = Object.entries(UI_TARGET.rhythmRem).flatMap(([part, values]) =>
  Object.entries(values).map(([name, value]): [string, number] => [`--t-${kebab(part)}-${kebab(name)}`, value]),
);
const RHYTHM_VARS: ReadonlySet<string> = new Set(rhythm.map(([name]) => name));
const REM_SIZES: ReadonlySet<number> = new Set([...rhythm.map(([, value]) => value), ...Object.values(SPACE_REM)]);

const PROPERTIES = new RegExp(
  `^(?:${[
    "display", "box-sizing", "order", "float", "clear", "z-index", "position", "aspect-ratio", "text-align", "container-type",
    "flex(?:-(?:direction|wrap|flow|grow|shrink|basis))?",
    "grid(?:-(?:template|template-columns|template-rows|auto-flow|auto-columns|auto-rows|column|row|column-start|column-end|row-start|row-end))?",
    "(?:row-|column-)?gap",
    "(?:align|justify|place)-(?:items|content|self)",
    "(?:scroll-)?(?:margin|padding)(?:-(?:top|right|bottom|left|block|inline|block-start|block-end|inline-start|inline-end))?",
    "(?:min-|max-)?(?:width|height|inline-size|block-size)",
    "top|right|bottom|left|inset(?:-(?:block|inline|block-start|block-end|inline-start|inline-end))?",
    "overflow(?:-(?:x|y|anchor|wrap))?|overscroll-behavior(?:-[xy])?|scrollbar-gutter",
  ].join("|")})$`,
);
const FUNCTIONS = new Set(["minmax", "repeat", "calc", "min", "max", "clamp", "fit-content", "var"]);

function valueIssue(value: string): string | null {
  for (const [, name] of value.matchAll(/([\w-]*)\(/g)) if (name !== "" && !FUNCTIONS.has(name!)) return `${name}()`;
  for (const token of value.replace(/[\w-]*\(/g, " ").split(/[\s,)/*+]+/).filter(Boolean)) {
    if (token.startsWith("--")) {
      if (!RHYTHM_VARS.has(token)) return token;
      continue;
    }
    if (/^[a-z]+(?:-[a-z]+)*$|^-$|^\d+$|^\d*\.?\d+(?:%|fr|dvh|dvw|cqw|cqh)$/.test(token)) continue;
    const rem = /^(\d*\.?\d+)rem$/.exec(token);
    if (!rem || !(REM_SIZES.has(Number(rem[1])) || Number.isInteger(Number(rem[1]) * 4))) return token;
  }
  return null;
}

/** Allows only layout: every selector starts at the root of its own area and ends at that area's classes. `hidden` lists the classes that display: none reaches. */
export function areaCssIssues(area: keyof typeof UI_AREAS, source: string): { issues: CssIssue[]; classes: Set<string>; hidden: Set<string> } {
  const issues: CssIssue[] = [];
  const classes = new Set<string>();
  const hidden = new Set<string>();
  const css = source.replace(/\/\*[\s\S]*?\*\//g, (text) => text.replace(/[^\n]/g, " "));
  const own = `(?:\\.${UI_AREAS[area].prefix}[a-z0-9]+(?:-[a-z0-9]+)*)+`;
  const selector = new RegExp(`^\\[data-look="new"\\]\\[data-area="${area}"\\](?:\\s+(?:>\\s*)?${own})+$`);
  const add = (offset: number, rule: CssIssue["rule"], detail: string) => issues.push({ offset, rule, detail: detail.trim().slice(0, 80) });

  const declarations = (start: number, end: number): void => {
    let at = start;
    for (const text of css.slice(start, end).split(";")) {
      const offset = at + (text.length - text.trimStart().length);
      at += text.length + 1;
      if (text.trim() === "") continue;
      const match = /^\s*([\w-]+)\s*:\s*([^:]+)$/.exec(text);
      if (!match) add(offset, "css-parse", text);
      else if (!PROPERTIES.test(match[1]!)) add(offset, "css-property", match[1]!);
      else {
        const bad = valueIssue(match[2]!.trim());
        if (bad !== null) add(offset, "css-value", `${match[1]}: ${bad}`);
      }
    }
  };

  const rules = (start: number, end: number, nested: boolean): void => {
    let at = start;
    while (css.slice(at, end).trim() !== "") {
      const offset = at + (css.slice(at, end).length - css.slice(at, end).trimStart().length);
      const open = css.indexOf("{", at);
      const header = css.slice(offset, open === -1 || open >= end ? end : open).trim();
      if (open === -1 || open >= end || /[;}]/.test(header)) return void add(offset, "css-parse", header);
      let depth = 1;
      let close = open + 1;
      for (; close < end && depth > 0; close++) depth += css[close] === "{" ? 1 : css[close] === "}" ? -1 : 0;
      if (depth > 0) return void add(offset, "css-parse", `unclosed ${header}`);
      const body = css.slice(open + 1, close - 1);
      if (header.startsWith("@")) {
        if (nested || !/^@(?:media|container)\s+[\w\s().:<>=-]+$/.test(header)) add(offset, "css-selector", header);
        else rules(open + 1, close - 1, true);
      } else {
        const hides = /(?:^|;)\s*display\s*:\s*none\s*(?:;|$)/.test(body);
        for (const part of header.split(",")) {
          if (!selector.test(part.trim())) add(offset, "css-selector", part);
          else for (const [, name] of part.matchAll(/\.([\w-]+)/g)) classes.add(name!);
          if (hides) for (const [, name] of part.trim().split(/[\s>]+/).at(-1)!.matchAll(/\.([\w-]+)/g)) hidden.add(name!);
        }
        if (body.includes("{")) add(open + 1, "css-selector", `nested rule in ${header}`);
        else declarations(open + 1, close - 1);
      }
      at = close;
    }
  };

  rules(0, css.length, false);
  return { issues, classes, hidden };
}
