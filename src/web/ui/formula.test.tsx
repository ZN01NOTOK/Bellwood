import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { messagePlugins } from "../markdown-files.ts";
import { Markdown } from "../components/Markdown.tsx";
import { questionLineOf } from "../next/chat/box/edge-cards.ts";
import { stripMarkdown } from "../plainText.ts";
import { settledLength } from "../reply-play/settled.ts";
import { splitMarkdownBlocks, stabilizeStreamingTail } from "../streaming-markdown.ts";
import { TargetProse } from "./prose.tsx";
import { Question } from "./question.tsx";

const PLUGINS = messagePlugins([], (path) => path);
const drawn = (root: ParentNode) => [...root.querySelectorAll("[data-math]")].map((el) => [el.getAttribute("data-math"), el.getAttribute("aria-label")]);

describe("formulas on the page", () => {
  it("draws them in desktop and phone text", async () => {
    const text = "质能 $E=mc^2$，见 \\[ x \\] 式。\n\n$$\ny\n$$";
    const expected = [["inline", "E=mc^2"], ["display", "x"], ["block", "y"]];
    const desktop = render(<TargetProse text={text} remarkPlugins={PLUGINS} />);
    await waitFor(() => expect(drawn(desktop.container)).toEqual(expected));
    expect(desktop.container.querySelector("p .katex")).not.toBeNull();
    const phone = render(<Markdown text={text} />);
    await waitFor(() => expect(drawn(phone.container)).toEqual(expected));
  });

  it("shows a formula that is wrong, or that loads something, as it was written", async () => {
    const text = "\\(\\frac{1\\) and \\(\\includegraphics{https://a.b/c.png}\\) and \\(\\href{https://a.b}{x}\\) and $z$";
    const { container } = render(<TargetProse text={text} remarkPlugins={PLUGINS} />);
    await waitFor(() => expect(drawn(container)).toEqual([["inline", "z"]]));
    expect(container.textContent).toContain("\\(\\frac{1\\) and \\(\\includegraphics{https://a.b/c.png}\\) and \\(\\href{https://a.b}{x}\\)");
    expect(container.querySelector("img, a, .katex-error")).toBeNull();
  });

  it("draws the formulas of a question and sends the answer as it was written", async () => {
    const onAnswer = vi.fn();
    render(<Question id="q" text={"用 $L_1$ 还是 \\(L_2\\)？"} answers={["$L_1$ 范数", "预算 $5"]} onAnswer={onAnswer} />);
    await waitFor(() => expect(drawn(document.body).map(([, tex]) => tex)).toEqual(["L_1", "L_2", "L_1"]));
    expect(screen.getByRole("button", { name: /预算 \$5/ })).toBeInTheDocument();
  });

  it("draws the formula of a question after an amount of money", async () => {
    render(<Question id="q" text={"Budget $5, solve \\(x^2\\)."} answers={["$5 内求 \\(y\\)"]} onAnswer={vi.fn()} />);
    await waitFor(() => expect(drawn(document.body).map(([, tex]) => tex)).toEqual(["x^2", "y"]));
  });
});

describe("text without Markdown", () => {
  it("keeps formulas whole", () => {
    expect(stripMarkdown("**比** $a_1*b_1*c_1$ 和 \\(x_1 _y_\\)")).toBe("比 $a_1*b_1*c_1$ 和 \\(x_1 _y_\\)");
    expect(questionLineOf("损失函数用 $\\|x\\|_1 + _a_$ 吗？", null)).toBe("损失函数用 $\\|x\\|_1 + _a_$ 吗？");
  });
});

const REPLY = "质能 $E=mc^2$，\\(a_i * b\\) 和 $HOME 不同。\n\n推导：\n\\[\na\n\n- b\n\\]\n于是\n\n$$x$$\n\n- 步 $$y$$ 后\n\n价格 $5 到 $10。\n\n| a |\n| - |\n\n完。";

describe("a reply that is being written", () => {
  it("never shows a part of a formula on the desktop", () => {
    let last = 0;
    for (let i = 1; i <= REPLY.length; i++) {
      const shown = REPLY.slice(0, settledLength(REPLY.slice(0, i)));
      for (const [formula] of REPLY.matchAll(/\$E=mc\^2\$|\\\(.*?\\\)|\\\[[^]*?\\\]|\$\$.*?\$\$/g)) {
        const at = REPLY.indexOf(formula);
        expect(shown.length <= at || shown.length >= at + formula.length, `${i}: ${shown}`).toBe(true);
      }
      last = Math.max(last, shown.length);
    }
    expect(REPLY.slice(0, last)).toContain("价格 $5 到 $10");
  });

  it("shows no empty quote around a standalone formula, and waits for words that would put it into their sentence", () => {
    for (const text of ["> $$", "> $$\n> a", "> $$\n> a\n> $$", "$$x$$", "$$x$$ "]) expect(settledLength(text), text).toBe(0);
    expect(settledLength("$$x$$\n\n")).toBe(7);
    expect(settledLength("$$x$$ 后面，")).toBe(9);
  });

  it("holds back a formula on the phone until it ends", () => {
    for (let i = 1; i <= REPLY.length; i++) {
      const { frozen, tail } = splitMarkdownBlocks(REPLY.slice(0, i));
      const shown = frozen.join("") + stabilizeStreamingTail(tail);
      expect(shown, String(i)).not.toMatch(/\\\((?![^]*\\\))|\\\[(?![^]*\\\])|\$E(?!=mc\^2\$)/);
    }
  });

  it("shows a formula after an amount of money at once", () => {
    const text = "Budget $5, solve \\(x^2\\).";
    expect(stabilizeStreamingTail(text)).toBe(text);
    expect(stabilizeStreamingTail(text.slice(0, 20))).toBe("Budget $5, solve ");
    expect(settledLength(`${text} `)).toBe(text.length + 1);
  });

  it("does not take back words that it has shown after an amount of money", () => {
    const text = "Budget $5, solve x = 3 or \\(x^2\\), then a_b costs $6 in total.";
    let shown = 0;
    for (let i = 1; i <= text.length; i++) {
      const next = stabilizeStreamingTail(text.slice(0, i)).length;
      expect(next, text.slice(0, i)).toBeGreaterThanOrEqual(shown);
      // The formula and the next amount wait for their end.
      shown = next;
    }
    expect(shown).toBe(text.length);
  });

  it.each(["```", "~~~"])("holds back a formula right after a block of code in %s on every surface", (mark) => {
    const code = `${mark}sh\necho $A \\[ -f x\n${mark}\n`;
    const text = `${code}\\[\nx\n\ny\n\\]\n`;
    for (let i = code.length; i <= text.length; i++) {
      const { frozen, tail } = splitMarkdownBlocks(text.slice(0, i));
      const phone = frozen.join("") + stabilizeStreamingTail(tail);
      expect(phone, String(i)).toBe(i < text.length - 1 ? code : text.slice(0, i));
      expect(settledLength(text.slice(0, i)), String(i)).toBe(i === text.length ? settledLength(text) : code.length);
    }
    const open = code.slice(0, -4);
    expect(stabilizeStreamingTail(open)).toBe(open);
  });

  it("keeps a formula with an empty line in one block", () => {
    expect(splitMarkdownBlocks("a\n\n\\[\nx\n\ny\n\\]\n\nb").frozen).toEqual(["a\n\n", "\\[\nx\n\ny\n\\]\n\n"]);
  });

  it("does not read the signs of a formula as Markdown", () => {
    expect(stabilizeStreamingTail("得 $a__b$ 和")).toBe("得 $a__b$ 和");
    expect(settledLength("得 $a*b$ 和 \\([0,1)\\) 再")).toBe("得 $a*b$ 和 \\([0,1)\\) 再".length);
  });
});
