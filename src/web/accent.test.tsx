// 强调色跟着当前会话的项目经理走（docs/ui-standard.md 第 4 条）；不属于任何项目经理的地方是中性的。
import { readFileSync } from "node:fs";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { StateSnapshot } from "../shared/index.ts";
import { App } from "./App.tsx";
import { useUiTheme } from "./ui-theme.ts";
import { jellyColorOf } from "../shared/slimes.ts";
import { FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makeMessage, makePm, makeSession, makeSnapshot, openFirstConversation } from "./test-utils.ts";

import { defaultLookOf } from "../shared/slimes.ts";
async function boot(snapshot: StateSnapshot) {
  window.history.replaceState(null, "", "/");
  openFirstConversation(snapshot);
  new FakeApi(snapshot).install();
  installFakeWebSocket();
  render(<App />);
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
}

const two = () =>
  makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "老马" })],
    conversations: [
      makeConvSnapshot([makeMessage({ id: 1, conversationId: 1, text: "好的", createdAt: 30_000 })], { conversation: { id: 1, pmId: 1, title: "小林" } }),
      makeConvSnapshot([makeMessage({ id: 2, conversationId: 2, text: "收到", createdAt: 20_000 })], { conversation: { id: 2, pmId: 2, title: "老马" } }),
    ],
    sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }), makeSession({ sessionId: 2, conversationId: 2, pmId: 2 })],
  });

/** 往上找第一个设了 --primary 的祖先。 */
const nav = () => screen.getByRole("region", { name: "Project managers" });
const scopeOf = (el: HTMLElement) => el.closest<HTMLElement>("[data-accent]");

describe("强调色跟着项目经理", () => {
  it("对话页在项目经理的颜色里；换一个项目经理，颜色跟着换；左栏不在里面", async () => {
    await boot(two());
    const main = await screen.findByRole("main");
    const first = scopeOf(main)!;
    expect(first).not.toBeNull();
    expect(first.style.getPropertyValue("--primary")).toBe(jellyColorOf(defaultLookOf(1).color).accent);
    expect(first.style.getPropertyValue("--primary-foreground")).toBe(jellyColorOf(defaultLookOf(1).color).accentForeground);
    expect(scopeOf(screen.getByRole("navigation", { name: "Workspace" }))).toBeNull();
    expect(scopeOf(nav())).toBeNull();

    await userEvent.click(within(nav()).getAllByRole("button", { name: /小林/ }).find((b) => !b.closest(".row-shortcuts"))!);
    await waitFor(() => expect(scopeOf(screen.getByRole("main"))!.style.getPropertyValue("--primary")).toBe(jellyColorOf(defaultLookOf(1).color).accent));
    await userEvent.click(within(nav()).getAllByRole("button", { name: /老马/ }).find((b) => !b.closest(".row-shortcuts"))!);
    await waitFor(() => expect(scopeOf(screen.getByRole("main"))!.style.getPropertyValue("--primary")).toBe(jellyColorOf(defaultLookOf(2).color).accent));
  });

  it("restores the project accent after leaving Carbon", async () => {
    await boot(two());
    const scope = scopeOf(await screen.findByRole("main"))!;
    try {
      for (const theme of ["carbon", "bay", "carbon", "original"] as const) {
        act(() => useUiTheme.setState(theme));
        expect(scope.style.getPropertyValue("--primary")).toBe(theme === "carbon" ? "" : jellyColorOf(defaultLookOf(1).color).accent);
      }
    } finally {
      act(() => useUiTheme.setState("original"));
    }
  });

  it("mixes the project accent into white for light themes and uses the open surface for Carbon", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).not.toMatch(/d6336c/i);
    expect(css).toMatch(/--primary: var\(--brand-ink\);/);
    expect(css).toMatch(/--color-bubble-me: color-mix\(in srgb, var\(--primary\) var\(--mix-bubble-me\), #ffffff\);/);
    expect(css).toMatch(/--color-bubble-me-foreground: var\(--foreground\);/);
    expect(css).toMatch(/html\[data-ui-theme="carbon"\]\s*\{\s*\.bg-bubble-me\s*\{\s*background-color: var\(--open\);/);
  });

  it("已清理 FruitTint 与旧果冻混色变量：styles.css 不含混色表面或 tint-fade，不写 * { transition }", async () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    for (const removed of ["--color-surface-chat", "--color-surface-sidebar", "--color-line", "--color-jelly", "--mix-chat", "--mix-sidebar", "--mix-line", ".tint-fade"]) {
      expect(css).not.toContain(removed);
    }
    expect(css).not.toMatch(/(^|[},])\s*\*\s*\{[^}]*transition/m);
    const scopeMod = await import("./lib/accent-scope.tsx");
    expect("FruitTint" in scopeMod).toBe(false);
  });

  it("不属于任何项目经理的地方（左栏、加载页）不写主色", () => {
    expect(readFileSync("src/web/components/AppRail.tsx", "utf8")).not.toMatch(/\b(?:bg|text)-primary\b(?!-)/);
    expect(readFileSync("src/web/components/ProjectList.tsx", "utf8")).not.toMatch(/\b(?:bg|text)-primary\b(?!-)/);
    expect(readFileSync("src/web/App.tsx", "utf8")).not.toMatch(/\btext-primary\b(?!-)/);
  });
});

describe("弹窗", () => {
  it("会话里打开的弹窗渲染在会话的容器里，强调色跟着；会话外的不带", async () => {
    const { AccentScope } = await import("./lib/accent-scope.tsx");
    const { Dialog, DialogContent } = await import("./ui/dialog.tsx");
    render(
      <AccentScope color={defaultLookOf(2).color}>
        <Dialog open>
          <DialogContent title="在会话里">内容</DialogContent>
        </Dialog>
      </AccentScope>,
    );
    const inside = screen.getByRole("dialog", { name: "在会话里" });
    expect(scopeOf(inside)?.style.getPropertyValue("--primary")).toBe(jellyColorOf(defaultLookOf(2).color).accent);
  });
});
