import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";
import { remarkBareUrls } from "./bare-url.ts";
import { linkNodesOf, type MdNode } from "./sent-files.ts";
import { extractReportPrUrl } from "./worker.ts";

const fixed = unified().use(remarkParse).use(remarkGfm).use(remarkBareUrls);
const plain = unified().use(remarkParse).use(remarkGfm);
const PR = "https://github.com/a/b/pull/838";

const urls = (text: string, parser: typeof plain = fixed) => linkNodesOf(parser.parse(text) as MdNode).map((node) => node.url);
const textOf = (node: MdNode): string => node.value ?? (node.children ?? []).map(textOf).join("");

describe("bare addresses in Markdown", () => {
  it.each([
    [`地址 ${PR}，分支 hub/88`, [PR]],
    [`见 ${PR}。然后`, [PR]],
    [`见 ${PR}。`, [PR]],
    [`（${PR}）已开`, [PR]],
    [`${PR}、https://x.com/1`, [PR, "https://x.com/1"]],
    [`${PR}，https://x.com/1；https://y.com。完`, [PR, "https://x.com/1", "https://y.com"]],
    [`看 https://x.com/a?b=1&c=2#d-e，然后`, ["https://x.com/a?b=1&c=2#d-e"]],
    [`看 https://x.com，然后`, ["https://x.com"]],
    ["https://，后", []],
    [`看 ${PR}.，然后`, [PR]],
    [`看 https://x.com/a_(b)，然后`, ["https://x.com/a_(b)"]],
    [`看 www.a.com/1，www.b.com/2、www.c.com。`, ["http://www.a.com/1", "http://www.b.com/2", "http://www.c.com"]],
    [`[见 https://x.com/1，和 https://x.com/2。`, ["https://x.com/1", "https://x.com/2"]],
  ])("stops at the punctuation in %s", (text, expected) => {
    const tree = fixed.parse(text) as MdNode;
    expect(linkNodesOf(tree).map((node) => node.url)).toEqual(expected);
    expect(textOf(tree)).toBe(text);
  });

  it.each([..."，。、；：！？（）【】《》〈〉「」『』〔〕“”‘’…—～"])("stops at %s", (mark) => {
    expect(urls(`看 ${PR}${mark}后面`)).toEqual([PR]);
  });

  it("reads the Markdown after the punctuation", () => {
    const tree = fixed.parse(`**看 ${PR}，重点**，再看 ${PR}，[报告](/tmp/a.md)和\`https://x.com，码\``) as MdNode;
    const kinds = tree.children![0]!.children!.map((node) => node.type);
    expect(kinds).toEqual(["strong", "text", "link", "text", "link", "text", "inlineCode"]);
    expect(linkNodesOf(tree).map((node) => node.url)).toEqual([PR, PR, "/tmp/a.md"]);
  });

  it.each([
    "https://zh.wikipedia.org/wiki/中文 页",
    "https://zh.wikipedia.org/wiki/卡尔·马克思 页",
    "https://en.wikipedia.org/wiki/Michelson–Morley_experiment page",
    `[文字，一](https://x.com/a，b)`,
    `[https://x.com/a，b](https://x.com/a，b)`,
    `[https://x.com/a，b][r]\n\n[r]: https://x.com/a，b`,
    `<https://x.com/a，b>`,
    `\`https://x.com/a，b\``,
    "```\nhttps://x.com/a，b\n```",
    "邮件 a.b@example.com，谢谢",
    "（a@example.com）、b@example.com",
    `${PR}, branch`,
    `(${PR}). Then "${PR}"!`,
    `https://x.com/a,b;c:d and www.x.com/a?b.`,
    "http",
    "https:/",
    "https://",
    "www.",
  ])("leaves %s as it was", (text) => {
    expect(fixed.parse(text)).toEqual(plain.parse(text));
  });

  it("never links past the punctuation while a reply is still arriving", () => {
    const text = `见 ${PR}，然后 www.x.com/1。完`;
    for (let end = 1; end <= text.length; end++) {
      const part = text.slice(0, end);
      expect(textOf(fixed.parse(part) as MdNode)).toBe(part.trimEnd());
      for (const url of urls(part)) expect(url).not.toMatch(/[，。]/u);
    }
  });
});

describe("the pull request address in a report", () => {
  it.each([`${PR}，分支 hub/88`, `${PR}。`, `已开（${PR}）`, `《${PR}》`, `${PR}：已开`, `${PR}……`, `${PR}, branch`, `[PR](${PR})`])("reads %s", (text) => {
    expect(extractReportPrUrl(text)).toBe(PR);
  });
});
