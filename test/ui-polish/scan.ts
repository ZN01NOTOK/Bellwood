import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { chromium, type Browser, type Page } from "playwright";
import { resolveShortTempRoot } from "../blind-walkthrough/isolated-app.ts";
import { openScreen, signIn, startBackend, type Backend } from "./capture.ts";
import { assertIsolated, realPathOf } from "./isolation.ts";
import { applyPatch } from "./patches.ts";
import { DEVICE_SCALE_FACTOR, SHOT_LOCALE, SHOT_PARALLEL, SHOT_TIMEZONE, VIEWPORTS } from "./limits.ts";
import { probe, type Result } from "./scan-probe.ts";
import { measureScene } from "./scan-scenes.ts";
import { scanPlan, screens, type Job } from "./scan-spec.ts";
import { SCREEN_INVENTORY } from "./screens.ts";

type Injection = (page: Page, job: Job) => Promise<void>;

async function sample(browser: Browser, backend: Backend, job: Job, dir: string, inject?: Injection): Promise<Result> {
  const { id, theme, scale, viewport, touch } = job;
  const result: Result = { ...job, states: {}, issues: [] };
  const { width, height } = VIEWPORTS[viewport];
  const page = await browser.newPage({
    viewport: { width, height }, deviceScaleFactor: DEVICE_SCALE_FACTOR, hasTouch: touch,
    colorScheme: theme, reducedMotion: "reduce", locale: SHOT_LOCALE, timezoneId: SHOT_TIMEZONE, serviceWorkers: "block",
  });
  page.setDefaultTimeout(3500);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const p = probe(page, result, dir);
  try {
    if (id === "settings") {
      await applyPatch(page, "resources-attention");
      // Headless Chromium denies notifications even with context permissions.
      await page.addInitScript(() => {
        Object.defineProperty(globalThis, "Notification", { value: class { static permission = "granted"; } });
      });
    }
    await openScreen(page, backend, screens[id], { "agent-hub.uiScale": scale });
    await page.locator("html").evaluate(async el => {
      const animations: { effect?: { getTiming(): { iterations: number } }; finished: Promise<unknown> }[] = el.getAnimations({ subtree: true });
      const settled = Promise.allSettled(animations.filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished));
      await Promise.race([settled, new Promise((_, reject) => el.ownerDocument.defaultView.setTimeout(() => reject(new Error("Animation did not settle")), 3500))]);
    });
    await inject?.(page, job);
    p.start("environment");
    const root = page.locator("html");
    const actual = await root.evaluate(el => {
      const win = el.ownerDocument.defaultView;
      return [el.dataset.uiTheme, el.dataset.uiScale, win.innerWidth, win.innerHeight, win.matchMedia("(pointer: coarse)").matches];
    });
    await p.check("Desktop", "coverage", actual.join("/"), [theme, scale, width, height, touch].join("/"));
    await p.check("Desktop shell", "coverage", await page.locator('[data-shell="desktop"]').first().isVisible(), true);
    await p.inspect("Root", root, { fontSize: p.spec.root + "px" });
    await measureScene(p, id);
    if (Object.keys(result.states).length === 1) await p.check(screens[id], "coverage", "environment only", "measured scene");
    for (const [state, controls] of Object.entries(result.states)) {
      if (!controls.length) await p.check(state, "coverage", "no samples", "measured controls");
    }
  } catch (error) {
    await p.check(screens[id], "coverage", stripVTControlCharacters(String(error)).slice(0, 600), "completed scene");
  } finally {
    for (const error of errors) await p.check(screens[id], "coverage", error, "no page errors");
    await page.close();
  }
  return result;
}

export function scanTempPrefix() {
  return join(resolveShortTempRoot({ envTmpDir: realPathOf(tmpdir()) }), "bellwood-scan-");
}

export async function runDesktopScan(browser: Browser, jobs: Job[], inject?: Injection): Promise<Result[]> {
  if (jobs.length === 0) throw new Error("No desktop scenarios");
  const prefix = scanTempPrefix();
  assertIsolated(prefix);
  const dir = mkdtempSync(prefix);
  const work = join(dir, "work");
  const scenario = jobs.some(j => screens[j.id] === "chat.markdown") ? "stress" : "standard";
  const results: Result[] = [];
  let backend: Backend | undefined;
  try {
    for (const job of jobs) {
      if (!SCREEN_INVENTORY.some(screen => screen.id === screens[job.id])) throw new Error("Missing screen " + job.id);
    }
    backend = await startBackend(scenario, resolve(import.meta.dirname, "../.."), work);
    backend.cookies = await signIn(browser, backend.daemon);
    let index = 0;
    const server = backend;
    const worker = async () => {
      while (index < jobs.length) {
        const i = index++;
        results[i] = await sample(browser, server, jobs[i]!, dir, inject);
      }
    };
    await Promise.all(Array.from({ length: Math.min(SHOT_PARALLEL, jobs.length) }, worker));
    if (results.filter(Boolean).length !== jobs.length) throw new Error("Incomplete desktop scan");
    return results;
  } finally {
    await backend?.stop();
    rmSync(results.some(result => result.issues.length) ? work : dir, { recursive: true, force: true });
  }
}

function summary(results: Result[]) {
  const lines: string[] = [];
  const passed = new Map<string, string[]>();
  for (const r of results) {
    const { width, height } = VIEWPORTS[r.viewport];
    const key = `${r.id} ${width}x${height} ${r.scale === "md" ? "Default" : "XL"} ${r.theme} ${r.touch ? "touch" : "mouse"}`;
    if (!r.issues.length) {
      const coverage = `${r.id} | ${Object.keys(r.states).slice(1).join(", ")} | ${[...new Set(Object.values(r.states).flat())].slice(1).join(", ")}`;
      const views = passed.get(coverage) ?? [];
      views.push(key.slice(r.id.length + 1));
      passed.set(coverage, views);
    }
    for (const issue of r.issues) {
      const status = issue.property === "coverage" ? "UNCOVERED" : "FAIL";
      lines.push(`${status} ${key} > ${issue.state} > ${issue.control}.${issue.property} = ${issue.actual}, expected ${issue.expected}\n  ${issue.screenshot ?? "Screenshot unavailable"}`);
    }
  }
  return [...Array.from(passed, ([label, views]) => `PASS ${label}\n  ${views.join(", ")}`), ...lines].join("\n");
}

export async function scan(only: string[] | undefined, full: boolean, json: boolean) {
  const start = Date.now();
  try {
    const jobs = scanPlan(only, full);
    const { build } = await import("vite");
    await build({ logLevel: "silent" });
    const browser = await chromium.launch();
    let results: Result[];
    try {
      results = await runDesktopScan(browser, jobs);
    } finally {
      await browser.close();
    }
    const failed = results.filter(result => result.issues.length).length;
    const durationMs = Date.now() - start;
    console.log(json ? JSON.stringify({ durationMs, failed, results }) : summary(results) + `\n${results.length} scenes, ${failed} failed, ${durationMs} ms`);
    return failed ? 1 : 0;
  } catch (error) {
    console.log(json ? JSON.stringify({ uncovered: String(error), results: [] }) : "UNCOVERED " + String(error));
    return 1;
  }
}
