import assert from "node:assert/strict";
import type { Page } from "playwright";
import type { StateSnapshot } from "../../src/shared/index.ts";
import { UI_SCALE_ROOT_PX } from "../../src/shared/ui-tokens.ts";

async function openNewPm(page: Page, loginUrl: string, folderPicker: boolean) {
  await page.route("**/api/state", async route => {
    const snapshot: StateSnapshot = await (await route.fetch()).json();
    snapshot.server.folderPicker = folderPicker;
    await route.fulfill({ json: snapshot });
  });
  await page.goto(loginUrl);
  const trigger = page.getByRole("button", { name: "New project manager" }).first();
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "New project manager" });
  const name = dialog.getByRole("textbox", { name: "Name", exact: true });
  const folder = dialog.getByRole("button", { name: "Main folder" });
  await name.and(page.locator(":focus")).waitFor();
  await dialog.evaluate(async el => {
    for (const animation of el.getAnimations()) await animation.finished;
  });
  return { trigger, dialog, name, folder };
}

export async function checkNewPmLayout(page: Page, loginUrl: string, hasTouch: boolean, folderPicker: boolean) {
  const { dialog, name, folder } = await openNewPm(page, loginUrl, folderPicker);
  const root = UI_SCALE_ROOT_PX.md;
  const memory = dialog.getByRole("textbox", { name: "Memory" });
  const frame = await dialog.boundingBox();
  const nameBox = await name.boundingBox();
  const memoryBox = await memory.boundingBox();
  assert.ok(frame && nameBox && memoryBox);
  assert.equal(frame.width, 35 * root);
  assert.equal(nameBox.x, memoryBox.x);
  assert.equal(nameBox.width, memoryBox.width);
  const right = frame.x + frame.width - 1.5 * root;
  assert.equal(nameBox.x + nameBox.width, right);
  assert.deepEqual(await dialog.evaluate(el => {
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    return [style.borderWidth, style.borderRadius, style.boxShadow !== "none", el.scrollWidth <= el.clientWidth];
  }), ["0px", "24px", true, true]);
  const focus = page.locator(":focus");
  await page.keyboard.press("Tab");
  await memory.and(focus).waitFor();
  await page.keyboard.press("Shift+Tab");
  await name.and(focus).waitFor();
  await name.fill("Atlas");
  await memory.fill("First line\nSecond line\nLast line");
  assert.ok(await memory.evaluate(el => el.scrollHeight <= el.clientHeight));
  const create = dialog.getByRole("button", { name: "Create" });
  const createBox = await create.boundingBox();
  assert.ok(createBox && createBox.width < nameBox.width);
  assert.equal(createBox.x + createBox.width, right);
  const chips = dialog.getByRole("group").last().getByRole("button");
  assert.equal(await chips.count(), 3);
  let edge = frame.x;
  for (const chip of await chips.all()) {
    const box = await chip.boundingBox();
    assert.ok(box && box.x > edge && box.x + box.width < createBox.x);
    assert.equal(box.y + box.height / 2, createBox.y + createBox.height / 2);
    edge = box.x + box.width;
  }
  if (hasTouch) await folder.tap();
  else await folder.click();
  const path = page.getByRole("textbox", { name: "Folder path" });
  await path.evaluate(async el => {
    for (const animation of el.closest('[role="dialog"]')!.getAnimations()) await animation.finished;
  });
  const pathBox = await path.locator("..").boundingBox();
  assert.ok(pathBox && pathBox.width >= 44);
  const pick = page.getByRole("button", { name: "Choose…" });
  if (folderPicker) {
    const button = await pick.boundingBox();
    assert.ok(button && button.width >= 44 && button.x > pathBox.x + pathBox.width);
    assert.equal(button.y, pathBox.y);
    assert.equal(button.height, pathBox.height);
  } else assert.equal(await pick.count(), 0);
  await path.fill("/projects/atlas");
  await path.press("Enter");
  await folder.and(focus).waitFor();
  assert.equal(await folder.innerText(), "atlas");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await memory.and(focus).waitFor();
  assert.equal(await memory.inputValue(), "First line\nSecond line\nLast line");
}

export async function checkNewPmModelFocus(page: Page, loginUrl: string) {
  const { dialog, name } = await openNewPm(page, loginUrl, false);
  const focused = page.locator(":focus");
  const model = dialog.getByRole("button", { name: "Model", exact: true });
  const picker = page.getByRole("dialog", { name: "Change model" });
  const row = picker.getByRole("menuitem", { name: /^Model:/ });
  const custom = page.getByRole("menuitemradio", { name: "Custom…", exact: true });
  const field = picker.getByRole("textbox", { name: "Model name" });
  const press = (key: string) => page.keyboard.press(key);
  for (const [open, select] of [["keyboard", "keyboard"], ["mouse", "keyboard"], ["keyboard", "mouse"], ["mouse", "mouse"]] as const) {
    if (open === "keyboard") {
      await name.focus();
      for (let i = 0; i < 4; i++) await press("Tab");
      await model.and(focused).waitFor();
      await press("Enter");
      await picker.getByRole("menuitem", { name: /^Provider:/ }).and(focused).waitFor();
      await press("ArrowDown");
      await row.and(focused).waitFor();
      await press("ArrowRight");
    } else {
      await model.click();
      await row.click();
    }
    await custom.waitFor();
    if (select === "keyboard") {
      await page.getByRole("menuitemradio").and(focused).waitFor();
      await press("End");
      await custom.and(focused).waitFor();
      await press("Enter");
    } else await custom.click();
    await field.and(focused).waitFor();
    const ring = await field.evaluate(el => {
      const frame = el.closest(".t-field")!;
      const style = el.ownerDocument.defaultView.getComputedStyle(frame);
      const box = frame.getBoundingClientRect();
      const body = frame.closest('[role="dialog"]')!.getBoundingClientRect();
      return { shown: style.outlineWidth === "2px" && style.outlineColor !== "rgba(0, 0, 0, 0)",
        inside: box.top >= body.top && box.bottom <= body.bottom && box.left >= body.left && box.right <= body.right };
    });
    assert.deepEqual(ring, { shown: select === "keyboard", inside: true });
    await page.keyboard.type("test-model");
    assert.equal(await field.inputValue(), "test-model");
    await press("Escape");
    await model.and(focused).waitFor();
    assert.equal(await field.count(), 0);
  }
  await page.emulateMedia({ forcedColors: "active" });
  await model.press("Enter");
  await row.click();
  await custom.waitFor();
  await press("Escape");
  await row.and(focused).waitFor();
  await press("Escape");
  await model.and(focused).waitFor();
  assert.ok(await model.evaluate(el => el.ownerDocument.defaultView.getComputedStyle(el).outlineWidth === "2px"));
}
