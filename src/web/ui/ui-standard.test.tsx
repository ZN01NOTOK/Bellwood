// Shared primitives guard docs/ui-standard.md: registered radii, pill and circle controls, 1px lines, neutral focus, unified 32px control height, custom dropdowns.
import { act, render, renderHook, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { contrastRatio } from "../../shared/slimes.ts";
import { DARK_COLORS, SOLID_COLOR_TOKENS } from "../../shared/ui-tokens.ts";
import { INLINE_LINK_CLASS } from "../components/Deliverables.tsx";
import { HEADER_TOOL_CLASS, SCROLLBAR_IDLE_HIDE_MS } from "../limits.ts";
import { useAutoHideScrollbars } from "../useAutoHideScrollbars.ts";
import { Button, buttonVariants } from "./button.tsx";
import { Dialog, DialogContent } from "./dialog.tsx";
import { Drawer, DrawerContent, DrawerTitle } from "./drawer.tsx";
import { Input, Textarea } from "./input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select.tsx";
import { Switch } from "./switch.tsx";

const classOf = (el: HTMLElement) => el.className.split(/\s+/);

describe("界面标准：共用组件", () => {
  it("shapes desktop controls as pills and circles and marks selection with a filled pill and soft shadow", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    expect(HEADER_TOOL_CLASS.split(" ")).toEqual(expect.arrayContaining(["size-8", "rounded-full", "aria-expanded:bg-hover-strong"]));
    for (const file of ["../components/Sidebar.tsx", "../components/SidebarFooter.tsx"]) expect(read(file)).not.toMatch(/rounded-(?:sm|panel)\b/);
    expect(read("../components/ProjectList.tsx")).toContain('"project-row flex min-w-0 items-center gap-1 rounded-pill');
    expect(read("../components/SettingsDialog.tsx")).toMatch(/"settings-cat [^"]*\brounded-pill\b/);
    expect(read("../components/Messages.tsx")).toContain('export const BUBBLE = "rounded-bubble ');
    const css = read("../styles.css");
    for (const selector of ["@utility row-selected", '[data-shell="desktop"] .work-panel-tab[data-state="active"]', '  .settings-cat[data-state="active"]']) {
      const block = css.slice(css.indexOf(`${selector} {`), css.indexOf("}", css.indexOf(`${selector} {`)));
      expect(block, selector).toContain("box-shadow: var(--shadow-selected);");
      expect(block, selector).not.toContain("--attention:");
    }
    expect(css).not.toMatch(/\.work-panel-tab \{\s*border-radius: var\(--radius-sm\)/);
  });

  it("draws links as blue --link text with a resting thin currentColor underline that clears 3:1 on every link surface", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    const classes = INLINE_LINK_CLASS.split(" ");
    expect(classes).toEqual(expect.arrayContaining(["text-link", "underline", "decoration-current", "decoration-1"]));
    expect(classes.filter((c) => c.startsWith("hover:") || c.includes("color-mix"))).toEqual([]);
    const css = read("../styles.css");
    const block = css.slice(css.indexOf(".markdown a,"), css.indexOf("}", css.indexOf(".markdown a,")));
    expect(block).toContain("color: var(--link);");
    expect(block).toContain("text-decoration: underline 1px currentColor;");
    expect(css).not.toMatch(/\.markdown a:hover|\.markdown \[data-file-link\]:hover|color-mix\(in srgb, var\(--link\)/);
    for (const theme of [SOLID_COLOR_TOKENS, DARK_COLORS]) {
      for (const surface of ["--background", "--panel", "--hover-strong", "--settings-card"] as const) {
        expect(contrastRatio(theme["--link"], theme[surface])).toBeGreaterThanOrEqual(3);
      }
    }
    expect(SOLID_COLOR_TOKENS["--link"]).not.toBe(SOLID_COLOR_TOKENS["--foreground"]);
    expect(DARK_COLORS["--link"]).not.toBe(DARK_COLORS["--foreground"]);
    expect(read("../components/RouterStream.tsx")).not.toContain("ExternalLink");
  });

  it("separates interactive controls from their surroundings by fill, never by an outline", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    const visibleBorder = /^(?:hover:|active:|disabled:|aria-expanded:)?border-(?!0$|transparent$|b$|t$|[lrxy]$)/;
    for (const variant of ["default", "destructive", "outline", "ghost", "slot", "send"] as const) {
      expect(buttonVariants({ variant }).split(/\s+/).filter((c) => visibleBorder.test(c)), variant).toEqual([]);
    }
    expect(read("./input.tsx")).not.toMatch(/border-border-strong|disabled:border-disabled-border/);
    expect(read("../components/SearchField.tsx")).not.toMatch(/border-border-strong|border-list-field-line/);
    const css = read("../styles.css");
    const controls = /\.(?:btn-raised|btn-slot|info-action|info-select|info-toolbar-action|work-live-more|work-live-skip|work-report-file-chip|image-lightbox-close|image-lightbox-dock|tool-badge)\b/;
    const outlined: string[] = [];
    for (const [, selector = "", body = ""] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!controls.test(selector) || /:focus/.test(selector)) continue;
      for (const [decl] of body.matchAll(/border(?:-color)?:[^;]+;/g)) {
        if (!/:\s*(?:0|none|transparent|1px solid transparent);/.test(decl)) outlined.push(`${selector.trim()} → ${decl}`);
      }
    }
    expect(outlined).toEqual([]);
    const badge = css.slice(css.indexOf("  .tool-badge {"), css.indexOf("}", css.indexOf("  .tool-badge {")));
    expect(badge).toContain("border-radius: var(--radius-pill);");
  });

  it("keeps field focus outlines, a pill selector and coarse-pointer target sizes", () => {
    render(
      <>
        <Input aria-label="输入框" />
        <Textarea aria-label="多行" />
        <Textarea aria-label="Bare" variant="bare" />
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
    for (const el of [screen.getByRole("textbox", { name: "输入框" }), screen.getByRole("textbox", { name: "多行" })]) {
      const cls = classOf(el);
      expect(cls).toEqual(expect.arrayContaining(["border-transparent", "bg-slot-bg", "type-row"]));
      expect(cls.some((c) => /^focus(-visible)?:field-focus$/.test(c))).toBe(true);
      expect(el.className).not.toMatch(/border-2|primary|ring/);
    }
    expect(classOf(screen.getByRole("textbox", { name: "输入框" }))).toEqual(expect.arrayContaining(["rounded-pill", "h-8", "pointer-coarse:h-11"]));
    const radii = (name: string) => classOf(screen.getByRole("textbox", { name })).filter((c) => c.startsWith("rounded-"));
    expect(radii("输入框")).toEqual(["rounded-pill"]);
    expect(radii("多行")).toEqual(["rounded-panel"]);
    expect(radii("Bare")).toEqual([]);
    expect(classOf(screen.getByRole("combobox", { name: "下拉" }))).toEqual(expect.arrayContaining(["rounded-pill", "h-8", "pointer-coarse:h-11"]));
  });

  it("keeps the full model name and description available on desktop options", async () => {
    const name = "Long model name ".repeat(5) + "Pro";
    const description = "Supports long conversations";
    render(
      <Select defaultOpen>
        <SelectTrigger aria-label="Model"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="pro" title={description}>{name}</SelectItem>
        </SelectContent>
      </Select>,
    );
    const option = await screen.findByRole("option", { name });
    expect(option.title).toContain(name);
    expect(option.title).toContain(description);
  });

  it("uses a 20px menu and supports empty values", async () => {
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
    expect(panel).toEqual(expect.arrayContaining(["rounded-menu", "shadow-[var(--shadow-overlay)]"]));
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

  it("uses a solid rounded composer with no focus glow", () => {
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
    expect(rest).toContain("border-radius: var(--radius-shell)");
    expect(rest).toContain("background: var(--composer-surface)");
    expect(rest).not.toContain("box-shadow");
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
    expect(cls.join(" ")).not.toMatch(/primary/);
  });

  it("Button: 36px default, 32px sm and icon, 24px icon-xs, pill corners, and clean size-4/size-3 SVG defaults without size-pixel", () => {
    render(
      <>
        <Button>默认</Button>
        <Button size="sm">小</Button>
        <Button size="icon" aria-label="图标" />
        <Button size="icon-xs" aria-label="微图标" />
        <Button size="icon" aria-label="内嵌图标" />
      </>,
    );
    const def = screen.getByRole("button", { name: "默认" });
    expect(classOf(def)).toEqual(
      expect.arrayContaining(["h-9", "rounded-pill", "btn-primary", "type-control", "focus-visible:outline-2", "focus-visible:outline-border-focus", "[&_svg:not([class*='size-'])]:size-4"]),
    );
    expect(def.className).not.toMatch(/size-pixel/);
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toMatch(/\.send-button,\s*\.btn-primary \{[^}]*background-color: var\(--action-primary\);[^}]*color: var\(--action-ink\);/);
    expect(css).toMatch(/\.btn-primary:disabled \{\s*background-color: var\(--send-disabled\);/);
    expect(classOf(def)).not.toContain("outline-none");
    expect(def.className).not.toContain("border-2");
    expect(classOf(screen.getByRole("button", { name: "小" }))).toContain("h-8");
    expect(classOf(screen.getByRole("button", { name: "图标" }))).toContain("size-8");
    expect(classOf(screen.getByRole("button", { name: "微图标" }))).toEqual(
      expect.arrayContaining(["size-6", "rounded-pill", "[&_svg:not([class*='size-'])]:size-3"]),
    );
    expect(classOf(screen.getByRole("button", { name: "内嵌图标" }))).toEqual(expect.arrayContaining(["size-8", "rounded-pill"]));
  });

  it("uses the desktop primary fill for user text bubbles without recoloring attachment thumbnails", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toMatch(/\[data-shell="desktop"\] \[data-bubble\]\.bg-bubble-me\s*\{[^}]*background-color: var\(--action-primary\);[^}]*color: var\(--action-ink\);/);
    expect(css).toContain("--color-bubble-me: var(--panel);");
  });

  it("uses a 36 by 20 pill switch with a circular thumb", () => {
    render(<Switch aria-label="Notifications" checked={false} onCheckedChange={() => {}} />);
    const sw = screen.getByRole("switch", { name: "Notifications" });
    expect(classOf(sw)).toEqual(expect.arrayContaining(["h-5", "w-9", "rounded-pill", "switch-track-off", "touch-target", "focus-visible:outline-2", "focus-visible:outline-border-focus"]));
    expect(classOf(sw)).not.toContain("outline-none");
    expect(sw.className).not.toContain("border-2");
    expect(sw.firstElementChild).toHaveClass("switch-thumb", "rounded-pill", "translate-x-0");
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
      expect.arrayContaining(["disabled:bg-disabled", "disabled:text-disabled-foreground"]),
    );
    expect(classOf(screen.getByRole("button", { name: "Ghost" }))).toEqual(
      expect.arrayContaining(["active:bg-hover-strong", "disabled:bg-disabled", "disabled:text-disabled-foreground"]),
    );
    expect(classOf(screen.getByRole("button", { name: "Ghost" }))).not.toContain("disabled:bg-transparent");
    expect(classOf(screen.getByRole("button", { name: "Disabled icon" }))).toEqual(
      expect.arrayContaining(["text-foreground-soft", "disabled:bg-disabled", "disabled:text-disabled-foreground"]),
    );
    expect(classOf(screen.getByRole("textbox", { name: "Disabled input" }))).toEqual(
      expect.arrayContaining(["disabled:bg-disabled", "disabled:text-disabled-foreground"]),
    );
    expect(classOf(screen.getByRole("combobox", { name: "Disabled select" }))).toEqual(
      expect.arrayContaining(["hover:bg-hover-strong", "disabled:bg-disabled", "disabled:text-disabled-foreground"]),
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
    expect(screen.getByRole("switch", { name: "Disabled switch on" })).toHaveClass("desktop-switch");
    expect(css).toMatch(/:is\(\.desktop-switch, \.settings-switch\)\.switch-track-on:not\(:disabled\)[^{]*\{[^}]*background-color:\s*var\(--preferences-switch\)/);
  });


  it("--ring 使用中性焦点色", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toMatch(/--color-ring: var\(--ring\);/);
    expect(css).toMatch(/--ring: var\(--border-focus\);/);
    expect(css).toMatch(/--border-focus: #171717;/);
  });

  it("uses native fonts without font preloads", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toContain("--font-ui: -apple-system, BlinkMacSystemFont");
    expect(css).not.toContain("@font-face");
    expect(readFileSync("vite.config.ts", "utf8")).not.toContain("font/woff2");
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
    expect(readFileSync("src/web/components/Sidebar.tsx", "utf8")).toMatch(/pb-\[var\(--safe-bottom\)\]/);
    for (const file of ["Sidebar", "ProjectList", "WorkPanel", "ActiveTab", "CompletedTab", "InfoTab", "WorkerDetail", "Conversation", "WorkerConversation", "Composer", "RouterWorkbench", "RouterDecisionCard"]) {
      expect(readFileSync(`src/web/components/${file}.tsx`, "utf8"), `${file} 不直接写 env(`).not.toContain("env(");
    }
  });

  it("reserves the 44px drag strip only in the native Mac shell", () => {
    expect(css).toContain("--topbar-height: 44px;");
    expect(css).toContain('html[data-macos-app="true"] .window-controls-space');
    const swift = readFileSync("apps/macos/MainWindowController.swift", "utf8");
    expect(swift).toContain("webTopBarHeight: CGFloat = 44");
    expect(swift).toContain("webView.underPageBackgroundColor");
  });

  it("dims the full workspace behind the project drawer", () => {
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

    const { unmount: unmountSettings } = render(
      <Dialog open>
        <DialogContent workspace="settings" title="Settings">Body</DialogContent>
      </Dialog>,
    );
    const settingsOverlay = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!;
    expect(classOf(settingsOverlay)).toEqual(expect.arrayContaining(["inset-x-0", "top-0", "bottom-0", "settings-scrim", "bg-[rgb(28_25_23_/_0.46)]", "dark:bg-[rgb(0_0_0_/_0.58)]"]));
    expect(classOf(settingsOverlay)).not.toContain("drawer-scrim");
    expect(settingsOverlay.querySelector(".settings-window-strip[data-window-drag]")).not.toBeNull();
    unmountSettings();

    const { unmount: unmountDrawer } = render(
      <Dialog open>
        <DialogContent workspace="drawer" title="Drawer">Body</DialogContent>
      </Dialog>,
    );
    const drawerOverlay = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!;
    expect(classOf(drawerOverlay)).toEqual(expect.arrayContaining(["inset-x-0", "top-0", "bottom-0", "bg-transparent", "drawer-scrim"]));
    expect(classOf(drawerOverlay)).not.toContain("bg-[rgb(28_25_23_/_0.3)]");
    unmountDrawer();

    expect(css).toMatch(
      /\.drawer-scrim::before \{[^}]*inset: 0;/s,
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
    for (const file of ["Messages", "WorkPanel", "ActiveTab", "CompletedTab", "InfoTab", "WorkerDetail", "Sidebar", "ProjectList", "Composer", "Conversation", "RouterWorkbench", "RouterDecisionCard"]) {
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
    const bars = ":is(.messages, .sidebar-list, .right-rail-scroll, .router-timeline, .page-fade, .dialog-body-fade, [data-scrolls])";
    const thumb = "color-mix(in srgb, var(--foreground) 26%, transparent)";
    const rule = (selector: string) => css.split(`\n${selector} {`)[1]?.split("}")[0]?.replace(/\s+/g, " ").trim();
    expect(rule(bars)).toBe("scrollbar-width: thin; scrollbar-color: transparent transparent;");
    expect(rule("[data-scrolling]")).toBe(`scrollbar-color: ${thumb} transparent;`);
    expect(rule(`${bars}::-webkit-scrollbar`)).toBe("width: 6px; background: transparent;");
    expect(rule(`${bars}::-webkit-scrollbar-thumb`)).toBe("background: transparent; border-radius: 9999px;");
    expect(rule(`[data-scrolling]::-webkit-scrollbar-thumb,\n${bars}::-webkit-scrollbar-thumb:is(:hover, :active)`)).toBe(`background: ${thumb};`);
    const panelSrc = readFileSync("src/web/ui/panel.tsx", "utf8");
    expect(panelSrc, "panel.tsx").toContain("right-rail-scroll");
    expect(panelSrc, "panel.tsx").toContain("[contain:layout_style]");
    expect(panelSrc, "panel.tsx").not.toContain("[contain:strict]");
    for (const file of ["ActiveTab", "CompletedTab", "InfoTab"]) {
      const src = readFileSync(`src/web/components/${file}.tsx`, "utf8");
      expect(src, file).toContain("<PanelBody");
      expect(src, file).not.toContain("[contain:strict]");
    }
  });

  it("自动隐藏滚动条委托：捕获滚动事件标 data-scrolling，停滚后按 SCROLLBAR_IDLE_HIDE_MS 自动摘掉，卸载清定时器", () => {
    vi.useFakeTimers();
    try {
      const { unmount } = renderHook(() => useAutoHideScrollbars());
      const scroller = document.createElement("div");
      scroller.className = "sidebar-list";
      const target = document.createElement("div");
      target.dataset.scrolls = "";
      const ignored = document.createElement("div");
      document.body.append(scroller, target, ignored);

      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
        target.dispatchEvent(new Event("scroll"));
        ignored.dispatchEvent(new Event("scroll"));
      });
      expect(scroller.hasAttribute("data-scrolling")).toBe(true);
      expect(target.hasAttribute("data-scrolling")).toBe(true);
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
      target.remove();
      ignored.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});
