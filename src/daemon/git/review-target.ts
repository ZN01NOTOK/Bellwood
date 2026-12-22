import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { GIT_PROBE_TIMEOUT_MS, GIT_TIMEOUT_MS } from "../../shared/limits.ts";
import type { ReviewVersion } from "../../shared/review.ts";
import { reviewRequest, reviewTarget, type ReviewPr } from "../../shared/worker-protection.ts";
import { branchRemote, isValidBranchName } from "./branch-tip.ts";
import { gitCommonDir, resolveCommit, runGitBackground } from "./git.ts";
import { probeReviewPr, reviewPrNumber } from "./pr.ts";

type ReviewRequest = ReturnType<typeof reviewRequest.parse>;
type ReviewCheck =
  | { state: "matched"; snapshot: ReviewVersion }
  | { state: "invalid"; reason: "request" | "branch" | "commit" | "remote" | "pr" | "checkout"; observedSha?: string | null }
  | { state: "unavailable"; reason: "git" | "remote" | "pr" | "checkout" };

const probe = { timeoutMs: GIT_PROBE_TIMEOUT_MS };

async function parseRequest(repo: string, input: unknown, signal?: AbortSignal): Promise<ReviewRequest | null> {
  // Validate the original argument before URL parsing strips surrounding whitespace.
  if (input && typeof input === "object" && "prUrl" in input && typeof input.prUrl === "string" && reviewPrNumber(input.prUrl) === null) return null;
  const explicit = reviewRequest.safeParse(input);
  if (explicit.success) return explicit.data;
  const target = reviewTarget.safeParse(input);
  if (!target.success) return null;
  const pick = await branchRemote(repo, target.data.branch, signal);
  if (pick.kind === "remote") return reviewRequest.safeParse({ ...target.data, scope: "remote", remote: pick.name }).data ?? null;
  return pick.finding.kind === "no_remote" ? { ...target.data, scope: "local" } : null;
}

async function localHead(repo: string, branch: string, signal?: AbortSignal): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  const result = await runGitBackground(repo, ["for-each-ref", "--format=%(objectname)%09%(refname)", ref], { ...probe, signal });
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

async function remoteUrl(repo: string, name: string, signal?: AbortSignal): Promise<string | null> {
  const run = await runGitBackground(repo, ["remote", "get-url", name], { ...probe, signal });
  const url = run.stdout.replace(/\r?\n$/, "");
  return run.code === 0 && url !== "" && !/\p{Cc}/u.test(url) ? url : null;
}

// Transport settings git reads by remote name, which listing a pinned address would silently drop.
const NAMED_TRANSPORT_KEYS = new Set(["proxy", "proxyauthmethod", "uploadpack", "vcs", "serveroption"]);

async function hasNamedTransport(repo: string, name: string, signal?: AbortSignal): Promise<boolean> {
  const run = await runGitBackground(repo, ["config", "-z", "--name-only", "--get-regexp", "^remote\\."], { ...probe, signal });
  if (run.code === 1 && run.stdout === "") return false;
  const prefix = `remote.${name}.`;
  return run.code !== 0 || run.stdout.split("\0").some(key => key.startsWith(prefix) && NAMED_TRANSPORT_KEYS.has(key.slice(prefix.length)));
}

// Keeps the URL off argv and pins it: no other rewrite rule can match the unguessable placeholder, and git rewrites a URL at most once.
async function pinnedBranchHead(repo: string, url: string, branch: string, signal?: AbortSignal): Promise<string | null | undefined> {
  const placeholder = `bellwood-pin-${randomUUID()}:`;
  const index = Number(process.env.GIT_CONFIG_COUNT || 0);
  const extraEnv = { GIT_CONFIG_COUNT: String(index + 1), [`GIT_CONFIG_KEY_${index}`]: `url.${url}.insteadOf`, [`GIT_CONFIG_VALUE_${index}`]: placeholder };
  const ref = `refs/heads/${branch}`;
  const run = await runGitBackground(repo, ["ls-remote", placeholder, ref], { timeoutMs: GIT_TIMEOUT_MS, extraEnv, signal }).catch(error => {
    if (signal?.aborted && error === signal.reason) throw error;
    return null;
  });
  if (run?.code !== 0) return undefined;
  return run.stdout.split(/\r?\n/).find(line => line.endsWith("\t" + ref))?.split("\t")[0] ?? null;
}

async function checkTarget(repo: string, request: ReviewRequest, signal?: AbortSignal): Promise<ReviewCheck> {
  const { branch } = request;
  const sha = request.expectedCommit.toLowerCase();
  if (!(await isValidBranchName(repo, branch, signal))) return { state: "invalid", reason: "branch" };
  const format = await runGitBackground(repo, ["rev-parse", "--show-object-format"], { ...probe, signal });
  if (format.code !== 0) return { state: "unavailable", reason: "git" };
  if (format.stdout.trim() !== (sha.length === 40 ? "sha1" : "sha256")) return { state: "invalid", reason: "commit" };

  let remote: ReviewVersion["remote"] = null;
  let pr: ReviewPr | null = null;
  if (request.scope === "remote") {
    const name = request.remote;
    const url = await remoteUrl(repo, name, signal);
    if (url === null || await hasNamedTransport(repo, name, signal)) return { state: "unavailable", reason: "remote" };
    const head = await pinnedBranchHead(repo, url, branch, signal);
    if (head === undefined) return { state: "unavailable", reason: "remote" };
    if (head !== sha) return { state: "invalid", reason: "remote", observedSha: head };
    remote = { name, identity: createHash("sha256").update(url).digest("hex"), sha };
    if (request.prUrl !== undefined) {
      pr = await probeReviewPr(repo, request.prUrl, undefined, signal);
      if (!pr) return { state: "unavailable", reason: "pr" };
      if (pr.url !== request.prUrl || pr.number !== reviewPrNumber(request.prUrl) || pr.headRefName !== branch ||
          pr.headRefOid !== sha || !matchesSource(url, pr)) {
        return { state: "invalid", reason: "pr", observedSha: pr.headRefOid };
      }
    }
  }
  const local = await localHead(repo, branch, signal);
  if (!remote && local !== sha) return { state: "invalid", reason: "branch", observedSha: local };
  const type = await runGitBackground(repo, ["cat-file", "-t", sha], { ...probe, signal, isolated: true });
  if (type.code !== 0) return { state: "unavailable", reason: "git" };
  if (type.stdout.trim() !== "commit") return { state: "invalid", reason: "commit" };
  return { state: "matched", snapshot: { branch, sha, local, remote, pr, observedAt: Date.now() } };
}

export async function resolveReviewTarget(repo: string, input: unknown, signal?: AbortSignal): Promise<ReviewCheck> {
  try {
    const request = await parseRequest(repo, input, signal);
    return request ? await checkTarget(repo, request, signal) : { state: "invalid", reason: "request" };
  } catch (error) {
    if (signal?.aborted && error === signal.reason) throw error;
    return { state: "unavailable", reason: "git" };
  }
}

export function requireReviewMatch(check: ReviewCheck): ReviewVersion {
  if (check.state === "matched") return check.snapshot;
  if (check.state === "unavailable") {
    throw new Error({
      git: "无法读取 Git 仓库，请检查 Git 是否可用、项目是否为仓库、目标提交是否已在本地",
      remote: "无法核对指定远端，请检查远端名称、连接、权限和传输配置",
      pr: "无法核对指定 PR，请检查 PR 地址、查询工具的安装和登录状态以及访问权限",
      checkout: "无法读取审查目录或确认其所属仓库",
    }[check.reason]);
  }
  const what = {
    remote: "指定远端的地址及分支", pr: "指定 PR 的身份、状态及提交",
    branch: "本地分支", commit: "完整提交号和对象类型", checkout: "审查目录的独立检出",
    request: "审查目标，请明确选择本地或指定远端",
  }[check.reason];
  const observed = "observedSha" in check ? `，实际提交：${check.observedSha ?? "不存在"}` : "";
  throw new Error(`无法确认${what}（与要求不符${observed}）`);
}

export async function verifyReviewRefs(repo: string, before: ReviewVersion, signal?: AbortSignal): Promise<ReviewCheck> {
  const scope = before.remote ? { scope: "remote", remote: before.remote.name, prUrl: before.pr?.url } : { scope: "local" };
  const check = await resolveReviewTarget(repo, { branch: before.branch, expectedCommit: before.sha, ...scope }, signal);
  if (check.state !== "matched") return check;
  const now = check.snapshot;
  if (now.local !== before.local) return { state: "invalid", reason: "branch", observedSha: now.local };
  if (!isDeepStrictEqual(now.remote, before.remote)) return { state: "invalid", reason: "remote" };
  if (!isDeepStrictEqual(now.pr, before.pr)) return { state: "invalid", reason: "pr" };
  return check;
}

export async function verifyReviewTarget(repo: string, worktree: string, before: ReviewVersion, signal?: AbortSignal): Promise<ReviewCheck> {
  const check = await verifyReviewRefs(repo, before, signal);
  if (check.state !== "matched") return check;
  try {
    const options = { ...probe, signal };
    const symbolic = await runGitBackground(worktree, ["symbolic-ref", "-q", "HEAD"], options);
    if (symbolic.code === 0) return { state: "invalid", reason: "checkout" };
    if (symbolic.code !== 1) return { state: "unavailable", reason: "checkout" };
    if (await gitCommonDir(repo, options) !== await gitCommonDir(worktree, options)) return { state: "invalid", reason: "checkout" };
    const head = await resolveCommit(worktree, "HEAD", options);
    if (head !== before.sha) return { state: "invalid", reason: "checkout", observedSha: head };
    return check;
  } catch (error) {
    if (signal?.aborted && error === signal.reason) throw error;
    return { state: "unavailable", reason: "checkout" };
  }
}
