import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import type { TerminalClientFrame, TerminalServerFrame } from "../../src/shared/terminal.ts";
import { launchIsolatedBellwood, resolveShortTempRoot, stopIsolatedBellwood, type IsolatedBellwoodHandle } from "../blind-walkthrough/isolated-app.ts";

const tempRoot = mkdtempSync(join(resolveShortTempRoot(), "term-"));
const socketPath = /\/api\/terminals\/[^/]+\/ws$/;
let app: IsolatedBellwoodHandle;
let browser: Browser;
let conversation: string;

before(async () => {
  app = await launchIsolatedBellwood({ tempRoot, appVendorMode: { kind: "fake" } });
  browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(app.loginUrl);
  const response = await page.request.post(app.origin + "/api/pms", {
    headers: { origin: app.origin },
    data: { name: "Terminal input", persona: "Test", folder: app.sampleProjectDir },
  });
  assert.equal(response.ok(), true, await response.text());
  const { pmId } = await response.json();
  conversation = app.origin + "/#/pm/" + pmId;
  await page.close();
});

after(async () => {
  try {
    await browser?.close();
    if (app) await stopIsolatedBellwood(app);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

async function openPage(hasTouch = false) {
  const page = await browser.newPage({ serviceWorkers: "block", hasTouch });
  page.setDefaultTimeout(5000);
  await page.goto(app.loginUrl);
  await page.goto(conversation);
  return page;
}

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function openSlowTerminal(page: Page) {
  const loaded = signal();
  await page.route(/\/TerminalSurface-[^/]+\.js$/, async (route) => {
    await loaded.promise;
    await route.continue();
  });
  await page.locator("[data-terminal-trigger]").click();
  await page.locator('[data-terminal-surface] textarea:focus').waitFor();
  return loaded.resolve;
}

void it("updates an open terminal when the system theme changes", async (t) => {
  const page = await openPage();
  t.after(() => page.close());
  await page.locator("[data-terminal-trigger]").click();
  const viewport = page.locator("[data-terminal-surface] .xterm-scrollable-element");
  await viewport.waitFor();
  const handle = await viewport.elementHandle();
  assert.ok(handle);
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.locator(`html[data-ui-theme="${colorScheme}"]`).waitFor();
    const color = colorScheme === "dark" ? "rgb(33, 33, 33)" : "rgb(255, 255, 255)";
    assert.ok((await handle.getAttribute("style"))?.includes(`background-color: ${color}`));
    assert.ok(await handle.isVisible());
  }
});

void it("keeps Clear and End as separate targets on touch tablets", async (t) => {
  const page = await openPage(true);
  t.after(() => page.close());
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.locator("[data-terminal-trigger]").tap();
  const pane = page.locator("[data-terminal-pane]");
  await pane.getByRole("button", { name: "End", exact: true }).waitFor();
  for (const name of ["Clear", "End", "Hide terminal"]) {
    const button = pane.getByRole("button", { name, exact: true });
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    assert.ok(box && box.width >= 44 && box.height >= 44, name);
    await button.tap({ trial: true, position: { x: box.width - 1, y: box.height / 2 } });
  }
});

void it("keeps chat editing in the composer when the terminal module arrives", async (t) => {
  const page = await openPage();
  t.after(() => page.close());
  let wire = "";
  await page.routeWebSocket(socketPath, (socket) => {
    const upstream = socket.connectToServer();
    socket.onMessage((raw) => {
      const frame = JSON.parse(String(raw)) as TerminalClientFrame;
      if (frame.type === "input") wire += frame.data;
      upstream.send(raw);
    });
  });
  const load = await openSlowTerminal(page);
  const chat = page.getByRole("textbox", { name: "Message", exact: true }).last();
  await chat.click();
  await page.keyboard.type("chat ");
  load();
  await page.getByRole("button", { name: "End", exact: true }).waitFor();
  await page.keyboard.type("draft");
  assert.deepEqual({ draft: await chat.inputValue(), wire }, { draft: "chat draft", wire: "" });
});

void it("preserves clipboard boundaries across module loading and the ready frame until Enter", { timeout: 20000 }, async (t) => {
  const warm = await openPage();
  t.after(() => warm.isClosed() ? undefined : warm.close());
  const prompt = signal();
  await warm.routeWebSocket(socketPath, (socket) => {
    const upstream = socket.connectToServer();
    let startup = "";
    upstream.onMessage((raw) => {
      const frame = JSON.parse(String(raw)) as TerminalServerFrame;
      startup += frame.type === "ready" ? frame.replay : frame.type === "output" ? frame.data : "";
      if (startup.includes("\x1b[?2004h")) prompt.resolve();
      socket.send(raw);
    });
  });
  await warm.locator("[data-terminal-trigger]").click();
  await prompt.promise;
  await warm.close();

  const page = await openPage();
  t.after(() => page.close());
  let wire = "";
  let output = "";
  const handshake = signal();
  const echo = signal();
  const executed = signal();
  const cwdLine = realpathSync(app.sampleProjectDir) + "\r\n";
  await page.routeWebSocket(socketPath, (socket) => {
    const upstream = socket.connectToServer();
    upstream.onMessage(async (raw) => {
      const frame = JSON.parse(String(raw)) as TerminalServerFrame;
      if (frame.type === "output") {
        output += frame.data;
        if (output.includes("界")) echo.resolve();
        if (output.split(cwdLine).length === 3) executed.resolve();
      }
      await handshake.promise;
      socket.send(raw);
    });
    socket.onMessage((raw) => {
      const frame = JSON.parse(String(raw)) as TerminalClientFrame;
      if (frame.type === "input") wire += frame.data;
      upstream.send(raw);
    });
  });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const paste = async (value: string) => {
    await page.evaluate((text) => {
      const { clipboard } = navigator as unknown as { clipboard: { writeText(value: string): Promise<void> } };
      return clipboard.writeText(text);
    }, value);
    await page.keyboard.press(process.platform === "darwin" ? "Meta+v" : "Control+Shift+v");
  };
  const load = await openSlowTerminal(page);
  await page.keyboard.type("p");
  await paste("wd\n");
  load();
  await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
  await page.keyboard.type("p");
  await paste("wd\n");
  await page.keyboard.insertText("#界");
  assert.equal(wire, "");
  handshake.resolve();
  await echo.promise;
  assert.equal(wire, "p\x1b[200~wd\r\x1b[201~p\x1b[200~wd\r\x1b[201~#界");
  assert.ok(!output.includes(cwdLine));
  await page.keyboard.press("Enter");
  await executed.promise;
  await page.getByRole("button", { name: "End", exact: true }).click();
});
