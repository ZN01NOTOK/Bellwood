import { describe, expect, it } from "vitest";
import { extractReportPrUrl } from "./markdown.ts";

const PR = "https://github.com/a/b/pull/838";
const WIDE = "https://git.example/team，demo/repo/pull/838";

describe("the pull request address in a report", () => {
  it.each([
    PR,
    `${PR}，分支 hub/88`,
    `${PR}。`,
    `已开（${PR}）`,
    `《${PR}》`,
    `${PR}：已开`,
    `${PR}……`,
    `${PR}, branch`,
    `${PR}.`,
    `(${PR})`,
    `[${PR}]`,
    `【${PR}】`,
    `"${PR}"`,
    `**${PR}**`,
    `\`${PR}\``,
    `#838 ${PR} 等 CI`,
    `PR #838（${PR}）。`,
    `[PR](${PR})`,
    `[#838](${PR})，已开`,
  ])("reads %s", (text) => {
    expect(extractReportPrUrl(text)).toBe(PR);
  });

  it.each([`[PR](${WIDE})`, `[PR](<${WIDE}>)，已开`, `<${WIDE}>`, `见 <${WIDE}>，已开`])("keeps the whole explicit address in %s", (text) => {
    expect(extractReportPrUrl(text)).toBe(WIDE);
  });

  it("keeps underscores and stars in the path", () => {
    expect(extractReportPrUrl("已开，https://git.example/a/__b__/*c*/pull/8，**等审**")).toBe("https://git.example/a/__b__/*c*/pull/8");
  });

  it.each([null, undefined, "", "等审", "[报告](/tmp/a.md)", "a@example.com"])("finds none in %s", (text) => {
    expect(extractReportPrUrl(text)).toBeNull();
  });
});
