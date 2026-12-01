import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { utf8Bytes, type PmId } from "../shared/domain.ts";
import {
  PM_MEMORY_CORE_BUDGET_BYTES,
  PM_MEMORY_MAX_DIR_SCAN,
  PM_MEMORY_MAX_SUBFILE_BYTES,
  PM_MEMORY_PROJECT_TTL_DAYS,
  PM_MEMORY_REVIEW_INTERVAL_MS,
  PM_MEMORY_REVIEW_MIN_GAP_MS,
  PM_MEMORY_REVIEW_RETRY_MS,
} from "../shared/limits.ts";
import { pmMemoryDirPath } from "../shared/paths.ts";
import { loadablePmMemory } from "./pm-memory.ts";
import {
  auditPmMemoryDir,
  planPmMemoryReview,
  pmMemoryReviewFingerprintOf,
  type PmMemoryDirAudit,
  type PmMemoryReviewInput,
} from "./pm-memory-review.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const day = (offsetDays: number) => new Date(NOW + offsetDays * DAY_MS).toISOString().slice(0, 10);
const PM = 7 as PmId;

const small = "- [user] The user co-maintains the product.\n- [reference] Workflow manual: Workflow.md";
const nearBudget = () =>
  `${small}\n${Array.from({ length: 20 }, (_, i) => `- [feedback] rule ${i} ${"z".repeat(400)}`).join("\n")}`;
const emptyAudit: PmMemoryDirAudit = { items: [], totalBytes: 0, scanTruncated: false };
const input = (over: Partial<PmMemoryReviewInput> = {}): PmMemoryReviewInput => ({
  coreText: small, audit: emptyAudit, nowMs: NOW, lastReview: null, memoryChangedSince: null, ...over,
});

let root: string;
let memoryRoot: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "bellwood-pm-memory-review-")));
  memoryRoot = join(root, "pm-memory");
  mkdirSync(pmMemoryDirPath(memoryRoot, PM), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("auditPmMemoryDir", () => {
  it("S6: reports orphans, oversize files, directories, and totals, ignoring the MEMORY.md mirror", () => {
    const dir = pmMemoryDirPath(memoryRoot, PM);
    writeFileSync(join(dir, "MEMORY.md"), small);
    writeFileSync(join(dir, "workflow.md"), "steps");
    writeFileSync(join(dir, "notes.md"), "loose notes");
    writeFileSync(join(dir, "product-gaps.md"), "g".repeat(PM_MEMORY_MAX_SUBFILE_BYTES + 1));
    mkdirSync(join(dir, "retro"));
    writeFileSync(join(dir, "retro", "2026-11.md"), "retro");
    const audit = auditPmMemoryDir(memoryRoot, PM, `${small}\n- [reference] Retros: retro/`);
    expect(audit.items).toEqual([
      { name: "notes.md", kind: "file", bytes: 11, referenced: false, oversize: false },
      { name: "product-gaps.md", kind: "file", bytes: PM_MEMORY_MAX_SUBFILE_BYTES + 1, referenced: false, oversize: true },
      { name: "retro", kind: "dir", bytes: 5, referenced: true, oversize: false },
      { name: "workflow.md", kind: "file", bytes: 5, referenced: true, oversize: false },
    ]);
    expect(audit.totalBytes).toBe(11 + PM_MEMORY_MAX_SUBFILE_BYTES + 1 + 5 + 5);
    expect(audit.scanTruncated).toBe(false);
  });

  it("does not follow a symbolic link out of the memory directory", (ctx) => {
    const outside = join(root, "outside.md");
    writeFileSync(outside, "o".repeat(1000));
    try {
      symlinkSync(outside, join(pmMemoryDirPath(memoryRoot, PM), "link.md"));
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        ctx.skip("creating symbolic links needs Developer Mode or elevation on this Windows runner");
      }
      throw error;
    }
    const audit = auditPmMemoryDir(memoryRoot, PM, small);
    expect(audit.items).toEqual([{ name: "link.md", kind: "link", bytes: 0, referenced: false, oversize: false }]);
    expect(audit.totalBytes).toBe(0);
  });

  it("stops at PM_MEMORY_MAX_DIR_SCAN entries and says so", () => {
    const dir = pmMemoryDirPath(memoryRoot, PM);
    for (let i = 0; i < PM_MEMORY_MAX_DIR_SCAN + 44; i++) writeFileSync(join(dir, `n${String(i).padStart(3, "0")}.md`), "n");
    const audit = auditPmMemoryDir(memoryRoot, PM, small);
    expect(audit.scanTruncated).toBe(true);
    expect(audit.items.length).toBeLessThanOrEqual(PM_MEMORY_MAX_DIR_SCAN);
  });

  it("returns an empty audit for a PM without a memory directory", () => {
    expect(auditPmMemoryDir(memoryRoot, 99 as PmId, small)).toEqual(emptyAudit);
  });
});

describe("planPmMemoryReview", () => {
  it("plans nothing for small, current memory", () => {
    expect(planPmMemoryReview(input())).toBeNull();
  });

  it("S7: plans a review near the budget", () => {
    const text = nearBudget();
    const plan = planPmMemoryReview(input({ coreText: text }));
    expect(plan?.triggers).toContainEqual({ kind: "near_budget", bytes: utf8Bytes(text), budgetBytes: PM_MEMORY_CORE_BUDGET_BYTES });
    expect(pmMemoryReviewFingerprintOf(plan!.ref)).toBe(plan!.fingerprint);
  });

  it("S4/S5: plans a review for expired and undated project notes", () => {
    const text = `${small}\n- [project ${day(-PM_MEMORY_PROJECT_TTL_DAYS - 2)}] v1 released\n- [project] legacy status line`;
    const plan = planPmMemoryReview(input({ coreText: text }));
    expect(plan?.triggers).toEqual(expect.arrayContaining([
      { kind: "expired", entries: [{ line: 3, head: expect.stringContaining("v1 released") }] },
      { kind: "undated_project", entries: [{ line: 4, head: expect.stringContaining("legacy status line") }] },
    ]));
  });

  it("S6: plans a review for orphan, oversize, and over-total directory items", () => {
    const audit: PmMemoryDirAudit = {
      items: [
        { name: "notes.md", kind: "file", bytes: 10, referenced: false, oversize: false },
        { name: "product-gaps.md", kind: "file", bytes: 200_000, referenced: true, oversize: true },
      ],
      totalBytes: 200_010,
      scanTruncated: false,
    };
    const plan = planPmMemoryReview(input({ audit }));
    expect(plan?.triggers).toEqual(expect.arrayContaining([
      { kind: "orphan", names: ["notes.md"] },
      { kind: "oversize_file", name: "product-gaps.md", bytes: 200_000, maxBytes: PM_MEMORY_MAX_SUBFILE_BYTES },
    ]));
  });

  it("plans a periodic review a week after memory started changing", () => {
    expect(planPmMemoryReview(input({ memoryChangedSince: NOW - PM_MEMORY_REVIEW_INTERVAL_MS + 1 }))).toBeNull();
    const plan = planPmMemoryReview(input({ memoryChangedSince: NOW - PM_MEMORY_REVIEW_INTERVAL_MS }));
    expect(plan?.triggers).toEqual([{ kind: "interval", since: NOW - PM_MEMORY_REVIEW_INTERVAL_MS }]);
  });

  it("never plans while a review is open", () => {
    const text = nearBudget();
    const fingerprint = planPmMemoryReview(input({ coreText: text }))!.fingerprint;
    expect(planPmMemoryReview(input({ coreText: `${text}\n- [user] new`, lastReview: { at: NOW - 10 * DAY_MS, outcome: "open", fingerprint } }))).toBeNull();
  });

  it("story 4: does not repeat a finished review for the same state, and waits the minimum gap for new state", () => {
    const text = nearBudget();
    const fingerprint = planPmMemoryReview(input({ coreText: text }))!.fingerprint;
    const done = (at: number) => ({ at, outcome: "done" as const, fingerprint });
    expect(planPmMemoryReview(input({ coreText: text, lastReview: done(NOW - 3 * DAY_MS) }))).toBeNull();
    const expiredText = `${text}\n- [project ${day(-PM_MEMORY_PROJECT_TTL_DAYS - 1)}] stale`;
    expect(planPmMemoryReview(input({ coreText: expiredText, lastReview: done(NOW - PM_MEMORY_REVIEW_MIN_GAP_MS + 1) }))).toBeNull();
    expect(planPmMemoryReview(input({ coreText: expiredText, lastReview: done(NOW - PM_MEMORY_REVIEW_MIN_GAP_MS) }))).not.toBeNull();
  });

  it("S8: retries a failed review after PM_MEMORY_REVIEW_RETRY_MS with the same state", () => {
    const text = nearBudget();
    const fingerprint = planPmMemoryReview(input({ coreText: text }))!.fingerprint;
    const failed = (at: number) => ({ at, outcome: "failed" as const, fingerprint });
    expect(planPmMemoryReview(input({ coreText: text, lastReview: failed(NOW - PM_MEMORY_REVIEW_RETRY_MS + 1) }))).toBeNull();
    const retry = planPmMemoryReview(input({ coreText: text, lastReview: failed(NOW - PM_MEMORY_REVIEW_RETRY_MS) }));
    expect(retry?.fingerprint).toBe(fingerprint);
    expect(retry?.ref).not.toBe(planPmMemoryReview(input({ coreText: text, nowMs: NOW - PM_MEMORY_REVIEW_RETRY_MS }))?.ref);
  });

  it("gives refs from other wakeup sources no fingerprint", () => {
    expect(pmMemoryReviewFingerprintOf("step-ready")).toBeNull();
  });
});

describe("loadablePmMemory", () => {
  it("S4: leaves out expired project notes and keeps everything else verbatim", () => {
    const text = `${small}\n- [project ${day(-PM_MEMORY_PROJECT_TTL_DAYS - 1)}] stale status\n- [project ${day(-1)}] fresh status`;
    const loaded = loadablePmMemory(text, NOW);
    expect(loaded.text).toBe(`${small}\n- [project ${day(-1)}] fresh status`);
    expect(loaded.expired.map((e) => e.line)).toEqual([3]);
    expect(loaded.truncated).toBe(false);
  });

  it("returns small, current memory unchanged", () => {
    expect(loadablePmMemory(small, NOW)).toEqual({ text: small, expired: [], truncated: false });
  });

  it("cuts hand-edited text over the budget to at most the budget and appends a hint", () => {
    const text = Array.from({ length: 40 }, (_, i) => `- [feedback] 规则 ${i} ${"长".repeat(120)}`).join("\n");
    expect(utf8Bytes(text)).toBeGreaterThan(PM_MEMORY_CORE_BUDGET_BYTES);
    const loaded = loadablePmMemory(text, NOW);
    expect(loaded.truncated).toBe(true);
    expect(utf8Bytes(loaded.text)).toBeLessThanOrEqual(PM_MEMORY_CORE_BUDGET_BYTES);
    expect(text.startsWith(loaded.text.split("\n").slice(0, -1).join("\n"))).toBe(true);
    expect(text).not.toContain(loaded.text.split("\n").at(-1)!);
  });
});
