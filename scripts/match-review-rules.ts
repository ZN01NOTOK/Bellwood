import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { GIT_MAX_BUFFER_BYTES } from "../src/shared/limits.ts";
import { collectChangedFiles } from "./changed-files.ts";
import { matchStampPaths } from "./review-stamp-gate.ts";

export interface ReviewRule {
  title: string;
  triggers: string[];
  check: string;
}

export interface MatchedReviewRule {
  rule: ReviewRule;
  matchedFiles: string[];
}

export interface MatchCliDeps {
  resolveGitBase: (explicitBase: string | null) => string;
  readReviewMd: () => string;
  readGitReviewMd: (base: string) => string;
  gitDiffFiles: (base: string) => string[];
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const RULES_HEADING = "## Rules";
const DEFAULT_BASE = "origin/main";
const FALLBACK_BASE = "main";
const REPO_ROOT = resolve(import.meta.dirname, "..");

function normalizePath(file: string): string {
  return file.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
}

export function parseReviewRules(reviewMd: string): ReviewRule[] {
  const lines = reviewMd.split(/\r?\n/u);
  const start = lines.findIndex((line) => line.trim() === RULES_HEADING);
  if (start === -1) throw new Error(`REVIEW.md has no "${RULES_HEADING}" section`);

  const rules: ReviewRule[] = [];
  let title: string | null = null;
  let triggers: string[] = [];
  let checkLines: string[] = [];
  let readingCheck = false;

  const flush = () => {
    if (title === null) return;
    const check = checkLines.join(" ").trim();
    if (triggers.length === 0) throw new Error(`REVIEW.md rule "${title}" has no Trigger globs`);
    if (check.length === 0) throw new Error(`REVIEW.md rule "${title}" has no Check text`);
    rules.push({ title, triggers, check });
  };

  for (const rawLine of lines.slice(start + 1)) {
    const line = rawLine.trim();
    if (line.startsWith("## ")) break;
    if (line.startsWith("### ")) {
      flush();
      title = line.slice(4).trim();
      triggers = [];
      checkLines = [];
      readingCheck = false;
      continue;
    }
    if (title === null) continue;
    if (line.startsWith("Trigger:")) {
      readingCheck = false;
      for (const m of line.matchAll(/`([^`]+)`/gu)) triggers.push(m[1]!);
      continue;
    }
    if (line.startsWith("Check:")) {
      readingCheck = true;
      const rest = line.slice("Check:".length).trim();
      if (rest.length > 0) checkLines.push(rest);
      continue;
    }
    if (readingCheck) {
      if (line.length === 0 || line.startsWith("Seen in:")) {
        readingCheck = false;
      } else {
        checkLines.push(line);
      }
    }
  }
  flush();

  if (rules.length === 0) throw new Error(`REVIEW.md "${RULES_HEADING}" lists no rules`);
  return rules;
}

export function matchReviewRules(files: readonly string[], rules: readonly ReviewRule[]): MatchedReviewRule[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of files) {
    const file = normalizePath(raw);
    if (file.length === 0 || seen.has(file)) continue;
    seen.add(file);
    normalized.push(file);
  }
  if (normalized.length === 0) return [];

  const matched: MatchedReviewRule[] = [];
  for (const rule of rules) {
    const hits = matchStampPaths(normalized, rule.triggers);
    if (hits.length > 0) matched.push({ rule, matchedFiles: hits });
  }
  return matched;
}

export function formatMatchedRules(matches: readonly MatchedReviewRule[]): string {
  if (matches.length === 0) return "No REVIEW.md rules matched.";
  return matches
    .map(({ rule, matchedFiles }) => `### ${rule.title}\nMatched: ${matchedFiles.join(", ")}\nCheck: ${rule.check}`)
    .join("\n\n");
}

function execGit(args: readonly string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

function hasGitCommit(ref: string, cwd: string): boolean {
  try {
    execGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
    return true;
  } catch {
    return false;
  }
}

export function createDefaultDeps(cwd: string = REPO_ROOT): MatchCliDeps {
  return {
    resolveGitBase: (explicitBase) => {
      if (explicitBase !== null) return explicitBase;
      return hasGitCommit(DEFAULT_BASE, cwd) ? DEFAULT_BASE : FALLBACK_BASE;
    },
    readReviewMd: () => readFileSync(join(cwd, "REVIEW.md"), "utf8"),
    readGitReviewMd: (base) => execGit(["show", `${base}:REVIEW.md`], cwd),
    gitDiffFiles: (base) =>
      collectChangedFiles((args) => execGit(args, cwd).split("\0").filter(Boolean), base, "git-default", { includeIndex: true }),
    stdout: (text) => console.log(text),
    stderr: (text) => console.error(text),
  };
}

const DEFAULT_DEPS: MatchCliDeps = createDefaultDeps();

const USAGE = "Usage: node scripts/match-review-rules.ts [--git] [--base <ref>] [<path> ...]";

export function main(argv: readonly string[], deps: MatchCliDeps = DEFAULT_DEPS): number {
  let useGit = false;
  let explicitBase: string | null = null;
  const files: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      deps.stdout(USAGE);
      return 0;
    }
    if (arg === "--git") {
      useGit = true;
      continue;
    }
    if (arg === "--base") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        deps.stderr(`match-review-rules: --base requires a git ref\n${USAGE}`);
        return 1;
      }
      explicitBase = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      deps.stderr(`match-review-rules: unknown option ${arg}\n${USAGE}`);
      return 1;
    }
    files.push(arg);
  }

  if (!useGit && files.length === 0) {
    deps.stderr(USAGE);
    return 1;
  }

  try {
    let reviewMd: string;
    if (useGit) {
      const base = deps.resolveGitBase(explicitBase);
      for (const file of deps.gitDiffFiles(base)) files.push(file);
      // Read rules from the base ref rather than the branch under review so a PR cannot narrow its own triggers.
      reviewMd = deps.readGitReviewMd(base);
    } else if (explicitBase !== null) {
      reviewMd = deps.readGitReviewMd(explicitBase);
    } else {
      reviewMd = deps.readReviewMd();
    }
    const rules = parseReviewRules(reviewMd);
    if (files.length === 0) {
      deps.stdout("No changed paths. Before editing, pass planned paths with --git <path> ...");
      return 0;
    }
    const matches = matchReviewRules(files, rules);
    deps.stdout(formatMatchedRules(matches));
    return 0;
  } catch (error) {
    deps.stderr(`match-review-rules: ${(error as Error).message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
