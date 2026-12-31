import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formulasIn } from "../shared/read-markdown.ts";
import { STREAM_FORMULA_WAIT_MS } from "./limits.ts";
import { createSettledLength } from "./reply-play/settled.ts";
import { createFormulaLookout } from "./stream-formulas.ts";
import { createStreamPacer } from "./stream-pacer.ts";
import { splitMarkdownBlocks, stabilizeStreamingTail } from "./streaming-markdown.ts";

const math = vi.hoisted(() => ({ isReady: true, loads: 0 }));
vi.mock("./ui/formula.tsx", () => ({ isMathReady: () => math.isReady, loadMath: () => { math.loads++; } }));
beforeEach(() => { math.isReady = true; math.loads = 0; });
afterEach(() => vi.restoreAllMocks());

const FRAME_MS = 16;
interface Frame { at: number; text: string }

/** What the phone shows in each frame of a reply that arrives at an even rate. */
function phoneFrames(text: string, charsPerS: number, { lump = 4, isReduced = false, onFrame = (_at: number) => {} } = {}): Frame[] {
  const frames: Frame[] = [];
  let time = 0;
  let next: ((at: number) => void) | undefined;
  let shown = "";
  const pacer = createStreamPacer({
    now: () => time, isHidden: () => false, reducedMotion: () => isReduced, formulasAhead: createFormulaLookout(),
    requestFrame: (fn) => { next = fn; return 1; }, cancelFrame: () => { next = undefined; }, onUpdate: (now) => { shown = now; },
  });
  let arrived = 0;
  for (; shown !== text && time < 60_000; time += FRAME_MS) {
    onFrame(time);
    const due = Math.min(text.length, Math.floor((time * charsPerS) / 1000 / lump) * lump + lump);
    if (due > arrived) { arrived = due; pacer.setTarget(text.slice(0, due)); }
    const run = next;
    next = undefined;
    run?.(time);
    frames.push({ at: time, text: shown });
  }
  return frames;
}

const longestPause = (frames: Frame[]) => {
  let longest = 0;
  let since = 0;
  frames.forEach(({ at, text }, i) => {
    if (text !== frames[i - 1]?.text) { longest = Math.max(longest, at - since); since = at; }
  });
  return longest;
};

const halfOf = (shown: string, before: string, formula: string) => shown.length > before.length && shown.length < before.length + formula.length;

const INLINE = [
  "$x$", "$E = mc^2$", "$x_i, y_i$", "$2^n$", "$O(n \\log n)$", "$\\alpha + \\beta$", "\\(a^2 + b^2 = c^2\\)", "$f(x) = \\frac{1}{x}$", "$P(A \\mid B)$",
  "$\\sum_{i=1}^{n} x_i$", "\\(\\nabla_\\theta J(\\theta)\\)", "$10 < x \\le 20$", "$\\hat{y} = \\sigma(w^\\top x + b)$", "$x \\in \\mathbb{R}^n$", "$n \\text{ is even}$",
];
const LONG = [
  "$$x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$", "\\(\\mathrm{softmax}(z)_i = \\frac{e^{z_i}}{\\sum_{j=1}^{K} e^{z_j}}\\)",
  "$\\mathrm{Attention}(Q, K, V) = \\mathrm{softmax}\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right)V$",
  "$f(x) = \\frac{1}{\\sigma\\sqrt{2\\pi}} \\exp\\left(-\\frac{(x-\\mu)^2}{2\\sigma^2}\\right)$",
];

describe("a formula in a reply that is being written", () => {
  it.each([...INLINE, ...LONG])("never shows a part of %s on the desktop", (formula) => {
    for (const before of ["其中 ", "其中", "Let ", "- **设** ", "("]) {
      const text = `${before}${formula}，所以后文 `;
      const settled = createSettledLength();
      let shown = 0;
      for (let i = 1; i <= text.length; i++) {
        shown = Math.max(shown, settled(text.slice(0, i)));
        expect(halfOf(text.slice(0, shown), before, formula), text.slice(0, shown)).toBe(false);
      }
      expect(shown).toBe(text.length);
    }
  });

  it.each(INLINE)("never shows a part of %s on the phone", (formula) => {
    for (const lump of [1, 4, 30]) {
      const frames = phoneFrames(`其中 ${formula}，所以后文`, 150, { lump });
      for (const { text } of frames) expect(halfOf(text, "其中 ", formula), text).toBe(false);
    }
  });

  it.each(LONG)("never shows a part of %s on the phone when it arrives fast enough", (formula) => {
    for (const { text } of phoneFrames(`其中 ${formula}，所以后文`, 300)) expect(halfOf(text, "其中 ", formula), text).toBe(false);
  });

  it("passes a formula that has arrived as a whole in one frame", () => {
    const formula = LONG[2]!;
    for (const { text } of phoneFrames(`其中 ${formula} 和 $y_1$ 与后文`, 1, { lump: 1_000 })) expect(halfOf(text, "其中 ", formula), text).toBe(false);
  });

  it("waits for the program that draws formulas in front of a standalone one too", () => {
    math.isReady = false;
    const before = "推导：\n\n";
    const frames = phoneFrames(`${before}$$\nx = \\frac{1}{2}\n+ y\n$$\n\n后文`, 300, { onFrame: (at) => { if (at >= 250) math.isReady = true; } });
    for (const { at, text } of frames) if (at < 250) expect(text.length, text).toBeLessThanOrEqual(before.length);
  });

  it("goes on with the source on the phone when a formula takes too long, and draws it once it ends", () => {
    const before = "其中 ";
    const formula = LONG[2]!;
    const frames = phoneFrames(`${before}${formula}，后文`, 40);
    expect(frames.some(({ text }) => halfOf(text, before, formula))).toBe(true);
    expect(longestPause(frames)).toBeLessThanOrEqual(STREAM_FORMULA_WAIT_MS + 150);
    frames.forEach(({ text }, i) => expect(text.startsWith(frames[i - 1]?.text ?? "")).toBe(true));
    expect(formulasIn(frames.at(-1)!.text)).toHaveLength(1);
  });

  it("stops waiting on the phone when the reply stops in the middle of a formula", () => {
    const frames = phoneFrames("预算 $5", 100, { lump: 2 });
    expect(frames.at(-1)!.text).toBe("预算 $5");
    expect(frames.at(-1)!.at).toBeLessThan(STREAM_FORMULA_WAIT_MS + 200);
  });

  it("holds formulas too when motion is reduced", () => {
    const frames = phoneFrames("其中 $E = mc^2$，后文", 150, { isReduced: true });
    for (const { text } of frames) expect(halfOf(text, "其中 ", "$E = mc^2$"), text).toBe(false);
  });

  it("waits a moment for the program that draws formulas, and loads it at the first sign of one", () => {
    math.isReady = false;
    const text = "其中 $x^2$，后文";
    const ready = phoneFrames(text, 150, { onFrame: (at) => { if (at >= 160) math.isReady = true; } });
    for (const { at, text: shown } of ready) if (at < 160) expect(shown.length).toBeLessThanOrEqual(3);
    expect(longestPause(ready)).toBeLessThan(250);
    expect(math.loads).toBeGreaterThan(0);
    math.isReady = false;
    expect(phoneFrames(text, 150).at(-1)!.at).toBeLessThan(STREAM_FORMULA_WAIT_MS + 400);
    math.loads = 0;
    phoneFrames("没有公式的一段。", 150);
    expect(math.loads).toBe(0);
  });
});

const drawnIn = (text: string) => formulasIn(text).map(({ raw, place }) => `${place} ${raw}`);
const onPhone = (text: string) => {
  const { frozen, tail } = splitMarkdownBlocks(text);
  return frozen.join("") + stabilizeStreamingTail(tail);
};

describe("text that is cut while it is being written", () => {
  it.each([
    "Use $HOME$PATH", "Use $HOME$PATH to go on.", "Run `a` with $A$B$C now", "export X=$HOME$PATH:$A/bin:$B/$C done", "Set $USER:$HOME$PATH, then $PATH=$HOME$X.",
    "$HOME$PATH\n$A$B\n\n- $C$D end", "运行 $dir$name.sh 和 $a$.local 再继续", "It is $5$6 or $7$8 there.", "在 $$x$$ 后面还有话", "- $$x$$ and more words", "- \\[b\\]and more words", "甲 $$x$$$ 乙", "取 $n$th 项，$x$. 然后 $y$.",
    "`echo $A$ $B` 和 $x^2$ 后文", "运行 ` $HOME$PATH 再说", "\\[b\\]$HOME$PATH 后文 完", "[a](/x/$b$/c) 和 **$A$B** 完",
  ])("never draws a formula in %j that the whole text does not have", (text) => {
    const final = drawnIn(text);
    const settled = createSettledLength();
    let shown = 0;
    for (let i = 1; i <= text.length; i++) {
      shown = Math.max(shown, settled(text.slice(0, i)));
      const drawn = drawnIn(text.slice(0, shown));
      expect(drawn, text.slice(0, shown)).toEqual(final.slice(0, drawn.length));
    }
    for (const [charsPerS, lump] of [[20, 1], [60, 3], [150, 4], [1, 1_000]] as const) for (const isReduced of [false, true]) {
      for (const { text: part } of phoneFrames(`${text}\n`, charsPerS, { lump, isReduced })) {
        const drawn = drawnIn(onPhone(part));
        expect(drawn, part).toEqual(final.slice(0, drawn.length));
      }
    }
  });

  const FORMULAS = ["$$a$$", "\\[a\\]", "$b$", "\\(b\\)", "$$\na\n$$"];
  it.each(FORMULAS.flatMap((first) => FORMULAS.map((second) => [first, second])))("stops outside of both formulas in %j next to %j", (first, second) => {
    for (const lead of ["", "- ", "> ", "设 "]) for (const between of ["", " ", "，", " 和 ", "\n", "\n\n"]) for (const after of ["", " 后文"]) {
      const text = `${lead}${first}${between}${second}${after}\n`;
      const final = formulasIn(text);
      const drawnLast = drawnIn(text);
      for (const [charsPerS, lump] of [[300, 2], [1, 1_000]] as const) for (const { text: part } of phoneFrames(text, charsPerS, { lump })) {
        const cut = final.find(({ start, end }) => start < part.length && part.length < end);
        // One in several lines of a sentence shows its source until it ends.
        if (!cut?.raw.includes("\n") || cut.place === "block") expect(cut, JSON.stringify([text, part])).toBeUndefined();
        const drawn = drawnIn(onPhone(part));
        expect(drawn, JSON.stringify([text, part])).toEqual(drawnLast.slice(0, drawn.length));
      }
    }
  });

  it("holds back only the last formula while the next characters are missing, also without KaTeX", () => {
    math.isReady = false;
    let time = 0;
    let next: ((at: number) => void) | undefined;
    const pacer = createStreamPacer({ now: () => time, isHidden: () => false, reducedMotion: () => false, formulasAhead: createFormulaLookout(), requestFrame: (fn) => { next = fn; return 1; }, cancelFrame: () => { next = undefined; }, onUpdate: () => {} });
    pacer.setTarget("先看 $a$ 再看很长的一段后文，最后是 $b$");
    for (; next && time < 3_000; time += FRAME_MS) { const run = next; next = undefined; run(time); }
    expect(pacer.currentText()).toBe("先看 $a$ 再看很长的一段后文，最后是 ");
  });

  it("asks for no more frames once only the next characters can tell what a sign closes", () => {
    let frames = 0;
    let time = 0;
    let next: ((at: number) => void) | undefined;
    const pacer = createStreamPacer({ now: () => time, isHidden: () => false, reducedMotion: () => false, formulasAhead: createFormulaLookout(), requestFrame: (fn) => { next = fn; return ++frames; }, cancelFrame: () => { next = undefined; }, onUpdate: () => {} });
    const run = () => { for (let i = 0; i < 100 && next; i++) { const fn = next; next = undefined; fn(time += FRAME_MS); } };
    pacer.setTarget("Use $HOME$");
    run();
    expect([pacer.currentText(), next]).toEqual(["Use ", undefined]);
    pacer.setTarget("Use $HOME$PATH now");
    run();
    expect(pacer.currentText()).toBe("Use $HOME$PATH now");
  });
});

/** Each with how many characters after the sign may arrive before the text goes on. */
const PLAIN: [string, number][] = [
  ["The plan is $5 per month for each user.", 5], ["预算 $100（约 780 港元）以内。", 5], ["预算 $5，其余不变。", 3], ["It is $20 and then $30 more.", 5], ["| Basic | $5 | 10 GB |", 4],
  ["$20/month for each of you", 6], ["Set $HOME and then go on.", 8], ["Set $MY_VAR to the path of it.", 12], ["改 $PATH 里的顺序。", 7], ["US$ 5 是 a$b 的值。", 0], ["用 `$HOME 和后文没有闭合", 0],
];

describe("a sign that starts no formula", () => {
  it.each(PLAIN)("holds back %j only for a few characters", (text, most) => {
    const at = text.indexOf("$");
    const settled = createSettledLength();
    const phone = createFormulaLookout();
    for (let i = at + 1 + most; i <= text.length; i++) expect(phone(text.slice(0, i), at)?.wait ?? Infinity, text.slice(0, i)).toBeGreaterThan(at);
    if (most > 0 && text[0] !== "|") expect(settled(`${text} `)).toBeGreaterThan(at);
  });

  it("never waits past the end of the line or for more than a common formula", () => {
    const phone = createFormulaLookout();
    expect(phone("设 $x_1 = \n", 2)?.wait).toBe(Infinity);
    expect(phone(`设 $x_1${"+x".repeat(100)}`, 2)?.wait).toBe(Infinity);
    expect(createSettledLength()(`设 $x_1${" + x".repeat(50)} `)).toBeGreaterThan(150);
  });
});
