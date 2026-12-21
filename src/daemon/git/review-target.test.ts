import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import { diffReviewSnapshot } from "../../shared/review.ts";
import { removeTreeWithRetry } from "../platform/index.ts";
import { resolveBranchTip } from "./branch-tip.ts";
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
function fakePr() {
  const path = bare("up");
  git("-C", repo, "remote", "set-url", "up", "git@forge.invalid:org/repo.git");
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file:ssh");
  vi.stubEnv("GIT_SSH_VARIANT", "ssh");
  vi.stubEnv("FAKE_REMOTE", path.replaceAll("\\", "/"));
  vi.stubEnv("GIT_SSH_COMMAND", 'git upload-pack "$FAKE_REMOTE" #');
  writeExecutableNodeScript(join(root, "gh"), `
    const [command, action, url, flag, fields] = process.argv.slice(2);
    if (command !== "pr" || action !== "view" || url !== ${JSON.stringify(prUrl)} || flag !== "--json") process.exit(2);
    const pr = JSON.parse(process.env.FAKE_PR);
    console.log(JSON.stringify(Object.fromEntries(fields.split(",").map(key => [key, pr[key]]))));
  `);
  vi.stubEnv("PATH", root + delimiter + process.env.PATH);
  const pr = {
    id: "PR_7", number: 7, state: "OPEN", url: prUrl, headRefName: "main", headRefOid: h1, baseRefName: "release",
    headRepository: { id: "R_1", name: "repo" }, headRepositoryOwner: { login: "org" },
  };
  vi.stubEnv("FAKE_PR", JSON.stringify(pr));
  return pr;
}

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
