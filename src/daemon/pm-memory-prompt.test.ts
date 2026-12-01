import { describe, expect, it } from "vitest";
import {
  PM_MEMORY_CORE_BUDGET_BYTES,
  PM_MEMORY_ENTRY_MAX_BYTES,
  PM_MEMORY_MAX_SUBFILE_BYTES,
  PM_MEMORY_PROJECT_TTL_DAYS,
} from "../shared/limits.ts";
import { PM_MEMORY_ENTRY_TYPES } from "../shared/pm-memory-budget.ts";
import type { PmMemoryReviewPlan } from "./pm-memory-review.ts";
import {
  buildLaunchPrompt,
  pmMemoryPrompt,
  pmMemoryReviewWakeupText,
  pmMemoryUsageText,
  pmMemoryWriteRejectionText,
} from "./prompt.ts";
import { projectContext } from "./test-helpers.ts";

const MEMORY_DIR = "/data/state/pm-memory/1";
const BUDGET_KB = `${PM_MEMORY_CORE_BUDGET_BYTES / 1024} KB`;

describe("S10: PM memory prompt", () => {
  const prompt = () => pmMemoryPrompt(MEMORY_DIR);

  it("states the budget, the per-note limit, the dated project format, and the TTL from limits", () => {
    expect(prompt()).toContain(BUDGET_KB);
    expect(prompt()).toContain(String(PM_MEMORY_ENTRY_MAX_BYTES));
    expect(prompt()).toContain(String(PM_MEMORY_PROJECT_TTL_DAYS));
    expect(prompt()).toContain("[project YYYY-MM-DD]");
    for (const type of PM_MEMORY_ENTRY_TYPES) expect(prompt()).toContain(type);
  });

  it("names the memory directory for details read on demand, and omits it cleanly when unknown", () => {
    expect(prompt()).toContain(MEMORY_DIR);
    expect(pmMemoryPrompt(undefined)).not.toContain("undefined");
  });

  it("drops the write-everything rule and the mandatory why/how narrative", () => {
    expect(prompt()).not.toContain("一律写进性格设定");
    expect(prompt()).not.toContain("**为什么：**");
    expect(prompt()).not.toContain("**怎么用：**");
  });

  it("is the memory section of the PM launch prompt", () => {
    const ctx = projectContext();
    const launch = buildLaunchPrompt({ ...ctx, pm: { ...ctx.pm, memoryDir: MEMORY_DIR } }, "/work/foo");
    expect(launch).toContain(prompt());
    expect(launch).not.toContain("一律写进性格设定");
  });
});

describe("S1, S2, S5: write rejection and usage text", () => {
  it("names every problem with its line and the limit to respect", () => {
    const text = pmMemoryWriteRejectionText([
      { kind: "over_budget", bytes: 11_000, budgetBytes: PM_MEMORY_CORE_BUDGET_BYTES },
      { kind: "entry_too_long", line: 4, head: "- [feedback] long correction", bytes: 1_600, maxBytes: PM_MEMORY_ENTRY_MAX_BYTES },
      { kind: "project_undated", line: 7, head: "- [project] Release is frozen" },
    ]);
    expect(text).toContain(BUDGET_KB);
    expect(text).toContain("long correction");
    expect(text).toContain(String(PM_MEMORY_ENTRY_MAX_BYTES));
    expect(text).toContain("Release is frozen");
    expect(text).toContain("[project YYYY-MM-DD]");
  });

  it("reports usage against the budget with one decimal", () => {
    expect(pmMemoryUsageText({ bytes: 6_246, budgetBytes: PM_MEMORY_CORE_BUDGET_BYTES, entries: 12 })).toContain(`6.1 / ${BUDGET_KB}`);
  });
});

describe("S6, S7: review wakeup text", () => {
  const plan: PmMemoryReviewPlan = {
    triggers: [
      { kind: "near_budget", bytes: 8_600, budgetBytes: PM_MEMORY_CORE_BUDGET_BYTES },
      { kind: "expired", entries: [{ line: 3, head: "- [project 2026-11-01] v1 released" }] },
      { kind: "undated_project", entries: [{ line: 5, head: "- [project] legacy status" }] },
      { kind: "oversize_file", name: "product-gaps.md", bytes: 106_000, maxBytes: PM_MEMORY_MAX_SUBFILE_BYTES },
      { kind: "orphan", names: ["notes.md", "old-drafts"] },
      { kind: "interval", since: Date.parse("2026-11-20T00:00:00Z") },
    ],
    fingerprint: "f1",
    ref: "review:f1:1",
  };
  const text = () => pmMemoryReviewWakeupText(plan, MEMORY_DIR);

  it("opens with a bracketed title like every PM wakeup", () => {
    expect(text()).toMatch(/^【[^】]+】/u);
  });

  it("lists every trigger's specifics", () => {
    for (const fragment of ["v1 released", "legacy status", "product-gaps.md", "notes.md", "old-drafts", BUDGET_KB, MEMORY_DIR]) {
      expect(text()).toContain(fragment);
    }
  });
});
