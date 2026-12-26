import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_VENDORS, bundledModelCatalog, type AgentVendor, type ModelCatalog, type RouterSettings, type VendorAvailability } from "../shared/index.ts";
import { AgentRows, type AgentDraft } from "./components/AgentRows.tsx";
import { RouterModel } from "./next/chat/router/RouterModel.tsx";
import { pointerClick } from "./test-pointer.ts";
import { RouterModelPicker } from "./components/RouterModelPicker.tsx";
import { ModelCatalogProvider, isCatalogLoading, modelsQueryKey, useModelCatalog, useModelCatalogs, useRevalidateModels, useServerModelCatalogs } from "./models.tsx";
import { queryClient, resetQueryClient } from "./query-client.ts";
import { FakeApi, makeSnapshot } from "./test-utils.ts";

beforeAll(() => {
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
});

const catalogsOf = (lookup: (vendor: AgentVendor) => VendorAvailability): ModelCatalog[] =>
  AGENT_VENDORS.map((vendor) => ({ ...bundledModelCatalog(vendor), source: "vendor" as const, availability: lookup(vendor) }));

const codexOnly = catalogsOf((vendor) => (vendor === "codex" ? "available" : "not_installed"));

function CatalogProbe() {
  const server = useServerModelCatalogs({ enabled: true });
  const catalogs = useModelCatalogs();
  const revalidate = useRevalidateModels();
  const codex = catalogs.find((c) => c.vendor === "codex")?.availability ?? "missing";
  return (
    <div>
      <output data-testid="server-count">{server === undefined ? "undefined" : String(server.length)}</output>
      <output data-testid="codex-availability">{codex}</output>
      <button type="button" onClick={revalidate}>
        Revalidate
      </button>
    </div>
  );
}

function LateConsumerHarness() {
  const [showSecond, setShowSecond] = useState(false);
  const server = useServerModelCatalogs({ enabled: true });
  return (
    <div>
      <output data-testid="first-state">{server === undefined ? "undefined" : String(server.length)}</output>
      <button type="button" onClick={() => setShowSecond(true)}>
        Mount second
      </button>
      {showSecond && <SecondConsumer />}
    </div>
  );
}

function SecondConsumer() {
  const catalogs = useModelCatalogs();
  const codex = catalogs.find((c) => c.vendor === "codex")?.availability ?? "missing";
  return <output data-testid="second-codex">{codex}</output>;
}

beforeEach(() => {
  resetQueryClient();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("models query failure recovery", () => {
  it("does not cache a failed /api/models fetch as fresh empty data and recovers on immediate revalidate", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const api = new FakeApi(makeSnapshot());
      let fail = true;
      api.models = () =>
        fail
          ? { status: 500, body: { error: "temporary failure" } }
          : { status: 200, body: { catalogs: codexOnly } };
      api.install();

      const user = userEvent.setup();
      render(
        <ModelCatalogProvider>
          <CatalogProbe />
        </ModelCatalogProvider>,
      );

      await waitFor(() => expect(api.callsTo("GET", /^\/api\/models$/)).toHaveLength(1));
      await waitFor(() => expect(queryClient.getQueryState(modelsQueryKey(""))?.status).toBe("error"));
      expect(queryClient.getQueryState(modelsQueryKey(""))?.data).toBeUndefined();
      expect(screen.getByTestId("server-count")).toHaveTextContent("undefined");

      fail = false;
      await user.click(screen.getByRole("button", { name: "Revalidate" }));

      await waitFor(() => expect(api.callsTo("GET", /^\/api\/models$/)).toHaveLength(2));
      await waitFor(() => expect(screen.getByTestId("codex-availability")).toHaveTextContent("available"));
      expect(screen.getByTestId("server-count")).toHaveTextContent(String(AGENT_VENDORS.length));
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("retries /api/models when another consumer mounts within MODEL_CATALOG_REVALIDATE_MS after a failure", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const api = new FakeApi(makeSnapshot());
      let fail = true;
      api.models = () =>
        fail
          ? { status: 500, body: { error: "temporary failure" } }
          : { status: 200, body: { catalogs: codexOnly } };
      api.install();

      const user = userEvent.setup();
      render(
        <ModelCatalogProvider>
          <LateConsumerHarness />
        </ModelCatalogProvider>,
      );

      await waitFor(() => expect(api.callsTo("GET", /^\/api\/models$/)).toHaveLength(1));
      await waitFor(() => expect(queryClient.getQueryState(modelsQueryKey(""))?.status).toBe("error"));

      fail = false;
      await user.click(screen.getByRole("button", { name: "Mount second" }));

      await waitFor(() => expect(api.callsTo("GET", /^\/api\/models$/)).toHaveLength(2));
      await waitFor(() => expect(screen.getByTestId("second-codex")).toHaveTextContent("available"));
    } finally {
      nowSpy.mockRestore();
    }
  });
});

function deferredResponse<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function liveAgyModels(): ModelCatalog[] {
  return AGENT_VENDORS.map((vendor) =>
    vendor === "agy"
      ? {
          ...bundledModelCatalog("agy"),
          source: "vendor",
          availability: "available",
          models: [
            { id: "gemini-4-neon", label: "Gemini 4 Neon", description: null, efforts: ["low", "medium", "high", "xhigh"] },
            { id: "gemini-4-carbon", label: "Gemini 4 Carbon", description: null, efforts: ["low", "medium", "high"] },
            { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", description: null, efforts: ["low", "medium", "high", "xhigh"] },
          ],
          defaultModel: "Gemini 4 Neon",
          defaultModelId: "gemini-4-neon",
        }
      : { ...bundledModelCatalog(vendor), source: "vendor", availability: "available" },
  );
}

describe("model catalog loading states and reference stability", () => {
  it("keeps useModelCatalogs and useModelCatalog references stable while loading and on fallback", async () => {
    const gate = deferredResponse<{ status: number; body: { catalogs: ModelCatalog[] } }>();
    const api = new FakeApi(makeSnapshot());
    api.models = () => gate.promise;
    api.install();

    const seenLists: Array<readonly ModelCatalog[]> = [];
    const seenAgy: ModelCatalog[] = [];
    function StabilityProbe({ tick }: { tick: number }) {
      const catalogs = useModelCatalogs();
      const agy = useModelCatalog("agy");
      seenLists.push(catalogs);
      seenAgy.push(agy);
      return <output data-testid="tick">{`${tick}:${isCatalogLoading(agy)}`}</output>;
    }

    const view = render(
      <ModelCatalogProvider>
        <StabilityProbe tick={1} />
      </ModelCatalogProvider>,
    );
    view.rerender(
      <ModelCatalogProvider>
        <StabilityProbe tick={2} />
      </ModelCatalogProvider>,
    );

    expect(seenLists.length).toBeGreaterThanOrEqual(2);
    expect(seenLists[0]).toBe(seenLists[1]);
    expect(seenAgy[0]).toBe(seenAgy[1]);
    expect(isCatalogLoading(seenAgy[0]!)).toBe(true);

    gate.resolve({ status: 200, body: { catalogs: liveAgyModels() } });
    await waitFor(() => expect(screen.getByTestId("tick")).toHaveTextContent("2:false"));
  });

  it("AgentRows shows a loading state instead of bundled models while probing, then reveals live models once ready", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot());
    let probing = true;
    api.models = () => ({
      status: 200,
      body: {
        catalogs: probing
          ? AGENT_VENDORS.map((vendor) =>
              vendor === "agy"
                ? { ...bundledModelCatalog("agy"), source: "bundled", availability: "unknown", probing: true }
                : { ...bundledModelCatalog(vendor), source: "vendor", availability: "available" },
            )
          : liveAgyModels(),
      },
    });
    api.install();

    function Harness() {
      const [draft, setDraft] = useState<AgentDraft>({ vendor: "agy", modelChoice: "", customModel: "", effort: "" });
      return <AgentRows value={draft} onChange={setDraft} />;
    }

    render(
      <ModelCatalogProvider>
        <Harness />
      </ModelCatalogProvider>,
    );

    const modelCombo = screen.getByRole("combobox", { name: "Model" });
    expect(modelCombo).toHaveAttribute("aria-busy", "true");
    expect(modelCombo).toHaveTextContent("Loading models…");

    // Opening the dropdown while probing must not flash bundled model entries.
    await user.click(modelCombo);
    const loadingListbox = await screen.findByRole("listbox");
    expect(within(loadingListbox).getByRole("status")).toHaveTextContent("Loading models…");
    expect(within(loadingListbox).queryByRole("option", { name: "Gemini 4 Neon" })).toBeNull();
    await user.keyboard("{Escape}");

    // Once the backend finishes probing and refreshes the query, live models appear immediately.
    probing = false;
    await queryClient.refetchQueries({ queryKey: modelsQueryKey("") });
    await waitFor(() => expect(modelCombo).not.toHaveAttribute("aria-busy"));
    await user.click(modelCombo);
    const liveListbox = await screen.findByRole("listbox");
    expect(within(liveListbox).getByRole("option", { name: "Gemini 4 Carbon" })).toBeInTheDocument();
    expect(within(liveListbox).getByRole("option", { name: "Gemini 4 Hydrogen" })).toBeInTheDocument();
  });

  it("RouterModelPicker hides bundled preset names while probing and shows live models once ready", async () => {
    const user = userEvent.setup();
    const gate = deferredResponse<{ status: number; body: { catalogs: ModelCatalog[] } }>();
    const api = new FakeApi(makeSnapshot());
    api.models = () => gate.promise;
    api.install();

    const settings: RouterSettings = { vendor: null, model: null, effort: null, updatedAt: 1 };
    render(
      <ModelCatalogProvider>
        <RouterModelPicker settings={settings} mobile />
      </ModelCatalogProvider>,
    );

    // Trigger stays cleanly "Auto" without flashing a guessed bundled preset.
    const trigger = screen.getByRole("button", { name: "Router model: Auto" });
    expect(trigger).toHaveTextContent("Auto");
    await user.click(trigger);
    expect(screen.getAllByText("Loading…").length).toBeGreaterThan(0);

    gate.resolve({ status: 200, body: { catalogs: liveAgyModels() } });
    await waitFor(() => expect(screen.queryAllByText("Loading…")).toHaveLength(0));
  });

  it.each(["desktop", "phone"])("distinguishes matching Router models from different providers and keeps the unlisted fallback on %s", async (shell) => {
    const api = new FakeApi(makeSnapshot());
    const ids = ["provider-alpha/gpt-5.4", "provider-beta/gpt-5.4"];
    const models = ids.map((id) => ({ id, label: id, description: null, efforts: null }));
    const catalog: ModelCatalog = { ...bundledModelCatalog("opencode"), source: "vendor", availability: "available", models };
    api.models = () => ({ status: 200, body: { catalogs: [catalog] } });
    api.install();
    const settings: RouterSettings = { vendor: "opencode", model: "unlisted/gpt-5.4", effort: "default", updatedAt: 1 };
    render(
      <ModelCatalogProvider>
        {shell === "desktop" ? <RouterModel live={settings} disabled={false} onManageProviders={vi.fn()} /> : <RouterModelPicker settings={settings} mobile />}
      </ModelCatalogProvider>,
    );

    if (shell === "desktop") {
      const trigger = screen.getByRole("button", { name: /^Model: / });
      expect(trigger).toHaveTextContent("unlisted/gpt-5.4");
      let current = settings.model!;
      for (const id of ids) {
        await pointerClick(trigger);
        const row = await screen.findByRole("menuitem", { name: "Model: " + current });
        expect(row).toHaveTextContent(current);
        await pointerClick(row);
        await pointerClick(await screen.findByRole("menuitemradio", { name: id }));
        expect(row).toHaveTextContent(id);
        await pointerClick(screen.getByRole("button", { name: "Save" }));
        await waitFor(() => expect(trigger).toHaveTextContent(id));
        expect(trigger.title).toContain(id);
        current = id;
      }
    } else {
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: /^Router model:/ }));
      await user.click(await screen.findByRole("button", { name: /^Model/ }));
      const field = await screen.findByRole("combobox", { name: "Model" });
      expect(field).toHaveTextContent("GPT-5.4");
      for (const id of ids) {
        await user.click(field);
        await user.click(await screen.findByRole("option", { name: id }));
        expect(field).toHaveTextContent(id);
      }
    }
    expect(api.callsTo("PUT", /^\/api\/router\/settings$/).map((call) => call.body)).toEqual(
      ids.map((model) => ({ vendor: "opencode", model, effort: "default" })),
    );
  });
});
