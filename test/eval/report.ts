// Run directory naming and bounded retention helpers for pnpm eval.
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { cacheTurns } from "./facts.ts";
import { WORK_DIR_PREFIX } from "./isolation.ts";
import { isActive } from "./lifecycle.ts";
import { EVAL_KEEP_FAILED_WORK, EVAL_KEEP_RUN_DAYS, EVAL_KEEP_RUNS } from "./limits.ts";
import type { ScenarioId, TrialResult } from "./types.ts";

export interface VersionInfo {
  label: string;
  ref: string;
  commit: string;
  subject: string;
}

export interface Summary {
  runId: string;
  startedAt: string;
  finishedAt: string;
  versions: VersionInfo[];
  scenarios: Array<{ id: ScenarioId; title: string; source: string }>;
  trials: TrialResult[];
}

export function runIdOf(date: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function pruneRuns(runsDir: string, now = Date.now()): string[] {
  if (!existsSync(runsDir)) return [];
  const runs = readdirSync(runsDir)
    .filter((n) => /^\d{8}-\d{6}(?:-\d{3}(?:-[a-f0-9]+)?)?$/.test(n))
    .sort()
    .reverse();
  const removed: string[] = [];
  for (const [i, name] of runs.entries()) {
    const path = join(runsDir, name);
    if (isActive(path)) continue;
    const tooOld = now - statSync(path).mtimeMs > EVAL_KEEP_RUN_DAYS * 86_400_000;
    if (i < EVAL_KEEP_RUNS && !tooOld) continue;
    rmSync(path, { recursive: true, force: true });
    removed.push(path);
  }
  return removed;
}

export function pruneFailedWork(workRoot: string): string[] {
  if (!existsSync(workRoot)) return [];
  const dirs = readdirSync(workRoot)
    .filter((n) => n.startsWith(WORK_DIR_PREFIX))
    .map((n) => ({ path: join(workRoot, n), mtime: statSync(join(workRoot, n)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  const removed: string[] = [];
  for (const d of dirs.slice(EVAL_KEEP_FAILED_WORK)) {
    if (isActive(d.path)) continue;
    rmSync(d.path, { recursive: true, force: true });
    removed.push(d.path);
  }
  return removed;
}

/** Check ids whose per-trial reasons carry the numbers a reviewer reads (recall, precision, growth, brief size, cache). */
const DETAIL_CHECK = /^(?:M\d|R2|C1)/;

function cacheTable(trial: TrialResult): string[] {
  if (trial.turnUsage.length === 0) return [];
  const rows = cacheTurns(trial.turnUsage).map((t, i) => {
    const u = trial.turnUsage[i]!;
    const hit = t.excluded ? "excluded" : t.hit === null ? "n/a" : t.hit.toFixed(3);
    return `| ${t.turn} | ${t.requests} | ${u.cacheRead} | ${u.cacheWrite} | ${hit} | ${t.uncached} |`;
  });
  const peerB = trial.peers.find((p) => p.key === "B");
  const peerC = trial.peers.find((p) => p.key === "C");
  const b = peerB?.turnUsage[0]?.cacheRead;
  const c = peerC?.turnUsage[0]?.cacheRead;
  const bcLine =
    peerC?.nonceApplied === false
      ? ["", "B minus C first-turn cacheRead: n/a (control nonce unavailable)"]
      : b !== undefined && c !== undefined
        ? ["", `B minus C first-turn cacheRead: ${b - c}`]
        : [];
  return [
    "| Turn | Requests | cacheRead | cacheWrite | hit(t) | uncached(t) |",
    "|---|---|---|---|---|---|",
    ...rows,
    ...bcLine,
  ];
}

/** Per-trial cache rows and detail check reasons; empty when no trial has either. */
export function renderTrialDetails(trials: readonly TrialResult[]): string {
  const sections = trials.flatMap((trial) => {
    const table = cacheTable(trial);
    const checks = trial.checks.filter((c) => DETAIL_CHECK.test(c.id)).map((c) => `- ${c.id} ${c.status}: ${c.reason}`);
    if (table.length === 0 && checks.length === 0) return [];
    const head = `### ${trial.scenario} @ ${trial.version} ${trial.vendor} t${trial.trialIndex}${trial.envError ? ` (env error: ${trial.envError})` : ""}`;
    return [[head, "", ...table, ...(table.length > 0 && checks.length > 0 ? [""] : []), ...checks].join("\n")];
  });
  return sections.length === 0 ? "" : ["## Trial details", "", sections.join("\n\n")].join("\n");
}
