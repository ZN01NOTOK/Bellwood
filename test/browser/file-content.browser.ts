import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, it } from "node:test";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { chromium, type Browser } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { UI_SCALES, UI_SCALE_ROOT_PX } from "../../src/shared/ui-tokens.ts";

let browser: Browser;
let vite: ViteDevServer;
let origin: string;

before(async () => {
  vite = await createServer({
    configFile: false, root: resolve(import.meta.dirname, "../../src/web"), plugins: [react(), tailwindcss()], logLevel: "error",
    cacheDir: mkdtempSync(join(tmpdir(), "file-content-vite-")), server: { host: "127.0.0.1", port: 0 },
  });
  await vite.listen();
  origin = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}`;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await vite?.close();
});

interface ScrollBox {
  scrollTop: number;
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}

interface WindowStyles {
  getComputedStyle(node: unknown): { fontSize: string; backgroundColor: string; maskImage: string };
}

for (const theme of ["light", "dark"]) {
  for (const scale of UI_SCALES) {
    void it(`keeps native previews and a sticky, opaque table at ${theme} ${scale}`, async t => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
      t.after(() => page.close());
      await page.goto(`${origin}/bench/file-content.html?theme=${theme}&scale=${scale}`, { waitUntil: "domcontentloaded" });
      const frame = page.locator('iframe[title="report.html"]');
      await frame.contentFrame().getByText("Refund settled").waitFor();
      assert.equal(await frame.getAttribute("sandbox"), "allow-scripts");
      assert.equal(await frame.getAttribute("allow"), null);
      assert.equal(await page.locator('iframe[title="report.pdf"]').getAttribute("sandbox"), null);
      for (const tag of ["video", "audio"]) {
        const player = page.locator(tag);
        await player.waitFor();
        assert.ok(await player.evaluate(node => (node as unknown as { controls: boolean }).controls));
        assert.equal(await player.getAttribute("autoplay"), null);
      }
      const table = page.locator(".t-csv");
      const head = table.locator("th").first();
      const top = (await head.boundingBox())!.y;
      const style = await head.evaluate(node => {
        const { backgroundColor, fontSize } = (globalThis as unknown as WindowStyles).getComputedStyle(node);
        return { backgroundColor, fontSize };
      });
      assert.equal(style.backgroundColor, theme === "light" ? "rgb(255, 255, 255)" : "rgb(31, 31, 31)");
      assert.ok(Math.abs(parseFloat(style.fontSize) - UI_SCALE_ROOT_PX[scale] * 0.9375) < 0.01);
      assert.ok(await table.evaluate(node => {
        const box = node as unknown as ScrollBox;
        box.scrollTop = 500;
        box.scrollLeft = 60;
        return box.scrollTop > 0 && box.scrollLeft > 0;
      }));
      assert.ok(Math.abs((await head.boundingBox())!.y - top) < 1);
      // The rows fade at the bottom and never at the top, where the headings stay.
      const mask = () => table.evaluate(node => (globalThis as unknown as WindowStyles).getComputedStyle(node).maskImage);
      assert.match(await mask(), /^linear-gradient\(rgba\(0, 0, 0, 0\), rgb\(0, 0, 0\) 0(?:px|%)?, /);
      assert.ok(await page.locator("main").evaluate(node => {
        const box = node as unknown as ScrollBox;
        return box.scrollWidth <= box.clientWidth;
      }));
      if (process.env.FILE_SHOTS) {
        mkdirSync(process.env.FILE_SHOTS, { recursive: true });
        for (const panel of await page.locator(".t-panel").all()) {
          const name = await panel.getAttribute("aria-label");
          await panel.screenshot({ path: join(process.env.FILE_SHOTS, `${theme}-${scale}-${name}.png`) });
        }
      }
    });
  }
}
