import { useState } from "react";
import type { SettingsDialogSection } from "../workbench-nav.ts";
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
  await user.click(screen.getByRole("button", { name: "Security & Access" }));
  const panel = screen.getByRole("region", { name: "Security & Access" });
  await within(panel).findByText("Android Chrome");
  return panel;
}

describe("Desktop settings window", () => {
  it("uses a dedicated modal surface, with accessible preference groups and a fixed close action", async () => {
    const user = userEvent.setup();
    render(<SettingsDialogFixture open onOpenChange={() => {}} notify={notify} devices={devices} section="general" />);
    const page = screen.getByRole("dialog", { name: "Settings" });
    expect(page).toHaveAttribute("data-width", "settings");
    expect(page).toHaveClass("t-window");
    expect(document.querySelector(".t-scrim")).toBeInTheDocument();
    const panel = screen.getByRole("region", { name: "General" });
    expect(panel).toHaveClass("t-panel");
    expect(within(panel).getByRole("button", { name: "Close" })).toBeVisible();
    expect(within(panel).getByRole("switch")).toHaveAccessibleName("Notify me when it’s my turn");
    for (const name of ["Interface scale", "Theme"] as const) {
      const trigger = within(panel).getByRole("combobox", { name });
      expect(trigger).toHaveClass("t-select");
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

  it("keeps the sign-out menu with its browser and the bulk action outside the rows", async () => {
    const panel = await openSecurity();
    const bulk = within(panel).getByRole("button", { name: "Sign out all" });
    expect(bulk.closest("[role=group]")).toBeNull();
    expect(within(panel).getByRole("button", { name: "Sign in on another device" })).toBeVisible();
    for (const name of ["Mac Chrome", "Android Chrome"]) {
      const row = within(panel).getByRole("group", { name });
      expect(row).toHaveClass("t-set-row");
      await userEvent.click(within(row).getByRole("button", { name: "More for " + name }));
      expect(await screen.findByRole("menuitem", { name: "Sign out" })).toBeVisible();
      await userEvent.keyboard("{Escape}");
    }
  });

  it("opens directly on Capabilities with project defaults selected", async () => {
    render(<SettingsDialogFixture open onOpenChange={() => {}} notify={notify} devices={devices} section="capabilities" />);
    expect(screen.getByRole("button", { name: "Capabilities" })).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("combobox", { name: "Applies to" })).toHaveTextContent("Project defaults");
    expect(await screen.findByRole("searchbox", { name: "Search capabilities" })).toBeVisible();
  });

  it("pins every page title and Close in a fixed top bar outside the scrolling column, so Close never overlaps scrolled controls", async () => {
    const user = userEvent.setup();
    render(<TestSettingsDialog />);
    for (const name of ["General", "Providers", "Channels", "Capabilities", "Resources", "Computers", "Security & Access"]) {
      await user.click(screen.getByRole("button", { name }));
      const panel = screen.getByRole("region", { name });
      const bar = panel.querySelector("header")!;
      expect(within(bar).getByRole("heading", { name })).toBeInTheDocument();
      expect(within(bar).getByRole("button", { name: "Close" })).toBeInTheDocument();
      expect(bar.closest(".t-panel-body")).toBeNull();
    }
  });
});
