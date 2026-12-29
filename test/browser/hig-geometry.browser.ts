import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, it } from "node:test";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { API_PATHS } from "../../src/shared/api.ts";
import { UI_TARGET } from "../../src/shared/ui-target.ts";
import { SPACE_REM, UI_SCALE_ROOT_PX } from "../../src/shared/ui-tokens.ts";
import { authCookieForContext, startWorkbench } from "../e2e/workbench-browser.ts";
import { guardedClick } from "../ui-polish/screen-actions.ts";
import { checkOutline, outlineChanges } from "./hig-outline.ts";
import { checkDuplicateProjectTouch, checkProjectActions } from "./project-actions.ts";
import { desktopSpec } from "../ui-polish/scan-spec.ts";
import { runMachineChecks } from "../ui-polish/checks.ts";
import { inPage } from "../ui-polish/in-page-api.ts";
import { seedScenario, workerReport } from "../ui-polish/seed.ts";
import {
  concentricRadiusHits,
  headerButtonUniformityHits,
  headerKeylineSyncHits,
  statusIconSyncHits,
  typeRoleComboHits,
} from "../ui-polish/structure-checks.ts";

const STYLES_CSS = readFileSync(resolve(import.meta.dirname, "../../src/web/styles.css"), "utf8").replace(
  /^@import\s+["']tailwindcss["'];\s*$/m,
  "",
).replace('@import "./ui/target.css";', readFileSync(resolve(import.meta.dirname, "../../src/web/ui/target.css"), "utf8"));

let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
});

void it("resolves the canvas before any stylesheets or application modules load", async (t) => {
  const html = readFileSync(resolve(import.meta.dirname, "../../dist/web/index.html"), "utf8");
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route("**/*", route => route.request().resourceType() === "document"
    ? route.fulfill({ contentType: "text/html", body: html })
    : route.abort());
  await page.addInitScript(() => {
    const { location, localStorage } = globalThis as unknown as {
      location: { search: string };
      localStorage: { setItem(key: string, value: string): void; clear(): void };
    };
    localStorage.clear();
    if (location.search) localStorage.setItem("agent-hub.uiTheme", location.search.slice(1));
  });
  for (const [choice, system, resolved, stored] of [
    ["carbon", "light", "dark", "dark"],
    ["original", "dark", "light", "light"],
    ["bay", "dark", "light", "light"],
    ["bay-blue", "dark", "light", "light"],
    ["system", "dark", "dark", "system"],
    ["unknown", "light", "light", "unknown"],
    ["", "dark", "dark", null],
  ] as const) {
    await page.emulateMedia({ colorScheme: system });
    await page.goto(`http://localhost/?${choice}`);
    const root = page.locator("html");
    assert.equal(await root.getAttribute("data-ui-theme"), resolved);
    assert.equal(await page.locator('meta[name="theme-color"]').getAttribute("content"), resolved === "dark" ? "#212121" : "#ffffff");
    const style = await root.getAttribute("style");
    assert.ok(style?.includes(`color-scheme: ${resolved}`));
    assert.ok(style?.includes(resolved === "dark" ? "background-color: rgb(33, 33, 33)" : "background-color: rgb(255, 255, 255)"));
    const state = await page.context().storageState();
    assert.equal(state.origins[0]?.localStorage.find(item => item.name === "agent-hub.uiTheme")?.value ?? null, stored);
  }
});

void it("keeps project list labels and group icons still while hovering a pinned row", async (t) => {
  const workbench = await startWorkbench();
  t.after(() => workbench.close());
  const { pmId } = await workbench.client.createPm({ name: "Pinned example", persona: "" });
  assert.ok((await workbench.client.putJson(API_PATHS.pmPin(pmId), { pinned: true })).ok);
  const page = await workbench.openPage();
  const list = page.locator("nav[aria-label=Projects]");
  const label = list.locator('[aria-label="Pinned"] .t-row-name');
  const box = await label.boundingBox();
  assert.ok(box);
  const landmarks = list.locator('.t-group svg, .t-row-name');
  const sample = () => landmarks.evaluateAll(elements => elements.map(el => {
    const icon = el as unknown as { getBoundingClientRect(): { x: number; y: number }; getAnimations(): unknown[] };
    const { x, y } = icon.getBoundingClientRect();
    return { x, y, animations: icon.getAnimations().length };
  }));
  const before = await sample();
  assert.ok(before.length >= 3);
  assert.ok(before.every(icon => icon.animations === 0));
  for (const y of [box.y + box.height / 2, box.y + box.height - 0.9]) {
    await page.mouse.move(box.x + box.width + 60, y);
    await page.mouse.move(box.x + box.width / 2, y);
    assert.ok(await list.locator('[aria-label="Pinned"] .t-row-name:hover').isVisible());
    assert.ok(await list.getByRole("button", { name: "Unpin Pinned example" }).isVisible());
    assert.deepEqual(await sample(), before);
  }
  await checkProjectActions(list);
});

void it("keeps duplicate pinned names and their actions visible on a narrow touch desktop", checkDuplicateProjectTouch);
void it("keeps touch actions separate across the gap between project groups", async (t) => {
  const bench = await startWorkbench();
  t.after(() => bench.close());
  const { pmId } = await bench.client.createPm({ name: "Touch example", persona: "" });
  assert.ok((await bench.client.putJson(API_PATHS.pmPin(pmId), { pinned: true })).ok);
  const page = await bench.browser.newPage({ hasTouch: true });
  await page.context().addCookies([authCookieForContext(bench.origin, bench.client.cookie)]);
  await page.goto(bench.origin);
  const list = page.locator("nav[aria-label=Projects]");
  const [pin, more, add] = await Promise.all(["Unpin Touch example", "More for Touch example", /New project manager on/]
    .map(name => list.getByRole("button", { name }).boundingBox()));
  assert.ok(pin && more && add);
  for (const box of [pin, more, add]) assert.ok(box.width >= 44 && box.height >= 44);
  assert.ok(pin.x + pin.width <= more.x && more.y + more.height < add.y);
  const x = add.x + add.width / 2;
  await page.touchscreen.tap(x, (more.y + more.height + add.y) / 2);
  assert.ok(await list.isVisible() && !await page.getByRole("menu").isVisible());
  await page.touchscreen.tap(x, add.y + 2);
  await page.getByRole("dialog").waitFor();
});

async function openWork(page: Page) {
  const show = page.getByRole("button", { name: "Show side panel", exact: true });
  const tab = page.getByRole("tab", { name: "Work", exact: true });
  await show.or(tab).waitFor();
  if (await show.isVisible()) await show.click();
  await tab.waitFor();
}

async function checkRowHover(page: Page, row: Locator) {
  await page.mouse.move(0, 0);
  const firstFrames = await row.evaluateHandle(el => {
    const win = el.ownerDocument.defaultView;
    const colors: string[] = [];
    const sample = () => win.requestAnimationFrame(() => colors.push(win.getComputedStyle(el).backgroundColor));
    el.addEventListener("pointerenter", sample, { once: true });
    el.addEventListener("pointerleave", sample, { once: true });
    return colors;
  });
  const settledFill = () => row.evaluate(async el => {
    const win = el.ownerDocument.defaultView;
    await new Promise(resolve => win.requestAnimationFrame(resolve));
    await Promise.all(el.getAnimations().map((animation: { finished: Promise<unknown> }) => animation.finished));
    return win.getComputedStyle(el).backgroundColor;
  });
  const rest = await settledFill();
  await row.hover();
  const hover = await settledFill();
  assert.notEqual(hover, rest, row.toString());
  await page.mouse.move(0, 0);
  assert.equal(await settledFill(), rest, row.toString());
  assert.deepEqual(await firstFrames.jsonValue(), [hover, rest], row.toString());
  return hover;
}

void it("applies desktop project and Work row fills on the first frame of pointer entry and exit", async (t) => {
  let hash = "";
  const workbench = await startWorkbench({ async seed({ home, dir }) {
    await seedScenario({ home, projectsDir: resolve(dir, "projects"), scenario(s) {
      s.pm("other", "Other", s.repo("other"));
      const pm = s.pm("owner", "Owner", s.repo("owner"));
      hash = "#/c/" + pm.conversationId;
      const job = { task: "Inspect", noWorktree: true };
      const summary = s.ledger.hubCall(pm.sessionId, "worker.start", { ...job, title: "Summary" }).data.worker;
      const first = s.ledger.hubCall(pm.sessionId, "worker.start", { ...job, title: "First check", newGroup: "Checks", requestId: "first" }).data.worker;
      const second = s.ledger.hubCall(pm.sessionId, "worker.start", { ...job, title: "Second check", groupId: first.taskGroup!.id, requestId: "second" }).data.worker;
      for (const worker of [summary, first, second]) {
        s.ledger.hubCall(pm.sessionId, "worker.end", { workerId: worker.id });
      }
      s.ledger.hubCall(pm.sessionId, "ask", { text: "Proceed?", options: ["Yes", "No"] });
    } });
  } });
  t.after(() => workbench.close());
  const page = await workbench.openPage({ hash });
  await openWork(page);
  const side = page.locator('section[data-place="side"]');
  const rows = side.locator("button.t-row-main");
  const row = (text: string) => rows.filter({ hasText: text });
  await checkRowHover(page, page.getByRole("navigation").locator("button.t-row-main").filter({ hasText: "Other" }));
  await checkRowHover(page, row("Proceed?"));
  for (const view of ["Recent", "History"]) {
    if (view === "History") {
      await side.getByRole("button", { name: "Done", exact: true }).click();
      await side.getByRole("textbox", { name: "Search work history" }).waitFor();
    }
    await t.test(view, async () => {
      await checkRowHover(page, row("Summary"));
      await checkRowHover(page, row("First check"));
      await checkRowHover(page, row("Second check"));
    });
  }
  await side.getByRole("textbox", { name: "Search work history" }).fill("Checks");
  const group = row("Checks G");
  const fill = await checkRowHover(page, group);
  await group.click();
  await page.getByRole("tab", { name: /^Checks G\d+$/, selected: true }).waitFor();
  await checkRowHover(page, row("First check"));
  await page.getByRole("tab", { name: "Work", exact: true }).click();
  assert.equal(await side.getByRole("textbox", { name: "Search work history" }).inputValue(), "Checks");
  assert.equal(await checkRowHover(page, group), fill);
});

void it("keeps the report status and trailing detail aligned and the phone dot flush", async (t) => {
  let hash = "";
  const workbench = await startWorkbench({ async seed({ home, dir }) {
    await seedScenario({ home, projectsDir: resolve(dir, "projects"), scenario(s) {
      const pm = s.pm("owner", "Reports", s.repo("owner"));
      hash = "#/c/" + pm.conversationId;
      s.worker(pm, undefined, "Check layout", "Inspect", workerReport("有问题", "Blocked"));
    } });
  } });
  t.after(() => workbench.close());
  for (const mobile of [true, false]) {
    const page = await workbench.browser.newPage({ hasTouch: mobile, viewport: { width: mobile ? 390 : 1440, height: 844 } });
    await page.context().addCookies([authCookieForContext(workbench.origin, workbench.client.cookie)]);
    await page.goto(workbench.origin + "/" + hash);
    const row = mobile ? page.locator("article[data-worker-report] > button[data-bubble]")
      : page.getByRole("log").locator("button.t-row-main").filter({ hasText: "Check layout" });
    const inset = (mobile ? SPACE_REM.px14 : UI_TARGET.rhythmRem.row.padX) * UI_SCALE_ROOT_PX.md;
    const measure = () => row.evaluate((button, phone) => {
      const bounds = button.getBoundingClientRect();
      const leading = button.querySelector(phone ? "[data-dot]" : ".t-slot")!.getBoundingClientRect();
      const end = button.querySelector(phone ? ":scope > svg:last-child" : ".t-row-end")!.getBoundingClientRect();
      return [leading.left - bounds.left, bounds.right - end.right];
    }, mobile);
    assert.deepEqual(await measure(), [mobile ? 0 : inset, inset]);
    if (mobile) continue;
    assert.equal(await row.locator("[data-dot]").count(), 0);
    await row.hover();
    assert.deepEqual(await measure(), [inset, inset]);
    await row.click();
    await page.locator('section[data-place="side"]').getByText("Blocked", { exact: true }).waitFor();
    await page.mouse.move(0, 0);
    assert.deepEqual(await measure(), [inset, inset]);
  }
});

function dividerLine(divider: Locator) {
  return divider.evaluate(el => {
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    return { width: style.width, color: style.backgroundColor, outline: style.outlineStyle };
  });
}

void it("tracks divider hover, retained focus and dragging across the full resize targets", async (t) => {
  const workbench = await startWorkbench();
  t.after(() => workbench.close());
  const { conversationId } = await workbench.client.createPm({ name: "Dividers", persona: "" });
  const page = await workbench.openPage({ hash: "#/c/" + conversationId, viewport: { width: 1440, height: 900 } });
  await openWork(page);
  const joint = page.getByRole("separator", { name: "Resize project list" });
  const gap = page.getByRole("separator", { name: "Resize side panel" });
  await gap.waitFor();
  const away = () => page.mouse.move(720, 450);
  await away();
  assert.equal((await dividerLine(joint)).color, "rgb(255, 255, 255)");
  assert.equal((await dividerLine(gap)).color, "rgb(235, 235, 235)");
  const missingHover: string[] = [];
  for (const [divider, other] of [[joint, gap], [gap, joint]] as const) {
    const rest = await dividerLine(divider);
    const otherRest = await dividerLine(other);
    const box = await divider.boundingBox();
    assert.ok(box);
    const y = box.y + box.height / 2;
    const line = () => dividerLine(divider);
    await page.mouse.move(box.x + box.width / 2, y);
    const hover = await line();
    assert.equal(hover.width, "1px");
    assert.notEqual(hover.color, rest.color);
    await away();
    assert.deepEqual(await line(), rest);
    await other.click();
    await divider.click();
    await away();
    assert.ok(await divider.and(page.locator(":focus:not(:focus-visible)")).isVisible());
    assert.deepEqual(await dividerLine(other), otherRest);
    assert.deepEqual(await line(), rest, "only keyboard focus paints the outline");
    await page.mouse.click(720, y);
    assert.deepEqual(await line(), rest);

    for (const offset of [-5.5, -5, -4.5, -4, 0, 4, 4.5, 5, 5.5]) {
      const label = divider.toString() + " at " + offset + "px";
      const inside = Math.abs(offset) <= 5;
      const delta = offset < 0 ? -12 : 12;
      const before = await divider.boundingBox();
      assert.ok(before);
      const x = before.x + before.width / 2;
      await page.mouse.move(x + offset, y);
      assert.deepEqual(await line(), inside ? hover : rest, label + " without focus");
      await page.mouse.click(x, y);
      await away();
      await page.mouse.move(x + offset, y);
      const cursor = await page.evaluate<string>("getComputedStyle(document.documentElement).cursor");
      assert.equal(cursor === "ew-resize", inside, label + " cursor");
      const retained = await line();
      if (inside && retained.color !== hover.color) missingHover.push(label);
      else assert.deepEqual(retained, inside ? hover : rest, label + " with focus");
      await page.mouse.down();
      await page.mouse.move(x + offset + delta, y, { steps: 3 });
      const moved = await divider.boundingBox();
      assert.ok(moved);
      assert.ok(Math.abs(moved.x - before.x - (inside ? delta : 0)) < 0.1, label + " displacement");
      if (inside) {
        const drag = await line();
        assert.equal(drag.width, "1px");
        assert.notEqual(drag.color, rest.color);
        assert.equal(drag.color, hover.color);
        assert.equal(await divider.getAttribute("data-separator"), "active");
      }
      await page.mouse.up();
      if (inside) assert.deepEqual(await line(), rest, label + " on release");
      await page.mouse.click(720, y);
      assert.deepEqual(await line(), rest);
      await page.mouse.move(moved.x + moved.width / 2 + offset, y);
      assert.deepEqual(await line(), inside ? hover : rest, label + " after drag");
    }
    await away();
    await divider.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    const keyboard = await line();
    assert.equal(keyboard.width, "1px");
    assert.equal(keyboard.outline, "solid");
    assert.equal((await focusStyle(divider)).outline, "1px solid");
    assert.notEqual(keyboard.color, hover.color);
    await divider.hover();
    assert.deepEqual(await line(), keyboard, "hover must preserve keyboard focus");
    await away();
    assert.deepEqual(await line(), keyboard);
    await page.keyboard.press("Tab");
  }
  assert.deepEqual(missingHover, [], "Re-entering a focused divider should show the resize target");
});

void it("keeps the PM name and every touch action visible on a narrow phone at XL", async (t) => {
  const workbench = await startWorkbench();
  t.after(() => workbench.close());
  const name = "Kestrel";
  const { conversationId } = await workbench.client.createPm({ name, persona: "", folder: workbench.env.dir });
  const phone = await workbench.browser.newPage({ hasTouch: true, viewport: { width: 320, height: 700 }, reducedMotion: "reduce" });
  t.after(() => phone.close());
  await phone.context().addCookies([authCookieForContext(workbench.origin, workbench.client.cookie)]);
  await phone.addInitScript(() => {
    const { localStorage } = globalThis as unknown as { localStorage: { setItem(key: string, value: string): void } };
    localStorage.setItem("agent-hub.uiScale", "xl");
  });
  await phone.goto(workbench.origin + "/#/c/" + conversationId);
  await phone.locator('html[data-ui-scale="xl"]').waitFor();
  const title = phone.getByRole("heading", { name, exact: true });
  const header = title.locator("xpath=ancestor::header");
  for (const width of [320, 430]) {
    await phone.setViewportSize({ width, height: 700 });
    const heading = await title.boundingBox();
    assert.ok(heading && heading.width >= 56, "PM name at " + width + "px: " + heading?.width);
    const names = ["Back", "View Kestrel's profile", "Side chat", "Open terminal", "Browse project files", "Show work panel"];
    for (const [index, label] of names.entries()) {
      const button = header.getByRole("button", { name: label, exact: true });
      const box = await button.boundingBox();
      assert.ok(box && box.width >= 44 && box.height >= 44 && box.x >= 0 && box.x + box.width <= width, label);
      if (index >= 2) {
        if (width === 320) assert.ok(box.y >= heading.y + heading.height, label + " stays below the title");
        else assert.ok(box.y < heading.y + heading.height && box.y + box.height > heading.y, label + " shares the title row");
      }
      await button.tap({ trial: true });
    }
  }
});

function focusStyle(target: Locator) {
  return target.evaluate(el => {
    const { getComputedStyle } = globalThis as unknown as {
      getComputedStyle(element: unknown): {
        backgroundColor: string; outlineWidth: string; outlineStyle: string; outlineColor: string;
        outlineOffset: string; borderWidth: string; boxShadow: string;
      };
    };
    const css = getComputedStyle(el);
    return {
      fill: css.backgroundColor, outline: css.outlineWidth + " " + css.outlineStyle, color: css.outlineColor,
      offset: css.outlineOffset, edges: { outline: css.outlineStyle, border: css.borderWidth, shadow: css.boxShadow },
    };
  });
}

async function checkFrameRing(frame: Locator) {
  const input = frame.locator("textarea");
  await input.focus();
  assert.equal((await focusStyle(frame)).outline, "2px solid", frame.toString());
  await input.blur();
  assert.equal((await focusStyle(frame)).edges.outline, "none");
}

async function checkDesktopFocus(page: Page) {
  const frame = page.locator('section[data-place="chat"] .t-box');
  const input = frame.locator("textarea");
  const add = frame.getByRole("button", { name: "Add files" });
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.locator(`html[data-ui-theme="${colorScheme}"]`).waitFor();
    const spec = desktopSpec("md", colorScheme, false);
    await input.focus();
    const scripted = await focusStyle(frame);
    assert.equal(scripted.fill, spec.raised);
    assert.ok(scripted.edges.shadow.startsWith(spec.edge + " 0px 0px 0px 1px"));
    await page.keyboard.press("Shift+Tab");
    assert.equal(await frame.locator("textarea:focus").count(), 0);
    const resting = await focusStyle(frame);
    assert.ok(resting.edges.shadow.startsWith(spec.rim + " 0px 0px 0px 1px"));
    const bounds = await frame.boundingBox();
    await page.keyboard.press("Tab");
    assert.ok(await frame.locator("textarea:focus-visible").isVisible());
    const focused = await focusStyle(frame);
    assert.deepEqual(focused, scripted);
    assert.deepEqual(await frame.boundingBox(), bounds);
    await page.keyboard.type("draft");
    assert.deepEqual(await focusStyle(frame), focused);
    await page.keyboard.press("Tab");
    assert.ok(await add.and(page.locator(":focus-visible")).isVisible());
    const ring = await focusStyle(add);
    assert.equal(ring.outline, "2px solid");
    assert.equal(ring.color, spec.focus);
    assert.equal(ring.offset, "2px");
    assert.deepEqual(await focusStyle(frame), resting);
    await page.keyboard.press("Shift+Tab");
    assert.ok(await frame.locator("textarea:focus").isVisible());
    assert.deepEqual(await focusStyle(frame), focused);
    await input.click();
    assert.deepEqual(await focusStyle(frame), scripted);
    await page.keyboard.type(" text");
    await page.keyboard.press("ControlOrMeta+a");
    assert.deepEqual(await focusStyle(frame), scripted);
    await page.keyboard.press("Backspace");
    await input.blur();
    assert.deepEqual(await focusStyle(frame), resting);
    await input.click();
    assert.deepEqual(await focusStyle(frame), scripted);
  }
}

void it("shows keyboard focus on the message field in forced colors", async (t) => {
  const workbench = await startWorkbench();
  t.after(() => workbench.close());
  const { conversationId } = await workbench.client.createPm({ name: "Contrast", persona: "" });
  const page = await workbench.openPage({ hash: "#/c/" + conversationId });
  const frame = page.locator(".t-box");
  const input = frame.locator("textarea");
  await page.emulateMedia({ forcedColors: "active" });
  await input.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  assert.ok(await frame.locator("textarea:focus-visible").isVisible());
  const forced = await focusStyle(input);
  assert.equal(forced.outline, "2px solid");
  assert.equal(forced.offset, "-2px");
  const highlight = await input.evaluate(el => {
    const probe = el.ownerDocument.createElement("span");
    el.ownerDocument.body.appendChild(probe);
    probe.style.outlineColor = "Highlight";
    const color = el.ownerDocument.defaultView.getComputedStyle(probe).outlineColor;
    probe.remove();
    return color;
  });
  assert.equal(forced.color, highlight);
});

void it("keeps Send reachable with ten attachments and a long draft at XL", async (t) => {
  const workbench = await startWorkbench();
  t.after(() => workbench.close());
  const { conversationId } = await workbench.client.createPm({ name: "Attachments", persona: "" });
  const page = await workbench.openPage({ hash: "#/c/" + conversationId, uiScale: "xl", viewport: { width: 960, height: 560 } });
  const frame = page.locator(".t-box");
  await frame.locator("textarea").fill("line\n".repeat(18) + "end");
  const files = Array.from({ length: 10 }, (_, i) => ({ name: `sprint-report-revision-${i}.txt`, mimeType: "text/plain", buffer: Buffer.from("example") }));
  await page.locator('input[type="file"]').first().setInputFiles(files);
  const remove = frame.getByRole("button", { name: /^Remove sprint/ });
  await remove.nth(9).waitFor();
  const send = frame.getByRole("button", { name: "Send", exact: true });
  const unreachable: number[] = [];
  for (const width of [960, 1120]) {
    await page.setViewportSize({ width, height: 560 });
    const box = await send.boundingBox();
    assert.ok(box);
    if (box.y < 0 || box.y + box.height > 560) {
      unreachable.push(width);
      continue;
    }
    await send.click({ trial: true });
  }
  assert.deepEqual(unreachable, [], "Send must stay inside the 560px viewport");
  await remove.last().click();
  assert.equal(await remove.count(), 9);
});

void it("keeps wrapping decision options aligned and shows focus on the reply and composer", async (t) => {
  let hash = "";
  const workbench = await startWorkbench({ async seed({ home, dir }) {
    await seedScenario({ home, projectsDir: resolve(dir, "projects"), scenario(s) {
      const pm = s.pm("owner", "Wrapping options", s.repo("owner"));
      hash = "#/c/" + pm.conversationId;
      s.ledger.hubCall(pm.sessionId, "ask", {
        text: "Select a retry policy", options: ["Keep retrying until the connection recovers. ".repeat(4), "Stop"],
      });
    } });
  } });
  t.after(() => workbench.close());
  await t.test("Desktop", async () => {
    const page = await workbench.openPage({ hash, viewport: { width: 960, height: 560 } });
    const option = page.locator(".t-answer").first();
    await option.waitFor({ timeout: 5000 });
    const geometry = await option.evaluate(el => {
      const css = el.ownerDocument.defaultView.getComputedStyle(el);
      const marker = el.querySelector(".t-answer-letter").getBoundingClientRect();
      const box = el.closest(".t-box");
      const reply = box.querySelector("textarea").getBoundingClientRect();
      const question = box.querySelector(".t-question-text").getBoundingClientRect();
      const send = box.querySelector('[aria-label="Reply"]').getBoundingClientRect();
      const button = el.getBoundingClientRect();
      return { height: button.height, radius: css.borderRadius, padding: css.paddingLeft,
        text: question.left - reply.left, left: marker.left - reply.left, right: send.right };
    });
    assert.ok(geometry.height > 44);
    assert.equal(geometry.radius, "14px");
    assert.equal(geometry.padding, "12px");
    assert.ok(Math.abs(geometry.text) <= 1 && Math.abs(geometry.left) <= 1, JSON.stringify(geometry));

    await checkDesktopFocus(page);
    await guardedClick(page.getByRole("button", { name: "Not now", exact: true }));
    const send = await page.getByRole("button", { name: "Send", exact: true }).boundingBox();
    assert.ok(send && Math.abs(send.x + send.width - geometry.right) <= 1);
    await checkDesktopFocus(page);
    await page.locator('nav[aria-label="Projects"]').getByRole("button", { name: /Router/ }).click();
    await page.getByRole("region", { name: "Router", exact: true }).getByRole("log").waitFor();
    const router = page.locator(".t-box");
    await router.locator("textarea:focus").waitFor();
    await page.keyboard.type("draft");
    assert.equal(await router.locator("textarea").inputValue(), "draft");
    assert.equal((await focusStyle(router)).edges.outline, "none");
  });

  for (const scale of ["md", "sm"]) {
    const phone = await workbench.browser.newPage({ hasTouch: true, viewport: { width: 390, height: 844 } });
    await phone.context().addCookies([authCookieForContext(workbench.origin, workbench.client.cookie)]);
    await phone.addInitScript(value => {
      const { localStorage } = globalThis as unknown as { localStorage: { setItem(key: string, value: string): void } };
      localStorage.setItem("agent-hub.uiScale", value);
    }, scale);
    await phone.goto(workbench.origin + "/" + hash);
    const stop = phone.locator("[data-ask-option]").filter({ hasText: "Stop" });
    await stop.scrollIntoViewIfNeeded();
    const box = await stop.boundingBox();
    assert.ok(box && box.height >= 44, scale + " short decision target: " + box?.height);
    await checkFrameRing(phone.locator(".composer-frame"));
    await phone.close();
  }
});

void it("reports zero HIG findings on compliant real DOM and catches all 5 violations on broken real DOM", async (t) => {
  const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
  const page = await context.newPage();
  t.after(() => context.close());

  const compliantHtml = `<!doctype html><html><head><style>
    html { font-size: 16px; font-family: system-ui, sans-serif; }
    body { margin: 0; background: #fff; color: #1c1917; }
    .work-panel { width: 400px; display: flex; flex-direction: column; }
    header { height: 44px; padding: 0 12px 0 20px; display: flex; align-items: center; justify-content: space-between; }
    h1 { margin: 0; font-size: 15px; font-weight: 600; line-height: 20px; }
    .actions { display: flex; gap: 4px; }
    .icon-btn { width: 32px; height: 32px; padding: 0; border: 0; background: transparent; display: inline-flex; align-items: center; justify-content: center; }
    .icon-btn svg { width: 16px; height: 16px; }
    .right-rail-scroll { padding: 0 20px 24px; }
    .card { border-radius: 12px; padding: 8px; background: #f8f6f2; }
    .inner-btn { border-radius: 4px; width: 32px; height: 32px; background: #fcd882; border: 0; }
    .row-label { font-size: 13.5px; font-weight: 400; line-height: 20px; margin: 0; }
  </style></head><body>
    <aside class="work-panel" aria-label="Work panel">
      <header>
        <h1>Worker</h1>
        <div class="actions">
          <button class="icon-btn" aria-label="More"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg></button>
          <button class="icon-btn" aria-label="Close"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg></button>
        </div>
        <span data-worker-id="7" data-worker-status-source="header"><svg class="work-status-icon" data-status="failed" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></span>
      </header>
      <div class="right-rail-scroll">
        <p class="row-label">Synced label</p>
        <div class="card">
          <button class="inner-btn" aria-label="Send"></button>
        </div>
        <div data-worker-id="7" data-worker-status-source="card"><svg class="work-status-icon" data-status="failed" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></div>
      </div>
    </aside>
  </body></html>`;

  await page.setContent(compliantHtml);
  const okSnap = await page.evaluate(inPage.collectHigGeometryInPage);
  assert.deepEqual(concentricRadiusHits(okSnap.radiiPairs), []);
  assert.deepEqual(headerKeylineSyncHits(okSnap.headerKeylines), []);
  assert.deepEqual(headerButtonUniformityHits(okSnap.headerGroups), []);
  assert.deepEqual(typeRoleComboHits(okSnap.typeSamples, okSnap.rootPx), []);
  assert.deepEqual(statusIconSyncHits(okSnap.statusSamples), []);
  assert.equal(okSnap.statusSamples.length, 2);

  const brokenHtml = `<!doctype html><html><head><style>
    html { font-size: 16px; font-family: system-ui, sans-serif; }
    body { margin: 0; background: #fff; color: #1c1917; }
    .work-panel { width: 400px; display: flex; flex-direction: column; }
    header { height: 44px; padding: 0 12px 0 26px; display: flex; align-items: center; justify-content: space-between; }
    h1 { margin: 0; font-size: 15px; font-weight: 500; line-height: 29px; }
    .actions { display: flex; gap: 4px; }
    .btn-a { width: 35px; height: 35px; padding: 0; border: 0; background: transparent; display: inline-flex; align-items: center; justify-content: center; }
    .btn-a svg { width: 16px; height: 16px; }
    .btn-b { width: 28px; height: 28px; padding: 0; border: 0; background: transparent; display: inline-flex; align-items: center; justify-content: center; }
    .btn-b svg { width: 24px; height: 24px; }
    .right-rail-scroll { padding: 0 20px 24px; }
    .card { border-radius: 12px; padding: 8px; background: #f8f6f2; }
    .inner-btn { border-radius: 8px; width: 32px; height: 32px; background: #fcd882; border: 0; }
  </style></head><body>
    <aside class="work-panel" aria-label="Work panel">
      <header>
        <h1>Broken</h1>
        <div class="actions">
          <button class="btn-a" aria-label="More"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg></button>
          <button class="btn-b" aria-label="Close"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg></button>
        </div>
        <span data-worker-id="7" data-worker-status-source="header"><svg class="work-status-icon" data-status="flagged" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></span>
      </header>
      <div class="right-rail-scroll">
        <div class="card">
          <button class="inner-btn" aria-label="Send"></button>
        </div>
        <div data-worker-id="7" data-worker-status-source="card"><svg class="work-status-icon" data-status="failed" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></div>
      </div>
    </aside>
  </body></html>`;

  await page.setContent(brokenHtml);
  const findings = await runMachineChecks(page, { touch: false });
  const rules = new Set(findings.map((f) => f.rule));
  assert.ok(rules.has("machine:concentric-radius"), "expected machine:concentric-radius");
  assert.ok(rules.has("machine:header-keyline-sync"), "expected machine:header-keyline-sync");
  assert.ok(rules.has("machine:header-button-uniformity"), "expected machine:header-button-uniformity");
  assert.ok(rules.has("machine:type-role-combo"), "expected machine:type-role-combo");
  assert.ok(rules.has("machine:status-icon-sync"), "expected machine:status-icon-sync");
});

void it("keeps the settings header and scroll body aligned at wide and narrow panel widths", async (t) => {
  const page = await browser.newPage({ viewport: { width: 960, height: 640 } });
  t.after(() => page.close());
  await page.setContent(`<!doctype html><style>
    ${STYLES_CSS}
    html { font-size: 16px; --font-ui: system-ui; }
    body { margin: 0; }
  </style>
  <section class="t-panel" data-place="settings" aria-label="General">
    <header class="t-panel-head"><span>General</span></header>
    <div class="t-panel-body" data-mode="scroll">
      <div class="t-set"><div class="t-set-row"><div class="t-set-main"><span>Theme</span></div></div></div>
    </div>
  </section>`);
  for (const width of [400, 300]) {
    await page.locator(".t-panel").evaluate((el, size) => { el.style.width = size + "px"; }, width);
    const padding = await page.locator(".t-panel-head, .t-panel-body, .t-set-main").evaluateAll(elements => elements.map(el => {
      const css = el.ownerDocument.defaultView.getComputedStyle(el);
      return [css.paddingLeft, css.paddingRight];
    }));
    assert.deepEqual(padding, [["28px", "20px"], ["16px", "16px"], ["12px", "12px"]]);
    const snapshot = await page.evaluate(inPage.collectHigGeometryInPage);
    assert.equal(snapshot.headerKeylines.length, 1);
    assert.deepEqual(headerKeylineSyncHits(snapshot.headerKeylines), []);
  }
});

void it("catches concentric-radius violations on resting ghost buttons and verifies PanelHeader buttons across md and xl", async (t) => {
  const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
  const page = await context.newPage();
  t.after(() => context.close());

  const ghostNegativeHtml = `<!doctype html><html><head><style>
    html { font-size: 16px; font-family: system-ui, sans-serif; }
    body { margin: 0; background: #fff; }
    .card { border-radius: 12px; padding: 8px; background: #f8f6f2; width: 200px; }
    .ghost-bad {
      width: 32px; height: 32px; padding: 0; border: 0;
      background: transparent; border-radius: 8px;
      display: inline-flex; align-items: center; justify-content: center;
    }
  </style></head><body>
    <div class="card">
      <button class="ghost-bad" aria-label="Close"></button>
    </div>
  </body></html>`;

  await page.setContent(ghostNegativeHtml);
  const negFindings = await runMachineChecks(page, { touch: false });
  assert.ok(
    negFindings.some((f) => f.rule === "machine:concentric-radius"),
    "expected machine:concentric-radius on resting transparent borderless ghost button with 8px radius inside 12px card (8px inset)",
  );

  for (const [scale, rootPx, radiusCss, shouldFail] of [
    ["md", 16, "12px", false],
    ["xl", 19, "9.75px", false],
    ["md", 16, "4px", true],
    ["xl", 19, "4px", true],
  ] as const) {
    const headerHtml = `<!doctype html><html data-ui-scale="${scale}"><head><style>
      ${STYLES_CSS}
      body { margin: 0; background: #fff; }
      .work-panel {
        width: 300px;
        border-radius: var(--t-radius-window);
        overflow: hidden;
        background: var(--t-base);
        display: flex;
        flex-direction: column;
      }
      header {
        height: var(--t-header-height);
        padding-left: var(--t-header-pad-end);
        padding-right: var(--t-header-pad-end);
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
      .hdr-btn {
        width: 2rem;
        height: 2rem;
        padding: 0;
        border: 0;
        border-radius: ${radiusCss};
        background: transparent;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .hdr-btn:hover { background: var(--t-hover); }
      .hdr-btn:focus-visible { outline: 2px solid var(--t-ink); outline-offset: 1px; }
    </style></head><body>
      <aside class="work-panel" aria-label="Work panel">
        <header data-panel-header="detail">
          <button class="hdr-btn" aria-label="Back"></button>
          <button class="hdr-btn" aria-label="Close"></button>
        </header>
      </aside>
    </body></html>`;

    await page.setContent(headerHtml);
    interface ScaleDom {
      document: {
        documentElement: object;
        querySelector(selector: string): object | null;
      };
      getComputedStyle(el: object): { fontSize: string; borderTopLeftRadius: string };
    }
    const actual = await page.evaluate(() => {
      const dom = globalThis as unknown as ScaleDom;
      return {
        rootPx: parseFloat(dom.getComputedStyle(dom.document.documentElement).fontSize),
        panelRadius: dom.getComputedStyle(dom.document.querySelector(".work-panel")!).borderTopLeftRadius,
      };
    });
    assert.ok(Math.abs(actual.rootPx - rootPx) < 0.05, `scale ${scale}: expected root ${rootPx}px, got ${actual.rootPx}px`);
    assert.equal(actual.panelRadius, "24px");

    const restingSnap = await page.evaluate(inPage.collectHigGeometryInPage);
    assert.ok(restingSnap.radiiPairs.length >= 2, `scale ${scale}: expected corner-coupled header button pairs`);
    const restingHits = concentricRadiusHits(restingSnap.radiiPairs);
    if (shouldFail) {
      assert.ok(restingHits.length > 0, `expected concentric-radius failure for ${scale} with ${radiusCss}`);
      continue;
    }
    assert.deepEqual(restingHits, [], `unexpected resting hit at ${scale}`);

    await page.locator('button[aria-label="Close"]').hover();
    const hoverSnap = await page.evaluate(inPage.collectHigGeometryInPage);
    assert.deepEqual(concentricRadiusHits(hoverSnap.radiiPairs), [], `unexpected hover hit at ${scale}`);

    await page.locator('button[aria-label="Close"]').focus();
    const focusSnap = await page.evaluate(inPage.collectHigGeometryInPage);
    assert.deepEqual(concentricRadiusHits(focusSnap.radiiPairs), [], `unexpected focus hit at ${scale}`);
  }
});

void it("measures header-keyline-sync inside data-panel-body=edge including icon+label buttons and skips pure empty states", async (t) => {
  const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
  const page = await context.newPage();
  t.after(() => context.close());

  const makeEdgeHtml = (bodyPadLeft: number, emptyOnly = false) => `<!doctype html><html><head><style>
    html { font-size: 16px; font-family: system-ui, sans-serif; }
    body { margin: 0; background: #fff; color: #1c1917; }
    .work-panel { width: 400px; display: flex; flex-direction: column; }
    header { height: 44px; padding: 0 12px; display: flex; align-items: center; gap: 8px; }
    .back-btn { width: 32px; height: 32px; padding: 0; border: 0; background: transparent; display: inline-flex; align-items: center; justify-content: center; }
    .back-btn svg { width: 16px; height: 16px; }
    [data-panel-body="edge"] { display: flex; flex-direction: column; }
    .subbar { padding: 8px 20px 8px ${bodyPadLeft}px; display: flex; align-items: center; }
    .copy-btn { height: 32px; padding: 0 12px; margin-left: -12px; border: 0; background: transparent; display: inline-flex; align-items: center; gap: 8px; font-size: 13.5px; }
    .copy-btn svg { width: 16px; height: 16px; }
  </style></head><body>
    <aside class="work-panel" aria-label="Preview">
      <header>
        <button class="back-btn" aria-label="Back to files"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg></button>
        <span>code.ts</span>
      </header>
      <div data-panel-body="edge">
        ${
          emptyOnly
            ? `<div data-panel-state="empty"><p>No preview</p></div>`
            : `<div class="subbar"><button class="copy-btn"><svg viewBox="0 0 16 16"><rect width="12" height="12"/></svg>Copy</button></div>`
        }
      </div>
    </aside>
  </body></html>`;

  await page.setContent(makeEdgeHtml(20));
  const alignedSnap = await page.evaluate(inPage.collectHigGeometryInPage);
  assert.equal(alignedSnap.headerKeylines.length, 1);
  assert.deepEqual(headerKeylineSyncHits(alignedSnap.headerKeylines), []);

  await page.setContent(makeEdgeHtml(32));
  const brokenSnap = await page.evaluate(inPage.collectHigGeometryInPage);
  assert.equal(brokenSnap.headerKeylines.length, 1);
  assert.equal(headerKeylineSyncHits(brokenSnap.headerKeylines).length, 1);

  await page.setContent(makeEdgeHtml(20, true));
  const emptySnap = await page.evaluate(inPage.collectHigGeometryInPage);
  assert.equal(emptySnap.headerKeylines.length, 0);
});

void it("keeps the file reader's header icon group clear of the title and Close in the work panel and the expanded dialog", async (t) => {
  const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
  const page = await context.newPage();
  t.after(() => context.close());

  const icon = (label: string) => `<button class="icon-btn" type="button" aria-label="${label}" title="${label}"><svg viewBox="0 0 16 16"><rect width="12" height="12"/></svg></button>`;
  const base = `
    html { font-size: 16px; font-family: system-ui, sans-serif; }
    body { margin: 0; background: #fff; color: #1c1917; }
    .icon-btn { width: 32px; height: 32px; padding: 0; border: 0; border-radius: 4px; background: transparent; display: inline-flex; align-items: center; justify-content: center; }
    .icon-btn svg { width: 16px; height: 16px; }
    .group { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
    .scroll { padding: 24px 20px; }
    .scroll p { margin: 0; font-size: 13.5px; line-height: 20px; }
  `;

  const panelHtml = `<!doctype html><html><head><style>${base}
    .work-panel { width: 400px; display: flex; flex-direction: column; }
    header { height: 44px; padding: 0 12px 0 20px; display: flex; align-items: center; gap: 8px; border-bottom: 1px solid #e7e2d8; }
    .title { min-width: 0; flex: 1; }
    h1 { margin: 0; font-size: 15px; font-weight: 600; line-height: 20px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  </style></head><body>
    <aside class="work-panel" aria-label="README.md">
      <header>
        <div class="title"><h1 title="a-very-long-file-name-that-needs-to-truncate.md">a-very-long-file-name-that-needs-to-truncate.md</h1></div>
        <div class="group">${icon("Show source")}${icon("Copy")}${icon("File actions")}${icon("Expand")}</div>
        ${icon("Close work panel")}
      </header>
      <div class="scroll"><p>Body</p></div>
    </aside>
  </body></html>`;

  await page.setContent(panelHtml);
  const panelFindings = await runMachineChecks(page, { touch: false });
  assert.deepEqual(panelFindings.filter((f) => ["machine:overlap", "machine:clipped", "machine:header-keyline-sync", "machine:header-button-uniformity"].includes(f.rule)), []);

  const longName = "a-very-long-markdown-file-name-that-keeps-going-well-past-the-dialog-width-on-every-window.md";
  const dialogShell = `${base}
    [role="dialog"] { position: fixed; top: 40px; left: 50%; width: 720px; transform: translateX(-50%); display: flex; flex-direction: column; border: 1px solid #e7e2d8; border-radius: 12px; overflow: hidden; }
    h2 { margin: 0; font-size: 15px; font-weight: 600; line-height: 20px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }`;
  const icons = `${icon("Show source")}${icon("Copy")}${icon("File actions")}`;
  const flexDialogHtml = (titleAttr: string) => `<!doctype html><html><head><style>${dialogShell}
    header { height: 44px; padding: 0 12px 0 20px; display: flex; align-items: center; gap: 8px; border-bottom: 1px solid #e7e2d8; }
    h2 { min-width: 0; flex: 1; }
  </style></head><body>
    <div role="dialog" aria-label="${longName}">
      <header><h2 ${titleAttr}>${longName}</h2><div class="group">${icons}${icon("Close")}</div></header>
      <div class="scroll"><p>Body</p></div>
    </div>
  </body></html>`;
  // The superseded layout: a padded title with the icon group pinned absolutely beside Close.
  const absoluteDialogHtml = `<!doctype html><html><head><style>${dialogShell}
    h2 { padding: 20px 144px 20px 20px; border-bottom: 1px solid #e7e2d8; }
    .toolbar { position: absolute; top: 16px; right: 48px; }
    .close { position: absolute; top: 16px; right: 12px; }
  </style></head><body>
    <div role="dialog" aria-label="${longName}">
      <h2 title="${longName}">${longName}</h2>
      <div class="group toolbar">${icons}</div>
      <span class="close">${icon("Close")}</span>
      <div class="scroll"><p>Body</p></div>
    </div>
  </body></html>`;

  // Title text is not clickable, so machine:overlap cannot see it: measure the title's text box against the icon group.
  const titleIntrusion = () => page.evaluate<number>(`(() => {
    const title = document.querySelector("h2");
    const textRight = title.getBoundingClientRect().right - parseFloat(getComputedStyle(title).paddingRight);
    return textRight - document.querySelector(".group").getBoundingClientRect().left;
  })()`);

  await page.setContent(absoluteDialogHtml);
  assert.ok(await titleIntrusion() > 0, "expected a long title to run under the pinned icon group");

  await page.setContent(flexDialogHtml(""));
  const untitled = await runMachineChecks(page, { touch: false });
  assert.ok(untitled.some((f) => f.rule === "machine:truncated-no-title"), "expected machine:truncated-no-title for a truncated title without a tooltip");

  await page.setContent(flexDialogHtml(`title="${longName}"`));
  assert.ok(await titleIntrusion() <= -8, "expected the truncated title to stop a gap short of the icon group");
  const dialogFindings = await runMachineChecks(page, { touch: false });
  assert.deepEqual(dialogFindings.filter((f) => ["machine:overlap", "machine:clipped", "machine:truncated-no-title", "machine:header-button-uniformity"].includes(f.rule)), []);
});

void it("checks desktop roles in the workbench and locates regressions despite legal individual tokens", async () => {
  const { runDesktopScan } = await import("../ui-polish/scan.ts");
  const { scanPlan } = await import("../ui-polish/scan-spec.ts");
  const jobs = scanPlan(["worker", "new-pm", "settings", "pm", "memory"], false)
    .filter(job => !job.touch || job.id === "pm").map(job => ({ ...job, scale: "md" as const }));
  const results = await runDesktopScan(browser, jobs, async (page, { id, theme }) => {
    if (theme === "light") return;
    await page.addStyleTag({ content: `
      section[data-place="side"] .t-box { border-radius: 12px !important }
      section[data-place="side"] button[aria-label="Send"] { border-radius: 4px !important }
      [role=dialog] .t-form-row > textarea { border-radius: 9999px !important }
      .t-form-row > .t-input:focus-visible, button[aria-label="Main folder"]:focus-visible,
      :root:not([data-input="pointer"]) .t-field:has([aria-label="Model name"]:focus) { outline: none !important }
      [role=switch][aria-checked=true] { background: black !important }
      main .t-prose p { font: 400 13.5px/20px system-ui !important }
    ` });
    if (id === "pm") await page.getByRole("button", { name: /^(Show|Hide) side panel$/ }).evaluate(el => el.remove());
    if (id === "memory") await page.addStyleTag({ content: "textarea { clip-path: inset(0 0 0 50%) !important }" });
  });
  const clean = results.filter(r => r.theme === "light");
  const broken = results.filter(r => r.theme === "dark");
  assert.ok(broken.every(r => r.issues.length && r.issues.every(issue => issue.screenshot)));
  const memory = broken.find(r => r.id === "memory")!;
  for (const property of ["first line", "last line"]) assert.ok(memory.issues.some(i => i.property === property && i.actual.startsWith("clipped")), property);
  const hits = broken.flatMap(result => result.issues.map(issue => [result.id, issue.control, issue.property, issue.actual, issue.expected]));
  for (const expected of [
    ["worker", "Worker frame", "radius", "12px", "26px"],
    ["worker", "Worker Send", "radius", "4px", "9999px"],
    ["new-pm", "Memory", "radius", "9999px", "0px"],
    ["new-pm", "Name", "outline", "none", "2px solid rgb(239, 239, 239)"],
    ["new-pm", "Memory", "outline", "none", "2px solid rgb(239, 239, 239)"],
    ["new-pm", "Main folder", "outline", "none", "2px solid rgb(239, 239, 239)"],
    ["new-pm", "Model field", "outline", "none", "2px solid rgb(239, 239, 239)"],
    ["settings", "Notifications", "fill", "rgb(0, 0, 0)", "rgb(36, 104, 212)"],
    ["settings", "Also delete branch", "fill", "rgb(0, 0, 0)", "rgb(36, 104, 212)"],
    ["pm", "Markdown paragraph", "fontSize", "13.5px", "14px"],
    ["pm", "Side panel", "coverage", "missing", "visible"],
  ]) assert.ok(hits.some(hit => JSON.stringify(hit) === JSON.stringify(expected)), JSON.stringify({ expected, hits }));
  assert.deepEqual(clean.flatMap(result => result.issues), []);
});

void it("distinguishes a resource dialog entrance from a transparent branch switch", async () => {
  const { runDesktopScan } = await import("../ui-polish/scan.ts");
  const { scanPlan } = await import("../ui-polish/scan-spec.ts");
  const results = await runDesktopScan(browser, scanPlan(["settings"], false), async (page, { theme }) => {
    await page.addStyleTag({ content: `
      @keyframes enter-confirmation { from { opacity: 0 } to { opacity: 1 } }
      [role=alertdialog]:has([aria-label^="Also delete branch"]) { animation: enter-confirmation 600ms step-end !important }
      ${theme === "dark" ? '[aria-label^="Also delete branch"][aria-checked=false] { opacity: 0 }' : ""}
    ` });
  });
  assert.deepEqual(results.flatMap(r => r.issues.map(i => [r.theme, i.state, i.control, i.property, i.actual, i.expected])), [
    ["dark", "Resources confirmation off", "Also delete branch", "coverage", "transparent", "visible"],
  ]);
});

for (const change of outlineChanges) {
  void it("checks the same keyboard field through outline capture: " + change, async t => {
    await checkOutline(browser, t, change);
  });
}

void it("requires painted pending indicators and keyboard outlines even when control styles and semantics pass", async () => {
  const { runDesktopScan } = await import("../ui-polish/scan.ts");
  const { scanPlan } = await import("../ui-polish/scan-spec.ts");
  const jobs = scanPlan(["new-pm", "pm"], false).filter(job => !job.touch);
  jobs.push({ ...jobs.find(job => job.id === "pm" && job.theme === "dark")!, scale: "md" });
  const results = await runDesktopScan(browser, jobs, async (page, { id, scale, theme }) => {
    const clip = theme === "light" ? "-4px" : "0";
    const spinner = theme === "light" ? "clip-path: inset(0)" : scale === "md" ? "width: 0; height: 0" : "clip-path: inset(50%)";
    if (id === "new-pm") await page.addStyleTag({ content: `.t-field:has([aria-label="Model name"]:focus) { clip-path: inset(${theme === "light" ? "-4px" : "3px"}) }` });
    if (id === "pm") await page.addStyleTag({ content: `
      .t-box .t-loader { ${spinner} }
      .t-box [aria-label="Add files"] { clip-path: inset(${clip} -4px -4px) }
    ` });
  });
  const hits = results.flatMap(r => r.issues.map(i => [r.id, r.theme, r.scale, i.state, i.control, i.property, i.actual]));
  assert.deepEqual(hits, [
    ["new-pm", "dark", "xl", "Keyboard to Model, Enter, End, Enter", "Model field", "outline paint", "missing top, right, bottom, left"],
    ["pm", "dark", "xl", "PM keyboard", "PM Add files", "outline paint", "missing top"],
    ["pm", "dark", "xl", "attach file and send", "Upload status", "spinner", "no visible stroke"],
    ["pm", "dark", "md", "PM keyboard", "PM Add files", "outline paint", "missing top"],
    ["pm", "dark", "md", "attach file and send", "Upload status", "coverage", "hidden"],
  ]);
});
