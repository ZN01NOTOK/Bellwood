// End-to-end self-test for unified pnpm eval commands (harness, compare, scorecard).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { openDatabase } from "../../src/daemon/store/db.ts";
import { migrate } from "../../src/daemon/store/migrate.ts";
import { createLedger } from "../../src/daemon/ledger/index.ts";
import { osSandboxAvailable } from "../../src/daemon/driver/write-scope.ts";
import { shortTmp } from "../e2e/harness.ts";
import { sandboxAllowsNestedSandbox } from "../sandbox-probes.ts";
import { AGENT_VENDORS, vendorSpec } from "../../src/shared/vendors.ts";
import { buildInterleavedTrials, evaluateByVendor, parseVendors, resolveCompareSelection, resolveRealPmOptions, scenariosForVendor } from "./cli.ts";
import { listProductEvalScenarios } from "./product/catalog.ts";
import { computeGraderFingerprint } from "./product/scoring.ts";
import { CAPABILITY_DIMENSIONS, type CapabilityScorecard, type EvalScenarioSpec, type TrialOutcome } from "./product/types.ts";
import type { Summary } from "./report.ts";
import { SCENARIOS, scenarioById } from "./scenarios.ts";
import { resolveVendorRuntime } from "./vendors.ts";

const canSpawnWorkers = process.platform === "darwin" ? sandboxAllowsNestedSandbox() : osSandboxAvailable();

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const root = mkdtempSync(join(shortTmp(), "ah-evalcli-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("pnpm eval unified CLI", { timeout: 180_000 }, () => {
  it("exits 0 for top-level --help and -h flags", () => {
    for (const flag of ["--help", "-h"]) {
      const r = spawnSync(process.execPath, [CLI, flag], { encoding: "utf8" });
      expect(r.status, `${flag}: ${r.stdout}\n${r.stderr}`).toBe(0);
      expect(r.stdout).toContain("pnpm eval harness");
      expect(r.stdout).toContain("--holdout-dir");
      expect(r.stdout).toContain("--require-gate");
      expect(r.stdout).not.toContain("default xhigh");
    }
  });

  it("interleaves base and head trials per (scenario, trialIndex) and includes external holdout specs by default", () => {
    const holdoutDir = join(root, "holdout-unit");
    mkdirSync(holdoutDir, { recursive: true });
    const holdoutSpec: EvalScenarioSpec = {
      id: "holdout-orch-unit",
      title: "Holdout orchestration unit spec",
      dimension: "orchestration",
      tier: "replay",
      suite: "regression",
      split: "holdout",
      gateLevel: "rc_blocking",
      targetRole: "pm",
      entryPoints: ["daemon", "hub_cli"],
      minimumTrials: 3,
      triggers: ["src/daemon/prompt.ts"],
      checkIds: ["H1"],
    };
    writeFileSync(join(holdoutDir, "holdout-orch-unit.json"), JSON.stringify(holdoutSpec), "utf8");

    const defaultSelection = resolveCompareSelection({ holdoutDir });
    expect(defaultSelection.scenarios.map((s) => s.id)).toContain("holdout-orch-unit");
    expect(defaultSelection.scenarios.length).toBe(SCENARIOS.length + 1);
    expect(defaultSelection.evalSpecs.some((s) => s.id === "holdout-orch-unit" && s.split === "holdout")).toBe(true);

    const explicitSelection = resolveCompareSelection({ holdoutDir, requestedIds: ["holdout-orch-unit"] });
    expect(explicitSelection.scenarios.map((s) => s.id)).toEqual(["holdout-orch-unit"]);
    expect(explicitSelection.evalSpecs.map((s) => s.id)).toEqual(["holdout-orch-unit"]);

    const interleaved = buildInterleavedTrials({
      scenarios: [{ id: "s3a-tray" }, { id: "holdout-orch-unit" }],
      versions: [
        { label: "base", commit: "111", daemonMain: "/b" },
        { label: "head", commit: "222", daemonMain: "/h" },
      ],
      vendors: ["claude"],
      trialCount: 2,
      runDir: join(root, "plan-order"),
    });
    expect(interleaved.map((t) => `${t.scenario}:${t.version.label}:t${t.trialIndex}`)).toEqual([
      "s3a-tray:base:t0",
      "s3a-tray:head:t0",
      "s3a-tray:base:t1",
      "s3a-tray:head:t1",
      "holdout-orch-unit:base:t0",
      "holdout-orch-unit:head:t0",
      "holdout-orch-unit:base:t1",
      "holdout-orch-unit:head:t1",
    ]);
  });

  it("interleaves trials per vendor inside each trial index and keeps per-vendor result directories apart", () => {
    const trials = buildInterleavedTrials({
      scenarios: [{ id: "c1" }],
      versions: [
        { label: "base", commit: "111", daemonMain: "/b" },
        { label: "head", commit: "222", daemonMain: "/h" },
      ],
      vendors: ["claude", "codex"],
      trialCount: 2,
      runDir: join(root, "plan-vendors"),
    });
    expect(trials.map((t) => `${t.vendor}:${t.version.label}:t${t.trialIndex}`)).toEqual([
      "claude:base:t0",
      "claude:head:t0",
      "codex:base:t0",
      "codex:head:t0",
      "claude:base:t1",
      "claude:head:t1",
      "codex:base:t1",
      "codex:head:t1",
    ]);
    expect(new Set(trials.map((t) => t.resultDir)).size).toBe(trials.length);
  });

  it("parses a repeatable --vendor, defaults to claude, and rejects unknown vendors", () => {
    expect(parseVendors(undefined)).toEqual(["claude"]);
    expect(parseVendors(["codex", "claude", "codex"])).toEqual(["codex", "claude"]);
    expect(() => parseVendors(["gpt"])).toThrow(/gpt.*claude/s);
  });

  it("defaults effort to null so ledger.createPm succeeds across all 8 vendors and validates explicit --effort per vendor", () => {
    const dir = mkdtempSync(join(root, "effort-vendors-"));
    const db = openDatabase(join(dir, "hub.sqlite"));
    migrate(db);
    const ledger = createLedger(db, { pmHomeRoot: join(dir, "pm-home"), dataHome: join(dir, "data") });
    try {
      const multiDefault = resolveRealPmOptions(AGENT_VENDORS, {});
      expect(multiDefault).toEqual({ model: null, effort: null });
      for (const vendor of AGENT_VENDORS) {
        const singleDefault = resolveRealPmOptions([vendor], {});
        expect(singleDefault).toEqual({ model: null, effort: null });
        const projDir = join(dir, `repo-${vendor}`);
        mkdirSync(projDir, { recursive: true });
        const created = ledger.createPm({
          name: `PM-${vendor}`,
          mode: "manage_only",
          vendor,
          defaultModel: singleDefault.model,
          effort: singleDefault.effort,
          persona: "",
          folder: projDir,
        });
        expect(created.pm.vendor).toBe(vendor);
        expect(created.pm.effort).toBeNull();
      }
      expect(() => resolveRealPmOptions(["cursor"], { effort: "xhigh" })).toThrow(/cursor/);
      expect(() => resolveRealPmOptions(["deepseek"], { effort: "xhigh" })).toThrow(/deepseek/);
      expect(() => resolveRealPmOptions(["opencode"], { effort: "xhigh" })).toThrow(/opencode/);
      expect(() => resolveRealPmOptions(["claude", "cursor"], { effort: "high" })).toThrow(/cursor/);
      expect(() => resolveRealPmOptions(["agy"], { model: "gemini-4-argon", effort: "xhigh" })).toThrow(/agy/);
      expect(() => resolveRealPmOptions(["claude", "codex"], { model: "opus" })).toThrow(/--model/);
      expect(resolveRealPmOptions(["claude", "codex"], { effort: "high" })).toEqual({ model: null, effort: "high" });
      expect(resolveRealPmOptions(["cursor"], { effort: "medium" })).toEqual({ model: null, effort: "medium" });
      expect(resolveRealPmOptions(["deepseek"], { effort: "high" })).toEqual({ model: null, effort: "high" });
      expect(resolveRealPmOptions(["opencode"], { effort: "max" })).toEqual({ model: null, effort: "max" });
    } finally {
      ledger.close();
      db.close();
    }
  });

  it.each(AGENT_VENDORS.map((v) => [v]))("resolves the %s binary from its override variable, then PATH, and names the vendor when missing", (vendor) => {
    const spec = vendorSpec(vendor);
    const fromEnv = resolveVendorRuntime(vendor, { [spec.cli.envVar]: `/opt/${vendor}/bin/cli`, PATH: "/nowhere" }, () => null);
    expect(fromEnv).toEqual({ vendor, binary: `/opt/${vendor}/bin/cli`, probeModel: spec.models.routerDefault.model });
    const fromPath = resolveVendorRuntime(vendor, { PATH: "/usr/local/bin" }, (name) => (name === spec.cli.command ? `/usr/local/bin/${name}` : null));
    expect(fromPath.binary).toBe(`/usr/local/bin/${spec.cli.command}`);
    expect(() => resolveVendorRuntime(vendor, { PATH: "/nowhere" }, () => null)).toThrow(new RegExp(`${vendor}.*${spec.cli.command}.*${spec.cli.envVar}`, "s"));
  });

  it("runs replayed-Worker scenarios on claude only and keeps Worker-free scenarios on every vendor", () => {
    const ids = scenariosForVendor(SCENARIOS, "codex").map((s) => s.id);
    expect(ids).toContain("c1");
    expect(ids).toContain("r2");
    expect(ids).not.toContain("s3a-tray");
    expect(scenariosForVendor(SCENARIOS, "claude")).toHaveLength(SCENARIOS.length);
  });

  it("scores each vendor separately, records the real vendor, and never averages vendors", () => {
    const specs = listProductEvalScenarios().filter((s) => s.id === "m1" || s.id === "c1");
    const sha = computeGraderFingerprint(specs);
    const outcome = (vendor: "claude" | "codex", spec: EvalScenarioSpec, versionLabel: string, trialIndex: number, pass: boolean): TrialOutcome => ({
      scenarioId: spec.id,
      dimension: spec.dimension,
      suite: spec.suite,
      split: spec.split,
      versionLabel,
      commit: versionLabel,
      vendor,
      model: "default",
      effort: null,
      trialIndex,
      envError: null,
      checks: spec.checkIds.map((id) => ({ id, title: id, status: pass ? "pass" : "fail", reason: "", evidence: [] })),
      efficiency: { turns: 1, toolCalls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turnUsage: [], prefixStable: null },
      promptSha256: null,
      graderSha256: sha,
    });
    const outcomes = specs.flatMap((spec) =>
      [0, 1, 2].flatMap((i) => [
        outcome("claude", spec, "base", i, true),
        outcome("claude", spec, "head", i, true),
        outcome("codex", spec, "base", i, true),
        outcome("codex", spec, "head", i, false),
      ]),
    );
    const cards = evaluateByVendor({
      runId: "r1",
      vendors: ["claude", "codex"],
      base: { ref: "main", commit: "base" },
      head: { ref: "feature", commit: "head" },
      specsByVendor: new Map([["claude", specs], ["codex", specs]]),
      outcomes,
    });
    expect(cards.map((c) => c.vendor)).toEqual(["claude", "codex"]);
    expect(cards.every((c) => c.dimensions.some((d) => d.dimension === "memory"))).toBe(true);
    expect(cards[0]!.verdict).toBe("pass");
    expect(cards[1]!.verdict).toBe("regressed");
    expect(cards.every((c) => c.scenarioAggregates.every((a) => a.head?.nTotal === 3))).toBe(true);
  });

  it("runs Tier 1 harness, writes baseline ledger, and renders scorecard", () => {
    const outFile = join(root, "tier1-report.md");
    const ledgerFile = join(root, "baseline.jsonl");
    const harness = spawnSync(
      process.execPath,
      [CLI, "harness", "--no-real-cli", "--out", outFile, "--ledger", ledgerFile],
      { encoding: "utf8" },
    );
    expect(harness.status, `${harness.stdout}\n${harness.stderr}`).toBe(0);
    expect(existsSync(outFile)).toBe(true);
    expect(existsSync(ledgerFile)).toBe(true);
    for (const dim of CAPABILITY_DIMENSIONS) {
      expect(harness.stdout).toContain(`| ${dim} |`);
    }
    expect(harness.stdout).toContain("Release Gate: `PASS`");

    const rendered = spawnSync(
      process.execPath,
      [CLI, "scorecard", "--ledger", ledgerFile, "--format", "terminal"],
      { encoding: "utf8" },
    );
    expect(rendered.status, `${rendered.stdout}\n${rendered.stderr}`).toBe(0);
    expect(rendered.stdout).toContain("Bellwood Product Capability Scorecard");
  });

  it("runs scripted compare across two refs and writes six-dimension scorecard.json and summary.md", () => {
    const kind = canSpawnWorkers ? "positive" : "nothing";
    const r = spawnSync(
      process.execPath,
      [CLI, "compare", "--base", "HEAD", "--head", "HEAD", "--scripted", kind, "--scenario", "s3a-tray", "--root", root],
      { encoding: "utf8" },
    );
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    const [runId] = readdirSync(join(root, "runs"));
    const runDir = join(root, "runs", runId!);
    const summary = JSON.parse(readFileSync(join(runDir, "summary.json"), "utf8")) as Summary;
    const [scorecard] = JSON.parse(readFileSync(join(runDir, "scorecard.json"), "utf8")) as CapabilityScorecard[];
    expect(summary.trials.map((t) => t.version).sort()).toEqual(["base", "head"]);
    expect(existsSync(join(runDir, "summary.md"))).toBe(true);
    expect(scorecard!.vendor).toBe("claude");
    expect(scorecard!.dimensions).toHaveLength(CAPABILITY_DIMENSIONS.length);
    // k=1 exploratory scripted run must not pass the multi-trial release gate.
    expect(scorecard!.verdict).toBe("inconclusive");
    expect(scorecard!.releaseGatePass).toBe(false);
    expect(r.stdout).toContain("Bellwood Product Capability Scorecard");
    if (kind === "positive") {
      const s3a = scenarioById("s3a-tray");
      const kindOf = (id: string) => s3a.checks.find((d) => d.id === id)?.kind;
      for (const t of summary.trials) {
        expect(t.checks.filter((c) => (kindOf(c.id) === undefined ? c.status !== "pass" : kindOf(c.id) === "guard" ? c.status === "fail" : false))).toEqual([]);
      }
    }
    expect(readdirSync(join(root, "v")).length).toBe(1);
  });

  it("runs compare with --holdout-dir and --scenario <holdout-id> without crashing and honors --require-gate", () => {
    const holdoutDir = join(root, "holdout-cli-e2e");
    const holdoutRoot = mkdtempSync(join(shortTmp(), "ah-eh-"));
    mkdirSync(holdoutDir, { recursive: true });
    try {
      const holdoutSpec: EvalScenarioSpec = {
        id: "holdout-orch-1",
        title: "Holdout PM orchestration check",
        dimension: "orchestration",
        tier: "replay",
        suite: "regression",
        split: "holdout",
        gateLevel: "rc_blocking",
        targetRole: "pm",
        entryPoints: ["daemon", "hub_cli"],
        minimumTrials: 3,
        triggers: ["src/daemon/prompt.ts"],
        checkIds: ["H1"],
      };
      writeFileSync(join(holdoutDir, "holdout-orch-1.json"), JSON.stringify(holdoutSpec), "utf8");

      const r = spawnSync(
        process.execPath,
        [
          CLI,
          "compare",
          "--base",
          "HEAD",
          "--head",
          "HEAD",
          "--scripted",
          "nothing",
          "--holdout-dir",
          holdoutDir,
          "--scenario",
          "holdout-orch-1",
          "--root",
          holdoutRoot,
          "--require-gate",
        ],
        { encoding: "utf8" },
      );
      // k=1 exploratory scripted run has releaseGatePass=false, so --require-gate exits 1 while producing a valid scorecard.
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
      const [runId] = readdirSync(join(holdoutRoot, "runs"));
      const runDir = join(holdoutRoot, "runs", runId!);
      const [scorecard] = JSON.parse(readFileSync(join(runDir, "scorecard.json"), "utf8")) as CapabilityScorecard[];
      expect(scorecard!.scenarioAggregates.map((a) => a.scenarioId)).toEqual(["holdout-orch-1"]);
      expect(scorecard!.scenarioAggregates[0]?.head?.split).toBe("holdout");
      expect(scorecard!.verdict).toBe("inconclusive");
      expect(scorecard!.releaseGatePass).toBe(false);
    } finally {
      rmSync(holdoutRoot, { recursive: true, force: true });
    }
  });
});
