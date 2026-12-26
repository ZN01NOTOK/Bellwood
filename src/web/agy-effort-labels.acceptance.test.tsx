import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AGENT_VENDORS,
  bundledModelCatalog,
  type ModelCatalog,
  type RouterSettings,
} from "../shared/index.ts";
import { AgentRows, type AgentDraft } from "./components/AgentRows.tsx";
import { formatModelSummary } from "./components/InfoTab.tsx";
import { RouterModel } from "./next/chat/router/RouterModel.tsx";
import { pointerClick } from "./test-pointer.ts";
import { RouterModelPicker } from "./components/RouterModelPicker.tsx";
import { ModelCatalogProvider } from "./models.tsx";
import { describePersonaChange } from "./pm-persona.ts";
import { FakeApi, makePersonaChange, makeSnapshot } from "./test-utils.ts";
import { workerPickFromArgs, workerPickLabels, workerPickRows } from "./worker-pick.ts";

beforeAll(() => {
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
});

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
      mutations: { retry: false },
    },
  });
}

function makeAgyCatalog(over: Partial<ModelCatalog> = {}): ModelCatalog {
  return {
    ...bundledModelCatalog("agy"),
    source: "vendor",
    availability: "available",
    models: [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", description: null, efforts: ["low", "medium", "high", "xhigh"] },
      { id: "gemini-4-argon", label: "Gemini 4 Argon", description: null, efforts: ["low", "medium", "high"] },
      { id: "gpt-oss-120b", label: "GPT-OSS 120B", description: null, efforts: ["medium"] },
    ],
    defaultEfforts: ["low", "medium", "high", "xhigh"],
    defaultModel: "Gemini 4 Neon",
    ...over,
  };
}

function allCatalogs(agyOverride?: ModelCatalog): ModelCatalog[] {
  return AGENT_VENDORS.map((vendor) =>
    vendor === "agy" && agyOverride !== undefined
      ? agyOverride
      : { ...bundledModelCatalog(vendor), availability: "available" as const },
  );
}

async function readSelectOptions(user: ReturnType<typeof userEvent.setup>, trigger: HTMLElement): Promise<string[]> {
  await user.click(trigger);
  const listbox = await screen.findByRole("listbox");
  const options = within(listbox).getAllByRole("option").map((el) => el.textContent ?? "");
  await user.keyboard("{Escape}");
  return options;
}

async function pickSelectOption(user: ReturnType<typeof userEvent.setup>, trigger: HTMLElement, label: string): Promise<void> {
  await user.click(trigger);
  const listbox = await screen.findByRole("listbox");
  await user.click(within(listbox).getByRole("option", { name: label }));
}

function StatefulAgentRows({
  initial,
  onEmitted,
}: {
  initial: AgentDraft;
  onEmitted?: (draft: AgentDraft) => void;
}) {
  const [draft, setDraft] = useState<AgentDraft>(initial);
  return (
    <AgentRows
      value={draft}
      onChange={(next) => {
        setDraft(next);
        onEmitted?.(next);
      }}
    />
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("New and changed behavior: Web Antigravity effort display labels", () => {
  it("W1a: AgentRows and formatModelSummary show XHigh on bundled fallback and preserve dynamic upstream labels from /api/models", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot());
    api.models = () => ({ status: 404, body: { error: "not found" } });
    api.install();

    const emitted: AgentDraft[] = [];
    const qc1 = makeQueryClient();
    const view1 = render(
      <QueryClientProvider client={qc1}>
        <ModelCatalogProvider>
          <StatefulAgentRows
            initial={{ vendor: "agy", modelChoice: "", customModel: "", effort: "xhigh" }}
            onEmitted={(next) => emitted.push(next)}
          />
        </ModelCatalogProvider>
      </QueryClientProvider>,
    );

    const effortCombo = screen.getByRole("combobox", { name: "Effort" });
    expect(effortCombo).toHaveTextContent("XHigh");
    expect(await readSelectOptions(user, effortCombo)).toEqual(["Default", "Low", "Medium", "High", "XHigh"]);
    expect(
      formatModelSummary({ vendor: "agy", model: "gemini-4-neon", effort: "xhigh" }, bundledModelCatalog("agy")),
    ).toBe("Gemini 4 Neon XHigh");
    view1.unmount();

    // Dynamic /api/models returns partial effortLabels omitting xhigh; completeModelCatalog preserves bundled XHigh.
    api.models = () => ({
      status: 200,
      body: {
        catalogs: allCatalogs(
          makeAgyCatalog({
            effortLabels: { low: "Low", medium: "Medium", high: "High" },
          }),
        ),
      },
    });
    const qc2 = makeQueryClient();
    const view2 = render(
      <QueryClientProvider client={qc2}>
        <ModelCatalogProvider>
          <StatefulAgentRows
            initial={{ vendor: "agy", modelChoice: "gemini-4-neon", customModel: "", effort: "" }}
            onEmitted={(next) => emitted.push(next)}
          />
        </ModelCatalogProvider>
      </QueryClientProvider>,
    );

    const dynamicEffort = screen.getByRole("combobox", { name: "Effort" });
    await waitFor(async () => {
      expect(await readSelectOptions(user, dynamicEffort)).toEqual(["Default", "Low", "Medium", "High", "XHigh"]);
    });
    await pickSelectOption(user, dynamicEffort, "XHigh");
    expect(emitted.at(-1)?.effort).toBe("xhigh");
    view2.unmount();

    // Dynamic /api/models with a future upstream label override ("X-High") flows straight into the dropdown.
    api.models = () => ({
      status: 200,
      body: {
        catalogs: allCatalogs(
          makeAgyCatalog({
            effortLabels: { low: "Low", medium: "Medium", high: "High", xhigh: "X-High" },
          }),
        ),
      },
    });
    const qc3 = makeQueryClient();
    render(
      <QueryClientProvider client={qc3}>
        <ModelCatalogProvider>
          <StatefulAgentRows
            initial={{ vendor: "agy", modelChoice: "gemini-4-neon", customModel: "", effort: "xhigh" }}
          />
        </ModelCatalogProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "Effort" })).toHaveTextContent("X-High");
    });
  });

  it("W2: Router shows XHigh in desktop popover and mobile drawer, leaves no side effects on open-and-leave, and sends canonical xhigh", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot());
    api.models = () => ({
      status: 200,
      body: {
        catalogs: allCatalogs(
          makeAgyCatalog({
            effortLabels: { low: "Low", medium: "Medium", high: "High" },
          }),
        ),
      },
    });
    api.install();

    const initialSettings: RouterSettings = {
      vendor: "agy",
      model: "gemini-4-neon",
      effort: "high",
      updatedAt: 100,
    };

    const qcDesktop = makeQueryClient();
    const desktop = render(
      <QueryClientProvider client={qcDesktop}>
        <ModelCatalogProvider>
          <RouterModel live={initialSettings} disabled={false} onManageProviders={vi.fn()} />
        </ModelCatalogProvider>
      </QueryClientProvider>,
    );

    const trigger = screen.getByRole("button", { name: /^Model: Antigravity Gemini 4 Neon High/ });
    await pointerClick(trigger);
    await screen.findByRole("dialog", { name: "Change model" });
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.callsTo("PUT", /^\/api\/router\/settings$/)).toHaveLength(0);

    await pointerClick(trigger);
    expect(await screen.findByRole("menuitem", { name: "Model: Gemini 4 Neon" })).toHaveTextContent("Gemini 4 Neon");
    await pointerClick(screen.getByRole("menuitem", { name: "Effort: High" }));
    expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["Default", "Low", "Medium", "High", "XHigh"]);
    await pointerClick(screen.getByRole("menuitemradio", { name: "XHigh" }));
    expect(screen.getByRole("menuitem", { name: "Effort: XHigh" })).toHaveTextContent("XHigh");
    expect(api.callsTo("PUT", /^\/api\/router\/settings$/)).toHaveLength(0);
    await pointerClick(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(api.callsTo("PUT", /^\/api\/router\/settings$/)).toHaveLength(1);
    });
    expect(api.callsTo("PUT", /^\/api\/router\/settings$/)[0]?.body).toEqual({
      vendor: "agy",
      model: "gemini-4-neon",
      effort: "xhigh",
    });
    expect(trigger).toHaveAttribute("title", "Antigravity Gemini 4 Neon XHigh");
    desktop.unmount();

    // Mobile drawer renders XHigh cleanly as well.
    const qcMobile = makeQueryClient();
    render(
      <QueryClientProvider client={qcMobile}>
        <ModelCatalogProvider>
          <RouterModelPicker
            settings={{ vendor: "agy", model: "gemini-4-neon", effort: "xhigh", updatedAt: 200 }}
            mobile={true}
          />
        </ModelCatalogProvider>
      </QueryClientProvider>,
    );
    const mobileTrigger = screen.getByRole("button", { name: /Router model: Antigravity Gemini 4 Neon/ });
    expect(mobileTrigger).toHaveAttribute("title", "Antigravity Gemini 4 Neon, XHigh");
    await user.click(mobileTrigger);
    const drawer = await screen.findByRole("dialog");
    const details = within(drawer).getByRole("button", { name: /Model & effort/ });
    expect(details).toHaveTextContent("XHigh");
    await user.click(details);
    const mobileEffort = within(drawer).getByRole("combobox", { name: "Effort" });
    expect(await readSelectOptions(user, mobileEffort)).toEqual(["Low", "Medium", "High", "XHigh"]);
    expect(api.callsTo("PUT", /^\/api\/router\/settings$/)).toHaveLength(1);
    await pickSelectOption(user, mobileEffort, "High");
    expect(api.callsTo("PUT", /^\/api\/router\/settings$/)[1]?.body).toEqual({ vendor: "agy", model: "gemini-4-neon", effort: "high" });
  });

  it("W3: composer /worker picker and persona change history display XHigh and normalize XHigh to xhigh", () => {
    const agyCatalog = makeAgyCatalog();
    const catalogs = allCatalogs(agyCatalog);

    const rows = workerPickRows(catalogs, ["agy", "gemini-4-neon"], "");
    expect(rows?.level).toBe("effort");
    expect(rows?.items).toContainEqual(expect.objectContaining({ label: "XHigh", insert: "xhigh" }));
    expect(rows?.items.some((item) => item.label === "Extra")).toBe(false);

    expect(workerPickFromArgs(["agy", "gemini-4-neon", "XHigh"], catalogs)).toEqual({
      vendor: "agy",
      model: "gemini-4-neon",
      effort: "xhigh",
    });
    expect(workerPickFromArgs(["agy", "gemini-4-neon", "xhigh"], catalogs)).toEqual({
      vendor: "agy",
      model: "gemini-4-neon",
      effort: "xhigh",
    });
    expect(workerPickLabels({ vendor: "agy", model: "gemini-4-neon", effort: "xhigh" }, catalogs)).toEqual([
      "Antigravity",
      "Gemini 4 Neon",
      "XHigh",
    ]);

    const change = makePersonaChange({
      textBefore: "",
      textAfter: "",
      vendorBefore: "agy",
      vendorAfter: "agy",
      modelBefore: "gemini-4-neon",
      modelAfter: "gemini-4-neon",
      effortBefore: "high",
      effortAfter: "xhigh",
    });
    expect(describePersonaChange(change, agyCatalog)).toBe("set effort to XHigh");
  });
});

describe("Unchanged-rule regressions: Web Claude Code and Codex effort labels", () => {
  it("W4: Claude Code keeps Extra and Codex keeps Extra high in AgentRows, formatModelSummary, and workerPickLabels", async () => {
    const user = userEvent.setup();
    const api = new FakeApi(makeSnapshot());
    api.models = () => ({ status: 404, body: { error: "not found" } });
    api.install();

    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <ModelCatalogProvider>
          <StatefulAgentRows initial={{ vendor: "claude", modelChoice: "opus", customModel: "", effort: "xhigh" }} />
        </ModelCatalogProvider>
      </QueryClientProvider>,
    );

    const effortCombo = screen.getByRole("combobox", { name: "Effort" });
    expect(effortCombo).toHaveTextContent("Extra");
    expect(await readSelectOptions(user, effortCombo)).toEqual(["Default", "Low", "Medium", "High", "Extra", "Max"]);

    const catalogs = allCatalogs();
    expect(formatModelSummary({ vendor: "claude", model: "opus", effort: "xhigh" }, bundledModelCatalog("claude"))).toBe(
      "Opus Extra",
    );
    expect(
      formatModelSummary({ vendor: "codex", model: "gpt-6.1-sol", effort: "xhigh" }, bundledModelCatalog("codex")),
    ).toBe("GPT-6.1-Sol Extra high");
    expect(workerPickLabels({ vendor: "claude", model: "opus", effort: "xhigh" }, catalogs)).toEqual([
      "Claude Code",
      "Opus",
      "Extra",
    ]);
    expect(workerPickLabels({ vendor: "codex", model: "gpt-6.1-sol", effort: "xhigh" }, catalogs)).toEqual([
      "Codex",
      "GPT-6.1-Sol",
      "Extra high",
    ]);
  });
});
