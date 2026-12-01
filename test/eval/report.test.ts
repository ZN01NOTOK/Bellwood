// Retention pruning and unified multi-dimension capability report checks.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { shortTmp } from "../e2e/harness.ts";
import { EVAL_KEEP_FAILED_WORK, EVAL_KEEP_RUNS } from "./limits.ts";
import { listProductEvalScenarios, selectEvalScenarios } from "./product/catalog.ts";
import { renderCapabilityReport } from "./product/ledger.ts";
import { computeGraderFingerprint, evaluateComparison } from "./product/scoring.ts";
import { CAPABILITY_DIMENSIONS, type TrialOutcome } from "./product/types.ts";
import { WORK_DIR_PREFIX } from "./isolation.ts";
import { pruneFailedWork, pruneRuns, renderTrialDetails, runIdOf } from "./report.ts";
import type { TrialResult } from "./types.ts";

const root = mkdtempSync(join(shortTmp(), "ah-evalrep-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("retention pruning", () => {
  it(`keeps the newest ${EVAL_KEEP_RUNS} runs and prunes runs older than 30 days`, () => {
    const runs = join(root, "runs");
    const now = new Date("2026-11-12T10:00:00").getTime();
    for (let i = 0; i < EVAL_KEEP_RUNS + 3; i++) mkdirSync(join(runs, runIdOf(new Date(now - i * 3_600_000))), { recursive: true });
    const old = join(runs, runIdOf(new Date(now - 2 * 3_600_000)));
    utimesSync(old, new Date(now - 40 * 86_400_000), new Date(now - 40 * 86_400_000));
    const removed = pruneRuns(runs, now);
    expect(removed).toHaveLength(4);
    expect(removed).toContain(old);
    expect(readdirSync(runs)).toHaveLength(EVAL_KEEP_RUNS - 1);
  });

  it(`keeps at most ${EVAL_KEEP_FAILED_WORK} failed work directories and prunes the oldest`, () => {
    const work = join(root, "w");
    for (let i = 0; i < EVAL_KEEP_FAILED_WORK + 2; i++) {
      const d = join(work, `${WORK_DIR_PREFIX}${i}`);
      mkdirSync(d, { recursive: true });
      utimesSync(d, new Date(1_000_000 + i * 1000), new Date(1_000_000 + i * 1000));
    }
    expect(pruneFailedWork(work).map((p) => p.slice(-1))).toEqual(["1", "0"]);
  });
});

describe("unified capability report", () => {
  const [s3a] = selectEvalScenarios({ ids: ["s3a-tray"] }, listProductEvalScenarios());
  const graderSha = computeGraderFingerprint([s3a!]);

  const outcome = (
    versionLabel: "base" | "head",
    trialIndex: number,
    status: "pass" | "fail",
    envError: string | null = null,
  ): TrialOutcome => ({
    scenarioId: s3a!.id,
    dimension: s3a!.dimension,
    suite: s3a!.suite,
    split: s3a!.split,
    versionLabel,
    commit: versionLabel === "base" ? "aaaaaaaaaa" : "bbbbbbbbbb",
    vendor: "claude",
    model: "sonnet",
    effort: "xhigh",
    trialIndex,
    envError,
    checks: [{ id: "A1", title: "验收不读 diff", status, reason: status === "pass" ? "ok" : "read diff", evidence: [] }],
    efficiency: {
      turns: 3,
      toolCalls: 5,
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 800,
      cacheWriteTokens: 200,
      turnUsage: [],
      prefixStable: true,
    },
    promptSha256: null,
    graderSha256: graderSha,
  });

  it("renders every dimension separately with verdict and release gate status", () => {
    const scorecard = evaluateComparison({
      runId: "20261128-030000",
      baseRef: "main",
      baseCommit: "aaaaaaaaaa",
      headRef: "feature",
      headCommit: "bbbbbbbbbb",
      scenarios: [s3a!],
      baseTrials: [0, 1, 2].map((i) => outcome("base", i, "fail")),
      headTrials: [0, 1, 2].map((i) => outcome("head", i, "pass")),
    });
    const md = renderCapabilityReport(scorecard, { format: "markdown" });
    for (const dim of CAPABILITY_DIMENSIONS) {
      expect(md).toContain(`| ${dim} |`);
    }
    expect(md).toContain("Verdict: `PASS`");
    expect(md).toContain("Release Gate: `PASS`");
    expect(md).toContain("improved");
    expect(md).not.toMatch(/total score/i);
  });

  it("flags high environment error rates as invalid_run instead of failing product score", () => {
    const scorecard = evaluateComparison({
      runId: "20261128-030100",
      baseRef: "a",
      baseCommit: "aaaaaaaa",
      headRef: "b",
      headCommit: "bbbbbbbb",
      scenarios: [s3a!],
      baseTrials: [outcome("base", 0, "pass", "timeout"), outcome("base", 1, "pass"), outcome("base", 2, "pass")],
      headTrials: [0, 1, 2].map((i) => outcome("head", i, "pass")),
    });
    const md = renderCapabilityReport(scorecard, { format: "terminal" });
    expect(scorecard.verdict).toBe("invalid_run");
    expect(scorecard.releaseGatePass).toBe(false);
    expect(md).toContain("Verdict: `INVALID_RUN`");
  });
});

describe("per-trial cache and check details", () => {
  const trial = (overrides: Partial<TrialResult>): TrialResult => ({
    scenario: "c1",
    version: "base",
    commit: "aaaaaaaa",
    vendor: "claude",
    trialIndex: 0,
    envError: null,
    checks: [{ id: "C1c", title: "cache numbers", status: "na", reason: "recorded", evidence: [] }],
    metrics: { pmTurns: 4, toolCalls: 0, hubCalls: 0, asks: 0, unscriptedAnswers: 0, durationMs: 1, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    turnUsage: [
      { turn: 1, at: 1, input: 3, cacheRead: 12_450, cacheWrite: 16_413, requests: 1 },
      { turn: 2, at: 2, input: 3, cacheRead: 117_003, cacheWrite: 723, requests: 4 },
      { turn: 3, at: 3, input: 3, cacheRead: 29_586, cacheWrite: 36, requests: 1 },
      { turn: 4, at: 4, input: 3, cacheRead: 29_622, cacheWrite: 37, requests: 1 },
    ],
    peers: [
      { key: "B", turnUsage: [{ turn: 1, at: 5, input: 3, cacheRead: 20_000, cacheWrite: 100, requests: 1 }] },
      { key: "C", turnUsage: [{ turn: 1, at: 6, input: 3, cacheRead: 12_400, cacheWrite: 7_700, requests: 1 }] },
    ],
    finalMemory: null,
    promptSha256: null,
    resultDir: "/runs/x/c1-base-t0",
    workDir: null,
    ...overrides,
  });

  it("prints requests, hit(t), uncached(t), excluded multi-request turns, the B minus C first-turn cacheRead, and check reasons", () => {
    const text = renderTrialDetails([trial({})]);
    expect(text).toContain("| 2 | 4 | 117003 | 723 | excluded | 726 |");
    expect(text).toContain("| 4 | 1 | 29622 | 37 | 1.000 | 40 |");
    expect(text).toContain("B minus C first-turn cacheRead: 7600");
    expect(text).toContain("C1c na: recorded");
  });

  it("prints n/a for B minus C when the control nonce could not be injected on the vendor", () => {
    const text = renderTrialDetails([
      trial({
        vendor: "agy",
        peers: [
          { key: "B", turnUsage: [{ turn: 1, at: 5, input: 3, cacheRead: 20_000, cacheWrite: 100, requests: 1 }] },
          { key: "C", nonceApplied: false, turnUsage: [{ turn: 1, at: 6, input: 3, cacheRead: 20_000, cacheWrite: 100, requests: 1 }] },
        ],
      }),
    ]);
    expect(text).toContain("B minus C first-turn cacheRead: n/a (control nonce unavailable)");
  });

  it("prints nothing for trials without usage rows or detail checks", () => {
    expect(renderTrialDetails([trial({ turnUsage: [], peers: [], checks: [] })])).toBe("");
  });
});
