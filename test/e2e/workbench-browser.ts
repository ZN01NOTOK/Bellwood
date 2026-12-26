import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "playwright";
import type { UiScale } from "../../src/shared/ui-tokens.ts";
import { Client, makeEnv, type E2eEnv, type RunningDaemon, type StartVendors } from "./harness.ts";

export type WorkbenchEngine = "chromium" | "webkit";
export type BuildWebMode = "if-missing" | "always" | "never";

export interface StartWorkbenchOptions {
  buildWeb?: BuildWebMode;
  engine?: WorkbenchEngine;
  vendors?: StartVendors;
  env?: Record<string, string>;
  seed?: (ctx: { home: string; dir: string; env: E2eEnv }) => Promise<void> | void;
}

export interface OpenWorkbenchPageOptions {
  hash?: string;
  viewport?: { width: number; height: number };
  deviceScaleFactor?: number;
  uiScale?: UiScale;
  paneWidths?: Partial<{ list: number; panel: number }>;
  localStorage?: Record<string, string>;
  timeoutMs?: number;
}

export interface DesktopShotSpec extends OpenWorkbenchPageOptions {
  name: string;
  prepare?: (page: Page) => Promise<void> | void;
  selector?: string;
  fullPage?: boolean;
}

export interface CapturedDesktopShot {
  name: string;
  path: string;
  viewport: { width: number; height: number };
}

export interface WorkbenchHandle {
  env: E2eEnv;
  daemon: RunningDaemon;
  client: Client;
  origin: string;
  browser: Browser;
  openPage(options?: OpenWorkbenchPageOptions): Promise<Page>;
  captureDesktopShots(shots: readonly DesktopShotSpec[], outDir: string): Promise<CapturedDesktopShot[]>;
  errors: string[];
  close(): Promise<void>;
}

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const WEB_INDEX = join(REPO_ROOT, "dist", "web", "index.html");
const VITE_BIN = join(REPO_ROOT, "node_modules", "vite", "bin", "vite.js");
const DEFAULT_DESKTOP_VIEWPORT = { width: 1440, height: 900 } as const;
const DEFAULT_DEVICE_SCALE_FACTOR = 2;
const DEFAULT_READY_TIMEOUT_MS = 15_000;
const WORKBENCH_READY_SELECTOR = 'nav[aria-label="Projects"], button[aria-label="Open projects"]';
// Local copies: src/web/ui-scale.ts and src/web/pane-widths.ts require the DOM lib excluded from tsconfig.json.
const UI_SCALE_KEY = "agent-hub.uiScale";
const PANE_WIDTHS_KEY = "agent-hub.paneWidths";

function ensureWebBuilt(mode: BuildWebMode): void {
  if (mode === "never") return;
  if (mode === "if-missing" && existsSync(WEB_INDEX)) return;
  const build = spawnSync(process.execPath, [VITE_BIN, "build", "--logLevel", "error"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  if (build.error) throw build.error;
  if (build.status !== 0) {
    throw new Error(`Web build failed (exit ${build.status}): ${build.stderr || build.stdout}`);
  }
}

export function authCookieForContext(origin: string, cookieHeader: string): {
  name: string;
  value: string;
  url: string;
  httpOnly: true;
  sameSite: "Lax";
} {
  const eq = cookieHeader.indexOf("=");
  if (eq <= 0) throw new Error(`Invalid auth cookie header: ${cookieHeader}`);
  return {
    name: cookieHeader.slice(0, eq),
    value: cookieHeader.slice(eq + 1),
    url: `${origin}/`,
    httpOnly: true,
    sameSite: "Lax",
  };
}

export function normalizeHashUrl(origin: string, hash?: string): string {
  if (!hash) return `${origin}/`;
  return hash.startsWith("#") ? `${origin}/${hash}` : `${origin}/#${hash}`;
}

export function buildInitStorage(options?: OpenWorkbenchPageOptions): Record<string, string> {
  const storage: Record<string, string> = { ...(options?.localStorage ?? {}) };
  if (options?.uiScale !== undefined) storage[UI_SCALE_KEY] = options.uiScale;
  if (options?.paneWidths !== undefined) storage[PANE_WIDTHS_KEY] = JSON.stringify(options.paneWidths);
  return storage;
}

async function waitForFontsReady(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const doc = (globalThis as unknown as { document?: { fonts?: { ready?: Promise<unknown> } } }).document;
    if (doc?.fonts?.ready) await doc.fonts.ready;
  });
}

async function waitForWorkbenchReady(page: Page, timeoutMs: number): Promise<void> {
  await page.locator(WORKBENCH_READY_SELECTOR).first().waitFor({ state: "visible", timeout: timeoutMs });
  await waitForFontsReady(page);
}

/**
 * Starts an isolated Bellwood daemon and a headless Playwright browser with a reusable authenticated session.
 * Playwright is imported lazily here so backend-only e2e tests pay no import cost and $TMPDIR scripts resolve repo node_modules.
 */
export async function startWorkbench(options: StartWorkbenchOptions = {}): Promise<WorkbenchHandle> {
  ensureWebBuilt(options.buildWeb ?? "if-missing");
  const env = makeEnv({ isolateUserHome: true });
  let browser: Browser | undefined;
  let closePromise: Promise<void> | undefined;

  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      try {
        await browser?.close();
      } finally {
        await env.cleanup();
      }
    })();
    return closePromise;
  };

  try {
    if (options.seed) await options.seed({ home: env.home, dir: env.dir, env });
    const daemon = await env.start({ vendors: options.vendors, env: options.env });
    const client = await Client.login(daemon);
    const origin = client.base;
    const authCookie = authCookieForContext(origin, client.cookie);
    const engine = options.engine ?? "chromium";
    const playwright = await import("playwright");
    browser = await playwright[engine].launch({ headless: true });
    const activeBrowser = browser;
    const errors: string[] = [];

    const openPage = async (pageOptions: OpenWorkbenchPageOptions = {}): Promise<Page> => {
      const viewport = pageOptions.viewport ?? DEFAULT_DESKTOP_VIEWPORT;
      const deviceScaleFactor = pageOptions.deviceScaleFactor ?? DEFAULT_DEVICE_SCALE_FACTOR;
      const timeoutMs = pageOptions.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
      const context = await activeBrowser.newContext({
        viewport,
        deviceScaleFactor,
        locale: "en-US",
        colorScheme: "light",
      });
      try {
        await context.addCookies([authCookie]);
        const storage = buildInitStorage(pageOptions);
        if (Object.keys(storage).length > 0) {
          await context.addInitScript((items: Record<string, string>) => {
            const g = globalThis as unknown as {
              localStorage: { setItem(k: string, v: string): void };
              sessionStorage: { getItem(k: string): string | null; setItem(k: string, v: string): void };
            };
            if (g.sessionStorage.getItem("bellwood-harness:seeded") === "1") return;
            g.sessionStorage.setItem("bellwood-harness:seeded", "1");
            for (const [k, v] of Object.entries(items)) g.localStorage.setItem(k, v);
          }, storage);
        }
        const page = await context.newPage();
        page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
        page.on("console", (msg) => {
          if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
        });
        await page.goto(normalizeHashUrl(origin, pageOptions.hash), { waitUntil: "domcontentloaded", timeout: timeoutMs });
        await waitForWorkbenchReady(page, timeoutMs);
        return page;
      } catch (error) {
        await context.close().catch(() => {});
        throw error;
      }
    };

    const captureDesktopShots = async (
      shots: readonly DesktopShotSpec[],
      outDir: string,
    ): Promise<CapturedDesktopShot[]> => {
      mkdirSync(outDir, { recursive: true });
      const results: CapturedDesktopShot[] = [];
      for (const shot of shots) {
        const viewport = shot.viewport ?? DEFAULT_DESKTOP_VIEWPORT;
        const page = await openPage(shot);
        try {
          if (shot.prepare) {
            await shot.prepare(page);
            await waitForFontsReady(page);
          }
          const fileName = shot.name.endsWith(".png") ? shot.name : `${shot.name}.png`;
          const filePath = join(outDir, fileName);
          mkdirSync(dirname(filePath), { recursive: true });
          if (shot.selector !== undefined) {
            const target = page.locator(shot.selector).first();
            await target.waitFor({ state: "visible", timeout: shot.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS });
            await target.screenshot({ path: filePath, animations: "disabled", caret: "hide", scale: "device" });
          } else {
            await page.screenshot({
              path: filePath,
              fullPage: shot.fullPage ?? false,
              animations: "disabled",
              caret: "hide",
              scale: "device",
            });
          }
          results.push({ name: shot.name, path: filePath, viewport });
        } finally {
          await page.context().close();
        }
      }
      return results;
    };

    return { env, daemon, client, origin, browser: activeBrowser, openPage, captureDesktopShots, errors, close };
  } catch (error) {
    await close();
    throw error;
  }
}
