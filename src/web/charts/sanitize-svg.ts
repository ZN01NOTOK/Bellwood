import DOMPurify from "dompurify";

export function sanitizeSvg(svg: string): string {
  const clean = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
  return clean.replace(/@import\b[^;{}]*;?/gi, "").replace(/url\(\s*(?!["']?#)[^)]*\)/gi, "none");
}
