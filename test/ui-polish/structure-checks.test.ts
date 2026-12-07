import { chromium } from "playwright";
import { describe, expect, it } from "vitest";
import { MACHINE_CHECKS, runMachineChecks } from "./checks.ts";
import { inPage } from "./in-page-api.ts";
import {
  composerRowHits,
  concentricRadiusHits,
  headerButtonUniformityHits,
  headerKeylineSyncHits,
  nestedFrameHits,
  raggedEdgeHits,
  statusIconSyncHits,
  thickLineHits,
  typeRoleComboHits,
  type ComposerBox,
  type EdgeItem,
  type FrameBox,
} from "./structure-checks.ts";

const rect = { x: 0, y: 0, w: 100, h: 40 };
const box = (over: Partial<FrameBox> & Pick<FrameBox, "label">): FrameBox => ({
  rect,
  sides: [1, 1, 1, 1],
  dashed: false,
  ring: 0,
  dot: false,
  control: false,
  media: false,
  quote: false,
  frameParent: -1,
  ...over,
});
const edge = (column: string, label: string, left: number, top: number, bottom = top + 20): EdgeItem => ({ column, label, left, top, bottom });

describe("thick-line", () => {
  it("flags solid borders and inset rings wider than a hairline", () => {
    const hits = thickLineHits([
      box({ label: "card", sides: [2, 2, 2, 2] }),
      box({ label: "rail edge", sides: [0, 2, 0, 0] }),
      box({ label: "selected tile", sides: [0, 0, 0, 0], ring: 2 }),
      box({ label: "hairline card" }),
      box({ label: "selected hairline", sides: [0, 0, 0, 0], ring: 1 }),
    ]);
    expect(hits.map((h) => h.evidence)).toEqual(["card 边框 2px", "rail edge 边框 2px", "selected tile 内描边 2px"]);
    expect(hits.every((h) => h.check === "thick-line")).toBe(true);
  });

  it("allows the dashed drop target, the Markdown quote bar, and the halo around a dot", () => {
    expect(
      thickLineHits([
        box({ label: "drop target", sides: [2, 2, 2, 2], dashed: true }),
        box({ label: "blockquote", sides: [0, 0, 0, 3], quote: true }),
        box({ label: "status dot", sides: [0, 0, 0, 0], ring: 2, dot: true }),
      ]),
    ).toEqual([]);
    expect(thickLineHits([box({ label: "boxed quote", sides: [2, 0, 0, 3], quote: true })])).toHaveLength(1);
  });
});

describe("box-in-box", () => {
  it("flags a framed box whose nearest framed ancestor is an in-flow container", () => {
    const frames = [
      box({ label: "ask card “问题”" }),
      box({ label: "reply panel", frameParent: 0 }),
      box({ label: "persona tag", frameParent: 0 }),
    ];
    expect(nestedFrameHits(frames).map((h) => h.evidence)).toEqual(["reply panel 套在 ask card 里", "persona tag 套在 ask card 里"]);
  });

  it("ignores controls, media, half-framed lines, and boxes that sit directly in an overlay", () => {
    const frames = [
      box({ label: "card" }),
      box({ label: "option button", frameParent: 0, control: true }),
      box({ label: "thumbnail", frameParent: 0, media: true }),
      box({ label: "divider", frameParent: 0, sides: [1, 0, 0, 0] }),
      box({ label: "group box in a dialog" }),
    ];
    expect(nestedFrameHits(frames)).toEqual([]);
  });
});

describe("ragged-edge", () => {
  it("reports row starts in one column that miss each other by a pixel or few", () => {
    const hits = raggedEdgeHits([
      edge("左栏", "Pinned", 31, 100),
      edge("左栏", "avatar", 24, 130, 166),
      edge("左栏", "name", 70, 132),
      edge("左栏", "avatar 2", 24, 172, 208),
    ]);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.check).toBe("ragged-edge");
    expect(hits[0]!.evidence).toBe("左栏：avatar 从 24px 起，Pinned 从 31px 起，只差 7px");
  });

  it("flags near-miss gaps up to 12px while accepting 1rem (16px+) deliberate indents", () => {
    const nearMiss = raggedEdgeHits([
      edge("右栏", "Task Graph", 20, 0),
      edge("右栏", "10px drift", 30, 30),
      edge("右栏", "12px drift", 32, 60),
    ]);
    expect(nearMiss.map((h) => h.evidence)).toEqual([
      "右栏：Task Graph 从 20px 起，10px drift 从 30px 起，只差 10px",
      "右栏：Task Graph 从 20px 起，12px drift 从 32px 起，只差 12px",
      "右栏：10px drift 从 30px 起，12px drift 从 32px 起，只差 2px",
    ]);

    expect(
      raggedEdgeHits([
        edge("右栏", "Task Graph", 20, 0),
        edge("右栏", "pipe", 20.4, 30),
        edge("右栏", "16px indent", 36, 60),
        edge("右栏", "16px indent again", 36, 90),
        edge("左栏", "Pinned", 22, 0),
      ]),
    ).toEqual([]);
  });

  it("takes only the leftmost item of a row as its start", () => {
    expect(raggedEdgeHits([edge("右栏", "icon", 20, 0), edge("右栏", "label beside the icon", 23, 2)])).toEqual([]);
  });
});

describe("composer-row", () => {
  const composer = (label: string, x: number, y: number, h = 84, resting = true): ComposerBox => ({ label, rect: { x, y, w: 520, h }, resting });

  it("reports a Worker composer beside the conversation's that leaves their shared row", () => {
    const hits = composerRowHits([composer("conversation", 384, 790), composer("worker", 1010, 784, 90)]);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.check).toBe("composer-row");
    expect(hits[0]!.evidence).toBe("conversation 在 790–874px，worker 在 784–874px，顶边差 6px、底边差 0px");
    expect(composerRowHits([composer("conversation", 384, 790), composer("worker", 1010, 792)])).toHaveLength(1);
  });

  it("accepts one shared row with sub-pixel rounding, composers stacked in one column, a growing draft, and a lone composer", () => {
    expect(composerRowHits([composer("conversation", 384, 780.44, 91.69), composer("worker", 1010, 780.6, 91.6)])).toEqual([]);
    expect(composerRowHits([composer("conversation", 384, 790), composer("composer above it", 400, 600)])).toEqual([]);
    expect(composerRowHits([composer("conversation", 384, 700, 174, false), composer("worker", 1010, 790)])).toEqual([]);
    expect(composerRowHits([composer("router", 300, 790)])).toEqual([]);
  });
});

describe("HIG geometry checks (unit)", () => {
  it("concentric-radius flags non-concentric nested corners and accepts 12->4@8px, 8->4@4px, and flush 12->11@1px", () => {
    expect(
      concentricRadiusHits([
        { label: "send-btn", parentLabel: "composer", rect, rOut: 12, rIn: 4, minInset: 8, maxCornerInset: 8, corner: "bottomRight" },
        { label: "thumb", parentLabel: "switch", rect, rOut: 8, rIn: 4, minInset: 4, maxCornerInset: 4, corner: "topLeft" },
        { label: "reply-row", parentLabel: "ask-card", rect, rOut: 12, rIn: 11, minInset: 1, maxCornerInset: 1, corner: "bottomLeft" },
      ]),
    ).toEqual([]);

    const bad = concentricRadiusHits([
      { label: "send-btn", parentLabel: "composer", rect, rOut: 12, rIn: 8, minInset: 8, maxCornerInset: 8, corner: "bottomRight" },
      { label: "flush-row", parentLabel: "ask-card", rect, rOut: 12, rIn: 0, minInset: 1, maxCornerInset: 1, corner: "bottomLeft" },
    ]);
    expect(bad).toHaveLength(2);
    expect(bad.every((h) => h.check === "concentric-radius")).toBe(true);
  });

  it("header-keyline-sync flags header/body left-edge drift > 1.5px and passes <= 1.5px", () => {
    expect(
      headerKeylineSyncHits([
        { panel: "work-panel", headerLabel: "Active", bodyLabel: "Graph", rect, headerLeft: 21.88, bodyLeft: 21.88 },
        { panel: "work-panel", headerLabel: "Back", bodyLabel: "Title", rect, headerLeft: 20, bodyLeft: 21.2 },
      ]),
    ).toEqual([]);

    const bad = headerKeylineSyncHits([
      { panel: "work-panel", headerLabel: "Active", bodyLabel: "Graph", rect, headerLeft: 21.88, bodyLeft: 25.63 },
    ]);
    expect(bad).toHaveLength(1);
    expect(bad[0]!.check).toBe("header-keyline-sync");
  });

  it("header-button-uniformity flags mismatched icon button boxes or inner SVGs inside one header", () => {
    expect(
      headerButtonUniformityHits([
        {
          headerLabel: "header",
          rect,
          buttons: [
            { label: "Back", rect, width: 32, height: 32, svgWidth: 16, svgHeight: 16 },
            { label: "Close", rect, width: 32, height: 32, svgWidth: 16, svgHeight: 16 },
          ],
        },
      ]),
    ).toEqual([]);

    const bad = headerButtonUniformityHits([
      {
        headerLabel: "header",
        rect,
        buttons: [
          { label: "Back", rect, width: 35, height: 35, svgWidth: 16, svgHeight: 16 },
          { label: "Close", rect, width: 28, height: 28, svgWidth: 24, svgHeight: 24 },
        ],
      },
    ]);
    expect(bad).toHaveLength(1);
    expect(bad[0]!.check).toBe("header-button-uniformity");
  });

  it("type-role-combo accepts all TYPE_ROLES combinations at 17.5px root and flags ad-hoc triples", () => {
    const rootPx = 17.5;
    expect(
      typeRoleComboHits(
        [
          { label: "h1", rect, fontSize: 17.5, fontWeight: 600, lineHeight: 26.25, isFormField: false, isBadge: false },
          { label: "panel-title", rect, fontSize: 16.40625, fontWeight: 600, lineHeight: 21.875, isFormField: false, isBadge: false },
          { label: "row", rect, fontSize: 14.765625, fontWeight: 400, lineHeight: 21.875, isFormField: false, isBadge: false },
          { label: "meta", rect, fontSize: 13.125, fontWeight: 400, lineHeight: 17.5, isFormField: false, isBadge: false },
          { label: "badge", rect, fontSize: 13.125, fontWeight: 600, lineHeight: 13.125, isFormField: false, isBadge: true },
        ],
        rootPx,
      ),
    ).toEqual([]);

    const bad = typeRoleComboHits(
      [{ label: "odd", rect, fontSize: 14.765625, fontWeight: 500, lineHeight: 30, isFormField: false, isBadge: false }],
      rootPx,
    );
    expect(bad).toHaveLength(1);
    expect(bad[0]!.check).toBe("type-role-combo");
  });

  it("status-icon-sync passes matching statuses and flags conflicting statuses for the same workerId", () => {
    expect(
      statusIconSyncHits([
        { workerId: "42", source: "card", status: "failed", label: "card-icon", rect },
        { workerId: "42", source: "header", status: "failed", label: "header-icon", rect },
      ]),
    ).toEqual([]);

    const bad = statusIconSyncHits([
      { workerId: "42", source: "card", status: "failed", label: "card-icon", rect },
      { workerId: "42", source: "header", status: "flagged", label: "header-icon", rect },
    ]);
    expect(bad).toHaveLength(1);
    expect(bad[0]!.check).toBe("status-icon-sync");
    expect(bad[0]!.evidence).toContain("Worker #42");
  });
});

describe("HIG geometry checks (real Chromium DOM negative controls)", () => {
  it("reports zero HIG findings on compliant real DOM and catches all 5 violations on broken real DOM", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
      const page = await context.newPage();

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
      expect(concentricRadiusHits(okSnap.radiiPairs)).toEqual([]);
      expect(headerKeylineSyncHits(okSnap.headerKeylines)).toEqual([]);
      expect(headerButtonUniformityHits(okSnap.headerGroups)).toEqual([]);
      expect(typeRoleComboHits(okSnap.typeSamples, okSnap.rootPx)).toEqual([]);
      expect(statusIconSyncHits(okSnap.statusSamples)).toEqual([]);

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
      expect(rules).toContain("machine:concentric-radius");
      expect(rules).toContain("machine:header-keyline-sync");
      expect(rules).toContain("machine:header-button-uniformity");
      expect(rules).toContain("machine:type-role-combo");
      expect(rules).toContain("machine:status-icon-sync");
    } finally {
      await browser.close();
    }
  }, 30_000);
});

it("registers the structure and HIG geometry checks with severities the rubric can cite", () => {
  const byId = new Map(MACHINE_CHECKS.map((c) => [c.id, c.severity]));
  expect(byId.get("thick-line")).toBe("P1");
  expect(byId.get("box-in-box")).toBe("P1");
  expect(byId.get("ragged-edge")).toBe("P2");
  expect(byId.get("composer-row")).toBe("P1");
  expect(byId.get("concentric-radius")).toBe("P1");
  expect(byId.get("header-keyline-sync")).toBe("P1");
  expect(byId.get("header-button-uniformity")).toBe("P1");
  expect(byId.get("type-role-combo")).toBe("P2");
  expect(byId.get("status-icon-sync")).toBe("P1");
});
