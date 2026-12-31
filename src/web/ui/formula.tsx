import { memo, useMemo, useSyncExternalStore } from "react";
import type { ComponentProps, ReactNode } from "react";
import type { KatexOptions } from "katex";
import { mathIn } from "../../shared/math.ts";
import type { MathPlace } from "../../shared/math.ts";
import { MATH_ATTR, MATH_TEX_ATTR } from "../../shared/remark-math.ts";
import { ChartLruCache } from "../charts/cache.ts";
import { MATH_CACHE_MAX, MATH_LOAD_RETRY_MS, MATH_WIDE_CHARS } from "../limits.ts";

type Katex = (typeof import("katex"))["default"];

let katex: Katex | null = null;
let loading = false;
const listeners = new Set<() => void>();
/** Null for a formula that KaTeX cannot read. The theme does not change the markup, so nothing in here goes stale. */
const drawn = new ChartLruCache<string | null>(MATH_CACHE_MAX);

function load(): void {
  if (katex || loading) return;
  loading = true;
  Promise.all([import("katex"), import("./formula.css")]).then(
    ([module]) => {
      katex = module.default;
      for (const fn of [...listeners]) fn();
    },
    // Until then each formula shows as it was written.
    () => setTimeout(() => { if (listeners.size > 0) load(); }, MATH_LOAD_RETRY_MS),
  ).finally(() => { loading = false; });
}

function subscribeMath(fn: () => void): () => void {
  listeners.add(fn);
  load();
  return () => listeners.delete(fn);
}

const isMathReady = (): boolean => katex !== null;

const OPTIONS: KatexOptions = {
  output: "html",
  throwOnError: true,
  strict: false,
  // A formula with an address, a picture or HTML in it stays as it was written.
  trust: ({ command }) => { throw new Error(`${command} is off`); },
};

/** A formula in the line breaks between its parts. A part that is wider than the page scrolls in its own box. */
function boxWideParts(html: string): string {
  const root = document.createElement("template");
  root.innerHTML = html;
  for (const part of root.content.querySelectorAll(".katex-html > .katex-base")) {
    if (part.textContent.length <= MATH_WIDE_CHARS) continue;
    const box = document.createElement("span");
    box.className = "math-wide";
    part.replaceWith(box);
    box.append(part);
  }
  return root.innerHTML;
}

/** The markup of a formula, or null when it can only show as it was written. */
function mathHtml(tex: string, isLarge: boolean): string | null {
  if (!katex) return null;
  const key = `${isLarge ? "large" : "small"}\0${tex}`;
  const known = drawn.get(key);
  if (known !== undefined) return known;
  let html: string | null = null;
  try {
    html = katex.renderToString(tex, { ...OPTIONS, displayMode: isLarge });
    if (!isLarge && tex.length > MATH_WIDE_CHARS) html = boxWideParts(html);
  } catch {
    // Agents write formulas that KaTeX does not know. Their source still says what they meant.
  }
  drawn.set(key, html);
  return html;
}

/** One formula. It shows as it was written until it can be drawn, and for good when it is wrong. */
const Formula = memo(function Formula({ tex, raw, place, sourceRange }: { tex: string; raw: ReactNode; place: MathPlace; sourceRange?: string | undefined }) {
  useSyncExternalStore(subscribeMath, isMathReady);
  const html = mathHtml(tex, place !== "inline");
  const Tag = place === "block" ? "div" : "span";
  if (html === null) return <Tag data-source={sourceRange}>{raw}</Tag>;
  return <Tag data-math={place} data-source={sourceRange} role="math" aria-label={tex} dangerouslySetInnerHTML={{ __html: html }} />;
});

type Marked = ComponentProps<"span"> & { [MATH_ATTR]?: MathPlace; [MATH_TEX_ATTR]?: string; "data-source"?: string };

/** What a formula in Markdown becomes. */
export function MarkdownMath({ children, [MATH_ATTR]: place = "inline", [MATH_TEX_ATTR]: tex = "", "data-source": range }: Marked) {
  return <Formula tex={tex} raw={children} place={place} sourceRange={range} />;
}

/** Plain text with its formulas in the line. */
export function MathText({ children: text }: { children: string }) {
  return useMemo(() => {
    const parts: ReactNode[] = [];
    let at = 0;
    for (const { start, end, tex, place } of mathIn(text).found) {
      parts.push(text.slice(at, start), <Formula key={start} tex={tex} raw={text.slice(start, end)} place={place === "inline" ? place : "display"} />);
      at = end;
    }
    return at === 0 ? text : <>{parts}{text.slice(at)}</>;
  }, [text]);
}
