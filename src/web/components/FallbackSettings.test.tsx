import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { AGENT_VENDORS, bundledModelCatalog, type Pm } from "../../shared/index.ts";
import { serverInfoFor } from "../../shared/server-info.ts";
import { ApiError, type HubClient } from "../client.ts";
import { DeviceScope } from "../device-scope.tsx";
import type { ProvidersSettingModel } from "../settings-model.ts";
import { makePm } from "../test-utils.ts";
import { PmFallbackRow, ProvidersFallbackGroup } from "./FallbackSettings.tsx";

function wrap(client: Partial<HubClient>, children: ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <DeviceScope client={client as HubClient} server={serverInfoFor("darwin")}>
        {children}
      </DeviceScope>
    </QueryClientProvider>,
  );
}

async function pick(name: string) {
  await userEvent.click(screen.getByRole("combobox", { name: "Fallback" }));
  await userEvent.click(await screen.findByRole("option", { name }));
}

describe("PM Fallback in Info > Model", () => {
  it("defaults to the computer's Fallback and saves a pick right away", async () => {
    const putPmFallback = vi.fn((pmId: number, body: { vendor: Pm["fallback"] & string }) => Promise.resolve({ pm: makePm({ id: pmId, fallback: body.vendor }) }));
    wrap({ putPmFallback }, <PmFallbackRow pm={makePm({ id: 4 })} defaultFallback="codex" disabled={false} />);
    const trigger = screen.getByRole("combobox", { name: "Fallback" });
    expect(trigger).toHaveTextContent("Default (Codex)");
    await userEvent.click(trigger);
    const options = within(await screen.findByRole("listbox")).getAllByRole("option").map((o) => o.textContent);
    expect(options.slice(0, 2)).toEqual(["Default (Codex)", "Off"]);
    expect(options).toHaveLength(1 + AGENT_VENDORS.length);
    expect(options).not.toContain("Claude Code");
    await userEvent.click(screen.getByRole("option", { name: "Off" }));
    expect(putPmFallback).toHaveBeenCalledWith(4, { vendor: "off" });
    expect(screen.getByRole("combobox", { name: "Fallback" })).toHaveTextContent("Off");
  });

  it("is disabled for an archived or offline PM", () => {
    wrap({}, <PmFallbackRow pm={makePm({ id: 4, fallback: "agy" })} defaultFallback="off" disabled />);
    const trigger = screen.getByRole("combobox", { name: "Fallback" });
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveTextContent("Antigravity");
  });

  it("puts the saved value back and shows the error when saving fails", async () => {
    const putPmFallback = vi.fn(() => Promise.reject(new ApiError(409, { code: null, text: "Couldn't save", raw: "conflict" })));
    wrap({ putPmFallback }, <PmFallbackRow pm={makePm({ id: 4 })} defaultFallback="off" disabled={false} />);
    await pick("Codex");
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save");
    expect(screen.getByRole("combobox", { name: "Fallback" })).toHaveTextContent("Default (Off)");
  });
});

describe("Fallback in Settings > Providers", () => {
  it("lists the selected computer's usable providers and saves through its own client", async () => {
    const catalogs = [
      { ...bundledModelCatalog("claude"), availability: "available" as const },
      { ...bundledModelCatalog("codex"), availability: "available" as const },
      { ...bundledModelCatalog("kimi"), availability: "signed_out" as const },
    ];
    const putFallback = vi.fn((body: { vendor: string }) => Promise.resolve(body));
    const targetClient = { device: "remote", fetchModels: vi.fn(() => Promise.resolve({ catalogs })), putFallback } as unknown as HubClient;
    const model = { fallback: "off", deviceKey: "remote", targetClient } as unknown as ProvidersSettingModel;
    wrap({}, <ProvidersFallbackGroup model={model} />);
    expect(targetClient.fetchModels).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("combobox", { name: "Fallback" }));
    await waitFor(() => expect(targetClient.fetchModels).toHaveBeenCalled());
    await waitFor(() => expect(within(screen.getByRole("listbox")).getAllByRole("option").map((o) => o.textContent)).toEqual(["Off", "Claude Code", "Codex"]));
    await userEvent.click(screen.getByRole("option", { name: "Codex" }));
    expect(putFallback).toHaveBeenCalledWith({ vendor: "codex" });
    expect(screen.getByRole("combobox", { name: "Fallback" })).toHaveTextContent("Codex");
  });
});
