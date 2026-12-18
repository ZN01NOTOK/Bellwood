import { readFileSync } from "node:fs";
import { useState } from "react";
import type { SettingsDialogSection } from "../workbench-nav.ts";
// 设置弹窗右栏的宽度约束（docs/ui-standard.md 第 10 条）：任何宽度下行右边的按钮（Sign out、Show QR code、Sign in……）都完整可见。
// jsdom 不排版，所以这里守住的是让浏览器做对的那几个类名（根因：放不下的内容把右栏撑出弹窗，按钮被 overflow 裁掉）；真实排版的截图见 PR。
import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserSessionInfo } from "../../shared/index.ts";
import type { NotifySettings } from "../notify.ts";
import { FakeApi, makeSnapshot } from "../test-utils.ts";
import { SettingsDialogFixture } from "./settings-dialog-fixture.tsx";

const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";

const sessions: BrowserSessionInfo[] = [
  { id: "android", userAgent: ANDROID, createdAt: 0, lastSeenAt: Date.now(), current: false },
  { id: "mac", userAgent: MAC, createdAt: 0, lastSeenAt: Date.now(), current: true },
];
const notify: NotifySettings = { permission: "granted", enabled: false, setEnabled: vi.fn(async () => {}) };
const devices = {
  devices: [],
  onChanged: vi.fn(),
};

const classOf = (el: Element) => el.className.split(/\s+/);

beforeEach(() => {
  const api = new FakeApi(makeSnapshot({}));
  api.browserSessions = () => ({ status: 200, body: { sessions } });
  api.install();
});

function TestSettingsDialog() {
  const [section, setSection] = useState<SettingsDialogSection>("computers");
  return <SettingsDialogFixture open onOpenChange={() => {}} notify={notify} devices={devices} section={section} onSectionChange={setSection} />;
}

async function openSecurity() {
  const user = userEvent.setup();
  render(<TestSettingsDialog />);
  await user.click(screen.getByRole("tab", { name: "Security & Access" }));
  const panel = screen.getByRole("tabpanel", { name: "Security & Access" });
  await within(panel).findByText("Android Chrome");
  return panel;
}

const rowOf = (el: HTMLElement) => el.closest("[data-slot='settings-row']") as HTMLElement;
/** The value and control part of a SettingsRow (text actions, inputs): its second child. */
const controlsOf = (row: HTMLElement) => row.children[1] as HTMLElement;

describe("设置弹窗：右栏宽度跟着弹窗走，按钮不被挤出去", () => {
  it("右栏 min-w-0、内容列 settings-col + info-list grid-cols-1：内容再长也撑不开右栏", async () => {
    const panel = await openSecurity();
    expect(classOf(panel)).toContain("min-w-0");
    const scroller = panel.lastElementChild as HTMLElement;
    expect(classOf(scroller)).toEqual(expect.arrayContaining(["settings-scroll", "overflow-y-auto"]));
    const col = scroller.firstElementChild as HTMLElement;
    expect(classOf(col)).toContain("settings-col");
    const list = col.querySelector(".info-list") as HTMLElement;
    expect(classOf(list)).toContain("grid-cols-1");
    for (const group of within(panel).getAllByRole("region")) {
      if (classOf(group).includes("grid")) expect(classOf(group)).toContain("grid-cols-1");
    }
  });

  it("uses a dedicated modal surface, with accessible preference groups and a fixed close action", async () => {
    const user = userEvent.setup();
    render(<SettingsDialogFixture open onOpenChange={() => {}} notify={notify} devices={devices} section="general" />);
    const page = screen.getByRole("dialog", { name: "Settings" });
    expect(page).toHaveAttribute("data-page", "settings");
    expect(page).toHaveClass("settings-workspace");
    expect(document.querySelector("[data-slot='dialog-overlay']")).toHaveClass("settings-scrim");
    const panel = screen.getByRole("tabpanel", { name: "General" });
    expect(panel).toHaveClass("settings-sheet", "settings-ui", "shell-sheet");
    expect(within(panel).getByRole("button", { name: "Close" })).toBeInTheDocument();
    const groups = within(panel).getAllByRole("region");
    expect(groups.length).toBeGreaterThan(0);
    expect(within(panel).getByRole("region", { name: "Notifications" }).querySelector(".info-card")).not.toBeNull();
    for (const name of ["Interface scale", "Theme"] as const) {
      const trigger = within(panel).getByRole("combobox", { name });
      expect(trigger).toHaveClass("settings-value-trigger", "info-select");
      expect(trigger).toHaveAttribute("aria-expanded", "false");
    }
    expect(within(panel).queryByRole("listbox")).not.toBeInTheDocument();
    const scale = within(panel).getByRole("combobox", { name: "Interface scale" });
    await user.click(scale);
    const options = await screen.findByRole("listbox");
    expect(scale).toHaveAttribute("aria-controls", options.id);
    expect(scale).toHaveAttribute("aria-expanded", "true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(scale).toHaveAttribute("aria-expanded", "false"));
    expect(page).toBeInTheDocument();
  });

  it("会话那一行：Sign out 在行右边那块里，那块靠右、不收缩、不比行宽；左边名字和小字能收（截断、换行）让路", async () => {
    const panel = await openSecurity();
    const row = rowOf(within(panel).getByText("Android Chrome"));
    const controls = controlsOf(row);
    expect(within(controls).getByRole("button", { name: /^Sign out/ })).toBeVisible();
    expect(classOf(controls)).toEqual(expect.arrayContaining(["ml-auto", "shrink-0", "max-w-full"]));
    expect(classOf(row)).toContain("flex-wrap"); // Values and actions wrap to the next line instead of overflowing
    const left = row.firstElementChild as HTMLElement;
    expect(classOf(left)).toEqual(expect.arrayContaining(["min-w-28", "flex-1"]));
    const label = within(row).getByText("Android Chrome");
    expect(classOf(label)).toContain("truncate");
    expect(label).toHaveAttribute("title", "Android Chrome");
  });

  it("所有行的右边块（Show QR code、Sign out）都是同一套，Sign out all 挂在 Signed-in browsers 组头", async () => {
    const panel = await openSecurity();
    for (const name of ["Show QR code", "Sign out Mac Chrome"]) {
      const controls = controlsOf(rowOf(within(panel).getByRole("button", { name })));
      expect(classOf(controls)).toEqual(expect.arrayContaining(["ml-auto", "shrink-0", "max-w-full"]));
    }
    const browsers = within(panel).getByRole("region", { name: "Signed-in browsers" });
    expect(within(browsers).getByRole("button", { name: "Sign out all" }).closest(".info-heading")).not.toBeNull();
  });

  it("切到别的分类（General、Capabilities、Resources、Computers）右栏同一套约束", async () => {
    const user = userEvent.setup();
    render(<TestSettingsDialog />);
    for (const name of ["General", "Capabilities", "Resources", "Computers"]) {
      await user.click(screen.getByRole("tab", { name }));
      const panel = screen.getByRole("tabpanel", { name });
      expect(classOf(panel)).toContain("min-w-0");
      await waitFor(() => expect(classOf(panel.querySelector(".info-list")!)).toContain("grid-cols-1"));
    }
  });

  it("从别处点进能力页：defaultSection 直接落在 Capabilities", async () => {
    render(<SettingsDialogFixture open onOpenChange={() => {}} notify={notify} devices={devices} section="capabilities" />);
    expect(screen.getByRole("tab", { name: "Capabilities" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Project defaults" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("region", { name: "Shared" })).toBeInTheDocument();
  });

  it("pins every page title and Close in a fixed top bar outside the scrolling column, so Close never overlaps scrolled controls", async () => {
    const user = userEvent.setup();
    render(<TestSettingsDialog />);
    for (const name of ["General", "Providers", "Capabilities", "Resources", "Computers", "Security & Access"]) {
      await user.click(screen.getByRole("tab", { name }));
      const panel = screen.getByRole("tabpanel", { name });
      const bar = await waitFor(() => {
        const found = panel.querySelector<HTMLElement>(".settings-topbar");
        expect(found).not.toBeNull();
        return found!;
      });
      expect(within(bar).getByRole("heading", { name })).toBeInTheDocument();
      expect(within(bar).getByRole("button", { name: "Close" })).toBeInTheDocument();
      expect(bar.closest(".settings-scroll")).toBeNull();
    }
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toMatch(/\.settings-col,\s*\.settings-topbar,\s*\.settings-footer\s*\{[^}]*--settings-gutter:\s*max\(clamp\(1\.25rem,/);
    expect(css).toMatch(/\.settings-col\s*\{[^}]*margin-inline:\s*var\(--settings-gutter\);/);
    expect(css).toMatch(/\.settings-topbar\s*\{[^}]*height:\s*2\.75rem;[^}]*border-bottom:\s*1px solid var\(--settings-border\);/);
    expect(css).not.toMatch(/--settings-gutter-end/);
  });
});
