import { describe, expect, it } from "vitest";
import { utf8Bytes } from "./domain.ts";
import { PM_MEMORY_CORE_BUDGET_BYTES, PM_MEMORY_ENTRY_MAX_BYTES, PM_MEMORY_PROJECT_TTL_DAYS } from "./limits.ts";
import {
  checkPmMemoryWrite,
  expiredPmMemoryEntries,
  isPmMemoryEntryExpired,
  parsePmMemoryEntries,
  pmMemoryUsage,
  type PmMemoryEntry,
} from "./pm-memory-budget.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const day = (offsetDays: number) => new Date(NOW + offsetDays * DAY_MS).toISOString().slice(0, 10);

const narrativeFeedback = (topic: string) =>
  `- [feedback] ${topic}（2026-11-28 深刻纠正，2026-11-30 再次纠正）：**为什么：**${"上次没先读懂子系统就出方案，被用户点破后整份重写，浪费一整轮评审。".repeat(12)}**怎么用：**${"派活前先读资料、再写方案、最后自检一遍。".repeat(12)}`;

/** Same shape as the field case: narrative feedback notes, finished project notes, a superseded decision. */
function bloatedPersona(): string {
  return [
    "- [user] The user co-maintains the product and wants root-cause fixes.",
    "- [feedback] Discuss first; ask before writing code.",
    narrativeFeedback("派活写提示词不举例子"),
    narrativeFeedback("审方案敢于推翻"),
    narrativeFeedback("产品反馈每轮都要核实"),
    narrativeFeedback("先走完整流程"),
    narrativeFeedback("严格区分产品代码和内部交付"),
    narrativeFeedback("不把用户随口的例子写死"),
    narrativeFeedback("运行摩擦不能麻木"),
    narrativeFeedback("各步骤精准挂载外接能力"),
    `- [project ${day(-2)}] v0.5.0 released; upgrade fixture PR still pending.`,
    `- [project ${day(-1)}] Contest first-round review submitted and archived.`,
    `- [project ${day(-1)}] Model choice: only one vendor has quota until next week.`,
    "- [reference] Ops handbook: ops-reference.md in the memory directory.",
  ].join("\n");
}

describe("parsePmMemoryEntries", () => {
  it("reads typed, dated, untyped, prose, nested, and CRLF entries without throwing", () => {
    const text = [
      "# 性格设定",
      "",
      "Speak plainly.",
      "- [user] 用户是共同维护者。",
      `- [project ${day(-3)}] Release train is frozen`,
      "  - sub-point that belongs to the release note",
      "- [project 2026-13-45] malformed date",
      "- [todo] unknown tag",
      "- plain bullet",
    ].join("\r\n");
    const entries = parsePmMemoryEntries(text);
    expect(entries.map((e) => [e.line, e.type, e.date])).toEqual([
      [3, null, null],
      [4, "user", null],
      [5, "project", day(-3)],
      [7, "project", null],
      [8, null, null],
      [9, null, null],
    ]);
    expect(entries[2]!.text).toBe(`- [project ${day(-3)}] Release train is frozen\n  - sub-point that belongs to the release note`);
    expect(entries.every((e) => !e.text.includes("\r"))).toBe(true);
    expect(entries[1]!.bytes).toBe(utf8Bytes("- [user] 用户是共同维护者。"));
  });

  it("returns no entries for empty or heading-only text", () => {
    expect(parsePmMemoryEntries("")).toEqual([]);
    expect(parsePmMemoryEntries("# Persona\n\n")).toEqual([]);
  });
});

describe("pmMemoryUsage", () => {
  it("measures every language in UTF-8 bytes against one budget", () => {
    const english = `- [user] ${"a".repeat(299)}`;
    const chinese = `- [user] ${"记".repeat(100)}`;
    const en = pmMemoryUsage(english);
    const zh = pmMemoryUsage(chinese);
    expect(en).toEqual({ bytes: utf8Bytes(english), budgetBytes: PM_MEMORY_CORE_BUDGET_BYTES, entries: 1 });
    expect(zh.bytes).toBe(en.bytes);
    expect(zh.budgetBytes).toBe(PM_MEMORY_CORE_BUDGET_BYTES);
  });

  it("counts the field-shaped persona as over the budget", () => {
    const usage = pmMemoryUsage(bloatedPersona());
    expect(usage.bytes).toBeGreaterThan(PM_MEMORY_CORE_BUDGET_BYTES);
    expect(usage.entries).toBe(14);
  });
});

describe("checkPmMemoryWrite", () => {
  const small = "- [user] The user co-maintains the product.\n- [feedback] Ask before writing code.";

  it("S1: refuses growth past the budget", () => {
    const before = `${small}\n${Array.from({ length: 23 }, (_, i) => `- [feedback] rule ${i} ${"x".repeat(400)}`).join("\n")}`;
    const after = `${before}\n- [feedback] one more rule ${"y".repeat(700)}`;
    expect(utf8Bytes(after)).toBeGreaterThan(PM_MEMORY_CORE_BUDGET_BYTES);
    expect(checkPmMemoryWrite(before, after)).toContainEqual({
      kind: "over_budget", bytes: utf8Bytes(after), budgetBytes: PM_MEMORY_CORE_BUDGET_BYTES,
    });
  });

  it("S2: refuses one new note over the per-note limit and names its line", () => {
    const longNote = narrativeFeedback("新的一条长纠正");
    expect(utf8Bytes(longNote)).toBeGreaterThan(PM_MEMORY_ENTRY_MAX_BYTES);
    const problems = checkPmMemoryWrite(small, `${small}\n${longNote}`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ kind: "entry_too_long", line: 3, bytes: utf8Bytes(longNote), maxBytes: PM_MEMORY_ENTRY_MAX_BYTES });
  });

  it("S3: accepts a shrinking edit of an over-budget legacy persona, keeping untouched long notes", () => {
    const before = bloatedPersona();
    const lines = before.split("\n");
    const after = lines.filter((_, i) => i !== 2 && i !== 3 && i !== 10 && i !== 11).join("\n");
    expect(utf8Bytes(after)).toBeLessThan(utf8Bytes(before));
    expect(utf8Bytes(after)).toBeGreaterThan(PM_MEMORY_CORE_BUDGET_BYTES);
    expect(checkPmMemoryWrite(before, after)).toEqual([]);
  });

  it("S5: refuses a new or changed project note without a date and accepts a dated one", () => {
    expect(checkPmMemoryWrite(small, `${small}\n- [project] Release is frozen`)).toEqual([
      { kind: "project_undated", line: 3, head: expect.stringContaining("Release is frozen") },
    ]);
    expect(checkPmMemoryWrite(small, `${small}\n- [project ${day(0)}] Release is frozen`)).toEqual([]);
  });

  it("keeps legacy undated project notes writable when they are unchanged", () => {
    const before = `${small}\n- [project] Legacy status line`;
    expect(checkPmMemoryWrite(before, `${before}\n- [reference] Handbook: ops.md`)).toEqual([]);
  });

  it("treats a line-ending-only difference as unchanged", () => {
    const longNote = narrativeFeedback("旧的长纠正");
    const before = `${small}\n${longNote}`;
    expect(checkPmMemoryWrite(before, before.replaceAll("\n", "\r\n"))).toEqual([]);
  });
});

describe("dated project note expiry", () => {
  const entryOf = (text: string): PmMemoryEntry => parsePmMemoryEntries(text)[0]!;

  it("S4: a project note expires PM_MEMORY_PROJECT_TTL_DAYS after its date", () => {
    expect(isPmMemoryEntryExpired(entryOf(`- [project ${day(-PM_MEMORY_PROJECT_TTL_DAYS - 1)}] old status`), NOW)).toBe(true);
    expect(isPmMemoryEntryExpired(entryOf(`- [project ${day(-PM_MEMORY_PROJECT_TTL_DAYS + 1)}] fresh status`), NOW)).toBe(false);
  });

  it("never expires other types, undated notes, or malformed dates", () => {
    expect(isPmMemoryEntryExpired(entryOf("- [feedback 2025-01-01] old rule"), NOW)).toBe(false);
    expect(isPmMemoryEntryExpired(entryOf("- [project] undated status"), NOW)).toBe(false);
    expect(isPmMemoryEntryExpired(entryOf("- [project 2026-02-30] impossible date"), NOW)).toBe(false);
  });

  it("lists expired notes in source order", () => {
    const text = [
      `- [project ${day(-30)}] first`,
      "- [user] keeps loading",
      `- [project ${day(-1)}] still fresh`,
      `- [project ${day(-20)}] second`,
    ].join("\n");
    expect(expiredPmMemoryEntries(text, NOW).map((e) => e.line)).toEqual([1, 4]);
  });
});
