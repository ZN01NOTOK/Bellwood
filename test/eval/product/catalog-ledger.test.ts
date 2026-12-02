import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { SCENARIOS } from "../scenarios.ts";
import {
  extractScaleSafeFacts,
  listProductEvalScenarios,
  loadHoldoutScenarios,
  selectEvalScenarios,
} from "./catalog.ts";
import {
  appendBaselineEntry,
  readBaselineLedger,
  renderCapabilityReport,
} from "./ledger.ts";
import {
  PRODUCT_EVAL_HISTORY_MAX_RUNS,
  PRODUCT_EVAL_LEDGER_SCAN_MAX_ROWS,
  PRODUCT_EVAL_MAX_EVIDENCE_BYTES,
} from "./limits.ts";
import {
  CAPABILITY_DIMENSIONS,
  type BaselineEntry,
  type BaselineReadResult,
  type CapabilityScorecard,
  type EvalDimensionFacts,
  type EvalEntryPoint,
  type EvalScenarioSpec,
  type EvalSelectionFilter,
  type EvalTargetRole,
  type ScaleSafeFactsInput,
} from "./types.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "bellwood-product-eval-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

function makeScorecard(runId: string): CapabilityScorecard {
  return {
    schemaVersion: 1,
    runId,
    vendor: "claude",
    baseRef: "main",
    baseCommit: "11111111",
    headRef: "head",
    headCommit: "22222222",
    graderSha256Base: "sha-1",
    graderSha256Head: "sha-1",
    graderMatched: true,
    envErrorRate: 0,
    publicDelta: 0.05,
    holdoutDelta: 0.03,
    overfitGap: 0.02,
    dimensions: CAPABILITY_DIMENSIONS.map((dimension) => ({
      dimension,
      suite: "regression",
      basePassPowK: 1,
      headPassPowK: 1,
      basePassAtK: 1,
      headPassAtK: 1,
      hitDelta: 0,
      uncachedDelta: -120,
      turnDelta: 0,
      prefixRegressed: false,
      status: "pass",
      reasons: [],
    })),
    scenarioAggregates: [],
    verdict: "pass",
    releaseGatePass: true,
    reasons: [],
  };
}

describe("unified scenario catalog and holdout loader", () => {
  it("covers every dimension, wraps every legacy orchestration scenario, and selects by changed paths", () => {
    const catalog: readonly EvalScenarioSpec[] = listProductEvalScenarios();
    for (const dimension of CAPABILITY_DIMENSIONS) {
      expect(catalog.some((s) => s.dimension === dimension)).toBe(true);
    }

    const wrappedLegacyIds = new Set(catalog.map((s) => s.legacyScenarioId).filter(Boolean));
    for (const legacy of SCENARIOS) {
      expect(wrappedLegacyIds.has(legacy.id)).toBe(true);
    }

    const entryPoints = new Set<EvalEntryPoint>(catalog.flatMap((s) => [...s.entryPoints]));
    expect(entryPoints.has("hub_cli")).toBe(true);
    expect(entryPoints.has("daemon")).toBe(true);

    const roles = new Set<EvalTargetRole>(catalog.map((s) => s.targetRole));
    expect(roles.has("router")).toBe(true);
    expect(roles.has("pm")).toBe(true);
    expect(roles.has("worker")).toBe(true);

    const filter: EvalSelectionFilter = { changedPaths: ["src/daemon/router/prompt.ts"] };
    const matched = selectEvalScenarios(filter, catalog);
    expect(matched.some((s) => s.dimension === "routing")).toBe(true);

    expect(() => selectEvalScenarios({ ids: ["does-not-exist"] }, catalog)).toThrow(/unknown scenario/i);
  });

  it("loads validated holdout scenarios from an external directory and rejects public or malformed specs", () => {
    const holdoutDir = join(tempRoot, "holdout-valid");
    const badDir = join(tempRoot, "holdout-bad");
    const validSpec: EvalScenarioSpec = {
      id: "holdout-routing-1",
      title: "Holdout cross-project routing",
      dimension: "routing",
      tier: "replay",
      suite: "regression",
      split: "holdout",
      gateLevel: "rc_blocking",
      targetRole: "router",
      entryPoints: ["web", "feishu", "mesh"],
      minimumTrials: 3,
      triggers: ["src/daemon/router/**"],
      checkIds: ["H1"],
    };
    mkdirSync(holdoutDir, { recursive: true });
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(holdoutDir, "h1.json"), JSON.stringify(validSpec));
    writeFileSync(join(badDir, "bad.json"), JSON.stringify({ ...validSpec, split: "public" }));

    const loaded = loadHoldoutScenarios(holdoutDir);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.id).toBe("holdout-routing-1");

    expect(() => loadHoldoutScenarios(badDir)).toThrow(/holdout/i);
  });
});

describe("scale-safe one-month fact extraction", () => {
  it("extracts bounded facts for 300 workers, 30,000 messages, 50,000 step logs, turns, and router_commands while tolerating malformed meta and legacy ledgers", () => {
    const dbFile = join(tempRoot, "one-month.sqlite");
    const db = new DatabaseSync(dbFile);
    try {
      db.exec(`
        CREATE TABLE workers (id INTEGER PRIMARY KEY, status TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, meta TEXT);
        CREATE TABLE session_steps (id INTEGER PRIMARY KEY, kind TEXT);
        CREATE TABLE turns (id INTEGER PRIMARY KEY, outcome TEXT);
        CREATE TABLE router_commands (id INTEGER PRIMARY KEY, status TEXT);
      `);
      db.exec("BEGIN");
      const insWorker = db.prepare("INSERT INTO workers (status) VALUES (?)");
      for (let i = 0; i < 300; i += 1) insWorker.run("done");
      const insMsg = db.prepare("INSERT INTO messages (meta) VALUES (?)");
      for (let i = 0; i < 29_998; i += 1) insMsg.run('{"ok":true}');
      insMsg.run("{corrupt-json");
      insMsg.run("not-json");
      const insStep = db.prepare("INSERT INTO session_steps (kind) VALUES (?)");
      for (let i = 0; i < 50_000; i += 1) insStep.run("turn_started");
      const insTurn = db.prepare("INSERT INTO turns (outcome) VALUES (?)");
      for (let i = 0; i < 395; i += 1) insTurn.run("ok");
      for (let i = 0; i < 5; i += 1) insTurn.run("interrupted");
      const insRouter = db.prepare("INSERT INTO router_commands (status) VALUES (?)");
      for (let i = 0; i < 150; i += 1) insRouter.run("done");
      db.exec("COMMIT");
    } finally {
      db.close();
    }

    const input: ScaleSafeFactsInput = { dbFile, maxRows: PRODUCT_EVAL_LEDGER_SCAN_MAX_ROWS };
    const facts: EvalDimensionFacts = extractScaleSafeFacts(input);
    expect(facts.workerCount).toBe(300);
    expect(facts.messageCount).toBe(30_000);
    expect(facts.stepLogCount).toBe(50_000);
    expect(facts.turnCount).toBe(400);
    expect(facts.interruptedTurnCount).toBe(5);
    expect(facts.routerCommandCount).toBe(150);
    expect(facts.malformedMetaCount).toBe(2);
    expect(facts.truncated).toBe(false);

    // Pre-0058 legacy ledger without turns or router_commands degrades cleanly.
    const legacyDbFile = join(tempRoot, "legacy-pre-0058.sqlite");
    const legacyDb = new DatabaseSync(legacyDbFile);
    try {
      legacyDb.exec(`
        CREATE TABLE workers (id INTEGER PRIMARY KEY, status TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, meta TEXT);
        CREATE TABLE session_steps (id INTEGER PRIMARY KEY, kind TEXT);
      `);
      legacyDb.exec("INSERT INTO workers (status) VALUES ('done')");
      legacyDb.exec("INSERT INTO messages (meta) VALUES ('{}')");
      legacyDb.exec("INSERT INTO session_steps (kind) VALUES ('turn_started')");
    } finally {
      legacyDb.close();
    }
    const legacyFacts = extractScaleSafeFacts({ dbFile: legacyDbFile });
    expect(legacyFacts.workerCount).toBe(1);
    expect(legacyFacts.turnCount).toBe(0);
    expect(legacyFacts.routerCommandCount).toBe(0);
  });
});

describe("baseline history ledger, restart recovery, and non-collapsed report rendering", () => {
  it("recovers from a torn trailing JSONL line, upgrades v0 entries, prunes to maxRuns, and renders every dimension", () => {
    const ledgerFile = join(tempRoot, "baseline.jsonl");
    const e1: BaselineEntry = {
      schemaVersion: 1,
      recordedAt: "2026-11-26T00:00:00.000Z",
      scorecard: makeScorecard("20261126-000000"),
    };
    const e2: BaselineEntry = {
      schemaVersion: 1,
      recordedAt: "2026-11-27T00:00:00.000Z",
      scorecard: makeScorecard("20261127-000000"),
    };

    const legacyV0 = JSON.stringify({
      recordedAt: "2026-11-25T00:00:00.000Z",
      scorecard: { ...makeScorecard("20261125-000000"), schemaVersion: undefined },
    });
    // Simulate a crash leaving a half-written JSON line at EOF.
    writeFileSync(ledgerFile, `${legacyV0}\n${JSON.stringify(e1)}\n{"schemaVersion":1,"truncated":`);

    const recovered: BaselineReadResult = readBaselineLedger(ledgerFile);
    expect(recovered.entries).toHaveLength(2);
    expect(recovered.skippedMalformedLines).toBe(1);
    expect(recovered.upgradedLegacyLines).toBe(1);

    appendBaselineEntry(ledgerFile, e2, 2);
    const afterPrune = readBaselineLedger(ledgerFile);
    expect(afterPrune.entries).toHaveLength(2);
    expect(afterPrune.entries[1]?.scorecard.runId).toBe("20261127-000000");

    // Verify default retention cap constant is respected when pruning over 180 runs.
    const capFile = join(tempRoot, "baseline-cap.jsonl");
    for (let i = 0; i < PRODUCT_EVAL_HISTORY_MAX_RUNS + 5; i += 1) {
      appendBaselineEntry(capFile, {
        schemaVersion: 1,
        recordedAt: `2026-11-28T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        scorecard: makeScorecard(`run-${String(i).padStart(4, "0")}`),
      });
    }
    expect(readBaselineLedger(capFile).entries).toHaveLength(PRODUCT_EVAL_HISTORY_MAX_RUNS);

    const md = renderCapabilityReport(e2.scorecard, { format: "markdown" });
    expect(Buffer.byteLength(md, "utf8")).toBeLessThanOrEqual(PRODUCT_EVAL_MAX_EVIDENCE_BYTES);
    for (const dimension of CAPABILITY_DIMENSIONS) {
      expect(md).toContain(dimension);
    }
    expect(md).not.toMatch(/total score/i);
  });
});

describe("legacy ledger rows from the cache share gate", () => {
  it("reads a row carrying cacheReadDelta and meanCacheReadRatio, fills the per-turn fields, and renders it", () => {
    const ledgerFile = join(tempRoot, "baseline-legacy-cache.jsonl");
    const legacyScorecard = {
      ...makeScorecard("20261130-000000"),
      vendor: undefined,
      dimensions: CAPABILITY_DIMENSIONS.filter((d) => d !== "memory").map((dimension) => ({
        dimension,
        suite: "regression",
        basePassPowK: 1,
        headPassPowK: 1,
        basePassAtK: 1,
        headPassAtK: 1,
        cacheReadDelta: -0.08,
        turnDelta: 0,
        prefixRegressed: false,
        status: "pass",
        reasons: [],
      })),
      scenarioAggregates: [
        {
          scenarioId: "s3a-tray",
          base: { scenarioId: "s3a-tray", dimension: "orchestration", suite: "regression", split: "public", nTotal: 3, nValid: 3, nPassed: 3, nEnvError: 0, envErrorRate: 0, k: 3, passAtK: 1, passPowK: 1, wilsonLow: 0.4, wilsonHigh: 1, meanTurns: 3, meanCacheReadRatio: 0.85, cacheReadRatio: 0.85, allPrefixesStable: true, status: "pass" },
          head: null,
        },
      ],
    };
    writeFileSync(ledgerFile, `${JSON.stringify({ schemaVersion: 1, recordedAt: "2026-11-30T00:00:00.000Z", scorecard: legacyScorecard })}\n`);

    const read = readBaselineLedger(ledgerFile);
    expect(read.entries).toHaveLength(1);
    expect(read.skippedMalformedLines).toBe(0);
    const scorecard = read.entries[0]!.scorecard;
    expect(scorecard.vendor).toBe("claude");
    expect(scorecard.dimensions.every((d) => d.hitDelta === null && d.uncachedDelta === null)).toBe(true);
    expect(scorecard.scenarioAggregates[0]?.base?.minHit).toBeNull();
    const md = renderCapabilityReport(scorecard, { format: "markdown" });
    expect(md).toContain("| orchestration |");
    expect(md).not.toContain("cacheRead");
  });
});
