import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { extractLocalDocTargets, validateUserDocLinks } from "../test/doc-links.ts";
import { markdownParser } from "./shared/markdown.ts";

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

const SKILL_LINK_CHECKED_DIRS = [
  ".agents/skills/verify",
  ".agents/skills/tester",
] as const;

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

function requiresEarlyCiWait(content: string, deadline: RegExp): boolean {
  return content.split(/[.!?]\s+|\r?\n\s*\r?\n/u).some((sentence) =>
    deadline.test(sentence) && /wait-checks\.ts|wait\b.*\bCI\b|run both checks/isu.test(sentence),
  );
}

export function validateAgentsRuleScopes(input: {
  agentsMd: string;
  reviewMd?: string;
  reviewAndMergeMd?: string;
  verifySkillMd?: string;
}): string[] {
  const problems: string[] = [];
  const { agentsMd, reviewMd, reviewAndMergeMd, verifySkillMd } = input;
  if (
    reviewMd !== undefined &&
    (!reviewMd.includes("Before issuing a verdict, run `node scripts/wait-checks.ts <PR>`") ||
      requiresEarlyCiWait(reviewMd, /before\s+(?:you\s+)?(?:grad(?:e|ing)|read(?:ing)?|review(?:ing)?)\b/iu))
  ) {
    problems.push("REVIEW.md must require CI results before the verdict without delaying diff review.");
  }
  const ciWaitScope = [
    "After pushing and opening the PR, Implementation Workers hand off immediately so independent review and cloud CI run in parallel.",
    "The reviewer reports the verdict and CI results together.",
    "Only when there is no downstream review step should Implementation Workers run `node scripts/wait-checks.ts <PR>` before reporting done.",
  ].join(" ");
  for (const [path, content] of [
    ["docs/review-and-merge.md", reviewAndMergeMd],
    [".agents/skills/verify/SKILL.md", verifySkillMd],
  ] as const) {
    if (content === undefined) continue;
    if (
      !content.split(/\r?\n/u).some((line) => line.endsWith(ciWaitScope)) ||
      requiresEarlyCiWait(content.replace(ciWaitScope, ""), /before\s+(?:you\s+)?(?:report(?:ing)?\s+done|hand(?:ing)?\s+off|handoff)\b/iu)
    ) {
      problems.push(`${path} must require immediate handoff for parallel review and CI unless there is no downstream review step.`);
    }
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

  if (
    !/living manuals/iu.test(agentsMd) ||
    !/living manuals[^\n]*?`src\/docs-guard\.test\.ts`[^\n]*?one-off design logs[^\n]*?cannot live there/iu.test(agentsMd) ||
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
    reviewAndMergeMd !== undefined &&
    (!/pr-body\/<PR>/u.test(reviewAndMergeMd) || /update a PR description\s+from a Worker branch/iu.test(reviewAndMergeMd))
  ) {
    problems.push("docs/review-and-merge.md must not narrow PR description sync to Worker branches.");
  }

  return problems;
}

const PRE_PUSH_RULE = [
  "- With confirmed full CI on a PR to `main`, push after the targeted checks.",
  "- Without confirmed full CI on a PR to `main`, run `pnpm lint`, `pnpm typecheck` and `pnpm test:related` before pushing or handing off.",
] as const;

const PRE_PUSH_CHECKLIST = [
  "- [ ] With confirmed full CI on a PR to `main`, pushed after the targeted checks",
  "- [ ] Without confirmed full CI on a PR to `main`, `pnpm lint`, `pnpm typecheck` and `pnpm test:related` passed locally",
] as const;

const PRE_PUSH_SECTIONS = [
  { path: "AGENTS.md", heading: "## Checks and reference docs", routes: PRE_PUSH_RULE },
  { path: "CONTRIBUTING.md", heading: "## Before you push", routes: PRE_PUSH_RULE },
  { path: "docs/review-and-merge.md", heading: "## Local verification", routes: PRE_PUSH_RULE },
  { path: ".github/pull_request_template.md", heading: "## Verification", routes: PRE_PUSH_CHECKLIST },
  { path: ".agents/skills/verify/SKILL.md", heading: "## When to use it", routes: PRE_PUSH_RULE },
] as const;

type PrePushSection = (typeof PRE_PUSH_SECTIONS)[number];

const RETIRED_INSTRUCTIONS = [
  "Run these three commands. All three must pass.",
  "**Local checks:** `pnpm lint`",
  "Run `pnpm lint`, `pnpm typecheck`, and `pnpm test:related` locally before pushing",
  "Immediately before the final push, run `pnpm lint`",
  "For a PR to `main` with confirmed full CI, run `pnpm test:related",
];

function validatePrePushRule({ path, heading, routes }: PrePushSection, markdown: string): string[] {
  const { children } = markdownParser.parse(markdown);
  const source = (node: (typeof children)[number]): string => markdown.slice(node.position!.start.offset, node.position!.end.offset);
  const start = children.findIndex((node) => node.type === "heading" && source(node) === heading);
  if (start < 0) return [`${path} must keep its pre-push rule under "${heading}".`];

  const problems: string[] = [];
  let routeCount = 0;
  let paired = false;
  const checkBlock = (block: string): void => {
    const oldCheckbox = /^- \[[ x]\] `pnpm (?:lint|typecheck|test:related)\b/u;
    if (oldCheckbox.test(block) || RETIRED_INSTRUCTIONS.some((instruction) => block.includes(instruction))) {
      problems.push(`${path} must state the local gate only in the pre-push routes: ${block}`);
    }
  };
  const checkList = (list: Extract<(typeof children)[number], { type: "list" }>): void => {
    const items = list.children.map(source);
    for (const [index, item] of list.children.entries()) {
      const block = items[index]!;
      if (/^- (?:\[ \] )?With(?:out)? confirmed full CI\b/u.test(block)) routeCount++;
      if (block === routes[0] && items[index + 1] === routes[1]) paired = true;
      for (const child of item.children) {
        if (child.type === "list") checkList(child);
        if (child.type === "paragraph") checkBlock(`- ${source(child)}`);
      }
    }
  };
  for (const node of children.slice(start + 1)) {
    if (node.type === "heading" && node.depth <= 2) break;
    if (node.type === "list") checkList(node);
    if (node.type === "paragraph") checkBlock(source(node));
  }
  if (!paired || routeCount !== 2) {
    problems.push(`${path} must state both pre-push routes exactly once as adjacent items: ${routes.join(" ")}`);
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
  const agentsMd = readFileSync(join(REPO_ROOT, "AGENTS.md"), "utf8");
  const reviewMd = readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf8");
  const reviewAndMergeMd = readFileSync(join(REPO_ROOT, "docs/review-and-merge.md"), "utf8");
  const verifySkillMd = readFileSync(join(REPO_ROOT, ".agents/skills/verify/SKILL.md"), "utf8");

  it("preserves rule scopes across agent, review, merge, and verification instructions", () => {
    expect(validateAgentsRuleScopes({ agentsMd, reviewMd, reviewAndMergeMd, verifySkillMd })).toEqual([]);
  });

  it.each([
    "Run both checks before grading any diff or issuing a verdict:",
    "Run `node scripts/wait-checks.ts <PR>` before reading the diff.",
    "Before you review the diff, wait for cloud CI.",
  ])("rejects an appended review prerequisite: %s", (rule) => {
    expect(validateAgentsRuleScopes({ agentsMd, reviewMd: `${reviewMd}\n${rule}` })).toEqual([
      "REVIEW.md must require CI results before the verdict without delaying diff review.",
    ]);
  });

  it("rejects removing the pre-verdict CI check", () => {
    expect(validateAgentsRuleScopes({ agentsMd, reviewMd: reviewMd.replace("Before issuing a verdict", "After issuing a verdict") })).toEqual([
      "REVIEW.md must require CI results before the verdict without delaying diff review.",
    ]);
  });

  describe.each([
    ["docs/review-and-merge.md", "reviewAndMergeMd", reviewAndMergeMd],
    [".agents/skills/verify/SKILL.md", "verifySkillMd", verifySkillMd],
  ])("%s", (path, field, content) => {
    const problem = `${path} must require immediate handoff for parallel review and CI unless there is no downstream review step.`;
    it.each([
      "Wait for the PR's CI checks before reporting done.",
      "Run `node scripts/wait-checks.ts <PR>` before you hand off.",
      "Before handing off, wait for CI.",
    ])("rejects an appended handoff prerequisite: %s", (rule) => {
      expect(validateAgentsRuleScopes({ agentsMd, [field]: `${content}\n${rule}` })).toEqual([problem]);
    });

    it.each([
      ["hand off immediately", "wait for CI before handing off"],
      ["in parallel", "in sequence"],
      ["Only when there is no downstream review step", "When the PR touches platform code that this machine cannot test"],
      ["Only when there is no downstream review step", "When `pnpm test:related` lists test files that the sandbox made skip"],
    ])("rejects a handoff rule changed from %s to %s", (current, regression) => {
      expect(validateAgentsRuleScopes({ agentsMd, [field]: content.replace(current, regression) })).toEqual([problem]);
    });
  });

  it("rejects narrowed dependency, comment, one-off docs, reference-product, and PR-body sync scopes", () => {
    const regressedAgents = [
      "Check `docs/dependencies.md` before adding a package and update it in the same PR when `package.json` or `apps/windows/Cargo.toml` changes.",
      "Never write comments that restate code, echo type signatures, add section banners (`// ----`), or cite doc sections. Write a concise one-line English comment only for a non-obvious *why*.",
      "A committed `docs/*-design.md` records a snapshot line and appears in `docs/README.md`.",
      "Design documents (`docs/*-design.md`) may name reference products; PR descriptions, commit messages, UI copy, and code comments must not.",
    ].join("\n");
    const regressedReviewAndMerge = reviewAndMergeMd
      + "\nTo update a PR description from a Worker branch, write the Markdown body to `<file>` and push `pr-body/<PR>`.";

    expect(
      validateAgentsRuleScopes({
        agentsMd: regressedAgents,
        reviewAndMergeMd: regressedReviewAndMerge,
      }),
    ).toEqual([
      "AGENTS.md must require updating docs/dependencies.md whenever dependencies change, not only when manifest files change.",
      "AGENTS.md must forbid citing doc section numbers in comments.",
      "AGENTS.md must keep the comment boundary `that types and names cannot express`.",
      "AGENTS.md must forbid committing one-off design logs under docs/ and restrict docs/ to the allowlisted living manuals.",
      "AGENTS.md must forbid naming third-party reference products in committed docs/, PR descriptions, commit messages, UI copy, and code comments.",
      "docs/review-and-merge.md must not narrow PR description sync to Worker branches.",
    ]);
  });
});

describe("pre-push check rule", () => {
  it.each(PRE_PUSH_SECTIONS)("$path states both routes", (section) => {
    const text = readFileSync(join(REPO_ROOT, section.path), "utf8");
    expect(validatePrePushRule(section, text)).toEqual([]);
  });

  const examples = [PRE_PUSH_SECTIONS[1], PRE_PUSH_SECTIONS[3]];
  const sample = (section: PrePushSection, body: string): string[] =>
    validatePrePushRule(section, `${section.heading}\n\n${body}\n`);

  it.each([
    "Run these three commands. All three must pass.\n\n```sh\npnpm lint\npnpm typecheck\npnpm test:related\n```",
    "- [ ] `pnpm lint`",
    "- [ ] `pnpm typecheck`",
    "- [ ] `pnpm test:related`",
    "- **Local checks:** `pnpm lint`, `pnpm typecheck`, `pnpm test:related`",
    "- Run `pnpm lint`, `pnpm typecheck`, and `pnpm test:related` locally before pushing.",
    "Immediately before the final push, run `pnpm lint`, `pnpm typecheck` and `pnpm test:related` with the scope above once.",
    "For a PR to `main` with confirmed full CI, run `pnpm test:related --worker-start=<recorded-sha> --full-ci-base=main`.",
  ])("rejects the old unconditional gate next to the current rule: %s", (rule) => {
    for (const section of examples) {
      expect(sample(section, `${rule}\n\n${section.routes.join("\n")}`)).toEqual([expect.stringContaining("only in the pre-push routes")]);
    }
  });

  it.each(examples)("$path requires an unambiguous pair of visible routes", (section) => {
    const [full, fallback] = section.routes;
    const pair = section.routes.join("\n");
    const reversed = full.replace(/push(?:ed)? after/u, (verb) => `do not ${verb}`);
    const broken = [
      full,
      fallback,
      `${reversed}\n${fallback}`,
      `${reversed}\n${pair}`,
      `${full} Only do this when asked.\n${fallback}`,
      `${full}\n  Do not follow this instruction.\n${fallback}`,
      pair.replace("`pnpm lint`", "never `pnpm lint`"),
      `<!--\n${pair}\n-->`,
      ["```md", pair, "```"].join("\n"),
      `## Troubleshooting\n\n${pair}`,
    ];
    for (const body of broken) expect(sample(section, body), body).toContainEqual(expect.stringContaining("must state both pre-push routes"));
  });

  it.each(examples)("$path allows diagnostic commands", (section) => {
    const pair = section.routes.join("\n");
    for (const diagnostic of [
      "To diagnose a lint error, run `pnpm lint` locally.",
      "To reproduce a type error, run `pnpm typecheck` locally.",
      "To inspect selection, run `pnpm test:related --dry-run --explain`.",
      "Reproduce a red check with `pnpm lint`, `pnpm typecheck` or `pnpm test:related`.",
    ]) {
      expect(sample(section, `${diagnostic}\n\n${pair}`)).toEqual([]);
      expect(sample(section, `${pair}\n\n## Troubleshooting\n\n${diagnostic}`)).toEqual([]);
    }
  });
});
