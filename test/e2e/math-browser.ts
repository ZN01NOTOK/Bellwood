// Formulas in a real browser, everywhere a person reads them. MATH_SHOTS=<folder> keeps the pictures.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { seedScenario, workerReport } from "../ui-polish/seed.ts";
import { startSideChatServer } from "./side-chat-server.ts";

const TEXT = [
  "质能方程 $E=mc^2$，以及 \\(\\alpha_i + \\beta_j\\)，中文紧贴的$\\sigma^2$也要认。",
  "独立公式：\n$$\n\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}\n$$",
  "\\[\n\\hat\\theta = \\arg\\max_\\theta \\sum_{i=1}^{n} \\log p(x_i \\mid \\theta)\n\\]",
  "一行写完的 $$\\frac{\\partial L}{\\partial w} = \\frac{1}{n}\\sum_i (\\hat y_i - y_i)x_i$$ 和 \\[ A = \\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix} \\]，再接着写。",
  "| 量 | 公式 |\n| --- | --- |\n| 方差 | $\\sigma^2 = \\frac{1}{n}\\sum(x_i-\\mu)^2$ |",
  "1. 第一步取 $f(x)=x^2$\n2. 第二步得\n   $$\n   f'(x) = 2x\n   $$",
  "很宽的一行：\n\\[ " + Array.from({ length: 24 }, (_, i) => `a_{${i}} x^{${i}}`).join(" + ") + " = 0 \\]",
  "写错的 \\(\\frac{1\\) 显示原文。",
  `断不开的 $\\frac{${"a + b + c + d + ".repeat(12)}e}{2}$ 也不撑宽页面。`,
  "字少但很宽：$\\text{样本量足够大且方差有限时近似服从正态分}$ 和 $\\rule{60em}{1em}$ 完。",
].join("\n\n");
const PLAIN = [
  "套餐从 $5 涨到 $10，年付 $99.99 和 $199 两档。Between $20,000 and $30,000 per year.",
  "变量 $HOME 和 $PATH 都要设，echo $USER:$SHELL 也一样。行内代码 `$HOME/$x$` 和 `\\(re\\)` 不动。",
  "```bash\nexport A=$B; echo \"$$\" \\[ -f x \\]\n```",
].join("\n\n");
const FORMULAS = 14;
const QUESTION = "`$x$` 用哪个，$L_1$ 还是 \\(L_2\\)？";
const ANSWERS = ["$L_1$ 范数", "\\(L_2\\) 范数", "预算 $5"];
const PRICE = "Budget $5 per user";
const AFTER_QUOTE = "引用后的文字照常显示";
const LIVE = `$z_0$ 起步，Use $HOME$PATH then。\n\n> \`\`\`sh\n> $$\n> \`\`\`\n\n${AFTER_QUOTE}。${PRICE}/month 起。\n\n- 步骤\n\n  \`\`\`sh\n  make\n    \`\`\`\n\n$$\nx = \\frac{1}{2}\n+ y\n$$\n\n所以 $z^2$ 成立，根是 $x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$，后面还有一句话。`;

interface PageGlobals {
  document: { documentElement: { scrollWidth: number; clientWidth: number } };
  __bad: string[];
}

let browser: Browser;
let server: Awaited<ReturnType<typeof startSideChatServer>>;
let dir = "";
let ids: Record<string, number> = {};
const shots = process.env.MATH_SHOTS ? resolve(process.env.MATH_SHOTS) : null;

before(async () => {
  if (shots) mkdirSync(shots, { recursive: true });
  dir = mkdtempSync(join(tmpdir(), "math-browser-"));
  const home = join(dir, "home");
  ({ ids } = await seedScenario({ home, projectsDir: join(dir, "projects"), scenario(s) {
    const folder = s.repo("lab");
    writeFileSync(join(folder, "paper.md"), TEXT);
    const lab = s.pm("lab", "Lab", folder);
    s.turn(lab, "推导一下 $E=mc^2$", [TEXT]);
    s.turn(lab, "价格和变量", [PLAIN]);
    const worker = s.worker(lab, undefined, "推导损失", "推导损失", workerReport("做完了", "范数是 $\\|x\\|_p$", { body: TEXT }));
    s.ids.worker = worker.workerConversationId;
    s.settle();
    s.ledger.hubCall(lab.sessionId, "ask", { text: QUESTION, options: ANSWERS, recommended: ANSWERS[0]! });
    for (const [key, name] of [["live", "Live"], ["phone", "Phone"]] as const) {
      const live = s.pm(key, name);
      s.turn(live, "先打个招呼", ["在。"]);
      s.ids[`${key}Session`] = live.sessionId;
    }
    s.routerCommand("公式呢？", "answered", { intent: "answer", reply: TEXT, actions: [] });
  } }));
  server = await startSideChatServer(home);
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await server?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function open(t: TestContext, place: string, { isPhone = false, theme = "light" }: { isPhone?: boolean; theme?: "light" | "dark" } = {}): Promise<Page> {
  const context = await browser.newContext({
    viewport: isPhone ? { width: 390, height: 844 } : { width: 1440, height: 1900 },
    deviceScaleFactor: 2, hasTouch: isPhone, isMobile: isPhone, locale: "en-US", colorScheme: theme, serviceWorkers: "block",
  });
  t.after(() => context.close());
  context.setDefaultTimeout(8_000);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(server.loginUrl);
  await page.goto(`${server.origin}/#/${place}`);
  return page;
}

const keep = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`) }); };
const wide = (page: Page) => page.evaluate(() => {
  const { scrollWidth, clientWidth } = (globalThis as unknown as PageGlobals).document.documentElement;
  return scrollWidth - clientWidth;
});

/** Every formula of TEXT is drawn, the wrong one is not, and what is wide scrolls in its own box. */
async function checkText(page: Page, scope: string) {
  const formulas = page.locator(`${scope} [data-math]`);
  await formulas.nth(FORMULAS - 1).waitFor();
  const text = page.locator(scope).filter({ hasText: "很宽的一行" }).first();
  assert.ok((await text.textContent())!.includes("\\(\\frac{1\\) 显示原文"));
  assert.equal(await text.locator("[data-math=display]").count(), 2);
  assert.equal(await text.locator(".katex-error").count(), 0);
  const long = text.locator("[data-math=block]").last();
  const box = await long.evaluate((node) => ({ inner: (node as unknown as { scrollWidth: number }).scrollWidth, outer: (node as unknown as { clientWidth: number }).clientWidth }));
  assert.ok(box.inner > box.outer, `the long formula scrolls: ${JSON.stringify(box)}`);
  const cut = await text.locator("[data-math=inline] .katex-base").evaluateAll((nodes) => {
    interface El { textContent: string; scrollLeft: number; parentElement: El; getBoundingClientRect(): { right: number }; closest(selector: string): El }
    return (nodes as unknown as El[]).filter((node) => {
      const box = node.parentElement;
      box.scrollLeft = 1e6;
      const isCut = node.getBoundingClientRect().right > node.closest("p, td, li").getBoundingClientRect().right + 1;
      box.scrollLeft = 0;
      return isCut;
    }).map((node) => node.textContent);
  });
  assert.deepEqual(cut, [], "the end of every wide part can be reached");
  const loose = await text.locator("p").first().locator(".math-part").evaluateAll((nodes) => (nodes as unknown as { scrollWidth: number; clientWidth: number }[]).filter((node) => node.scrollWidth > node.clientWidth).length);
  assert.equal(loose, 0, "a formula that fits does not scroll");
  assert.ok(await wide(page) <= 0, "the page does not scroll sideways");
}

/** Notes each frame in which a person can see the source of a formula, or in which the price goes away. The desktop covers text that is on the page already but not due yet. */
const watch = (selector: string) => String.raw`(() => {
  const SOURCE = /\\frac|\\sqrt|\$[xz]/;
  const lastOf = (value) => Number.parseFloat(value.split(",").at(-1).trim().split(" ")[1]);
  const isSeen = (node) => {
    const range = document.createRange();
    range.setStart(node, node.data.search(SOURCE));
    range.setEnd(node, node.length);
    const { left, top } = range.getClientRects()[0];
    for (let el = node.parentElement; el; el = el.parentElement) {
      const { visibility, maskImage, maskPosition, maskSize } = el.style;
      if (visibility === "hidden") return false;
      if (!maskImage) continue;
      const box = el.getBoundingClientRect();
      const y = top - box.top + 2;
      const lineTop = lastOf(maskPosition);
      if (y < lineTop) return true;
      if (y > lineTop + lastOf(maskSize)) return false;
      const stops = [...maskImage.split("linear-gradient").at(-1).matchAll(/rgba?\(0, 0, 0(?:, ([\d.]+))?\) ([\d.]+)px/g)].filter(([, alpha = "1"]) => alpha > 0.05);
      return !stops.length || Number(stops.at(-1)[2]) > left - box.left + 2;
    }
    return true;
  };
  globalThis.__bad = [];
  let hadPrice = false;
  const look = () => {
    let hasPrice = false;
    let hasParagraph = false;
    for (const root of document.querySelectorAll(${JSON.stringify(selector)})) {
      hasPrice ||= root.textContent.includes(${JSON.stringify(PRICE)});
      hasParagraph ||= root.textContent.includes(${JSON.stringify(AFTER_QUOTE)});
      const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (texts.nextNode()) if (SOURCE.test(texts.currentNode.data) && isSeen(texts.currentNode)) __bad.push(root.textContent);
    }
    for (const el of document.querySelectorAll("[data-math]")) if (/[A-Z]/.test(el.ariaLabel)) __bad.push("drew " + el.ariaLabel);
    if (hadPrice && !hasPrice && hasParagraph) __bad.push("the price went away");
    hadPrice ||= hasPrice;
    requestAnimationFrame(look);
  };
  look();
})()`;

void describe("formulas", () => {
  void it("desktop chat and question, light and dark", async (t) => {
    for (const theme of ["light", "dark"] as const) {
      const page = await open(t, `c/${ids["c.lab"]}`, { theme });
      await checkText(page, ".t-prose");
      const money = page.locator(".t-prose").filter({ hasText: "套餐从 $5 涨到 $10" }).last();
      assert.equal(await money.locator("[data-math]").count(), 0);
      const question = page.getByRole("group", { name: "Question" });
      assert.equal(await question.locator("[data-math]").count(), 4);
      assert.ok((await question.locator(".t-question-text").textContent())!.startsWith("$x$ 用哪个"));
      assert.ok(await question.getByText("预算 $5").isVisible());
      await keep(page, `desktop-chat-${theme}`);
    }
  });

  void it("Worker report and Router", async (t) => {
    const worker = await open(t, `w/${ids.worker}`);
    await checkText(worker, ".t-prose");
    await keep(worker, "desktop-worker");
    const router = await open(t, "router");
    await checkText(router, ".t-prose");
    assert.ok(await router.locator(".t-question [data-math]").count() >= 4);
    await keep(router, "desktop-router");
  });

  void it("phone chat and question", async (t) => {
    const page = await open(t, `c/${ids["c.lab"]}`, { isPhone: true });
    await checkText(page, ".markdown");
    assert.equal(await page.locator("[data-ask-card] [data-math]").count(), 4);
    await keep(page, "phone-question");
    await page.locator("[data-math=display]").first().scrollIntoViewIfNeeded();
    await keep(page, "phone-chat");
  });

  void it("file preview", async (t) => {
    for (const isPhone of [false, true]) {
      const page = await open(t, `pm/${ids["pm.lab"]}/files`, { isPhone });
      await page.getByText("paper.md").first().click();
      await checkText(page, isPhone ? "[data-preview-markdown]" : ".t-panel .t-prose");
      await keep(page, `${isPhone ? "phone" : "desktop"}-file`);
    }
  });

  for (const isPhone of [false, true]) void it(`a reply that is being written never shows a part of a formula on the ${isPhone ? "phone" : "desktop"}`, async (t) => {
    const prose = isPhone ? ".markdown" : ".t-prose";
    const live = isPhone ? "phone" : "live";
    const page = await open(t, `c/${ids[`c.${live}`]}`, { isPhone });
    // The program that draws formulas comes a little late.
    await page.route(/katex.*\.js/, async (route) => { await new Promise((done) => setTimeout(done, 150)); await route.continue(); });
    await page.getByText("在。").waitFor();
    await page.evaluate(watch(prose));
    const sessionId = ids[`${live}Session`]!;
    const { messageId } = server.ledger.postUserMessage({ conversationId: ids[`c.${live}`]!, clientId: `${live}-1`, text: "推导" });
    const at = Date.now();
    server.ledger.applyDriverEvent(sessionId, { type: "message.delivered", messageIds: [messageId], at });
    server.ledger.applyDriverEvent(sessionId, { type: "message.processing", messageIds: [messageId], at });
    for (let i = 12; i < LIVE.length + 12; i += 12) {
      server.ledger.applyDriverEvent(sessionId, { type: "agent.text_delta", delta: LIVE.slice(i - 12, i), at: Date.now() });
      await page.waitForTimeout(40);
      // The formula after it has not come yet.
      if (LIVE.indexOf("make") < i && LIVE.indexOf("make") >= i - 12) await page.locator(prose, { hasText: AFTER_QUOTE }).first().waitFor();
    }
    server.ledger.applyDriverEvent(sessionId, { type: "agent.text", uuid: "live-text", text: LIVE, at: Date.now() });
    server.ledger.applyDriverEvent(sessionId, { type: "turn.ended", ok: true, interrupted: false, messageIds: [messageId], durationMs: 3_000, at: Date.now() });
    await page.locator(`${prose} [data-math=block]`).waitFor();
    await page.waitForTimeout(500);
    await keep(page, `${isPhone ? "phone" : "desktop"}-streaming`);
    await page.locator(".nc-playing").waitFor({ state: "detached", timeout: 20_000 });
    await page.locator(`${prose} [data-math]`).nth(3).waitFor();
    assert.equal(await page.locator(`${prose} [data-math]`).count(), 4);
    const bad = await page.evaluate(() => (globalThis as unknown as PageGlobals).__bad);
    assert.deepEqual([...new Set(bad)], []);
    await keep(page, `${isPhone ? "phone" : "desktop"}-streamed`);
  });
});
