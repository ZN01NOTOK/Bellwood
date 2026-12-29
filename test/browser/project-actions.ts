import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { Locator } from "playwright";
import { API_PATHS, devicePath, WS_UPSTREAM_OPEN_TEXT } from "../../src/shared/api.ts";
import { SHELL_LIST_REM } from "../../src/web/limits.ts";
import { authCookieForContext, startWorkbench } from "../e2e/workbench-browser.ts";

export async function checkProjectActions(list: Locator) {
  const page = list.page();
  const pin = list.getByRole("button", { name: "Unpin Pinned example" });
  const more = list.locator('[aria-label="More for Pinned example"]');
  const color = async (button: Locator) => {
    const [ink, fill, shadow] = await button.evaluate(el => {
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      return [style.color, style.backgroundColor, style.boxShadow];
    });
    assert.equal(fill, "rgba(0, 0, 0, 0)", button.toString());
    assert.equal(shadow, "none", button.toString());
    return ink;
  };
  const idlePin = await color(pin);
  const idleMore = await color(more);
  await pin.hover();
  const hover = await color(pin);
  assert.notEqual(hover, idlePin);
  assert.equal(await color(more), idleMore);
  await page.mouse.down();
  assert.notEqual(await color(pin), hover);
  await page.mouse.move(0, 0);
  await page.mouse.up();
  await list.locator('[aria-label="Pinned"] .t-row-name').hover();
  await more.hover();
  const moreHover = await color(more);
  assert.notEqual(moreHover, idleMore);
  assert.equal(await color(pin), idlePin);
  await page.mouse.down();
  assert.notEqual(await color(more), moreHover);
  await page.mouse.up();
  await page.getByRole("menu").hover();
  assert.equal(await more.getAttribute("aria-expanded"), "true");
  assert.notEqual(await color(more), idleMore);
}

export async function checkDuplicateProjectTouch(t: TestContext) {
  const bench = await startWorkbench();
  t.after(() => bench.close());
  const name = "项目 Bellwood";
  const { pmId } = await bench.client.createPm({ name, persona: "" });
  assert.ok((await bench.client.putJson(API_PATHS.pmPin(pmId), { pinned: true })).ok);
  const page = await bench.browser.newPage({ hasTouch: true });
  await page.context().addCookies([authCookieForContext(bench.origin, bench.client.cookie)]);
  await page.addInitScript(`localStorage.setItem("agent-hub.uiScale", "sm");
    localStorage.setItem("agent-hub.paneWidths", '${JSON.stringify({ list: SHELL_LIST_REM.min })}')`);

  // Mirror the snapshot on a second computer so both pinned rows show their device names.
  const id = crypto.randomUUID();
  const device = "工作室 MacBook Pro";
  await page.route("**/api/devices", route => route.fulfill({ json: { devices: [
    { id, name: device, self: false, platform: "linux", online: true, link: "relay", fingerprint: null },
  ] } }));
  await page.route("**" + devicePath(id, API_PATHS.state), async route => route.fulfill({ json: await bench.client.snapshot() }));
  await page.routeWebSocket("**" + devicePath(id, API_PATHS.ws) + "*", socket => socket.send(WS_UPSTREAM_OPEN_TEXT));
  await page.goto(bench.origin);
  const rows = page.getByRole("region", { name: "Pinned" }).getByRole("listitem");
  const peer = rows.filter({ hasText: device });
  await peer.getByRole("button", { name: "Unpin " + name }).waitFor();
  assert.equal(await rows.count(), 2);
  for (const row of await rows.all()) {
    const labels = row.locator(".t-cut");
    assert.equal(await labels.count(), 2);
    for (const label of await labels.all()) {
      const em = await label.evaluate(el => parseFloat(el.ownerDocument.defaultView.getComputedStyle(el).fontSize));
      const box = await label.boundingBox();
      assert.ok(box && box.width >= em && await label.isVisible(), await label.textContent() ?? "");
    }
    for (const action of ["Unpin ", "More for "]) {
      const button = row.getByRole("button", { name: action + name });
      const box = await button.boundingBox();
      assert.ok(box && box.width >= 44 && box.height >= 44);
      await button.tap({ trial: true, position: { x: box.width - 1, y: box.height / 2 } });
    }
  }
  await peer.getByRole("button", { name: "More for " + name }).tap();
  await page.getByRole("menuitem", { name: "Unpin" }).waitFor();
}
