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

void it("catches concentric-radius violations on resting ghost buttons and verifies PanelHeader buttons across md and xl", async (t) => {
  const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
  const page = await context.newPage();
  t.after(() => context.close());

  const ghostNegativeHtml = `<!doctype html><html><head><style>
    html { font-size: 16px; font-family: system-ui, sans-serif; }
    body { margin: 0; background: #fff; }
    .card { border-radius: 12px; padding: 8px; background: #f8f6f2; width: 200px; }
    .ghost-bad {
      width: 32px; height: 32px; padding: 0; border: 0;
      background: transparent; border-radius: 8px;
      display: inline-flex; align-items: center; justify-content: center;
    }
  </style></head><body>
    <div class="card">
      <button class="ghost-bad" aria-label="Close"></button>
    </div>
  </body></html>`;

  await page.setContent(ghostNegativeHtml);
  const negFindings = await runMachineChecks(page, { touch: false });
  assert.ok(
    negFindings.some((f) => f.rule === "machine:concentric-radius"),
    "expected machine:concentric-radius on resting transparent borderless ghost button with 8px radius inside 12px card (8px inset)",
  );

  for (const [scale, rootPx, radiusCss, shouldFail] of [
    ["md", 17.5, "var(--radius-xs)", false],
    ["xl", 20.5, "var(--radius-xs)", false],
    ["md", 17.5, "var(--radius-sm)", true],
    ["xl", 20.5, "var(--radius-sm)", true],
  ] as const) {
    const headerHtml = `<!doctype html><html data-ui-scale="${scale}"><head><style>
      ${STYLES_CSS}
      :root { --radius-xs: 4px; --radius-sm: 8px; --radius-panel: 12px; }
      body { margin: 0; background: #fff; }
      .work-panel {
        width: 300px;
        border-radius: var(--radius-panel);
        overflow: hidden;
        background: var(--background);
        display: flex;
        flex-direction: column;
      }
      header {
        height: var(--header-height);
        padding-left: var(--header-pad-icon-edge);
        padding-right: var(--header-pad-icon-edge);
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
      .hdr-btn {
        width: 2rem;
        height: 2rem;
        padding: 0;
        border: 0;
        border-radius: ${radiusCss};
        background: transparent;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .hdr-btn:hover { background: var(--hover); }
      .hdr-btn:focus-visible { outline: 2px solid var(--border-focus); outline-offset: 1px; }
    </style></head><body>
      <aside class="work-panel" aria-label="Work panel">
        <header data-panel-header="detail">
          <button class="hdr-btn" aria-label="Back"></button>
          <button class="hdr-btn" aria-label="Close"></button>
        </header>
      </aside>
    </body></html>`;

    await page.setContent(headerHtml);
    interface ScaleDom {
      document: {
        documentElement: object;
        querySelector(selector: string): object | null;
      };
      getComputedStyle(el: object): { fontSize: string; borderTopLeftRadius: string };
    }
    const actual = await page.evaluate(() => {
      const dom = globalThis as unknown as ScaleDom;
      return {
        rootPx: parseFloat(dom.getComputedStyle(dom.document.documentElement).fontSize),
        panelRadius: dom.getComputedStyle(dom.document.querySelector(".work-panel")!).borderTopLeftRadius,
      };
    });
    assert.ok(Math.abs(actual.rootPx - rootPx) < 0.05, `scale ${scale}: expected root ${rootPx}px, got ${actual.rootPx}px`);
    assert.equal(actual.panelRadius, "12px");

    const restingSnap = await page.evaluate(inPage.collectHigGeometryInPage);
    assert.ok(restingSnap.radiiPairs.length >= 2, `scale ${scale}: expected corner-coupled header button pairs`);
    const restingHits = concentricRadiusHits(restingSnap.radiiPairs);
    if (shouldFail) {
      assert.ok(restingHits.length > 0, `expected concentric-radius failure for ${scale} with ${radiusCss}`);
      continue;
    }
    assert.deepEqual(restingHits, [], `unexpected resting hit at ${scale}`);

    await page.locator('button[aria-label="Close"]').hover();
    const hoverSnap = await page.evaluate(inPage.collectHigGeometryInPage);
    assert.deepEqual(concentricRadiusHits(hoverSnap.radiiPairs), [], `unexpected hover hit at ${scale}`);

    await page.locator('button[aria-label="Close"]').focus();
    const focusSnap = await page.evaluate(inPage.collectHigGeometryInPage);
    assert.deepEqual(concentricRadiusHits(focusSnap.radiiPairs), [], `unexpected focus hit at ${scale}`);
  }
});

void it("measures header-keyline-sync inside data-panel-body=edge including icon+label buttons and skips pure empty states", async (t) => {
  const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
  const page = await context.newPage();
  t.after(() => context.close());

  const makeEdgeHtml = (bodyPadLeft: number, emptyOnly = false) => `<!doctype html><html><head><style>
    html { font-size: 16px; font-family: system-ui, sans-serif; }
    body { margin: 0; background: #fff; color: #1c1917; }
    .work-panel { width: 400px; display: flex; flex-direction: column; }
    header { height: 44px; padding: 0 12px; display: flex; align-items: center; gap: 8px; }
    .back-btn { width: 32px; height: 32px; padding: 0; border: 0; background: transparent; display: inline-flex; align-items: center; justify-content: center; }
    .back-btn svg { width: 16px; height: 16px; }
    [data-panel-body="edge"] { display: flex; flex-direction: column; }
    .subbar { padding: 8px 20px 8px ${bodyPadLeft}px; display: flex; align-items: center; }
    .copy-btn { height: 32px; padding: 0 12px; margin-left: -12px; border: 0; background: transparent; display: inline-flex; align-items: center; gap: 8px; font-size: 13.5px; }
    .copy-btn svg { width: 16px; height: 16px; }
  </style></head><body>
    <aside class="work-panel" aria-label="Preview">
      <header>
        <button class="back-btn" aria-label="Back to files"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg></button>
        <span>code.ts</span>
      </header>
      <div data-panel-body="edge">
        ${
          emptyOnly
            ? `<div data-panel-state="empty"><p>No preview</p></div>`
            : `<div class="subbar"><button class="copy-btn"><svg viewBox="0 0 16 16"><rect width="12" height="12"/></svg>Copy</button></div>`
        }
      </div>
    </aside>
  </body></html>`;

  await page.setContent(makeEdgeHtml(20));
  const alignedSnap = await page.evaluate(inPage.collectHigGeometryInPage);
  assert.equal(alignedSnap.headerKeylines.length, 1);
  assert.deepEqual(headerKeylineSyncHits(alignedSnap.headerKeylines), []);

  await page.setContent(makeEdgeHtml(32));
  const brokenSnap = await page.evaluate(inPage.collectHigGeometryInPage);
  assert.equal(brokenSnap.headerKeylines.length, 1);
  assert.equal(headerKeylineSyncHits(brokenSnap.headerKeylines).length, 1);

  await page.setContent(makeEdgeHtml(20, true));
  const emptySnap = await page.evaluate(inPage.collectHigGeometryInPage);
  assert.equal(emptySnap.headerKeylines.length, 0);
});

void it("keeps FileViewerBody modal controls free of overlap while aligning right-panel [data-file-subbar] controls to Keyline A", async (t) => {
  const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
  const page = await context.newPage();
  t.after(() => context.close());

  const makeModalToolbarHtml = (controlMarginLeft: string) => `<!doctype html><html><head><style>
    html { font-size: 16px; font-family: system-ui, sans-serif; }
    body { margin: 0; padding: 24px; background: #fff; color: #1c1917; }
    .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .btn { height: 32px; padding: 0 12px; border-radius: 4px; display: inline-flex; align-items: center; gap: 8px; font-size: 13.5px; cursor: pointer; }
    .outline { border: 1px solid #d6d0c4; background: #fff; }
    .ghost { border: 0; background: transparent; margin-left: ${controlMarginLeft}; }
  </style></head><body>
    <div role="dialog" aria-label="README.md">
      <div class="toolbar">
        <a class="btn outline" href="#dl">Download</a>
        <button class="btn outline" type="button">Show in Finder</button>
        <button class="btn outline" type="button">Open</button>
        <button class="btn ghost" type="button">Source</button>
      </div>
    </div>
  </body></html>`;

  await page.setContent(makeModalToolbarHtml("-12px"));
  const leakedFindings = await runMachineChecks(page, { touch: false });
  assert.ok(leakedFindings.some((f) => f.rule === "machine:overlap"), "expected machine:overlap when -ml-3 leaks into modal toolbar");

  await page.setContent(makeModalToolbarHtml("0px"));
  const fixedModalFindings = await runMachineChecks(page, { touch: false });
  assert.equal(fixedModalFindings.some((f) => f.rule === "machine:overlap"), false);

  for (const controlsHtml of [
    `<button class="ghost" type="button">Source</button>`,
    `<button class="ghost" type="button">Preview</button><button class="ghost" type="button">Copy</button>`,
    `<button class="ghost" type="button"><svg viewBox="0 0 16 16"><rect width="12" height="12"/></svg>Copy</button>`,
  ]) {
    const panelSubbarHtml = `<!doctype html><html><head><style>
      html { font-size: 16px; font-family: system-ui, sans-serif; }
      body { margin: 0; background: #fff; color: #1c1917; }
      .work-panel { width: 400px; display: flex; flex-direction: column; }
      header { height: 44px; padding: 0 12px; display: flex; align-items: center; gap: 8px; }
      .back-btn { width: 32px; height: 32px; padding: 0; border: 0; background: transparent; display: inline-flex; align-items: center; justify-content: center; }
      .back-btn svg { width: 16px; height: 16px; }
      [data-panel-body="edge"] { display: flex; flex-direction: column; }
      [data-file-subbar] { padding: 8px 20px; display: flex; align-items: center; gap: 8px; border-bottom: 1px solid #e7e2d8; }
      .controls { margin-left: -12px; display: flex; align-items: center; gap: 4px; }
      .ghost { height: 32px; padding: 0 12px; border: 0; border-radius: 4px; background: transparent; display: inline-flex; align-items: center; gap: 8px; font-size: 13.5px; }
      .ghost svg { width: 16px; height: 16px; }
    </style></head><body>
      <aside class="work-panel" aria-label="Preview">
        <header>
          <button class="back-btn" aria-label="Back"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg></button>
          <span>README.md</span>
        </header>
        <div data-panel-body="edge">
          <div data-file-subbar><div class="controls">${controlsHtml}</div></div>
        </div>
      </aside>
    </body></html>`;
    await page.setContent(panelSubbarHtml);
    const panelFindings = await runMachineChecks(page, { touch: false });
    assert.deepEqual(
      panelFindings.filter((f) => f.rule === "machine:overlap" || f.rule === "machine:header-keyline-sync"),
      [],
    );
  }
});
