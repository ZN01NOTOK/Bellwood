import { CHART_CATEGORY_COLORS } from "../lib/palette.ts";
import type { ChartTheme } from "./registry.ts";

const CHART_FONT_SIZE = 13.5;
const CHART_AXIS_FONT_SIZE = 12;

/** `card` names the color variables of a card that shows through the drawing and of its lines. Without one the drawing paints the background of the page. */
export function chartTheme(card: { surface: string; line: string } | null = null): ChartTheme {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string) => style.getPropertyValue(name).trim();
  const background = read(card?.surface ?? "--background");
  const values = {
    foreground: read("--foreground"),
    mutedForeground: read("--muted-foreground"),
    border: read(card?.line ?? "--border"),
    muted: read("--muted"),
    background,
    canvas: card === null ? background : "transparent",
    fontFamily: read("--font-ui"),
  };
  return {
    ...values,
    fontSize: CHART_FONT_SIZE,
    axisFontSize: CHART_AXIS_FONT_SIZE,
    categoryColors: CHART_CATEGORY_COLORS,
    version: JSON.stringify(values),
  };
}
