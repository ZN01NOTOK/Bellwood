import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { JSHandle, Locator, Page } from "playwright";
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

function observe(target: Locator, withFrame: boolean) {
  return target.evaluateHandle((node, withFrame) => {
    const frame = withFrame ? node.parentElement : node;
    const win = node.ownerDocument.defaultView;
    const measure = (el: typeof node) => {
      const doc = el.ownerDocument;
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
        focused: doc.activeElement === el, focusVisible: el.matches(":focus-visible"), disabled: el.matches(':disabled, [aria-disabled="true"]'),
        checked: el.getAttribute("aria-checked"), busy: el.getAttribute("aria-busy"),
        invalid: el.getAttribute("aria-invalid"), rim: s.boxShadow.match(/^rgba?\([^)]+\)/)?.[0] ?? "none",
        visible: rect.width > 0 && rect.height > 0 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
        hit: el.contains(hit) ? "yes" : (hit?.getAttribute("aria-label") ?? hit?.tagName ?? "outside viewport"),
      };
    };
    const attached = () => node.isConnected && (!withFrame || frame === node.parentElement);
    const sample = () => {
      if (!attached()) throw new Error("Control replaced");
      const box = measure(node);
      return { box, paint: withFrame ? measure(frame) : box };
    };
    const initial = sample();
    let blurred = false;
    const blur = () => { blurred = true; };
    if (initial.box.focused) node.addEventListener("blur", blur);
    // A screenshot may span frames, even if the two endpoint rectangles agree.
    let baseline = "";
    let changed = false;
    let raf = 0;
    const unchanged = () => attached() && JSON.stringify(sample()) === baseline;
    const compare = () => {
      if (unchanged()) raf = win.requestAnimationFrame(compare);
      else changed = true;
    };
    const begin = () => {
      const settled = sample();
      baseline = JSON.stringify(settled);
      raf = win.requestAnimationFrame(compare);
      const lostFocus = blurred;
      blurred = false;
      return { settled, blurred: lostFocus };
    };
    const stop = () => {
      win.cancelAnimationFrame(raf);
      node.removeEventListener("blur", blur);
    };
    return { node, frame, initial, begin, stop, consistent: () => !changed && !blurred && unchanged() };
  }, withFrame);
}

type Sample = Awaited<ReturnType<typeof observe>> extends JSHandle<{ initial: infer T }> ? T : never;
type Box = Sample["box"];
type Expected = Partial<Box>;
type Inspection = Expected & { frame?: { control: string; expected: Expected } };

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
  const validate = async (control: string, box: Box, expected: Expected) => {
    if (!box.visible) await check(control, "coverage", "transparent", "visible");
    for (const [key, value] of Object.entries(expected)) {
      if (key === "offset" && box.outline === "none") continue;
      await check(control, key, box[key as keyof Expected], value);
    }
  };
  const inspect = async (control: string, target: Locator, options: Inspection, scroll = false) => {
    const count = await target.count();
    if (count !== 1 || !await target.isVisible()) {
      await check(control, "coverage", !count ? "missing" : count > 1 ? count + " matches" : "hidden", "visible");
      return;
    }
    if (scroll) await target.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    const { frame, ...expected } = options;
    const outline = frame?.expected ?? expected;
    const label = frame?.control ?? control;
    await using watch = await observe(target, !!frame);
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => watch.evaluate(w => w.stop()));
    const first = await watch.evaluate(w => w.initial);
    const verify = async ({ box, paint }: Sample) => {
      await validate(control, box, expected);
      if (frame) await validate(label, paint, frame.expected);
    };
    await verify(first);
    result.states[state]!.push(control);
    if (frame) result.states[state]!.push(label);
    if (outline.offset === undefined) return first.box;
    const waitStable = async (key: "node" | "frame") => {
      await using element = await watch.getProperty(key);
      await element.asElement()!.waitForElementState("stable", { timeout: 3500 });
    };
    await Promise.all([waitStable("node"), frame && waitStable("frame")]);
    const { settled, blurred } = await target.evaluateAll((elements, w) => {
      if (elements.length !== 1 || elements[0] !== w.node) throw new Error("Control replaced");
      return w.begin();
    }, watch);
    const { paint } = settled;
    let consistent = true;
    if (paint.outline === outline.outline && paint.offset === outline.offset) {
      const pixels = await outlinePaint(page, paint, spec.focus, outline.offset === "-2px");
      consistent = await target.evaluateAll((elements, w) =>
        elements.length === 1 && elements[0] === w.node && w.consistent(), watch);
      await check(label, "outline paint", consistent ? pixels : "changed during capture", "visible");
    }
    if (!isDeepStrictEqual(first, settled)) await verify(settled);
    if (blurred && settled.box.focused) await check(control, "focused", false, true);
    if (consistent) return settled.box;
  };
  const type = (size: number, lineHeight: number): Expected => ({ fontSize: size + "px", weight: spec.weight, lineHeight });
  const focus = (inside = false): Expected => ({
    outline: "2px solid " + spec.focus,
    offset: inside ? "-2px" : "2px",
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
