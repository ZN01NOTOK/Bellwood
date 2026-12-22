import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { devNull, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import { diffReviewSnapshot } from "../../shared/review.ts";
import { removeTreeWithRetry } from "../platform/index.ts";
import { resolveBranchTip } from "./branch-tip.ts";
import * as gh from "./gh.ts";
import { addWorktree } from "./git.ts";
import { probePrByUrl } from "./pr.ts";
import { resolveReviewTarget, verifyReviewTarget } from "./review-target.ts";

let root: string;
let repo: string;
let checkout: string;
let h1: string;

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(cwd: string) {
  git("-C", cwd, "commit", "--allow-empty", "-qm", "change");
  return git("-C", cwd, "rev-parse", "HEAD");
}

function bare(remote: string) {
  const path = join(root, remote + ".git");
  git("init", "-q", "--bare", "-b", "main", path);
  git("-C", repo, "remote", "add", remote, path);
  git("-C", repo, "push", "-q", remote, "main");
  return path;
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "bellwood-review-")));
  repo = join(root, "repo");
  checkout = join(root, "review");
  vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_AUTHOR_NAME", "Test");
  vi.stubEnv("GIT_AUTHOR_EMAIL", "test@example.com");
  vi.stubEnv("GIT_COMMITTER_NAME", "Test");
  vi.stubEnv("GIT_COMMITTER_EMAIL", "test@example.com");
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
  git("init", "-q", "-b", "main", repo);
  h1 = commit(repo);
  await addWorktree({ repoFolder: repo, worktreePath: checkout, branch: null, base: h1 });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await removeTreeWithRetry(root);
});

const target = () => ({ branch: "main", expectedCommit: h1 });
const remote = () => ({ ...target(), scope: "remote", remote: "up" });

async function start(request: unknown) {
  const result = await resolveReviewTarget(repo, request);
  expect(result.state).toBe("matched");
  if (result.state !== "matched") throw new Error(result.reason);
  const checked = await verifyReviewTarget(repo, checkout, result.snapshot);
  expect(checked.state).toBe("matched");
  if (checked.state !== "matched") throw new Error(checked.reason);
  return checked.snapshot;
}

it("pins the real main branch without remotes and rejects a descendant even though the graph selects it", async () => {
  const snapshot = await start({ ...target(), expectedCommit: h1.toUpperCase() });
  expect(snapshot).toMatchObject({ branch: "main", sha: h1, local: h1, remote: null, pr: null });
  const h2 = commit(repo);
  expect(git("-C", repo, "rev-parse", h2 + "^")).toBe(h1);
  expect((await resolveBranchTip(repo, "main", h1)).commit).toBe(h2);
  expect(await resolveReviewTarget(repo, target())).toMatchObject({ state: "invalid", observedSha: h2 });
  expect(await verifyReviewTarget(repo, checkout, snapshot)).toMatchObject({ state: "invalid", observedSha: h2 });
  expect(git("-C", checkout, "rev-parse", "HEAD")).toBe(h1);
  expect(git("-C", repo, "rev-parse", "main")).toBe(h2);
});

const prUrl = "https://forge.invalid/org/repo/pull/7";
function fakePr(url = prUrl, source = "git@forge.invalid:org/repo.git") {
  const path = bare("up");
  git("-C", repo, "remote", "set-url", "up", source);
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file:ssh");
  vi.stubEnv("GIT_SSH_VARIANT", "ssh");
  vi.stubEnv("FAKE_REMOTE", path.replaceAll("\\", "/"));
  vi.stubEnv("GIT_SSH_COMMAND", 'git upload-pack "$FAKE_REMOTE" #');
  writeExecutableNodeScript(join(root, "gh"), `
    const [command, action, url, flag, fields] = process.argv.slice(2);
    if (command !== "pr" || action !== "view" || url !== process.env.FAKE_PR_URL || flag !== "--json") process.exit(2);
    const pr = JSON.parse(process.env.FAKE_PR);
    console.log(JSON.stringify(Object.fromEntries(fields.split(",").map(key => [key, pr[key]]))));
  `);
  vi.stubEnv("PATH", root + delimiter + process.env.PATH);
  const pr = {
    id: "PR_7", number: 7, state: "OPEN", url, headRefName: "main", headRefOid: h1, baseRefName: "release",
    headRepository: { id: "R_1", name: "repo" }, headRepositoryOwner: { login: "org" },
  };
  vi.stubEnv("FAKE_PR_URL", url);
  vi.stubEnv("FAKE_PR", JSON.stringify(pr));
  return pr;
}

it("accepts the documented SSH-over-HTTPS endpoint only for its forge, user, port and repository", async () => {
  const url = "https://github.com/org/repo/pull/7";
  const endpoint = "ssh://git@ssh.github.com:443/org/repo.git";
  const pr = fakePr(url, endpoint);
  const request = { ...remote(), prUrl: url };
  expect(await start(request)).toMatchObject({ remote: { name: "up", sha: h1 }, pr: { url } });
  for (const source of [
    "ssh://git@ssh.github.com/org/repo.git", "ssh://git@ssh.github.com:22/org/repo.git", "git@ssh.github.com:org/repo.git",
    "ssh://other@ssh.github.com:443/org/repo.git", "ssh://git:pw@ssh.github.com:443/org/repo.git", "ssh://git@github.com:443/org/repo.git",
    "ssh://git@ssh.github.com:443/fork/repo.git", "ssh://git@ssh.github.com:443/org/other.git", "ssh://git@ssh.forge.invalid:443/org/repo.git",
  ]) {
    git("-C", repo, "remote", "set-url", "up", source);
    expect(await resolveReviewTarget(repo, request), source).toMatchObject({ state: "invalid", reason: "pr" });
  }
  git("-C", repo, "remote", "set-url", "up", endpoint);
  for (const other of [prUrl, "http://github.com/org/repo/pull/7"]) {
    vi.stubEnv("FAKE_PR_URL", other);
    vi.stubEnv("FAKE_PR", JSON.stringify({ ...pr, url: other }));
    expect(await resolveReviewTarget(repo, { ...request, prUrl: other }), other).toMatchObject({ state: "invalid", reason: "pr" });
  }
});

it("treats an explicit default SSH port on github.com like the implicit one and nothing else", async () => {
  const url = "https://github.com/org/repo/pull/7";
  fakePr(url, "git@github.com:org/repo.git");
  const request = { ...remote(), prUrl: url };
  const implicit = await start(request);
  git("-C", repo, "remote", "set-url", "up", "ssh://git@github.com:22/org/repo.git");
  expect(await start(request)).toMatchObject({ remote: { name: "up", sha: h1 }, pr: implicit.pr });
  for (const source of [
    "ssh://git@github.com:2222/org/repo.git", "ssh://git@github.com:443/org/repo.git", "ssh://git@ssh.github.com:22/org/repo.git",
    "ssh://git@ssh.github.com:2222/org/repo.git", "ssh://git@github.com:22/fork/repo.git", "ssh://git@github.com:22/org/other.git",
    "ssh://git@forge.invalid:22/org/repo.git", "ssh://git@github.com.invalid:22/org/repo.git",
  ]) {
    git("-C", repo, "remote", "set-url", "up", source);
    expect(await resolveReviewTarget(repo, request), source).toMatchObject({ state: "invalid", reason: "pr" });
  }
});

it("keeps an explicit SSH port significant on other forges", async () => {
  fakePr(prUrl, "ssh://git@forge.invalid:22/org/repo.git");
  expect(await resolveReviewTarget(repo, { ...remote(), prUrl })).toMatchObject({ state: "invalid", reason: "pr" });
});

it("detects an OPEN PR that switched heads", async () => {
  const pr = fakePr();
  const request = { ...remote(), prUrl };
  const snapshot = await start(request);
  git("-C", repo, "switch", "-q", "-c", "other");
  const h2 = commit(repo);
  vi.stubEnv("FAKE_PR", JSON.stringify({ ...pr, headRefOid: h2 }));
  const now = await probePrByUrl(repo, prUrl);
  expect(now).toEqual({ number: 7, state: "OPEN", url: prUrl });
  expect(diffReviewSnapshot("main", { sha: h1, remote: null, pr }, { sha: h1, remote: null, pr: now })).toEqual([]);
  expect(await resolveReviewTarget(repo, request)).toMatchObject({ state: "invalid", observedSha: h2 });
  expect(await verifyReviewTarget(repo, checkout, snapshot)).toMatchObject({ state: "invalid", observedSha: h2 });
  vi.stubEnv("FAKE_PR", JSON.stringify(pr));
  expect((await verifyReviewTarget(repo, checkout, snapshot)).state).toBe("matched");
});

it("requires the same PR, source repository and branch, base and state", async () => {
  const pr = fakePr();
  const request = { ...remote(), prUrl };
  const snapshot = await start(request);
  for (const change of [
    { id: "PR_8" }, { number: 8 }, { url: "https://forge.invalid/else/repo/pull/7" }, { headRefName: "other" },
    { headRepositoryOwner: { login: "fork" } }, { headRepository: { name: "other", id: "R_2" } },
    { headRepository: { ...pr.headRepository, id: "R_2" } }, { baseRefName: "other" }, { state: "CLOSED" },
  ]) {
    vi.stubEnv("FAKE_PR", JSON.stringify({ ...pr, ...change }));
    expect((await verifyReviewTarget(repo, checkout, snapshot)).state, JSON.stringify(change)).toBe("invalid");
  }
  vi.stubEnv("FAKE_PR", JSON.stringify({ ...pr, headRepositoryOwner: { login: "fork" } }));
  expect((await resolveReviewTarget(repo, request)).state).toBe("invalid");
}, 30_000);

it("fails closed when the specified PR cannot be identified", async () => {
  const pr = fakePr();
  const snapshot = await start({ ...remote(), prUrl });
  for (const output of [{ ...pr, headRefOid: h1.slice(0, 7) }, { ...pr, headRepository: null }, {}, null]) {
    vi.stubEnv("FAKE_PR", JSON.stringify(output));
    expect((await verifyReviewTarget(repo, checkout, snapshot)).state).toBe("unavailable");
  }
  vi.stubEnv("FAKE_PR", "auth failure");
  expect((await verifyReviewTarget(repo, checkout, snapshot)).state).toBe("unavailable");
});

it("compares the remote tip exactly without changing the local branch or tracking ref", async () => {
  const path = bare("up");
  const snapshot = await start(target());
  expect(snapshot.remote).toMatchObject({ name: "up", sha: h1 });
  expect(JSON.stringify(snapshot)).not.toContain(path);
  const other = join(root, "other");
  git("clone", "-q", path, other);
  const h2 = commit(other);
  git("-C", other, "push", "-q", "origin", "main");
  expect(await verifyReviewTarget(repo, checkout, snapshot)).toMatchObject({ state: "invalid", observedSha: h2 });
  expect(await resolveReviewTarget(repo, remote())).toMatchObject({ state: "invalid", observedSha: h2 });
  expect((await resolveReviewTarget(repo, { ...remote(), expectedCommit: h2 })).state).toBe("unavailable");
  expect(git("-C", repo, "rev-parse", "main", "refs/remotes/up/main")).toBe(h1 + "\n" + h1);
  expect((await resolveBranchTip(repo, "main", h1)).commit).toBe(h2);
  expect((await resolveReviewTarget(repo, { ...remote(), expectedCommit: h2 })).state).toBe("matched");
});

it("records the actual local observation and invalidates it even when the remote stays pinned", async () => {
  bare("up");
  const h2 = commit(repo);
  const snapshot = await start(remote());
  expect(snapshot.local).toBe(h2);
  const h3 = commit(repo);
  expect(await verifyReviewTarget(repo, checkout, snapshot)).toMatchObject({ state: "invalid", observedSha: h3 });
});

it("pins a selected remote and refuses to substitute another with the same tip", async () => {
  bare("up");
  const path = bare("other");
  expect((await resolveReviewTarget(repo, target())).state).toBe("invalid");
  const snapshot = await start(remote());
  git("-C", repo, "remote", "set-url", "up", path);
  expect((await verifyReviewTarget(repo, checkout, snapshot)).state).toBe("invalid");
});

function mirror(name: string, sha: string) {
  const path = join(root, name + ".git");
  git("init", "-q", "--bare", "-b", "main", path);
  git("-C", repo, "push", "-q", path, `${sha}:refs/heads/main`);
  return path;
}

// Mutates the repository config right after the observed git subcommand exits, before the daemon sees its output.
function interceptGit() {
  const bin = join(root, "git-bin");
  const log = join(root, "git.log");
  writeFileSync(log, "");
  writeExecutableNodeScript(join(bin, "git"), `
    const { appendFileSync } = require("node:fs");
    const { spawnSync } = require("node:child_process");
    const env = { ...process.env, PATH: process.env.REAL_PATH };
    const args = process.argv.slice(2);
    appendFileSync(process.env.SHIM_LOG, JSON.stringify(args) + "\\n");
    const run = spawnSync("git", args, { env, stdio: "inherit" });
    const hooks = JSON.parse(process.env.SHIM_HOOKS || "{}");
    for (const hook of hooks[args.find(arg => arg in hooks)] ?? []) {
      appendFileSync(process.env.SHIM_LOG, "hook " + JSON.stringify(hook) + "\\n");
      spawnSync("git", ["-C", process.env.HOOK_REPO, ...hook], { env, stdio: "ignore" });
    }
    process.exit(run.status ?? 1);
  `);
  vi.stubEnv("REAL_PATH", process.env.PATH);
  vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
  vi.stubEnv("SHIM_LOG", log);
  vi.stubEnv("HOOK_REPO", repo);
  return async (hooks: Record<string, string[][]>, run: () => Promise<unknown>) => {
    vi.stubEnv("SHIM_HOOKS", JSON.stringify(hooks));
    const result = await run().finally(() => vi.stubEnv("SHIM_HOOKS", ""));
    const fired = Object.values(hooks).flat().map(hook => "hook " + JSON.stringify(hook));
    expect(readFileSync(log, "utf8").split("\n")).toEqual(expect.arrayContaining(fired));
    return result;
  };
}

it("lists the branch from the exact repository whose address it recorded, through swaps, rewrites and restores", async () => {
  const a = bare("up");
  const h2 = commit(repo);
  const b = mirror("b", h2);
  const withHooks = interceptGit();
  const request = { ...remote(), expectedCommit: h2 };
  const pinnedToA = { state: "invalid", reason: "remote", observedSha: h1 };
  const swap = { "get-url": [["remote", "set-url", "up", b]] };
  expect(await withHooks(swap, () => resolveReviewTarget(repo, request))).toMatchObject(pinnedToA);
  expect(git("-C", repo, "remote", "get-url", "up")).toBe(b);
  git("-C", repo, "remote", "set-url", "up", a);
  const restore = { ...swap, "ls-remote": [["remote", "set-url", "up", a]] };
  expect(await withHooks(restore, () => resolveReviewTarget(repo, request))).toMatchObject(pinnedToA);
  expect(git("-C", repo, "remote", "get-url", "up")).toBe(a);
  const rewriteObserved = { "get-url": [["config", `url.${b}.insteadOf`, a]], "ls-remote": [["config", "--unset", `url.${b}.insteadOf`]] };
  expect(await withHooks(rewriteObserved, () => resolveReviewTarget(repo, request))).toMatchObject(pinnedToA);

  git("-C", repo, "remote", "set-url", "up", "mirror:");
  git("-C", repo, "config", `url.${a}.insteadOf`, "mirror:");
  expect((await resolveReviewTarget(repo, target())).state).toBe("matched");
  const toB = [["config", "--unset", `url.${a}.insteadOf`], ["config", `url.${b}.insteadOf`, "mirror:"]];
  const toA = [["config", "--unset", `url.${b}.insteadOf`], ["config", `url.${a}.insteadOf`, "mirror:"]];
  expect(await withHooks({ "get-url": toB, "ls-remote": toA }, () => resolveReviewTarget(repo, request))).toMatchObject(pinnedToA);
  expect(git("-C", repo, "remote", "get-url", "up")).toBe(a);
});

it("rechecks the recorded repository by the same rule instead of a substitute that kept the old tip", async () => {
  const a = bare("up");
  const b = mirror("b", h1);
  const snapshot = await start(remote());
  const other = join(root, "other");
  git("clone", "-q", a, other);
  const h3 = commit(other);
  git("-C", other, "push", "-q", "origin", "main");
  const withHooks = interceptGit();
  const hooks = { "get-url": [["remote", "set-url", "up", b]], "ls-remote": [["remote", "set-url", "up", a]] };
  expect(await withHooks(hooks, () => verifyReviewTarget(repo, checkout, snapshot))).toMatchObject({ state: "invalid", observedSha: h3 });
});

it("keeps credentials from the recorded address off the initial git command lines the daemon starts and out of the result", async () => {
  // Only the git processes the daemon launches are logged; https is refused before git would spawn a transport helper, whose argv is not observed.
  bare("up");
  const secret = "s3cret-token";
  git("-C", repo, "remote", "set-url", "up", `https://user:${secret}@forge.invalid/org/repo.git`);
  const withHooks = interceptGit();
  const result = await withHooks({}, () => resolveReviewTarget(repo, remote()));
  expect(result).toMatchObject({ state: "unavailable", reason: "remote" });
  expect(JSON.stringify(result)).not.toContain(secret);
  const log = readFileSync(join(root, "git.log"), "utf8");
  expect(log).toContain("ls-remote");
  expect(log).not.toContain(secret);
});

async function loopbackHttp() {
  const lines: string[] = [];
  const server = createServer(socket => socket.once("data", data => {
    lines.push(data.toString().split("\r\n")[0]!);
    socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, lines };
}

it("refuses before connecting when the selected remote has transport settings a pinned address would drop", async () => {
  bare("up");
  const server = await loopbackHttp();
  const origin = `${server.url}/org/repo.git`;
  const proxied = `GET ${origin}/info/refs?service=git-upload-pack HTTP/1.1`;
  for (const key of ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY"]) vi.stubEnv(key, "");
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file:http");
  git("-C", repo, "remote", "set-url", "up", origin);
  git("-C", repo, "config", "remote.up.proxy", server.url);
  await promisify(execFile)("git", ["-C", repo, "ls-remote", "up", "refs/heads/main"]).catch(() => undefined);
  expect(server.lines).toEqual([proxied]);
  git("-C", repo, "config", "--unset", "remote.up.proxy");
  const withHooks = interceptGit();
  for (const [key, value] of [["proxy", server.url], ["proxy", ""], ["proxyAuthMethod", "basic"], ["uploadpack", "custom-upload-pack"], ["vcs", "custom"], ["serverOption", "x"]] as const) {
    git("-C", repo, "config", `remote.up.${key}`, value);
    expect(await withHooks({}, () => resolveReviewTarget(repo, remote())), key).toEqual({ state: "unavailable", reason: "remote" });
    git("-C", repo, "config", "--unset", `remote.up.${key}`);
  }
  expect(readFileSync(join(root, "git.log"), "utf8")).not.toContain("ls-remote");
  expect(server.lines).toEqual([proxied]);
  git("-C", repo, "config", "remote.other.proxy", "http://127.0.0.1:9");
  git("-C", repo, "config", "http.proxy", server.url);
  expect(await resolveReviewTarget(repo, remote())).toEqual({ state: "unavailable", reason: "remote" });
  expect(server.lines).toEqual([proxied, proxied]);
});

it("never falls back from an unreachable remote but still honors explicit local scope", async () => {
  const path = bare("up");
  const snapshot = await start(remote());
  const missing = path + "-missing";
  git("-C", repo, "remote", "set-url", "up", missing);
  expect((await verifyReviewTarget(repo, checkout, snapshot)).state).not.toBe("matched");
  const unavailable = await resolveReviewTarget(repo, target());
  expect(unavailable.state).toBe("unavailable");
  expect(JSON.stringify(unavailable)).not.toContain(missing);
  expect((await resolveBranchTip(repo, "main", h1)).commit).toBe(h1);
  expect((await start({ ...target(), scope: "local" })).sha).toBe(h1);
});

it("checks detached HEAD in the project repository", async () => {
  const snapshot = await start(target());
  const other = join(root, "other");
  git("clone", "-q", repo, other);
  git("-C", other, "switch", "-q", "--detach");
  expect((await verifyReviewTarget(repo, other, snapshot)).state).toBe("invalid");
  git("-C", checkout, "switch", "-qc", "side");
  expect((await verifyReviewTarget(repo, checkout, snapshot)).state).toBe("invalid");
  git("-C", checkout, "switch", "-q", "--detach");
  const h2 = commit(checkout);
  expect(await verifyReviewTarget(repo, checkout, snapshot)).toMatchObject({ state: "invalid", observedSha: h2 });
  expect(git("-C", repo, "rev-parse", "main")).toBe(h1);
});

it("requires exact branch refs, a complete commit object and a coherent scope", async () => {
  git("-C", repo, "tag", "refs/heads/ghost", h1);
  for (const input of [
    null, {}, { branch: "main" }, { expectedCommit: h1 }, { ...target(), scope: "remote" },
    { ...remote(), scope: "local" }, { ...remote(), remote: "-h" }, { ...target(), scope: "typo" },
    ...["--help", "bad.lock/x", "bad\nbranch", "HEAD~1", "x@{0}"].map(branch => ({ ...target(), branch })),
    ...["HEAD", "--help", h1 + "^", h1.slice(0, 12), h1 + "\n", "x".repeat(40), "1".repeat(64)].map(expectedCommit => ({ ...target(), expectedCommit })),
    ...["file:///tmp/a", "https://secret@forge.invalid/org/repo/pull/7", prUrl + "?token=x", prUrl + "\n", "https://forge.invalid/"].map(url => ({ ...remote(), prUrl: url })),
  ]) expect((await resolveReviewTarget(repo, input)).state, JSON.stringify(input)).toBe("invalid");
  expect((await resolveReviewTarget(repo, { ...target(), branch: "ghost" })).state).toBe("invalid");
  expect((await resolveReviewTarget(repo, remote())).state).not.toBe("matched");
  expect((await resolveReviewTarget(root, target())).state).toBe("unavailable");
  vi.stubEnv("PATH", root);
  expect((await resolveReviewTarget(repo, target())).state).toBe("unavailable");
});

it("rejects a full tree object even when the requested ref points to that exact object", async () => {
  const tree = git("-C", repo, "rev-parse", "HEAD^{tree}");
  git("-C", repo, "tag", "tree", tree);
  git("-C", repo, "symbolic-ref", "refs/heads/tree", "refs/tags/tree");
  expect(git("-C", repo, "rev-parse", "refs/heads/tree")).toBe(tree);
  expect(await resolveReviewTarget(repo, { branch: "tree", expectedCommit: tree })).toEqual({ state: "invalid", reason: "commit" });
});

it("rejects even a resolvable 40-digit abbreviation in a SHA-256 repository", async () => {
  const path = join(root, "sha256");
  git("init", "-q", "--object-format=sha256", "-b", "main", path);
  const sha = commit(path);
  expect(sha).toHaveLength(64);
  expect((await resolveReviewTarget(path, { ...target(), expectedCommit: sha })).state).toBe("matched");
  expect((await resolveReviewTarget(path, { ...target(), expectedCommit: sha.slice(0, 40) })).state).toBe("invalid");
});

it("stops preflight on cancellation, including an in-flight PR lookup", async () => {
  const stopped = AbortSignal.abort();
  await expect(resolveReviewTarget(repo, target(), stopped)).rejects.toBe(stopped.reason);
  fakePr();
  writeExecutableNodeScript(join(root, "gh"), `
    require("node:fs").writeFileSync(process.env.PROBE_STARTED, "yes");
    setInterval(() => {}, 1000);
  `);
  const marker = join(root, "started");
  vi.stubEnv("PROBE_STARTED", marker);
  const controller = new AbortController();
  const probe = vi.spyOn(gh, "execGh");
  const pending = resolveReviewTarget(repo, { ...remote(), prUrl }, controller.signal);
  try {
    await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toBe("yes"), { timeout: 4000 });
  } finally {
    controller.abort();
  }
  await expect(pending).rejects.toBe(controller.signal.reason);
  await expect(probe.mock.results[0]!.value).resolves.toMatchObject({ code: "ABORT_ERR" });
}, 10000);
