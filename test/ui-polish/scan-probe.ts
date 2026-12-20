import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { outlinePaint } from "./scan-paint.ts";
import { desktopSpec, type Job } from "./scan-spec.ts";

export interface Finding {
  state: string;
  control: string;
  property: string;
  actual: string;
  expected: string;
  screenshot?: string;
}

export interface Result extends Job {
  states: Record<string, string[]>;
  issues: Finding[];
}

export async function settleAnimations(target: Locator) {
  await target.evaluate(async el => {
    const animations: { effect?: { getTiming(): { iterations: number } }; finished: Promise<unknown> }[] = el.getAnimations({ subtree: true });
    const settled = Promise.allSettled(animations.filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished));
    await Promise.race([settled, new Promise((_, reject) => el.ownerDocument.defaultView.setTimeout(() => reject(new Error("Animation did not settle")), 3500))]);
  });
}

async function readBox(target: Locator) {
  return target.evaluate(el => {
    const doc = el.ownerDocument;
    const win = doc.defaultView;
    const s = win.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const hit = doc.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    const border = ["Top", "Right", "Bottom", "Left"].some(side =>
      parseFloat(s["border" + side + "Width"]) > 0 && s["border" + side + "Color"] !== "rgba(0, 0, 0, 0)");
    return {
      radius: s.borderRadius, width: rect.width, height: rect.height, left: rect.left, top: rect.top,
      fontSize: s.fontSize, weight: Number(s.fontWeight), lineHeight: parseFloat(s.lineHeight),
      fill: s.backgroundColor, border, outline: s.outlineStyle === "none" ? "none" : s.outline,
      offset: s.outlineOffset, shadow: s.boxShadow, resize: s.resize,
      focused: doc.activeElement === el, focusVisible: el.matches(":focus-visible"), disabled: el.matches(":disabled"),
      checked: el.getAttribute("aria-checked"), busy: el.getAttribute("aria-busy"),
      invalid: el.getAttribute("aria-invalid"), multiline: el.getAttribute("data-multiline"),
      visible: el.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
      hit: el.contains(hit) ? "yes" : (hit?.getAttribute("aria-label") ?? hit?.tagName ?? "outside viewport"),
    };
  });
}

type Expected = Partial<Awaited<ReturnType<typeof readBox>>>;

export function probe(page: Page, result: Result, dir: string) {
  const { id, theme, scale, viewport, touch } = result;
  const spec = desktopSpec(scale, theme, touch);
  let state = "open";
  const start = (name: string) => {
    state = name;
    result.states[state] = [];
  };
  const check = async (control: string, property: string, actual: unknown, expected: unknown) => {
    if (property === "fontSize" && Math.abs(parseFloat(String(actual)) - parseFloat(String(expected))) < 0.002) return;
    if (actual === expected || (typeof actual === "number" && typeof expected === "number" && Math.abs(actual - expected) < 0.02)) return;
    const issue: Finding = { state, control, property, actual: String(actual), expected: String(expected) };
    const file = join(dir, [id, theme, scale, viewport, touch ? "touch" : "mouse", result.issues.length].join("-") + ".png");
    result.issues.push(issue);
    try {
      await page.screenshot({ path: file, animations: "disabled", timeout: 3000 });
      issue.screenshot = file;
    } catch {
      // A crashed renderer can still report the missing scene.
    }
  };
  const inspect = async (control: string, target: Locator, expected: Expected, scroll = false) => {
    const count = await target.count();
    if (count !== 1 || !await target.isVisible()) {
      await check(control, "coverage", !count ? "missing" : count > 1 ? count + " matches" : "hidden", "visible");
      return;
    }
    if (scroll) await target.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    const box = await readBox(target);
    if (!box.visible) await check(control, "coverage", "transparent", "visible");
    for (const [key, value] of Object.entries(expected)) {
      if (key === "offset" && box.outline === "none") continue;
      await check(control, key, box[key as keyof Expected], value);
    }
    if (expected.offset === "2px" && box.outline === expected.outline && box.offset === expected.offset) {
      await check(control, "outline paint", await outlinePaint(page, box, spec.focus), "visible");
    }
    result.states[state]!.push(control);
    return box;
  };
  const type = (size: number, leading: number): Expected => ({ fontSize: size + "px", weight: spec.weight, lineHeight: size * leading });
  const focus = (keyboard: boolean): Expected => ({
    border: false, shadow: "none", outline: keyboard ? "2px solid " + spec.focus : "none",
    ...(keyboard && { offset: "2px" }),
  });
  return { page, spec, start, check, inspect, type, focus, touch };
}

export type Probe = ReturnType<typeof probe>;

// Textarea contents have no DOM range. Probe the line box after scrolling each end into its own viewport.
export async function memoryEdge(area: Locator, end: boolean) {
  return area.evaluate((el, last) => {
    const doc = el.ownerDocument;
    const s = doc.defaultView.getComputedStyle(el);
    el.scrollIntoView({ block: last ? "end" : "start", behavior: "instant" });
    el.scrollTop = last ? el.scrollHeight : 0;
    const rect = el.getBoundingClientRect();
    const line = parseFloat(s.lineHeight);
    const x = el.clientLeft + parseFloat(s.paddingLeft) + parseFloat(s.textIndent);
    const top = el.clientTop + parseFloat(s.paddingTop) + (last ? el.value.split("\n").length - 1 : 0) * line - el.scrollTop;
    const r = Math.min(parseFloat(last ? s.borderBottomLeftRadius : s.borderTopLeftRadius), rect.height / 2, rect.width / 2);
    const inset = (line - parseFloat(s.fontSize)) / 2;
    for (const y of [top + inset, top + line - inset]) {
      const dy = last ? rect.height - y : y;
      const outside = Math.hypot(Math.max(0, r - x), Math.max(0, r - dy)) > r;
      if (outside || y < el.clientTop || y > el.clientTop + el.clientHeight ||
          doc.elementFromPoint(rect.x + x + 0.5, rect.y + y) !== el) {
        return `clipped at (${x.toFixed(1)}, ${y.toFixed(1)}) in ${rect.width}x${rect.height}, radius ${r}px`;
      }
    }
    return "visible";
  }, end);
}
