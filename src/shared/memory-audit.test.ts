import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { utf8Bytes } from "./domain.ts";
import {
  MEMORY_ENTRY_MAX_BYTES,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_FINDING_CLI_ITEMS_PER_KIND,
  MEMORY_HEADING_MAX_BYTES,
  MEMORY_MAX_FILES,
  MEMORY_PM_TREE_MAX_BYTES,
  MEMORY_RESIDENT_MAX_BYTES,
  MEMORY_ROLE_TREE_MAX_BYTES,
  MEMORY_UNTIL_MAX_DAYS,
} from "./limits.ts";
import {
  checkMemoryFilePath,
  diffLocalDays,
  localDayFromMs,
  memoryOwnerKey,
  parseLocalDay,
  parseMemory,
  parseMemoryOwnerKey,
  type MemoryTreeItem,
} from "./memory.ts";
import {
  MEMORY_RULES,
  agentMemoryWriteVerdict,
  auditMemory,
  formatMemoryFindings,
  formatMemoryWriteRejection,
  groupMemoryFindings,
  isMemoryFileIndexed,
  type MemoryFinding,
} from "./memory-audit.ts";

const TODAY = parseLocalDay("2026-12-02")!;
const LONG_PARAGRAPH = "This narrative explains the entire incident history and why the rule was adopted. ".repeat(10).trim();

describe("loose_text (Appendix A / F2)", () => {
  it("flags a paragraph after a blank line as loose_text with line and bytes, and blocks agent writes", () => {
    expect(utf8Bytes(LONG_PARAGRAPH)).toBeGreaterThan(700);
    const text = `- [rule] Keep replies concise.\n\n${LONG_PARAGRAPH}`;
    const parsed = parseMemory(text);
    expect(parsed.looseLines).toEqual([{ line: 3, text: LONG_PARAGRAPH, bytes: utf8Bytes(LONG_PARAGRAPH) }]);
    expect(parsed.looseBytes).toBe(utf8Bytes(LONG_PARAGRAPH));

    const audit = auditMemory({ owner: "pm", resident: text, tree: null, today: TODAY });
    expect(audit.findings).toEqual([{ kind: "loose_text", line: 3, bytes: utf8Bytes(LONG_PARAGRAPH) }]);
    expect(MEMORY_RULES.loose_text).toEqual({ scope: "resident", blocksAgentWrite: true });

    const verdict = agentMemoryWriteVerdict("", text, TODAY);
    expect(verdict).toEqual({ ok: false, findings: [{ kind: "loose_text", line: 3, bytes: utf8Bytes(LONG_PARAGRAPH) }] });
  });

  it("flags a heading longer than MEMORY_HEADING_MAX_BYTES as loose_text while allowing short headings", () => {
    const longHeading = `# ${LONG_PARAGRAPH}`;
    expect(utf8Bytes(longHeading)).toBeGreaterThan(MEMORY_HEADING_MAX_BYTES);
    const text = `- [rule] Keep replies concise.\n${longHeading}`;
    const audit = auditMemory({ owner: "pm", resident: text, tree: null, today: TODAY });
    expect(audit.findings).toEqual([{ kind: "loose_text", line: 2, bytes: utf8Bytes(longHeading) }]);
    expect(agentMemoryWriteVerdict("", text, TODAY).ok).toBe(false);

    const exactHeading = `# ${"a".repeat(MEMORY_HEADING_MAX_BYTES - 2)}`;
    expect(utf8Bytes(exactHeading)).toBe(MEMORY_HEADING_MAX_BYTES);
    expect(auditMemory({ owner: "pm", resident: `${exactHeading}\n- [rule] Keep replies concise.`, tree: null, today: TODAY }).findings).toEqual([]);

    const overByOne = `${exactHeading}x`;
    expect(auditMemory({ owner: "pm", resident: overByOne, tree: null, today: TODAY }).findings).toEqual([
      { kind: "loose_text", line: 1, bytes: MEMORY_HEADING_MAX_BYTES + 1 },
    ]);
  });

  it("flags the same long text inside an entry as entry_too_long instead of loose_text", () => {
    const text = `- [rule] Keep replies concise.\n${LONG_PARAGRAPH}`;
    const audit = auditMemory({ owner: "pm", resident: text, tree: null, today: TODAY });
    expect(audit.findings).toEqual([
      { kind: "entry_too_long", line: 1, bytes: utf8Bytes(text), limit: MEMORY_ENTRY_MAX_BYTES },
    ]);
  });
});

describe("MemoryOwner, LocalDay, and path validation", () => {
  it("serializes and parses pm and role owner keys without embedding projectId", () => {
    expect(memoryOwnerKey({ kind: "pm", pmId: 7 })).toBe("pm:7");
    expect(memoryOwnerKey({ kind: "role", roleId: 12 })).toBe("role:12");
    expect(parseMemoryOwnerKey("pm:7")).toEqual({ kind: "pm", pmId: 7 });
    expect(parseMemoryOwnerKey("role:12")).toEqual({ kind: "role", roleId: 12 });
    for (const bad of ["", "pm:", "pm:0", "pm:-1", "role:0", "role:1:2", "project:1", "pm:1/extra"]) {
      expect(parseMemoryOwnerKey(bad), bad).toBeNull();
    }
  });

  it("parses and diffs LocalDay across leap years and rejects invalid dates", () => {
    const d1 = parseLocalDay("2024-02-28")!;
    const d2 = parseLocalDay("2024-02-29")!;
    const d3 = parseLocalDay("2024-03-01")!;
    expect(diffLocalDays(d1, d2)).toBe(1);
    expect(diffLocalDays(d2, d3)).toBe(1);
    expect(diffLocalDays(d3, d1)).toBe(-2);
    for (const bad of ["2026-02-29", "2026-04-31", "2026-13-01", "2026-00-10", "2026-1-1", "tomorrow", ""]) {
      expect(parseLocalDay(bad), bad).toBeNull();
    }
    const local = localDayFromMs(new Date(2026, 11, 2, 15, 30).getTime());
    expect(local).toBe("2026-12-02");
  });

  it("validates relative memory paths up to MEMORY_TREE_MAX_DEPTH segments and rejects escapes or secrets", () => {
    expect(checkMemoryFilePath("release.md")).toBeNull();
    expect(checkMemoryFilePath("notes/release.md")).toBeNull();
    expect(checkMemoryFilePath("notes/a/b.md")).toBeNull();
    for (const bad of [
      "",
      "   ",
      " notes.md",
      "notes.md ",
      "notes /a.md",
      "notes/a .md ",
      "/notes.md",
      "notes/",
      "notes//a.md",
      "../secret.md",
      "notes/../secret.md",
      "a/b/c/d.md",
      "notes\\a.md",
      ".env",
      "notes/.hidden.md",
      "notes/id_rsa",
      "MEMORY.md",
      "memory.md",
      "bad:file.md",
      "notes/bad?.md",
      "notes/a<b.md",
      "notes/a>b.md",
      'notes/a"b.md',
      "notes/a|b.md",
      "notes/a*b.md",
      "notes/trail.",
      "notes./a.md",
      "CON",
      "notes/nul.md",
      "aux/topic.md",
      "bad\t.md",
      "bad\n.md",
    ]) {
      expect(checkMemoryFilePath(bad), JSON.stringify(bad)).not.toBeNull();
    }
    for (const ok of [
      "notes/中文名.md",
      "notes/space name.md",
      "notes/no-extension",
      "notes/plain.txt",
      "中文目录/带空格 文件",
      "notes/a/说明 v1.md",
      "notes/café.md",
    ]) {
      expect(checkMemoryFilePath(ok), JSON.stringify(ok)).toBeNull();
    }
  });
});

describe("auditMemory finding coverage", () => {
  it("detects resident_over_budget at MEMORY_RESIDENT_MAX_BYTES + 1", () => {
    const line = `- [rule] ${"a".repeat(200)}`;
    const lines: string[] = [];
    while (utf8Bytes(lines.join("\n")) <= MEMORY_RESIDENT_MAX_BYTES) lines.push(line);
    const over = lines.join("\n");
    const under = lines.slice(0, -1).join("\n");
    expect(utf8Bytes(under)).toBeLessThanOrEqual(MEMORY_RESIDENT_MAX_BYTES);
    expect(utf8Bytes(over)).toBeGreaterThan(MEMORY_RESIDENT_MAX_BYTES);

    expect(auditMemory({ owner: "pm", resident: under, tree: null, today: TODAY }).findings).toEqual([]);
    expect(auditMemory({ owner: "pm", resident: over, tree: null, today: TODAY }).findings).toEqual([
      { kind: "resident_over_budget", bytes: utf8Bytes(over), limit: MEMORY_RESIDENT_MAX_BYTES },
    ]);
  });

  it("detects entry_too_long, entry_untagged, until_bad_date, until_too_far, and until_expired", () => {
    const exactEntry = `- [rule] ${"x".repeat(MEMORY_ENTRY_MAX_BYTES - 9)}`;
    expect(utf8Bytes(exactEntry)).toBe(MEMORY_ENTRY_MAX_BYTES);
    const longEntry = `${exactEntry}y`;
    const text = [
      exactEntry,
      longEntry,
      "- [feedback] Legacy feedback entry",
      "- Plain bullet without tag",
      "- [until 2026-02-30] Impossible calendar date",
      "- [until soon] Non-date string",
      "- [until 2027-01-01] Exactly 30 days ahead is allowed",
      "- [until 2027-01-02] 31 days ahead is too far",
      "- [until 2026-12-02] Today is still valid",
      "- [until 2026-12-01] Yesterday has expired",
      "- [until 2026-12-05]",
      "- [until]",
    ].join("\n");

    const audit = auditMemory({ owner: "pm", resident: text, tree: null, today: TODAY });
    expect(audit.findings).toEqual([
      { kind: "entry_too_long", line: 2, bytes: MEMORY_ENTRY_MAX_BYTES + 1, limit: MEMORY_ENTRY_MAX_BYTES },
      { kind: "entry_untagged", line: 3 },
      { kind: "entry_untagged", line: 4 },
      { kind: "until_bad_date", line: 5, raw: "2026-02-30" },
      { kind: "until_bad_date", line: 6, raw: "soon" },
      { kind: "until_too_far", line: 8, day: parseLocalDay("2027-01-02")!, limit: MEMORY_UNTIL_MAX_DAYS },
      { kind: "until_expired", line: 10, day: parseLocalDay("2026-12-01")! },
      { kind: "entry_untagged", line: 11 },
      { kind: "until_bad_date", line: 12, raw: "" },
    ]);
  });

  it("detects file_not_indexed, file_too_large, tree_over_budget, and tree_over_count with PM vs role budgets", () => {
    const resident = [
      "- [index] notes/release.md: read before releasing",
      "- [index] ./notes/local.md: read when updating local config.",
      "- [index] 改本地脚本前见notes/zh-ref.md",
      "- [index] repo:REVIEW.md: repository checklist",
      "- [index] repo:docs/nested.md: nested repo file",
      "- [index] notes/prefix.md.bak: backup copy",
    ].join("\n");
    const tree: MemoryTreeItem[] = [
      { path: "notes", bytes: 0, isDir: true },
      { path: "notes/release.md", bytes: 1024, isDir: false },
      { path: "notes/local.md", bytes: 256, isDir: false },
      { path: "notes/zh-ref.md", bytes: 256, isDir: false },
      { path: "release.md", bytes: 128, isDir: false },
      { path: "REVIEW.md", bytes: 512, isDir: false },
      { path: "nested.md", bytes: 512, isDir: false },
      { path: "notes/prefix.md", bytes: 256, isDir: false },
      { path: "notes/big.md", bytes: MEMORY_FILE_MAX_BYTES + 1, isDir: false },
    ];
    expect(isMemoryFileIndexed(resident, "notes/release.md")).toBe(true);
    expect(isMemoryFileIndexed(resident, "notes/local.md")).toBe(true);
    expect(isMemoryFileIndexed(resident, "notes/zh-ref.md")).toBe(true);
    expect(isMemoryFileIndexed(resident, "release.md")).toBe(false);
    expect(isMemoryFileIndexed(resident, "REVIEW.md")).toBe(false);
    expect(isMemoryFileIndexed(resident, "nested.md")).toBe(false);
    expect(isMemoryFileIndexed(resident, "notes/prefix.md")).toBe(false);

    const audit = auditMemory({ owner: "pm", resident, tree, today: TODAY });
    expect(audit.findings).toEqual([
      { kind: "file_not_indexed", path: "REVIEW.md" },
      { kind: "file_not_indexed", path: "nested.md" },
      { kind: "file_not_indexed", path: "notes/big.md" },
      { kind: "file_too_large", path: "notes/big.md", bytes: MEMORY_FILE_MAX_BYTES + 1, limit: MEMORY_FILE_MAX_BYTES },
      { kind: "file_not_indexed", path: "notes/prefix.md" },
      { kind: "file_not_indexed", path: "release.md" },
    ]);
    expect(audit.digest).toBe(createHash("sha256").update(JSON.stringify(audit.findings), "utf8").digest("hex"));

    const reversed = auditMemory({ owner: "pm", resident, tree: [...tree].reverse(), today: TODAY });
    expect(reversed.findings).toEqual(audit.findings);
    expect(reversed.digest).toBe(audit.digest);

    const manyFiles: MemoryTreeItem[] = Array.from({ length: MEMORY_MAX_FILES + 1 }, (_, i) => ({
      path: `f-${i}.md`,
      bytes: 6 * 1024,
      isDir: false,
    }));
    const indexAll = manyFiles.map((f) => `- [index] ${f.path}`).join("\n");
    const roleAudit = auditMemory({ owner: "role", resident: indexAll, tree: manyFiles, today: TODAY });
    expect(roleAudit.findings).toContainEqual({
      kind: "tree_over_budget",
      bytes: (MEMORY_MAX_FILES + 1) * 6 * 1024,
      limit: MEMORY_ROLE_TREE_MAX_BYTES,
    });
    expect(roleAudit.findings).toContainEqual({
      kind: "tree_over_count",
      count: MEMORY_MAX_FILES + 1,
      limit: MEMORY_MAX_FILES,
    });

    const pmOverBudget: MemoryTreeItem[] = Array.from({ length: 17 }, (_, i) => ({
      path: `chunk-${i}.md`,
      bytes: MEMORY_FILE_MAX_BYTES,
      isDir: false,
    }));
    const pmAudit = auditMemory({
      owner: "pm",
      resident: pmOverBudget.map((f) => `- [index] ${f.path}`).join("\n"),
      tree: pmOverBudget,
      today: TODAY,
    });
    expect(pmAudit.findings).toContainEqual({
      kind: "tree_over_budget",
      bytes: 17 * MEMORY_FILE_MAX_BYTES,
      limit: MEMORY_PM_TREE_MAX_BYTES,
    });
  });

  it("matches Unicode, spaced, extensionless, non-.md, percent-encoded, and NFD/NFC paths bidirectionally without false-positive prefix matches", () => {
    const validPaths = [
      "notes/中文名.md",
      "notes/space name.md",
      "notes/no-extension",
      "notes/plain.txt",
      "中文目录/带空格 文件",
      "notes/café.md",
    ] as const;

    for (const relPath of validPaths) {
      expect(checkMemoryFilePath(relPath), relPath).toBeNull();
      const encoded = relPath.split("/").map(encodeURIComponent).join("/");
      const forms = [
        `- [index] ${relPath}`,
        `- [index] ${relPath}：说明`,
        `- [index] ./${relPath}`,
        `- [index] \`${relPath}\` — summary`,
        `- [index] <${relPath}>`,
        `- [index] [note](${encoded})`,
      ];
      for (const line of forms) {
        expect(isMemoryFileIndexed(line, relPath), `${relPath} in ${line}`).toBe(true);
      }
      const tree: MemoryTreeItem[] = [{ path: relPath, bytes: 64, isDir: false }];
      const audit = auditMemory({
        owner: "pm",
        resident: `- [index] Read \`${relPath}\` only when updating this topic (skip for routine edits).`,
        tree,
        today: TODAY,
      });
      expect(audit.findings, relPath).toEqual([]);
    }

    expect(isMemoryFileIndexed("- [index] notes/caf\u00e9.md", "notes/cafe\u0301.md")).toBe(true);
    expect(isMemoryFileIndexed("- [index] notes/cafe\u0301.md", "notes/caf\u00e9.md")).toBe(true);

    expect(isMemoryFileIndexed("- [index] repo:notes/中文名.md", "notes/中文名.md")).toBe(false);
    expect(isMemoryFileIndexed("- [index] repo:notes/space name.md", "notes/space name.md")).toBe(false);
    expect(isMemoryFileIndexed("- [index] notes/中文名", "notes/中文")).toBe(false);
    expect(isMemoryFileIndexed("- [index] notes/中文.备份", "notes/中文")).toBe(false);
    expect(isMemoryFileIndexed("- [index] 中文名.md", "名.md")).toBe(false);
    expect(isMemoryFileIndexed("- [index] notes/no-extension.md", "notes/no-extension")).toBe(false);
    expect(isMemoryFileIndexed("- [index] notes/no-extension-2", "notes/no-extension")).toBe(false);
    expect(isMemoryFileIndexed("- [index] `notes/space name.md`", "notes/space")).toBe(false);
    expect(isMemoryFileIndexed("- [index] <notes/space name.md>", "notes/space")).toBe(false);
    expect(isMemoryFileIndexed('- [index] "notes/space name.md"', "notes/space")).toBe(false);
  });

  it("orders line-numbered findings in ascending line order between resident budget and tree findings", () => {
    const longRule = `- [rule] ${"detail ".repeat(55)}`;
    const resident = [
      "# Core Rules",
      longRule,
      "- [rule] Short rule",
      "- [until 2026-10-15] Expired item",
      "",
      "Loose paragraph on line 6",
      "- [todo] Untagged item on line 7",
    ].join("\n");
    const tree: MemoryTreeItem[] = [{ path: "notes/orphan.md", bytes: 40, isDir: false }];
    const audit = auditMemory({ owner: "pm", resident, tree, today: TODAY });

    expect(audit.findings.map((f) => ("line" in f ? `${f.kind}@${f.line}` : f.kind))).toEqual([
      "entry_too_long@2",
      "until_expired@4",
      "loose_text@6",
      "entry_untagged@7",
      "file_not_indexed",
    ]);
  });

  it("detects index_missing_file for missing local paths while ignoring repo:, URLs, and non-local paths", () => {
    expect(MEMORY_RULES.index_missing_file).toEqual({ scope: "tree", blocksAgentWrite: false });
    const tree: MemoryTreeItem[] = [
      { path: "notes/live.md", bytes: 128, isDir: false },
      { path: "notes/space name.md", bytes: 128, isDir: false },
      { path: "notes/cafe\u0301.md", bytes: 128, isDir: false },
      { path: "notes/no-ext", bytes: 64, isDir: false },
    ];
    const resident = [
      "- [index] Read notes/live.md only when updating live configs (skip for routine edits).",
      "- [index] Read [spaced](notes/space%20name.md#section) only when editing spaces.",
      "- [index] Read notes/caf\u00e9.md only when editing cafe settings.",
      "- [index] Read notes/no-ext only when running legacy checks.",
      "- [index] Read repo:docs/does-not-exist.md only when checking repo docs.",
      "- [index] Read https://example.com/docs/missing.md only when checking external specs.",
      "- [index] Read ../outside.md or /tmp/local.md or ~/home.md or C:\\win\\a.md only when debugging.",
      "- [index] Read mcp:docs or skill:frontend-rules or MEMORY.md only when styling.",
      "- [index] Read notes/missing.md only when preparing releases (skip for routine edits).",
      "- [index] Read `notes/gone note.md` and `notes/gone note.md` only when updating notes.",
      "- [index] 仅在发版时读 ./notes/old-guide（日常不读）",
      "- [index] 仅在排查时读 notes/缺失文档.md（常规任务不读）",
      "- [index] [broken](notes/missing%20link.md) only when checking links.",
    ].join("\n");

    const audit = auditMemory({ owner: "pm", resident, tree, today: TODAY });
    expect(audit.findings).toEqual([
      { kind: "index_missing_file", line: 9, path: "notes/missing.md" },
      { kind: "index_missing_file", line: 10, path: "notes/gone note.md" },
      { kind: "index_missing_file", line: 11, path: "notes/old-guide" },
      { kind: "index_missing_file", line: 12, path: "notes/缺失文档.md" },
      { kind: "index_missing_file", line: 13, path: "notes/missing link.md" },
    ]);

    expect(auditMemory({ owner: "pm", resident, tree: null, today: TODAY }).findings).toEqual([]);
    expect(agentMemoryWriteVerdict("", resident, TODAY)).toEqual({ ok: true });

    const emptyTreeAudit = auditMemory({
      owner: "pm",
      resident: "- [index] Read ghost.md only when preparing releases.",
      tree: [],
      today: TODAY,
    });
    expect(emptyTreeAudit.findings).toEqual([{ kind: "index_missing_file", line: 1, path: "ghost.md" }]);
  });

  it("detects index_multi_file when a single [index] entry references 2+ distinct files (local or repo:)", () => {
    expect(MEMORY_RULES.index_multi_file).toEqual({ scope: "entry", blocksAgentWrite: false });
    const tree: MemoryTreeItem[] = [
      { path: "a.md", bytes: 64, isDir: false },
      { path: "b.md", bytes: 64, isDir: false },
      { path: "notes/no-ext-1", bytes: 64, isDir: false },
      { path: "notes/no-ext-2", bytes: 64, isDir: false },
    ];
    const resident = [
      "- [index] Read a.md and ./a.md only when checking A (skip for routine edits).",
      "- [index] Read a.md and https://example.com/b.md only when checking A.",
      "- [index] Read a.md only when editing src/web/Button.tsx (skip for backend).",
      "- [index] Read a.md and b.md only when doing migrations (skip for bugfixes).",
      "- [index] 仅在改前端时读 a.md 和 repo:docs/ui-standard.md（不碰前端不读）",
      "- [index] Read repo:docs/a.md, repo:docs/b.md, and repo:docs/c.md only when releasing.",
      "- [index] Read notes/no-ext-1 and notes/no-ext-2 only when checking raw notes.",
    ].join("\n");

    const audit = auditMemory({ owner: "pm", resident, tree, today: TODAY });
    expect(audit.findings).toEqual([
      { kind: "index_multi_file", line: 4, count: 2 },
      { kind: "index_multi_file", line: 5, count: 2 },
      { kind: "index_multi_file", line: 6, count: 3 },
      { kind: "index_multi_file", line: 7, count: 2 },
    ]);
    expect(agentMemoryWriteVerdict("", resident, TODAY)).toEqual({ ok: true });
  });

  it("detects index_vague_trigger conservatively on very short or catch-all triggers without false positives", () => {
    expect(MEMORY_RULES.index_vague_trigger).toEqual({ scope: "entry", blocksAgentWrite: false });
    const tree: MemoryTreeItem[] = [{ path: "guide.md", bytes: 128, isDir: false }];
    const shouldFlag = [
      "- [index] guide.md",
      "- [index] guide.md: notes",
      "- [index] guide.md：规范",
      "- [index] guide.md (see guide.md)",
      "- [index] guide.md：按需查阅这份参考资料",
      "- [index] guide.md：需要时读一下",
      "- [index] guide.md：相关时查看说明",
      "- [index] guide.md：当需要时读这份文档",
      "- [index] 仅在需要时读 guide.md",
      "- [index] 只在相关时查看 guide.md",
      "- [index] 仅当有需要时读 guide.md",
      "- [index] 只当必要时读 guide.md",
      "- [index] guide.md：做开发前先读一遍",
      "- [index] Read guide.md as needed.",
      "- [index] Read guide.md when needed.",
      "- [index] Read guide.md when relevant.",
      "- [index] Read guide.md only when needed.",
      "- [index] Read guide.md before coding.",
    ];
    for (const line of shouldFlag) {
      const audit = auditMemory({ owner: "pm", resident: line, tree, today: TODAY });
      expect(audit.findings, line).toEqual([{ kind: "index_vague_trigger", line: 1 }]);
      expect(agentMemoryWriteVerdict("", line, TODAY), line).toEqual({ ok: true });
    }

    const shouldPass = [
      "- [index] 仅在改前端样式时读 guide.md（改后端不读）",
      "- [index] 只在发版前读 guide.md（日常改动不读）",
      "- [index] Read guide.md only when changing billing (skip for routine edits).",
      "- [index] 仅在做跨模块重构时按需读 guide.md（单点修复不读）",
      "- [index] 当排查断连问题时按需查阅 guide.md",
      "- [index] Read guide.md as needed only when debugging timeouts.",
      "- [index] Read guide.md when needed for migration work (skip for UI fixes).",
      "- [index] guide.md: read before releasing a new build.",
      "- [index] 改数据库表结构前先读 guide.md",
    ];
    for (const line of shouldPass) {
      const audit = auditMemory({ owner: "pm", resident: line, tree, today: TODAY });
      expect(audit.findings, line).toEqual([]);
    }
  });

  it("extracts bare ASCII paths adjacent to Chinese prose without swallowing prose while preserving Chinese filenames", () => {
    const tree: MemoryTreeItem[] = [
      { path: "notes/zh-ref.md", bytes: 128, isDir: false },
      { path: "指南.md", bytes: 128, isDir: false },
      { path: "笔记/排错.md", bytes: 128, isDir: false },
    ];
    const resident = [
      "- [index] 改本地脚本前见notes/missing.md",
      "- [index] 仅在发版前读release.md",
      "- [index] 仅在排查时读notes/缺失文档.md（常规不读）",
      "- [index] 仅在改notes/inline.md时查看说明",
      "- [index] 改本地脚本前见notes/zh-ref.md",
      "- [index] 仅在发版前读 指南.md（常规不读）",
      "- [index] 仅在排查时读 笔记/排错.md（常规不读）",
      "- [index] 仅在发版前读 缺失指南.md（常规不读）",
      "- [index] 仅在排查时读 笔记/缺失排错.md（常规不读）",
      "- [index] 仅在排查时读 笔记/release.md（常规不读）",
      "- [index] 缺失说明.md：仅在发版前核对清单",
      "- [index] 仅在发版前读notes/a.md和notes/b.md",
      "- [index] 仅在排查时读notes/缺失文档.md和notes/排错.md",
    ].join("\n");

    const audit = auditMemory({ owner: "pm", resident, tree, today: TODAY });
    expect(audit.findings).toEqual([
      { kind: "index_missing_file", line: 1, path: "notes/missing.md" },
      { kind: "index_missing_file", line: 2, path: "release.md" },
      { kind: "index_missing_file", line: 3, path: "notes/缺失文档.md" },
      { kind: "index_missing_file", line: 4, path: "notes/inline.md" },
      { kind: "index_missing_file", line: 8, path: "缺失指南.md" },
      { kind: "index_missing_file", line: 9, path: "笔记/缺失排错.md" },
      { kind: "index_missing_file", line: 10, path: "笔记/release.md" },
      { kind: "index_missing_file", line: 11, path: "缺失说明.md" },
      { kind: "index_missing_file", line: 12, path: "notes/a.md" },
      { kind: "index_missing_file", line: 12, path: "notes/b.md" },
      { kind: "index_multi_file", line: 12, count: 2 },
      { kind: "index_missing_file", line: 13, path: "notes/缺失文档.md" },
      { kind: "index_missing_file", line: 13, path: "notes/排错.md" },
      { kind: "index_multi_file", line: 13, count: 2 },
    ]);

    const nullTreeAudit = auditMemory({
      owner: "pm",
      resident: [
        "- [index] 改本地脚本前见notes/zh-ref.md",
        "- [index] 仅在发版前读release.md",
        "- [index] 仅在排查时读notes/缺失文档.md（常规不读）",
      ].join("\n"),
      tree: null,
      today: TODAY,
    });
    expect(nullTreeAudit.findings).toEqual([]);
  });

  it("skips delimited non-local paths with spaces without truncating tails while preserving spaced local memory paths", () => {
    const tree: MemoryTreeItem[] = [
      { path: "notes/space name.md", bytes: 128, isDir: false },
    ];
    const resident = [
      "- [index] Read `/tmp/my folder/a.md` only when debugging local scripts.",
      "- [index] Read `~/my notes/a.md` only when checking home config.",
      "- [index] Read `../my dir/a.md` only when comparing parent repo.",
      "- [index] Read `C:\\My Docs\\a.md` only when testing Windows paths.",
      "- [index] Read `C:/My Docs/a.md` only when testing Windows slash paths.",
      "- [index] Read `skill:my guide.md` only when styling UI.",
      '- [index] Read "/tmp/my folder/a.md" only when debugging quoted paths.',
      "- [index] Read <~/my notes/a.md> only when debugging angle paths.",
      "- [index] Read [parent](../my dir/a.md) only when debugging markdown links.",
      "- [index] Read [win](C:\\My Docs\\a.md) only when debugging Windows links.",
      "- [index] Read [skill](skill:my guide.md) only when checking skill docs.",
      "- [index] Read `notes/my dir/*.md` only when scanning globs.",
      "- [index] Read `https://example.com/my path/a.md` only when reading specs.",
      "- [index] Read `notes/space name.md` only when editing spaces.",
      "- [index] Read `notes/missing space.md` only when editing spaces.",
    ].join("\n");

    const audit = auditMemory({ owner: "pm", resident, tree, today: TODAY });
    expect(audit.findings).toEqual([
      { kind: "index_missing_file", line: 15, path: "notes/missing space.md" },
    ]);
  });

  it("ignores common repo config filenames in bare/backticked triggers unless present in tree or explicitly local", () => {
    const tree: MemoryTreeItem[] = [
      { path: "guide.md", bytes: 128, isDir: false },
    ];
    const clean = [
      "- [index] Read guide.md only when editing package.json (skip for routine edits).",
      "- [index] Read guide.md only when editing `package.json` or `tsconfig.json`.",
      "- [index] 仅在改 Cargo.toml 或 pnpm-lock.yaml 时读 guide.md（日常不读）",
      "- [index] Read guide.md only when updating apps/windows/Cargo.toml or tsconfig.app.json.",
      "- [index] Read guide.md only when changing pyproject.toml or docker-compose.yml.",
    ].join("\n");
    expect(auditMemory({ owner: "pm", resident: clean, tree, today: TODAY }).findings).toEqual([]);

    const explicitMissing = [
      "- [index] Read ./package.json only when checking local memory copy.",
      "- [index] Read [pkg](package.json) only when checking local memory copy.",
    ].join("\n");
    expect(auditMemory({ owner: "pm", resident: explicitMissing, tree, today: TODAY }).findings).toEqual([
      { kind: "index_missing_file", line: 1, path: "package.json" },
      { kind: "index_missing_file", line: 2, path: "package.json" },
      { kind: "file_not_indexed", path: "guide.md" },
    ]);

    const treeWithPkg: MemoryTreeItem[] = [
      { path: "guide.md", bytes: 128, isDir: false },
      { path: "package.json", bytes: 64, isDir: false },
    ];
    expect(
      auditMemory({
        owner: "pm",
        resident: "- [index] Read guide.md and package.json only when updating deps.",
        tree: treeWithPkg,
        today: TODAY,
      }).findings,
    ).toEqual([{ kind: "index_multi_file", line: 1, count: 2 }]);
  });
});

describe("agentMemoryWriteVerdict", () => {
  it("allows a shorter write keeping old blocking entries and loose lines verbatim, but rejects any new blocking entry or loose line", () => {
    const oldBadEntry1 = "- [feedback] Old untagged preference one with extra context";
    const oldBadEntry2 = "- [project] Old untagged project status that can be deleted";
    const oldLoose = "Legacy stray paragraph kept temporarily during cleanup.";
    const previous = [oldBadEntry1, oldBadEntry2, "", oldLoose].join("\n");

    const shrinkKeepOld = [oldBadEntry1, "", oldLoose].join("\n");
    expect(agentMemoryWriteVerdict(previous, shrinkKeepOld, TODAY)).toEqual({ ok: true });

    const shrinkWithNewBadEntry = [oldBadEntry1, "- [feedback] Brand new untagged entry"].join("\n");
    expect(utf8Bytes(shrinkWithNewBadEntry)).toBeLessThan(utf8Bytes(previous));
    expect(agentMemoryWriteVerdict(previous, shrinkWithNewBadEntry, TODAY).ok).toBe(false);

    const shrinkWithNewLooseLine = [oldBadEntry1, "", "New stray line."].join("\n");
    expect(utf8Bytes(shrinkWithNewLooseLine)).toBeLessThan(utf8Bytes(previous));
    expect(agentMemoryWriteVerdict(previous, shrinkWithNewLooseLine, TODAY).ok).toBe(false);

    const shrinkWithLongHeading = [oldBadEntry1, `# ${"h".repeat(MEMORY_HEADING_MAX_BYTES + 10)}`].join("\n");
    expect(utf8Bytes(shrinkWithLongHeading)).toBeLessThan(utf8Bytes(previous));
    expect(agentMemoryWriteVerdict(previous, shrinkWithLongHeading, TODAY).ok).toBe(false);

    const growLegacyWithCompliant = [oldBadEntry1, oldBadEntry2, "", oldLoose, "- [rule] New rule"].join("\n");
    expect(agentMemoryWriteVerdict(previous, growLegacyWithCompliant, TODAY).ok).toBe(false);
  });

  it("rejects duplicating an existing blocking entry even when total length shrinks", () => {
    const shortBad = "- [feedback] Short legacy rule";
    const hugeBad = `- [feedback] ${"x".repeat(400)}`;
    const previous = [shortBad, hugeBad].join("\n");
    const duped = [shortBad, shortBad].join("\n");
    expect(utf8Bytes(duped)).toBeLessThan(utf8Bytes(previous));
    expect(agentMemoryWriteVerdict(previous, duped, TODAY).ok).toBe(false);
  });

  it("rejects a 13 KB legacy fixture on initial write and accepts shrinking to compliant over three writes", () => {
    const legacyEntries: string[] = [];
    for (let i = 1; i <= 14; i++) {
      legacyEntries.push(
        `- [feedback] Rule ${i}: always inspect root cause before patching.\n  **Why:** ${"historical incident context ".repeat(30).trim()}`,
      );
    }
    for (let i = 15; i <= 26; i++) {
      const kind = i <= 20 ? "project" : i <= 24 ? "user" : "reference";
      legacyEntries.push(`- [${kind}] Legacy note ${i}: short summary of old workflow preference.`);
    }
    legacyEntries.push("- [until 2026-11-28] Temporary freeze for demo.");
    const legacy13kb = legacyEntries.join("\n");
    expect(utf8Bytes(legacy13kb)).toBeGreaterThan(12 * 1024);

    const initialReject = agentMemoryWriteVerdict("", legacy13kb, TODAY);
    expect(initialReject.ok).toBe(false);
    if (!initialReject.ok) {
      const kinds = new Set(initialReject.findings.map((f) => f.kind));
      expect(kinds.has("resident_over_budget")).toBe(true);
      expect(kinds.has("entry_too_long")).toBe(true);
      expect(kinds.has("entry_untagged")).toBe(true);
      expect(kinds.has("until_expired")).toBe(true);
    }

    const write1 = legacyEntries.slice(7).join("\n");
    expect(utf8Bytes(write1)).toBeGreaterThan(MEMORY_RESIDENT_MAX_BYTES);
    expect(agentMemoryWriteVerdict(legacy13kb, write1, TODAY)).toEqual({ ok: true });

    const write2 = [
      ...legacyEntries.slice(14, 20),
      "- [rule] Inspect root causes before patching.",
      "- [index] history.md: read when checking past incidents.",
    ].join("\n");
    expect(utf8Bytes(write2)).toBeLessThan(utf8Bytes(write1));
    expect(agentMemoryWriteVerdict(write1, write2, TODAY)).toEqual({ ok: true });

    const write3 = [
      "- [rule] Inspect root causes before patching.",
      "- [rule] Keep responses short and direct.",
      "- [until 2026-12-20] Demo freeze stays in effect.",
      "- [index] history.md: read when checking past incidents.",
    ].join("\n");
    expect(agentMemoryWriteVerdict(write2, write3, TODAY)).toEqual({ ok: true });
    expect(auditMemory({ owner: "pm", resident: write3, tree: null, today: TODAY }).findings).toEqual([]);
  });
});

describe("formatMemoryFindings", () => {
  const allFindings: readonly MemoryFinding[] = [
    { kind: "resident_over_budget", bytes: 13_238, limit: MEMORY_RESIDENT_MAX_BYTES },
    { kind: "loose_text", line: 3, bytes: 762 },
    { kind: "entry_too_long", line: 6, bytes: 1_626, limit: MEMORY_ENTRY_MAX_BYTES },
    { kind: "entry_untagged", line: 22 },
    { kind: "until_bad_date", line: 8, raw: "2026-02-30" },
    { kind: "until_too_far", line: 9, day: parseLocalDay("2027-02-01")!, limit: MEMORY_UNTIL_MAX_DAYS },
    { kind: "until_expired", line: 10, day: parseLocalDay("2026-11-28")! },
    { kind: "index_missing_file", line: 11, path: "notes/missing.md" },
    { kind: "index_multi_file", line: 12, count: 3 },
    { kind: "index_vague_trigger", line: 13 },
    { kind: "file_not_indexed", path: "notes/a/b.md" },
    { kind: "file_too_large", path: "notes/big.md", bytes: 92_160, limit: MEMORY_FILE_MAX_BYTES },
    { kind: "tree_over_budget", bytes: 1_200_000, limit: MEMORY_PM_TREE_MAX_BYTES },
    { kind: "tree_over_count", count: 55, limit: MEMORY_MAX_FILES },
    { kind: "shared_file_drift", path: "ui-style.md", reason: "diverged", owners: ["PM", "frontend"], bytes: 4_096 },
  ];

  it("formats every finding kind in Chinese and English with loose_text advice and legacy tag mapping", () => {
    expect(allFindings.map((f) => f.kind).sort()).toEqual(Object.keys(MEMORY_RULES).sort());

    const zh = formatMemoryFindings(allFindings, "zh");
    expect(zh.split("\n")).toHaveLength(allFindings.length);
    expect(zh).toContain("12.9 KB");
    expect(zh).toContain("精简结论");
    expect(zh).toContain("仅在<具体场景>时读");
    expect(zh).toContain("第 3 行");
    expect(zh).toContain("并入上面条目");
    expect(zh).toContain("[index]");
    expect(zh).toContain("notes/missing.md");
    expect(zh).toContain("1 文件 1 条目");
    expect(zh).toContain("触发条件过短或过于宽泛");
    expect(zh).toContain("[user] 和 [feedback] 改 [rule]");
    expect(zh).toContain("[reference] 改 [index]");
    expect(zh).toContain("[project] 改 [until YYYY-MM-DD] 或 [rule]");
    expect(zh).not.toContain("\u2014");
    expect(zh).not.toContain("\u00b7");

    const en = formatMemoryFindings(allFindings, "en");
    expect(en.split("\n")).toHaveLength(allFindings.length);
    expect(en).toContain("12.9 KB");
    expect(en).toContain("keep only conclusions");
    expect(en).toContain("Read <file> only when");
    expect(en).toContain("Line 3");
    expect(en).toContain("merge it into the entry above");
    expect(en).toContain("[index]");
    expect(en).toContain("notes/missing.md");
    expect(en).toContain("one file per entry");
    expect(en).toContain("too short or vague");
    expect(en).toContain("[user] and [feedback] -> [rule]");
    expect(en).toContain("[reference] -> [index]");
    expect(en).toContain("[project] -> [until YYYY-MM-DD] or [rule]");
    expect(en).not.toContain("\u2014");
    expect(en).not.toContain("\u00b7");

    const rejected = formatMemoryWriteRejection(allFindings.slice(0, 2), "zh");
    expect(rejected).toContain("记忆没有保存");
    expect(rejected).toContain("只要全文比原来短");
  });

  it("groups findings in MEMORY_RULES order while preserving intra-group order", () => {
    expect(groupMemoryFindings([])).toEqual([]);
    const mixed: readonly MemoryFinding[] = [
      { kind: "file_not_indexed", path: "a.md" },
      { kind: "entry_untagged", line: 4 },
      { kind: "loose_text", line: 2, bytes: 40 },
      { kind: "entry_untagged", line: 9 },
      { kind: "resident_over_budget", bytes: 9_000, limit: MEMORY_RESIDENT_MAX_BYTES },
      { kind: "file_not_indexed", path: "b.md" },
    ];
    const groups = groupMemoryFindings(mixed);
    expect(groups.map((g) => g.kind)).toEqual([
      "resident_over_budget",
      "loose_text",
      "entry_untagged",
      "file_not_indexed",
    ]);
    expect(groups.map((g) => g.blocksAgentWrite)).toEqual([true, true, true, false]);
    expect(groups[2]!.findings).toEqual([
      { kind: "entry_untagged", line: 4 },
      { kind: "entry_untagged", line: 9 },
    ]);
    expect(groups[3]!.findings).toEqual([
      { kind: "file_not_indexed", path: "a.md" },
      { kind: "file_not_indexed", path: "b.md" },
    ]);
  });

  it("deduplicates guidance per kind and caps CLI items per kind so 400+ findings stay compact", () => {
    const longUntagged = Array.from({ length: 150 }, (_, i) => `- untagged long rule ${i + 1}: ${"detail ".repeat(55)}`);
    const loose = Array.from({ length: 50 }, (_, i) => `\nLoose paragraph ${i + 1} outside an entry.`);
    const resident = [...longUntagged, ...loose].join("\n");
    const tree: MemoryTreeItem[] = Array.from({ length: 50 }, (_, i) => ({
      path: `notes/orphan-${String(i + 1).padStart(2, "0")}.md`,
      bytes: 128,
      isDir: false,
    }));
    const audit = auditMemory({ owner: "pm", resident, tree, today: TODAY });
    expect(audit.findings.length).toBeGreaterThanOrEqual(400);

    const zh = formatMemoryFindings(audit.findings, "zh");
    expect(utf8Bytes(zh)).toBeLessThan(3_000);
    expect(zh.split("\n").length).toBeLessThanOrEqual(12);
    expect(zh).toContain(`前 ${MEMORY_FINDING_CLI_ITEMS_PER_KIND} 项：`);
    expect(zh).toContain("其余 145 项已折叠，共 150 项");
    expect(zh).toContain("其余 45 项已折叠，共 50 项");
    expect(zh.match(/旧标记映射/g)).toHaveLength(1);
    expect(zh).not.toContain("\u00b7");

    const en = formatMemoryFindings(audit.findings, "en");
    expect(utf8Bytes(en)).toBeLessThan(3_000);
    expect(en).toContain(`First ${MEMORY_FINDING_CLI_ITEMS_PER_KIND}:`);
    expect(en).toContain("145 more folded, 150 total");
    expect(en.match(/legacy mapping/g)).toHaveLength(1);

    const small: readonly MemoryFinding[] = [
      { kind: "entry_untagged", line: 2 },
      { kind: "entry_untagged", line: 5 },
    ];
    const smallZh = formatMemoryFindings(small, "zh");
    expect(smallZh).toContain("缺少开头标记（2 处）");
    expect(smallZh).toContain("涉及：第 2 行、第 5 行");
    expect(smallZh).not.toContain("已折叠");

    const cappedOne = formatMemoryFindings(small, "en", { maxItemsPerKind: 1 });
    expect(cappedOne).toContain("First 1: Line 2 (1 more folded, 2 total)");

    const groupedIndexFindings: readonly MemoryFinding[] = [
      { kind: "index_missing_file", line: 1, path: "a.md" },
      { kind: "index_missing_file", line: 2, path: "b.md" },
      { kind: "index_multi_file", line: 3, count: 2 },
      { kind: "index_multi_file", line: 4, count: 3 },
      { kind: "index_vague_trigger", line: 5 },
      { kind: "index_vague_trigger", line: 6 },
    ];
    const groupedZh = formatMemoryFindings(groupedIndexFindings, "zh");
    expect(groupedZh).toContain("失效索引路径（2 处）");
    expect(groupedZh).toContain("单条索引多个文件（2 处）");
    expect(groupedZh).toContain("[index] 触发条件过短或宽泛（2 处）");
    expect(groupedZh).not.toContain("\u2014");
    expect(groupedZh).not.toContain("\u00b7");

    const groupedEn = formatMemoryFindings(groupedIndexFindings, "en");
    expect(groupedEn).toContain("Broken [index] links (2)");
    expect(groupedEn).toContain("[index] entries listing multiple files (2)");
    expect(groupedEn).toContain("Vague [index] triggers (2)");
    expect(groupedEn).not.toContain("\u2014");
    expect(groupedEn).not.toContain("\u00b7");
  });
});
