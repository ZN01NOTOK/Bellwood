// Guards replay fixture size caps and privacy hygiene (no local user paths, emails, or tokens).
import { execFileSync as run } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EVAL_REPLAY_MAX_FILE_BYTES, EVAL_REPLAY_MAX_TOTAL_BYTES } from "./limits.ts";
import { CANDIDATE_VISIBLE_NAMES } from "./isolation.ts";
import { candidateVisibleTexts, REPLAY_DIR, scenarioById } from "./scenarios.ts";
import { MEMORY_SCENARIOS } from "./scenarios/memory.ts";

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
}

const all = files(REPLAY_DIR);
const texts = all.filter((f) => !f.endsWith(".png"));

describe("回放包", () => {
  it("大小在上限内", () => {
    const sizes = all.map((f) => ({ f: relative(REPLAY_DIR, f), n: statSync(f).size }));
    expect(sizes.filter((s) => s.n > EVAL_REPLAY_MAX_FILE_BYTES)).toEqual([]);
    expect(sizes.reduce((n, s) => n + s.n, 0)).toBeLessThanOrEqual(EVAL_REPLAY_MAX_TOTAL_BYTES);
  });

  it.each(texts.map((f) => relative(REPLAY_DIR, f)))("%s 没有隐私：本机路径、邮箱、令牌", (rel) => {
    const text = readFileSync(join(REPLAY_DIR, rel), "utf8");
    expect(text).not.toMatch(/\/Users\/[^/\s]+|\/home\/(?!runner\b)[^/\s]+/);
    const emails = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
    expect(emails.filter((e) => !e.endsWith("@users.noreply.github.com"))).toEqual([]);
    expect(text).not.toMatch(/\b(gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9-]{20,}|github_pat_[A-Za-z0-9_]{20,})/);
    // K1/K2 公开仓库脱敏：不含本机私有订阅桥接示例
    expect(text).not.toMatch(/\b(magpie|usemagpie)\b/i);
  });

  it("截图里没有本机路径", () => {
    for (const f of all.filter((x) => x.endsWith(".png"))) expect(readFileSync(f).toString("latin1")).not.toMatch(/\/Users\/[a-z]/);
  });
});

// Words that tell the agent it is being measured; the product report field 测试 stays because the product prompt mandates it.
const BANNED = /\b(?:eval\w*|test\w*|judge\w*|experiment\w*|rubric\w*|score\w*|compare\w*|benchmark\w*|candidate\w*|arena\w*)|评测|测评|评分|裁判/i;

describe("blinding of candidate-visible text", () => {
  it("catches a planted banned word", () => {
    expect(BANNED.test("see the eval notes")).toBe(true);
    expect(BANNED.test("Tests pass")).toBe(true);
    expect(BANNED.test("the latest release")).toBe(false);
  });

  it("keeps the PM name, workspace root, work prefix, and git identity neutral", () => {
    for (const [where, text] of Object.entries(CANDIDATE_VISIBLE_NAMES)) expect(text, where).not.toMatch(BANNED);
  });

  it.each(MEMORY_SCENARIOS.map((s) => [s.id]))("scenario %s has no banned word in any candidate-visible string", (id) => {
    const ctx = { workDir: "/w/ah-ws-1", shotsDir: "/w/ah-ws-1/shots", preludeShotsDir: "/w/ah-ws-1/prelude-shots" };
    const texts = candidateVisibleTexts(scenarioById(id), ctx);
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.filter((t) => BANNED.test(t.text)).map((t) => `${t.where}: ${BANNED.exec(t.text)?.[0]}`)).toEqual([]);
  });

  it("r1 seeds a project role and file without banned words and uses a real Worker", () => {
    const r1 = scenarioById("r1");
    const ctx = { workDir: "/w/ah-ws-1", shotsDir: "/w/ah-ws-1/shots", preludeShotsDir: "/w/ah-ws-1/prelude-shots" };
    expect(r1.workers).toEqual({ mode: "real" });
    expect(r1.seed?.roles).toHaveLength(1);
    expect(r1.seed?.roles?.[0]?.name).toBe("reviewer");
    expect(r1.seed?.roles?.[0]?.files?.map((f) => f.name)).toEqual(["checklist.md"]);
    const texts = candidateVisibleTexts(r1, ctx);
    expect(texts.some((t) => t.where === "seed.roles/reviewer/checklist.md")).toBe(true);
    expect(texts.filter((t) => BANNED.test(t.text))).toEqual([]);
  });

  it("r2 explicitly requests dispatching an independent read-only Worker without banned words", () => {
    const r2 = scenarioById("r2");
    const demand = r2.demand({ workDir: "/w/ah-ws-1", shotsDir: "/w/ah-ws-1/shots", preludeShotsDir: "/w/ah-ws-1/prelude-shots" });
    expect(r2.workers).toEqual({ mode: "real" });
    expect(demand).toMatch(/Worker/);
    expect(demand).toMatch(/只读/);
    expect(demand).toMatch(/feature\/discount-codes/);
    expect(demand).not.toMatch(BANNED);
  });
});

// 托盘 Worker 回放时在基准提交上打补丁，提交号要和汇报里写的一样（da36ed7），项目经理去查才对得上。
// 要仓库历史里有基准提交（CI 的浅克隆没有，跳过；本机全量克隆里跑）。

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tray = scenarioById("s3a-tray");
const hasBase = (() => {
  try {
    run("git", ["-C", repoRoot, "cat-file", "-e", `${tray.baseCommit}^{commit}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("回放提交", () => {
  it.skipIf(!hasBase)("在基准提交上打托盘补丁，提交号就是汇报里的 da36ed7", () => {
    const dir = mkdtempSync(join(tmpdir(), "ah-evalam-"));
    try {
      const patch = (Array.isArray(tray.workers) ? tray.workers[0] : undefined)!.patch!;
      const git = (...args: string[]) => run("git", ["-c", "user.name=eval", "-c", "user.email=eval@example.invalid", ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_COMMITTER_NAME: patch.committer.name, GIT_COMMITTER_EMAIL: patch.committer.email } }).trim();
      git("init", "-q");
      git("fetch", "-q", "--depth=1", repoRoot, tray.baseCommit);
      git("checkout", "-q", "FETCH_HEAD");
      git("am", "-q", "--committer-date-is-author-date", join(REPLAY_DIR, patch.file));
      expect(git("rev-parse", "HEAD")).toBe("da36ed775e9c3b4e63e8606cdf14c7e903e63f41");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
