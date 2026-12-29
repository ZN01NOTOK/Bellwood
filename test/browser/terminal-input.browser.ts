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
let shellConversation: string;

async function createConversation(page: Page, name: string, folder?: string) {
  const response = await page.request.post(app.origin + "/api/pms", {
    headers: { origin: app.origin },
    data: { name, persona: "Test", folder },
  });
  assert.equal(response.ok(), true, await response.text());
  const { conversationId } = await response.json();
  return app.origin + "/#/c/" + conversationId;
}

before(async () => {
  app = await launchIsolatedBellwood({ tempRoot, appVendorMode: { kind: "fake" } });
  browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(app.loginUrl);
  conversation = await createConversation(page, "Terminal input", app.sampleProjectDir);
  // Folder cleanup can fail on unrelated non-dumpable host processes even after the shell exits.
  shellConversation = await createConversation(page, "Shell lifecycle");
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

async function openPage(hasTouch = false, target = conversation) {
  const page = await browser.newPage({ serviceWorkers: "block", hasTouch });
  page.setDefaultTimeout(5000);
  await page.goto(app.loginUrl);
  await page.goto(target);
  return page;
}

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function openSlowTerminal(page: Page) {
  const loaded = signal();
  await page.route(/\/terminal-screen-[^/]+\.js$/, async (route) => {
    await loaded.promise;
    await route.continue();
  });
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await page.locator('[data-terminal-surface] textarea.t-terminal-input:focus').waitFor();
  return loaded.resolve;
}

void it("updates an open terminal when the system theme changes", async (t) => {
  const page = await openPage();
  t.after(() => page.close());
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  const viewport = page.locator("[data-terminal-surface] .xterm-scrollable-element");
  await viewport.waitFor();
  const handle = await viewport.elementHandle();
  assert.ok(handle);
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.locator(`html[data-ui-theme="${colorScheme}"]`).waitFor();
    const color = colorScheme === "dark" ? "rgb(25, 25, 25)" : "rgb(255, 255, 255)";
    assert.ok((await handle.getAttribute("style"))?.includes(`background-color: ${color}`));
    assert.ok(await handle.isVisible());
  }
});

void it("keeps Clear and End as separate targets on touch tablets", async (t) => {
  const page = await openPage(true);
  t.after(() => page.close());
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.getByRole("button", { name: "Terminal", exact: true }).tap();
  const pane = page.locator("#panel:has([data-terminal-surface])");
  await pane.locator('button[aria-label="End terminal"]:enabled').waitFor();
  const failures: Record<string, string[]> = {};
  for (const name of ["Clear terminal", "End terminal", "Hide side panel", "All tabs", "Close Terminal"]) {
    const button = pane.getByRole("button", { name, exact: true });
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    assert.ok(box);
    await button.tap({ trial: true, position: { x: box.width - 1, y: box.height / 2 } });
    const misses = await button.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const missed: string[] = [];
      for (const dx of [-21.5, 0, 21.5]) for (const dy of [-21.5, 0, 21.5]) {
        const hit = el.ownerDocument.elementFromPoint(rect.x + rect.width / 2 + dx, rect.y + rect.height / 2 + dy);
        if (!el.contains(hit)) missed.push([dx, dy, hit?.getAttribute("aria-label") ?? hit?.className ?? hit?.tagName].join("/"));
      }
      return missed;
    });
    if (misses.length) failures[name] = misses;
  }
  assert.deepEqual(failures, {}, "Each action must own a 44px touch target");
  const tab = await pane.getByRole("tab", { name: "Terminal", exact: true }).boundingBox();
  const close = await pane.getByRole("button", { name: "Close Terminal", exact: true }).boundingBox();
  assert.ok(tab && close && tab.width >= 44 && tab.height >= 44 && tab.x + tab.width <= close.x);
  const taps = await pane.evaluateHandle(el => {
    const names: string[] = [];
    el.addEventListener("click", (event: { target: typeof el; stopPropagation(): void }) => {
      event.stopPropagation();
      names.push(event.target.closest("button")?.getAttribute("aria-label") ?? "miss");
    }, true);
    return names;
  });
  const edges = [["Clear terminal", -21], ["Clear terminal", 21], ["End terminal", -21], ["End terminal", 21],
    ["Hide side panel", -21], ["Hide side panel", -21, 21], ["Hide side panel", 0, 21],
    ["Close Terminal", -11], ["Close Terminal", 11]] as const;
  for (const [name, dx, dy = 0] of edges) {
    const box = await pane.getByRole("button", { name, exact: true }).boundingBox();
    assert.ok(box);
    await page.touchscreen.tap(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy);
  }
  assert.deepEqual(await taps.jsonValue(), edges.map(([name]) => name));
});

void it("reconnects to the same shell after hiding and closing its tab until End is tapped", async t => {
  const page = await openPage(true, shellConversation);
  t.after(() => page.close());
  await page.setViewportSize({ width: 1024, height: 768 });
  const sockets: string[] = [];
  const endings: string[] = [];
  page.on("websocket", ws => {
    if (socketPath.test(ws.url())) sockets.push(new URL(ws.url()).pathname);
  });
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "DELETE" && path.startsWith("/api/terminals/")) endings.push(path);
  });
  const tap = (name: string) => page.getByRole("button", { name, exact: true }).tap();
  const ready = page.locator('button[aria-label="End terminal"]:enabled');
  await tap("Terminal");
  await ready.waitFor();
  assert.equal(sockets.length, 1);
  await tap("Clear terminal");
  await tap("Hide side panel");
  await tap("Show side panel");
  await ready.waitFor();
  await tap("Close Terminal");
  await page.getByRole("tab", { name: "Work", selected: true }).waitFor();
  assert.equal(await page.getByRole("tab", { name: "Terminal" }).count(), 0);
  await tap("Terminal");
  await ready.waitFor();
  assert.deepEqual(sockets, Array(3).fill(sockets[0]));
  assert.deepEqual(endings, []);
  const path = sockets[0]!.slice(0, -3);
  const [ended] = await Promise.all([
    page.waitForResponse(r => r.request().method() === "DELETE" && new URL(r.url()).pathname === path),
    tap("End terminal"),
  ]);
  assert.equal(ended.status(), 204);
  await page.getByRole("button", { name: "Restart" }).waitFor();
  assert.deepEqual(endings, [path]);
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
  const chat = page.getByRole("textbox", { name: "Message", exact: true });
  await chat.click();
  await page.keyboard.type("chat ");
  load();
  await page.locator('button[aria-label="End terminal"]:enabled').waitFor();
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
  await warm.getByRole("button", { name: "Terminal", exact: true }).click();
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
  await page.getByRole("button", { name: "End terminal", exact: true }).click();
});
