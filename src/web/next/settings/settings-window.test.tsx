import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_PATHS, type AccountStatusView, type DeviceId, type ResourcesSnapshot, type UpdateStatus } from "../../../shared/index.ts";
import { ANSWERED_NOTICE_MS, SETTLE_MS } from "../../limits.ts";
import type { NotifySettings } from "../../notify.ts";
import { ACCOUNT_QUERY_KEY, queryClient } from "../../query-client.ts";
import { RESOURCES_QUERY_KEY } from "../../resources-model.ts";
import { pointerClick } from "../../test-pointer.ts";
import { FakeApi, makeSnapshot } from "../../test-utils.ts";
import { UI_SCALE_KEY } from "../../ui-scale.ts";
import { installUiTheme, UI_THEME_KEY, useUiTheme } from "../../ui-theme.ts";
import { UPDATE_QUERY_KEY } from "../../update-model.ts";
import { dialogTabOf, sectionForDialogTab, useWorkbenchNav } from "../../workbench-nav.ts";
import { SettingsWindow } from "./index.tsx";

const RELEASES = "https://github.com/ZN01NOTOK/Bellwood/releases";
const FILE = `${RELEASES}/download/v0.7.0/Bellwood-macos-arm64.dmg`;
const base = { currentVersion: "0.6.0", installKind: "bundled", platformTarget: "macos-arm64", releaseUrl: `${RELEASES}/tag/v0.6.0`, checkedAt: 1_000 } as const;
const upToDate: UpdateStatus = { ...base, status: "up_to_date" };
const unavailable: UpdateStatus = { ...base, status: "unavailable" };
const newer = {
  ...base,
  status: "update_available",
  releaseUrl: `${RELEASES}/tag/v0.7.0`,
  latestVersion: "0.7.0",
  tagName: "v0.7.0",
  publishedAt: null,
  installer: { fileName: "Bellwood-macos-arm64.dmg", downloadUrl: FILE, sha256Url: `${FILE}.sha256` },
} as const satisfies UpdateStatus;

const DEVICES = { devices: [], onChanged: () => {} };
const granted: NotifySettings = { permission: "granted", enabled: true, setEnabled: async () => {} };

let api: FakeApi;
beforeEach(() => {
  api = new FakeApi(makeSnapshot({}));
  api.update = () => ({ status: 200, body: upToDate });
  api.install();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  delete document.documentElement.dataset.uiScale;
  delete document.documentElement.dataset.uiTheme;
  useUiTheme.setState("system");
});

/** The window over a page that scrolls, on the real address and history. */
function Workbench({ notify = granted, managed = true }: { notify?: NotifySettings; managed?: boolean }) {
  const { nav, openSettings, showSettingsSection, closeSettings } = useWorkbenchNav();
  const [text, setText] = useState("");
  return (
    <>
      <main data-testid="main">
        <button type="button" onClick={() => openSettings({ section: "scale" })}>Open Settings</button>
        <textarea aria-label="Message" value={text} onChange={(event) => setText(event.target.value)} />
      </main>
      <SettingsWindow
        open={nav.settings !== null}
        section={dialogTabOf(nav.settings?.section, managed)}
        onSectionChange={(next) => showSettingsSection(sectionForDialogTab(next, nav.settings?.section, managed))}
        onClose={closeSettings}
        notify={notify}
        devices={managed ? DEVICES : null}
      />
    </>
  );
}

const settings = () => screen.getByRole("dialog", { name: "Settings" });
const nav = () => within(settings()).getByRole("navigation");
const page = (name: string) => within(settings()).getByRole("region", { name });
const row = (name: string) => within(settings()).getByRole("group", { name });
const refresh = () => within(row("Version")).getByRole("button", { name: "Check for updates" });

/** A strip takes no press that began in its first half second. */
const stripSettled = () => act(() => new Promise((resolve) => setTimeout(resolve, SETTLE_MS)));

async function openWindow(props: Parameters<typeof Workbench>[0] = {}) {
  render(<Workbench {...props} />);
  await userEvent.click(screen.getByRole("button", { name: "Open Settings" }));
  return settings();
}

describe("Settings window", () => {
  it("opens over the main window, keeps what is there and returns the focus to what opened it", async () => {
    render(<Workbench />);
    const main = screen.getByTestId("main");
    await userEvent.type(screen.getByRole("textbox"), "half a message");
    main.scrollTop = 240;
    const opener = screen.getByRole("button", { name: "Open Settings" });
    opener.focus();
    await userEvent.keyboard("{Enter}");
    expect(within(nav()).getByRole("button", { name: "General" })).toHaveFocus();
    expect(window.location.hash).toBe("#/settings/scale");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("main")).toBe(main);
    expect(main.scrollTop).toBe(240);
    expect(screen.getByRole("textbox")).toHaveValue("half a message");
    expect(opener).toHaveFocus();
    expect(window.location.hash).toBe("");
  });

  it.each(["Close", "Back"])("closes with %s and opens again on the page it is asked for", async (way) => {
    await openWindow();
    await userEvent.click(within(nav()).getByRole("button", { name: "Channels" }));
    expect(window.location.hash).toBe("#/settings/channels");
    if (way === "Close") await userEvent.click(within(settings()).getByRole("button", { name: "Close" }));
    else act(() => window.history.back());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: "Open Settings" })).toHaveFocus();
    await userEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(page("General")).toBeInTheDocument();
  });

  it("walks the pages with the keyboard, and an unfinished page offers nothing but the way out", async () => {
    await openWindow();
    for (const name of ["Providers", "Channels", "Capabilities", "Resources", "Computers", "Security & Access"]) {
      await userEvent.tab();
      expect(within(nav()).getByRole("button", { name })).toHaveFocus();
      await userEvent.keyboard("{Enter}");
      expect(within(nav()).getByRole("button", { name })).toHaveAttribute("aria-current", "true");
      const body = page(name);
      expect(within(body).getByRole("status")).toHaveTextContent("Not ready yet");
      expect(within(body).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Close"]);
    }
    expect(within(settings()).queryByRole("region", { name: "General" })).toBeNull();
  });

  it.each([
    ["#/settings", "General"],
    ["#/settings/notifications", "General"],
    ["#/settings/updates", "General"],
    ["#/settings/capabilities", "Capabilities"],
  ])("opens the address %s on %s", (hash, name) => {
    window.history.replaceState(null, "", hash);
    render(<Workbench />);
    expect(page(name)).toBeInTheDocument();
  });

  it("leaves Computers out when this computer links no others", async () => {
    window.history.replaceState(null, "", "#/settings/computers");
    render(<Workbench managed={false} />);
    expect(page("General")).toBeInTheDocument();
    expect(within(nav()).queryByRole("button", { name: /Computers/ })).toBeNull();
    expect(api.callsTo("GET", new RegExp(`^${API_PATHS.account}$`))).toHaveLength(0);
  });

  it("counts what waits in Resources and Computers, and asks for no resources to do so", async () => {
    queryClient.setQueryData(RESOURCES_QUERY_KEY(""), { held: [], attentionCount: 2, totalDiskBytes: 0 } as unknown as ResourcesSnapshot);
    const approvals = [{ requestId: "r", device: { id: "d" as DeviceId, name: "Office iMac", platform: "darwin", fingerprint: "f" }, requestedAt: 0, expiresAt: 1, sas: null }];
    queryClient.setQueryData(ACCOUNT_QUERY_KEY, { state: "signed_in", approvals } as unknown as AccountStatusView);
    await openWindow();
    expect(within(nav()).getByRole("button", { name: "Resources, 2 waiting for you" })).toHaveTextContent("Resources2");
    expect(within(nav()).getByRole("button", { name: "Computers, 1 waiting for you" })).toHaveTextContent("Computers1");
    expect(within(nav()).getAllByRole("button", { name: /waiting/ })).toHaveLength(2);
    expect(api.callsTo("GET", /resources/)).toHaveLength(0);
  });
});

describe("General", () => {
  const choose = async (label: string, option: string) => {
    await userEvent.click(within(settings()).getByRole("combobox", { name: label }));
    await userEvent.click(within(await screen.findByRole("listbox")).getByRole("option", { name: option }));
  };

  it("applies the interface scale at once and keeps it, and Escape closes the open list before the window", async () => {
    await openWindow();
    const scale = within(settings()).getByRole("combobox", { name: "Interface scale" });
    expect(scale).toHaveTextContent("Default");
    await choose("Interface scale", "XL");
    expect(document.documentElement.dataset.uiScale).toBe("xl");
    expect(localStorage.getItem(UI_SCALE_KEY)).toBe("xl");
    expect(scale).toHaveTextContent("XL");
    await userEvent.click(scale);
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual(["Compact", "Default", "Large", "XL"]);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(settings()).toBeInTheDocument();
    expect(scale).toHaveFocus();
  });

  it("applies the theme at once and follows other tabs", async () => {
    const stop = installUiTheme();
    await openWindow();
    await choose("Theme", "Dark");
    expect(document.documentElement.dataset.uiTheme).toBe("dark");
    expect(localStorage.getItem(UI_THEME_KEY)).toBe("dark");
    localStorage.setItem(UI_THEME_KEY, "light");
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: UI_THEME_KEY })); });
    expect(within(settings()).getByRole("combobox", { name: "Theme" })).toHaveTextContent("Light");
    stop();
  });

  it("turns notifications on and off", async () => {
    const setEnabled = vi.fn(async () => {});
    await openWindow({ notify: { permission: "granted", enabled: true, setEnabled } });
    const notify = within(settings()).getByRole("switch", { name: "Notify me when it’s my turn" });
    expect(notify).toBeChecked();
    await userEvent.click(notify);
    expect(setEnabled).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each([
    ["denied", "Blocked by the browser"],
    ["unsupported", "This browser doesn't support notifications"],
    ["install", "In Safari, tap Add to Home Screen, then open the app from its icon"],
  ] as const)("says why notifications are %s in place of the switch", async (permission, text) => {
    await openWindow({ notify: { ...granted, permission, enabled: false } });
    expect(within(row("Notify me when it’s my turn")).getByText(text)).toBeInTheDocument();
    expect(within(settings()).queryByRole("switch")).toBeNull();
  });
});

describe("Version", () => {
  type Answer = { status: number; body: unknown };
  const version = () => within(row("Version"));
  const checks = () => api.callsTo("POST", /^\/api\/update\/check$/);
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  /** The window with a check that has been sent and waits for its answer. */
  async function checkFromKeyboard() {
    let resolve = (_: Answer) => {};
    api.updateCheck = () => new Promise<Answer>((done) => { resolve = done; }) as ReturnType<NonNullable<FakeApi["updateCheck"]>>;
    await openWindow();
    await version().findByText("0.6.0");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    act(() => refresh().focus());
    await user.keyboard("{Enter}");
    const answer = async (reply: Answer) => {
      await act(async () => resolve(reply));
      await pass(0);
    };
    return { user, answer };
  }

  it("shows a loader alone, then Up to date alone, and gives the focus back with the button", async () => {
    const { user, answer } = await checkFromKeyboard();
    expect(version().getByRole("img", { name: "Loading" })).toBeInTheDocument();
    expect(version().queryByText("0.6.0")).toBeNull();
    expect(version().queryByRole("button")).toBeNull();
    expect(settings()).toHaveFocus();
    await user.keyboard("{Enter} ");
    await answer({ status: 200, body: upToDate });
    expect(row("Version")).toHaveTextContent(/^VersionUp to date$/);
    expect(version().queryByRole("button")).toBeNull();
    expect(settings()).toHaveFocus();
    await pass(ANSWERED_NOTICE_MS);
    expect(version().getByText("0.6.0")).toBeInTheDocument();
    expect(refresh()).toHaveFocus();
    expect(checks()).toHaveLength(1);
  });

  it.each([
    ["Up to date", { status: 200, body: upToDate }],
    ["an update", { status: 200, body: newer }],
    ["a failure", { status: 500, body: { error: "boom" } }],
  ])("leaves the focus where it went while the check that ends with %s was running", async (_, reply) => {
    const { user, answer } = await checkFromKeyboard();
    await user.tab();
    const went = document.activeElement;
    expect(went).not.toBe(settings());
    expect(settings()).toContainElement(went as HTMLElement);
    await answer(reply);
    await pass(ANSWERED_NOTICE_MS);
    expect(version().getByRole("button")).toBeInTheDocument();
    expect(went).toHaveFocus();
  });

  it("goes on with a check while another page is open, and tells there is a failure on the way back", async () => {
    const { user, answer } = await checkFromKeyboard();
    const go = (name: string) => user.click(within(nav()).getByRole("button", { name }));
    await go("Channels");
    await go("General");
    expect(version().getByRole("img", { name: "Loading" })).toBeInTheDocument();
    expect(version().queryByRole("button")).toBeNull();
    await go("Channels");
    await answer({ status: 500, body: { error: "boom" } });
    expect(within(nav()).getByRole("button", { name: "Channels" })).toHaveFocus();
    await go("General");
    expect(within(settings()).getByRole("alert")).toHaveTextContent("Couldn’t check for updates");
    expect(within(nav()).getByRole("button", { name: "General" })).toHaveFocus();
    expect(checks()).toHaveLength(1);
  });

  it("keeps the open update and its checksum when a later check cannot reach the releases", async () => {
    api.update = () => ({ status: 200, body: newer });
    await openWindow();
    await userEvent.click(await version().findByRole("button", { name: "Update to 0.7.0" }));
    const checksum = within(settings()).getByRole("button", { name: "SHA-256" });
    act(() => checksum.focus());
    act(() => { queryClient.setQueryData(UPDATE_QUERY_KEY, unavailable); });
    expect(await within(settings()).findByRole("alert")).toHaveTextContent("Couldn’t check for updates");
    expect(checksum).toBeInTheDocument();
    expect(checksum).toHaveFocus();
    act(() => { queryClient.setQueryData(UPDATE_QUERY_KEY, upToDate); });
    await waitFor(() => expect(checksum).not.toBeInTheDocument());
    expect(refresh()).toHaveFocus();
  });

  it("moves the focus to the version when an open offer leaves with the row that had it", async () => {
    api.update = () => ({ status: 200, body: newer });
    await openWindow();
    await userEvent.click(await version().findByRole("button", { name: "Update to 0.7.0" }));
    act(() => within(settings()).getByRole("button", { name: "SHA-256" }).focus());
    act(() => { queryClient.setQueryData(UPDATE_QUERY_KEY, { ...newer, platformTarget: "other", installer: null }); });
    expect(await version().findByRole("button", { name: "Update to 0.7.0" })).toHaveFocus();
    act(() => within(settings()).getByRole("button", { name: "Release notes" }).focus());
    act(() => { queryClient.setQueryData(UPDATE_QUERY_KEY, upToDate); });
    await waitFor(() => expect(refresh()).toHaveFocus());
  });

  it("offers the update on the button that was pressed, and unfolds the download, its checksum and the notes", async () => {
    api.updateCheck = () => ({ status: 200, body: newer });
    const openTab = vi.spyOn(window, "open").mockReturnValue(null);
    await openWindow();
    await within(row("Version")).findByText("0.6.0");
    await userEvent.click(refresh());
    const update = await within(row("Version")).findByRole("button", { name: "Update to 0.7.0" });
    expect(update).toHaveFocus();
    expect(update).toHaveAttribute("aria-expanded", "false");
    expect(within(settings()).queryByRole("button", { name: "SHA-256" })).toBeNull();
    await userEvent.keyboard("{Enter}");
    expect(update).toHaveAttribute("aria-expanded", "true");
    expect(within(row("Download")).getByText("macOS")).toBeInTheDocument();
    for (const [name, url] of [[/Download/, FILE], ["SHA-256", `${FILE}.sha256`], ["Release notes", newer.releaseUrl]] as const) {
      await userEvent.click(within(settings()).getByRole("button", { name }));
      expect(openTab).toHaveBeenLastCalledWith(url, "_blank", "noopener,noreferrer");
    }
    await userEvent.click(update);
    expect(within(settings()).queryByRole("button", { name: "Release notes" })).toBeNull();
  });

  it("offers only the notes when the release has no installer for this computer", async () => {
    api.update = () => ({ status: 200, body: { ...newer, platformTarget: "other", installer: null } });
    await openWindow();
    await userEvent.click(await within(row("Version")).findByRole("button", { name: "Update to 0.7.0" }));
    expect(within(settings()).getByRole("button", { name: "Release notes" })).toBeInTheDocument();
    expect(within(settings()).queryByRole("button", { name: /Download|SHA-256/ })).toBeNull();
  });

  it("offers no update when it runs from source", async () => {
    api.update = () => ({ status: 200, body: { ...newer, installKind: "source" } });
    await openWindow();
    expect(await within(row("Version")).findByText("From source")).toBeInTheDocument();
    expect(within(row("Version")).queryByRole("button")).toBeNull();
  });

  it.each([
    ["the server refuses", { status: 500, body: { error: "boom" } }],
    ["it cannot reach the releases", { status: 200, body: unavailable }],
  ])("keeps the version when %s, and Try again works once it can", async (_, reply) => {
    let answers = 0;
    api.updateCheck = () => (++answers < 3 ? reply : { status: 200, body: upToDate });
    await openWindow();
    await within(row("Version")).findByText("0.6.0");
    await userEvent.click(refresh());
    const strip = await within(settings()).findByRole("alert");
    expect(strip).toHaveTextContent("Couldn’t check for updates");
    expect(within(row("Version")).getByText("0.6.0")).toBeInTheDocument();
    await stripSettled();
    await pointerClick(within(strip).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(answers).toBe(2));
    expect(within(settings()).getByRole("alert")).toBeInTheDocument();
    await stripSettled();
    await pointerClick(within(settings()).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(within(settings()).queryByRole("alert")).toBeNull());
    expect(answers).toBe(3);
    expect(row("Version")).toHaveTextContent(/^VersionUp to date$/);
    await waitFor(() => expect(refresh()).toHaveFocus(), { timeout: ANSWERED_NOTICE_MS + 1_000 });
  });

  it("keeps a dismissed failure away until the next check, and drops it when a later answer works", async () => {
    api.update = () => ({ status: 404, body: { error: "not found" } });
    await openWindow();
    await stripSettled();
    await pointerClick(await within(settings()).findByRole("button", { name: "Dismiss" }));
    expect(within(settings()).queryByRole("alert")).toBeNull();
    expect(refresh()).toHaveFocus();
    await userEvent.click(refresh());
    expect(await within(settings()).findByRole("alert")).toBeInTheDocument();
    act(() => { queryClient.setQueryData(UPDATE_QUERY_KEY, upToDate, { updatedAt: Date.now() + 1 }); });
    await waitFor(() => expect(within(settings()).queryByRole("alert")).toBeNull());
    expect(within(row("Version")).getByText("0.6.0")).toBeInTheDocument();
  });
});
