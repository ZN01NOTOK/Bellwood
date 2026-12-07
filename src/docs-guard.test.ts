import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { extractLocalDocTargets, validateUserDocLinks } from "../test/doc-links.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DOCS_DIR = join(REPO_ROOT, "docs");

export const ALLOWED_DOCS: Readonly<Record<string, number>> = {
  "README.md": 70,
  "architecture.md": 320,
  "dependencies.md": 110,
  "ledger-database.md": 90,
  "linux.md": 130,
  "releasing.md": 230,
  "review-and-merge.md": 100,
  "ui-polish/baseline/style-brief.md": 80,
  "ui-standard.md": 50,
  "verification-matrix.md": 130,
  "write-scope.md": 180,
};

const BANNED_ONE_OFF_DOC = /-(?:design|redesign|plan|audit|walkthrough)\.md$/iu;

// Machine-consumed data, visual polish baseline, and README screenshot fixtures guarded by src/user-docs-consistency.test.ts.
export const EXEMPT_DOCS_STATIC_ASSETS: ReadonlySet<string> = new Set([
  "verification-matrix.json",
  "ui-polish/baseline/baseline.png",
  "screenshots/readme/memory-en.png",
  "screenshots/readme/memory-zh.png",
  "screenshots/readme/providers.png",
  "screenshots/readme/task-graph-en.png",
  "screenshots/readme/task-graph-zh.png",
]);

const ROOT_LINK_CHECKED_DOCS = [
  "AGENTS.md",
  "REVIEW.md",
  "README.md",
  "README.zh-CN.md",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "CHANGELOG.md",
] as const;

const SKILL_LINK_CHECKED_DIRS = [".agents/skills/verify", ".agents/skills/tester"] as const;

function toPosix(path: string): string {
  return path.split("\\").join("/");
}

export function isIgnoredDocsArtifact(relPathUnderDocs: string): boolean {
  const normalized = toPosix(relPathUnderDocs);
  return normalized.startsWith("ui-polish/rounds/") || normalized === "ui-polish/calibration.md";
}

function listFilesUnder(dir: string, root: string = dir): string[] {
  const files: string[] = [];
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFilesUnder(full, root));
    else files.push(toPosix(relative(root, full)));
  }
  return files.sort();
}

function countLines(text: string): number {
  if (text === "") return 0;
  return text.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

export function validateAllowedDocs(input: {
  markdownFilesUnderDocs: readonly string[];
  readDocText: (relPathUnderDocs: string) => string;
  allowedDocs?: Readonly<Record<string, number>>;
}): string[] {
  const allowed = input.allowedDocs ?? ALLOWED_DOCS;
  const problems: string[] = [];
  const present = new Set<string>();

  for (const rawFile of input.markdownFilesUnderDocs) {
    const file = toPosix(rawFile);
    if (isIgnoredDocsArtifact(file)) continue;
    present.add(file);

    if (BANNED_ONE_OFF_DOC.test(file)) {
      problems.push(
        `docs/${file} matches banned one-off doc pattern; keep temporary plans, design logs, audits, and walkthroughs in the session scratch directory or PR body instead of docs/.`,
      );
      continue;
    }

    const maxLines = allowed[file];
    if (maxLines === undefined) {
      problems.push(
        `docs/${file} is not in ALLOWED_DOCS; keep temporary plans and notes in the session scratch directory or PR body instead of committing new docs/.`,
      );
      continue;
    }

    const lineCount = countLines(input.readDocText(file));
    if (lineCount > maxLines) {
      problems.push(
        `docs/${file} has ${lineCount} lines, exceeding its cap of ${maxLines}; trim stale prose instead of appending logs.`,
      );
    }
  }

  for (const allowedFile of Object.keys(allowed).sort()) {
    if (!present.has(allowedFile)) {
      problems.push(`docs/${allowedFile} is allowlisted in ALLOWED_DOCS but missing on disk.`);
    }
  }

  return problems;
}

export function validateDocsIndex(input: {
  readmeText: string;
  linkExists: (targetRelativeToDocs: string) => boolean;
  allowedDocs?: Readonly<Record<string, number>>;
}): string[] {
  const allowed = input.allowedDocs ?? ALLOWED_DOCS;
  const problems: string[] = [];
  const rawTargets = extractLocalDocTargets(input.readmeText);
  const localTargets = rawTargets
    .filter((target) => !target.startsWith("#"))
    .map((target) => toPosix(target.split("#")[0]!));

  const indexedDocs = new Set<string>();
  for (const target of localTargets) {
    if (!input.linkExists(target)) {
      problems.push(`docs/README.md links to missing file \`${target}\`.`);
      continue;
    }
    const relUnderDocs = toPosix(relative(DOCS_DIR, resolve(DOCS_DIR, target)));
    if (!relUnderDocs.startsWith("../") && relUnderDocs !== ".." && relUnderDocs.endsWith(".md")) {
      indexedDocs.add(relUnderDocs);
      if (allowed[relUnderDocs] === undefined) {
        problems.push(`docs/README.md links to non-allowlisted doc \`${relUnderDocs}\`.`);
      }
    }
  }

  for (const file of Object.keys(allowed).sort()) {
    if (file === "README.md") continue;
    if (!indexedDocs.has(file)) {
      problems.push(`docs/${file} is missing from the index in docs/README.md.`);
    }
  }

  return problems;
}

export function validateDocsStaticAssets(input: {
  nonMarkdownFilesUnderDocs: readonly string[];
  referencingDocs: ReadonlyMap<string, string>;
  exemptAssets?: ReadonlySet<string>;
  repoRoot?: string;
}): string[] {
  const root = input.repoRoot ?? REPO_ROOT;
  const docsRoot = join(root, "docs");
  const exempt = input.exemptAssets ?? EXEMPT_DOCS_STATIC_ASSETS;
  const referenced = new Set<string>();

  for (const [relPath, markdown] of input.referencingDocs) {
    const baseDir = dirname(join(root, relPath));
    for (const target of extractLocalDocTargets(markdown)) {
      if (target.startsWith("#")) continue;
      const pathPart = target.split("#")[0] ?? "";
      if (pathPart === "") continue;
      const absTarget = resolve(baseDir, pathPart);
      const relToDocs = toPosix(relative(docsRoot, absTarget));
      if (!relToDocs.startsWith("../") && relToDocs !== "..") {
        referenced.add(relToDocs);
      }
    }
  }

  const problems: string[] = [];
  for (const rawAsset of input.nonMarkdownFilesUnderDocs) {
    const asset = toPosix(rawAsset);
    if (isIgnoredDocsArtifact(asset)) continue;
    if (exempt.has(asset) || referenced.has(asset)) continue;
    problems.push(`docs/${asset} is an unreferenced static asset; reference it from a living doc or delete it.`);
  }
  return problems;
}

export function validateAgentsRuleScopes(input: {
  agentsMd: string;
  reviewAndMergeMd?: string;
  verifySkillMd?: string;
}): string[] {
  const problems: string[] = [];
  const { agentsMd, reviewAndMergeMd, verifySkillMd } = input;
  const ciWaitScope = /platform code that this machine cannot test[\s\S]{0,160}`pnpm test:related` lists test files that the sandbox made skip[\s\S]{0,80}no immediately following review step/iu;

  if (!/push[\s\S]{0,40}hand off right away[\s\S]{0,160}Exception:/iu.test(agentsMd) || !ciWaitScope.test(agentsMd)) {
    problems.push("AGENTS.md must scope CI wait exceptions to platform code this machine cannot test, sandbox-skipped tests, or PRs with no immediately following review step.");
  }
  if (reviewAndMergeMd !== undefined && !ciWaitScope.test(reviewAndMergeMd)) {
    problems.push("docs/review-and-merge.md must scope CI wait exceptions to platform code this machine cannot test, sandbox-skipped tests, or PRs with no immediately following review step.");
  }
  if (
    verifySkillMd !== undefined &&
    (!ciWaitScope.test(verifySkillMd) || /After you push,\s*wait for the PR's CI checks/iu.test(verifySkillMd))
  ) {
    problems.push(".agents/skills/verify/SKILL.md must align CI wait exceptions with AGENTS.md instead of waiting unconditionally after push.");
  }

  if (
    !/docs\/dependencies\.md(?:(?!\.\s)[^\n])*whenever dependencies change/iu.test(agentsMd) ||
    /docs\/dependencies\.md(?:(?!\.\s)[^\n])*when `(?:package\.json|apps\/windows\/Cargo\.toml)`/iu.test(agentsMd)
  ) {
    problems.push("AGENTS.md must require updating docs/dependencies.md whenever dependencies change, not only when manifest files change.");
  }

  if (!/cite doc section numbers/iu.test(agentsMd)) {
    problems.push("AGENTS.md must forbid citing doc section numbers in comments.");
  }
  if (!/that types and names cannot express/iu.test(agentsMd)) {
    problems.push("AGENTS.md must keep the comment boundary `that types and names cannot express`.");
  }
  if (!/multi-thousand-line factory closures/iu.test(agentsMd) || !/large shared mutable closures/iu.test(agentsMd)) {
    problems.push("AGENTS.md must forbid multi-thousand-line factory closures and large shared mutable closures.");
  }
  if (!/Legacy oversized entries in `src\/code-hygiene\.baseline\.json` cannot grow/iu.test(agentsMd)) {
    problems.push("AGENTS.md must specify that legacy oversized entries in src/code-hygiene.baseline.json cannot grow.");
  }

  if (
    !/Never commit one-off design logs, PR plans, or walkthrough notes[^\n]*?docs\/` strictly to the living manuals allowlisted in `src\/docs-guard\.test\.ts`/iu.test(agentsMd) ||
    /A committed `docs\/\*-design\.md` records a snapshot line/iu.test(agentsMd)
  ) {
    problems.push("AGENTS.md must forbid committing one-off design logs under docs/ and restrict docs/ to the allowlisted living manuals.");
  }

  if (
    !/Committed `docs\/`, PR descriptions, commit messages, UI copy, and code comments must not name third-party reference products/iu.test(agentsMd) ||
    /design doc(?:ument)?s \(`docs\/\*-design\.md`\) may name reference products/iu.test(agentsMd)
  ) {
    problems.push("AGENTS.md must forbid naming third-party reference products in committed docs/, PR descriptions, commit messages, UI copy, and code comments.");
  }

  if (
    !/update a PR description(?:(?!\.\s)[^\n])*`pr-body\/<PR>`/iu.test(agentsMd) ||
    /update a PR description\s+from a Worker branch/iu.test(agentsMd)
  ) {
    problems.push("AGENTS.md must not narrow PR description sync via pr-body/<PR> to Worker branches.");
  }
  if (reviewAndMergeMd !== undefined && /update a PR description\s+from a Worker branch/iu.test(reviewAndMergeMd)) {
    problems.push("docs/review-and-merge.md must not narrow PR description sync to Worker branches.");
  }

  const fixCoversVariants = /reproduction is one instance[^\n]*?every variant with the same root cause[^\n]*?at the root cause[^\n]*?regression test or structural guard for each variant/iu;
  const reproOnlyFix = /\badds? a reproducing regression test or structural guard/iu;
  if (!fixCoversVariants.test(agentsMd) || reproOnlyFix.test(agentsMd)) {
    problems.push("AGENTS.md must make each `[Important]` fix cover every variant with the same root cause, not only the reported reproduction.");
  }
  if (reviewAndMergeMd !== undefined && (!fixCoversVariants.test(reviewAndMergeMd) || reproOnlyFix.test(reviewAndMergeMd))) {
    problems.push("docs/review-and-merge.md must make each `[Important]` fix cover every variant with the same root cause, not only the reported reproduction.");
  }

  const promptCacheScope = /only when a change touches session prompts, vendor launch arguments, or tool and MCP definitions[^\n]*?TokenUsage\.cacheRead/iu;
  if (!promptCacheScope.test(agentsMd)) {
    problems.push("AGENTS.md must scope the prompt-cache check to changes that touch session prompts, vendor launch arguments, or tool and MCP definitions.");
  }

  if (!/\.agents\/skills\/poteto-mode\/SKILL\.md/u.test(agentsMd) || !/Wherever poteto-mode spawns a subagent, the Project Manager dispatches a Worker or adds a Task Graph step instead/u.test(agentsMd)) {
    problems.push("AGENTS.md must route every task through poteto-mode and replace its subagents with Project Manager Workers or Task Graph steps.");
  }
  if (/docs\/plan-standard\.md|Plan first\./u.test(agentsMd)) {
    problems.push("AGENTS.md must not bring back the retired plan-first workflow.");
  }

  if (!/a Worker that did not write the change runs it[^\n]*?Green CI and a review that only reads the diff are not verdicts/u.test(agentsMd)) {
    problems.push("AGENTS.md must take the merge verdict from a run by a Worker that did not write the change, not from green CI or a read-only review.");
  }
  if (/on a different vendor from the implementation/u.test(agentsMd)) {
    problems.push("AGENTS.md must not require a different vendor for the verdict.");
  }

  return problems;
}

describe("docs/ living manual and hygiene guards", () => {
  const allDocsFiles = listFilesUnder(DOCS_DIR);
  const markdownFiles = allDocsFiles.filter((file) => file.endsWith(".md"));
  const staticAssetFiles = allDocsFiles.filter((file) => !file.endsWith(".md"));

  it("Gate 1: enforces ALLOWED_DOCS closed allowlist, line caps, and bans one-off design/plan docs", () => {
    const problems = validateAllowedDocs({
      markdownFilesUnderDocs: markdownFiles,
      readDocText: (file) => readFileSync(join(DOCS_DIR, file), "utf8"),
    });
    expect(problems).toEqual([]);
  });

  it("Gate 2: locks docs/README.md index bidirectionally against ALLOWED_DOCS", () => {
    const readmeText = readFileSync(join(DOCS_DIR, "README.md"), "utf8");
    const problems = validateDocsIndex({
      readmeText,
      linkExists: (target) => existsSync(resolve(DOCS_DIR, target)),
    });
    expect(problems).toEqual([]);
  });

  it("Gate 3: resolves every local link and #anchor across all living docs, root docs, and verify/tester skills", () => {
    const skillDocs = SKILL_LINK_CHECKED_DIRS.flatMap((dir) =>
      listFilesUnder(join(REPO_ROOT, dir))
        .filter((file) => file.endsWith(".md"))
        .map((file) => `${dir}/${file}`),
    );
    const docsToCheck = [
      ...Object.keys(ALLOWED_DOCS).map((file) => `docs/${file}`),
      ...ROOT_LINK_CHECKED_DOCS,
      ...skillDocs,
    ];
    const problems: string[] = [];
    for (const relPath of docsToCheck) {
      problems.push(
        ...validateUserDocLinks({
          relPath,
          markdown: readFileSync(join(REPO_ROOT, relPath), "utf8"),
          exists: existsSync,
          readText: (absPath) => readFileSync(absPath, "utf8"),
          repoRoot: REPO_ROOT,
        }),
      );
    }
    expect(problems).toEqual([]);
  });

  it("Gate 4: rejects unreferenced non-markdown static assets under docs/", () => {
    const referencingDocPaths = [
      "README.md",
      "README.zh-CN.md",
      ...Object.keys(ALLOWED_DOCS).map((file) => `docs/${file}`),
    ];
    const referencingDocs = new Map(
      referencingDocPaths.map((relPath) => [relPath, readFileSync(join(REPO_ROOT, relPath), "utf8")]),
    );
    const problems = validateDocsStaticAssets({
      nonMarkdownFilesUnderDocs: staticAssetFiles,
      referencingDocs,
      repoRoot: REPO_ROOT,
    });
    expect(problems).toEqual([]);
  });

  it("Gate 1 negative control: rejects banned suffixes, unlisted docs, over-cap docs, and missing allowlisted docs while ignoring runtime artifacts", () => {
    const allowlist = { "README.md": 10, "ui-standard.md": 50 };
    const overCapText = Array.from({ length: 51 }, (_, i) => `line ${i + 1}`).join("\n");

    expect(
      validateAllowedDocs({
        markdownFilesUnderDocs: [
          "README.md",
          "ui-standard.md",
          "feature-design.md",
          "ux-redesign.md",
          "rollout-plan.md",
          "security-audit.md",
          "demo-walkthrough.md",
          "scratch.md",
          "ui-polish/rounds/r1/summary.md",
          "ui-polish/calibration.md",
        ],
        readDocText: (file) => (file === "ui-standard.md" ? overCapText : "# Doc\n"),
        allowedDocs: allowlist,
      }),
    ).toEqual([
      "docs/ui-standard.md has 51 lines, exceeding its cap of 50; trim stale prose instead of appending logs.",
      "docs/feature-design.md matches banned one-off doc pattern; keep temporary plans, design logs, audits, and walkthroughs in the session scratch directory or PR body instead of docs/.",
      "docs/ux-redesign.md matches banned one-off doc pattern; keep temporary plans, design logs, audits, and walkthroughs in the session scratch directory or PR body instead of docs/.",
      "docs/rollout-plan.md matches banned one-off doc pattern; keep temporary plans, design logs, audits, and walkthroughs in the session scratch directory or PR body instead of docs/.",
      "docs/security-audit.md matches banned one-off doc pattern; keep temporary plans, design logs, audits, and walkthroughs in the session scratch directory or PR body instead of docs/.",
      "docs/demo-walkthrough.md matches banned one-off doc pattern; keep temporary plans, design logs, audits, and walkthroughs in the session scratch directory or PR body instead of docs/.",
      "docs/scratch.md is not in ALLOWED_DOCS; keep temporary plans and notes in the session scratch directory or PR body instead of committing new docs/.",
    ]);

    expect(
      validateAllowedDocs({
        markdownFilesUnderDocs: ["README.md"],
        readDocText: () => "# Doc\n",
        allowedDocs: allowlist,
      }),
    ).toEqual(["docs/ui-standard.md is allowlisted in ALLOWED_DOCS but missing on disk."]);
  });

  it("Gate 2 negative control: rejects missing allowlisted entries, broken links, and non-allowlisted docs/ links in docs/README.md", () => {
    const allowlist = { "README.md": 70, "a.md": 50, "b.md": 50 };
    expect(
      validateDocsIndex({
        readmeText: "- [A](a.md)\n- [Extra](unlisted.md)\n- [Gone](missing.md#sec)\n- [Sec](../SECURITY.md)\n",
        linkExists: (t) => t === "a.md" || t === "unlisted.md" || t === "../SECURITY.md",
        allowedDocs: allowlist,
      }),
    ).toEqual([
      "docs/README.md links to non-allowlisted doc `unlisted.md`.",
      "docs/README.md links to missing file `missing.md`.",
      "docs/b.md is missing from the index in docs/README.md.",
    ]);
  });

  it("Gate 3 negative control: rejects broken local file links, same-file anchors, and cross-file anchors", () => {
    const problems = validateUserDocLinks({
      relPath: "docs/architecture.md",
      markdown: [
        "# Architecture",
        "- [Self bad](#nope)",
        "- [Missing](deleted-design.md)",
        "- [Bad anchor](releasing.md#missing-section)",
        "- [Good](releasing.md#releasing)",
      ].join("\n"),
      exists: (abs) => abs.endsWith("/docs/releasing.md"),
      readText: () => "# Packaging\n\n## Releasing\n",
      repoRoot: "/virtual-repo",
    });
    expect(problems).toEqual([
      "docs/architecture.md: broken anchor #nope",
      "docs/architecture.md: missing target deleted-design.md",
      "docs/architecture.md: broken cross-file anchor releasing.md#missing-section",
    ]);
  });

  it("Gate 4 negative control: rejects unreferenced static assets while allowing referenced, exempt, and runtime round artifacts", () => {
    const problems = validateDocsStaticAssets({
      nonMarkdownFilesUnderDocs: [
        "screenshots/icon-256.png",
        "screenshots/orphan.png",
        "info-style-rollout/before-settings.webp",
        "verification-matrix.json",
        "ui-polish/rounds/r1/shot.png",
      ],
      referencingDocs: new Map([["README.md", `<img src="docs/screenshots/icon-256.png">`]]),
      exemptAssets: new Set(["verification-matrix.json"]),
      repoRoot: "/virtual-repo",
    });
    expect(problems).toEqual([
      "docs/screenshots/orphan.png is an unreferenced static asset; reference it from a living doc or delete it.",
      "docs/info-style-rollout/before-settings.webp is an unreferenced static asset; reference it from a living doc or delete it.",
    ]);
  });
});

describe("AGENTS.md rule scope guards", () => {
  it("preserves rule scopes across AGENTS.md, docs/review-and-merge.md, and .agents/skills/verify/SKILL.md", () => {
    const problems = validateAgentsRuleScopes({
      agentsMd: readFileSync(join(REPO_ROOT, "AGENTS.md"), "utf8"),
      reviewAndMergeMd: readFileSync(join(REPO_ROOT, "docs/review-and-merge.md"), "utf8"),
      verifySkillMd: readFileSync(join(REPO_ROOT, ".agents/skills/verify/SKILL.md"), "utf8"),
    });
    expect(problems).toEqual([]);
  });

  it("rejects narrowed CI wait, dependency, comment/size, one-off docs, reference-product, and PR-body sync scopes", () => {
    const regressedAgents = [
      "Check `docs/dependencies.md` before adding a package and update it in the same PR when `package.json` or `apps/windows/Cargo.toml` changes.",
      "Never write comments that restate code, echo type signatures, add section banners (`// ----`), or cite doc sections. Write a concise one-line English comment only for a non-obvious *why*.",
      "Keep modules focused and functions short with explicit typed parameters instead of giant factory closures. Entries in `src/code-hygiene.baseline.json` cannot grow.",
      "Push and hand off right away so parallel review and cloud CI run together. Exception: wait for CI when touching Linux `bwrap`, Windows native, or desktop packaging, or when no review step follows immediately.",
      "A committed `docs/*-design.md` records a snapshot line and appears in `docs/README.md`.",
      "Design documents (`docs/*-design.md`) may name reference products; PR descriptions, commit messages, UI copy, and code comments must not.",
      "Update a PR description from a Worker branch by pushing an annotated `pr-body/<PR>` tag.",
      "Every `[Important]` fix adds a reproducing regression test or structural guard in the same PR.",
      "Plan first. Deliver docs/<topic>-design.md per `docs/plan-standard.md`.",
      "- **Independent review.** The Project Manager dispatches a review Worker on a different vendor from the implementation. Only `[Important]` fails.",
    ].join("\n");
    const regressedReviewAndMerge = [
      "Exception: wait when touching Linux `bwrap`.",
      "To update a PR description from a Worker branch, write the Markdown body to `<file>`.",
      "When fixing any `[Important]` finding, add a reproducing regression test or structural guard in the same PR.",
    ].join("\n");
    const regressedVerifySkill = "After you push, wait for the PR's CI checks with `node scripts/wait-checks.ts <PR>`.";

    expect(
      validateAgentsRuleScopes({
        agentsMd: regressedAgents,
        reviewAndMergeMd: regressedReviewAndMerge,
        verifySkillMd: regressedVerifySkill,
      }),
    ).toEqual([
      "AGENTS.md must scope CI wait exceptions to platform code this machine cannot test, sandbox-skipped tests, or PRs with no immediately following review step.",
      "docs/review-and-merge.md must scope CI wait exceptions to platform code this machine cannot test, sandbox-skipped tests, or PRs with no immediately following review step.",
      ".agents/skills/verify/SKILL.md must align CI wait exceptions with AGENTS.md instead of waiting unconditionally after push.",
      "AGENTS.md must require updating docs/dependencies.md whenever dependencies change, not only when manifest files change.",
      "AGENTS.md must forbid citing doc section numbers in comments.",
      "AGENTS.md must keep the comment boundary `that types and names cannot express`.",
      "AGENTS.md must forbid multi-thousand-line factory closures and large shared mutable closures.",
      "AGENTS.md must specify that legacy oversized entries in src/code-hygiene.baseline.json cannot grow.",
      "AGENTS.md must forbid committing one-off design logs under docs/ and restrict docs/ to the allowlisted living manuals.",
      "AGENTS.md must forbid naming third-party reference products in committed docs/, PR descriptions, commit messages, UI copy, and code comments.",
      "AGENTS.md must not narrow PR description sync via pr-body/<PR> to Worker branches.",
      "docs/review-and-merge.md must not narrow PR description sync to Worker branches.",
      "AGENTS.md must make each `[Important]` fix cover every variant with the same root cause, not only the reported reproduction.",
      "docs/review-and-merge.md must make each `[Important]` fix cover every variant with the same root cause, not only the reported reproduction.",
      "AGENTS.md must scope the prompt-cache check to changes that touch session prompts, vendor launch arguments, or tool and MCP definitions.",
      "AGENTS.md must route every task through poteto-mode and replace its subagents with Project Manager Workers or Task Graph steps.",
      "AGENTS.md must not bring back the retired plan-first workflow.",
      "AGENTS.md must take the merge verdict from a run by a Worker that did not write the change, not from green CI or a read-only review.",
      "AGENTS.md must not require a different vendor for the verdict.",
    ]);
  });
});
