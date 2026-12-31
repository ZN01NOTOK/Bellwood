import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { messagePlugins } from "../markdown-files.ts";
import { Markdown } from "../components/Markdown.tsx";
import { questionLineOf } from "../next/chat/box/edge-cards.ts";
import { stripMarkdown, textOf } from "../plainText.ts";
import { createSettledLength, settledLength } from "../reply-play/settled.ts";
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

  it("keeps the code of a question as it was written on the edge of the message box", async () => {
    const asked = "**选哪个**：`$x$`、`\\(re\\)` 还是 $y$？";
    render(<Question id="q" text={questionLineOf(asked, null)} answers={["用 `$x$`", "用 $z$"]} onAnswer={vi.fn()} />);
    await waitFor(() => expect(drawn(document.body).map(([, tex]) => tex)).toEqual(["y", "z"]));
    expect(document.querySelector(".t-question-text")!.textContent).toContain("选哪个：$x$、\\(re\\) 还是 ");
  });

  it("draws the formula of a question after an amount of money", async () => {
    render(<Question id="q" text={"Budget $5, solve \\(x^2\\)."} answers={["$5 内求 \\(y\\)"]} onAnswer={vi.fn()} />);
    await waitFor(() => expect(drawn(document.body).map(([, tex]) => tex)).toEqual(["x^2", "y"]));
  });
});

describe("text without Markdown", () => {
  it("keeps formulas whole", () => {
    expect(stripMarkdown("**比** $a_1*b_1*c_1$ 和 \\(x_1 _y_\\)")).toBe("比 $a_1*b_1*c_1$ 和 \\(x_1 _y_\\)");
    expect(textOf(questionLineOf("损失函数用 $\\|x\\|_1 + _a_$ 吗？", null))).toBe("损失函数用 $\\|x\\|_1 + _a_$ 吗？");
  });
});

const REPLY = "质能 $E=mc^2$，\\(a_i * b\\) 和 $HOME 不同。\n\n推导：\n\\[\na\n- b\n\\]\n于是\n\n$$x$$\n\n- 步 $$y$$ 后\n\n价格 $5 到 $10。\n\n| a |\n| - |\n\n完。";

describe("a reply that is being written", () => {
  it("never shows a part of a standalone formula on the desktop", () => {
    let last = 0;
    for (let i = 1; i <= REPLY.length; i++) {
      const shown = REPLY.slice(0, settledLength(REPLY.slice(0, i)));
      for (const [formula] of REPLY.matchAll(/\\\[[^]*?\\\]|^\$\$.*?\$\$/gm)) {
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

  it("holds back a standalone formula on the phone until it ends", () => {
    for (let i = 1; i <= REPLY.length; i++) {
      const { frozen, tail } = splitMarkdownBlocks(REPLY.slice(0, i));
      const shown = frozen.join("") + stabilizeStreamingTail(tail);
      expect(shown, String(i)).not.toMatch(/\\\[(?![^]*\\\])|^\$\$(?!x\$\$)/m);
    }
  });

  it("shows a formula after an amount of money at once", () => {
    const text = "Budget $5, solve \\(x^2\\).";
    expect(stabilizeStreamingTail(text)).toBe(text);
    expect(settledLength(`${text} `)).toBe(text.length + 1);
  });

  it.each(["```", "~~~"])("holds back a formula right after a block of code in %s on every surface", (mark) => {
    const code = `${mark}sh\necho $A \\[ -f x\n${mark}\n`;
    const text = `${code}\\[\nx\ny\n\\]\n`;
    for (let i = code.length; i <= text.length; i++) {
      const { frozen, tail } = splitMarkdownBlocks(text.slice(0, i));
      const phone = frozen.join("") + stabilizeStreamingTail(tail);
      expect(phone, String(i)).toBe(i < text.length - 1 ? code : text.slice(0, i));
      expect(settledLength(text.slice(0, i)), String(i)).toBe(i === text.length ? settledLength(text) : code.length);
    }
    const open = code.slice(0, -4);
    expect(stabilizeStreamingTail(open)).toBe(open);
  });

  const phoneText = (text: string) => {
    const { frozen, tail } = splitMarkdownBlocks(text);
    return frozen.join("") + stabilizeStreamingTail(tail);
  };

  it.each([
    "Budget $5 per user/month, or $50 a year.", "Budget $5 per user * 3 = a_b, then on.", "变量 $HOME/bin 和 $PATH=x 都要设，再看 \\(re 和 \\[a 吧。",
    "$$ is the pid of the shell\n\nand $! is another", "> 引用 $x + y\n\n后文 \\( 继续",
  ])("never takes back what the phone has shown of %j", (text) => {
    let shown = "";
    for (let i = 1; i <= text.length; i++) {
      const next = phoneText(text.slice(0, i));
      expect(next.startsWith(shown), `${JSON.stringify(shown)} then ${JSON.stringify(next)}`).toBe(true);
      shown = next.replace(/[*_`]+$/, "");
    }
    expect(phoneText(text)).toBe(text);
  });

  it.each(["$$", "\\["])("does not hold what follows a block of code in a quote or a list with %s in it", (mark) => {
    for (const code of [`> \`\`\`sh\n> ${mark}\n> \`\`\`\n\n`, `> ~~~\n> ${mark} -f x\n> ~~~\n\n`, `- a\n\n  \`\`\`\n  ${mark}\n  \`\`\`\n\n`, `    ${mark}\n\n`]) {
      const text = `${code}后文照常显示 `;
      expect(phoneText(text), code).toBe(text);
      expect(settledLength(text), code).toBe(text.length);
    }
  });

  it("holds a standalone formula no longer than its paragraph, and still draws it as one when it ends", () => {
    const text = "$$\nx\n\ny\n$$\n\n";
    for (const shown of [phoneText, (part: string) => part.slice(0, settledLength(part))]) {
      expect(shown("$$\nx\n")).toBe("");
      expect(shown("$$\nx\n\n")).toBe("$$\nx\n\n");
      expect(shown(text)).toBe(text);
      expect(shown("$$\nx\n\ny\n$$\n所以后文 ")).toBe("$$\nx\n\ny\n$$\n所以后文 ");
    }
    expect(splitMarkdownBlocks("$$\nx\n\ny\n").frozen).toEqual([]);
    expect(splitMarkdownBlocks(text).frozen).toEqual([text]);
  });

  it("reads a growing reply block by block as it reads the whole of it", () => {
    const text = `${REPLY}\n\n> \`\`\`\n> $$\n> \`\`\`\n\n1. 步\n\n   $$\n   x\n\n   y\n   $$\n\n2. 完 $a_b$\n\n后文 $$z$$ 完`;
    const grown = createSettledLength();
    for (let i = 1; i <= text.length; i++) expect(grown(text.slice(0, i)), JSON.stringify(text.slice(0, i))).toBe(settledLength(text.slice(0, i)));
    expect(grown("新的一段 ")).toBe(5);
  });

  it("shows a formula without spaces on the desktop as whole as a word", () => {
    for (const part of ["$", "$x", "$x^{2", "$x^{2}", "$x^{2}$"]) expect(settledLength(`得 ${part}`), part).toBe(2);
    expect(settledLength("得 $x^{2}$，")).toBe(10);
  });

  it.each<[string, string]>([
    ["a list, closed deeper than it opened", "- a\n\n  ```sh\n  x\n    ```\n"],
    ["a list, closed less deep than it opened", "1. a\n\n      ~~~sh\n   x\n   ~~~\n"],
    ["a numbered list, far in", "10. a\n\n    ```sh\n    $$\n\n    x\n       ```\n"],
    ["the line of its bullet", "- ```sh\n  $$\n  ```\n"],
    ["a quote, closed deeper than it opened", "> ```sh\n> $$\n>    ```\n"],
    ["a quote that ended first", "> ```sh\n> $$\n"],
    ["a list that the next block of code ended", "- a\n  ```sh\n```\nx\n\n$$\n\ny\n```\n"],
  ])("knows in every frame where code ends in %s", (_, code) => {
    const text = `${code}\n前文。\n\n$$\ny\n+ z\n$$\n\n后文 `;
    const formula = text.lastIndexOf("$$\ny");
    const grown = createSettledLength();
    for (let i = 1; i <= text.length; i++) {
      const part = text.slice(0, i);
      const desktop = part.slice(0, grown(part));
      expect(desktop.length, part).toBe(settledLength(part));
      const held = i > formula && i < text.indexOf("$$", formula + 2) + 2;
      if (held) expect([desktop, phoneText(part)], part).toEqual([text.slice(0, formula), text.slice(0, formula)]);
      else expect(phoneText(part).startsWith(part), part).toBe(true);
    }
    expect([text.slice(0, grown(text)), phoneText(text)]).toEqual([text, text]);
    expect(splitMarkdownBlocks(text).frozen.join("")).toBe(text.slice(0, -3));
  });

  it("keeps a formula with an empty line in one block", () => {
    expect(splitMarkdownBlocks("a\n\n\\[\nx\n\ny\n\\]\n\nb").frozen).toEqual(["a\n\n", "\\[\nx\n\ny\n\\]\n\n"]);
  });

  it("does not read the signs of a formula as Markdown", () => {
    expect(stabilizeStreamingTail("得 $a__b$ 和")).toBe("得 $a__b$ 和");
    expect(settledLength("得 $a*b$ 和 \\([0,1)\\) 再")).toBe("得 $a*b$ 和 \\([0,1)\\) 再".length);
  });
});
