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

  it.each([
    [`[#838][r]\n\n[r]: ${PR}`, PR],
    [`[r]\n\n[r]: <${WIDE}>`, WIDE],
    [`[r]\n\n[r]: ${WIDE}`, WIDE],
    [`![x][r]\n\n[r]: ${PR}`, PR],
    [`[r]: ${PR}`, PR],
    [`[r]: ${PR}，已开`, PR],
    [`[unused]: https://other.example/1\n\n已开 ${PR}`, PR],
    [`[#838][r] 见 https://other.example/2\n\n[unused]: https://other.example/1\n[r]: ${PR}`, PR],
    [`https://other.example/2 见 [#838][r]\n\n[r]: ${PR}`, "https://other.example/2"],
    [`[报告][f] [#838][r]\n\n[f]: /tmp/a.md\n[r]: ${PR}`, PR],
    [`[#838][r]\n\n[r]: ${PR}\n[r]: https://other.example/1`, PR],
  ])("follows references in %j", (text, expected) => {
    expect(extractReportPrUrl(text)).toBe(expected);
  });
});

/** The matcher this function replaced: whatever it could read must stay readable. */
function replacedMatcher(pr: string): string | null {
  const match = /https?:\/\/[^\s<>)"'）\]】]+/iu.exec(pr.trim());
  if (match === null) return null;
  const url = match[0].replace(/[.,;。，；!！?？]+$/u, "");
  return /^https?:\/\/\S+$/iu.test(url) ? url : null;
}

describe("every address form the replaced matcher could read", () => {
  const forms: Record<string, string> = {
    bare: PR,
    "bare without a domain dot": "http://localhost:3000/pr/8",
    inline: `[#838](${PR})`,
    "inline with a title": `[#838](${PR} "title")`,
    reference: `[#838][r]\n\n[r]: ${PR}\n`,
    "reference on the next line": `[#838][r]\n[r]: ${PR}`,
    "undefined reference": `[#838][x] ${PR}`,
    "definition only": `[r]: ${PR}`,
    "angle brackets": `<${PR}>`,
    backticks: `\`${PR}\``,
    "fenced code": `~~~\n${PR}\n~~~`,
    bold: `**${PR}**`,
    image: `![x](${PR})`,
    "unclosed parenthesis": `[#838](${PR}`,
    "unclosed bracket": `[#838 ${PR}`,
    "HTML link": `<a href="${PR}">#838</a>`,
    "HTML link showing its address": `<a href="${PR}">${PR}</a>`,
    "HTML block": `<div>\n**${PR}**\n</div>`,
    table: `| PR | CI |\n| --- | --- |\n| ${PR} | ok |`,
    list: `- ${PR}\n- done`,
    "none with a note": `无（见 ${PR}）`,
  };
  const around = (form: string) => [form, `已开，${form}`, `${form}，等审`, `（${form}）`, `“${form}”。`, `见：\n\n${form}\n\n。`];

  it.each(Object.entries(forms).flatMap(([name, form]) => around(form).map((text) => [name, text] as const)))("%s: %j", (_name, text) => {
    const before = replacedMatcher(text);
    expect(before).not.toBeNull();
    // Only a full-width tail and the wrapping marks may go.
    expect(extractReportPrUrl(text)).toBe(before!.replace(/[，。”].*$/u, "").replace(/[`*]+$/u, ""));
  });
});
