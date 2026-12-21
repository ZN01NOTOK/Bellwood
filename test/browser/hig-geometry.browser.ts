import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, it } from "node:test";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { API_PATHS } from "../../src/shared/api.ts";
import { SPACE_REM, UI_SCALE_ROOT_PX } from "../../src/shared/ui-tokens.ts";
import { authCookieForContext, startWorkbench } from "../e2e/workbench-browser.ts";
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
);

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
  const list = page.locator("nav[aria-label=Workspace]");
  const label = list.locator('[aria-label="Pinned"] .project-identity > span');
  const box = await label.boundingBox();
  assert.ok(box);
  const landmarks = list.locator('[aria-label="Project managers"] header svg, .project-identity > span');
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
    assert.ok(await list.locator('[aria-label="Pinned"] .project-identity > span:hover').isVisible());
    assert.ok(await list.getByRole("button", { name: "Unpin Pinned example" }).isVisible());
    assert.deepEqual(await sample(), before);
  }
});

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
      for (const title of ["Summary", "First check", "Second check"]) {
        const { worker } = s.ledger.hubCall(pm.sessionId, "worker.start", {
          title, task: "Inspect", noWorktree: true, ...(title === "Summary" ? {} : { group: "Checks" }),
        }).data;
        s.ledger.hubCall(pm.sessionId, "worker.end", { workerId: worker.id });
      }
      s.ledger.hubCall(pm.sessionId, "ask", { text: "Proceed?", options: ["Yes", "No"] });
    } });
  } });
  t.after(() => workbench.close());
  const page = await workbench.openPage({ hash });
  await page.getByRole("button", { name: "Show work panel" }).click();
  await checkRowHover(page, page.locator(".project-row:not(.row-selected)"));
  await checkRowHover(page, page.locator(".work-item-row"));
  for (const view of ["Recent", "History"]) {
    if (view === "History") {
      await page.getByRole("button", { name: "View all history" }).click();
      await page.getByRole("heading", { name: "History" }).waitFor();
    }
    await t.test(view, async () => {
      const rows = page.locator(".work-completed-row, [data-panel-row]").filter({ visible: true });
      await checkRowHover(page, rows.filter({ hasText: "Summary" }));
      const group = rows.filter({ hasText: "Checks" });
      const fill = await checkRowHover(page, group);
      const toggle = group.getByRole("button");
      await toggle.click();
      await checkRowHover(page, rows.filter({ hasText: "First check" }));
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      assert.equal(await group.evaluate(el => el.ownerDocument.defaultView.getComputedStyle(el).backgroundColor), fill);
      await toggle.click();
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    });
  }
});

void it("insets the desktop report title and chevron equally and keeps the phone dot flush", async (t) => {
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
    const row = page.locator("article[data-worker-report] > button[data-bubble]");
    const inset = SPACE_REM.px14 * UI_SCALE_ROOT_PX.md;
    const measure = () => row.evaluate((button, phone) => {
      const bounds = button.getBoundingClientRect();
      const leading = button.querySelector(phone ? "[data-dot]" : '[title="Check layout"]')!.getBoundingClientRect();
      const arrow = button.querySelector(":scope > svg:last-child")!.getBoundingClientRect();
      return [leading.left - bounds.left, bounds.right - arrow.right];
    }, mobile);
    assert.deepEqual(await measure(), [mobile ? 0 : inset, inset]);
    if (mobile) continue;
    assert.equal(await row.locator("[data-dot]").count(), 0);
    await row.hover();
    assert.deepEqual(await measure(), [inset, inset]);
    await row.click();
    await page.locator(".work-panel [data-worker-report]").filter({ hasText: "Blocked" }).waitFor();
    await page.mouse.move(0, 0);
    assert.deepEqual(await measure(), [inset, inset]);
  }
});

function dividerLine(divider: Locator) {
  return divider.evaluate(el => {
    const { getComputedStyle } = globalThis as unknown as {
      getComputedStyle(element: unknown, pseudo: string): { width: string; backgroundColor: string };
    };
    const style = getComputedStyle(el, "::after");
    return { width: style.width, color: style.backgroundColor };
  });
}

void it("tracks divider hover, retained focus and dragging across the full resize targets", async (t) => {
  const workbench = await startWorkbench();
  t.after(() => workbench.close());
  const { conversationId } = await workbench.client.createPm({ name: "Dividers", persona: "" });
  const page = await workbench.openPage({ hash: "#/c/" + conversationId, viewport: { width: 1440, height: 900 } });
  await page.getByRole("button", { name: "Show work panel" }).click();
  const joint = page.locator('[data-seam="joint"]');
  const gap = page.locator('[data-seam="gap"]');
  await gap.waitFor();
  const away = () => page.mouse.move(720, 450);
  await away();
  const rest = await dividerLine(joint);
  assert.equal(rest.color, "rgba(0, 0, 0, 0)");
  for (const [divider, other] of [[joint, gap], [gap, joint]] as const) {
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
    assert.deepEqual(await dividerLine(other), rest);
    assert.deepEqual(await line(), hover, "pointer focus persists off the divider");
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
      assert.deepEqual(await line(), hover, label + " with focus");
      await page.mouse.down();
      await page.mouse.move(x + offset + delta, y, { steps: 3 });
      const moved = await divider.boundingBox();
      assert.ok(moved);
      assert.ok(Math.abs(moved.x - before.x - (inside ? delta : 0)) < 0.1, label + " displacement");
      if (inside) {
        const drag = await line();
        assert.equal(drag.width, "1px");
        assert.notEqual(drag.color, rest.color);
        assert.notEqual(drag.color, hover.color);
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
    assert.equal(keyboard.width, "2px");
    assert.notEqual(keyboard.color, hover.color);
    await page.keyboard.press("Tab");
  }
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

function focusColors(page: Page) {
  return page.evaluate<{ resting: string; focused: string; highlight: string }>(`(() => {
    const probe = document.querySelector(".composer-frame").appendChild(document.createElement("span"));
    probe.style.cssText = "position: absolute; background: var(--composer-surface); outline-color: Highlight";
    const css = getComputedStyle(probe);
    const resting = css.backgroundColor;
    const highlight = css.outlineColor;
    probe.style.backgroundColor = "var(--hover-strong)";
    const focused = css.backgroundColor;
    probe.remove();
    return { resting, focused, highlight };
  })()`);
}

async function checkDesktopFocus(page: Page) {
  const frame = page.locator('[data-shell="desktop"] .composer-frame');
  const input = frame.locator("textarea");
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.locator(`html[data-ui-theme="${colorScheme}"]`).waitFor();
    await checkFrameRing(page.locator(".card-reply-row"));
    const colors = await focusColors(page);
    await input.focus();
    const scripted = await focusStyle(frame);
    const plain = { outline: "none", border: "0px", shadow: "none" };
    assert.deepEqual(scripted.edges, plain);
    assert.equal(scripted.fill, colors.focused);
    await page.keyboard.press("Shift+Tab");
    assert.equal(await frame.locator("textarea:focus").count(), 0);
    const resting = await focusStyle(frame);
    assert.equal(resting.fill, colors.resting);
    assert.deepEqual(resting.edges, plain);
    const bounds = await frame.boundingBox();
    await page.keyboard.press("Tab");
    assert.ok(await frame.locator("textarea:focus-visible").isVisible());
    const focused = await focusStyle(frame);
    assert.notEqual(focused.fill, resting.fill, colorScheme + " composer focus must change the fill");
    assert.equal(focused.fill, colors.focused);
    assert.equal(focused.outline, "2px solid");
    assert.equal(focused.offset, "2px");
    assert.equal(focused.color, colorScheme === "dark" ? "rgb(146, 146, 146)" : "rgb(120, 120, 120)");
    assert.deepEqual(await frame.boundingBox(), bounds);
    assert.deepEqual((await focusStyle(input)).edges, plain);
    await page.keyboard.type("draft");
    assert.deepEqual(await focusStyle(frame), focused);
    await page.keyboard.press("Tab");
    assert.equal(await frame.locator("textarea:focus").count(), 0);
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

  await page.emulateMedia({ forcedColors: "active" });
  await input.focus();
  await page.keyboard.press("Shift+Tab");
  assert.equal((await focusStyle(input)).edges.outline, "none");
  await page.keyboard.press("Tab");
  assert.ok(await frame.locator("textarea:focus-visible").isVisible());
  const forced = await focusStyle(input);
  assert.equal((await focusStyle(frame)).edges.outline, "none");
  assert.equal(forced.outline, "2px solid");
  assert.equal(forced.offset, "-2px");
  assert.equal(forced.color, (await focusColors(page)).highlight);
}

void it("keeps Send reachable with ten attachments and a long draft at XL", async (t) => {
  const workbench = await startWorkbench();
  t.after(() => workbench.close());
  const { conversationId } = await workbench.client.createPm({ name: "Attachments", persona: "" });
  const page = await workbench.openPage({ hash: "#/c/" + conversationId, uiScale: "xl", viewport: { width: 960, height: 560 } });
  const frame = page.locator(".composer-frame");
  await frame.locator("textarea").fill("line\n".repeat(18) + "end");
  const files = Array.from({ length: 10 }, (_, i) => ({ name: `sprint-report-revision-${i}.txt`, mimeType: "text/plain", buffer: Buffer.from("example") }));
  await page.locator('input[type="file"]').first().setInputFiles(files);
  const remove = frame.getByRole("button", { name: /^Remove sprint/ });
  await remove.nth(9).waitFor();
  const send = frame.getByRole("button", { name: "Send", exact: true });
  for (const width of [960, 1120]) {
    await page.setViewportSize({ width, height: 560 });
    const box = await send.boundingBox();
    assert.ok(box && box.y >= 0 && box.y + box.height <= 560);
    await send.click({ trial: true });
  }
  await remove.last().click();
  assert.equal(await remove.count(), 9);
});

void it("keeps wrapping decision options aligned and shows focus on the reply and composer", async (t) => {
  const workbench = await startWorkbench();
  t.after(() => workbench.close());
  const { conversationId } = await workbench.client.createPm({ name: "Wrapping options", persona: "" });
  const page = await workbench.openPage({ hash: "#/c/" + conversationId, viewport: { width: 960, height: 560 } });
  const withOptions = (target: Page) => target.route("**/api/state*", async route => {
    const response = await route.fetch();
    const state = await response.json();
    const view = state.conversations.find((c: { conversation: { id: number } }) => c.conversation.id === conversationId);
    view.messages.push({
      id: 950001, conversationId, sessionId: null, workerId: null, sender: "agent", kind: "text",
      text: "Select a retry policy", meta: { needsUser: true, options: ["Keep retrying until the connection recovers. ".repeat(5), "Stop"] },
      collapsed: false, dedupeKey: "ask:" + conversationId + ":950001", status: null, failureReason: null,
      createdAt: Date.now(), updatedAt: Date.now(),
    });
    await route.fulfill({ response, json: state });
  });
  await withOptions(page);
  await page.reload();
  const option = page.locator("[data-ask-option]").first();
  await option.waitFor({ timeout: 5000 });
  const geometry = await option.evaluate(el => {
    type Box = { getBoundingClientRect(): { left: number; right: number; height: number } };
    const { document, getComputedStyle } = globalThis as unknown as {
      document: { querySelector(selector: string): Box | null };
      getComputedStyle(element: unknown): { borderRadius: string; paddingLeft: string };
    };
    const css = getComputedStyle(el);
    const button = el as unknown as Box & { firstElementChild: Box };
    const marker = button.firstElementChild.getBoundingClientRect();
    const reply = document.querySelector("[data-card-reply] textarea")!.getBoundingClientRect();
    const input = document.querySelector(".composer-frame textarea")!;
    const start = input.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(input).paddingLeft);
    const send = document.querySelector('[data-card-reply] [aria-label="Send"]')!.getBoundingClientRect();
    const composer = document.querySelector('.composer-frame [aria-label="Send"]')!.getBoundingClientRect();
    return { height: button.getBoundingClientRect().height, radius: css.borderRadius, padding: css.paddingLeft,
      text: start - reply.left, left: marker.left - reply.left, right: send.right - composer.right };
  });
  assert.ok(geometry.height > 44);
  assert.equal(geometry.radius, "16px");
  assert.equal(geometry.padding, "16px");
  assert.ok(Math.abs(geometry.text) <= 1 && Math.abs(geometry.left) <= 1 && Math.abs(geometry.right) <= 1, JSON.stringify(geometry));

  await checkDesktopFocus(page);
  await page.emulateMedia({ forcedColors: "none" });
  await page.locator('nav[aria-label="Workspace"]').getByRole("button", { name: /Router/ }).click();
  await page.getByRole("log", { name: "Router timeline" }).waitFor();
  const router = page.locator(".composer-frame");
  await router.locator("textarea:focus").waitFor();
  await page.keyboard.type("draft");
  assert.equal(await router.locator("textarea").inputValue(), "draft");
  assert.equal((await focusStyle(router)).edges.outline, "none");

  for (const scale of ["md", "sm"]) {
    const phone = await workbench.browser.newPage({ hasTouch: true, viewport: { width: 390, height: 844 } });
    await phone.context().addCookies([authCookieForContext(workbench.origin, workbench.client.cookie)]);
    await phone.addInitScript(value => {
      const { localStorage } = globalThis as unknown as { localStorage: { setItem(key: string, value: string): void } };
      localStorage.setItem("agent-hub.uiScale", value);
    }, scale);
    await withOptions(phone);
    await phone.goto(workbench.origin + "/#/c/" + conversationId);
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

void it("steps down panel header and scroll body padding from 1.25rem to 1rem inside narrow <= 22rem .work-panel containers", async (t) => {
  const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
  const page = await context.newPage();
  t.after(() => context.close());

  const html = `<!doctype html><html><head><style>
    ${STYLES_CSS}
    html { font-size: 16px; }
    body { margin: 0; }
    .work-panel { display: flex; flex-direction: column; }
    [data-panel-header="tabs"] {
      height: var(--header-height);
      padding-left: var(--header-pad-start);
      padding-right: var(--header-pad-icon-edge);
      display: flex;
      align-items: center;
    }
  </style></head><body>
    <aside id="panel" class="work-panel" aria-label="Work panel" style="width: 400px;">
      <header data-panel-header="tabs" class="work-panel-header"><span>Active</span></header>
      <div data-panel-body="scroll" class="right-rail-scroll"><p>Task Graph</p></div>
    </aside>
  </body></html>`;

  await page.setContent(html);

  interface MinimalStyle {
    paddingLeft: string;
    paddingRight: string;
    width: string;
  }
  interface MinimalElement {
    style: MinimalStyle;
  }
  interface MinimalDom {
    document: {
      querySelector(selector: string): MinimalElement | null;
      getElementById(id: string): MinimalElement | null;
    };
    getComputedStyle(el: MinimalElement): MinimalStyle;
  }

  const measure = () =>
    page.evaluate(() => {
      const dom = globalThis as unknown as MinimalDom;
      const header = dom.document.querySelector("[data-panel-header]")!;
      const body = dom.document.querySelector('[data-panel-body="scroll"]')!;
      const hs = dom.getComputedStyle(header);
      const bs = dom.getComputedStyle(body);
      return {
        headerPaddingLeft: hs.paddingLeft,
        headerPaddingRight: hs.paddingRight,
        bodyPaddingLeft: bs.paddingLeft,
        bodyPaddingRight: bs.paddingRight,
      };
    });

  assert.deepEqual(await measure(), {
    headerPaddingLeft: "20px",
    headerPaddingRight: "12px",
    bodyPaddingLeft: "20px",
    bodyPaddingRight: "20px",
  });
  const wideSnap = await page.evaluate(inPage.collectHigGeometryInPage);
  assert.deepEqual(headerKeylineSyncHits(wideSnap.headerKeylines), []);

  await page.evaluate(() => {
    const dom = globalThis as unknown as MinimalDom;
    dom.document.getElementById("panel")!.style.width = "300px";
  });

  assert.deepEqual(await measure(), {
    headerPaddingLeft: "16px",
    headerPaddingRight: "8px",
    bodyPaddingLeft: "16px",
    bodyPaddingRight: "16px",
  });
  const narrowSnap = await page.evaluate(inPage.collectHigGeometryInPage);
  assert.deepEqual(headerKeylineSyncHits(narrowSnap.headerKeylines), []);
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
    ["md", 16, "var(--radius-xs)", false],
    ["xl", 19, "var(--radius-xs)", false],
    ["md", 16, "var(--radius-panel)", true],
    ["xl", 19, "var(--radius-panel)", true],
  ] as const) {
    const headerHtml = `<!doctype html><html data-ui-scale="${scale}"><head><style>
      ${STYLES_CSS}
      :root { --radius-xs: 4px; --radius-sm: 8px; --radius-panel: 12px; }
      body { margin: 0; background: #fff; }
      .work-panel {
        width: 300px;
        border-radius: ${shouldFail ? "var(--radius-panel)" : "0"};
        overflow: hidden;
        background: var(--background);
        display: flex;
        flex-direction: column;
      }
      header {
        height: var(--header-height);
        padding-left: var(--header-pad-icon-edge);
        padding-right: var(--header-pad-icon-edge);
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
      .hdr-btn:hover { background: var(--hover); }
      .hdr-btn:focus-visible { outline: 2px solid var(--border-focus); outline-offset: 1px; }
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
    assert.equal(actual.panelRadius, shouldFail ? "12px" : "0px");

    const restingSnap = await page.evaluate(inPage.collectHigGeometryInPage);
    if (shouldFail) assert.ok(restingSnap.radiiPairs.length >= 2, `scale ${scale}: expected corner-coupled header button pairs`);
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
      aside [data-multiline] { border-radius: 12px !important }
      aside button[aria-label="Send"] { border-radius: 4px !important }
      [role=dialog] textarea[aria-label="Memory"] { border-radius: 9999px !important }
      input[aria-label="Name"]:focus { outline: 4px solid black !important }
      input[placeholder="Optional"]:focus { outline: none !important }
      [role=dialog] input[aria-invalid]:not([aria-label]):focus { outline: none !important }
      [role=switch][aria-checked=true] { background: black !important }
      main .markdown p { font: 400 13.5px/20px system-ui !important }
    ` });
    if (id === "pm") await page.getByRole("searchbox").evaluate(el => el.remove());
    if (id === "memory") await page.addStyleTag({ content: "textarea { padding-left: 0 !important; padding-block: 0 !important }" });
  });
  const clean = results.filter(r => r.theme === "light");
  const broken = results.filter(r => r.theme === "dark");
  assert.ok(broken.every(r => r.issues.length && r.issues.every(issue => issue.screenshot)));
  const memory = broken.find(r => r.id === "memory")!;
  for (const property of ["first line", "last line"]) assert.ok(memory.issues.some(i => i.property === property && i.actual.startsWith("clipped")), property);
  const hits = broken.flatMap(result => result.issues.map(issue => [result.id, issue.control, issue.property, issue.actual, issue.expected]));
  for (const expected of [
    ["worker", "Worker frame", "radius", "12px", "28px"],
    ["worker", "Worker Send", "radius", "4px", "9999px"],
    ["new-pm", "Memory", "radius", "9999px", "12px"],
    ["new-pm", "Name", "outline", "4px solid rgb(0, 0, 0)", "none"],
    ["new-pm", "Main folder", "outline", "none", "2px solid rgb(146, 146, 146)"],
    ["new-pm", "Model name", "outline", "none", "2px solid rgb(146, 146, 146)"],
    ["settings", "Notifications", "fill", "rgb(0, 0, 0)", "rgb(56, 131, 250)"],
    ["settings", "Also delete branch", "fill", "rgb(0, 0, 0)", "rgb(56, 131, 250)"],
    ["pm", "Markdown paragraph", "fontSize", "13.5px", "15px"],
    ["pm", "Search conversations", "coverage", "missing", "visible"],
  ]) assert.ok(hits.some(hit => JSON.stringify(hit) === JSON.stringify(expected)), JSON.stringify({ expected, hits }));
  assert.deepEqual(clean.flatMap(result => result.issues), []);
});

void it("distinguishes a resource dialog entrance from a transparent branch switch", async () => {
  const { runDesktopScan } = await import("../ui-polish/scan.ts");
  const { scanPlan } = await import("../ui-polish/scan-spec.ts");
  const results = await runDesktopScan(browser, scanPlan(["settings"], false), async (page, { theme }) => {
    await page.addStyleTag({ content: `
      @keyframes enter-confirmation { from { opacity: 0 } to { opacity: 1 } }
      [role=dialog]:has([aria-label^="Also delete branch"]) { animation: enter-confirmation 600ms step-end !important }
      ${theme === "dark" ? '[aria-label^="Also delete branch"][aria-checked=false] { opacity: 0 }' : ""}
    ` });
  });
  assert.deepEqual(results.flatMap(r => r.issues.map(i => [r.theme, i.state, i.control, i.property, i.actual, i.expected])), [
    ["dark", "Resources confirmation off", "Also delete branch", "coverage", "transparent", "visible"],
  ]);
});

void it("requires painted pending indicators and keyboard outlines even when control styles and semantics pass", async () => {
  const { runDesktopScan } = await import("../ui-polish/scan.ts");
  const { scanPlan } = await import("../ui-polish/scan-spec.ts");
  const jobs = scanPlan(["profile", "new-pm", "pm"], false).filter(job => !job.touch);
  jobs.push({ ...jobs.find(job => job.id === "profile" && job.theme === "dark")!, scale: "md" });
  const results = await runDesktopScan(browser, jobs, async (page, { id, scale, theme }) => {
    const clip = theme === "light" ? "-4px" : "0";
    const spinner = theme === "light" ? "clip-path: inset(0)" : scale === "md" ? "width: 0; height: 0" : "clip-path: inset(50%)";
    if (id === "profile") await page.addStyleTag({ content: `[role=switch][aria-busy=true] .loading-ring { ${spinner} }` });
    if (id === "new-pm") await page.addStyleTag({ content: `[role=dialog] input[aria-invalid]:not([aria-label]):focus { clip-path: inset(${clip}) }` });
    if (id === "pm") await page.addStyleTag({ content: `main [data-multiline] { clip-path: inset(${clip} -4px -4px) }` });
  });
  const hits = results.flatMap(r => r.issues.map(i => [r.id, r.theme, r.scale, i.state, i.control, i.property, i.actual]));
  assert.deepEqual(hits, [
    ["profile", "dark", "xl", "pending request", "每日抓取报告 enabled", "spinner", "no visible stroke"],
    ["new-pm", "dark", "xl", "Tab to Model, Enter, End, Enter", "Model name", "outline paint", "missing top, right, bottom, left"],
    ["pm", "dark", "xl", "PM keyboard", "PM frame", "outline paint", "missing top"],
    ["profile", "dark", "md", "pending request", "每日抓取报告 enabled", "spinner", "empty"],
  ]);
});
