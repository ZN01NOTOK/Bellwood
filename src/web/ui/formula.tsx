import { memo, useMemo, useSyncExternalStore } from "react";
import type { ComponentProps, ReactNode } from "react";
import type { KatexOptions } from "katex";
import type { MathPlace } from "../../shared/math.ts";
import { MATH_ATTR, MATH_TEX_ATTR } from "../../shared/remark-math.ts";
import { ChartLruCache } from "../charts/cache.ts";
import { wordsOf } from "../plainText.ts";
import type { Words } from "../plainText.ts";
import { MATH_CACHE_MAX, MATH_LOAD_RETRY_MS } from "../limits.ts";

type Katex = (typeof import("katex"))["default"];

let katex: Katex | null = null;
let loading = false;
const listeners = new Set<() => void>();
/** Null for a formula that KaTeX cannot read. The theme does not change the markup, so nothing in here goes stale. */
const drawn = new ChartLruCache<string | null>(MATH_CACHE_MAX);

/** Gets KaTeX, unless it is there or on its way. */
export function loadMath(): void {
  if (katex || loading) return;
  loading = true;
  Promise.all([import("katex"), import("./formula.css")]).then(
    ([module]) => {
      katex = module.default;
      loading = false;
      for (const fn of [...listeners]) fn();
    },
    // Until then each formula shows as it was written.
    () => setTimeout(() => { loading = false; if (listeners.size > 0) loadMath(); }, MATH_LOAD_RETRY_MS),
  );
}

function subscribeMath(fn: () => void): () => void {
  listeners.add(fn);
  loadMath();
  return () => listeners.delete(fn);
}

export const isMathReady = (): boolean => katex !== null;

const OPTIONS: KatexOptions = {
  output: "html",
  throwOnError: true,
  strict: false,
  // A formula with an address, a picture or HTML in it stays as it was written.
  trust: ({ command }) => { throw new Error(`${command} is off`); },
};

/** A formula in the line breaks between its parts. Each has a box that scrolls when the part is wider than the page. */
function boxParts(html: string): string {
  const root = document.createElement("template");
  root.innerHTML = html;
  for (const part of root.content.querySelectorAll(".katex-html > .katex-base")) {
    const box = document.createElement("span");
    box.className = "math-part";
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
    if (!isLarge) html = boxParts(html);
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
export function MathText({ children }: { children: string | Words }) {
  return useMemo(() => (typeof children === "string" ? wordsOf(children) : children).map((part, i) =>
    typeof part === "string" ? part : <Formula key={i} tex={part.tex} raw={part.raw} place={part.place === "inline" ? "inline" : "display"} />), [children]);
}
