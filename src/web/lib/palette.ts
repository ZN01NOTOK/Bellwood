import { jellyColorOf, type JellyColorId } from "../../shared/slimes.ts";
export { contrastRatio } from "../../shared/slimes.ts";

const CHART_ORDER: readonly JellyColorId[] = ["grapefruit", "lime", "orange", "kiwi", "strawberry", "lemon"];
export const CHART_CATEGORY_COLORS: readonly string[] = CHART_ORDER.map((id) => jellyColorOf(id).accent);
