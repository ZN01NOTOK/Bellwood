// This repository's merge gate for review stamps, run by .github/workflows/review-stamp.yml under pull_request_target and merge_group.
// The gate reads REVIEW.md on the base commit and verifies PR heads without checking out or running PR code.
// On a merge queue group commit it posts success only when every PR the group contains already carries a success on its head.
// Branch protection requires REVIEW_STATUS_CONTEXT. This gate posts success for PRs that touch no listed path, and pending otherwise,
// until the Bellwood daemon posts success after an independent review PASS on the PR's head commit.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Must equal the daemon's REVIEW_STATUS_CONTEXT in src/shared/review.ts; kept literal so the gate imports no module outside the stamp paths. */
export const REVIEW_STATUS_CONTEXT = "bellwood/review";

/** The REVIEW.md heading whose bullet list names the paths that need a review stamp. */
export const STAMP_PATHS_HEADING = "## Paths that require a review stamp";

/** GitHub's list-files endpoint returns at most this many files; a PR at the cap counts as touching a listed path. */
export const PR_FILES_API_MAX = 3000;

export type CommitStatusState = "error" | "failure" | "pending" | "success";

export interface CommitStatus {
  state: CommitStatusState;
  description: string | null;
  /** Login of the status creator; `github-actions[bot]` for statuses this gate posted. */
  creator: string | null;
}

export type GateDecision =
  | { kind: "post"; state: "success" | "pending"; description: string }
  | { kind: "keep"; reason: string };

/** The login GitHub reports for statuses posted with the Actions token, i.e. by this gate. */
export const GATE_STATUS_CREATOR = "github-actions[bot]";

const GITHUB_DESCRIPTION_MAX = 140;
const PER_PAGE = 100;
const COMPARE_FILES_API_MAX = 300;
const COMMIT_SHA = /^[0-9a-f]{40}$/u;

const clip = (text: string): string => (text.length <= GITHUB_DESCRIPTION_MAX ? text : `${text.slice(0, GITHUB_DESCRIPTION_MAX - 1)}…`);

/**
 * Precondition: reviewMd is the REVIEW.md text from the PR's base commit.
 * Postcondition: returns every backticked glob on `- ` lines under STAMP_PATHS_HEADING, up to the next `## ` heading, in order.
 * Throws when the heading is missing or lists no glob, so a broken list fails the gate instead of waving every PR through.
 */
export function parseStampPaths(reviewMd: string): string[] {
  const lines = reviewMd.split(/\r?\n/u);
  const start = lines.findIndex((line) => line.trim() === STAMP_PATHS_HEADING);
  if (start === -1) throw new Error(`REVIEW.md has no "${STAMP_PATHS_HEADING}" section`);
  const globs: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ")) break;
    if (!line.trimStart().startsWith("- ")) continue;
    for (const m of line.matchAll(/`([^`]+)`/gu)) globs.push(m[1]!);
  }
  if (globs.length === 0) throw new Error(`REVIEW.md "${STAMP_PATHS_HEADING}" lists no path`);
  return globs;
}

function matchSegment(segment: string, pattern: string): boolean {
  if (segment.length === 0) return pattern.length === 0;
  if (pattern === "*") return true;
  const parts = pattern.split("*");
  if (parts.length === 1) return segment === pattern;
  if (!segment.startsWith(parts[0]!) || !segment.endsWith(parts.at(-1)!)) return false;
  let cursor = parts[0]!.length;
  const end = segment.length - parts.at(-1)!.length;
  if (cursor > end) return false;
  for (let i = 1; i < parts.length - 1; i++) {
    const idx = segment.indexOf(parts[i]!, cursor);
    if (idx === -1 || idx + parts[i]!.length > end) return false;
    cursor = idx + parts[i]!.length;
  }
  return true;
}

function matchReviewGlob(file: string, glob: string): boolean {
  if (file.length === 0) return false;
  const fSegs = file.split("/");
  if (fSegs.some((seg) => seg.length === 0)) return false;
  const gSegs: string[] = [];
  for (const seg of glob.split("/")) {
    if (seg === "**" && gSegs.at(-1) === "**") continue;
    gSegs.push(seg);
  }
  if (gSegs.length === 1 && gSegs[0] === "**") return true;
  const m = fSegs.length;
  const n = gSegs.length;
  // node:path.matchesGlob skips leading-dot segments with `*` and `**`, so we match segments directly to include hidden files and nested hidden directories.
  let prev = Array<boolean>(m + 1).fill(false);
  prev[0] = true;
  for (let j = 1; j <= n; j++) {
    const pat = gSegs[j - 1]!;
    const curr = Array<boolean>(m + 1).fill(false);
    if (pat === "**") {
      if (j === n) {
        for (let i = 1; i <= m; i++) curr[i] = prev[i - 1]! || curr[i - 1]!;
      } else {
        for (let i = 0; i <= m; i++) curr[i] = prev[i]! || (i > 0 && curr[i - 1]!);
      }
    } else {
      for (let i = 1; i <= m; i++) curr[i] = prev[i - 1]! && matchSegment(fSegs[i - 1]!, pat);
    }
    prev = curr;
  }
  return prev[m]!;
}

/**
 * Postcondition: returns the changed files that match at least one glob, with REVIEW.md semantics
 * (`*` inside one segment including dotfiles, `**` across directories including hidden directories), in input order.
 */
export function matchStampPaths(files: readonly string[], globs: readonly string[]): string[] {
  return files.filter((file) => globs.some((glob) => matchReviewGlob(file, glob)));
}

/**
 * Decides what the gate posts on the PR head commit, given the latest REVIEW_STATUS_CONTEXT status there.
 * - A status posted by anyone other than this gate is a review verdict: keep it, whatever the paths.
 * - A success this gate posted with a CARRIED_STAMP_PREFIX description is a carried verdict: keep it.
 * - No listed path and the file list is complete: post success ("no high-risk paths").
 * - A listed path, or a truncated file list: post pending naming the first matched path.
 * Postcondition: descriptions are at most 140 characters.
 */
export function decideGateStatus(input: { matched: readonly string[]; filesTruncated: boolean; current: CommitStatus | null }): GateDecision {
  const { matched, filesTruncated, current } = input;
  if (current !== null && (current.creator !== GATE_STATUS_CREATOR || isCarriedStamp(current))) {
    return { kind: "keep", reason: `${current.state} from ${current.creator ?? "an unknown account"}: ${current.description ?? ""}`.trim() };
  }
  if (matched.length === 0 && !filesTruncated) {
    return { kind: "post", state: "success", description: "No high-risk paths changed; review stamp not required" };
  }
  const why = matched[0] ?? `more than ${PR_FILES_API_MAX} files changed`;
  return { kind: "post", state: "pending", description: clip(`Needs an independent review PASS on this commit: ${why}`) };
}

/** Description prefix of a success the gate carried from a stamped head across an update that only merged the base branch. */
export const CARRIED_STAMP_PREFIX = "Review stamp carried from ";

/** One file of a PR diff as the compare API returns it; patch is null when GitHub omitted it for size. */
export interface PrDiffFile {
  filename: string;
  status: string;
  previousFilename: string | null;
  patch: string | null;
}

export type CarryDecision = { kind: "carry"; description: string } | { kind: "no-carry"; reason: string };

/**
 * Decides whether the stamp on the previous PR head carries to the new head after a push.
 * Carries only when all of these hold:
 * - previousStamp is a success posted by a reviewer, or a success this gate carried earlier;
 * - neither diff is truncated and every file has a patch;
 * - both diffs list the same files with the same status and previous name, and each file's added and removed lines are
 *   identical in order, ignoring hunk headers and context lines.
 * Postcondition: a carry description starts with CARRIED_STAMP_PREFIX, names the previous head's short SHA, and is at most 140 characters.
 */
export function decideStampCarry(input: {
  previousSha: string;
  previousStamp: CommitStatus | null;
  previousDiff: readonly PrDiffFile[];
  currentDiff: readonly PrDiffFile[];
  diffTruncated: boolean;
}): CarryDecision {
  const { previousSha, previousStamp, previousDiff, currentDiff, diffTruncated } = input;
  if (!isReviewSuccess(previousStamp)) return { kind: "no-carry", reason: "No independent review success on the previous head" };
  if (diffTruncated) return { kind: "no-carry", reason: "The compare API truncated a diff" };
  const previous = diffSignature(previousDiff);
  if (previous === null || previous !== diffSignature(currentDiff)) return { kind: "no-carry", reason: "The PR patch changed or is incomplete" };
  return { kind: "carry", description: `${CARRIED_STAMP_PREFIX}${previousSha.slice(0, 7)}` };
}

function isCarriedStamp(stamp: CommitStatus): boolean {
  return stamp.creator === GATE_STATUS_CREATOR && stamp.state === "success" && stamp.description?.startsWith(CARRIED_STAMP_PREFIX) === true;
}

function isReviewSuccess(stamp: CommitStatus | null): boolean {
  return stamp?.state === "success" && stamp.creator !== null && (stamp.creator !== GATE_STATUS_CREATOR || isCarriedStamp(stamp));
}

function diffSignature(files: readonly PrDiffFile[]): string | null {
  if (files.some(({ patch }) => patch === null)) return null;
  return JSON.stringify([...files].sort((a, b) => a.filename < b.filename ? -1 : Number(a.filename !== b.filename)).map((file) => [
    file.filename,
    file.status,
    file.previousFilename,
    file.patch?.split("\n").filter((line) => /^[+\-\\]/u.test(line)),
  ]));
}

/** One merge queue entry: the queued PR, its head commit, and the merge group commit GitHub built for it on top of `base`. */
export interface QueueEntry {
  pr: number;
  prHead: string;
  head: string | null;
  base: string | null;
}

/**
 * Returns the queue entries whose changes the merge group commit `groupHead` contains: its own entry, then each entry its base
 * was built on, back to the first one built on a base-branch commit.
 * Returns null when no entry has groupHead as its merge group commit, or a contained entry has no known base, so the gate fails closed.
 */
export function queuedEntriesIn(entries: readonly QueueEntry[], groupHead: string): QueueEntry[] | null {
  const byHead = new Map(entries.flatMap((entry) => (entry.head === null ? [] : [[entry.head, entry] as const])));
  const chain: QueueEntry[] = [];
  for (let entry = byHead.get(groupHead); entry !== undefined; entry = byHead.get(entry.base)) {
    if (entry.base === null || chain.includes(entry)) return null;
    chain.push(entry);
  }
  return chain.length === 0 ? null : chain;
}

/**
 * Decides the REVIEW_STATUS_CONTEXT status on a merge group commit from the latest status on each contained PR head.
 * Posts success only when every contained PR head carries a success; otherwise posts failure, which removes the group from the queue
 * instead of leaving it pending until the queue times out.
 * Postcondition: descriptions are at most 140 characters.
 */
export function decideMergeGroupStatus(
  chain: readonly QueueEntry[] | null,
  stamps: ReadonlyMap<string, CommitStatus | null>,
): { state: "success" | "failure"; description: string } {
  if (chain === null) return { state: "failure", description: "This commit is not a merge queue entry the gate can resolve" };
  const unstamped = chain.find((entry) => stamps.get(entry.prHead)?.state !== "success");
  if (unstamped !== undefined) {
    return { state: "failure", description: clip(`PR #${unstamped.pr} has no ${REVIEW_STATUS_CONTEXT} success on its head ${unstamped.prHead.slice(0, 7)}`) };
  }
  return { state: "success", description: clip(`Review stamps present on queued heads: ${chain.map((entry) => `#${entry.pr}`).join(", ")}`) };
}

export interface GateDeps {
  fetch: typeof fetch;
  readReviewMd: () => string;
  isCleanBaseMerge?: (commits: MergeCommits) => boolean;
  sleep?: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

interface ApiEnv {
  repo: string;
  token: string;
  api: string;
}

interface GateEnv extends ApiEnv {
  pr: number;
  sha: string;
  runUrl: string | null;
  before: string | null;
  base: string | null;
}

function gateEnvOf(env: Readonly<Record<string, string | undefined>>): GateEnv | string {
  const missing = ["GITHUB_REPOSITORY", "PR_NUMBER", "HEAD_SHA", "GH_TOKEN"].filter((k) => !env[k]);
  if (missing.length > 0) return `missing ${missing.join(", ")}`;
  const pr = Number(env.PR_NUMBER);
  if (!Number.isInteger(pr) || pr <= 0) return `PR_NUMBER is not a PR number: ${env.PR_NUMBER}`;
  if (!COMMIT_SHA.test(env.HEAD_SHA!)) return `HEAD_SHA is not a full commit SHA: ${env.HEAD_SHA}`;
  const runUrl = runUrlOf(env);
  const before = env.BEFORE_SHA;
  const base = env.GITHUB_SHA;
  return {
    repo: env.GITHUB_REPOSITORY!, pr, sha: env.HEAD_SHA!, token: env.GH_TOKEN!, api: env.GITHUB_API_URL || "https://api.github.com", runUrl,
    before: before && COMMIT_SHA.test(before) && !/^0+$/u.test(before) ? before : null,
    base: base && COMMIT_SHA.test(base) ? base : null,
  };
}

function runUrlOf(env: Readonly<Record<string, string | undefined>>): string | null {
  return env.GITHUB_SERVER_URL && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : null;
}

async function github<T>(g: ApiEnv, deps: GateDeps, path: string, init?: { method: "POST"; body: unknown }): Promise<T> {
  const response = await deps.fetch(`${g.api}${path}`, {
    method: init?.method ?? "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${g.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(init === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  if (!response.ok) throw new Error(`GitHub API ${init?.method ?? "GET"} ${path} answered ${response.status}`);
  return (await response.json()) as T;
}

async function listChangedFiles(g: GateEnv, deps: GateDeps): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  let seen = 0;
  for (let page = 1; seen < PR_FILES_API_MAX; page++) {
    const batch = await github<Array<{ filename: string; previous_filename?: string }>>(g, deps, `/repos/${g.repo}/pulls/${g.pr}/files?per_page=${PER_PAGE}&page=${page}`);
    seen += batch.length;
    for (const f of batch) files.push(f.filename, ...(f.previous_filename === undefined ? [] : [f.previous_filename]));
    if (batch.length < PER_PAGE) return { files, truncated: false };
  }
  return { files, truncated: true };
}

async function headSha(g: GateEnv, deps: GateDeps): Promise<string> {
  return (await github<{ head: { sha: string } }>(g, deps, `/repos/${g.repo}/pulls/${g.pr}`)).head.sha;
}

async function currentStatus(g: ApiEnv, deps: GateDeps, sha: string): Promise<CommitStatus | null> {
  const statuses = await github<Array<{ context: string; state: CommitStatusState; description: string | null; creator: { login: string } | null }>>(
    g,
    deps,
    `/repos/${g.repo}/commits/${sha}/statuses?per_page=${PER_PAGE}`,
  );
  const latest = statuses.find((s) => s.context === REVIEW_STATUS_CONTEXT);
  return latest === undefined ? null : { state: latest.state, description: latest.description, creator: latest.creator?.login ?? null };
}

interface MergeCommits {
  previous: string;
  base: string;
  head: string;
}

function isCleanBaseMerge({ previous, base, head }: MergeCommits): boolean {
  const git = (...args: string[]) => execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();

  try {
    const onDiskBase = git("rev-parse", "HEAD");
    if (onDiskBase !== base) return false;
    const shallow = git("rev-parse", "--is-shallow-repository") === "true";
    git("fetch", "--no-tags", "--no-recurse-submodules", ...(shallow ? ["--unshallow"] : []), "origin", base, head);
    const parents = git("show", "-s", "--format=%P", head);
    if (parents !== `${previous} ${base}`) return false;
    // The merge tree detects conflict resolutions and edits that leave the same added and removed lines.
    return git("merge-tree", "--write-tree", previous, base) === git("rev-parse", `${head}^{tree}`);
  } catch {
    return false;
  }
}

async function compareDiff(g: GateEnv, deps: GateDeps, base: string, head: string): Promise<PrDiffFile[]> {
  const result = await github<{ files?: Array<{ filename: string; status: string; previous_filename?: string; patch?: string }> }>(
    g, deps, `/repos/${g.repo}/compare/${base}...${head}?per_page=1`,
  );
  if (!Array.isArray(result.files)) throw new Error("GitHub compare did not return a file list");
  return result.files.map(({ filename, status, previous_filename, patch }) => ({
    filename, status, previousFilename: previous_filename ?? null, patch: patch ?? null,
  }));
}

async function carryOnBaseMerge(g: GateEnv, deps: GateDeps): Promise<CarryDecision> {
  const { before, base, sha } = g;
  if (before === null || base === null || before === sha) return { kind: "no-carry", reason: "No prior head or base commit" };
  try {
    const previousStamp = await currentStatus(g, deps, before);
    if (!isReviewSuccess(previousStamp)) return { kind: "no-carry", reason: "No independent review success on the previous head" };
    if (!deps.isCleanBaseMerge?.({ previous: before, base, head: sha })) return { kind: "no-carry", reason: "Head is not a verified clean merge of the base" };
    const [previousDiff, currentDiff] = await Promise.all([compareDiff(g, deps, base, before), compareDiff(g, deps, base, sha)]);
    return decideStampCarry({
      previousSha: before,
      previousStamp,
      previousDiff,
      currentDiff,
      diffTruncated: previousDiff.length >= COMPARE_FILES_API_MAX || currentDiff.length >= COMPARE_FILES_API_MAX,
    });
  } catch {
    return { kind: "no-carry", reason: "The base merge could not be verified" };
  }
}

/** GitHub may not list a just-built merge group yet, so the gate rereads the queue this many times before failing closed. */
export const QUEUE_LOOKUP_ATTEMPTS = 3;
export const QUEUE_LOOKUP_RETRY_MS = 5_000;
const QUEUE_ENTRIES_MAX = 100;

const QUEUE_ENTRIES_QUERY = `query($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    mergeQueue(branch: $branch) {
      entries(first: ${QUEUE_ENTRIES_MAX}) {
        nodes { headCommit { oid } baseCommit { oid } pullRequest { number headRefOid } }
      }
    }
  }
}`;

interface QueueEntryNode {
  headCommit: { oid: string } | null;
  baseCommit: { oid: string } | null;
  pullRequest: { number: number; headRefOid: string } | null;
}

async function listQueueEntries(g: ApiEnv, deps: GateDeps, branch: string): Promise<QueueEntry[]> {
  const [owner, name] = g.repo.split("/");
  const result = await github<{ data?: { repository?: { mergeQueue?: { entries?: { nodes?: QueueEntryNode[] } } | null } }; errors?: Array<{ message: string }> }>(
    g, deps, "/graphql", { method: "POST", body: { query: QUEUE_ENTRIES_QUERY, variables: { owner, name, branch } } },
  );
  if (result.errors?.length) throw new Error(`GitHub GraphQL mergeQueue answered: ${result.errors.map((e) => e.message).join("; ")}`);
  return (result.data?.repository?.mergeQueue?.entries?.nodes ?? []).flatMap((node) => node.pullRequest === null ? [] : [{
    pr: node.pullRequest.number,
    prHead: node.pullRequest.headRefOid,
    head: node.headCommit?.oid ?? null,
    base: node.baseCommit?.oid ?? null,
  }]);
}

interface MergeGroupEnv extends ApiEnv {
  sha: string;
  branch: string;
  runUrl: string | null;
}

function mergeGroupEnvOf(env: Readonly<Record<string, string | undefined>>): MergeGroupEnv | string {
  const missing = ["GITHUB_REPOSITORY", "HEAD_SHA", "GH_TOKEN", "QUEUE_BASE_REF"].filter((k) => !env[k]);
  if (missing.length > 0) return `missing ${missing.join(", ")}`;
  if (!COMMIT_SHA.test(env.HEAD_SHA!)) return `HEAD_SHA is not a full commit SHA: ${env.HEAD_SHA}`;
  if (!/^[^/]+\/[^/]+$/u.test(env.GITHUB_REPOSITORY!)) return `GITHUB_REPOSITORY is not owner/name: ${env.GITHUB_REPOSITORY}`;
  return {
    repo: env.GITHUB_REPOSITORY!, sha: env.HEAD_SHA!, token: env.GH_TOKEN!, api: env.GITHUB_API_URL || "https://api.github.com",
    branch: env.QUEUE_BASE_REF!.replace(/^refs\/heads\//u, ""), runUrl: runUrlOf(env),
  };
}

/**
 * Posts REVIEW_STATUS_CONTEXT on a merge queue group commit: success when every PR the group contains has a success on its head,
 * failure otherwise or when the queue or a status cannot be read, so a group never waits on a status that will not come.
 */
async function mergeGroupMain(dryRun: boolean, env: Readonly<Record<string, string | undefined>>, deps: GateDeps): Promise<number> {
  const g = mergeGroupEnvOf(env);
  if (typeof g === "string") {
    deps.log(`review-stamp gate: ${g}`);
    return 1;
  }
  let decision: { state: "success" | "failure"; description: string };
  let chain: QueueEntry[] | null = null;
  try {
    for (let attempt = 1; chain === null && attempt <= QUEUE_LOOKUP_ATTEMPTS; attempt++) {
      if (attempt > 1) await (deps.sleep ?? defaultSleep)(QUEUE_LOOKUP_RETRY_MS);
      chain = queuedEntriesIn(await listQueueEntries(g, deps, g.branch), g.sha);
    }
    const stamps = new Map<string, CommitStatus | null>();
    for (const entry of chain ?? []) stamps.set(entry.prHead, await currentStatus(g, deps, entry.prHead));
    decision = decideMergeGroupStatus(chain, stamps);
  } catch (error) {
    deps.log(`review-stamp gate: ${(error as Error).message}`);
    decision = { state: "failure", description: "Could not read the merge queue or review stamps; requeue to retry" };
  }
  deps.log(JSON.stringify({ mergeGroup: g.sha, prs: chain?.map((entry) => entry.pr) ?? null, decision, dryRun }));
  if (dryRun) return 0;
  try {
    await github(g, deps, `/repos/${g.repo}/statuses/${g.sha}`, {
      method: "POST",
      body: { ...decision, context: REVIEW_STATUS_CONTEXT, ...(g.runUrl === null ? {} : { target_url: g.runUrl }) },
    });
    return 0;
  } catch (error) {
    deps.log(`review-stamp gate: ${(error as Error).message}`);
    return 1;
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

const defaultDeps: GateDeps = {
  fetch: (...args) => fetch(...args),
  readReviewMd: () => readFileSync("REVIEW.md", "utf8"),
  isCleanBaseMerge,
  sleep: defaultSleep,
  log: (line) => console.log(line),
};

/**
 * Reads GITHUB_REPOSITORY, PR_NUMBER, HEAD_SHA, and GH_TOKEN from env and REVIEW.md from the working tree (the base checkout).
 * When GITHUB_EVENT_NAME is merge_group, HEAD_SHA is the merge group commit and QUEUE_BASE_REF names the queue's branch instead of PR_NUMBER.
 * With `--dry-run`, prints the decision and posts nothing, so a read-only token can rehearse it against real PRs.
 * Returns the process exit code: 0 after posting or keeping, 1 on a configuration or API error.
 */
export async function main(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, deps: GateDeps = defaultDeps): Promise<number> {
  const dryRun = argv.includes("--dry-run");
  if (env.GITHUB_EVENT_NAME === "merge_group") return mergeGroupMain(dryRun, env, deps);
  const g = gateEnvOf(env);
  if (typeof g === "string") {
    deps.log(`review-stamp gate: ${g}`);
    return 1;
  }
  try {
    const globs = parseStampPaths(deps.readReviewMd());
    const { files, truncated } = await listChangedFiles(g, deps);
    // The file list is the PR's current diff, so it only describes HEAD_SHA if the head has not moved since the event.
    const head = await headSha(g, deps);
    if (head !== g.sha) {
      deps.log(JSON.stringify({ pr: g.pr, sha: g.sha, decision: { kind: "keep", reason: `PR head moved to ${head}; the run for that push decides` }, dryRun }));
      return 0;
    }
    const matched = matchStampPaths(files, globs);
    let decision = decideGateStatus({ matched, filesTruncated: truncated, current: await currentStatus(g, deps, g.sha) });
    const carry = decision.kind === "post" && decision.state === "pending" && !truncated && g.before !== null
      ? await carryOnBaseMerge(g, deps)
      : null;
    if (carry?.kind === "carry") decision = { kind: "post", state: "success", description: carry.description };
    deps.log(JSON.stringify({ pr: g.pr, sha: g.sha, matched: matched.slice(0, 10), filesTruncated: truncated, decision, dryRun, ...(carry ? { carry } : {}) }));
    if (decision.kind === "keep" || dryRun) return 0;
    await github(g, deps, `/repos/${g.repo}/statuses/${g.sha}`, {
      method: "POST",
      body: { state: decision.state, context: REVIEW_STATUS_CONTEXT, description: decision.description, ...(g.runUrl === null ? {} : { target_url: g.runUrl }) },
    });
    return 0;
  } catch (error) {
    deps.log(`review-stamp gate: ${(error as Error).message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
