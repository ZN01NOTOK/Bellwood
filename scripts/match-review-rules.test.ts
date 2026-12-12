import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDefaultDeps,
  formatMatchedRules,
  main,
  matchReviewRules,
  parseReviewRules,
  type MatchCliDeps,
  type MatchedReviewRule,
  type ReviewRule,
} from "./match-review-rules.ts";
import { REPO_ROOT } from "./stage-runtime-common.ts";

const SAMPLE_REVIEW_MD = `# Review rules

## Match rules by path

Prose outside Rules.

## Rules

### First rule

Trigger: \`src/vendors/*/driver.ts\`, \`REVIEW.md\`

Check: Verify vendor driver contract.

Seen in: #1

### Hidden and nested rule

Trigger: \`.github/**\`, \`src/web/**/use*.ts\`

Check: Check workflow permissions
and hook stability.

Seen in: #2
`;

function fakeDeps(overrides: Partial<MatchCliDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const gitBases: string[] = [];
  const gitRuleBases: string[] = [];
  const deps: MatchCliDeps = {
    resolveGitBase: (explicitBase) => explicitBase ?? "origin/main",
    readReviewMd: () => SAMPLE_REVIEW_MD,
    readGitReviewMd: (base) => {
      gitRuleBases.push(base);
      return SAMPLE_REVIEW_MD;
    },
    gitDiffFiles: (base) => {
      gitBases.push(base);
      return ["src/vendors/claude/driver.ts"];
    },
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    ...overrides,
  };
  return { deps, out, err, gitBases, gitRuleBases };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
}

describe("parseReviewRules", () => {
  it("parses rule titles, trigger globs, and Check text from real REVIEW.md and fixtures", () => {
    const parsed: ReviewRule[] = parseReviewRules(SAMPLE_REVIEW_MD);
    expect(parsed).toEqual([
      {
        title: "First rule",
        triggers: ["src/vendors/*/driver.ts", "REVIEW.md"],
        check: "Verify vendor driver contract.",
      },
      {
        title: "Hidden and nested rule",
        triggers: [".github/**", "src/web/**/use*.ts"],
        check: "Check workflow permissions and hook stability.",
      },
    ]);

    const realRules = parseReviewRules(readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf8"));
    expect(realRules.length).toBeGreaterThan(10);
    expect(realRules.every((r) => r.triggers.length > 0 && r.check.length > 0)).toBe(true);
  });

  it("rejects missing Rules section, empty Rules section, missing Trigger globs, and missing Check text", () => {
    expect(() => parseReviewRules("# Empty\n")).toThrow(/no "## Rules" section/);
    expect(() => parseReviewRules("## Rules\n\nNo rules yet.\n")).toThrow(/lists no rules/);
    expect(() => parseReviewRules("## Rules\n\n### Broken\n\nCheck: x\n")).toThrow(/no Trigger globs/);
    expect(() => parseReviewRules("## Rules\n\n### Broken\n\nTrigger: `a.ts`\n")).toThrow(/no Check text/);
  });
});

describe("matchReviewRules", () => {
  it("matches paths via REVIEW.md glob semantics, normalizes Windows/relative paths, and deduplicates", () => {
    const rules = parseReviewRules(SAMPLE_REVIEW_MD);
    const matches: MatchedReviewRule[] = matchReviewRules(
      [
        ".\\src\\vendors\\claude\\driver.ts",
        "src/vendors/claude/driver.ts",
        "src/vendors/claude/sub/driver.ts",
        ".github/.hidden/check.yml",
        "src/web/.a/useFoo.ts",
        "docs/unrelated.md",
      ],
      rules,
    );
    expect(matches).toEqual([
      { rule: rules[0]!, matchedFiles: ["src/vendors/claude/driver.ts"] },
      { rule: rules[1]!, matchedFiles: [".github/.hidden/check.yml", "src/web/.a/useFoo.ts"] },
    ]);
    expect(formatMatchedRules(matches)).toContain("### First rule\nMatched: src/vendors/claude/driver.ts\nCheck: Verify vendor driver contract.");
    expect(formatMatchedRules([])).toBe("No REVIEW.md rules matched.");
  });
});

describe("main", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("matches positional path arguments and --git (default origin/main and custom --base)", () => {
    const direct = fakeDeps();
    expect(main(["REVIEW.md"], direct.deps)).toBe(0);
    expect(direct.out[0]).toContain("### First rule");
    expect(direct.out[0]).toContain("Check: Verify vendor driver contract.");
    expect(direct.gitBases).toEqual([]);
    expect(direct.gitRuleBases).toEqual([]);

    const gitRun = fakeDeps();
    expect(main(["--git"], gitRun.deps)).toBe(0);
    expect(gitRun.gitBases).toEqual(["origin/main"]);
    expect(gitRun.gitRuleBases).toEqual(["origin/main"]);
    expect(gitRun.out[0]).toContain("Matched: src/vendors/claude/driver.ts");

    const customBase = fakeDeps();
    expect(main(["--git", "--base", "main"], customBase.deps)).toBe(0);
    expect(customBase.gitBases).toEqual(["main"]);
    expect(customBase.gitRuleBases).toEqual(["main"]);

    const noMatch = fakeDeps();
    expect(main(["docs/unrelated.md"], noMatch.deps)).toBe(0);
    expect(noMatch.out[0]).toBe("No REVIEW.md rules matched.");
  });

  it("suggests planned paths only when --git has no input", () => {
    const { deps, out } = fakeDeps({ gitDiffFiles: () => [] });
    expect(main(["--git"], deps)).toBe(0);
    expect(out[0]).toContain("No changed paths");
    expect(out[0]).toContain("--git <path>");
    expect(main(["--git", "docs/unrelated.md"], deps)).toBe(0);
    expect(out[1]).toBe("No REVIEW.md rules matched.");
  });

  it("matches unstaged, staged and untracked paths against base rules before the first branch commit", () => {
    const repo = mkdtempSync(join(tmpdir(), "match-review-rules-"));
    dirs.push(repo);
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "REVIEW.md"), SAMPLE_REVIEW_MD);
    writeFileSync(join(repo, ".gitignore"), ".github/ignored.yml\n");
    mkdirSync(join(repo, ".github"));
    writeFileSync(join(repo, ".github/old.yml"), "old\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    git(repo, "checkout", "-qb", "feature");

    writeFileSync(join(repo, "REVIEW.md"), "# no rules\n");
    git(repo, "mv", ".github/old.yml", ".github/staged.yml");
    writeFileSync(join(repo, ".github/new file.yml"), "new\n");
    writeFileSync(join(repo, ".github/ignored.yml"), "ignored\n");
    const out: string[] = [];
    const deps = { ...createDefaultDeps(repo), stdout: (text: string) => out.push(text) };
    expect(main(["--git"], deps)).toBe(0);
    expect.soft(out[0]).toContain("Matched: REVIEW.md");
    expect.soft(out[0]).toContain(".github/old.yml");
    expect.soft(out[0]).toContain(".github/staged.yml");
    expect.soft(out[0]).toContain(".github/new file.yml");
    expect(out[0]).not.toContain(".github/ignored.yml");
  });

  it("matches an index-only change after restoring the working tree to HEAD", () => {
    const repo = mkdtempSync(join(tmpdir(), "match-review-rules-"));
    dirs.push(repo);
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "REVIEW.md"), SAMPLE_REVIEW_MD);
    mkdirSync(join(repo, ".github"));
    const path = ".github/测试 file.yml";
    writeFileSync(join(repo, path), "base\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    writeFileSync(join(repo, path), "staged\n");
    git(repo, "add", path);
    git(repo, "restore", "--worktree", "--source=HEAD", "--", path);
    expect(git(repo, "diff", "--name-only", "-z", "HEAD")).toBe("");
    expect(git(repo, "diff", "--cached", "--name-only", "-z")).toBe(path + "\0");

    const out: string[] = [];
    const deps = { ...createDefaultDeps(repo), stdout: (text: string) => out.push(text) };
    expect(main(["--git"], deps)).toBe(0);
    expect(out[0]).toContain(`Matched: ${path}`);
  });

  it("loads REVIEW.md from base ref in --git mode even when the branch narrows Trigger globs", () => {
    const repo = mkdtempSync(join(tmpdir(), "match-review-rules-"));
    dirs.push(repo);
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "# repo\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "initial without review rules");

    writeFileSync(join(repo, "REVIEW.md"), SAMPLE_REVIEW_MD);
    git(repo, "add", "REVIEW.md");
    git(repo, "commit", "-q", "-m", "add review rules on main");

    git(repo, "checkout", "-q", "-b", "feature");
    const narrowed = SAMPLE_REVIEW_MD.replace("`src/vendors/*/driver.ts`, `REVIEW.md`", "`nothing/**`");
    writeFileSync(join(repo, "REVIEW.md"), narrowed);
    mkdirSync(join(repo, "src/vendors/claude"), { recursive: true });
    writeFileSync(join(repo, "src/vendors/claude/driver.ts"), "export {};\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "narrow trigger and edit driver");

    const runWith = (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const deps: MatchCliDeps = {
        ...createDefaultDeps(repo),
        stdout: (text) => out.push(text),
        stderr: (text) => err.push(text),
      };
      return { code: main(argv, deps), out, err };
    };

    // Without origin/main, --git falls back to main:REVIEW.md instead of the narrowed branch copy.
    const fallbackMain = runWith(["--git"]);
    expect(fallbackMain.code).toBe(0);
    expect(fallbackMain.out[0]).toContain("### First rule");
    expect(fallbackMain.out[0]).toContain("Matched: REVIEW.md, src/vendors/claude/driver.ts");

    // When origin/main exists, --git reads origin/main:REVIEW.md even if local main is narrowed.
    git(repo, "update-ref", "refs/remotes/origin/main", "main");
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "REVIEW.md"), narrowed);
    git(repo, "commit", "-q", "-am", "narrow local main");
    git(repo, "checkout", "-q", "feature");

    const originMain = runWith(["--git"]);
    expect(originMain.code).toBe(0);
    expect(originMain.out[0]).toContain("### First rule");
    expect(originMain.out[0]).toContain("Matched: REVIEW.md, src/vendors/claude/driver.ts");

    // When base lacks REVIEW.md, --git fails instead of falling back to the working tree copy.
    const missingInBase = runWith(["--git", "--base", "origin/main~1"]);
    expect(missingInBase.code).toBe(1);
    expect(missingInBase.err[0]).toContain("REVIEW.md");
  });

  it("exits non-zero on missing arguments, unknown flags, or git failure", () => {
    const empty = fakeDeps();
    expect(main([], empty.deps)).toBe(1);
    expect(empty.err[0]).toContain("Usage:");

    const badFlag = fakeDeps();
    expect(main(["--wat"], badFlag.deps)).toBe(1);
    expect(badFlag.err[0]).toContain("unknown option --wat");

    const baseEquals = fakeDeps();
    expect(main(["--git", "--base=main"], baseEquals.deps)).toBe(1);
    expect(baseEquals.err[0]).toContain("unknown option --base=main");

    const badBase = fakeDeps();
    expect(main(["--git", "--base"], badBase.deps)).toBe(1);
    expect(badBase.err[0]).toContain("--base requires a git ref");

    const gitFail = fakeDeps({
      gitDiffFiles: () => {
        throw new Error("bad revision origin/main...HEAD");
      },
    });
    expect(main(["--git"], gitFail.deps)).toBe(1);
    expect(gitFail.err[0]).toContain("bad revision");
  });
});
