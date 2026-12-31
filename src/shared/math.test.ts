import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";
import { MATH_MAX_CHARS, MATH_WAIT_CHARS } from "./limits.ts";
import { mathIn, replaceMath } from "./math.ts";
import { MATH_ATTR, MATH_TEX_ATTR, remarkMath } from "./remark-math.ts";

interface Node { type: string; value?: string; data?: { hProperties?: Record<string, string> }; children?: Node[]; position?: { start: { offset: number }; end: { offset: number } } }

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
const nodesOf = (text: string): Node[] => {
  const walk = (node: Node): Node[] => [node, ...(node.children ?? []).flatMap(walk)];
  return walk(parser.parse(text) as Node);
};
const mathOf = (text: string) => nodesOf(text).filter(({ type }) => type === "math").map(({ data }) => [data!.hProperties![MATH_ATTR], data!.hProperties![MATH_TEX_ATTR]]);
const typesOf = (text: string) => nodesOf(text).map(({ type }) => type);

const FORMULAS: [string, string[][]][] = [
  ["质能 $E=mc^2$，中文紧贴的$\\sigma^2$也要认", [["inline", "E=mc^2"], ["inline", "\\sigma^2"]]],
  ["\\(a^2 + b^2\\) and $x$.", [["inline", "a^2 + b^2"], ["inline", "x"]]],
  ["the $n$th of $f(x)$s, $x, y$ and $2^n$", [["inline", "n"], ["inline", "f(x)"], ["inline", "x, y"], ["inline", "2^n"]]],
  ["价格 $\\$5 + x$ 元", [["inline", "\\$5 + x"]]],
  ["一行 $$\\frac{1}{n}$$ 和 \\[ A = \\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix} \\] 完", [["display", "\\frac{1}{n}"], ["display", "A = \\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}"]]],
  ["\\[\nx\n\\]，其中", [["display", "x"]]],
  ["得到：\n$$\na\n= b\n\n- c\n$$\n于是", [["block", "a\n= b\n\n- c"]]],
  ["$$x$$", [["block", "x"]]],
  ["> \\[\n> x\n> + y\n> \\]", [["block", "x\n+ y"]]],
  ["1. 步\n   $$\n   x\n   $$\n2. 完", [["block", "x"]]],
  ["| a | b |\n| - | - |\n| $x^2$ | \\(y\\) |", [["inline", "x^2"], ["inline", "y"]]],
  ["\\[ \\text{if $x>0$} \\]", [["block", "\\text{if $x>0$}"]]],
  ["\r\n$$\r\nx\r\n$$\r\n", [["block", "x"]]],
];

const PLAIN = [
  "套餐从 $5 涨到 $10，年付 $99.99 和 $199 两档",
  "Between $20,000 and $30,000 per year",
  "价格 US$5 / HK$8，$100K–$200K",
  "费用 $100 (约 HK$ 780)",
  "I have 5$ and 6$ left",
  "from $5-$10 or $5/$10",
  "变量 $HOME 和 $PATH 都要设",
  "echo $USER:$SHELL and $HOME/$USER",
  "$HOME$PATH ${A}${B} ${A}/${B} $(pwd)/$(date)",
  "FOO=$BAR BAZ=$QUX",
  "awk '{print $1}' a | awk '{print $2, $NF}'",
  "\"$@\" and \"$#\" and $?",
  "$.ajax/$.get and $(\".x\").hide(); $(\".y\")",
  "进程号 $$ 和 $$ 不同",
  "$$ is the pid\n\n- a\n- b\n\n$$",
  "\\$x\\$ and \\\\(x\\\\)",
  "`$x$` and ``\\(re\\)``",
  "```sh\necho \"$$\" \\[ -f x \\]\n$$\nx\n$$\n```",
  "    $$x$$",
  "$ x $ and $$ $$ and \\( \\)",
  "$a\n\nb$ and \\(a\n\nb\\)",
  "see [the $x](a) and [$y](b)",
];

describe("formulas in Markdown", () => {
  it.each(FORMULAS)("reads %j", (text, expected) => expect(mathOf(text)).toEqual(expected));
  it.each(PLAIN)("leaves %j as it was written", (text) => expect(mathOf(text)).toEqual([]));

  it("keeps the source and its place", () => {
    const text = "\ta $x$\n\n> 见 \\(y\\)\n";
    const nodes = nodesOf(text.slice(1)).filter(({ type }) => type === "math");
    expect(nodes.map(({ value, position }) => [value, text.slice(1).slice(position!.start.offset, position!.end.offset)])).toEqual([["$x$", "$x$"], ["\\(y\\)", "\\(y\\)"]]);
  });

  it("does not swallow what follows a formula that never ends", () => {
    for (const open of ["$$", "\\["]) expect(typesOf(`${open}\nx\n\n- a\n\n## b`)).toEqual(expect.arrayContaining(["list", "heading"]));
  });

  it("ends with the list or the quote that holds it", () => {
    expect(mathOf("> $$\n> x\n\ny\n$$")).toEqual([]);
    expect(mathOf("| a |\n| - |\n| $x |\n| y$ |")).toEqual([]);
  });

  it("leaves a formula that is too long", () => {
    expect(mathOf(`\\(${"x".repeat(MATH_MAX_CHARS)}\\)`)).toHaveLength(1);
    expect(mathOf(`\\(${"x".repeat(MATH_MAX_CHARS + 1)}\\)`)).toHaveLength(0);
  });

  // Each of these took seconds when every opening mark was read to the end of the paragraph.
  it.each(["\\(", "\\[", "\\( \\[ $$ $x ", "\\[\n", "$$ ", "$$\n", "$x ", "$a_b c "])("reads 2,000 of %j in about the time of a text without formulas", (mark) => {
    const text = mark.repeat(2_000);
    const time = (run: () => unknown) => { const from = performance.now(); run(); return performance.now() - from; };
    const without = unified().use(remarkParse).use(remarkGfm);
    time(() => without.parse(text));
    const base = Math.min(time(() => without.parse(text)), time(() => without.parse(text)));
    expect(Math.min(time(() => parser.parse(text)), time(() => parser.parse(text)))).toBeLessThan(base * 5 + 200);
    expect(time(() => mathIn(text))).toBeLessThan(base * 5 + 200);
  });
});

describe("formulas in plain text", () => {
  it("finds what Markdown finds", () => {
    for (const [text, expected] of FORMULAS.filter(([one]) => !/^[>|]/.test(one))) expect(mathIn(text).found.map(({ place, tex }) => [place, tex.replace(/\n */g, "\n")])).toEqual(expected);
  });

  it.each<[string, string[]]>([
    ["Budget $5, solve \\(x^2\\).", ["x^2"]],
    ["预算 $5，求 \\[x^2\\] 和 $y$", ["x^2", "y"]],
    ["没写完的 $$ 后面有 \\(x\\) 和 $y$", ["x", "y"]],
    ["没写完的 \\( 后面有 $y$ 和 \\[z\\]", ["y", "z"]],
    ["没写完的 \\[ 后面有 \\(x\\)", ["x"]],
  ])("finds the formulas after a mark that never ends in %j, as Markdown does", (text, expected) => {
    expect(mathOf(text).map(([, tex]) => tex)).toEqual(expected);
    expect(mathIn(text).found.map(({ tex }) => tex)).toEqual(expected);
  });

  it("replaces only formulas", () => expect(replaceMath("$5 `$x$` $y$ \\(z\\)", (_, raw) => `<${raw}>`)).toBe("$5 `$x$` <$y$> <\\(z\\)>"));

  it.each([
    ["得 \\(x + ", 2], ["得：\n\n$$\nx\n\ny", 4], ["见 $x^", 2], ["见 $", 2], ["见 \\", 2],
    ["Budget $5, solve \\(x^2\\).", -1], ["Budget $5, solve \\(x^2", 17],
    ["用 $HOME 和", -1], ["涨到 $5 元", -1], ["$$ is the pid\n", -1], ["`$x", -1], [`$x=${"1".repeat(MATH_WAIT_CHARS)}`, -1],
  ])("tells whether %j may still become a formula", (text, open) => expect(mathIn(text).open).toBe(open));
});
