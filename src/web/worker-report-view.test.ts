import { describe, expect, it } from "vitest";
import { fullReportOf, leanReportOf } from "./worker-report-view.ts";

const FULL_REPORT = `这里是一段开场白。

=== 汇报 ===
状态: 做完了
摘要: Rewrote Info tab and Worker detail header to match the work panel spec.
PR: https://github.com/example/bellwood/pull/441
提交: a1b2c3d4
测试: pnpm typecheck 和 vitest 全部通过
偏离: 无
交棒: 下一步可以直接删掉旧侧栏组件。
文件: [preview](/tmp/preview.png)
问题: 无
=== 汇报结束 ===`;

const SLIM_REPORT_WITH_BODY = `Changed \`src/shared/worker.ts\` and added regression tests.

- Dropped legacy fields from the report prompt
- Kept backward-compatible parsing

=== 汇报 ===
状态: 做完了
摘要: Slimmed the Worker report format and added parser fallback.
PR: https://github.com/example/bellwood/pull/512
=== 汇报结束 ===`;

describe("leanReportOf", () => {
  it("returns null for text that is not a formatted Worker report", () => {
    expect(leanReportOf("Just a normal assistant reply.")).toBeNull();
    expect(leanReportOf("=== 汇报 ===\n状态: 做完了\n=== 汇报结束 ===")).toBeNull();
  });

  it("keeps summary and distinct body while dropping status, commit, PR, tests, and deviation", () => {
    const report = leanReportOf(SLIM_REPORT_WITH_BODY);
    expect(report).toEqual({
      summary: "Slimmed the Worker report format and added parser fallback.",
      body: "Changed `src/shared/worker.ts` and added regression tests.\n\n- Dropped legacy fields from the report prompt\n- Kept backward-compatible parsing",
      question: null,
    });
    expect(JSON.stringify(report)).not.toContain("pull/512");
  });

  it("falls back to legacy handoff in body on historical rows while dropping commit, PR, and tests", () => {
    const report = leanReportOf(FULL_REPORT);
    expect(report).toEqual({
      summary: "Rewrote Info tab and Worker detail header to match the work panel spec.",
      body: "这里是一段开场白。\n\n下一步可以直接删掉旧侧栏组件。",
      question: null,
    });
    expect(JSON.stringify(report)).not.toContain("a1b2c3d4");
    expect(JSON.stringify(report)).not.toContain("pull/441");
    expect(JSON.stringify(report)).not.toContain("测试");
  });

  it("returns body: null when prose is empty or identical to summary modulo whitespace", () => {
    const noProse = `=== 汇报 ===
状态: 做完了
摘要: Done.
=== 汇报结束 ===`;
    expect(leanReportOf(noProse)).toEqual({
      summary: "Done.",
      body: null,
      question: null,
    });

    const duplicated = `  Finished   updating\n  the parser.

=== 汇报 ===
状态: 做完了
摘要: Finished updating the parser.
=== 汇报结束 ===`;
    expect(leanReportOf(duplicated)).toEqual({
      summary: "Finished updating the parser.",
      body: null,
      question: null,
    });
  });

  it("keeps the question as one line and returns null when it says there is none", () => {
    const withQuestion = `=== 汇报 ===
状态: 有问题
摘要: Need a decision on the narrow breakpoint.
问题: Should the phone tier use a full page
  or a bottom sheet?
=== 汇报结束 ===`;
    expect(leanReportOf(withQuestion)).toEqual({
      summary: "Need a decision on the narrow breakpoint.",
      body: null,
      question: "Should the phone tier use a full page or a bottom sheet?",
    });

    const withNone = `=== 汇报 ===
状态: 做完了
摘要: Done.
问题: 无（没有需要确认的）
=== 汇报结束 ===`;
    expect(leanReportOf(withNone)?.question).toBeNull();
  });

  it("returns the same object for the same text", () => {
    const first = leanReportOf(FULL_REPORT);
    const second = leanReportOf(FULL_REPORT);
    expect(first).not.toBeNull();
    expect(first).toBe(second);
  });
});

describe("fullReportOf", () => {
  it.each(["https://github.com/a/b/pull/838，分支 hub/88", "已开（https://github.com/a/b/pull/838）", "[#838](https://github.com/a/b/pull/838)，已开"])("reads only the address of the pull request from %s", (pr) => {
    expect(fullReportOf(`=== 汇报 ===\n状态: 做完了\n摘要: Done\nPR: ${pr}\n=== 汇报结束 ===`)?.pr).toBe("https://github.com/a/b/pull/838");
  });
});
