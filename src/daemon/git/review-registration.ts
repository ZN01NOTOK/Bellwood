import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { MAX_PATH_BYTES } from "../../shared/limits.ts";
import { normalizePathForComparison } from "../platform/index.ts";
import type { AddWorktreeOptions } from "./git.ts";

type Run = (cwd: string, args: string[], signal?: AbortSignal) => Promise<string>;

const OTHER_TYPE = "OTHER_TYPE";
const GONE = new Set<unknown>(["ENOENT", "ENOTDIR", OTHER_TYPE]);

function identity(path: string, directory: boolean) {
  const stat = lstatSync(path, { bigint: true });
  if (!(directory ? stat.isDirectory() : stat.isFile())) throw Object.assign(new Error("无法确认审查目录归属"), { code: OTHER_TYPE });
  if (!stat.ino) throw new Error("无法确认审查目录归属");
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

const readIdentity = (path: string) =>
  JSON.stringify([realpathSync.native(path), identity(path, true), identity(join(path, ".git"), false)]);

export function reviewCheckoutIdentity(path: string): string | null {
  try {
    return readIdentity(path);
  } catch {
    return null;
  }
}

/** `unknown` means the file system would not answer, which is neither a match nor proof of a replacement. */
export function compareReviewCheckout(path: string, expected: string): "same" | "changed" | "unknown" {
  try {
    return readIdentity(path) === expected ? "same" : "changed";
  } catch (error) {
    return GONE.has((error as NodeJS.ErrnoException).code) ? "changed" : "unknown";
  }
}

function pointer(link: string) {
  const stat = lstatSync(link);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_PATH_BYTES) throw new Error("无法核对审查目录的登记文件");
  return readFileSync(link, "utf8").replace(/\r?\n$/, "");
}

function onlyLink(path: string) {
  const entries = readdirSync(path);
  return entries.length === 1 && entries[0] === ".git";
}

export async function registerReview(
  options: AddWorktreeOptions, commit: string, run: Run, checkFilters: (path: string, signal?: AbortSignal) => Promise<void>,
) {
  const { repoFolder: repo, worktreePath: path, signal } = options;
  if (options.branch !== null) throw new Error("审查只能使用独立检出");
  await checkFilters(repo, signal);
  const common = (await run(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal)).replace(/\r?\n$/, "");
  signal?.throwIfAborted();
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(path);
  const root = identity(path, true);
  const token = "review-" + randomUUID();
  let owner: { link: string; checkout: string; admin: string; registration: string } | undefined;
  const sameRoot = () => identity(path, true) === root;
  const dotGit = join(path, ".git");
  const owned = () => owner && sameRoot() && owner.checkout === reviewCheckoutIdentity(path) &&
    owner.link === pointer(dotGit) && identity(owner.admin, true) === owner.registration;

  async function claim() {
    // A cancelled add can finish registering before the child exits. Only this attempt knows the lock reason.
    const entry = pointer(dotGit);
    const admin = resolve(path, entry.slice("gitdir: ".length));
    const same = (a: string, b: string) => normalizePathForComparison(realpathSync.native(a)) === normalizePathForComparison(realpathSync.native(b));
    if (!sameRoot() || !entry.startsWith("gitdir: ") || !same(dirname(admin), join(common, "worktrees")) ||
        !lstatSync(admin).isDirectory() || pointer(join(admin, "locked")) !== token ||
        !same(resolve(admin, pointer(join(admin, "gitdir"))), dotGit)) throw new Error("无法确认审查目录登记归属");
    const checkout = reviewCheckoutIdentity(path);
    if (!checkout) throw new Error("无法确认审查目录登记归属");
    const registration = identity(admin, true);
    await run(repo, ["worktree", "unlock", path]);
    owner = { link: entry, checkout, admin, registration };
    return checkout;
  }

  async function unwind() {
    if (!sameRoot()) return;
    if (!owner && !readdirSync(path).length) return rmdirSync(path);
    if (!owner) await claim();
    if (!owned() || !onlyLink(path)) return;
    const head = await run(path, ["rev-parse", "--verify", "HEAD"]);
    if (head.trim() !== commit || !owned() || !onlyLink(path)) return;
    // Never recursively remove a checkout. A concurrent new file makes rmdir fail safely.
    unlinkSync(dotGit);
    rmdirSync(path);
    await run(repo, ["worktree", "remove", path]);
  }

  try {
    await options.prepareDir?.(path);
    signal?.throwIfAborted();
    if (!sameRoot() || readdirSync(path).length) throw new Error("审查目录在登记前已变化");
    await run(repo, ["worktree", "add", "--no-checkout", "--detach", "--lock", "--reason", token, path, commit], signal);
    const reviewIdentity = await claim();
    // Conditional includes can select different filters in a linked worktree.
    await checkFilters(path, signal);
    if (!owned() || !onlyLink(path)) throw new Error("审查目录在检出前已变化");
    await run(path, ["read-tree", "-m", "-u", "HEAD"], signal);
    if (!owned()) throw new Error("审查目录在检出时已变化");
    return { created: true, baseCommit: commit, reviewIdentity };
  } catch (error) {
    await unwind().catch(() => {});
    throw error;
  }
}
