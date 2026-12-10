import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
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
  const deps: MatchCliDeps = {
    readReviewMd: () => SAMPLE_REVIEW_MD,
    gitDiffFiles: (base) => {
      gitBases.push(base);
      return ["src/vendors/claude/driver.ts"];
    },
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    ...overrides,
  };
  return { deps, out, err, gitBases };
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
  it("matches positional path arguments and --git (default origin/main and custom --base)", () => {
    const direct = fakeDeps();
    expect(main(["REVIEW.md"], direct.deps)).toBe(0);
    expect(direct.out[0]).toContain("### First rule");
    expect(direct.out[0]).toContain("Check: Verify vendor driver contract.");
    expect(direct.gitBases).toEqual([]);

    const gitRun = fakeDeps();
    expect(main(["--git"], gitRun.deps)).toBe(0);
    expect(gitRun.gitBases).toEqual(["origin/main"]);
    expect(gitRun.out[0]).toContain("Matched: src/vendors/claude/driver.ts");

    const customBase = fakeDeps();
    expect(main(["--git", "--base", "main"], customBase.deps)).toBe(0);
    expect(customBase.gitBases).toEqual(["main"]);

    const noMatch = fakeDeps();
    expect(main(["docs/unrelated.md"], noMatch.deps)).toBe(0);
    expect(noMatch.out[0]).toBe("No REVIEW.md rules matched.");
  });

  it("exits non-zero on missing arguments, unknown flags, or git failure", () => {
    const empty = fakeDeps();
    expect(main([], empty.deps)).toBe(1);
    expect(empty.err[0]).toContain("Usage:");

    const badFlag = fakeDeps();
    expect(main(["--wat"], badFlag.deps)).toBe(1);
    expect(badFlag.err[0]).toContain("unknown option --wat");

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
