import type { Locator } from "playwright";
import { SETTLE_MS } from "../../src/web/limits.ts";
import type { ScreenStep } from "./screens.ts";

export const LOG = 'role=log[name="Messages"]';
export const COMPOSER = 'role=textbox[name="Message"]';
export const DIALOG = "role=dialog";
export const btn = (name: string, within?: string) => `${within === undefined ? "" : `${within} >> `}role=button[name=/(?:^| )${name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?: |$)/]`;
export const waitCharts: ScreenStep[] = [{ waitFor: ".vega-embed canvas, .vega-embed svg" }, { waitFor: 'svg[id^="chart-mermaid-"]' }];
export const stickBottom: ScreenStep = { scroll: { target: LOG, to: "bottom" } };
export const typeInComposer = (text: string): ScreenStep => ({ type: { into: COMPOSER, text } });

// Wait out the guard after the intended action appears. A press that starts earlier is deliberately ignored.
export async function guardedClick(target: Locator) {
  await target.waitFor();
  await target.page().waitForTimeout(SETTLE_MS);
  await target.click();
}
