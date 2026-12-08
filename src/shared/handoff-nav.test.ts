import { describe, expect, it } from "vitest";
import { utf8Bytes } from "./domain.ts";
import {
  HANDOFF_NAV_HEADING,
  formatHandoffNav,
  formatHandoffNavEntries,
  handoffNavPerSourceBudget,
  type UpstreamGitNav,
  type UpstreamNavManifest,
  type UpstreamToolNav,
} from "./handoff-nav.ts";
import {
  HANDOFF_NAV_CMD_MAX_CHARS,
  HANDOFF_NAV_FILES_MAX,
  HANDOFF_NAV_MAX_BYTES,
  HANDOFF_NAV_MIN_BYTES,
  HANDOFF_NAV_TOTAL_MAX_BYTES,
} from "./limits.ts";

const sampleGit = (overrides: Partial<UpstreamGitNav> = {}): UpstreamGitNav => ({
  range: "a1b2c3d4..e5f6a7b8",
  scope: "branch",
  baseSha: "a1b2c3d400000000000000000000000000000000",
  headSha: "e5f6a7b800000000000000000000000000000000",
  files: [
    { file: "src/a.ts", added: 42, deleted: 11 },
    { file: "assets/logo.png", added: null, deleted: null },
  ],
  totalFiles: 2,
  totalAdded: 42,
  totalDeleted: 11,
  uncommittedCount: 0,
  ...overrides,
});

const sampleTools = (overrides: Partial<UpstreamToolNav> = {}): UpstreamToolNav => ({
  topReads: [
    { path: "src/a.ts", count: 4 },
    { path: "src/b.ts", count: 2 },
  ],
  commands: [
    { cmd: "test-runner unit", status: "done", durationSec: 3 },
    { cmd: "typecheck-cli", status: "unconfirmed", durationSec: null },
  ],
  ...overrides,
});

describe("handoff-nav", () => {
  it("returns null when both git and tools are empty", () => {
    expect(formatHandoffNav({ git: null, tools: null })).toBeNull();
    expect(formatHandoffNav({ git: null, tools: { topReads: [], commands: [] } })).toBeNull();
    expect(formatHandoffNavEntries([{ key: "a", title: "A", manifest: { git: null, tools: null } }])).toBeNull();
  });

  it("renders branch and since_last_review manifests without middle dots or diff hunks", () => {
    const branchText = formatHandoffNav({
      git: sampleGit({ uncommittedCount: 3 }),
      tools: sampleTools(),
    })!;
    expect(branchText).toContain(HANDOFF_NAV_HEADING);
    expect(branchText).toContain("`a1b2c3d4..e5f6a7b8`");
    expect(branchText).toContain("共 2 个文件，+42 -11；未提交变更 3 处");
    expect(branchText).toContain("`src/a.ts` (+42 -11)");
    expect(branchText).toContain("`assets/logo.png` (二进制)");
    expect(branchText).toContain("`src/a.ts` (×4)、`src/b.ts` (×2)");
    expect(branchText).toContain("`test-runner unit` (done, 3s)；`typecheck-cli` (unconfirmed)");
    expect(branchText).not.toContain("\u00b7");
    expect(branchText).not.toContain("@@");

    const reReviewText = formatHandoffNav({
      git: sampleGit({
        scope: "since_last_review",
        branchBaseSha: "9012abcd00000000000000000000000000000000",
      }),
      tools: null,
    })!;
    expect(reReviewText).toContain("自上次审查以来增量，分支基线 `9012abcd`");
    expect(reReviewText).not.toContain("\u00b7");
  });

  it("enforces HANDOFF_NAV_MAX_BYTES and HANDOFF_NAV_CMD_MAX_CHARS even with oversized file and command lists", () => {
    const files = Array.from({ length: 40 }, (_, i) => ({
      file: `packages/module-${i}/src/very-long-component-name-${i}.ts`,
      added: 100 - i,
      deleted: i,
    }));
    const topReads = Array.from({ length: 20 }, (_, i) => ({
      path: `packages/module-${i}/src/read-target-${i}.ts`,
      count: 20 - i,
    }));
    const commands = Array.from({ length: 12 }, (_, i) => ({
      cmd: `run-check-${i} ${"x".repeat(150)}`,
      status: "done" as const,
      durationSec: 12.4,
    }));
    const manifest: UpstreamNavManifest = {
      git: sampleGit({
        files: files.slice(0, HANDOFF_NAV_FILES_MAX),
        totalFiles: files.length,
        totalAdded: 2500,
        totalDeleted: 800,
      }),
      tools: { topReads, commands },
    };

    const rendered = formatHandoffNav(manifest)!;
    expect(utf8Bytes(rendered)).toBeLessThanOrEqual(HANDOFF_NAV_MAX_BYTES);
    expect(rendered).toContain("另有");
    expect(rendered).not.toContain("x".repeat(HANDOFF_NAV_CMD_MAX_CHARS + 5));
    expect(rendered).not.toContain("\u00b7");
  });

  it("computes fan-in per-source budget and keeps multi-source fan-in within byte limits", () => {
    expect(handoffNavPerSourceBudget(1)).toBe(HANDOFF_NAV_MAX_BYTES);
    expect(handoffNavPerSourceBudget(2)).toBe(2_048);
    expect(handoffNavPerSourceBudget(3)).toBe(Math.floor(HANDOFF_NAV_TOTAL_MAX_BYTES / 3));
    expect(handoffNavPerSourceBudget(4)).toBe(1_024);
    expect(handoffNavPerSourceBudget(8)).toBe(HANDOFF_NAV_MIN_BYTES);
    expect(handoffNavPerSourceBudget(10)).toBe(HANDOFF_NAV_MIN_BYTES);

    const heavyManifest = (prefix: string): UpstreamNavManifest => ({
      git: sampleGit({
        files: Array.from({ length: 25 }, (_, i) => ({
          file: `${prefix}/nested/path/file-number-${i}.ts`,
          added: 50 + i,
          deleted: 5,
        })),
        totalFiles: 30,
        totalAdded: 1500,
        totalDeleted: 150,
      }),
      tools: sampleTools({
        topReads: Array.from({ length: 12 }, (_, i) => ({ path: `${prefix}/read-${i}.ts`, count: 12 - i })),
        commands: Array.from({ length: 8 }, (_, i) => ({
          cmd: `check-${prefix}-${i} --flag-value=${"v".repeat(60)}`,
          status: "done",
          durationSec: 2,
        })),
      }),
    });

    const threeSources = formatHandoffNavEntries([
      { key: "part_a", title: "模块 A", manifest: heavyManifest("a") },
      { key: "part_b", title: "模块 B", manifest: heavyManifest("b") },
      { key: "part_c", title: "模块 C", manifest: heavyManifest("c") },
    ])!;
    expect(utf8Bytes(threeSources)).toBeLessThanOrEqual(HANDOFF_NAV_TOTAL_MAX_BYTES);
    expect(threeSources).toContain("#### 「模块 A」（part_a）");
    expect(threeSources).toContain("#### 「模块 B」（part_b）");
    expect(threeSources).toContain("#### 「模块 C」（part_c）");
    expect(threeSources).not.toContain("\u00b7");
  });
});
