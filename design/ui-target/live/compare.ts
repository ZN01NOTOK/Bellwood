// Lays each part of the sample page over the same part of an original screen and measures what differs.
// Run: pnpm exec vite build -c design/ui-target/live/vite.config.ts && node design/ui-target/live/compare.ts <folder for the pictures>
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type Locator, type Page } from "playwright";

interface Case {
  name: string;
  screen: string;
  /** Where the part is in the original screen. */
  theirs: string;
  /** Where it is in the sample page. */
  ours: string;
  /** What to press first, so that a menu or a window is open. */
  open?: string;
  then?: string;
  /** What to write in the field that has the focus. */
  type?: string;
  /** What the original draws under the pointer. */
  hover?: string;
  phone?: boolean;
  /** The part fills the view, so ours gets the height of the original. */
  fill?: boolean;
  /** A row that only ours has. The rest moves up by its height before it is measured. */
  extra?: string;
}

interface Item { key: string; x: number; y: number; w: number; h: number; color: string; weight: string; size: string }
interface Shape { width: number; height: number; radius: string; background: string; shadow: string; items: Item[]; extraTop: number; extraHeight: number }

const at = (id: string, inner = "") => `[data-case="${id}"] ${inner}`.trim();
const rail = (name: string): Case => ({ name: `row, left column, ${name}`, screen: "l-std", theirs: `button.row:has-text("${name}")`, ours: at("row-rail", `.t-row:has-text("${name}") .t-row-main`) });
const work = (name: string): Case => ({ name: `row, work panel, ${name}`, screen: "r-work", theirs: `button.row:has-text("${name}")`, ours: at("row-work", `.t-row:has-text("${name}") .t-row-main`) });
const picker = (name: string, id: string, screen: string, extra?: string): Case => ({ name: `modelPicker, ${name}`, screen, theirs: '[role=dialog][aria-label="Change model"]', ours: ".t-model-float", open: `[data-open="${id}"]`, ...(extra ? { extra } : {}) });
const confirm = (name: string, screen: string, then?: string): Case => ({ name: `confirm, ${name}`, screen, theirs: "[role=alertdialog]", ours: "[role=alertdialog]", open: `[data-open="confirm-${name}"]`, ...(then ? { then } : {}) });
const form = (name: string, screen: string, then?: string): Case => ({ name: `form, ${name}`, screen, theirs: '[role=dialog][aria-label="New project manager"]', ours: "[role=dialog]", open: `[data-open="form-${name}"]`, ...(then ? { then } : {}) });

const CASES: readonly Case[] = [
  { name: "loader, page", screen: "p-load", theirs: "svg.ld", ours: at("loader-page", "svg") },
  rail("Router"), rail("星桥支付"), rail("家庭影音库"), rail("行情抓取"),
  { name: "row, group title", screen: "l-std", theirs: 'div:has(> span:text-is("Pinned"))', ours: at("row-rail", '.t-group:has-text("Pinned")') },
  { name: "row, group title that opens", screen: "r-work", theirs: 'button.row:has-text("Done")', ours: at("row-work", '.t-group-toggle:has-text("Done")') },
  work("上游失败缓存设多久"), work("按厂商拆分额度窗口"), work("排查探活超时"),
  { name: "menu, choice", screen: "d-newc", theirs: "[role=menu]", ours: "[role=menu].t-float", open: at("menu-choice", "button"), hover: '[role=menuitemradio]:has-text("Studio Mac")' },
  { name: "menu, files", screen: "i-at", theirs: "[role=listbox]", ours: at("menu-files", "[role=listbox]") },
  { name: "chip, icon", screen: "d-new2", theirs: "button.chip >> nth=0", ours: at("chip-rest", "button >> nth=0") },
  { name: "chip, text", screen: "d-new2", theirs: "button.chip >> nth=2", ours: at("chip-rest", "button >> nth=2") },
  { name: "chip, open", screen: "d-newc", theirs: "button.chip >> nth=0", ours: at("chip-open", "button") },
  { name: "chip, disabled", screen: "d-busy", theirs: "button.chip >> nth=0", ours: at("chip-off", "button") },
  { name: "badge", screen: "l-std", theirs: ".num", ours: at("badge", ".t-badge") },
  { name: "strip, error", screen: "e-quota", theirs: "[role=alert]", ours: at("strip-error", ".t-strip") },
  { name: "strip, permission", screen: "c-perm", theirs: "[role=alert]", ours: at("strip-permission", ".t-strip") },
  { name: "strip, one button", screen: "c-step", theirs: "[role=alert]", ours: at("strip-step", ".t-strip") },
  { name: "strip, phone width", screen: "p-err", theirs: "[role=alert]", ours: at("strip-narrow", ".t-strip") },
  { name: "toast, error", screen: "e-toast", theirs: "[role=status]:has-text('pin')", ours: at("toast-error", ".t-toast") },
  { name: "toast, reconnecting", screen: "e-recon", theirs: "[role=status]:has-text('Reconnecting')", ours: at("toast-busy", ".t-toast") },
  { name: "question", screen: "c-ask", theirs: "[role=group][aria-label=Question]", ours: at("question", ".t-question") },
  { name: "question, pages", screen: "c-ask2", theirs: "[role=group][aria-label=Question]", ours: at("question-pages", ".t-question") },
  { name: "question, Router card", screen: "c-router", theirs: "div:has(> [role=group][aria-label=Question]) >> nth=0", ours: at("question-card", ".t-question") },
  confirm("archive", "d-archive"), confirm("session", "d-session"), confirm("delete", "d-delete"), confirm("error", "e-confirm"), confirm("fails", "d-cbusy", '[role=alertdialog] button:has-text("Cancel it")'),
  form("empty", "d-new"), form("filled", "d-new2"), form("busy", "d-busy", '[role=dialog] button:has-text("Create")'), form("failed", "e-form"), form("long", "e-name"),
  { name: "form, phone", screen: "p-new", theirs: "div:has(> header):has(button.chip) >> nth=-1", ours: "[role=dialog]", open: '[data-open="form-filled"]', phone: true },
  { name: "empty", screen: "z-work", theirs: "div:has(> span:text-is('Nothing running'))", ours: at("empty", ".t-empty"), fill: true },
  { name: "empty, could not load", screen: "e-list", theirs: "div:has(> span:text-is('Can’t load work from MacBook Pro'))", ours: at("empty-failed", ".t-empty"), fill: true },
  { name: "empty, no message box", screen: "e-offline", theirs: "[role=status]:has-text('offline')", ours: at("end-bar", ".t-end-bar") },
  { name: "empty, no message box, one button", screen: "r-done", theirs: "[role=status]:has-text('Reported')", ours: at("end-bar-action", ".t-end-bar") },
  picker("rest", "picker", "m-model", "Default"), picker("not signed in", "picker-signin", "m-signin", "Default"), { ...picker("while work runs", "picker-working", "m-busy", "Default"), then: '[role=menuitemradio]:has-text("Sonnet")' },
  { ...picker("own name", "picker", "m-custom", "Default"), then: '[role=menuitemradio]:has-text("Custom…")', type: "claude-opus-5-5" },
  { ...picker("wrong name", "picker", "e-model", "Default"), then: '[role=menuitemradio]:has-text("Custom…")', type: "claude opus" },
  { ...picker("providers", "picker", "m-provs"), then: ".t-float-title", hover: '[role=menuitemradio]:has-text("Antigravity")' },
];

const TOLERANCE_PX = 0.6;
const DESKTOP = { width: 1440, height: 1200 };
const PHONE = { width: 390, height: 844 };
const HEADING = "| Part | Screen | Size, ours − original | Farthest move of a text or an icon | Colors, weights and edges | Pixels that differ |\n|---|---|---|---|---|---|\n";

/** A part that starts between two pixels blurs its text differently, which is not a difference of the part. The page moves by that fraction, or grows by one pixel for a centered window. */
async function ontoPixels(page: Page, found: Locator, size: { width: number; height: number }): Promise<void> {
  for (const more of [0, 1]) {
    await page.setViewportSize({ width: size.width, height: size.height + more });
    const left = await found.evaluate((root) => {
      const off = () => {
        const box = root.getBoundingClientRect();
        return { x: Math.round(box.x) - box.x, y: Math.round(box.y) - box.y };
      };
      const move = ({ x, y }: { x: number; y: number }) => Object.assign(document.body.style, { position: "relative", left: `${x}px`, top: `${y}px` });
      move({ x: 0, y: 0 });
      move(off());
      const rest = off();
      return Math.abs(rest.x) + Math.abs(rest.y);
    });
    if (left < 0.01) return;
  }
}

/** Runs in the page: every text, icon and button inside the part, from its top left corner. */
function shapeOf(root: Element, extra: string | null): Shape {
  const box = root.getBoundingClientRect();
  const items: Item[] = [];
  const seen = new Map<string, number>();
  let extraTop = Number.POSITIVE_INFINITY;
  let extraHeight = 0;
  const add = (name: string, element: Element, rect: DOMRect) => {
    if (rect.width < 1 || rect.height < 1 || rect.right < box.left) return;
    const count = seen.get(name) ?? 0;
    seen.set(name, count + 1);
    const painted = element instanceof SVGSVGElement ? (element.firstElementChild ?? element) : element;
    const style = getComputedStyle(painted);
    const color = painted === element ? style.color : style.fill === "none" ? style.stroke : style.fill;
    items.push({ key: count === 0 ? name : `${name} ${count + 1}`, x: rect.x - box.x, y: rect.y - box.y, w: rect.width, h: rect.height, color, weight: style.fontWeight, size: style.fontSize });
  };
  const nameOf = (button: Element) => {
    if (button.closest('[aria-label="Change model"]') && button.getAttribute("aria-haspopup") === "menu") return "that opens the providers";
    return button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "";
  };
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    if (node instanceof Element) {
      if (node.closest(".sr-only")) continue;
      const rect = node.getBoundingClientRect();
      if (node instanceof SVGSVGElement) add("icon", node, rect);
      else if (node.matches("button, [role^=menuitem]")) add(`button ${nameOf(node)}`, node, rect);
      else if (node instanceof HTMLInputElement && node.value !== "") add(node.value, node, rect);
      else if (node instanceof HTMLTextAreaElement) {
        const line = Number.parseFloat(getComputedStyle(node).lineHeight);
        for (const [i, text] of node.value.split("\n").entries()) if (text !== "") add(text, node, new DOMRect(rect.x, rect.y + i * line, rect.width, line));
      }
      continue;
    }
    const text = node.textContent?.trim() ?? "";
    const parent = node.parentElement;
    if (text === "" || !parent || parent.closest(".sr-only, textarea")) continue;
    if (text === extra && extraHeight === 0) {
      const row = parent.closest("button")!.getBoundingClientRect();
      extraTop = row.y - box.y;
      extraHeight = row.height;
      continue;
    }
    const range = document.createRange();
    range.selectNodeContents(node);
    add(text, parent, range.getBoundingClientRect());
  }
  const style = getComputedStyle(root);
  return { width: box.width, height: box.height, radius: style.borderRadius, background: style.backgroundColor, shadow: style.boxShadow, items, extraTop, extraHeight };
}

async function part(page: Page, selector: string): Promise<Locator> {
  const found = page.locator(selector).first();
  await found.waitFor({ timeout: 5_000 });
  return found;
}

/** The share of pixels that differ by more than a trace, and a picture of the original, ours and the difference. */
async function overlay(page: Page, theirs: Buffer, ours: Buffer, cut: { top: number; height: number }): Promise<{ share: number; picture: Buffer }> {
  const result = await page.evaluate(async ([a, b, gap]) => {
    const load = async (data: string) => createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const [one, two] = [await load(a), await load(b)];
    const width = Math.max(one.width, two.width);
    const height = Math.max(one.height, two.height - gap.height);
    const read = (image: ImageBitmap, hole: { top: number; height: number }) => {
      const canvas = new OffscreenCanvas(width, height).getContext("2d")!;
      if (hole.height === 0) canvas.drawImage(image, 0, 0);
      else {
        canvas.drawImage(image, 0, 0, image.width, hole.top, 0, 0, image.width, hole.top);
        const rest = image.height - hole.top - hole.height;
        canvas.drawImage(image, 0, hole.top + hole.height, image.width, rest, 0, hole.top, image.width, rest);
      }
      return canvas.getImageData(0, 0, width, height);
    };
    const [left, right] = [read(one, { top: 0, height: 0 }), read(two, gap)];
    const out = document.createElement("canvas");
    out.width = width * 3 + 32;
    out.height = height;
    const pen = out.getContext("2d")!;
    const diff = new ImageData(width, height);
    let count = 0;
    for (let i = 0; i < left.data.length; i += 4) {
      const far = Math.max(...[0, 1, 2].map((k) => Math.abs(left.data[i + k]! - right.data[i + k]!)));
      if (far > 24) count += 1;
      diff.data.set([255, 255 - far, 255 - far, 255], i);
    }
    pen.putImageData(left, 0, 0);
    pen.putImageData(right, width + 16, 0);
    pen.putImageData(diff, width * 2 + 32, 0);
    return { share: count / (width * height), picture: out.toDataURL("image/png").split(",")[1]! };
  }, [theirs.toString("base64"), ours.toString("base64"), cut] as const);
  return { share: result.share, picture: Buffer.from(result.picture, "base64") };
}

function differences(theirs: Shape, ours: Shape): { move: string; looks: string } {
  const mine = new Map(ours.items.map((item) => [item.key, item.y > ours.extraTop ? { ...item, y: item.y - ours.extraHeight } : item]));
  let far = 0;
  let where = "";
  const looks: string[] = [];
  for (const item of theirs.items) {
    const own = mine.get(item.key);
    if (own === undefined) {
      looks.push(`no "${item.key}"`);
      continue;
    }
    mine.delete(item.key);
    // A text field is as wide as its line, so only its start is compared.
    const move = Math.max(Math.abs(own.x - item.x), Math.abs(own.y + own.h / 2 - item.y - item.h / 2));
    if (move > far) [far, where] = [move, item.key];
    if (own.color !== item.color) looks.push(`${item.key}: ${item.color} → ${own.color}`);
    if (own.weight !== item.weight && !item.key.startsWith("icon") && !item.key.startsWith("button")) looks.push(`${item.key}: weight ${item.weight} → ${own.weight}`);
  }
  for (const key of mine.keys()) looks.push(`also "${key}"`);
  for (const edge of ["background", "radius", "shadow"] as const) {
    if (theirs[edge] !== ours[edge]) looks.push(`${edge}: ${theirs[edge]} → ${ours[edge]}`);
  }
  return { move: far <= TOLERANCE_PX ? "0" : `${far.toFixed(1)} (${where})`, looks: looks.join("; ") || "same" };
}

async function compareTheme(browser: Browser, theme: "light" | "dark", folder: string, from: number, to: number): Promise<string> {
  const here = import.meta.dirname;
  const open = (width: number, height: number) => browser.newPage({ viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce" });
  const [original, tool] = [await open(1280, 800), await open(100, 100)];
  const live = { desktop: await open(DESKTOP.width, DESKTOP.height), phone: await open(PHONE.width, PHONE.height) };
  await live.phone.addInitScript(() => {
    const real = window.matchMedia.bind(window);
    window.matchMedia = (query) => (query.includes("coarse") ? ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList) : real(query));
  });
  const used = new Set<Page>();
  let table = "";
  for (const [i, one] of [...CASES.entries()].slice(from, to)) {
    const page = one.phone ? live.phone : live.desktop;
    await original.goto(pathToFileURL(resolve(here, `../screens/${one.screen}.html`)).href);
    await original.evaluate((dark) => {
      document.body.classList.toggle("lt", !dark);
      document.body.classList.toggle("dk", dark);
      document.documentElement.style.colorScheme = dark ? "dark" : "light";
    }, theme === "dark");
    // A page where nothing was opened yet serves the next part as well.
    if (used.has(page) || page.url() === "about:blank") await page.goto(pathToFileURL(resolve(here, "dist/index.html")).href);
    used.delete(page);
    if (one.open) used.add(page);
    if (one.open) await page.locator(one.open).click();
    if (one.then) await page.locator(one.then).click();
    if (one.type) {
      await page.locator("input:focus").waitFor();
      await page.keyboard.type(one.type);
    }
    // Focus rings and hover fills belong to the pointer, not to the part.
    await (one.hover ? page.locator(one.hover).hover() : page.mouse.move(0, 0));
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.waitForTimeout(150);
    const [theirs, ours] = [await part(original, one.theirs), await part(page, one.ours)];
    if (one.fill) await ours.evaluate((element, height) => { element.parentElement!.style.height = `${height}px`; }, await theirs.evaluate((element) => element.getBoundingClientRect().height));
    await ontoPixels(original, theirs, { width: 1280, height: 800 });
    await ontoPixels(page, ours, one.phone ? PHONE : DESKTOP);
    const [a, b] = [await theirs.evaluate(shapeOf, null), await ours.evaluate(shapeOf, one.extra ?? null)];
    const cut = Number.isFinite(b.extraTop) ? { top: Math.round(b.extraTop), height: Math.round(b.extraHeight) } : { top: 0, height: 0 };
    const { share, picture } = await overlay(tool, await theirs.screenshot(), await ours.screenshot(), cut);
    writeFileSync(join(folder, `${String(i + 1).padStart(2, "0")}-${theme}-${one.name.replaceAll(/[^\p{L}\p{N}]+/gu, "-")}.png`), picture);
    const { move, looks } = differences(a, b);
    const size = [b.width - a.width, b.height - b.extraHeight - a.height].map((value) => value.toFixed(1).replace(/^-?0\.0$/, "0")).join(" × ");
    table += `| ${one.name} | ${one.screen} | ${size} | ${move} | ${looks} | ${(share * 100).toFixed(2)}% |\n`;
  }
  return table;
}

const folder = process.argv[2];
if (folder === undefined) throw new Error("Name a folder for the pictures");
mkdirSync(folder, { recursive: true });
// Colored text edges depend on how the browser layers a page, so both sides draw gray ones on whole pixels.
const browser = await chromium.launch({ args: ["--disable-lcd-text", "--disable-font-subpixel-positioning"] });
try {
  const middle = Math.ceil(CASES.length / 2);
  const tables = await Promise.all((["light", "dark"] as const).map(async (theme) => {
    const halves = await Promise.all([compareTheme(browser, theme, folder, 0, middle), compareTheme(browser, theme, folder, middle, CASES.length)]);
    return `## ${theme}\n\n${HEADING}${halves.join("")}`;
  }));
  writeFileSync(join(folder, "table.md"), tables.join("\n"));
  process.stdout.write(tables.join("\n"));
} finally {
  await browser.close();
}
