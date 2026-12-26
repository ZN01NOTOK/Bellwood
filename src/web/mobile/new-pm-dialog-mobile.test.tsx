import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_AGENT_VENDOR, serverInfoFor } from "../../shared/index.ts";
import { createClient } from "../client.ts";
import { ModelCatalogProvider } from "../models.tsx";
import { NewProject } from "../next/workbench/create/NewProject.tsx";
import { NewPmDialog, type NewPmDevice } from "../components/NewPmDialog.tsx";
import { LOCAL_DEVICE } from "../devices.ts";
import { FakeApi, makeSnapshot } from "../test-utils.ts";
import { MOBILE_SHELL_QUERY } from "../useMediaQuery.ts";

function installViewport(mobile: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: mobile && query === MOBILE_SHELL_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

function makeLocalDevice(folderPicker = true): NewPmDevice {
  return {
    key: LOCAL_DEVICE,
    name: "MacBook Pro",
    status: "online",
    client: createClient(null),
    server: { ...serverInfoFor("darwin"), folderPicker },
  };
}

describe("NewPmDialog mobile full-screen & desktop parity", () => {
  let api: FakeApi;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    api = new FakeApi(makeSnapshot());
    api.install();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders full-screen safe-area & keyboard-aware layout on mobile with ghost 44px close button and scrollable body", async () => {
    installViewport(true);
    const user = userEvent.setup();
    const onOpenChange = vi.fn();

    render(
      <NewPmDialog
        open
        devices={[makeLocalDevice(true)]}
        defaultDevice={LOCAL_DEVICE}
        onOpenChange={onOpenChange}
        onCreated={() => {}}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "New project manager" });
    expect(dialog).toHaveClass("fixed", "inset-0", "overflow-hidden");
    expect(dialog.className).toContain("pt-[var(--safe-top)]");
    expect(dialog.className).toContain("pb-[max(var(--safe-bottom),var(--kb-inset))]");
    expect(dialog.className).not.toContain("max-w-120");
    expect(dialog.className).not.toContain("w-[calc(100%-3rem)]");
    expect(dialog.className).not.toContain("rounded-panel");

    const nameInput = within(dialog).getByRole("textbox", { name: "Name" });
    expect(nameInput).not.toHaveFocus();
    expect(nameInput.className).not.toContain("w-60");

    const folderInput = within(dialog).getByRole("textbox", { name: "Main folder" });
    expect(folderInput.className).not.toContain("w-60");

    const closeBtn = within(dialog).getByRole("button", { name: "Close" });
    expect(closeBtn).toHaveClass("touch-target", "text-foreground-soft");
    expect(closeBtn.className).not.toMatch(/(^|\s)bg-/);
    expect(closeBtn.className).not.toMatch(/(?:^|\s)border(?:-\S+)?(?=\s|$)/);

    const body = dialog.querySelector<HTMLElement>('[data-slot="dialog-body"]')!;
    expect(body).toHaveClass("overflow-y-auto", "overflow-x-hidden", "overscroll-y-contain");

    const createBtn = within(dialog).getByRole("button", { name: "Create" });
    expect(body).not.toContainElement(createBtn);
    expect(createBtn.closest('[data-slot="dialog-footer"]')).not.toBeNull();
    expect(createBtn).toHaveClass("w-full", "h-11");

    await user.click(closeBtn);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("disables autoCapitalize, autoCorrect, and spellCheck on non-prose inputs (Main folder & Custom model)", async () => {
    installViewport(true);
    const user = userEvent.setup();

    render(
      <NewPmDialog
        open
        devices={[makeLocalDevice(false)]}
        defaultDevice={LOCAL_DEVICE}
        onOpenChange={() => {}}
        onCreated={() => {}}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "New project manager" });
    const folderInput = within(dialog).getByRole("textbox", { name: "Main folder" });
    expect(folderInput).toHaveAttribute("autocapitalize", "none");
    expect(folderInput).toHaveAttribute("autocorrect", "off");
    expect(folderInput).toHaveAttribute("spellcheck", "false");

    await user.click(within(dialog).getByRole("button", { name: "More settings" }));
    const modelSelect = within(dialog).getByRole("combobox", { name: "Model" });
    await user.click(modelSelect);
    await user.click(await screen.findByRole("option", { name: /Custom/i }));

    const customModelInput = within(dialog).getByRole("textbox", { name: "Model name" });
    expect(customModelInput).toHaveAttribute("autocapitalize", "none");
    expect(customModelInput).toHaveAttribute("autocorrect", "off");
    expect(customModelInput).toHaveAttribute("spellcheck", "false");
    expect(customModelInput.className).not.toContain("w-60");
  });

  it("submits NewPmDialog form end-to-end on mobile", async () => {
    installViewport(true);
    const user = userEvent.setup();
    const onCreated = vi.fn();

    render(
      <NewPmDialog
        open
        devices={[makeLocalDevice(false)]}
        defaultDevice={LOCAL_DEVICE}
        onOpenChange={() => {}}
        onCreated={onCreated}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "New project manager" });
    const createBtn = within(dialog).getByRole("button", { name: "Create" });
    expect(createBtn).toBeDisabled();

    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "  Mobile PM  ");
    await user.type(within(dialog).getByRole("textbox", { name: "Main folder" }), "/Users/dev/project");
    expect(within(dialog).queryByRole("combobox", { name: "Mode" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "More settings" }));
    await user.type(within(dialog).getByRole("textbox", { name: "Memory" }), "Ship cleanly.");

    expect(createBtn).toBeEnabled();
    await user.click(createBtn);

    await waitFor(() => expect(api.callsTo("POST", /^\/api\/pms$/)).toHaveLength(1));
    expect(api.callsTo("POST", /^\/api\/pms$/)[0]?.body).toEqual({
      name: "Mobile PM",
      folder: "/Users/dev/project",
      vendor: DEFAULT_AGENT_VENDOR,
      persona: "Ship cleanly.",
    });
    expect(onCreated).toHaveBeenCalledWith(LOCAL_DEVICE, expect.any(Number));
  });

  it("autofocuses Name and creates a project manager from the desktop dialog", async () => {
    installViewport(false);
    const user = userEvent.setup();
    const onCreated = vi.fn();

    render(
      <ModelCatalogProvider>
        <NewProject visible devices={[makeLocalDevice()]} defaultDevice={LOCAL_DEVICE}
          onProviders={vi.fn()} onClose={vi.fn()} onCreated={onCreated} />
      </ModelCatalogProvider>,
    );

    const dialog = screen.getByRole("dialog", { name: "New project manager" });
    expect(dialog).not.toHaveAttribute("data-fullscreen");

    const nameInput = within(dialog).getByRole("textbox", { name: "Name" });
    await waitFor(() => expect(nameInput).toHaveFocus());
    expect(nameInput).toBeVisible();

    await user.click(within(dialog).getByRole("button", { name: "Main folder" }));
    const folderInput = await screen.findByRole("textbox", { name: "Folder path" });
    expect(folderInput).toBeVisible();
    expect(screen.getByRole("button", { name: "Choose…" })).toBeVisible();
    expect(folderInput).toHaveAttribute("autocapitalize", "none");
    expect(folderInput).toHaveAttribute("autocorrect", "off");
    expect(folderInput).toHaveAttribute("spellcheck", "false");

    await user.keyboard("{Escape}");
    const createBtn = within(dialog).getByRole("button", { name: "Create" });
    expect(createBtn).toHaveAttribute("aria-disabled", "true");

    await user.type(nameInput, "Desktop PM");
    await waitFor(() => expect(createBtn).not.toHaveAttribute("aria-disabled", "true"));
    await user.click(createBtn);
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(LOCAL_DEVICE, expect.any(Number)));
    expect(api.callsTo("POST", /^\/api\/pms$/).map(call => call.body)).toEqual([
      expect.objectContaining({ name: "Desktop PM" }),
    ]);
  });
});
