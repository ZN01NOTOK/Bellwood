import { describe, expect, it } from "vitest";
import {
  checkMemoryFilePath,
  checkSharedMemoryRefPath,
  parseLocalDay,
  sharedRelPathFromTreePath,
  sharedTreePathOf,
  type MemoryTreeItem,
} from "./memory.ts";
import {
  MEMORY_RULES,
  appendMemoryAuditFindings,
  auditMemory,
  formatMemoryFinding,
  formatMemoryFindings,
  type MemoryFinding,
} from "./memory-audit.ts";
import { extractSharedMemoryRefs } from "./memory-index-audit.ts";

const TODAY = parseLocalDay("2026-12-08")!;

describe("shared/ path validation and helpers", () => {
  it("reserves top-level shared/ for PM memory while rejecting it on role writes case-insensitively", () => {
    expect(checkMemoryFilePath("shared/ui.md", { ownerKind: "pm" })).toBeNull();
    expect(checkMemoryFilePath("shared/guides/ui.md", { ownerKind: "pm" })).toBeNull();
    expect(checkMemoryFilePath("shared/ui.md")).toBeNull();
    expect(checkMemoryFilePath("shared/ui.md", { ownerKind: "role" })).toMatch(/shared\/ is reserved/i);
    expect(checkMemoryFilePath("Shared/ui.md", { ownerKind: "role" })).toMatch(/shared\/ is reserved/i);
    expect(checkMemoryFilePath("SHARED/sub/ui.md", { ownerKind: "role" })).toMatch(/shared\/ is reserved/i);
    expect(checkMemoryFilePath("notes/shared/ui.md", { ownerKind: "role" })).toBeNull();
    expect(sharedTreePathOf("guides/ui.md")).toBe("shared/guides/ui.md");
    expect(sharedRelPathFromTreePath("shared/guides/ui.md")).toBe("guides/ui.md");
    expect(sharedRelPathFromTreePath("notes/ui.md")).toBeNull();
  });

  it("validates shared:<relPath> references with depth, traversal, Windows device, and secret bans", () => {
    for (const ok of ["ui.md", "guides/ui style.md", "caf\u00e9.md", "MEMORY.md"]) {
      expect(checkSharedMemoryRefPath(ok), ok).toBeNull();
    }
    for (const bad of [
      "",
      "   ",
      " ui.md",
      "ui.md ",
      "/abs.md",
      "guides/",
      "../escape.md",
      "a/../b.md",
      "a\\b.md",
      ".env",
      "id_rsa",
      "CON.md",
      "a/b/c.md",
      "guides/.hidden.md",
    ]) {
      expect(checkSharedMemoryRefPath(bad), bad).not.toBeNull();
    }
  });
});

describe("extractSharedMemoryRefs and shared: audit rules", () => {
  it("extracts bare, delimited, markdown, percent-encoded, NFC/NFD, and known spaced shared: refs in source order", () => {
    const text = [
      "- [index] Read shared:first.md#sec only when checking first.",
      "- [index] Read `shared:ui guide.md` only when styling.",
      '- [index] Read "shared:guides/quoted.md" only when reviewing.',
      "- [index] Read <shared:angle.md> only when auditing.",
      "- [index] Read [link](shared:spaced%20doc.md#h2) only when editing.",
      "- [index] Read [angle](<shared:guides/with space.md>) only when building.",
      "- [index] Read shared:cafe\u0301.md only when writing notes.",
      "- [index] Read shared:known bare space.md only when checking bare spaces.",
      "- [rule] Template `shared:<file>` and directory shared:guides/ and invalid shared:../secret.md and url https://example.com?q=shared:url.md are ignored.",
      "- [rule] Duplicate shared:first.md should not repeat.",
    ].join("\n");

    expect(extractSharedMemoryRefs(text, ["known bare space.md"])).toEqual([
      "first.md",
      "ui guide.md",
      "guides/quoted.md",
      "angle.md",
      "spaced doc.md",
      "guides/with space.md",
      "caf\u00e9.md",
      "known bare space.md",
    ]);
  });

  it("validates role shared: references for missing files, invalid escapes, multi-file entries, and vague triggers", () => {
    const resident = [
      "- [index] Read shared:ui.md only when editing web styles (skip for backend).",
      "- [index] Read shared:missing.md only when checking releases.",
      "- [index] Read shared:../outside.md only when debugging paths.",
      "- [index] Read shared:a/b/c.md only when testing deep paths.",
      "- [index] Read shared:ui.md and shared:other.md only when styling.",
      "- [index] Read shared:ui.md and local.md only when styling.",
      "- [index] shared:ui.md",
      "- [index] Read shared:ui.md as needed.",
      "- [index] Use `shared:<file>` placeholder and shared:guides/ folder only when writing docs.",
    ].join("\n");
    const roleTree: MemoryTreeItem[] = [{ path: "local.md", bytes: 64, isDir: false }];
    const audit = auditMemory({
      owner: "role",
      resident,
      tree: roleTree,
      today: TODAY,
      sharedFiles: ["ui.md", "other.md"],
    });
    expect(audit.findings).toEqual([
      { kind: "index_missing_file", line: 2, path: "shared:missing.md" },
      { kind: "index_missing_file", line: 3, path: "shared:../outside.md" },
      { kind: "index_missing_file", line: 4, path: "shared:a/b/c.md" },
      { kind: "index_multi_file", line: 5, count: 2 },
      { kind: "index_multi_file", line: 6, count: 2 },
      { kind: "index_vague_trigger", line: 7 },
      { kind: "index_vague_trigger", line: 8 },
    ]);

    // When sharedFiles is null/omitted, shared: missing-file checks stay quiet while entry rules still apply.
    const noShared = auditMemory({
      owner: "role",
      resident: "- [index] Read shared:missing.md and shared:other.md only when styling.",
      tree: roleTree,
      today: TODAY,
    });
    expect(noShared.findings).toEqual([
      { kind: "index_multi_file", line: 1, count: 2 },
      { kind: "file_not_indexed", path: "local.md" },
    ]);
  });

  it("derives PM sharedFileSet from tree so PM shared: refs both satisfy file_not_indexed and report missing shared: links", () => {
    const pmTree: MemoryTreeItem[] = [
      { path: "shared/ui.md", bytes: 120, isDir: false },
      { path: "shared/role-only.md", bytes: 120, isDir: false },
      { path: "shared/orphan.md", bytes: 120, isDir: false },
    ];
    const resident = [
      "- [index] Read shared:ui.md only when reviewing UI changes (skip for backend).",
      "- [index] Read shared:missing.md only when preparing releases.",
    ].join("\n");

    const audit = auditMemory({
      owner: "pm",
      resident,
      tree: pmTree,
      today: TODAY,
      externallyIndexedPaths: new Set(["shared/role-only.md"]),
    });
    expect(audit.findings).toEqual([
      { kind: "index_missing_file", line: 2, path: "shared:missing.md" },
      { kind: "file_not_indexed", path: "shared/orphan.md" },
    ]);

    // When tree is null, PM does not report index_missing_file for shared: links.
    expect(auditMemory({ owner: "pm", resident, tree: null, today: TODAY }).findings).toEqual([]);
  });

  it("merges shared_file_drift via appendMemoryAuditFindings and formats single and grouped messages without em-dash or middle-dot", () => {
    expect(MEMORY_RULES.shared_file_drift).toEqual({ scope: "tree", blocksAgentWrite: false });
    const base = auditMemory({ owner: "pm", resident: "- [rule] Keep it short.", tree: [], today: TODAY });
    expect(appendMemoryAuditFindings(base, [])).toBe(base);

    const drift: readonly MemoryFinding[] = [
      { kind: "shared_file_drift", path: "ui-style.md", reason: "diverged", owners: ["PM", "frontend"], bytes: 2048 },
      { kind: "shared_file_drift", path: "guides/check.md", reason: "duplicate", owners: ["builder", "reviewer"], bytes: 6144 },
    ];
    const merged = appendMemoryAuditFindings(base, drift);
    expect(merged.findings).toEqual(drift);
    expect(merged.digest).not.toBe("");
    expect(merged.digest).not.toBe(base.digest);

    for (const locale of ["zh", "en"] as const) {
      const singleDiv = formatMemoryFinding(drift[0]!, locale);
      const singleDup = formatMemoryFinding(drift[1]!, locale);
      const grouped = formatMemoryFindings(drift, locale);
      const missingShared = formatMemoryFinding({ kind: "index_missing_file", line: 3, path: "shared:gone.md" }, locale);
      for (const text of [singleDiv, singleDup, grouped, missingShared]) {
        expect(text).not.toContain("\u2014");
        expect(text).not.toContain("\u00b7");
      }
      expect(singleDiv).toContain("shared/ui-style.md");
      expect(singleDiv).toContain("shared:ui-style.md");
      expect(singleDup).toContain("6 KB");
      expect(missingShared).toContain("shared/");
    }
  });
});
