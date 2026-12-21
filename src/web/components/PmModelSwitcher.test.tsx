import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bundledModelCatalog, serverInfoFor, type ModelCatalog, type PersonaView, type Pm } from "../../shared/index.ts";
import { App } from "../App.tsx";
import { ApiError, type HubClient } from "../client.ts";
import { DeviceScope } from "../device-scope.tsx";
import { ModelCatalogProvider } from "../models.tsx";
import { personaQueryKey } from "../pm-persona.ts";
import { queryClient } from "../query-client.ts";
import {
  changeOf,
  FakeApi,
  FakeWebSocket,
  installFakeWebSocket,
  makeConversation,
  makePm,
  makeSnapshot,
  makeWorkerConversation,
} from "../test-utils.ts";
import { PmModelSwitcher } from "./PmModelSwitcher.tsx";

const CATALOGS: ModelCatalog[] = [
  {
    ...bundledModelCatalog("claude"),
    availability: "available",
    models: [
      { id: "opus", label: "Opus", description: null, efforts: ["low", "high"] },
      { id: "haiku", label: "Haiku", description: null, efforts: ["low", "high"] },
    ],
    defaultModel: "opus",
    defaultEfforts: ["low", "high"],
    efforts: ["low", "high"],
  },
  {
    ...bundledModelCatalog("codex"),
    availability: "available",
    models: [{ id: "gpt-6-luna", label: "GPT-6 Luna", description: null, efforts: ["medium", "high"] }],
    defaultModel: "gpt-6-luna",
    defaultEfforts: ["medium", "high"],
    efforts: ["medium", "high"],
  },
];

function makePersonaView(over: Partial<PersonaView> = {}): PersonaView {
  return {
    pmId: 1,
    text: "",
    vendor: "claude",
    model: "opus",
    effort: "high",
    switchingToVendor: null,
    changes: [],
    revertableChangeId: null,
    ...over,
  };
}

const TEST_SERVER = serverInfoFor("linux");

function makeClient(over: Partial<HubClient> = {}): HubClient {
  return {
    device: null,
    url: (path: string) => path,
    fetchPersona: vi.fn(async () => makePersonaView()),
    putPersona: vi.fn(async (_pmId, body) => ({
      changed: true,
      persona: makePersonaView({
        vendor: body.vendor ?? "claude",
        model: body.model === undefined ? "opus" : body.model,
        effort: body.effort === undefined ? "high" : body.effort,
      }),
    })),
    ...over,
  } as unknown as HubClient;
}

async function pickSelectOption(user: ReturnType<typeof userEvent.setup>, trigger: HTMLElement, label: string) {
  await user.click(trigger);
  const option = await screen.findByRole("option", { name: label });
  const list = screen.getByRole("listbox");
  expect(list).toHaveClass("desktop-model-choices");
  const checked = list.querySelector('[data-state="checked"]');
  await user.hover(option);
  expect(checked?.querySelector("[data-slot=select-item-indicator] svg")).toBeInTheDocument();
  expect(option).toHaveAttribute("data-state", "unchecked");
  await user.click(option);
}

describe("PmModelSwitcher", () => {
  beforeEach(() => {
    queryClient.clear();
    queryClient.setQueryData(["models", ""], CATALOGS);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.location.hash = "";
  });

  it("renders brand mark, model, and effort from pm with zero persona requests on first frame, requires Save, closes on save, and updates shared persona cache", async () => {
    const user = userEvent.setup();
    const pm = makePm({ id: 1, name: "Lin", vendor: "claude", defaultModel: "opus", effort: "high" });
    const client = makeClient();

    render(
      <DeviceScope client={client} server={TEST_SERVER}>
        <ModelCatalogProvider>
          <PmModelSwitcher pm={pm} rev={0} />
        </ModelCatalogProvider>
      </DeviceScope>,
    );

    const trigger = screen.getByRole("button", { name: "Model: Claude Code Opus High" });
    expect(trigger).toHaveAttribute("title", "Claude Code Opus High");
    expect(trigger.querySelector("img")).not.toBeNull();
    expect(client.fetchPersona).not.toHaveBeenCalled();

    await user.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Model" });
    expect(within(dialog).queryByRole("heading")).toBeNull();
    await user.hover(within(dialog).getByText("Provider"));
    expect(within(dialog).getByText("Provider")).not.toHaveAttribute("title");
    expect(within(dialog).queryByRole("button", { name: "Save" })).toBeNull();

    await pickSelectOption(user, within(dialog).getByRole("combobox", { name: "Model" }), "Haiku");
    expect(client.putPersona).not.toHaveBeenCalled();
    const save = within(dialog).getByRole("button", { name: "Save" });
    expect(save).toHaveClass("btn-primary");
    expect(save).toBeEnabled();

    await user.click(save);
    await waitFor(() => expect(client.putPersona).toHaveBeenCalledWith(1, { vendor: "claude", model: "haiku", effort: "high" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Model" })).toBeNull());

    expect(screen.getByRole("button", { name: "Model: Claude Code Haiku High" })).toBeInTheDocument();
    expect(queryClient.getQueryData<PersonaView>(personaQueryKey(null, 1))).toMatchObject({ vendor: "claude", model: "haiku", effort: "high" });
  });

  it("keeps popover open and renders RowError when Save fails", async () => {
    const user = userEvent.setup();
    const pm = makePm({ id: 1, name: "Lin", vendor: "claude", defaultModel: "opus", effort: "high" });
    const client = makeClient({
      putPersona: vi.fn(async () => {
        throw new ApiError(500, { code: null, text: "Save rejected", raw: "Save rejected" });
      }),
    });

    render(
      <DeviceScope client={client} server={TEST_SERVER}>
        <ModelCatalogProvider>
          <PmModelSwitcher pm={pm} rev={0} />
        </ModelCatalogProvider>
      </DeviceScope>,
    );

    await user.click(screen.getByRole("button", { name: /Model:/ }));
    const dialog = await screen.findByRole("dialog", { name: "Model" });
    await pickSelectOption(user, within(dialog).getByRole("combobox", { name: "Model" }), "Haiku");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Save rejected");
    expect(screen.getByRole("dialog", { name: "Model" })).toBeInTheDocument();
  });

  it("shows Loader2 and hover title while switchingToVendor is active, then clears when pm.updated bumps rev", async () => {
    const user = userEvent.setup();
    let currentPersona = makePersonaView({ vendor: "claude", model: "opus", effort: "high", switchingToVendor: null });
    const client = makeClient({
      fetchPersona: vi.fn(async () => currentPersona),
      putPersona: vi.fn(async (_pmId, body) => {
        currentPersona = makePersonaView({
          vendor: body.vendor ?? "codex",
          model: body.model ?? null,
          effort: body.effort ?? null,
          switchingToVendor: body.vendor ?? "codex",
        });
        return { changed: true, persona: currentPersona };
      }),
    });
    const pm: Pm = makePm({ id: 1, name: "Lin", vendor: "claude", defaultModel: "opus", effort: "high" });

    const { rerender } = render(
      <DeviceScope client={client} server={TEST_SERVER}>
        <ModelCatalogProvider>
          <PmModelSwitcher pm={pm} rev={0} />
        </ModelCatalogProvider>
      </DeviceScope>,
    );

    await user.click(screen.getByRole("button", { name: /Model:/ }));
    const dialog = await screen.findByRole("dialog", { name: "Model" });
    await pickSelectOption(user, within(dialog).getByRole("combobox", { name: "Provider" }), "Codex");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Model" })).toBeNull());
    const switchingTrigger = screen.getByRole("button", { name: "Model: Codex" });
    expect(switchingTrigger).toHaveAttribute("title", "Switching to Codex after this turn");
    expect(switchingTrigger.textContent).not.toContain("Switching to");

    // Handover completes and pm.updated updates pm + bumps rev.
    currentPersona = makePersonaView({ vendor: "codex", model: null, effort: null, switchingToVendor: null });
    rerender(
      <DeviceScope client={client} server={TEST_SERVER}>
        <ModelCatalogProvider>
          <PmModelSwitcher pm={{ ...pm, vendor: "codex", defaultModel: null, effort: null }} rev={1} />
        </ModelCatalogProvider>
      </DeviceScope>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "Model: Codex" })).toHaveAttribute("title", "Codex"));
  });

  it("shows only on active desktop PM conversations, hiding on worker conversations and archived PMs", async () => {
    installFakeWebSocket();
    const pm = makePm({ id: 1, name: "Lin", vendor: "claude", defaultModel: "opus", effort: "high" });
    const api = new FakeApi(
      makeSnapshot({
        pms: [pm],
        conversations: [
          { conversation: makeConversation({ id: 10, kind: "pm", pmId: 1 }), messages: [], hasMore: false },
          { conversation: makeWorkerConversation({ id: 31, pmId: 1 }), messages: [], hasMore: false, workerId: 3, workerEnded: false },
        ],
      }),
    );
    api.models = () => ({ status: 200, body: { vendors: CATALOGS } });
    api.install();

    window.location.hash = "#/c/10";
    const { unmount } = render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.last.open());

    const switcher = await screen.findByRole("button", { name: "Model: Claude Code Opus High" });
    expect(switcher.closest(".composer-frame")).not.toBeNull();
    expect(api.callsTo("GET", /persona$/)).toHaveLength(0);

    // Archiving hides the composer and model switcher.
    act(() => FakeWebSocket.last.push(changeOf(20, "pm.updated", { pm: { ...pm, archivedAt: 5_000 } })));
    await waitFor(() => expect(screen.queryByRole("button", { name: /Model:/ })).toBeNull());

    // Restore and open worker conversation in right work panel: worker composer has no PM model switcher.
    act(() => FakeWebSocket.last.push(changeOf(21, "pm.updated", { pm: { ...pm, archivedAt: null } })));
    await screen.findByRole("button", { name: "Model: Claude Code Opus High" });

    unmount();
    window.location.hash = "#/w/31";
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(2));
    act(() => FakeWebSocket.last.open());
    const boxes = await screen.findAllByRole("textbox", { name: "Message" });
    expect(boxes.length).toBeGreaterThanOrEqual(2);
    const workerBox = boxes.find((b) => b.getAttribute("placeholder") !== "Message Lin…")!;
    expect(workerBox).toBeDefined();
    expect(within(workerBox.closest(".composer-frame") as HTMLElement).queryByRole("button", { name: /Model:/ })).toBeNull();
  });
});
