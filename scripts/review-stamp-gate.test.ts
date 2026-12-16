import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";
import {
  GATE_STATUS_CREATOR,
  PR_FILES_API_MAX,
  REVIEW_STATUS_CONTEXT,
  QUEUE_LOOKUP_ATTEMPTS,
  QUEUE_LOOKUP_RETRY_MS,
  decideGateStatus,
  decideMergeGroupStatus,
  main,
  queuedEntriesIn,
  type QueueEntry,
  matchStampPaths,
  parseStampPaths,
  type CommitStatus,
  type GateDeps,
} from "./review-stamp-gate.ts";
import { GIT_MAX_BUFFER_BYTES } from "../src/shared/limits.ts";
import { REPO_ROOT } from "./stage-runtime-common.ts";

const SHA = "b".repeat(40);
const REVIEW_MD = `# Rules

## Paths that require a review stamp

Intro text with \`not-a-glob-line\` in prose.

- Ledger: \`migrations/**\`, \`src/daemon/store/**\`
- Vendors: \`src/vendors/*/driver.ts\`

## Rules

- \`docs/**\`
`;

it("门禁使用的状态名是 bellwood/review", () => {
  expect(REVIEW_STATUS_CONTEXT).toBe("bellwood/review");
});

describe("parseStampPaths", () => {
  it("读出 REVIEW.md 里“Paths that require a review stamp”一节所有反引号里的 glob，到下一个 ## 为止", () => {
    expect(parseStampPaths(REVIEW_MD)).toEqual(["migrations/**", "src/daemon/store/**", "src/vendors/*/driver.ts"]);
  });

  it("没有这一节或一条 glob 都没有时抛错，门禁失败而不是放行", () => {
    expect(() => parseStampPaths("# Rules\n\n## Rules\n- `a`\n")).toThrow(/no "## Paths that require a review stamp" section/);
    expect(() => parseStampPaths("## Paths that require a review stamp\n\nNothing yet.\n\n## Rules\n- `a`\n")).toThrow(/lists no path/);
  });

  it("主干上真实的 REVIEW.md 能解析出非空列表", () => {
    const globs = parseStampPaths(readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf8"));
    expect(globs).toContain("migrations/**");
    expect(globs).toContain(".github/**");
    expect(globs.length).toBeGreaterThan(10);
  });
});

const markdownParser = unified().use(remarkParse);

function sectionText(markdown: string, heading: string): string {
  const headings = markdownParser.parse(markdown).children.filter((node) => node.type === "heading");
  const index = headings.findIndex(({ position }) => markdown.slice(position!.start.offset, position!.end.offset) === heading);
  const start = headings[index];
  if (!start) return "";
  const end = headings.slice(index + 1).find((node) => node.depth <= start.depth);
  return markdown.slice(start.position!.end.offset, end?.position!.start.offset);
}

function reviewLinks(section: string, checkOnly = false): string[] {
  const paragraphs = markdownParser.parse(section).children.filter((node) => node.type === "paragraph");
  return paragraphs.flatMap(({ children }) => {
    const first = children[0];
    if (checkOnly && !(first?.type === "text" && first.value.startsWith("Check: "))) return [];
    return children.filter((node) => node.type === "link").map((link) => link.url);
  });
}

function ruleTriggerGlobs(markdown: string): string[] {
  const rules = sectionText(markdown, "## Rules");
  const paragraphs = markdownParser.parse(rules).children.filter((node) => node.type === "paragraph");
  return paragraphs.flatMap(({ children }) => {
    const first = children[0];
    if (!(first?.type === "text" && first.value.startsWith("Trigger: "))) return [];
    return children.filter((node) => node.type === "inlineCode").map((code) => code.value);
  });
}

function cachedGlobMatches(trackedFiles: readonly string[]): (glob: string) => ReadonlySet<string> {
  const cache = new Map<string, ReadonlySet<string>>();
  return (glob: string) => {
    let hit = cache.get(glob);
    if (!hit) {
      hit = new Set(matchStampPaths(trackedFiles, [glob]));
      cache.set(glob, hit);
    }
    return hit;
  };
}

function deadReviewGlobs(markdown: string, trackedFiles: readonly string[], matchesOf = cachedGlobMatches(trackedFiles)): string[] {
  const globs = [...parseStampPaths(markdown), ...ruleTriggerGlobs(markdown)];
  return globs.filter((glob) => matchesOf(glob).size === 0);
}

function redundantGlobsInList(globs: readonly string[], matchesOf: (glob: string) => ReadonlySet<string>): string[] {
  const matches = globs.map(matchesOf);
  const redundant: string[] = [];
  for (let i = 0; i < globs.length; i += 1) {
    const a = globs[i]!;
    const setA = matches[i]!;
    if (setA.size === 0) continue;
    for (let j = 0; j < globs.length; j += 1) {
      if (i === j) continue;
      const b = globs[j]!;
      const setB = matches[j]!;
      if (a.includes("*") && !b.includes("*")) continue;
      const bMoreGeneral = b.includes("*") && !a.includes("*");
      if (setA.size === setB.size && !bMoreGeneral && i < j) continue;
      if ([...setA].every((file) => setB.has(file))) {
        redundant.push(`${a} <= ${b}`);
        break;
      }
    }
  }
  return redundant;
}

function redundantReviewGlobs(markdown: string, trackedFiles: readonly string[], matchesOf = cachedGlobMatches(trackedFiles)): string[] {
  const out = redundantGlobsInList(parseStampPaths(markdown), matchesOf).map((item) => `stamp: ${item}`);
  const rules = sectionText(markdown, "## Rules");
  let currentRule = "(unknown)";
  for (const node of markdownParser.parse(rules).children) {
    if (node.type === "heading" && node.depth === 3) {
      currentRule = rules.slice(node.position!.start.offset, node.position!.end.offset).replace(/^###\s+/u, "");
      continue;
    }
    if (node.type !== "paragraph") continue;
    const first = node.children[0];
    if (!(first?.type === "text" && first.value.startsWith("Trigger: "))) continue;
    const globs = node.children.filter((child) => child.type === "inlineCode").map((code) => code.value);
    for (const item of redundantGlobsInList(globs, matchesOf)) out.push(`${currentRule}: ${item}`);
  }
  return out;
}

describe("matchStampPaths", () => {
  it("* 只匹配一段路径，** 跨目录，跟 REVIEW.md 的 Trigger 同一套语义", () => {
    const globs = ["src/vendors/*/driver.ts", "migrations/**", ".github/**", "scripts/stage-*.ts"];
    expect(matchStampPaths(["src/vendors/claude/driver.ts"], globs)).toEqual(["src/vendors/claude/driver.ts"]);
    expect(matchStampPaths(["src/vendors/claude/sub/driver.ts"], globs)).toEqual([]);
    expect(matchStampPaths(["migrations/0048_x.sql", ".github/workflows/check.yml"], globs)).toHaveLength(2);
    expect(matchStampPaths(["scripts/stage-mac-runtime.ts", "scripts/x/stage-a.ts", "docs/a.md"], globs)).toEqual(["scripts/stage-mac-runtime.ts"]);
  });

  it("返回命中的文件，顺序跟输入一致", () => {
    expect(matchStampPaths(["migrations/b.sql", "docs/a.md", "migrations/a.sql"], ["migrations/**"])).toEqual(["migrations/b.sql", "migrations/a.sql"]);
  });

  it("matches dotfiles and multi-level hidden directories with * and ** while preserving segment boundaries", () => {
    expect(
      matchStampPaths(
        [
          ".github/.hidden/check.yml",
          ".github/.a/.b/c.yml",
          "migrations/.hidden/001.sql",
          "migrations",
          "src/daemon/platform/.a/.b/.c/x.ts",
          "src/web/useA.ts",
          "src/web/.a/.b/useA.ts",
          "foo.test.ts",
          ".a/.b/foo.test.ts",
          "src/vendors/.hidden/driver.ts",
          "src/vendors//driver.ts",
          "a/REVIEW.md",
        ],
        [".github/**", "migrations/**", "src/daemon/platform/**", "src/web/**/use*.ts", "**/*.test.ts", "src/vendors/*/driver.ts", "REVIEW.md"],
      ),
    ).toEqual([
      ".github/.hidden/check.yml",
      ".github/.a/.b/c.yml",
      "migrations/.hidden/001.sql",
      "src/daemon/platform/.a/.b/.c/x.ts",
      "src/web/useA.ts",
      "src/web/.a/.b/useA.ts",
      "foo.test.ts",
      ".a/.b/foo.test.ts",
      "src/vendors/.hidden/driver.ts",
    ]);
  });

  it("matches root configs, dotfiles, multi-level hidden directories, tracked files, and design docs for a `**` trigger", () => {
    const globs = ["**"];
    const samplePaths = [
      "wrangler.toml",
      "package.json",
      ".oxlintrc.json",
      ".github/workflows/check.yml",
      ".github/.hidden/.deep/check.yml",
      ".agents/skills/verify/SKILL.md",
      ".agents/.cache/.nested/skill.md",
      "apps/windows/.gitignore",
      ".a/.b",
      ".a/.b/c",
      ".a/b/.c",
      ".a/b/.c/d",
      "a/.b/.c",
      "a/.b/.c/d",
      "a/.b/c/.d/e",
      "src/.foo/bar/.baz/.qux/file.ts",
      "src/web/turn-progress.ts",
      "apps/macos/App.swift",
      "docs/work-panel-design.md",
    ];
    expect(matchStampPaths(samplePaths, globs)).toEqual(samplePaths);

    const trackedFiles = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER_BYTES })
      .split("\0")
      .filter(Boolean);
    expect(trackedFiles.length).toBeGreaterThan(0);
    expect(matchStampPaths(trackedFiles, globs)).toEqual(trackedFiles);
  });

  it("links reviewers to the verdict and nightly maintenance policies", () => {
    const review = readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf8");
    expect(reviewLinks(sectionText(review, "## Paths that require a review stamp"))).toContain("docs/review-and-merge.md#independent-verdict");
    expect(reviewLinks(sectionText(review, "## Add or remove a rule"))).toContain("docs/review-and-merge.md#updating-tests-and-reviewmd");
    expect(reviewLinks(sectionText(review, "### Interface changes come with a real-browser render"))).toContain("docs/review-and-merge.md#verify-on-the-real-surface");
    expect(reviewLinks(sectionText(review, "### Vendor drivers and test doubles match the real CLI contract"), true)).toContain("docs/review-and-merge.md#verify-on-the-real-surface");
  });

  it("rejects a link shown as inline code", () => {
    const section = "Check: See `[the policy](docs/review-and-merge.md#findings-and-follow-up-rounds)`.";
    expect(reviewLinks(section, true)).not.toContain("docs/review-and-merge.md#findings-and-follow-up-rounds");
  });

  it("rejects a renamed heading with the same prefix", () => {
    expect(sectionText("## Findings and rounds\n\nRerun the review.", "## Findings")).toBe("");
  });

  it("matches every REVIEW.md stamp path and Trigger glob to at least one tracked file without redundant subset globs", () => {
    const review = readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf8");
    const trackedFiles = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER_BYTES })
      .split("\0")
      .filter(Boolean);
    const matchesOf = cachedGlobMatches(trackedFiles);
    expect(deadReviewGlobs(review, trackedFiles, matchesOf)).toEqual([]);
    expect(deadReviewGlobs(`${review}\n\n### Dead rule\n\nTrigger: \`src/does-not-exist/**\`\n`, trackedFiles, matchesOf)).toEqual(["src/does-not-exist/**"]);
    expect(redundantReviewGlobs(review, trackedFiles, matchesOf)).toEqual([]);
    expect(
      redundantReviewGlobs(
        `${review}\n\n### Redundant rule\n\nTrigger: \`src/web/shell-model.ts\`, \`src/web/*-model.ts\`\n`,
        trackedFiles,
        matchesOf,
      ),
    ).toEqual(["Redundant rule: src/web/shell-model.ts <= src/web/*-model.ts"]);
    expect(
      redundantReviewGlobs(
        `${review}\n\n### Duplicate rule\n\nTrigger: \`REVIEW.md\`, \`REVIEW.md\`\n`,
        trackedFiles,
        matchesOf,
      ),
    ).toEqual(["Duplicate rule: REVIEW.md <= REVIEW.md"]);
    expect(
      redundantReviewGlobs(
        review.replace("`migrations/**`", "`migrations/**`, `src/daemon/store/session-store.ts`"),
        trackedFiles,
        matchesOf,
      ),
    ).toEqual(["stamp: src/daemon/store/session-store.ts <= src/daemon/store/**"]);
  });

  it("triggers guard, vendor-contract, sandbox, launch-arg, and limits rules and excludes unsandboxed router from worker rules", () => {
    const review = readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf8");
    const globsOf = (heading: string): string[] => {
      const trigger = sectionText(review, heading).split("\n").find((line) => line.startsWith("Trigger: ")) ?? "";
      return [...trigger.matchAll(/`([^`]+)`/gu)].map((m) => m[1]!);
    };
    // Modules that share a rule's mechanism without having had an incident themselves.
    const siblings: Readonly<Record<string, readonly string[]>> = {
      "Worker sandboxes keep writes and normal Worker reads out of the data directory": ["src/daemon/triggers/launch.ts", "src/vendors/_common/acp/transport.ts"],
      "Vendor launch arguments never widen the permission tier": ["src/vendors/_common/acp/transport.ts", "src/vendors/codex/handover.ts"],
      "Read-only Workers never reach a write-capable MCP tool": ["src/vendors/_common/acp/turn.ts", "src/vendors/pi/launch.ts"],
      "Async work stops touching the ledger after shutdown starts": ["src/daemon/feishu/account-bot.ts", "src/daemon/router/dispatcher.ts"],
      "Restart recovery finishes what the last run left": ["src/daemon/daemon.ts", "src/daemon/ledger/ledger.ts", "src/daemon/ledger/workers/timers.ts"],
      "Caches key on identity, have a limit, and retry failures soon": ["src/daemon/memory/env-store.ts", "src/shared/paths.ts"],
      "Growing data has a cap in limits.ts": ["src/daemon/ui-server/stored-files.ts", "test/mock-llm/server.ts"],
      "Front-end selectors return stable references": ["src/web/settings-model.ts", "src/web/components/RouterWorkbench.tsx"],
      "Stale in-flight requests never overwrite newer state or navigation": ["src/web/composer-suggest.ts", "src/web/models.tsx", "src/daemon/handlers.ts"],
      "Interface changes come with a real-browser render": ["src/web/App.tsx", "src/web/components/ActiveTab.tsx"],
      "A rewrite keeps what the old code guaranteed": ["src/web/components/ImageLightbox.tsx", "src/web/shell-surfaces.tsx"],
      "Feishu replay and transient-error paths settle cleanly": ["src/daemon/feishu/store.ts", "src/daemon/feishu/transport.ts"],
      "Child processes are tracked and gone before cleanup": ["src/daemon/git/git.ts", "src/daemon/open-file.ts", "src/vendors/agy/setup.ts", "test/smoke/kit.ts"],
      "Tests wait for events, not for time": ["test/e2e/daemon.test.ts", "test/smoke/kit.ts"],
      "Persisted fields have a reader and dual retention bounds": ["src/daemon/ledger/turn-tools.ts", "src/daemon/feishu/store.ts"],
      "Detached child processes and temp dirs stay inside the session boundary": ["src/daemon/triggers/launch.ts", "src/daemon/file-cleanup.ts"],
      "Text shipped to agents holds in any project": ["src/daemon/project-catalog/prompt.ts", "src/hub/parse-worker.ts"],
      "A result is matched to its request by an id both carry": ["src/web/state.ts", "src/daemon/ledger/turn-tools.ts"],
      "PM-owned queues and background jobs handle archive, unarchive, and owner teardown": ["src/daemon/watches/runner.ts", "src/daemon/ledger/workers/lifecycle.ts"],
      "Ledger state invariants hold across every transition and reader path": ["src/daemon/ledger/persona.ts", "src/daemon/handlers.ts"],
      "Later events never overwrite an earlier stop, failure, or source classification": ["src/vendors/claude/driver.ts", "src/vendors/codex/notifications.ts"],
      "Vendor drivers and test doubles match the real CLI contract": ["src/vendors/claude/driver.ts", "src/vendors/pi/fixtures/fake-pi.ts"],
      "Task-graph branch, commit, and worktree provenance stay paired": ["src/daemon/ledger/workers/create.ts", "src/daemon/git/worktree-branch.ts"],
      "A guard detects changes to the behavior it protects": ["src/docs-guard.test.ts", "src/daemon/git/review-guard.test.ts", "scripts/lint.ts"],
      "A passing verification result identifies the check that ran": ["scripts/verification-matrix.ts", "test/tester/run.ts"],
    };
    for (const [rule, files] of Object.entries(siblings)) expect(matchStampPaths(files, globsOf(`### ${rule}`)), rule).toEqual(files);
    // A trigger stays on its own modules: ordinary files in the same layers match nothing.
    const triggers = [...review.matchAll(/^Trigger: .*$/gmu)].flatMap(([line]) => [...line.matchAll(/`([^`]+)`/gu)].map((m) => m[1]!));
    expect(
      matchStampPaths(
        ["src/web/lib/palette.ts", "src/daemon/ledger/pm-pins.ts", "src/vendors/agy/paths.ts", "src/vendors/agy/setup.test.ts", "scripts/release-assets.ts", "REVIEW.md"],
        triggers,
      ),
    ).toEqual([]);
    expect(matchStampPaths(["test/fixtures/progress/replay-cli.ts"], globsOf("### Vendor drivers and test doubles match the real CLI contract"))).toEqual([
      "test/fixtures/progress/replay-cli.ts",
    ]);
    expect(matchStampPaths(["src/daemon/terminal/session.ts"], globsOf("### Growing data has a cap in limits.ts"))).toEqual([
      "src/daemon/terminal/session.ts",
    ]);
    expect(matchStampPaths(["src/vendors/kimi/driver.ts"], globsOf("### Worker sandboxes keep writes and normal Worker reads out of the data directory"))).toEqual([
      "src/vendors/kimi/driver.ts",
    ]);
    expect(matchStampPaths(["src/vendors/_common/acp/driver.ts"], globsOf("### Vendor launch arguments never widen the permission tier"))).toEqual([
      "src/vendors/_common/acp/driver.ts",
    ]);
    expect(matchStampPaths(["src/daemon/router/sandbox.ts"], parseStampPaths(review))).toEqual(["src/daemon/router/sandbox.ts"]);
    expect(matchStampPaths(["src/daemon/router/sandbox.ts"], globsOf("### Worker sandboxes keep writes and normal Worker reads out of the data directory"))).toEqual([]);
    expect(
      matchStampPaths(["src/daemon/router/sandbox.ts"], globsOf("### Launch fingerprints stay stable across unrelated sessions and background edits")),
    ).toEqual([]);
    for (const file of ["src/daemon/memory/snapshot.ts", "src/daemon/memory/fs-helpers.ts"]) {
      expect(matchStampPaths([file], parseStampPaths(review))).toEqual([file]);
      expect(matchStampPaths([file], globsOf("### Worker sandboxes keep writes and normal Worker reads out of the data directory"))).toEqual([file]);
    }
    expect(matchStampPaths(["src/daemon/memory/snapshot.ts"], globsOf("### Growing data has a cap in limits.ts"))).toEqual([
      "src/daemon/memory/snapshot.ts",
    ]);
    expect(matchStampPaths(["src/daemon/handlers.ts"], globsOf("### Async work stops touching the ledger after shutdown starts"))).toEqual([
      "src/daemon/handlers.ts",
    ]);
    for (const file of [
      "src/daemon/ledger/task-graphs/workspace.ts",
      "src/daemon/ledger/task-graphs/upstream.ts",
      "src/daemon/ledger/workers/worktree.ts",
      "src/daemon/git/handoff-nav.ts",
    ]) {
      expect(matchStampPaths([file], globsOf("### Task-graph branch, commit, and worktree provenance stay paired"))).toEqual([file]);
    }
    expect(matchStampPaths(["src/daemon/proxy.ts"], parseStampPaths(review))).toEqual(["src/daemon/proxy.ts"]);
    expect(matchStampPaths(["src/daemon/proxy.ts"], globsOf("### Growing data has a cap in limits.ts"))).toEqual(["src/daemon/proxy.ts"]);
    for (const file of ["src/daemon/feishu/setup-service.ts", "src/web/query-client.ts", "src/web/settings-model.ts"]) {
      expect(matchStampPaths([file], globsOf("### Stale in-flight requests never overwrite newer state or navigation"))).toEqual([file]);
    }
    expect(matchStampPaths(["src/daemon/router/single-turn.ts"], globsOf("### Ledger state invariants hold across every transition and reader path"))).toEqual([
      "src/daemon/router/single-turn.ts",
    ]);
    for (const file of ["src/daemon/ledger/turns.ts", "src/daemon/driver/stop-coordination.ts"]) {
      expect(matchStampPaths([file], globsOf("### Later events never overwrite an earlier stop, failure, or source classification"))).toEqual([file]);
    }
    for (const file of ["SECURITY.md", "README.md", "README.zh-CN.md", "docs/write-scope.md", "docs/ui-standard.md"]) {
      expect(matchStampPaths([file], globsOf("### Security and policy docs stay consistent across English, Chinese, and sibling manuals"))).toEqual([file]);
    }
  });

  it("requires execution evidence for each changed read-only MCP entry point", () => {
    const review = readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf8");
    const rule = sectionText(review, "### Read-only Workers never reach a write-capable MCP tool");
    expect(rule).toMatch(/^Check: .*test or a real CLI run.*write-capable tool.*never executes.*each changed entry point/imu);
  });

  it("scopes the prompt-cache gate to prompt, launch-argument, and tool-definition changes", () => {
    const policy = readFileSync(join(REPO_ROOT, "docs/review-and-merge.md"), "utf8");
    const gate = sectionText(policy, "### Prompt-cache preservation");
    expect(gate).toMatch(/touches session prompts, vendor launch arguments, or tool and MCP definitions/iu);
    expect(gate).toMatch(/compare before and after `TokenUsage\.cacheRead` from real sessions for every affected vendor/iu);
    expect(gate).toMatch(/same vendor, same model, comparable session and warm-up.*on the testbed if unavailable locally/iu);
    expect(gate).toMatch(/Skip this check for other changes/iu);
    expect(gate).toMatch(/measured regression of `TokenUsage\.cacheRead` fails the verdict and blocks merge/iu);
    expect(gate).toMatch(/cannot run either locally or on the testbed.*decision card for that vendor/iu);
    expect(gate).toMatch(/without issuing a product `FAIL`/u);
    expect(gate).toContain("decision card ID and the user's exact quote in the PR body");
    const merge = sectionText(policy, "## Merging and post-merge");
    expect(merge).toContain("records the decision card ID and the user's exact quote in the PR body");
    expect(merge).toContain("measured `TokenUsage.cacheRead` regression always blocks merge regardless of any approval");
  });

  it("verifies on the real surface with real vendor CLIs and isolated instances", () => {
    const policy = readFileSync(join(REPO_ROOT, "docs/review-and-merge.md"), "utf8");
    const surface = sectionText(policy, "### Verify on the real surface");
    expect(surface).toMatch(/inconclusive or wrong-surface run is not a pass/iu);
    expect(surface).toMatch(/isolated Bellwood instance with a separate temporary data directory/iu);
    expect(surface).toMatch(/fake events and fake CLIs serve only as automated regression tests/iu);
    expect(surface).toMatch(/cannot alter the user's own vendor config/iu);
    expect(surface).toMatch(/say which (?:scenario|flow) stayed unverified and why/iu);
  });

  it("takes the merge verdict from a run by a Worker that did not write the change and binds it to the patch", () => {
    const policy = readFileSync(join(REPO_ROOT, "docs/review-and-merge.md"), "utf8");
    const verdict = sectionText(policy, "## Independent verdict");
    expect(verdict).toMatch(/review step that wrote no part of the change/u);
    expect(verdict).toMatch(/Prefer a different vendor from the implementation when one is available, and never hold a PR for want of one/u);
    expect(verdict).toMatch(/run the change on the real surface below, parent against head, covering every capability it touches at least once/u);
    expect(verdict).toMatch(/Do not rerun lint, typecheck, or the existing tests: cloud CI runs them in parallel/u);
    expect(verdict).toMatch(/Documentation and rule-only PRs.*guard tests passing.*one read of the diff by a Worker that did not write it/u);
    expect(verdict).toContain("git merge-tree --write-tree R B");
    expect(verdict).toContain("git diff-tree -r --raw --no-abbrev --no-renames --ignore-submodules=none");
    expect(verdict).not.toContain("An equal patch id keeps the verdict");
    const merge = sectionText(policy, "## Merging and post-merge");
    expect(merge).toContain("[independent verdict](#independent-verdict) covering that head");
    expect(merge).not.toMatch(/patch[- ]id/iu);
    expect(verdict).toMatch(/Review rounds cap at 2.*after a second `FAIL`.*read-only premise review/u);
    expect(verdict).toMatch(/same-root-cause variants within diff-touched functions and their direct callers/u);
    const grade = sectionText(readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf8"), "## Grade every finding");
    expect(grade).toMatch(/`\[Important\]`:.*proven by a run or by reading the code.*state the sequence that triggers the defect and its consequence.*naming the rule and the changed line/u);
    expect(grade).toMatch(/newly added guards, defensive code, or tests beyond what the PR needs/u);
    expect(grade).toMatch(/Do not issue a product `FAIL` for red CI, merge conflicts, or unavailable-vendor prompt-cache waivers/u);
    expect(grade).toMatch(/`\[Nit\]`: anything else, such as naming, style, structure, or a risk that is still unproven/u);
  });

  it("distinguishes per-fix, third-occurrence net-zero, and nightly maintenance in the review policy", () => {
    const policy = readFileSync(join(REPO_ROOT, "docs/review-and-merge.md"), "utf8");
    const maintenance = sectionText(policy, "### Updating tests and `REVIEW.md`");
    expect(maintenance).toMatch(/diff-touched functions and their direct callers.*minimal regression test/u);
    expect(maintenance).toMatch(/do not add a structural guard per fix/iu);
    const third = maintenance.split("**New guards and rules (outside a fix PR).**")[1]?.split("\n")[0] ?? "";
    expect(third).toContain("at least 3 distinct PRs");
    expect(third).toContain("<= 0");
    const nightly = maintenance.split("**Nightly review pass (00:00).**")[1]?.split("\n")[0] ?? "";
    expect(nightly).toContain("different PRs");
    expect(nightly).toContain("open PRs");
    expect(nightly).toContain("On every pass");
    expect(nightly).toMatch(/remove .*obsolete/iu);
    expect(nightly).toMatch(/rewrite .*overlapping/iu);
  });

  it("keeps superseded review instructions out of the reviewer-facing documents", () => {
    const agents = readFileSync(join(REPO_ROOT, "AGENTS.md"), "utf8");
    expect(readFileSync(join(REPO_ROOT, "CLAUDE.md"), "utf8")).toBe(agents);
    expect(agents).toContain("docs/review-and-merge.md");
    for (const path of ["AGENTS.md", "REVIEW.md", "docs/review-and-merge.md"]) {
      const doc = readFileSync(join(REPO_ROOT, path), "utf8");
      expect(doc).not.toMatch(/plan-standard|Plan first|code skeleton|both tracks|two tracks|After 3 rounds with an open|Rounds have no fixed count/iu);
      expect(doc).not.toMatch(/start-to-finish screenshot sequence|`not verified` record|Aggregation and rounds|real-environment review/iu);
      expect(doc).not.toMatch(/on a different vendor from the implementation|Findings and follow-up rounds|required reviews pass|review judges `PASS`/iu);
      expect(doc).not.toMatch(/record(?:ed|ing)? (?:real[- ]CLI )?samples?|replay recorded/iu);
      expect(doc).not.toMatch(/list the rules that applied|Run the related test files|a risk no run has shown/iu);
    }
  });
});

describe("decideGateStatus", () => {
  const verdict = (state: "success" | "failure") => ({ state, description: "Independent Bellwood review", creator: "maodesikeng-boop" });

  it("没改高风险路径、文件列表完整：发 success，描述写明不需要审查盖章", () => {
    expect(decideGateStatus({ matched: [], filesTruncated: false, current: null })).toEqual({
      kind: "post",
      state: "success",
      description: "No high-risk paths changed; review stamp not required",
    });
  });

  it("改了高风险路径、还没有审查结论：发 pending，描述点名第一个命中的文件", () => {
    expect(decideGateStatus({ matched: ["migrations/a.sql", "migrations/b.sql"], filesTruncated: false, current: null })).toEqual({
      kind: "post",
      state: "pending",
      description: "Needs an independent review PASS on this commit: migrations/a.sql",
    });
  });

  it("改了高风险路径、已有守护进程挂的 success：保持不动（有状态的放行）", () => {
    expect(decideGateStatus({ matched: ["migrations/a.sql"], filesTruncated: false, current: verdict("success") })).toMatchObject({ kind: "keep" });
  });

  it("已有审查挂的 failure：保持不动，不管改没改高风险路径", () => {
    expect(decideGateStatus({ matched: ["migrations/a.sql"], filesTruncated: false, current: verdict("failure") })).toMatchObject({ kind: "keep" });
    expect(decideGateStatus({ matched: [], filesTruncated: false, current: verdict("failure") })).toMatchObject({ kind: "keep" });
  });

  it("当前状态是门禁自己发的：按路径重新判", () => {
    const own = { state: "pending" as const, description: "Needs …", creator: GATE_STATUS_CREATOR };
    expect(decideGateStatus({ matched: [], filesTruncated: false, current: own })).toMatchObject({ kind: "post", state: "success" });
    expect(decideGateStatus({ matched: ["migrations/a.sql"], filesTruncated: false, current: { ...own, state: "success" } })).toMatchObject({
      kind: "post",
      state: "pending",
    });
  });

  it("文件列表到了 PR_FILES_API_MAX 上限：按改了高风险路径处理", () => {
    expect(decideGateStatus({ matched: [], filesTruncated: true, current: null })).toEqual({
      kind: "post",
      state: "pending",
      description: `Needs an independent review PASS on this commit: more than ${PR_FILES_API_MAX} files changed`,
    });
  });

  it("描述不超过 140 字符", () => {
    const long = `src/daemon/store/${"x".repeat(300)}.ts`;
    const decision = decideGateStatus({ matched: [long], filesTruncated: false, current: null });
    expect(decision.kind === "post" && decision.description.length).toBeLessThanOrEqual(140);
  });
});

interface RecordedRequest {
  url: string;
  method: string;
  body: unknown;
  auth: string | null;
}

function fakeGitHub(pages: Array<Array<{ filename: string; previous_filename?: string }>>, statuses: unknown[] = [], headSha = SHA) {
  const requests: RecordedRequest[] = [];
  const logs: string[] = [];
  const deps: GateDeps = {
    readReviewMd: () => REVIEW_MD,
    log: (line) => logs.push(line),
    fetch: (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      requests.push({ url, method: init?.method ?? "GET", body: init?.body === undefined ? undefined : JSON.parse(String(init.body)), auth: headers.get("authorization") });
      const page = Number(new URL(url).searchParams.get("page") ?? "1");
      const json = url.includes("/files") ? (pages[page - 1] ?? []) : url.includes("/statuses?") ? statuses : url.endsWith(`/pulls/7`) ? { head: { sha: headSha } } : {};
      return new Response(JSON.stringify(json), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch,
  };
  return { deps, requests, logs };
}

const ENV = { GITHUB_REPOSITORY: "acme/widgets", PR_NUMBER: "7", HEAD_SHA: SHA, GH_TOKEN: "t0k", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "99" };

describe("main", () => {
  it("--dry-run 只打印决定，不发请求", async () => {
    const gh = fakeGitHub([[{ filename: "migrations/0049.sql" }]]);
    expect(await main(["--dry-run"], ENV, gh.deps)).toBe(0);
    expect(gh.requests.every((r) => r.method === "GET")).toBe(true);
    expect(JSON.parse(gh.logs[0]!)).toMatchObject({ dryRun: true, decision: { kind: "post", state: "pending" }, matched: ["migrations/0049.sql"] });
  });

  it("缺 GITHUB_REPOSITORY、PR_NUMBER、HEAD_SHA 或 GH_TOKEN 时返回 1", async () => {
    for (const key of ["GITHUB_REPOSITORY", "PR_NUMBER", "HEAD_SHA", "GH_TOKEN"] as const) {
      const gh = fakeGitHub([]);
      expect(await main([], { ...ENV, [key]: undefined }, gh.deps)).toBe(1);
      expect(gh.logs[0]).toContain(key);
      expect(gh.requests).toEqual([]);
    }
    expect(await main([], { ...ENV, HEAD_SHA: "abc" }, fakeGitHub([]).deps)).toBe(1);
  });

  it("分页读完 PR 的改动文件，读 HEAD_SHA 上最新的 bellwood/review 状态后按决定发或不发", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${i}.md` }));
    const gh = fakeGitHub([full, [{ filename: "src/web/a.ts", previous_filename: "src/daemon/store/a.ts" }]]);
    expect(await main([], ENV, gh.deps)).toBe(0);
    expect(gh.requests.map((r) => `${r.method} ${new URL(r.url).pathname}${new URL(r.url).search}`)).toEqual([
      "GET /repos/acme/widgets/pulls/7/files?per_page=100&page=1",
      "GET /repos/acme/widgets/pulls/7/files?per_page=100&page=2",
      "GET /repos/acme/widgets/pulls/7",
      `GET /repos/acme/widgets/commits/${SHA}/statuses?per_page=100`,
      `POST /repos/acme/widgets/statuses/${SHA}`,
    ]);
    expect(gh.requests.at(-1)!.body).toEqual({
      state: "pending",
      context: REVIEW_STATUS_CONTEXT,
      description: "Needs an independent review PASS on this commit: src/daemon/store/a.ts",
      target_url: "https://github.com/acme/widgets/actions/runs/99",
    });
    expect(gh.requests.every((r) => r.auth === "Bearer t0k")).toBe(true);

    const stamped = fakeGitHub(
      [[{ filename: "migrations/0049.sql" }]],
      [
        { context: "check", state: "success", description: null, creator: { login: GATE_STATUS_CREATOR } },
        { context: REVIEW_STATUS_CONTEXT, state: "success", description: "Independent Bellwood review: PASS on this commit", creator: { login: "maodesikeng-boop" } },
        { context: REVIEW_STATUS_CONTEXT, state: "pending", description: "Needs …", creator: { login: GATE_STATUS_CREATOR } },
      ],
    );
    expect(await main([], ENV, stamped.deps)).toBe(0);
    expect(stamped.requests.some((r) => r.method === "POST")).toBe(false);

    const docsOnly = fakeGitHub([[{ filename: "docs/a.md" }]]);
    expect(await main([], ENV, docsOnly.deps)).toBe(0);
    expect(docsOnly.requests.at(-1)!.body).toMatchObject({ state: "success" });
  });

  it("读完文件列表后 PR 头已经换了提交：不发状态，交给新推送那次运行", async () => {
    const gh = fakeGitHub([[{ filename: "docs/a.md" }]], [], "c".repeat(40));
    expect(await main([], ENV, gh.deps)).toBe(0);
    expect(gh.requests.some((r) => r.method === "POST")).toBe(false);
    expect(gh.logs[0]).toContain(`PR head moved to ${"c".repeat(40)}`);
  });

  it("按真实 REVIEW.md，只改门禁脚本本身的 PR 也要审查盖章", async () => {
    const gh = fakeGitHub([[{ filename: "scripts/review-stamp-gate.ts" }]]);
    gh.deps.readReviewMd = () => readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf8");
    expect(await main([], ENV, gh.deps)).toBe(0);
    expect(gh.requests.at(-1)!.body).toMatchObject({ state: "pending", description: "Needs an independent review PASS on this commit: scripts/review-stamp-gate.ts" });
  });

  it("GitHub API 报错时返回 1，不发状态", async () => {
    const gh = fakeGitHub([]);
    gh.deps.fetch = (async () => new Response("{}", { status: 502 })) as typeof fetch;
    expect(await main([], ENV, gh.deps)).toBe(1);
    expect(gh.logs[0]).toContain("502");
  });
});

const PR_A = "a".repeat(40);
const PR_B = "c".repeat(40);
const MAIN = "d".repeat(40);
const GROUP_A = "e".repeat(40);
const GROUP_B = "f".repeat(40);
const ENTRY_A: QueueEntry = { pr: 11, prHead: PR_A, head: GROUP_A, base: MAIN };
const ENTRY_B: QueueEntry = { pr: 12, prHead: PR_B, head: GROUP_B, base: GROUP_A };
const success = { state: "success", description: "Independent Bellwood review: PASS on this commit", creator: "reviewer" } as const;

describe("queuedEntriesIn", () => {
  it("returns the group's own entry and every earlier entry it was built on, stopping at the base branch", () => {
    expect(queuedEntriesIn([ENTRY_A, ENTRY_B], GROUP_B)).toEqual([ENTRY_B, ENTRY_A]);
    expect(queuedEntriesIn([ENTRY_A, ENTRY_B], GROUP_A)).toEqual([ENTRY_A]);
  });

  it("fails closed when the commit is no queue entry, an entry has no base, or the chain loops", () => {
    expect(queuedEntriesIn([ENTRY_A], GROUP_B)).toBeNull();
    expect(queuedEntriesIn([{ ...ENTRY_A, base: null }], GROUP_A)).toBeNull();
    expect(queuedEntriesIn([{ ...ENTRY_A, base: GROUP_B }, ENTRY_B], GROUP_B)).toBeNull();
  });
});

describe("decideMergeGroupStatus", () => {
  it("passes only when every contained PR head carries a success, whoever posted it", () => {
    const gatePass = { state: "success", description: "No high-risk paths changed; review stamp not required", creator: GATE_STATUS_CREATOR } as const;
    expect(decideMergeGroupStatus([ENTRY_B, ENTRY_A], new Map<string, CommitStatus | null>([[PR_A, success], [PR_B, gatePass]]))).toEqual({
      state: "success",
      description: "Review stamps present on queued heads: #12, #11",
    });
  });

  it("fails, never stays pending, when a contained head lacks a success or the group cannot be resolved", () => {
    const pending = { state: "pending", description: "Needs an independent review PASS on this commit: migrations/0049.sql", creator: GATE_STATUS_CREATOR } as const;
    expect(decideMergeGroupStatus([ENTRY_B, ENTRY_A], new Map<string, CommitStatus | null>([[PR_A, pending], [PR_B, success]]))).toEqual({
      state: "failure",
      description: `PR #11 has no ${REVIEW_STATUS_CONTEXT} success on its head aaaaaaa`,
    });
    expect(decideMergeGroupStatus([ENTRY_A], new Map([[PR_A, null]])).state).toBe("failure");
    expect(decideMergeGroupStatus(null, new Map()).state).toBe("failure");
  });
});

function fakeQueue(queueResponses: unknown[], statuses: Record<string, unknown[]>) {
  const requests: RecordedRequest[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  let queueReads = 0;
  const deps: GateDeps = {
    readReviewMd: () => { throw new Error("a merge group never reads REVIEW.md"); },
    log: (line) => logs.push(line),
    sleep: async (ms) => void sleeps.push(ms),
    fetch: (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, method: init?.method ?? "GET", body: init?.body === undefined ? undefined : JSON.parse(String(init.body)), auth: new Headers(init?.headers).get("authorization") });
      const sha = /\/commits\/([0-9a-f]{40})\/statuses/u.exec(url)?.[1];
      const json = url.endsWith("/graphql") ? queueResponses[Math.min(queueReads++, queueResponses.length - 1)] : sha !== undefined ? (statuses[sha] ?? []) : {};
      return new Response(JSON.stringify(json), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch,
  };
  return { deps, requests, logs, sleeps };
}

const queueOf = (entries: QueueEntry[]) => ({
  data: { repository: { mergeQueue: { entries: { nodes: entries.map((e) => ({
    headCommit: e.head === null ? null : { oid: e.head },
    baseCommit: e.base === null ? null : { oid: e.base },
    pullRequest: { number: e.pr, headRefOid: e.prHead },
  })) } } } },
});
const reviewStatus = (state: string, login: string) => [{ context: REVIEW_STATUS_CONTEXT, state, description: "x", creator: { login } }];
const QUEUE_ENV = {
  GITHUB_EVENT_NAME: "merge_group", GITHUB_REPOSITORY: "acme/widgets", HEAD_SHA: GROUP_B, QUEUE_BASE_REF: "refs/heads/main", GH_TOKEN: "t0k",
  GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "99",
};

describe("main on a merge group", () => {
  it("reads the queue for the base branch and posts success on the group commit when every contained PR head is stamped", async () => {
    const gh = fakeQueue([queueOf([ENTRY_A, ENTRY_B])], { [PR_A]: reviewStatus("success", "reviewer"), [PR_B]: reviewStatus("success", GATE_STATUS_CREATOR) });
    expect(await main([], QUEUE_ENV, gh.deps)).toBe(0);
    expect(gh.requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "POST /graphql",
      `GET /repos/acme/widgets/commits/${PR_B}/statuses`,
      `GET /repos/acme/widgets/commits/${PR_A}/statuses`,
      `POST /repos/acme/widgets/statuses/${GROUP_B}`,
    ]);
    expect(gh.requests[0]!.body).toMatchObject({ variables: { owner: "acme", name: "widgets", branch: "main" } });
    expect(gh.requests.at(-1)!.body).toEqual({
      state: "success",
      description: "Review stamps present on queued heads: #12, #11",
      context: REVIEW_STATUS_CONTEXT,
      target_url: "https://github.com/acme/widgets/actions/runs/99",
    });
  });

  it("fails the group when an earlier PR it contains lost its stamp, so a batch cannot carry an unreviewed PR in", async () => {
    const gh = fakeQueue([queueOf([ENTRY_A, ENTRY_B])], { [PR_A]: reviewStatus("pending", GATE_STATUS_CREATOR), [PR_B]: reviewStatus("success", "reviewer") });
    expect(await main([], QUEUE_ENV, gh.deps)).toBe(0);
    expect(gh.requests.at(-1)!.body).toMatchObject({ state: "failure", description: `PR #11 has no ${REVIEW_STATUS_CONTEXT} success on its head aaaaaaa` });
  });

  it("rereads a queue that does not list the group yet, then fails closed instead of leaving the status pending", async () => {
    const late = fakeQueue([queueOf([ENTRY_A]), queueOf([ENTRY_A, ENTRY_B])], { [PR_A]: reviewStatus("success", "r"), [PR_B]: reviewStatus("success", "r") });
    expect(await main([], QUEUE_ENV, late.deps)).toBe(0);
    expect(late.sleeps).toEqual([QUEUE_LOOKUP_RETRY_MS]);
    expect(late.requests.at(-1)!.body).toMatchObject({ state: "success" });

    const never = fakeQueue([queueOf([ENTRY_A])], {});
    expect(await main([], QUEUE_ENV, never.deps)).toBe(0);
    expect(never.sleeps).toHaveLength(QUEUE_LOOKUP_ATTEMPTS - 1);
    expect(never.requests.at(-1)!.body).toMatchObject({ state: "failure" });
  });

  it("posts failure when the queue query errors, and posts nothing on --dry-run", async () => {
    const broken = fakeQueue([{ errors: [{ message: "Resource not accessible by integration" }] }], {});
    expect(await main([], QUEUE_ENV, broken.deps)).toBe(0);
    expect(broken.logs[0]).toContain("Resource not accessible by integration");
    expect(broken.requests.at(-1)!.body).toMatchObject({ state: "failure" });

    const dry = fakeQueue([queueOf([ENTRY_A, ENTRY_B])], { [PR_A]: reviewStatus("success", "r"), [PR_B]: reviewStatus("success", "r") });
    expect(await main(["--dry-run"], QUEUE_ENV, dry.deps)).toBe(0);
    expect(dry.requests.filter((r) => r.method === "POST").map((r) => new URL(r.url).pathname)).toEqual(["/graphql"]);
  });

  it("returns 1 without posting when the merge group env is incomplete", async () => {
    for (const key of ["GITHUB_REPOSITORY", "HEAD_SHA", "GH_TOKEN", "QUEUE_BASE_REF"] as const) {
      const gh = fakeQueue([], {});
      expect(await main([], { ...QUEUE_ENV, [key]: undefined }, gh.deps)).toBe(1);
      expect(gh.logs[0]).toContain(key);
      expect(gh.requests).toEqual([]);
    }
  });
});
