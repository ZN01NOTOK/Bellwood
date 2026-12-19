import assert from "node:assert/strict";
import type { Page } from "playwright";
import type { StateSnapshot } from "../../src/shared/index.ts";
import { RADII_PX, UI_SCALE_ROOT_PX } from "../../src/shared/ui-tokens.ts";
import { readFocus } from "../../scripts/verify-settings-keyboard.ts";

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
  const folder = dialog.getByRole("textbox", { name: "Main folder" });
  await name.and(page.locator(":focus")).waitFor();
  await dialog.evaluate(async el => {
    for (const animation of el.getAnimations()) await animation.finished;
  });
  return { trigger, dialog, name, folder };
}

export async function checkNewPmLayout(page: Page, loginUrl: string, hasTouch: boolean, folderPicker: boolean) {
  const { dialog, name, folder } = await openNewPm(page, loginUrl, folderPicker);
  const root = UI_SCALE_ROOT_PX.md;
  const form = await dialog.locator("form").boundingBox();
  const nameBox = await name.boundingBox();
  assert.ok(form && nameBox);
  assert.equal(nameBox.x, form.x);
  assert.equal(nameBox.width, form.width);
  if (hasTouch) assert.ok(nameBox.height >= 44);
  else assert.equal(nameBox.height, 2.5 * root);
  assert.deepEqual(await dialog.evaluate(el => {
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    return [el.offsetWidth, style.paddingLeft, style.borderWidth, style.borderRadius, style.boxShadow !== "none"];
  }), [30 * root, `${1.25 * root}px`, "0px", `${RADII_PX.menu}px`, true]);
  assert.equal((await readFocus(page)).ring, false);
  await page.keyboard.press("Tab");
  assert.ok(await folder.and(page.locator(":focus")).isVisible());
  assert.ok((await readFocus(page)).ring);
  await page.keyboard.press("Shift+Tab");
  assert.ok(await name.and(page.locator(":focus")).isVisible());
  assert.ok((await readFocus(page)).ring);
  await name.click();
  assert.equal((await readFocus(page)).ring, false);
  await page.keyboard.type("Atlas");
  assert.equal((await readFocus(page)).ring, false);
  await dialog.getByRole("button", { name: "More settings" }).click();
  const memory = dialog.getByRole("textbox", { name: "Memory" });
  await memory.fill("First line\nSecond line\nLast line");
  assert.deepEqual(await memory.evaluate(el => {
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    return [style.borderRadius, el.scrollHeight <= el.clientHeight];
  }), [`${RADII_PX.panel}px`, true]);
  const columnWidth = 16 * root;
  const right = form.x + form.width;
  const folderBox = await folder.boundingBox();
  assert.ok(folderBox && folderBox.width >= 44);
  assert.equal(folderBox.x, right - columnWidth);
  if (hasTouch) assert.ok(folderBox.height >= 44);
  else assert.equal(folderBox.height, 2 * root);
  if (folderPicker) {
    const button = await dialog.getByRole("button", { name: "Choose…" }).boundingBox();
    assert.ok(button && button.width >= 44);
    assert.equal(button.height, folderBox.height);
    assert.equal(button.y, folderBox.y);
    assert.ok(folderBox.x + folderBox.width < button.x);
    assert.equal(button.x + button.width, right);
  } else {
    assert.equal(folderBox.width, columnWidth);
  }
  const selects = await dialog.getByRole("combobox").all();
  assert.ok(selects.length >= 3);
  for (const select of selects) {
    const box = await select.boundingBox();
    assert.ok(box);
    assert.equal(box.x, folderBox.x);
    assert.equal(box.width, columnWidth);
    assert.equal(box.height, folderBox.height);
  }
  const create = dialog.getByRole("button", { name: "Create" });
  const createBox = await create.boundingBox();
  assert.ok(createBox && createBox.width < form.width);
  assert.equal(createBox.x + createBox.width, right);
  if (hasTouch) assert.ok(createBox.height >= 44);
  await create.focus();
  await page.keyboard.press("Shift+Tab");
  assert.ok(await memory.and(page.locator(":focus")).isVisible());
  assert.ok((await readFocus(page)).ring);
  assert.ok(await memory.evaluate(el => {
    const area = el.getBoundingClientRect();
    const scroll = el.closest('[data-slot="dialog-body"]')!;
    const body = scroll.getBoundingClientRect();
    return area.top >= body.top && area.bottom <= body.bottom && scroll.scrollWidth <= scroll.clientWidth;
  }));
}

export async function checkNewPmModelFocus(page: Page, loginUrl: string) {
  const { trigger, dialog, name } = await openNewPm(page, loginUrl, false);
  const focused = page.locator(":focus");
  const more = dialog.getByRole("button", { name: "More settings" });
  const model = dialog.getByRole("combobox", { name: "Model", exact: true });
  const custom = page.getByRole("option", { name: "Custom", exact: true });
  const field = dialog.getByRole("textbox", { name: "Model name" });
  const press = (key: string) => page.keyboard.press(key);
  for (const [open, select] of [["keyboard", "keyboard"], ["mouse", "keyboard"], ["keyboard", "mouse"], ["mouse", "mouse"]] as const) {
    await name.and(focused).waitFor();
    assert.equal((await readFocus(page)).ring, false);
    if (open === "keyboard") {
      await press("Tab");
      await press("Tab");
      assert.ok(await more.and(focused).isVisible());
      await press("Enter");
      await press("Tab");
      await press("Tab");
      assert.ok(await model.and(focused).isVisible());
      await press("Enter");
    } else {
      await more.click();
      await model.click();
    }
    await custom.waitFor();
    if (select === "keyboard") {
      await page.getByRole("option").and(focused).waitFor();
      await press("End");
      await custom.and(focused).waitFor();
      await press("Enter");
    } else {
      await custom.click();
    }
    await field.and(focused).waitFor();
    const focus = await readFocus(page);
    assert.equal(focus.ring, select === "keyboard", `${open} to ${select}: ${focus.outline}`);
    if (select === "keyboard") {
      assert.ok(await field.evaluate(el => {
        const box = el.getBoundingClientRect();
        const body = el.closest('[data-slot="dialog-body"]')!.getBoundingClientRect();
        const style = el.ownerDocument.defaultView.getComputedStyle(el);
        return style.outlineWidth === "2px" && style.outlineOffset === "2px"
          && box.top - 4 >= body.top && box.bottom + 4 <= body.bottom
          && box.left - 4 >= body.left && box.right + 4 <= body.right;
      }));
    }
    await page.keyboard.type("test-model");
    assert.equal(await field.inputValue(), "test-model");
    assert.equal((await readFocus(page)).ring, select === "keyboard");
    await press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await trigger.press("Enter");
  }

  await name.and(focused).waitFor();
  assert.equal((await readFocus(page)).ring, false);
  await more.click();
  await model.click();
  await custom.waitFor();
  await press("Escape");
  await model.and(focused).waitFor();
  assert.ok((await readFocus(page)).ring);
  assert.equal(await field.count(), 0);
  await page.emulateMedia({ forcedColors: "active" });
  await name.click();
  assert.ok((await readFocus(page)).ring);
  assert.equal(await name.evaluate(el => el.ownerDocument.defaultView.getComputedStyle(el).outlineOffset), "-2px");
}
