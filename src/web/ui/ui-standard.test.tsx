// Shared primitives guard docs/ui-standard.md: harmonic 4/8/12px radii, 1px warm-ink lines, neutral focus, unified 32px control height, warm disabled primary, custom dropdowns.
import { act, render, renderHook, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { SCROLLBAR_IDLE_HIDE_MS } from "../limits.ts";
import { useAutoHideScrollbars } from "../useAutoHideScrollbars.ts";
import { Button } from "./button.tsx";
import { Dialog, DialogContent } from "./dialog.tsx";
import { Drawer, DrawerContent, DrawerTitle } from "./drawer.tsx";
import { Input, Textarea } from "./input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select.tsx";
import { Switch } from "./switch.tsx";
import { Avatar } from "../components/Avatar.tsx";

import { defaultLookOf, slimePaths } from "../../shared/slimes.ts";
const classOf = (el: HTMLElement) => el.className.split(/\s+/);

describe("界面标准：共用组件", () => {
  it("输入框、多行输入、自建下拉：控件高 32px（h-8）、type-row、1px border-border-strong，聚焦只加深到 --border-focus，单行 8px、多行 12px 圆角", () => {
    render(
      <>
        <Input aria-label="输入框" />
        <Textarea aria-label="多行" />
        <Select value="a" onValueChange={() => {}}>
          <SelectTrigger aria-label="下拉">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="a">一</SelectItem>
          </SelectContent>
        </Select>
      </>,
    );
    for (const el of [screen.getByRole("textbox", { name: "输入框" }), screen.getByRole("textbox", { name: "多行" }), screen.getByRole("combobox", { name: "下拉" })]) {
      const cls = classOf(el);
      expect(cls).toEqual(expect.arrayContaining(["border", "border-border-strong", "type-row"]));
      expect(cls.some((c) => /^focus(-visible)?:field-focus$/.test(c))).toBe(true);
      expect(el.className).not.toMatch(/border-2|primary|ring/);
    }
    expect(classOf(screen.getByRole("textbox", { name: "输入框" }))).toEqual(expect.arrayContaining(["rounded-sm", "h-8", "pointer-coarse:h-11"]));
    expect(classOf(screen.getByRole("textbox", { name: "多行" }))).toContain("rounded-panel");
    expect(classOf(screen.getByRole("combobox", { name: "下拉" }))).toEqual(expect.arrayContaining(["rounded-sm", "h-8", "pointer-coarse:h-11"]));
  });

  it("自建 Radix 下拉（SelectContent / SelectItem）：展开 8px（rounded-sm）圆角、1px 结构线加浮层阴影的面板，支持空值往返并禁用原始 <select>", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    function Harness() {
      const [val, setVal] = useState("");
      return (
        <Select
          value={val}
          onValueChange={(next) => {
            setVal(next);
            onChange(next);
          }}
        >
          <SelectTrigger aria-label="展开测试">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="">默认</SelectItem>
            <SelectItem value="codex">Codex</SelectItem>
          </SelectContent>
        </Select>
      );
    }
    render(<Harness />);
    const trigger = screen.getByRole("combobox", { name: "展开测试" });
    expect(document.querySelector("select")).toBeNull();
    expect(trigger).toHaveTextContent("默认");
    await user.click(trigger);
    const listbox = await screen.findByRole("listbox");
    const panel = classOf(listbox.closest<HTMLElement>("[data-slot='select-content']")!);
    expect(panel).toEqual(expect.arrayContaining(["rounded-sm", "border", "border-border", "shadow-[var(--shadow-overlay)]"]));
    expect(panel).not.toContain("border-2");
    await user.click(screen.getByRole("option", { name: "Codex" }));
    expect(onChange).toHaveBeenCalledWith("codex");
    await user.click(trigger);
    await user.click(await screen.findByRole("option", { name: "默认" }));
    expect(onChange).toHaveBeenLastCalledWith("");
  });

  it("抽屉（第 10 条）：DrawerContent 顶上 8px（rounded-t-sm）圆角、1px 结构线 bg-background、最高 85dvh、底部垫安全区，遮罩暖暗色；顶上拖动条 36×4 圆头", () => {
    render(
      <Drawer open>
        <DrawerContent>
          <DrawerTitle>Pieces</DrawerTitle>
        </DrawerContent>
      </Drawer>,
    );
    const cls = classOf(screen.getByRole("dialog"));
    for (const c of ["rounded-t-sm", "border-t", "border-border", "bg-background", "max-h-[85dvh]", "pb-[var(--safe-bottom)]"]) expect(cls).toContain(c);
    expect(cls).not.toContain("border-t-2");
    expect(classOf(document.querySelector<HTMLElement>('[data-slot="drawer-overlay"]')!)).toContain("bg-[rgb(28_25_23_/_0.3)]");
    const handle = screen.getByRole("dialog").querySelector<HTMLElement>('[aria-hidden="true"]')!;
    for (const c of ["h-1", "w-9", "bg-border-strong", "my-2", "rounded-full"]) expect(classOf(handle)).toContain(c);
    // 进出动画是 vaul 自带的，仓库没装 tw-animate-css
    expect(readFileSync("src/web/ui/drawer.tsx", "utf8")).not.toMatch(/animate-in|animate-out|fade-in|fade-out/);
  });

  it("聊天输入框（Composer）：.composer-frame 是 1px 控件线、8px（--radius-sm）圆角、聚焦加深到 --border-focus 且不起模糊光晕、空输入发送键不可点、回弹动画在 styles.css", () => {
    const composerSrc = readFileSync("src/web/components/Composer.tsx", "utf8");
    expect(composerSrc).toContain("composer-frame");
    expect(composerSrc).not.toContain("focus-within:");
    expect(composerSrc).not.toContain("<style>");
    expect(composerSrc).toContain("composer-send-bounce");
    expect(composerSrc).toMatch(/disabled=\{!canSend \|\| picking\}/);
    expect(composerSrc).toMatch(/data-multiline=\{multiline\}/);
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toMatch(/\.composer-send-bounce\s*\{\s*animation: composer-send-bounce var\(--motion-press\)/);
    expect(css).toMatch(/@keyframes composer-send-bounce/);
    expect(css).toMatch(/prefers-reduced-motion: reduce\)\s*\{\s*\.composer-send-bounce\s*\{\s*animation: none/);
    expect(css).not.toContain("--motion-focus");

    const rest = /\n\.composer-frame \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rest).toMatch(/border: 1px solid var\(--composer-line\);/);
    expect(rest).toMatch(/border-radius: var\(--radius-sm\);/);
    expect(rest).toMatch(/box-shadow: var\(--shadow-composer\);/);
    const focus = /\.composer-frame:focus-within \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(focus).toMatch(/border-color: var\(--composer-line-focus\);/);
    // Focus deepens the light line and adds a faint 1px ring; the edge itself never blurs.
    expect(focus).toMatch(/box-shadow: var\(--shadow-composer-focus\);/);
    expect(css).toMatch(/--shadow-composer-focus: 0 0 0 1px rgb\(60 40 20 \/ 0\.1\)/);
    expect(css).toMatch(/prefers-reduced-motion: reduce\)\s*\{\s*\.composer-frame\s*\{\s*transition: none/);
  });

  it("plain Select (saves on change inside a group row): row value style, no fill or border, the info-select tint on hover and open, 32px tall (h-8), no primary color", () => {
    render(
      <Select value="a" onValueChange={() => {}}>
        <SelectTrigger aria-label="行里的下拉" variant="plain">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="a">一</SelectItem>
        </SelectContent>
      </Select>,
    );
    const cls = classOf(screen.getByRole("combobox", { name: "行里的下拉" }));
    expect(cls).toEqual(expect.arrayContaining(["info-select", "h-8", "bg-transparent", "border-0", "type-row"]));
    expect(cls.join(" ")).not.toMatch(/rounded-|primary/);
  });

  it("Button: 36px default, 32px sm and icon, 24px icon-xs, embedded 4px radius, and clean size-4/size-3 SVG defaults without size-pixel", () => {
    render(
      <>
        <Button>默认</Button>
        <Button size="sm">小</Button>
        <Button size="icon" aria-label="图标" />
        <Button size="icon-xs" aria-label="微图标" />
        <Button size="icon" embedded aria-label="内嵌图标" />
      </>,
    );
    const def = screen.getByRole("button", { name: "默认" });
    expect(classOf(def)).toEqual(
      expect.arrayContaining(["h-9", "rounded-sm", "btn-pastel", "type-control", "focus-visible:outline-2", "focus-visible:outline-border-focus", "[&_svg:not([class*='size-'])]:size-4"]),
    );
    expect(def.className).not.toMatch(/size-pixel/);
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toMatch(/\.btn-pastel \{[^}]*background-color: var\(--send\);[^}]*color: var\(--send-ink\);/);
    expect(css).toMatch(/\.btn-pastel:disabled \{\s*background-color: var\(--send-disabled\);/);
    expect(classOf(def)).not.toContain("outline-none");
    expect(def.className).not.toContain("border-2");
    expect(classOf(screen.getByRole("button", { name: "小" }))).toContain("h-8");
    expect(classOf(screen.getByRole("button", { name: "图标" }))).toContain("size-8");
    expect(classOf(screen.getByRole("button", { name: "微图标" }))).toEqual(
      expect.arrayContaining(["size-6", "rounded-xs", "[&_svg:not([class*='size-'])]:size-3"]),
    );
    expect(classOf(screen.getByRole("button", { name: "内嵌图标" }))).toEqual(expect.arrayContaining(["size-8", "rounded-xs"]));
  });

  it("开关：8px 外圆角 1px 内描边（h-6 w-10 p-1），4px 同心圆角滑块 size-4，带 touch-target 与 focus-visible:outline-border-focus", () => {
    render(<Switch aria-label="Notifications" checked={false} onCheckedChange={() => {}} />);
    const sw = screen.getByRole("switch", { name: "Notifications" });
    expect(classOf(sw)).toEqual(expect.arrayContaining(["h-6", "w-10", "p-1", "rounded-sm", "switch-track-off", "touch-target", "focus-visible:outline-2", "focus-visible:outline-border-focus"]));
    expect(classOf(sw)).not.toContain("outline-none");
    expect(sw.className).not.toContain("border-2");
    expect(sw.firstElementChild).toHaveClass("size-4", "rounded-xs", "translate-x-0");
  });

  it("shared primitives render disabled states with solid opaque tokens and zero opacity dimming", () => {
    render(
      <>
        <Button variant="default" disabled>Send</Button>
        <Button variant="outline" disabled>Cancel</Button>
        <Button variant="destructive" disabled>Delete</Button>
        <Button variant="ghost" disabled>Ghost</Button>
        <Button variant="ghost" size="icon" aria-label="Disabled icon" disabled />
        <Button variant="slot" disabled>Slot</Button>
        <Input aria-label="Disabled input" disabled />
        <Textarea aria-label="Disabled textarea" disabled />
        <Textarea aria-label="Disabled bare" variant="bare" disabled />
        <Select value="a" onValueChange={() => {}} disabled>
          <SelectTrigger aria-label="Disabled select">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="a" disabled>Alpha</SelectItem>
          </SelectContent>
        </Select>
        <Select value="a" onValueChange={() => {}} disabled>
          <SelectTrigger aria-label="Disabled plain select" variant="plain">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="a">Alpha</SelectItem>
          </SelectContent>
        </Select>
        <Switch aria-label="Disabled switch off" checked={false} disabled onCheckedChange={() => {}} />
        <Switch aria-label="Disabled switch on" checked={true} disabled onCheckedChange={() => {}} />
      </>,
    );

    const controls = [
      screen.getByRole("button", { name: "Send" }),
      screen.getByRole("button", { name: "Cancel" }),
      screen.getByRole("button", { name: "Delete" }),
      screen.getByRole("button", { name: "Ghost" }),
      screen.getByRole("button", { name: "Disabled icon" }),
      screen.getByRole("button", { name: "Slot" }),
      screen.getByRole("textbox", { name: "Disabled input" }),
      screen.getByRole("textbox", { name: "Disabled textarea" }),
      screen.getByRole("textbox", { name: "Disabled bare" }),
      screen.getByRole("combobox", { name: "Disabled select" }),
      screen.getByRole("combobox", { name: "Disabled plain select" }),
      screen.getByRole("switch", { name: "Disabled switch off" }),
      screen.getByRole("switch", { name: "Disabled switch on" }),
    ];
    for (const el of controls) {
      expect(el).toBeDisabled();
      expect(el.className).not.toMatch(/\bopacity-(?!100\b)/);
    }

    expect(classOf(screen.getByRole("button", { name: "Delete" }))).toEqual(
      expect.arrayContaining(["disabled:border-disabled-border", "disabled:bg-disabled", "disabled:text-disabled-foreground"]),
    );
    expect(classOf(screen.getByRole("button", { name: "Ghost" }))).toEqual(
      expect.arrayContaining(["active:bg-hover-strong", "disabled:bg-disabled", "disabled:text-disabled-foreground"]),
    );
    expect(classOf(screen.getByRole("button", { name: "Ghost" }))).not.toContain("disabled:bg-transparent");
    expect(classOf(screen.getByRole("button", { name: "Disabled icon" }))).toEqual(
      expect.arrayContaining(["text-foreground-soft", "disabled:bg-disabled", "disabled:text-disabled-foreground"]),
    );
    expect(classOf(screen.getByRole("textbox", { name: "Disabled input" }))).toEqual(
      expect.arrayContaining(["disabled:border-disabled-border", "disabled:bg-disabled", "disabled:text-disabled-foreground"]),
    );
    expect(classOf(screen.getByRole("combobox", { name: "Disabled select" }))).toEqual(
      expect.arrayContaining(["hover:border-border-hover", "disabled:border-disabled-border", "disabled:bg-disabled", "disabled:text-disabled-foreground"]),
    );
    expect(classOf(screen.getByRole("switch", { name: "Disabled switch off" }))).toEqual(
      expect.arrayContaining(["switch-track-off", "motion-reduce:transition-none"]),
    );
    expect(classOf(screen.getByRole("switch", { name: "Disabled switch on" }))).toEqual(
      expect.arrayContaining(["switch-track-on", "motion-reduce:transition-none"]),
    );
    // Keep Switch background fills in the same cascade layer as :hover/:active so @layer utilities never shadow them.
    for (const name of ["Disabled switch off", "Disabled switch on"]) {
      const cls = classOf(screen.getByRole("switch", { name }));
      expect(cls.filter((c) => /(^|:)bg-/.test(c))).toEqual([]);
    }
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toMatch(/\.switch-track-off\s*\{[^}]*background-color:\s*var\(--switch-off\);/);
    expect(css).toMatch(/\.switch-track-off:hover:not\(:disabled\)\s*\{[^}]*background-color:\s*var\(--switch-off-hover\);/);
    expect(css).toMatch(/\.switch-track-off:disabled\s*\{[^}]*background-color:\s*var\(--switch-off-disabled\);/);
    expect(css).toMatch(/\.switch-track-on\s*\{[^}]*background-color:\s*var\(--control-positive\);/);
    expect(css).toMatch(/\.switch-track-on:hover:not\(:disabled\)\s*\{[^}]*background-color:\s*var\(--control-positive-hover\);/);
    expect(css).toMatch(/\.switch-track-on:active:not\(:disabled\)\s*\{[^}]*background-color:\s*var\(--control-positive-press\);/);
    expect(css).toMatch(/\.switch-track-on:disabled\s*\{[^}]*background-color:\s*var\(--disabled-foreground\);/);
  });

  it("头像（第 17 条）：项目经理渲染史莱姆小动物（main），Worker（neutral）渲染同色的便签小灵（piece）", () => {
    const { container } = render(
      <>
        <Avatar look={defaultLookOf(0)} size={44} />
        <Avatar look={defaultLookOf(0)} size={24} neutral />
      </>,
    );
    const avatars = container.querySelectorAll("[data-slot='avatar']");
    expect(avatars).toHaveLength(2);
    expect(avatars[0]).not.toHaveAttribute("data-neutral");
    expect(avatars[1]).toHaveAttribute("data-neutral", "true");
    const fills = (el: Element) => [...el.querySelectorAll("path")].map((p) => p.getAttribute("fill"));
    expect(fills(avatars[0]!)).toEqual(slimePaths(defaultLookOf(0), "main").map((p) => p.fill));
    expect(fills(avatars[1]!)).toEqual(slimePaths(defaultLookOf(0), "piece").map((p) => p.fill));
  });

  it("--ring 是暖深棕焦点色，不是主色", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toMatch(/--color-ring: var\(--ring\);/);
    expect(css).toMatch(/--ring: var\(--border-focus\);/);
    expect(css).toMatch(/--border-focus: #4a4038;/);
  });

  it("界面字体（第 13 条）：英文和数字是打包进来、未改动的 Lato 2.015 五个字重，系统英文字体兜底，中文字体在后；构建出的首页预载这五个文件", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    const stack = /--font-ui:\s*([^;]+);/.exec(css)![1]!;
    expect(stack).not.toMatch(/Inter|Pixel|Tiny5|Silkscreen|Geist/);
    const order = ['"Lato"', "-apple-system", "BlinkMacSystemFont", '"SF Pro Text"', '"PingFang SC"', '"Microsoft YaHei"', "sans-serif"].map((f) => stack.indexOf(f));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    const faces = [...css.matchAll(/@font-face \{([^}]*)\}/g)].map(([, body]) => ({
      family: /font-family: ([^;]+);/.exec(body!)?.[1],
      weight: /font-weight: (\d+);/.exec(body!)?.[1],
      display: /font-display: (\w+);/.exec(body!)?.[1],
      src: /src: url\("([^"]+)"\) format\("woff2"\);/.exec(body!)?.[1],
    }));
    expect(faces).toEqual([
      { family: '"Lato"', weight: "400", display: "swap", src: "lato-font/fonts/lato-normal/lato-normal.woff2" },
      { family: '"Lato"', weight: "500", display: "swap", src: "lato-font/fonts/lato-medium/lato-medium.woff2" },
      { family: '"Lato"', weight: "600", display: "swap", src: "lato-font/fonts/lato-semibold/lato-semibold.woff2" },
      { family: '"Lato"', weight: "700", display: "swap", src: "lato-font/fonts/lato-bold/lato-bold.woff2" },
      { family: '"Lato"', weight: "900", display: "swap", src: "lato-font/fonts/lato-black/lato-black.woff2" },
    ]);
    expect(css).not.toMatch(/fontsource/);
    expect(readFileSync("src/web/main.tsx", "utf8")).not.toMatch(/fontsource|lato-font/);
    const deps = JSON.parse(readFileSync("package.json", "utf8")).dependencies;
    expect(deps).toHaveProperty("lato-font");
    expect(deps).not.toHaveProperty("@fontsource-variable/geist");
    const vite = readFileSync("vite.config.ts", "utf8");
    expect(vite).toMatch(/rel: "preload", href: `\/\$\{file\.fileName\}`, as: "font", type: "font\/woff2", crossorigin: true/);
    expect(vite).toMatch(/plugins: \[[^\]]*\bpreloadFonts\b[^\]]*\]/);
    const latoFile = new RegExp(/const LATO_FILE = \/(.+)\/;/.exec(vite)![1]!);
    for (const face of faces) expect(latoFile.test(`/repo/node_modules/${face.src}`), face.src).toBe(true);
  });
});

// 第 19 条：手机和小屏。jsdom 不算媒体查询，所以这里读 styles.css / index.html 的文字，守住数字和写法。
describe("界面标准：手机和小屏（第 19 条）", () => {
  const css = readFileSync("src/web/styles.css", "utf8");
  const html = readFileSync("src/web/index.html", "utf8");
  /** 取某个 @media 块里的全部文字（花括号配对）。 */
  const mediaBlock = (query: RegExp) => {
    const start = query.exec(css);
    expect(start, `styles.css 里要有 ${query}`).not.toBeNull();
    let depth = 0;
    for (let i = css.indexOf("{", start!.index); i < css.length; i++) {
      if (css[i] === "{") depth++;
      if (css[i] === "}" && --depth === 0) return css.slice(css.indexOf("{", start!.index) + 1, i);
    }
    throw new Error("花括号没配上");
  };

  it("视口：viewport-fit=cover（铺到刘海下）、interactive-widget=resizes-content（键盘弹起时网页变矮）", () => {
    const viewport = /<meta name="viewport" content="([^"]+)"/.exec(html)![1]!;
    expect(viewport).toContain("width=device-width");
    expect(viewport).toContain("viewport-fit=cover");
    expect(viewport).toContain("interactive-widget=resizes-content");
  });

  it("整页高度用 100dvh，不用会被地址栏挤出屏幕的 100vh", () => {
    expect(css).toMatch(/#root\s*\{[^}]*height:\s*100dvh/);
    expect(css).not.toMatch(/\b100vh\b/);
  });

  it("安全区：--safe-top / --safe-bottom 一处从 env() 取，主区和左栏抽屉上下各垫一份，组件里不直接写 env()", () => {
    expect(css).toMatch(/--safe-top:\s*env\(safe-area-inset-top, 0px\)/);
    expect(css).toMatch(/--safe-bottom:\s*env\(safe-area-inset-bottom, 0px\)/);
    expect(css).toMatch(/\.chat-main\s*\{[^}]*padding-top:\s*var\(--safe-top\)[^}]*padding-bottom:\s*var\(--safe-bottom\)/s);
    expect(readFileSync("src/web/components/AppRail.tsx", "utf8")).toMatch(/pb-\[var\(--safe-bottom\)\]/);
    for (const file of ["AppRail", "ProjectList", "WorkPanel", "ActiveTab", "CompletedTab", "InfoTab", "WorkerDetail", "Conversation", "WorkerConversation", "Composer", "RouterWorkbench", "RouterDecisionCard"]) {
      expect(readFileSync(`src/web/components/${file}.tsx`, "utf8"), `${file} 不直接写 env(`).not.toContain("env(");
    }
  });

  it("Mac app (section 16): one 40px wood top bar holds the traffic lights for every platform, and the native shell centers them on it", () => {
    expect(css).not.toMatch(/--macos-traffic-lights/);
    expect(css).toMatch(/--topbar-height: 40px;/);
    expect(css).toMatch(/\.shell-topbar \{\s*height: var\(--topbar-height\);/);
    const swift = readFileSync("apps/macos/MainWindowController.swift", "utf8");
    expect(swift).toMatch(/static let webTopBarHeight: CGFloat = 40\b/);
  });

  it("Desktop top bar input (section 21.1): .topbar-router leaves --frame-inset above and below inside .shell-topbar at every scale and caps its nested send button", () => {
    expect(css).toMatch(/\.topbar-router \{[^}]*height: calc\(var\(--topbar-height\) - 2 \* var\(--frame-inset\)\);/);
    expect(css).toMatch(/\.topbar-router \[data-topbar-send\] \{[^}]*max-width: calc\(var\(--topbar-height\) - 2 \* var\(--frame-inset\) - 6px\);[^}]*max-height: calc\(var\(--topbar-height\) - 2 \* var\(--frame-inset\) - 6px\);/s);
  });

  it("Desktop shell frame (sections 1, 16): .shell-frame adds zero extra top padding under .shell-topbar", () => {
    expect(css).toMatch(/\.shell-frame \{\s*padding: 0 var\(--frame-inset\) var\(--frame-inset\) 0;\s*\}/);
  });

  it("DialogOverlay (section 10): modal dialogs dim the full viewport, workspace pages stay transparent, and workspace drawers scope the scrim to the inlaid workspace without cutting the rail wood at 40px", () => {
    const { unmount: unmountModal } = render(
      <Dialog open>
        <DialogContent title="Modal">Body</DialogContent>
      </Dialog>,
    );
    const modalDialog = screen.getByRole("dialog");
    expect(classOf(modalDialog)).toEqual(expect.arrayContaining(["rounded-panel", "p-5", "gap-4"]));
    const modalClose = screen.getByRole("button", { name: "Close" });
    expect(classOf(modalClose)).toEqual(expect.arrayContaining(["top-4", "right-3", "size-8"]));
    const modalOverlay = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!;
    expect(classOf(modalOverlay)).toEqual(expect.arrayContaining(["inset-x-0", "top-0", "bottom-0", "bg-[rgb(28_25_23_/_0.3)]"]));
    expect(classOf(modalOverlay)).not.toContain("drawer-scrim");
    unmountModal();

    const { unmount: unmountPage } = render(
      <Dialog open>
        <DialogContent workspace="page" title="Page">Body</DialogContent>
      </Dialog>,
    );
    const pageOverlay = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!;
    expect(classOf(pageOverlay)).toEqual(expect.arrayContaining(["inset-x-0", "top-[var(--topbar-height)]", "bottom-0", "bg-transparent"]));
    expect(classOf(pageOverlay)).not.toContain("drawer-scrim");
    expect(classOf(pageOverlay)).not.toContain("bg-[rgb(28_25_23_/_0.3)]");
    unmountPage();

    const { unmount: unmountDrawer } = render(
      <Dialog open>
        <DialogContent workspace="drawer" title="Drawer">Body</DialogContent>
      </Dialog>,
    );
    const drawerOverlay = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!;
    expect(classOf(drawerOverlay)).toEqual(expect.arrayContaining(["inset-x-0", "top-[var(--topbar-height)]", "bottom-0", "bg-transparent", "drawer-scrim"]));
    expect(classOf(drawerOverlay)).not.toContain("bg-[rgb(28_25_23_/_0.3)]");
    unmountDrawer();

    expect(css).toMatch(
      /\.drawer-scrim::before \{[^}]*inset: 0 var\(--frame-inset\) var\(--frame-inset\) 4\.5rem;[^}]*border-radius: var\(--radius-panel\);[^}]*background-color: rgb\(28 25 23 \/ 0\.3\);[^}]*pointer-events: none;/s,
    );
  });

  it("触屏（pointer: coarse）下 input / textarea / select 一律 16px，防 iOS 聚焦放大；电脑上仍按组件自身字号角色渲染", () => {
    const coarse = mediaBlock(/@media \(pointer: coarse\) \{/);
    expect(coarse).toMatch(/input,\s*textarea,\s*select\s*\{[^}]*font-size:\s*max\(16px, var\(--text-body\)\)/);
    // 16px 只在触屏规则里，不改电脑上的组件字号
    expect(css.replace(coarse, "")).not.toMatch(/input,\s*textarea,\s*select\s*\{[^}]*font-size/);
  });

  it("触屏下 .touch-target 把可点范围撑到 44px（视觉大小不变），放在 components 层，不盖掉 absolute 之类的工具类", () => {
    const coarse = mediaBlock(/@media \(pointer: coarse\) \{/);
    expect(coarse).toMatch(/\.touch-target::after\s*\{[^}]*min-width:\s*44px[^}]*min-height:\s*44px/s);
    expect(css).toMatch(/@layer components\s*\{[\s\S]*\.touch-target\s*\{[^}]*position:\s*relative/);
  });

  it("按钮（含图标按钮）和待发文件的“去掉”带 touch-target；视觉尺寸为 36 / 32 / 24px", () => {
    render(
      <>
        <Button>默认</Button>
        <Button size="sm">小</Button>
        <Button size="icon" aria-label="图标" />
        <Button size="icon-xs" aria-label="微图标" />
      </>,
    );
    for (const name of ["默认", "小", "图标", "微图标"]) expect(classOf(screen.getByRole("button", { name }))).toContain("touch-target");
    expect(classOf(screen.getByRole("button", { name: "图标" }))).toContain("size-8");
    expect(classOf(screen.getByRole("button", { name: "微图标" }))).toContain("size-6");
    const composerSrc = readFileSync("src/web/components/Composer.tsx", "utf8");
    expect(composerSrc).toMatch(/const CHIP_CLOSE_CLASS =\s*"touch-target [^"]*";/);
    expect(composerSrc).toMatch(/className=\{CHIP_CLOSE_CLASS\}\s+onClick=\{\(\) => onRemoveFile/);
  });

  it("右栏的行（一行挨一行）触屏下本身 44px 高，不用撑开的办法", () => {
    expect(readFileSync("src/web/ui/panel.tsx", "utf8"), "panel.tsx").toContain("pointer-coarse:min-h-11");
    for (const file of ["ActiveTab", "InfoTab"]) {
      expect(readFileSync(`src/web/components/${file}.tsx`, "utf8"), file).toContain("<PanelRow");
    }
    expect(readFileSync("src/web/components/CompletedTab.tsx", "utf8"), "CompletedTab").toContain("pointer-coarse:min-h-11");
  });

  it("没有悬停才出现的操作（仅项目列表行的快捷按键按媒体悬停规范显隐）", () => {
    for (const file of ["Messages", "WorkPanel", "ActiveTab", "CompletedTab", "InfoTab", "WorkerDetail", "AppRail", "ProjectList", "Composer", "Conversation", "RouterWorkbench", "RouterDecisionCard"]) {
      expect(readFileSync(`src/web/components/${file}.tsx`, "utf8")).not.toMatch(/group-hover:(opacity|visible)|opacity-0/);
    }
  });

  it("在忙的状态词流光：用合成层双反向位移扫过文字本身，无矩形底框，减少动态效果时停用并隐藏", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    const trackRule = css.match(/\n\.status-shimmer-track \{[^}]*\}/)?.[0] ?? "";
    const maskRule = css.match(/\n\.status-shimmer-mask \{[^}]*\}/)?.[0] ?? "";
    const beamRule = css.match(/\n\.status-shimmer-beam \{[^}]*\}/)?.[0] ?? "";
    expect(trackRule).toMatch(/text-overflow:\s*inherit/);
    expect(maskRule).toMatch(/text-overflow:\s*inherit/);
    expect(maskRule).toMatch(/mask-image:\s*linear-gradient\(/);
    expect(maskRule).toMatch(/animation:\s*status-shimmer\b/);
    expect(maskRule).toMatch(/will-change:\s*transform/);
    expect(beamRule).toMatch(/text-overflow:\s*inherit/);
    expect(beamRule).toMatch(/animation:\s*status-shimmer-counter\b/);
    expect(beamRule).toMatch(/will-change:\s*transform/);
    expect(beamRule).not.toMatch(/#[0-9a-f]{3,6}\b|\brgba?\(|\bhsla?\(/i);
    const kfSlide = css.match(/@keyframes status-shimmer \{[\s\S]*?\n\}/)?.[0] ?? "";
    const kfCounter = css.match(/@keyframes status-shimmer-counter \{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(kfSlide).toContain("transform");
    expect(kfSlide).not.toContain("background-position");
    expect(kfSlide).not.toContain("opacity");
    expect(kfCounter).toContain("transform");
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.status-shimmer-mask,\s*\.status-shimmer-beam \{\s*animation: none;\s*\}\s*\.status-shimmer-track \{\s*display: none;\s*\}\s*\}/);
  });

  it("排版隔离与滚动条守卫：滚动容器用 layout style 隔离，静止全透明无底槽，滚动/悬停时浮现细圆角滑块", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toMatch(/\.messages\[role="log"\]\s*\{[^}]*contain:\s*layout style;/);
    expect(css).toMatch(/\.sidebar-list\s*\{[^}]*contain:\s*layout style;/);
    expect(css).not.toMatch(/contain:\s*strict/);
    expect(css).toMatch(/\.composer-dock\s*\{[^}]*contain:\s*layout style;/);
    expect(css).toMatch(/\.router-timeline\s*\{[^}]*contain:\s*layout style;/);
    expect(css).toMatch(/\.messages,\s*\.sidebar-list,\s*\.right-rail-scroll,\s*\.router-timeline,\s*\.page-fade,\s*\.dialog-body-fade\s*\{[^}]*scrollbar-width:\s*thin;[^}]*scrollbar-color:\s*transparent transparent;/);
    expect(css).toMatch(/\.messages\[data-scrolling\],[\s\S]*?\.dialog-body-fade\[data-scrolling\]\s*\{[^}]*scrollbar-color:\s*color-mix\(in srgb, var\(--foreground\) 26%, transparent\) transparent;/);
    expect(css).toMatch(/\.messages::-webkit-scrollbar,[\s\S]*?\.dialog-body-fade::-webkit-scrollbar\s*\{[^}]*width:\s*6px;[^}]*background:\s*transparent;/);
    expect(css).toMatch(/\.messages::-webkit-scrollbar-thumb,[\s\S]*?\.dialog-body-fade::-webkit-scrollbar-thumb\s*\{[^}]*background:\s*transparent;[^}]*border-radius:\s*9999px;/);
    expect(css).toMatch(/\.messages\[data-scrolling\]::-webkit-scrollbar-thumb,[\s\S]*?\.dialog-body-fade::-webkit-scrollbar-thumb:active\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--foreground\) 26%, transparent\);/);
    const panelSrc = readFileSync("src/web/ui/panel.tsx", "utf8");
    expect(panelSrc, "panel.tsx").toContain("right-rail-scroll");
    expect(panelSrc, "panel.tsx").toContain("[contain:layout_style]");
    expect(panelSrc, "panel.tsx").not.toContain("[contain:strict]");
    for (const file of ["ActiveTab", "CompletedTab", "InfoTab"]) {
      const src = readFileSync(`src/web/components/${file}.tsx`, "utf8");
      expect(src, file).toContain("<PanelBody");
      expect(src, file).not.toContain("[contain:strict]");
    }
    expect(readFileSync("src/web/components/Avatar.tsx", "utf8")).toContain("[contain:size_layout]");
    expect(readFileSync("src/web/components/RouterAvatar.tsx", "utf8")).toContain("[contain:size_layout]");
  });

  it("自动隐藏滚动条委托：捕获滚动事件标 data-scrolling，停滚后按 SCROLLBAR_IDLE_HIDE_MS 自动摘掉，卸载清定时器", () => {
    vi.useFakeTimers();
    try {
      const { unmount } = renderHook(() => useAutoHideScrollbars());
      const scroller = document.createElement("div");
      scroller.className = "sidebar-list";
      const ignored = document.createElement("div");
      document.body.append(scroller, ignored);

      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
        ignored.dispatchEvent(new Event("scroll"));
      });
      expect(scroller.hasAttribute("data-scrolling")).toBe(true);
      expect(ignored.hasAttribute("data-scrolling")).toBe(false);

      act(() => {
        vi.advanceTimersByTime(SCROLLBAR_IDLE_HIDE_MS - 100);
      });
      expect(scroller.hasAttribute("data-scrolling")).toBe(true);

      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      act(() => {
        vi.advanceTimersByTime(SCROLLBAR_IDLE_HIDE_MS - 100);
      });
      expect(scroller.hasAttribute("data-scrolling")).toBe(true);

      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(scroller.hasAttribute("data-scrolling")).toBe(false);

      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      expect(scroller.hasAttribute("data-scrolling")).toBe(true);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
      scroller.remove();
      ignored.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});
