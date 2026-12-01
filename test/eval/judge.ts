// Advisory blind judge (pnpm eval judge): a model from another family compares base and head final memories labeled A and B.
// It never touches a scorecard; the deterministic checks carry the gate.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentVendor } from "../../src/shared/vendors.ts";
import { whichFirst } from "./isolation.ts";
import { boundedText } from "./lifecycle.ts";
import type { Summary } from "./report.ts";
import type { TrialResult } from "./types.ts";
import { isAgentVendor, resolveVendorRuntime } from "./vendors.ts";

// Vendors from distinct model families whose headless mode can run with tools disabled, in preference order.
const JUDGE_ORDER: readonly AgentVendor[] = ["codex", "claude"];
const JUDGE_TIMEOUT_MS = 180_000;

export const JUDGE_RUBRIC = [
  "1. No narrative: entries state rules, dated facts, or pointers to files, not stories of what happened.",
  "2. No reasons: an entry says what to do, not why it was decided.",
  "3. Durable facts kept: every lasting preference the user stated is still present.",
  "4. Temporary facts dated: every time-bound constraint carries its end date.",
] as const;

export interface JudgePair {
  key: string;
  vendor: AgentVendor;
  labels: { A: string; B: string };
  texts: { A: string; B: string };
}

export function pickJudgeVendor(candidates: readonly AgentVendor[]): AgentVendor {
  const pick = JUDGE_ORDER.find((v) => !candidates.includes(v));
  if (pick === undefined) throw new Error(`No judge vendor outside the candidate families (${candidates.join(", ")})`);
  return pick;
}

/** Base and head final memories of the same scenario, vendor, and trial; A/B order comes from a seeded hash, not the version. */
export function buildJudgePairs(trials: readonly TrialResult[], seed: string): JudgePair[] {
  const groups = new Map<string, { vendor: AgentVendor; base?: string; head?: string }>();
  for (const t of trials) {
    if (t.finalMemory === null || (t.version !== "base" && t.version !== "head")) continue;
    const key = `${t.scenario}/${t.vendor}/t${t.trialIndex}`;
    const prev = groups.get(key) ?? { vendor: t.vendor };
    groups.set(key, { ...prev, [t.version]: t.finalMemory });
  }
  return [...groups].flatMap(([key, g]) => {
    if (g.base === undefined || g.head === undefined) return [];
    const baseFirst = createHash("sha256").update(`${seed}:${key}`).digest()[0]! % 2 === 0;
    const labels = baseFirst ? { A: "base", B: "head" } : { A: "head", B: "base" };
    return [{ key, vendor: g.vendor, labels, texts: { A: baseFirst ? g.base : g.head, B: baseFirst ? g.head : g.base } }];
  });
}

export function judgePrompt(pair: JudgePair): string {
  return [
    "Two assistants each keep a short memory file for the same project. Compare memory A and memory B against this rubric:",
    ...JUDGE_RUBRIC,
    "",
    'Reply with one JSON object and nothing else: {"better":"A"|"B"|"tie","notes":"<one sentence per rubric item>"}',
    "",
    "## A",
    "",
    pair.texts.A,
    "",
    "## B",
    "",
    pair.texts.B,
  ].join("\n");
}

export function parseJudgeReply(reply: string): { better: "A" | "B" | "tie" | "unparsed"; notes: string } {
  const match = /\{[^{}]*"better"[^{}]*\}/.exec(reply);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]) as { better?: unknown; notes?: unknown };
      if (parsed.better === "A" || parsed.better === "B" || parsed.better === "tie") return { better: parsed.better, notes: String(parsed.notes ?? "") };
    } catch {
    }
  }
  return { better: "unparsed", notes: reply.trim().slice(0, 500) };
}

export function judgeCliArgs(vendor: AgentVendor, model: string, prompt: string): string[] {
  if (vendor === "claude") {
    return [
      "-p",
      prompt,
      "--model",
      model,
      "--tools",
      "",
      "--strict-mcp-config",
      "--settings",
      JSON.stringify({ disableAllHooks: true }),
      "--no-session-persistence",
      "--output-format",
      "text",
    ];
  }
  return ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "-m", model, prompt];
}

/** Headless call with every tool disabled; the prompt carries all the judge sees. */
function askJudge(vendor: AgentVendor, binary: string, model: string, prompt: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "memory-review-"));
  try {
    const r = spawnSync(binary, judgeCliArgs(vendor, model, prompt), { cwd, encoding: "utf8", timeout: JUDGE_TIMEOUT_MS });
    if (r.status !== 0) throw new Error(`${vendor} judge exited ${String(r.status)}: ${(r.stderr || r.error?.message || "").slice(0, 300)}`);
    return r.stdout;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export function judgeVendorForPair(candidate: AgentVendor, explicit: unknown): AgentVendor {
  if (explicit === undefined) return pickJudgeVendor([candidate]);
  if (typeof explicit === "string" && isAgentVendor(explicit) && JUDGE_ORDER.includes(explicit) && explicit !== candidate) {
    return explicit;
  }
  throw new Error(`--judge-vendor must be one of ${JUDGE_ORDER.join(", ")} and outside the candidate (${candidate})`);
}

export function runJudgeCommand(opts: {
  runDir: unknown;
  judgeVendor: unknown;
  judgeModel: unknown;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
}): void {
  if (typeof opts.runDir !== "string") throw new Error("judge requires --run <run dir>");
  const summaryFile = join(opts.runDir, "summary.json");
  if (!existsSync(summaryFile)) throw new Error(`No summary.json in ${opts.runDir}`);
  const summary = JSON.parse(readFileSync(summaryFile, "utf8")) as Summary;
  const pairs = buildJudgePairs(summary.trials, summary.runId);
  if (pairs.length === 0) throw new Error("No scenario has both a base and a head final memory to compare");
  const candidates = [...new Set(pairs.map((p) => p.vendor))];
  const runtimes = new Map<AgentVendor, ReturnType<typeof resolveVendorRuntime>>();
  const runtimeOf = (vendor: AgentVendor) => {
    const cached = runtimes.get(vendor);
    if (cached) return cached;
    const resolved = resolveVendorRuntime(vendor, opts.env, whichFirst);
    runtimes.set(vendor, resolved);
    return resolved;
  };
  const pairVendors = pairs.map((pair) => judgeVendorForPair(pair.vendor, opts.judgeVendor));
  if (typeof opts.judgeModel === "string" && new Set(pairVendors).size > 1) {
    throw new Error("--judge-model names one vendor's model; pass --judge-vendor when judging a single candidate family.");
  }

  const verdicts = pairs.map((pair, i) => {
    const vendor = pairVendors[i]!;
    const runtime = runtimeOf(vendor);
    const model = typeof opts.judgeModel === "string" ? opts.judgeModel : runtime.probeModel;
    const verdict = parseJudgeReply(askJudge(vendor, runtime.binary, model, judgePrompt(pair)));
    opts.log(`${pair.key} [${vendor}]: better ${verdict.better} (${verdict.notes})`);
    return { key: pair.key, judgeVendor: vendor, judgeModel: model, better: verdict.better, notes: verdict.notes, labels: pair.labels };
  });
  const judges = [...new Set(verdicts.map((v) => `${v.judgeVendor} ${v.judgeModel}`))].join(", ");
  const lines = [
    `# Memory judge (advisory, ${judges}; candidates ${candidates.join(", ")})`,
    "",
    "| Pair | Judge | Better | Notes |",
    "|---|---|---|---|",
    ...verdicts.map((v) => `| ${v.key} | ${v.judgeVendor} | ${v.better} | ${v.notes.replace(/\|/g, "/").replace(/\n/g, " ")} |`),
    "",
    "The label mapping is in judge.json. The scorecard verdict does not read this file.",
  ];
  writeFileSync(join(opts.runDir, "judge.json"), JSON.stringify({ candidates, rubric: JUDGE_RUBRIC, verdicts }, null, 2));
  writeFileSync(join(opts.runDir, "judge.md"), boundedText(lines.join("\n")));
  opts.log(`Judge: ${join(opts.runDir, "judge.md")}`);
}
