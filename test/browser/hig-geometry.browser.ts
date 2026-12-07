import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, it } from "node:test";
import { chromium, type Browser } from "playwright";
import { runMachineChecks } from "../ui-polish/checks.ts";
import { inPage } from "../ui-polish/in-page-api.ts";
import {
  concentricRadiusHits,
  headerButtonUniformityHits,
  headerKeylineSyncHits,
  statusIconSyncHits,
  typeRoleComboHits,
} from "../ui-polish/structure-checks.ts";

const STYLES_CSS = readFileSync(resolve(import.meta.dirname, "../../src/web/styles.css"), "utf8").replace(
  /^@import\s+["']tailwindcss["'];\s*$/m,
  "",
);

let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
});

void it("reports zero HIG findings on compliant real DOM and catches all 5 violations on broken real DOM", async (t) => {
  const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
  const page = await context.newPage();
  t.after(() => context.close());

  const compliantHtml = `<!doctype html><html><head><style>
    html { font-size: 16px; font-family: system-ui, sans-serif; }
    body { margin: 0; background: #fff; color: #1c1917; }
    .work-panel { width: 400px; display: flex; flex-direction: column; }
    header { height: 44px; padding: 0 12px 0 20px; display: flex; align-items: center; justify-content: space-between; }
    h1 { margin: 0; font-size: 15px; font-weight: 600; line-height: 20px; }
    .actions { display: flex; gap: 4px; }
    .icon-btn { width: 32px; height: 32px; padding: 0; border: 0; background: transparent; display: inline-flex; align-items: center; justify-content: center; }
    .icon-btn svg { width: 16px; height: 16px; }
    .right-rail-scroll { padding: 0 20px 24px; }
    .card { border-radius: 12px; padding: 8px; background: #f8f6f2; }
    .inner-btn { border-radius: 4px; width: 32px; height: 32px; background: #fcd882; border: 0; }
    .row-label { font-size: 13.5px; font-weight: 400; line-height: 20px; margin: 0; }
  </style></head><body>
    <aside class="work-panel" aria-label="Work panel">
      <header>
        <h1>Worker</h1>
        <div class="actions">
          <button class="icon-btn" aria-label="More"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg></button>
          <button class="icon-btn" aria-label="Close"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg></button>
        </div>
        <span data-worker-id="7" data-worker-status-source="header"><svg class="work-status-icon" data-status="failed" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></span>
      </header>
      <div class="right-rail-scroll">
        <p class="row-label">Synced label</p>
        <div class="card">
          <button class="inner-btn" aria-label="Send"></button>
        </div>
        <div data-worker-id="7" data-worker-status-source="card"><svg class="work-status-icon" data-status="failed" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></div>
      </div>
    </aside>
  </body></html>`;

  await page.setContent(compliantHtml);
  const okSnap = await page.evaluate(inPage.collectHigGeometryInPage);
  assert.deepEqual(concentricRadiusHits(okSnap.radiiPairs), []);
  assert.deepEqual(headerKeylineSyncHits(okSnap.headerKeylines), []);
  assert.deepEqual(headerButtonUniformityHits(okSnap.headerGroups), []);
  assert.deepEqual(typeRoleComboHits(okSnap.typeSamples, okSnap.rootPx), []);
  assert.deepEqual(statusIconSyncHits(okSnap.statusSamples), []);
  assert.equal(okSnap.statusSamples.length, 2);

  const brokenHtml = `<!doctype html><html><head><style>
    html { font-size: 16px; font-family: system-ui, sans-serif; }
    body { margin: 0; background: #fff; color: #1c1917; }
    .work-panel { width: 400px; display: flex; flex-direction: column; }
    header { height: 44px; padding: 0 12px 0 26px; display: flex; align-items: center; justify-content: space-between; }
    h1 { margin: 0; font-size: 15px; font-weight: 500; line-height: 29px; }
    .actions { display: flex; gap: 4px; }
    .btn-a { width: 35px; height: 35px; padding: 0; border: 0; background: transparent; display: inline-flex; align-items: center; justify-content: center; }
    .btn-a svg { width: 16px; height: 16px; }
    .btn-b { width: 28px; height: 28px; padding: 0; border: 0; background: transparent; display: inline-flex; align-items: center; justify-content: center; }
    .btn-b svg { width: 24px; height: 24px; }
    .right-rail-scroll { padding: 0 20px 24px; }
    .card { border-radius: 12px; padding: 8px; background: #f8f6f2; }
    .inner-btn { border-radius: 8px; width: 32px; height: 32px; background: #fcd882; border: 0; }
  </style></head><body>
    <aside class="work-panel" aria-label="Work panel">
      <header>
        <h1>Broken</h1>
        <div class="actions">
          <button class="btn-a" aria-label="More"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg></button>
          <button class="btn-b" aria-label="Close"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg></button>
        </div>
        <span data-worker-id="7" data-worker-status-source="header"><svg class="work-status-icon" data-status="flagged" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></span>
      </header>
      <div class="right-rail-scroll">
        <div class="card">
          <button class="inner-btn" aria-label="Send"></button>
        </div>
        <div data-worker-id="7" data-worker-status-source="card"><svg class="work-status-icon" data-status="failed" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></div>
      </div>
    </aside>
  </body></html>`;

  await page.setContent(brokenHtml);
  const findings = await runMachineChecks(page, { touch: false });
  const rules = new Set(findings.map((f) => f.rule));
  assert.ok(rules.has("machine:concentric-radius"), "expected machine:concentric-radius");
  assert.ok(rules.has("machine:header-keyline-sync"), "expected machine:header-keyline-sync");
  assert.ok(rules.has("machine:header-button-uniformity"), "expected machine:header-button-uniformity");
  assert.ok(rules.has("machine:type-role-combo"), "expected machine:type-role-combo");
  assert.ok(rules.has("machine:status-icon-sync"), "expected machine:status-icon-sync");
});

void it("steps down panel header and scroll body padding from 1.25rem to 1rem inside narrow <= 22rem .work-panel containers", async (t) => {
  const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
  const page = await context.newPage();
  t.after(() => context.close());

  const html = `<!doctype html><html><head><style>
    ${STYLES_CSS}
    html { font-size: 16px; }
    body { margin: 0; }
    .work-panel { display: flex; flex-direction: column; }
    [data-panel-header="tabs"] {
      height: var(--header-height);
      padding-left: var(--header-pad-start);
      padding-right: var(--header-pad-icon-edge);
      display: flex;
      align-items: center;
    }
  </style></head><body>
    <aside id="panel" class="work-panel" aria-label="Work panel" style="width: 400px;">
      <header data-panel-header="tabs" class="work-panel-header"><span>Active</span></header>
      <div data-panel-body="scroll" class="right-rail-scroll"><p>Task Graph</p></div>
    </aside>
  </body></html>`;

  await page.setContent(html);

  interface MinimalStyle {
    paddingLeft: string;
    paddingRight: string;
    width: string;
  }
  interface MinimalElement {
    style: MinimalStyle;
  }
  interface MinimalDom {
    document: {
      querySelector(selector: string): MinimalElement | null;
      getElementById(id: string): MinimalElement | null;
    };
    getComputedStyle(el: MinimalElement): MinimalStyle;
  }

  const measure = () =>
    page.evaluate(() => {
      const dom = globalThis as unknown as MinimalDom;
      const header = dom.document.querySelector("[data-panel-header]")!;
      const body = dom.document.querySelector('[data-panel-body="scroll"]')!;
      const hs = dom.getComputedStyle(header);
      const bs = dom.getComputedStyle(body);
      return {
        headerPaddingLeft: hs.paddingLeft,
        headerPaddingRight: hs.paddingRight,
        bodyPaddingLeft: bs.paddingLeft,
        bodyPaddingRight: bs.paddingRight,
      };
    });

  assert.deepEqual(await measure(), {
    headerPaddingLeft: "20px",
    headerPaddingRight: "12px",
    bodyPaddingLeft: "20px",
    bodyPaddingRight: "20px",
  });
  const wideSnap = await page.evaluate(inPage.collectHigGeometryInPage);
  assert.deepEqual(headerKeylineSyncHits(wideSnap.headerKeylines), []);

  await page.evaluate(() => {
    const dom = globalThis as unknown as MinimalDom;
    dom.document.getElementById("panel")!.style.width = "300px";
  });

  assert.deepEqual(await measure(), {
    headerPaddingLeft: "16px",
    headerPaddingRight: "8px",
    bodyPaddingLeft: "16px",
    bodyPaddingRight: "16px",
  });
  const narrowSnap = await page.evaluate(inPage.collectHigGeometryInPage);
  assert.deepEqual(headerKeylineSyncHits(narrowSnap.headerKeylines), []);
});
