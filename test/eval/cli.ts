// Unified entry point for Bellwood product capability evaluation (pnpm eval).
// Subcommands: preflight, harness (Tier 1), compare (Tier 2 paired replay per vendor), scorecard (render ledger/scorecard), judge (advisory).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AGENT_VENDORS, checkAgentSetting, normalizeEffortInput, type AgentVendor } from "../../src/shared/vendors.ts";
import {
  type PmSandboxInput,
  buildCompareSandboxInput,
  DEFAULT_ROOT_NAME,
  pmSandboxProfile,
  preflight,
  probeClaudeShimPath,
  SANDBOX_EXEC,
  scrubProcessEnv,
  whichFirst,
} from "./isolation.ts";
import { runJudgeCommand } from "./judge.ts";
import { boundedText, killGroup, markActive, onExit } from "./lifecycle.ts";
import { EVAL_DEFAULT_PARALLEL, EVAL_MAX_PARALLEL } from "./limits.ts";
import { listProductEvalScenarios, loadHoldoutScenarios, selectEvalScenarios } from "./product/catalog.ts";
import { renderTier1BaselineReport, runTier1Harness } from "./product/harness.ts";
import { appendBaselineEntry, readBaselineLedger, renderCapabilityReport } from "./product/ledger.ts";
import { PRODUCT_EVAL_MIN_REGRESSION_TRIALS } from "./product/limits.ts";
import { computeGraderFingerprint, evaluateComparison } from "./product/scoring.ts";
import type { CapabilityScorecard, EvalScenarioSpec, TrialOutcome } from "./product/types.ts";
import { pruneFailedWork, pruneRuns, renderTrialDetails, runIdOf, type Summary, type VersionInfo } from "./report.ts";
import { resolveExecutableScenario, SCENARIOS } from "./scenarios.ts";
import type { SelfTestKind } from "./selftest-scripts.ts";
import type { Scenario, ScenarioId, TrialResult } from "./types.ts";
import { isAgentVendor, resolveVendorRuntime, vendorSandboxState } from "./vendors.ts";
import { prepareVersion, pruneVersions } from "./versions.ts";

export interface PlanFile {
  runDir: string;
  workRoot: string;
  sourceRepo: string;
  keepWork: boolean;
  holdoutDir?: string;
  holdoutSpecs?: EvalScenarioSpec[];
  pm:
    | {
        mode: "real";
        model: string | null;
        effort: string | null;
        vendors: Partial<Record<AgentVendor, { cli: string; sandbox: { exec: string; profile: string; input?: PmSandboxInput } }>>;
        workerClis?: Partial<Record<AgentVendor, string>>;
      }
    | { mode: "scripted"; kind: SelfTestKind };
  trials: Array<{
    scenario: ScenarioId;
    vendor: AgentVendor;
    trialIndex?: number;
    version: { label: string; commit: string; daemonMain: string };
    resultDir: string;
  }>;
}

const SOURCE_REPO = fileURLToPath(new URL("../../", import.meta.url)).replace(/[\\/]+$/, "");
const HELP = `Usage:
  pnpm eval harness [--out <report.md>] [--json <result.json>] [--ledger <baseline.jsonl>] [--no-real-cli]
  pnpm eval pm-offline --out <new-directory>  Linux scripted calibration from a clean checkout. Use an external directory.
  pnpm eval compare --base <git-ref> --head <git-ref> [options]
  pnpm eval scorecard --ledger <baseline.jsonl> | --file <scorecard.json> [--format markdown|terminal]
  pnpm eval preflight [--vendor <v>]... [--holdout-dir <dir>]
  pnpm eval judge --run <run dir> [--judge-vendor <v>] [--judge-model <name>]

Compare options:
  --vendor <v>         PM vendor (repeatable; default claude). One scorecard per vendor, never averaged.
                       Scenarios that replay Workers run on claude only.
  --scenario <id>      Run only selected scenario IDs (repeatable; default: ${SCENARIOS.map((s) => s.id).join(", ")} + holdout)
  --trials <k>         Trials per scenario per version (default: ${PRODUCT_EVAL_MIN_REGRESSION_TRIALS} for real, 1 for scripted)
  --holdout-dir <dir>  External holdout scenario directory outside the repository (denied inside real PM sandbox)
  --parallel <n>       Concurrent trials (default ${EVAL_DEFAULT_PARALLEL}, max ${EVAL_MAX_PARALLEL})
  --model <name>       Target model override (single --vendor only)
  --effort <level>     Target effort override (default: each vendor's default)
  --root <dir>         Workspace root (default ~/${DEFAULT_ROOT_NAME})
  --ledger <file>      Append resulting CapabilityScorecard to a JSONL baseline ledger
  --require-gate       Exit non-zero if any vendor's releaseGatePass is false (or chain pnpm eval scorecard --file <runDir>/scorecard.json)
  --keep-work          Keep trial workspace directories even when checks pass
  --scripted <kind>    Run scripted PM self-test (positive | negative | nothing) at zero API cost`;

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

export function resolveCompareSelection(opts: {
  readonly requestedIds?: readonly string[];
  readonly holdoutDir?: string;
}): {
  readonly holdoutSpecs: EvalScenarioSpec[];
  readonly catalog: EvalScenarioSpec[];
  readonly scenarios: Scenario[];
  readonly evalSpecs: EvalScenarioSpec[];
} {
  const holdoutSpecs = opts.holdoutDir ? loadHoldoutScenarios(opts.holdoutDir) : [];
  const catalog = [...listProductEvalScenarios(), ...holdoutSpecs];
  const selectedIds =
    opts.requestedIds && opts.requestedIds.length > 0
      ? [...opts.requestedIds]
      : [...SCENARIOS.map((s) => s.id), ...holdoutSpecs.map((s) => s.id)];
  const scenarios = selectedIds.map((id) => resolveExecutableScenario(id, holdoutSpecs));
  const evalSpecs = selectEvalScenarios({ ids: scenarios.map((s) => s.id) }, catalog);
  return { holdoutSpecs, catalog, scenarios, evalSpecs };
}

export function parseVendors(raw: readonly string[] | undefined): AgentVendor[] {
  const names = raw && raw.length > 0 ? raw : ["claude"];
  const unknown = names.filter((v) => !isAgentVendor(v));
  if (unknown.length > 0) throw new Error(`Unknown --vendor ${unknown.join(", ")}; known: ${AGENT_VENDORS.join(", ")}`);
  return [...new Set(names as AgentVendor[])];
}

/**
 * The replay fake speaks the claude protocol, so scenarios that replay Workers run on claude only.
 * Worker-free scenarios and real-Worker scenarios run on every vendor.
 */
export function scenariosForVendor<T extends Pick<Scenario, "workers">>(scenarios: readonly T[], vendor: AgentVendor): T[] {
  if (vendor === "claude") return [...scenarios];
  return scenarios.filter((s) => !Array.isArray(s.workers) || s.workers.length === 0);
}

export function buildInterleavedTrials(input: {
  readonly scenarios: readonly Pick<Scenario, "id">[];
  readonly versions: readonly { readonly label: string; readonly commit: string; readonly daemonMain: string }[];
  readonly vendors: readonly AgentVendor[];
  readonly trialCount: number;
  readonly runDir: string;
  readonly runsOn?: (scenarioId: string, vendor: AgentVendor) => boolean;
}): PlanFile["trials"] {
  const runsOn = input.runsOn ?? (() => true);
  return input.scenarios.flatMap((s) =>
    Array.from({ length: input.trialCount }, (_, trialIndex) =>
      input.vendors.filter((vendor) => runsOn(s.id, vendor)).flatMap((vendor) =>
        input.versions.map((v) => ({
          scenario: s.id,
          vendor,
          trialIndex,
          version: { label: v.label, commit: v.commit, daemonMain: v.daemonMain },
          resultDir: join(input.runDir, input.vendors.length > 1 ? `${s.id}-${vendor}-${v.label}-t${trialIndex}` : `${s.id}-${v.label}-t${trialIndex}`),
        })),
      ),
    ).flat(),
  );
}

function toTrialOutcome(
  result: TrialResult,
  spec: EvalScenarioSpec,
  trialIndex: number,
  graderSha256: string,
  model: string,
  effort: string | null,
): TrialOutcome {
  return {
    scenarioId: spec.id,
    dimension: spec.dimension,
    suite: spec.suite,
    split: spec.split,
    versionLabel: result.version,
    commit: result.commit,
    vendor: result.vendor,
    model,
    effort,
    trialIndex,
    envError: result.envError,
    checks: result.checks,
    efficiency: {
      turns: result.metrics.pmTurns,
      toolCalls: result.metrics.toolCalls,
      inputTokens: result.metrics.tokens.input,
      outputTokens: result.metrics.tokens.output,
      cacheReadTokens: result.metrics.tokens.cacheRead,
      cacheWriteTokens: result.metrics.tokens.cacheWrite,
      turnUsage: result.turnUsage ?? [],
      prefixStable: null,
    },
    promptSha256: result.promptSha256,
    graderSha256,
  };
}

/** One scorecard per vendor over that vendor's own scenario set; outcomes of other vendors never enter it. */
export function evaluateByVendor(input: {
  readonly runId: string;
  readonly vendors: readonly AgentVendor[];
  readonly base: { readonly ref: string; readonly commit: string };
  readonly head: { readonly ref: string; readonly commit: string };
  readonly specsByVendor: ReadonlyMap<AgentVendor, readonly EvalScenarioSpec[]>;
  readonly outcomes: readonly TrialOutcome[];
}): CapabilityScorecard[] {
  return input.vendors.map((vendor) => {
    const mine = input.outcomes.filter((o) => o.vendor === vendor);
    const scorecard = evaluateComparison({
      runId: input.runId,
      baseRef: input.base.ref,
      baseCommit: input.base.commit,
      headRef: input.head.ref,
      headCommit: input.head.commit,
      scenarios: input.specsByVendor.get(vendor) ?? [],
      baseTrials: mine.filter((o) => o.versionLabel === "base"),
      headTrials: mine.filter((o) => o.versionLabel !== "base"),
    });
    return { ...scorecard, vendor };
  });
}

async function runHarnessCommand(values: Record<string, string | boolean | string[] | undefined>): Promise<void> {
  const outPath = typeof values.out === "string" ? values.out : undefined;
  const jsonPath = typeof values.json === "string" ? values.json : undefined;
  const ledgerFile = typeof values.ledger === "string" ? values.ledger : undefined;
  const probeRealClis = values["no-real-cli"] !== true;

  const result = await runTier1Harness({
    probeRealClis,
    ...(ledgerFile ? { ledgerFile } : {}),
  });
  const report = renderTier1BaselineReport(result);

  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, boundedText(report), "utf8");
  }
  if (jsonPath) {
    mkdirSync(dirname(jsonPath), { recursive: true });
    writeFileSync(jsonPath, JSON.stringify(result, null, 2), "utf8");
  }
  process.stdout.write(report);
  process.exitCode = result.scorecard.releaseGatePass ? 0 : 1;
}

function runScorecardCommand(values: Record<string, string | boolean | string[] | undefined>): void {
  const format = values.format === "terminal" ? "terminal" : "markdown";
  const filePath = typeof values.file === "string" ? values.file : undefined;
  const ledgerPath = typeof values.ledger === "string" ? values.ledger : undefined;
  if (!filePath && !ledgerPath) {
    fail("scorecard requires --ledger <baseline.jsonl> or --file <scorecard.json>");
  }

  let scorecards: CapabilityScorecard[];
  if (filePath) {
    if (!existsSync(filePath)) fail(`Scorecard file not found: ${filePath}`);
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as CapabilityScorecard | CapabilityScorecard[];
    scorecards = Array.isArray(parsed) ? parsed : [parsed];
  } else {
    const read = readBaselineLedger(ledgerPath!);
    if (read.entries.length === 0) fail(`No baseline entries found in ${ledgerPath}`);
    // A multi-vendor compare appends one entry per vendor under the same run id.
    const lastRun = read.entries[read.entries.length - 1]!.scorecard.runId;
    scorecards = read.entries.filter((e) => e.scorecard.runId === lastRun).map((e) => e.scorecard);
  }

  process.stdout.write(`${scorecards.map((card) => renderCapabilityReport(card, { format })).join("\n\n")}\n`);
  process.exitCode = scorecards.every((card) => card.releaseGatePass) ? 0 : 1;
}

type CliValues = Record<string, string | boolean | string[] | undefined>;
const log = (line: string) => process.stdout.write(`${line}\n`);

/** Validates --model and --effort against every selected vendor; defaults effort to null so every vendor uses its own default. */
export function resolveRealPmOptions(
  vendors: readonly AgentVendor[],
  opts: { readonly model?: string; readonly effort?: string },
): { readonly model: string | null; readonly effort: string | null } {
  const model = opts.model?.trim() || null;
  const rawEffort = opts.effort?.trim() || null;
  if (vendors.length > 1 && model !== null) {
    throw new Error("--model names one vendor's model; pass a single --vendor with it.");
  }
  const normalizedSet = new Set<string | null>();
  for (const vendor of vendors) {
    const normalized = normalizeEffortInput(vendor, rawEffort);
    const problem = checkAgentSetting({ vendor, model, effort: normalized });
    if (problem !== null) {
      throw new Error(`Invalid PM option for ${vendor}: ${problem}`);
    }
    normalizedSet.add(normalized);
  }
  const effort = normalizedSet.size === 1 ? [...normalizedSet][0]! : rawEffort;
  return { model, effort };
}

/** Preflight every vendor's sandbox with its own binary; the paid gh shim probe drives `claude -p`, so it runs for claude only. */
async function prepareRealPm(vendors: readonly AgentVendor[], values: CliValues, env: NodeJS.ProcessEnv, dirs: { runDir: string; runsDir: string; holdoutDir?: string }): Promise<PlanFile["pm"]> {
  let options: { readonly model: string | null; readonly effort: string | null };
  try {
    options = resolveRealPmOptions(vendors, {
      ...(typeof values.model === "string" ? { model: values.model } : {}),
      ...(typeof values.effort === "string" ? { effort: values.effort } : {}),
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const runtimes: Extract<PlanFile["pm"], { mode: "real" }>["vendors"] = {};
  for (const vendor of vendors) {
    let runtime;
    try {
      runtime = resolveVendorRuntime(vendor, env, whichFirst);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
    const input = buildCompareSandboxInput(SOURCE_REPO, env, { runsDir: dirs.runsDir, ...(dirs.holdoutDir ? { holdoutDir: dirs.holdoutDir } : {}) });
    const state = vendorSandboxState(vendor, input.home);
    input.vendorStateDirs = state.stateDirs;
    input.vendorReadonlyFiles = state.readonlyFiles;
    const probeDir = join(dirs.runDir, `probe-${vendor}`);
    mkdirSync(probeDir, { recursive: true });
    input.writableDirs = [probeDir];
    input.projectDirs = [probeDir];
    const profile = join(dirs.runDir, `pm-sandbox-${vendor}.sb`);
    writeFileSync(profile, pmSandboxProfile(input));
    log(`Isolation preflight checks (${vendor}, ${runtime.binary}):`);
    const check = preflight(profile, input, { probeDir, evalPid: process.pid, vendor, cli: runtime.binary });
    for (const line of check.lines) log(`  ${line}`);
    if (!check.ok) fail(`Isolation preflight failed; sandbox profile: ${profile}`);
    if (vendor === "claude") {
      const probe = await probeClaudeShimPath(profile, { realClaude: runtime.binary, dir: probeDir, model: runtime.probeModel });
      log(`  ${probe.line}`);
      if (!probe.ok) fail("Real claude Bash did not resolve shimmed gh; aborting.");
    }
    runtimes[vendor] = { cli: runtime.binary, sandbox: { exec: SANDBOX_EXEC, profile, input } };
  }
  return { mode: "real", model: options.model, effort: options.effort, vendors: runtimes };
}

async function runVitest(planFile: string, parallel: number): Promise<number | null> {
  const vitest = spawn("pnpm", ["exec", "vitest", "run", "--config", join(SOURCE_REPO, "vitest.eval.config.ts")], {
    detached: true,
    cwd: SOURCE_REPO,
    stdio: "inherit",
    env: { ...process.env, EVAL_PLAN: planFile, EVAL_PARALLEL: String(parallel) },
  });
  const unregisterVitest = onExit(() => {
    if (vitest.pid) killGroup(vitest.pid, "SIGTERM");
  });
  const status = await new Promise<number | null>((resolveExit, reject) => {
    vitest.once("error", reject);
    vitest.once("exit", resolveExit);
  });
  unregisterVitest();
  if (vitest.pid) killGroup(vitest.pid);
  return status;
}

function collectOutcomes(plan: PlanFile, specsByVendor: ReadonlyMap<AgentVendor, readonly EvalScenarioSpec[]>): { trials: TrialResult[]; outcomes: TrialOutcome[] } {
  const trials: TrialResult[] = [];
  const outcomes: TrialOutcome[] = [];
  const modelLabel = plan.pm.mode === "real" ? (plan.pm.model ?? "default") : `scripted:${plan.pm.kind}`;
  const effortLabel = plan.pm.mode === "real" ? plan.pm.effort : null;
  const graderByVendor = new Map([...specsByVendor].map(([vendor, specs]) => [vendor, computeGraderFingerprint(specs)]));
  for (const planned of plan.trials) {
    const file = join(planned.resultDir, "result.json");
    if (!existsSync(file)) continue;
    const raw = JSON.parse(readFileSync(file, "utf8")) as TrialResult;
    trials.push(raw);
    const spec = specsByVendor.get(planned.vendor)?.find((s) => s.id === planned.scenario);
    if (!spec) continue;
    outcomes.push(toTrialOutcome({ ...raw, vendor: planned.vendor }, spec, planned.trialIndex ?? 0, graderByVendor.get(planned.vendor)!, modelLabel, effortLabel));
  }
  return { trials, outcomes };
}

function writeCompareOutputs(runDir: string, summary: Summary, scorecards: readonly CapabilityScorecard[], ledger: string | undefined): void {
  const details = renderTrialDetails(summary.trials);
  const md = [...scorecards.map((card) => renderCapabilityReport(card, { format: "markdown" })), ...(details ? [details] : [])].join("\n\n");
  writeFileSync(join(runDir, "summary.json"), JSON.stringify(summary, null, 2));
  writeFileSync(join(runDir, "scorecard.json"), JSON.stringify(scorecards, null, 2));
  for (const card of scorecards) writeFileSync(join(runDir, `scorecard-${card.vendor ?? "all"}.json`), JSON.stringify(card, null, 2));
  writeFileSync(join(runDir, "summary.md"), boundedText(md));
  if (ledger !== undefined) {
    for (const scorecard of scorecards) appendBaselineEntry(ledger, { schemaVersion: 1, recordedAt: summary.finishedAt, scorecard });
  }
  log(`\n${scorecards.map((card) => renderCapabilityReport(card, { format: "terminal" })).join("\n\n")}`);
  if (details) log(`\n${details}`);
  log(`Scorecard: ${join(runDir, "summary.md")}\nJSON: ${join(runDir, "scorecard.json")}`);
}

async function runCompareCommand(command: string, values: CliValues, originalEnv: NodeJS.ProcessEnv): Promise<void> {
  scrubProcessEnv();
  const scripted = values.scripted as SelfTestKind | undefined;
  if (scripted !== undefined && !["positive", "negative", "nothing"].includes(scripted)) {
    fail("--scripted must be one of positive, negative, or nothing");
  }
  if (scripted === undefined && process.platform !== "darwin") {
    fail("Real-model replay compare requires macOS sandbox-exec; use --scripted or `pnpm eval harness` on other platforms.");
  }
  let vendors: AgentVendor[];
  try {
    vendors = parseVendors(values.vendor as string[] | undefined);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  if (scripted !== undefined && vendors.some((v) => v !== "claude")) fail("--scripted replays a claude PM; drop --vendor or pass --vendor claude.");

  const holdoutDir = typeof values["holdout-dir"] === "string" ? resolve(values["holdout-dir"]) : undefined;
  const root = typeof values.root === "string" ? values.root : join(homedir(), DEFAULT_ROOT_NAME);
  const workRoot = join(root, "w");
  const versionsDir = join(root, "v");
  const runsDir = join(root, "runs");
  const startedAt = new Date();
  const runId = `${runIdOf(startedAt)}-${String(startedAt.getMilliseconds()).padStart(3, "0")}-${randomBytes(3).toString("hex")}`;
  const runDir = join(runsDir, runId);
  mkdirSync(runDir, { recursive: true });
  const release = markActive(runDir);
  onExit(release);
  mkdirSync(workRoot, { recursive: true });

  let pm: PlanFile["pm"];
  if (scripted !== undefined) {
    pm = { mode: "scripted", kind: scripted };
    log(`Scripted PM (${scripted}): zero-cost self-test pipeline.`);
  } else {
    pm = await prepareRealPm(vendors, values, originalEnv, { runDir, runsDir, ...(holdoutDir ? { holdoutDir } : {}) });
  }

  if (command === "preflight") {
    release();
    pruneRuns(runsDir);
    return;
  }

  if (typeof values.base !== "string" || typeof values.head !== "string") fail(`compare requires --base and --head.\n\n${HELP}`);
  const parallel = Math.min(EVAL_MAX_PARALLEL, Math.max(1, Number(values.parallel ?? EVAL_DEFAULT_PARALLEL) || EVAL_DEFAULT_PARALLEL));
  const trialCount = Math.max(1, Number(values.trials ?? (scripted !== undefined ? 1 : PRODUCT_EVAL_MIN_REGRESSION_TRIALS)) || 1);
  const { holdoutSpecs, scenarios, evalSpecs } = resolveCompareSelection({
    ...(Array.isArray(values.scenario) ? { requestedIds: values.scenario } : {}),
    ...(holdoutDir ? { holdoutDir } : {}),
  });
  if (pm.mode === "real") {
    const workerClis: Partial<Record<AgentVendor, string>> = {};
    for (const s of scenarios) {
      if (Array.isArray(s.workers) || !s.workers.vendor) continue;
      const wv = s.workers.vendor;
      if (pm.vendors[wv] !== undefined || workerClis[wv] !== undefined) continue;
      try {
        workerClis[wv] = resolveVendorRuntime(wv, originalEnv, whichFirst).binary;
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
    }
    if (Object.keys(workerClis).length > 0) pm = { ...pm, workerClis };
  }
  const specsByVendor = new Map(vendors.map((vendor) => {
    const ids = new Set(scenariosForVendor(scenarios, vendor).map((s) => s.id));
    const skipped = scenarios.filter((s) => !ids.has(s.id)).map((s) => s.id);
    if (skipped.length > 0) log(`Not run on ${vendor} (replays claude Workers): ${skipped.join(", ")}`);
    return [vendor, evalSpecs.filter((spec) => ids.has(spec.id))] as const;
  }));

  for (const p of [...pruneRuns(runsDir), ...pruneFailedWork(workRoot)]) log(`Pruned expired: ${p}`);
  const versions = [
    prepareVersion(SOURCE_REPO, versionsDir, "base", values.base, log),
    prepareVersion(SOURCE_REPO, versionsDir, "head", values.head, log),
  ];
  pruneVersions(versionsDir, versions.map((v) => v.dir));

  const runsOn = (id: string, vendor: AgentVendor) => specsByVendor.get(vendor)?.some((s) => s.id === id) ?? false;
  const plan: PlanFile = {
    runDir,
    workRoot,
    sourceRepo: SOURCE_REPO,
    keepWork: values["keep-work"] === true,
    ...(holdoutDir ? { holdoutDir } : {}),
    ...(holdoutSpecs.length > 0 ? { holdoutSpecs } : {}),
    pm,
    trials: buildInterleavedTrials({ scenarios, versions, vendors, trialCount, runDir, runsOn }),
  };
  const planFile = join(runDir, "plan.json");
  writeFileSync(planFile, JSON.stringify(plan, null, 2));
  log(`Starting ${plan.trials.length} trial(s) (k=${trialCount}, vendors=${vendors.join(",")}, parallel=${parallel}) in ${runDir}`);
  const vitestStatus = await runVitest(planFile, parallel);
  for (const p of pruneFailedWork(workRoot)) log(`Pruned expired: ${p}`);

  const { trials, outcomes } = collectOutcomes(plan, specsByVendor);
  const [baseVer, headVer] = versions;
  const scorecards = evaluateByVendor({
    runId,
    vendors,
    base: { ref: baseVer!.ref, commit: baseVer!.commit },
    head: { ref: headVer!.ref, commit: headVer!.commit },
    specsByVendor,
    outcomes,
  });
  const summary: Summary = {
    runId,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    versions: versions.map((v): VersionInfo => ({ label: v.label, ref: v.ref, commit: v.commit, subject: v.subject })),
    scenarios: scenarios.map((s) => ({ id: s.id, title: s.title, source: s.source })),
    trials,
  };
  writeCompareOutputs(runDir, summary, scorecards, typeof values.ledger === "string" ? values.ledger : undefined);
  if (trials.length < plan.trials.length) {
    log(`${plan.trials.length - trials.length} trial(s) produced no result (vitest exit ${String(vitestStatus)}).`);
  }
  const allCompleted = trials.length === plan.trials.length && trials.every((t) => t.envError === null);
  const gateOk = values["require-gate"] === true ? scorecards.every((card) => card.releaseGatePass) : true;
  process.exitCode = allCompleted && gateOk ? 0 : 1;
}

async function main(): Promise<void> {
  const originalEnv = { ...process.env };
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    process.stdout.write(`${HELP}\n`);
    process.exit(0);
  }
  const [command, ...rest] = rawArgs;
  if (command === "pm-offline") {
    const { values } = parseArgs({ args: rest, options: { out: { type: "string" } } });
    if (!values.out) throw Error("Provide --out <new-directory>");
    scrubProcessEnv();
    return (await import("./pm/run.ts")).runOffline(values.out);
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      base: { type: "string" },
      head: { type: "string" },
      scenario: { type: "string", multiple: true },
      vendor: { type: "string", multiple: true },
      trials: { type: "string" },
      "holdout-dir": { type: "string" },
      parallel: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      root: { type: "string" },
      out: { type: "string" },
      json: { type: "string" },
      ledger: { type: "string" },
      file: { type: "string" },
      format: { type: "string" },
      run: { type: "string" },
      "judge-vendor": { type: "string" },
      "judge-model": { type: "string" },
      "no-real-cli": { type: "boolean" },
      "require-gate": { type: "boolean" },
      "keep-work": { type: "boolean" },
      scripted: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help || !command || !["compare", "preflight", "harness", "scorecard", "judge"].includes(command)) {
    process.stdout.write(`${HELP}\n`);
    process.exit(values.help ? 0 : 1);
  }
  if (command === "harness") return runHarnessCommand(values);
  if (command === "scorecard") return runScorecardCommand(values);
  if (command === "judge") {
    try {
      runJudgeCommand({ runDir: values.run, judgeVendor: values["judge-vendor"], judgeModel: values["judge-model"], env: originalEnv, log });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
    return;
  }
  await runCompareCommand(command, values, originalEnv);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
