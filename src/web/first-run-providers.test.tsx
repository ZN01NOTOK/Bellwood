import { act, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_VENDORS, bundledModelCatalog, type AgentVendor, type VendorAvailability } from "../shared/index.ts";
import "./next/index.tsx";
import { App } from "./App.tsx";
import { resetQueryClient } from "./query-client.ts";
import { PROVIDERS_GUIDED_KEY } from "./shell-model.ts";
import { FakeApi, installFakeWebSocket, makeSnapshot } from "./test-utils.ts";

async function start(lookup: (vendor: AgentVendor) => VendorAvailability) {
  // A real first start already has the PM the daemon creates, so the snapshot keeps makeSnapshot's default PM.
  const api = new FakeApi(makeSnapshot());
  api.models = () => ({
    status: 200,
    body: { catalogs: AGENT_VENDORS.map((v) => ({ ...bundledModelCatalog(v), source: "vendor" as const, availability: lookup(v) })) },
  });
  api.install();
  installFakeWebSocket();
  await act(async () => render(<App />));
}

beforeEach(() => {
  resetQueryClient();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("first launch Providers guide", () => {
  it("opens Settings → Providers when nothing is installed, even though the daemon already created a PM", async () => {
    await start(() => "not_installed");
    const nav = await screen.findByRole("navigation", { name: "Settings sections" });
    expect(within(nav).getByRole("button", { name: "Providers" })).toHaveAttribute("aria-current", "true");
    expect(localStorage.getItem(PROVIDERS_GUIDED_KEY)).toBe("1");
  });

  it("stays closed when one provider is ready", async () => {
    await start((v) => (v === "codex" ? "available" : "not_installed"));
    await waitFor(() => expect(localStorage.getItem(PROVIDERS_GUIDED_KEY)).toBe("1"));
    await screen.findByRole("button", { name: "Settings" });
    expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
  });
});
