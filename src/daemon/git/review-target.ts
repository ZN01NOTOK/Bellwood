import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { GIT_PROBE_TIMEOUT_MS, GIT_TIMEOUT_MS } from "../../shared/limits.ts";
import type { ReviewSnapshot } from "../../shared/review.ts";
import { reviewRequest, reviewTarget, type StartProtection } from "../../shared/worker-protection.ts";
import { branchRemote, isValidBranchName } from "./branch-tip.ts";
import { gitCommonDir, resolveCommit, runGitBackground } from "./git.ts";
import { probeReviewPr, reviewPrNumber, type ReviewPr } from "./pr.ts";

export interface ReviewVersion extends ReviewSnapshot {
  branch: string;
  local: string | null;
  remote: { name: string; identity: string; sha: string } | null;
  pr: ReviewPr | null;
  observedAt: number;
}

type ReviewRequest = NonNullable<StartProtection["review"]>;
type ReviewCheck =
  | { state: "matched"; snapshot: ReviewVersion }
  | { state: "invalid"; reason: "request" | "branch" | "commit" | "remote" | "pr" | "checkout"; observedSha?: string | null }
  | { state: "unavailable"; reason: "git" | "remote" | "pr" | "checkout" };

const probe = { timeoutMs: GIT_PROBE_TIMEOUT_MS };

async function parseRequest(repo: string, input: unknown): Promise<ReviewRequest | null> {
  // Validate the original argument before URL parsing strips surrounding whitespace.
  if (input && typeof input === "object" && "prUrl" in input && typeof input.prUrl === "string" && reviewPrNumber(input.prUrl) === null) return null;
  const explicit = reviewRequest.safeParse(input);
  if (explicit.success) return explicit.data;
  const target = reviewTarget.safeParse(input);
  if (!target.success) return null;
  const pick = await branchRemote(repo, target.data.branch);
  if (pick.kind === "remote") return reviewRequest.safeParse({ ...target.data, scope: "remote", remote: pick.name }).data ?? null;
  return pick.finding.kind === "no_remote" ? { ...target.data, scope: "local" } : null;
}

async function localHead(repo: string, branch: string): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  const result = await runGitBackground(repo, ["for-each-ref", "--format=%(objectname)%09%(refname)", ref], probe);
  if (result.code !== 0 || result.stderr) throw new Error("Cannot read branch");
  return result.stdout.split(/\r?\n/).find(line => line.endsWith("\t" + ref))?.split("\t")[0] ?? null;
}

// The forge's documented SSH-over-HTTPS endpoint for repositories it serves over HTTPS.
const SSH_OVER_HTTPS: Readonly<Record<string, string>> = { "github.com": "ssh.github.com:443" };

function sameForge(source: URL, pr: URL): boolean {
  // URL parsing keeps an explicit port for ssh:, so the default port 22 must be dropped to match the forge's implicit endpoint.
  const defaultSsh = source.protocol === "ssh:" && source.port === "22" && Object.hasOwn(SSH_OVER_HTTPS, source.hostname);
  if ((defaultSsh ? source.hostname : source.host) === pr.host) return true;
  return pr.protocol === "https:" && source.protocol === "ssh:" && source.username === "git" && source.password === "" &&
    Object.hasOwn(SSH_OVER_HTTPS, pr.host) && SSH_OVER_HTTPS[pr.host] === source.host;
}

function matchesSource(remote: string, pr: ReviewPr): boolean {
  const url = URL.parse(remote.replace(/^git@([\w.-]+):/, "ssh://git@$1/"));
  if (!url || !["http:", "https:", "ssh:"].includes(url.protocol)) return false;
  const path = `/${pr.headRepositoryOwner.login}/${pr.headRepository.name}`;
  return sameForge(url, new URL(pr.url)) && url.pathname.replace(/(?:\.git)?\/?$/, "").toLowerCase() === path.toLowerCase();
}

async function remoteUrl(repo: string, name: string): Promise<string | null> {
  const run = await runGitBackground(repo, ["remote", "get-url", name], probe);
  const url = run.stdout.replace(/\r?\n$/, "");
  return run.code === 0 && url !== "" && !/\p{Cc}/u.test(url) ? url : null;
}

// Transport settings git reads by remote name, which listing a pinned address would silently drop.
const NAMED_TRANSPORT_KEYS = new Set(["proxy", "proxyauthmethod", "uploadpack", "vcs", "serveroption"]);

async function hasNamedTransport(repo: string, name: string): Promise<boolean> {
  const run = await runGitBackground(repo, ["config", "-z", "--name-only", "--get-regexp", "^remote\\."], probe);
  if (run.code === 1 && run.stdout === "") return false;
  const prefix = `remote.${name}.`;
  return run.code !== 0 || run.stdout.split("\0").some(key => key.startsWith(prefix) && NAMED_TRANSPORT_KEYS.has(key.slice(prefix.length)));
}

// Keeps the URL off argv and pins it: no other rewrite rule can match the unguessable placeholder, and git rewrites a URL at most once.
async function pinnedBranchHead(repo: string, url: string, branch: string): Promise<string | null | undefined> {
  const placeholder = `bellwood-pin-${randomUUID()}:`;
  const index = Number(process.env.GIT_CONFIG_COUNT || 0);
  const extraEnv = { GIT_CONFIG_COUNT: String(index + 1), [`GIT_CONFIG_KEY_${index}`]: `url.${url}.insteadOf`, [`GIT_CONFIG_VALUE_${index}`]: placeholder };
  const ref = `refs/heads/${branch}`;
  const run = await runGitBackground(repo, ["ls-remote", placeholder, ref], { timeoutMs: GIT_TIMEOUT_MS, extraEnv }).catch(() => null);
  if (run?.code !== 0) return undefined;
  return run.stdout.split(/\r?\n/).find(line => line.endsWith("\t" + ref))?.split("\t")[0] ?? null;
}

async function checkTarget(repo: string, request: ReviewRequest): Promise<ReviewCheck> {
  const { branch } = request;
  const sha = request.expectedCommit.toLowerCase();
  if (!(await isValidBranchName(repo, branch))) return { state: "invalid", reason: "branch" };
  const format = await runGitBackground(repo, ["rev-parse", "--show-object-format"], probe);
  if (format.code !== 0) return { state: "unavailable", reason: "git" };
  if (format.stdout.trim() !== (sha.length === 40 ? "sha1" : "sha256")) return { state: "invalid", reason: "commit" };

  let remote: ReviewVersion["remote"] = null;
  let pr: ReviewPr | null = null;
  if (request.scope === "remote") {
    const name = request.remote;
    const url = await remoteUrl(repo, name);
    if (url === null || await hasNamedTransport(repo, name)) return { state: "unavailable", reason: "remote" };
    const head = await pinnedBranchHead(repo, url, branch);
    if (head === undefined) return { state: "unavailable", reason: "remote" };
    if (head !== sha) return { state: "invalid", reason: "remote", observedSha: head };
    remote = { name, identity: createHash("sha256").update(url).digest("hex"), sha };
    if (request.prUrl !== undefined) {
      pr = await probeReviewPr(repo, request.prUrl);
      if (!pr) return { state: "unavailable", reason: "pr" };
      if (pr.url !== request.prUrl || pr.number !== reviewPrNumber(request.prUrl) || pr.headRefName !== branch ||
          pr.headRefOid !== sha || !matchesSource(url, pr)) {
        return { state: "invalid", reason: "pr", observedSha: pr.headRefOid };
      }
    }
  }
  const local = await localHead(repo, branch);
  if (!remote && local !== sha) return { state: "invalid", reason: "branch", observedSha: local };
  const type = await runGitBackground(repo, ["cat-file", "-t", sha], { ...probe, isolated: true });
  if (type.code !== 0) return { state: "unavailable", reason: "git" };
  if (type.stdout.trim() !== "commit") return { state: "invalid", reason: "commit" };
  return { state: "matched", snapshot: { branch, sha, local, remote, pr, observedAt: Date.now() } };
}

export async function resolveReviewTarget(repo: string, input: unknown): Promise<ReviewCheck> {
  try {
    const request = await parseRequest(repo, input);
    return request ? await checkTarget(repo, request) : { state: "invalid", reason: "request" };
  } catch {
    return { state: "unavailable", reason: "git" };
  }
}

export async function verifyReviewTarget(repo: string, worktree: string, before: ReviewVersion): Promise<ReviewCheck> {
  const scope = before.remote ? { scope: "remote", remote: before.remote.name, prUrl: before.pr?.url } : { scope: "local" };
  const check = await resolveReviewTarget(repo, { branch: before.branch, expectedCommit: before.sha, ...scope });
  if (check.state !== "matched") return check;
  const now = check.snapshot;
  if (now.local !== before.local) return { state: "invalid", reason: "branch", observedSha: now.local };
  if (!isDeepStrictEqual(now.remote, before.remote)) return { state: "invalid", reason: "remote" };
  if (!isDeepStrictEqual(now.pr, before.pr)) return { state: "invalid", reason: "pr" };
  try {
    const symbolic = await runGitBackground(worktree, ["symbolic-ref", "-q", "HEAD"], probe);
    if (symbolic.code === 0) return { state: "invalid", reason: "checkout" };
    if (symbolic.code !== 1) return { state: "unavailable", reason: "checkout" };
    if (await gitCommonDir(repo, probe) !== await gitCommonDir(worktree, probe)) return { state: "invalid", reason: "checkout" };
    const head = await resolveCommit(worktree, "HEAD", probe);
    if (head !== before.sha) return { state: "invalid", reason: "checkout", observedSha: head };
    return check;
  } catch {
    return { state: "unavailable", reason: "checkout" };
  }
}
