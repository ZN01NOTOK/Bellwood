import type { Locator } from "playwright";
import { hang } from "./patches.ts";
import { spinnerPaint } from "./scan-paint.ts";
import { memoryEdge, settleAnimations, type Probe } from "./scan-probe.ts";
import type { Scene } from "./scan-spec.ts";

const button = (area: Locator, name: string) => area.getByRole("button", { name, exact: true });
const textbox = (area: Locator, name: string) => area.getByRole("textbox", { name, exact: true });

async function composer(p: Probe, area: Locator, column: string, stop = false, upload = false) {
  const { page, start, inspect, check, spec, focus } = p;
  const input = textbox(area, "Message");
  const frame = area.locator("[data-multiline]").filter({ has: page.getByRole("textbox", { name: "Message", exact: true }) });
  const circle = { radius: spec.pill + "px", width: spec.action, height: spec.action };
  const draft = { fontSize: spec.draft + "px", weight: spec.weight, lineHeight: spec.root * 1.5, hit: "yes" };
  const shell = { radius: spec.shell + "px" };
  const action = stop ? "Stop" : "Send";
  const send = button(frame, action);
  start(column + (stop ? " stop" : " empty"));
  await input.waitFor();
  await inspect(column + " frame", frame, { ...shell, multiline: "false" });
  await inspect(column + " draft", input, draft);
  await check(column + " draft", "text", await input.inputValue(), "");
  await inspect(column + " Add files", button(frame, "Add files"), { ...circle, hit: "yes" });
  await inspect(column + " " + action, send, { ...circle, disabled: !stop, ...(stop && { hit: "yes" }) });
  if (stop) return;

  start(column + " keyboard");
  await input.click();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await inspect(column + " draft", input, { focused: true });
  await inspect(column + " frame", frame, { ...focus(true), fill: spec.composerFocus });
  start(column + " pointer and multiline");
  await input.click();
  await input.fill("First line\nSecond line\nLast line");
  await inspect(column + " frame", frame, { ...shell, ...focus(false), fill: spec.composerFocus, multiline: "true" });
  const box = await inspect(column + " draft", input, { ...draft, focused: true });
  if (box && box.height < 3 * draft.lineHeight) await check(column + " draft", "height", box.height, "at least " + 3 * draft.lineHeight);
  await inspect(column + " Send", send, { ...circle, disabled: false, hit: "yes" });
  await inspect(column + " Add files", button(frame, "Add files"), { ...circle, hit: "yes" });
  if (!upload) return;

  start("attach file and send");
  await hang(page, /\/api\/uploads\?name=/, "POST");
  await frame.locator('input[type="file"]').setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
  await frame.getByRole("list", { name: "Files to send" }).waitFor();
  await send.click();
  const status = frame.getByRole("status").filter({ hasText: "Uploading" });
  await status.waitFor();
  await inspect("Upload status", status, { fontSize: spec.secondary + "px" });
  await inspect(column + " frame", frame, shell);
  await inspect(column + " Send", send, { ...circle, disabled: true });
}

async function conversation(p: Probe, id: Scene) {
  const { page, start, inspect, spec, type } = p;
  const main = page.getByRole("main");
  const log = main.getByRole("log", { name: id === "router" ? "Router timeline" : "Messages" });
  const prose = type(spec.body, spec.markdownLeading);
  if (id === "stop") return composer(p, main, "PM", true);
  if (id === "side-chat") {
    await button(main, "Side chat").click();
    return composer(p, page.getByRole("complementary", { name: "Side chat", exact: true }), "Side chat");
  }
  if (id === "worker") {
    const worker = page.getByRole("complementary", { name: "排查只读 Worker 超时" });
    start("open Worker report");
    await inspect("Worker report", worker.locator("[data-worker-report] p").filter({ hasText: "MCP 首次握手" }), { ...prose, hit: "yes" }, true);
    await composer(p, worker, "Worker");
    return composer(p, main, "PM");
  }
  start("read messages");
  const text = id === "router" ? "今天哪些项目经理在忙" : id === "markdown" ? "给我一份完整的发布说明" : "把自动换会话的阈值";
  const bubble = log.locator("[data-bubble]").filter({ hasText: text });
  await inspect("User bubble", bubble, { ...type(spec.body, spec.bubbleLeading), radius: spec.bubble + "px", hit: "yes" }, true);
  const paragraph = id === "router" ? "小林在等你定" : id === "markdown" ? "这一版主要改了" : "好，我拆成三步";
  await inspect("Markdown paragraph", log.locator("p").filter({ hasText: paragraph }), { ...prose, hit: "yes" }, true);
  if (id === "markdown") {
    await inspect("Markdown list", log.locator("li").filter({ hasText: /^换会话的阈值/ }), { ...prose, hit: "yes" }, true);
    await inspect("Fenced code", log.locator("pre code").filter({ hasText: "AUTO_RENEW" }), { ...type(spec.code, 1.6), hit: "yes" }, true);
    return inspect("Inline code", log.locator("p code").filter({ hasText: "hub worker start" }), { ...type(spec.code, spec.markdownLeading), hit: "yes" }, true);
  }
  if (id === "pm") {
    const search = page.getByRole("searchbox", { name: "Search conversations" });
    const field = await inspect("Search conversations", search, { hit: "yes" });
    if (field) await inspect("Single-line search", search.locator(".."), { radius: spec.pill + "px" });
  }
  return composer(p, main, id === "pm" ? "PM" : "Router", false, id === "pm");
}

async function memory(p: Probe, area: Locator, creation: boolean) {
  const { start, inspect, check, spec, focus, page } = p;
  const field = textbox(area, "Memory");
  start("edit Memory");
  await field.waitFor();
  const radius = spec.field + "px";
  await inspect("Memory", field, { radius, hit: "yes" }, true);
  if (creation) {
    await button(area, "Create").focus();
    await page.keyboard.press("Shift+Tab");
    await inspect("Memory", field, { ...focus(true), focused: true, resize: "vertical", hit: "yes" });
  }
  await field.click();
  for (const count of [3, 32]) {
    start("Memory " + count + " lines");
    const value = Array.from({ length: count }, (_, i) => "M line " + (i + 1)).join("\n");
    await field.fill(value);
    await check("Memory", "line count", (await field.inputValue()).split("\n").length, count);
    await inspect("Memory", field, { radius, ...(creation && { ...focus(false), fill: spec.focusFill, fontSize: spec.draft + "px" }) });
    if (creation && count === 3) await check("Memory", "fits three lines", await field.evaluate(el => el.scrollHeight <= el.clientHeight), true);
    if (count === 32) await check("Memory", "scrolls", await field.evaluate(el => el.scrollHeight > el.clientHeight), true);
    for (const end of [false, true]) await check("Memory", end ? "last line" : "first line", await memoryEdge(field, end), "visible");
  }
}

async function customModel(p: Probe, dialog: Locator) {
  const { page, start, inspect, focus, spec } = p;
  const model = dialog.getByRole("combobox", { name: "Model", exact: true });
  const custom = page.getByRole("option", { name: "Custom", exact: true });
  const input = textbox(dialog, "Model name");
  for (const keyboard of [true, false]) {
    start(keyboard ? "Tab to Model, Enter, End, Enter" : "click Model then Custom");
    if (keyboard) {
      await button(dialog, "More settings").focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await inspect("Model", model, { focused: true });
      await page.keyboard.press("Enter");
      await custom.waitFor();
      await page.keyboard.press("End");
      await custom.and(page.locator(":focus")).waitFor();
      await page.keyboard.press("Enter");
    } else {
      await model.click();
      await page.getByRole("option").first().click();
      await input.waitFor({ state: "hidden" });
      await model.click();
      await custom.click();
    }
    await page.getByRole("listbox").waitFor({ state: "hidden" });
    await input.waitFor();
    await inspect("Model name", input, {
      focused: true, hit: "yes", fill: spec.focusFill, ...focus(keyboard), ...(keyboard && { focusVisible: true }),
    });
  }
}

async function newPm(p: Probe) {
  const { start, inspect, check, spec, focus, page } = p;
  const dialog = page.getByRole("dialog", { name: "New project manager" });
  const name = textbox(dialog, "Name");
  const pill = { radius: spec.pill + "px", hit: "yes" };
  start("New PM automatic focus");
  await inspect("New PM", dialog, { radius: spec.dialog + "px" });
  await inspect("Name", name, { ...pill, ...focus(false), fill: spec.focusFill, focused: true, fontSize: spec.draft + "px" });
  start("Tab to folder and Shift+Tab back");
  await page.keyboard.press("Tab");
  const folder = textbox(dialog, "Main folder");
  await inspect("Main folder", folder, { ...pill, ...focus(true), focused: true, height: spec.target });
  const column = await inspect("Folder column", folder.locator(".."), {});
  const row = await folder.evaluate(el => {
    const rowEl = el.closest('[data-slot="settings-row"]');
    if (!rowEl) return null;
    const style = el.ownerDocument.defaultView.getComputedStyle(rowEl);
    const inset = parseFloat(style.paddingRight) + parseFloat(style.borderRightWidth);
    return { lead: rowEl.firstElementChild?.getBoundingClientRect().width ?? -1, contentRight: rowEl.getBoundingClientRect().right - inset };
  });
  await page.keyboard.press("Shift+Tab");
  await inspect("Name", name, { ...focus(true), focused: true, fill: spec.focusFill });
  start("click and type");
  await name.click();
  await page.keyboard.type("Atlas");
  await inspect("Name", name, { ...focus(false), focused: true, fill: spec.focusFill });
  start("invalid name");
  await name.fill("x".repeat(41));
  await inspect("Name", name, { invalid: "true" });
  await inspect("Validation message", dialog.getByRole("alert"), { fontSize: spec.metadata + "px", hit: "yes" });
  await inspect("Create", button(dialog, "Create"), { disabled: true });
  await name.fill("Atlas");
  start("expand More settings");
  await button(dialog, "More settings").click();
  await textbox(dialog, "Memory").waitFor();
  await inspect("Create", button(dialog, "Create"), { ...pill, disabled: false });
  const body = dialog.locator('[data-slot="dialog-body"]');
  await check("Form", "horizontal overflow", await body.evaluate(el => el.scrollWidth - el.clientWidth), 0);
  // Desktop fields share the label-column edge and stay inside the row; the width flexes with the dialog, so only a floor is fixed.
  if (row && column) {
    await check("Main folder row", "label column", row.lead, 6 * spec.root);
    await check("Main folder row", "control fills row", column.left + column.width, row.contentRight);
  } else {
    await check("Main folder row", "coverage", row ? "missing column" : "missing row", "visible");
  }
  for (const label of ["Provider", "Model", "Effort"]) {
    const select = dialog.getByRole("combobox", { name: label, exact: true });
    const box = await inspect(label, select, { ...pill, height: spec.target }, true);
    if (box && column && row) {
      await check(label, "left", box.left, column.left);
      await check(label, "inside row", box.left + box.width <= row.contentRight + 0.02, true);
      await check(label, "field width floor", box.width >= 12 * spec.root, true);
    }
  }
  await memory(p, dialog, true);
  await customModel(p, dialog);
}

async function switches(p: Probe, settings: boolean) {
  const { start, inspect, spec, page } = p;
  const label = settings ? "Also delete branch" : "每日抓取报告 enabled";
  const track = page.getByRole("switch", { name: label });
  const pill = { radius: spec.pill + "px" };
  if (settings) {
    const notifications = page.getByRole("switch", { name: "Notifications" });
    start("General notifications on");
    await inspect("Notifications", notifications, { ...pill, fill: spec.on, checked: "true", disabled: false, hit: "yes" }, true);
    await notifications.click();
    await page.mouse.move(0, 0);
    start("General notifications off");
    await inspect("Notifications", notifications, { ...pill, fill: spec.off, checked: "false", disabled: false, hit: "yes" });
    start("Resources confirmation off");
    await page.getByRole("tab", { name: "Resources" }).click();
    await page.getByText("#42 Fix auth flow", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Delete…", exact: true }).first().click();
    await settleAnimations(page.getByRole("dialog", { name: "Delete workspace?", exact: true }));
  } else {
    start("Triggers off");
  }
  await inspect(settings ? label : "周五汇总 enabled", settings ? track : page.getByRole("switch", { name: "周五汇总 enabled" }),
    { ...pill, fill: spec.off, checked: "false", disabled: false, hit: "yes" }, true);
  if (settings) await track.click();
  await page.mouse.move(0, 0);
  start("switch on");
  await inspect(label, track, { ...pill, fill: spec.on, checked: "true", disabled: false, hit: "yes" }, true);
  start("pending request");
  const url = settings ? /\/api\/resources\/decision$/ : /\/api\/triggers\/\d+$/;
  const method = settings ? "POST" : "PUT";
  await hang(page, url, method);
  const trigger = settings ? page.getByRole("button", { name: "Delete", exact: true }) : track;
  await Promise.all([page.waitForRequest(req => req.method() === method && url.test(req.url())), trigger.click()]);
  const box = await inspect(label, track, { ...pill, disabled: true, ...(settings ? {} : { busy: "true" }) });
  if (!settings && box) await p.check(label, "spinner", await spinnerPaint(track, box), "visible");
}

export async function measureScene(p: Probe, id: Scene) {
  switch (id) {
    case "new-pm": return newPm(p);
    case "memory":
      await p.page.getByRole("button", { name: /^Memory/ }).click();
      return memory(p, p.page.locator('[aria-label="小林\'s settings"]'), false);
    case "profile": return switches(p, false);
    case "settings": return switches(p, true);
    default: return conversation(p, id);
  }
}
