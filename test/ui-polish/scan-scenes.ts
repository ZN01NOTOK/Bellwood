import type { Locator } from "playwright";
import { guardedClick } from "./screen-actions.ts";
import { hang } from "./patches.ts";
import { spinnerPaint } from "./scan-paint.ts";
import { memoryEdge, settleAnimations, type Probe } from "./scan-probe.ts";
import type { Scene } from "./scan-spec.ts";

const button = (area: Locator, name: string) => area.getByRole("button", { name, exact: true });
const textbox = (area: Locator, name: string) => area.getByRole("textbox", { name, exact: true });

async function composer(p: Probe, area: Locator, column: "Worker" | "PM" | "Router" | "Side chat", stop = false, upload = false) {
  const { page, start, inspect, check, spec, focus } = p;
  const input = textbox(area, "Message");
  const frame = area.locator(".t-box").filter({ has: page.getByRole("textbox", { name: "Message", exact: true }) });
  const circle = { radius: spec.pill + "px", width: spec.action, height: spec.action };
  const draft = { fontSize: spec.draft + "px", weight: spec.weight, lineHeight: spec.messageLine, hit: "yes" };
  const shell = { radius: spec.shell + "px" };
  const action = stop ? "Stop" : "Send";
  const send = button(frame, action);
  start(column + (stop ? " stop" : " empty"));
  await input.waitFor();
  const later = button(area, "Not now");
  if (column === "PM" && !stop) await guardedClick(later);
  await input.blur();
  await inspect(column + " frame", frame, { ...shell, rim: spec.rim, fill: spec.raised });
  await inspect(column + " draft", input, draft);
  await check(column + " draft", "text", await input.inputValue(), "");
  await inspect(column + " Add files", button(frame, "Add files"), { ...circle, hit: "yes" });
  await inspect(column + " " + action, send, { ...circle, disabled: !stop, ...(stop && { hit: "yes" }) });
  if (stop && column === "PM") return;

  start(column + " keyboard");
  await input.click();
  await page.keyboard.press("Tab");
  await inspect(column + " Add files", button(frame, "Add files"), { ...focus(), focused: true });
  await input.click();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await inspect(column + " draft", input, { focused: true });
  await inspect(column + " frame", frame, { rim: spec.edge, fill: spec.raised });
  start(column + " pointer and multiline");
  await input.click();
  await input.fill("First line\nSecond line\nLast line");
  await inspect(column + " frame", frame, { ...shell, rim: spec.edge, fill: spec.raised });
  const box = await inspect(column + " draft", input, { ...draft, focused: true });
  if (box && box.height < 3 * draft.lineHeight) await check(column + " draft", "height", box.height, "at least " + 3 * draft.lineHeight);
  await inspect(column + " Send", button(frame, "Send"), { ...circle, disabled: false, hit: "yes" });
  await inspect(column + " Add files", button(frame, "Add files"), { ...circle, hit: "yes" });
  if (!upload) return;

  start("attach file and send");
  await hang(page, /\/api\/uploads\?name=/, "POST");
  await area.locator('input[type="file"]').setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
  await frame.getByRole("list", { name: "Files to send" }).waitFor();
  await guardedClick(send);
  const status = frame.getByRole("img", { name: "Uploading" });
  await status.waitFor({ state: "attached" });
  const icon = await inspect("Upload status", status, {});
  if (icon) await check("Upload status", "spinner", await spinnerPaint(status, icon), "visible");
  await inspect(column + " frame", frame, shell);
  await inspect(column + " Send", send, { ...circle, disabled: true });
}

async function conversation(p: Probe, id: Scene) {
  const { page, start, inspect, spec, type } = p;
  const main = page.locator('section[data-place="chat"]');
  const log = main.getByRole("log", { name: "Messages" });
  const prose = type(spec.body, spec.messageLine);
  if (id === "stop") return composer(p, main, "PM", true);
  if (id === "side-chat") {
    await button(main, "Side chat").click();
    return composer(p, page.locator('section[data-place="side"]'), "Side chat");
  }
  if (id === "worker") {
    const worker = page.locator('section[data-place="side"]');
    start("open Worker report");
    await inspect("Worker report", worker.locator(".t-prose p").filter({ hasText: "MCP 首次握手" }), { ...prose, hit: "yes" }, true);
    await composer(p, worker, "Worker", true);
    return composer(p, main, "PM");
  }
  start("read messages");
  const text = id === "router" ? "今天哪些项目经理在忙" : id === "markdown" ? "给我一份完整的发布说明" : "把自动换会话的阈值";
  const bubble = log.locator(".t-own").filter({ hasText: text });
  await inspect("User bubble", bubble, { ...type(spec.body, spec.messageLine), radius: spec.bubble + "px", hit: "yes" }, true);
  const paragraph = id === "router" ? "小林在等你定" : id === "markdown" ? "这一版主要改了" : "好，我拆成三步";
  await inspect("Markdown paragraph", log.locator("p").filter({ hasText: paragraph }), { ...prose, hit: "yes" }, true);
  if (id === "markdown") {
    await inspect("Markdown list", log.locator("li").filter({ hasText: /^换会话的阈值/ }), { ...prose, hit: "yes" }, true);
    await inspect("Fenced code", log.locator("pre").filter({ hasText: "AUTO_RENEW" }), { ...type(spec.code, spec.codeLine), hit: "yes" }, true);
    return inspect("Inline code", log.locator("p code").filter({ hasText: "hub worker start" }), { ...type(spec.code, spec.codeLine), hit: "yes" }, true);
  }
  if (id === "pm") {
    const work = page.getByRole("button", { name: /^(Show|Hide) side panel$/ });
    await inspect("Side panel", work, { hit: "yes", radius: spec.pill + "px" });
  }
  return composer(p, main, id === "pm" ? "PM" : "Router", false, id === "pm");
}

async function memory(p: Probe, area: Locator, creation: boolean) {
  const { start, inspect, check, spec, page } = p;
  const field = textbox(area, creation ? "Memory" : "MEMORY.md");
  start("edit Memory");
  await field.waitFor();
  const radius = spec.field + "px";
  await inspect("Memory", field, { radius, hit: "yes" }, true);
  if (creation) {
    await textbox(area, "Name").focus();
    await page.keyboard.press("Tab");
    await inspect("Memory", field, { ...p.focus(true), focusVisible: true, focused: true, resize: "none", hit: "yes" });
  }
  await field.click();
  for (const count of [3, 32, 64]) {
    start("Memory " + count + " lines");
    const value = Array.from({ length: count }, (_, i) => "M line " + (i + 1)).join("\n");
    await field.fill(value);
    await check("Memory", "line count", (await field.inputValue()).split("\n").length, count);
    await inspect("Memory", field, { radius, ...(creation && { fontSize: spec.fieldText + "px" }) });
    if (creation && count === 3) await check("Memory", "fits three lines", await field.evaluate(el => el.scrollHeight <= el.clientHeight), true);
    if (count === 64) await check("Memory", "scrolls", await field.evaluate(el => el.scrollHeight > el.clientHeight), true);
    for (const end of [false, true]) await check("Memory", end ? "last line" : "first line", await memoryEdge(field, end), "visible");
  }
}

async function customModel(p: Probe, dialog: Locator) {
  const { page, start, inspect, focus, spec } = p;
  const model = page.getByRole("menuitem", { name: /^Model:/ });
  const custom = page.getByRole("menuitemradio", { name: "Custom…", exact: true });
  const input = page.getByRole("textbox", { name: "Model name" });
  await button(dialog, "Model").click();
  for (const keyboard of [true, false]) {
    start(keyboard ? "Keyboard to Model, Enter, End, Enter" : "click Model then Custom");
    if (keyboard) {
      await page.getByRole("menuitem", { name: /^Provider:/ }).focus();
      await page.keyboard.press("ArrowDown");
      await inspect("Model", model, { focused: true });
      await page.keyboard.press("Enter");
      await custom.waitFor();
      await page.keyboard.press("End");
      await custom.and(page.locator(":focus")).waitFor();
      await page.keyboard.press("Enter");
    } else {
      await model.click();
      await page.getByRole("menuitemradio").first().click();
      await input.waitFor({ state: "hidden" });
      await model.click();
      await custom.click();
    }
    await custom.waitFor({ state: "hidden" });
    await input.waitFor();
    await inspect("Model name", input, {
      focused: true, hit: "yes", ...(keyboard && { focusVisible: true }),
      frame: { control: "Model field", expected: {
        radius: spec.pill + "px", rim: spec.edge, ...(keyboard ? focus(true) : { outline: "2px solid rgba(0, 0, 0, 0)" }),
      } },
    });
  }
}

async function newPm(p: Probe) {
  const { start, inspect, check, spec, focus, page } = p;
  const dialog = page.getByRole("dialog", { name: "New project manager" });
  const name = textbox(dialog, "Name");
  const pill = { radius: spec.pill + "px", hit: "yes", height: spec.target };
  start("New PM automatic focus");
  await inspect("New PM", dialog, { radius: spec.dialog + "px" });
  const column = await inspect("Name", name, { focused: true, hit: "yes", fontSize: spec.fieldText + "px" });
  await inspect("Name label", dialog.locator(".t-form-label").filter({ hasText: "Name" }), { width: spec.labelWidth });
  start("Tab to Memory and Shift+Tab back");
  await page.keyboard.press("Tab");
  const field = await inspect("Memory", textbox(dialog, "Memory"), { ...focus(true), focusVisible: true, focused: true, hit: "yes" });
  if (field && column) {
    await check("Memory", "left", field.left, column.left);
    await check("Memory", "width", field.width, column.width);
  }
  await page.keyboard.press("Shift+Tab");
  await inspect("Name", name, { ...focus(true), focusVisible: true, focused: true });
  start("click and type");
  await name.click();
  await page.keyboard.type("Atlas");
  await inspect("Name", name, { focused: true });
  start("invalid name");
  await name.fill("x".repeat(41));
  await inspect("Name", name, { invalid: "true" });
  await inspect("Validation message", dialog.getByRole("alert"), { hit: "yes" });
  await inspect("Create", button(dialog, "Create"), { disabled: true });
  await name.fill("Atlas");
  start("project controls");
  await inspect("Create", button(dialog, "Create"), { ...pill, disabled: false });
  await check("Form", "horizontal overflow", await dialog.evaluate(el => el.scrollWidth - el.clientWidth), 0);
  await button(dialog, "Model").focus();
  await page.keyboard.press("Shift+Tab");
  await inspect("Main folder", button(dialog, "Main folder"), { ...pill, ...focus(), focused: true });
  await page.keyboard.press("Tab");
  await inspect("Model", button(dialog, "Model"), { ...pill, ...focus(), focused: true });
  await memory(p, dialog, true);
  await customModel(p, dialog);
}

async function switches(p: Probe, settings: boolean) {
  const { start, inspect, spec, page } = p;
  const label = settings ? "Also delete branch" : "每日抓取报告";
  const track = page.getByRole("switch", { name: label });
  const pill = { radius: spec.pill + "px", width: spec.switchWidth, height: spec.switchHeight };
  if (settings) {
    const notifications = page.getByRole("switch", { name: "Notify me when it’s my turn" });
    start("General notifications on");
    await inspect("Notifications", notifications, { ...pill, fill: spec.on, checked: "true", disabled: false, hit: "yes" }, true);
    await notifications.click();
    await page.mouse.move(0, 0);
    start("General notifications off");
    await inspect("Notifications", notifications, { ...pill, fill: spec.off, checked: "false", disabled: false, hit: "yes" });
    start("Resources confirmation off");
    await page.getByRole("button", { name: /^Resources/ }).click();
    await page.getByText("#42 Fix auth flow", { exact: true }).click();
    await settleAnimations(page.getByRole("alertdialog", { name: "Delete", exact: true }));
  } else {
    start("Triggers off");
  }
  await inspect(settings ? label : "周五汇总", settings ? track : page.getByRole("switch", { name: "周五汇总" }),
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
  await inspect(label, track, { ...pill, disabled: true, ...(settings && { busy: "true" }) });
}

export async function measureScene(p: Probe, id: Scene) {
  switch (id) {
    case "new-pm": return newPm(p);
    case "memory":
      await p.page.getByRole("menuitem", { name: /^Memory/ }).click();
      await p.page.getByRole("button", { name: "MEMORY.md" }).click();
      return memory(p, p.page.locator('section[data-place="side"]'), false);
    case "profile": return switches(p, false);
    case "settings": return switches(p, true);
    default: return conversation(p, id);
  }
}
