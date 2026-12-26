import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { Browser } from "playwright";
import { DEVICE_SCALE_FACTOR } from "../ui-polish/limits.ts";
import { probe, type Finding } from "../ui-polish/scan-probe.ts";

export const outlineChanges = [
  "move", "cover", "restyle", "blur", "replace",
  "replace during capture", "shift during capture", "blur during capture",
] as const;

export async function checkOutline(browser: Browser, t: TestContext, change: typeof outlineChanges[number]) {
  const dir = mkdtempSync(resolve(tmpdir(), "outline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const page = await browser.newPage({ deviceScaleFactor: DEVICE_SCALE_FACTOR });
  t.after(() => page.close());
  const issues: Finding[] = [];
  const p = probe(page, {
    id: "new-pm", theme: "light", scale: "md", viewport: "desktop", touch: false, states: {}, issues,
  }, dir);
  await page.setContent(`<div style="padding:100px"><input style="outline:2px solid ${p.spec.focus};outline-offset:-2px;border-radius:0"></div>`);
  await page.keyboard.press("Tab");
  const input = page.locator("input");
  await input.evaluate((el, change) => {
    const measure = el.getBoundingClientRect.bind(el);
    el.getBoundingClientRect = () => {
      el.getBoundingClientRect = measure;
      queueMicrotask(() => {
        el.parentElement!.style.transform = "translateY(-88px)";
        el.style.marginLeft = "12px";
        el.style.width = "240px";
        if (change === "restyle") el.style.borderRadius = "6px";
        if (change === "cover") el.insertAdjacentHTML("afterend", '<div style="position:absolute;left:230px;top:100px;width:20px;height:20px"></div>');
        if (change === "blur") el.blur();
        if (change === "replace") {
          const clone = el.cloneNode(true);
          el.replaceWith(clone);
          clone.focus();
        }
      });
      return measure();
    };
  }, change);
  if (change.endsWith("during capture")) {
    const capture = page.screenshot.bind(page);
    page.screenshot = async options => {
      const png = await capture(options);
      if (options?.clip) await input.evaluate(async (el, change) => {
        if (change.startsWith("shift")) {
          el.style.marginLeft = "24px";
          await new Promise(resolve => el.ownerDocument.defaultView.requestAnimationFrame(resolve));
          el.style.marginLeft = "12px";
        } else if (change.startsWith("replace")) {
          const clone = el.cloneNode(true);
          el.replaceWith(clone);
          clone.focus();
        } else {
          el.blur();
          el.focus();
        }
      }, change);
      return png;
    };
  }
  p.start("keyboard");
  const inspect = () => p.inspect("Model field", input, { focused: true, focusVisible: true, hit: "yes", radius: "0px", ...p.focus(true) });
  if (change === "replace") {
    await assert.rejects(inspect, /detached|not attached|replaced/);
    return;
  }
  const box = await inspect();
  assert.equal(await input.evaluate(el => el.parentElement!.style.transform), "translateY(-88px)");
  if (change === "move") {
    assert.deepEqual(issues, []);
    const actual = await input.boundingBox();
    assert.deepEqual([box?.left, box?.top, box?.width], [actual?.x, actual?.y, actual?.width]);
  } else if (change === "cover") {
    assert.deepEqual(issues.map(i => [i.property, i.actual]), [["hit", "DIV"]]);
  } else if (change === "restyle") {
    assert.deepEqual(issues.map(i => [i.property, i.actual]), [["radius", "6px"]]);
  } else if (change === "blur") {
    assert.ok(issues.some(i => i.property === "focused" && i.actual === "false"));
  } else {
    assert.equal(box, undefined);
    assert.ok(issues.some(i => i.property === "outline paint" && i.actual === "changed during capture"));
  }
}
