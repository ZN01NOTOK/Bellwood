// Mermaid puts its title straight into the drawing or its first group, and Vega gives it a role. Nodes, sections and nested views stand elsewhere.
const OWN_TITLES = [
  "svg > text:not([class])",
  'svg > text:is([class*="Title"], [class$="-title"], .titleText)',
  "svg > g > text:is(.pieTitleText, .radarTitle)",
  "svg > g.main > g:is(.title, .chart-title) > text",
  ".role-title-text:not(.role-scope *)",
].join(", ");

const plain = (text: string | null): string => (text ?? "").replace(/\s+/gu, "");

/** The space over a drawing whose title is gone. */
const MARGIN = 8;

/** Takes the title out of view that a card already shows over the drawing, with the space it took. A title that says something else stays. */
export function hideOwnTitle(svg: SVGSVGElement, title: string): void {
  const own = [...svg.querySelectorAll<SVGGraphicsElement>(OWN_TITLES)].find((text) => plain(text.textContent) === plain(title));
  if (!own || own.getAttribute("display") === "none") return;
  own.setAttribute("display", "none");
  const box = svg.viewBox?.baseVal;
  if (!box) return;
  const cut = svg.getBBox().y - MARGIN - box.y;
  if (cut > 0 && cut < box.height) svg.setAttribute("viewBox", `${box.x} ${box.y + cut} ${box.width} ${box.height - cut}`);
}
