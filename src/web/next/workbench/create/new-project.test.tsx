import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AGENT_VENDORS, bundledModelCatalog, serverInfoFor, type CreatePmRequest, type ModelCatalog } from "../../../../shared/index.ts";
import { createClient } from "../../../client.ts";
import { SETTLE_MS } from "../../../limits.ts";
import { ModelCatalogProvider } from "../../../models.tsx";
import type { NewPmDevice } from "../../../new-pm-draft.ts";
import { resetQueryClient } from "../../../query-client.ts";
import { pointerClick } from "../../../test-pointer.ts";
import { FakeApi, makeSnapshot, type Reply } from "../../../test-utils.ts";
import { NewProject } from "./NewProject.tsx";

const bootId = "00000000-0000-4000-8000-000000000001";
const nextBoot = "00000000-0000-4000-8000-000000000002";
const catalog: ModelCatalog = {
  ...bundledModelCatalog("claude"),
  source: "vendor",
  availability: "available",
  defaultModel: null,
  defaultModelId: null,
  models: [{ id: "sonnet", label: "Sonnet", description: null, efforts: null }],
};
const created = { pmId: 50, conversationId: 51 };
const button = (name: string) => screen.getByRole("button", { name });
const field = (name: string) => screen.getByRole("textbox", { name });
const choice = (name: string | RegExp) => screen.findByRole("menuitemradio", { name });

let api: FakeApi;
beforeEach(() => {
  vi.stubGlobal("matchMedia", (media: string) => ({ media, matches: false, addEventListener() {}, removeEventListener() {} }));
  api = new FakeApi(makeSnapshot());
  api.models = () => ({ status: 200, body: { catalogs: [catalog] } });
  api.install();
});
afterEach(() => {
  cleanup();
  resetQueryClient();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(folderPicker = false) {
  const onCreated = vi.fn();
  const onProviders = vi.fn();
  const client = createClient(null);
  const server = { ...serverInfoFor("linux"), folderPicker, pmCodeMode: "bootId" as const };
  const first: NewPmDevice = { key: "", name: "Desk", status: "online", client, server, bootId };
  const post = vi.fn(async (_body: CreatePmRequest) => created);
  const second: NewPmDevice = { ...first, key: "studio", name: "Studio", client: { ...client, device: "studio", postCreatePm: post } };
  const devices: NewPmDevice[] = [first, second, { ...first, key: "away", name: "Away", status: "offline" }];
  const page = () => (
    <ModelCatalogProvider>
      <NewProject devices={devices} defaultDevice="" visible onProviders={onProviders} onCreated={onCreated} onClose={() => {}} />
    </ModelCatalogProvider>
  );
  const view = render(page());
  return { user: userEvent.setup(), onCreated, onProviders, post, first, second, rerender: () => view.rerender(page()) };
}

async function fill(user: ReturnType<typeof userEvent.setup>) {
  await user.type(field("Name"), " Billing ");
  await user.type(field("Memory"), "Remember this");
  await user.click(button("Main folder"));
  await user.type(field("Folder path"), " /work/billing {Enter}");
  await user.click(button("Model"));
  await pointerClick(await screen.findByRole("menuitem", { name: /^Model: / }));
  await pointerClick(await choice("Sonnet"));
  await pointerClick(button("Save"));
  await waitFor(() => expect(button("Model")).toHaveTextContent(/sonnet/i));
}

it("offers ordinary creation on an older computer even when the other computer supports requests", async () => {
  const { user, first, rerender } = setup();
  first.server = serverInfoFor("linux");
  rerender();
  expect(screen.queryByRole("switch", { name: /Code Mode/ })).toBeNull();
  expect(screen.getByText(/Update Bellwood on Desk/)).toBeInTheDocument();
  await user.type(field("Name"), "Notes{Enter}");
  expect(api.callsTo("POST", /^\/api\/pms$/)[0]?.body).toEqual({ name: "Notes", vendor: "claude", persona: "" });
});

it("blocks a retry until the selected computer reports support again or the user opts out", async () => {
  api.createPm = () => ({ status: 409, body: { error: "Name already exists" } });
  const { user, first, rerender } = setup();
  await user.type(field("Name"), "Notes");
  const mode = screen.getByRole("switch", { name: /Code Mode/ });
  await user.click(mode);
  await pointerClick(button("Already confirmed"));
  await user.click(button("Create"));
  await screen.findByRole("alert");
  const requests = () => api.callsTo("POST", /^\/api\/pms$/).map(call => call.body);
  const request = { name: "Notes", vendor: "claude", persona: "", claudeCodeModeBootId: bootId };
  expect(requests()).toEqual([request]);
  first.status = "offline";
  rerender();
  expect(button("Create")).toHaveAttribute("aria-disabled", "true");
  first.status = "online";
  first.server = serverInfoFor("linux");
  rerender();
  expect(mode).toBeChecked();
  expect(button("Create")).toHaveAttribute("aria-disabled", "true");
  fireEvent.keyDown(field("Name"), { key: "Enter" });
  expect(requests()).toEqual([request]);
  first.server = { ...first.server, pmCodeMode: "bootId" };
  rerender();
  await user.click(button("Create"));
  await waitFor(() => expect(requests()).toEqual([request, request]));
  first.server = serverInfoFor("linux");
  rerender();
  await user.click(mode);
  await user.click(button("Create"));
  expect(requests().at(-1)).toEqual({ name: "Notes", vendor: "claude", persona: "" });
});

it("rechecks live support at submit and never transfers confirmation to a replacement connection", async () => {
  const { user, first, rerender } = setup();
  let supported = true;
  first.canWrite = codeMode => !codeMode || supported;
  await user.type(field("Name"), "Notes");
  const mode = screen.getByRole("switch", { name: /Code Mode/ });
  await user.click(mode);
  await pointerClick(button("Already confirmed"));
  supported = false;
  fireEvent.keyDown(field("Name"), { key: "Enter" });
  expect(api.callsTo("POST", /^\/api\/pms$/)).toHaveLength(0);
  supported = true;
  first.client = { ...first.client };
  rerender();
  expect(mode).toBeChecked();
  expect(button("Create")).toHaveAttribute("aria-disabled", "true");
  await user.click(mode);
  await user.click(mode);
  await pointerClick(button("Already confirmed"));
  await user.click(button("Create"));
  expect(api.callsTo("POST", /^\/api\/pms$/).map(call => call.body)).toEqual([
    { name: "Notes", vendor: "claude", persona: "", claudeCodeModeBootId: bootId },
  ]);
});

it("keeps the draft after target rejection and requires fresh confirmation on a new boot", async () => {
  const calls: CreatePmRequest[] = [];
  api.createPm = body => {
    calls.push(body);
    return body.claudeCodeModeBootId === nextBoot ? { status: 201, body: created }
      : { status: 409, body: { code: "conflict", error: "The computer changed or restarted. Confirm Code Mode again." } };
  };
  const { user, first, rerender, onCreated } = setup();
  await user.type(field("Name"), "Notes");
  const mode = screen.getByRole("switch", { name: /Code Mode/ });
  await user.click(mode);
  await pointerClick(button("Already confirmed"));
  await user.click(button("Create"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Confirm Code Mode again");
  expect(field("Name")).toHaveValue("Notes");
  expect(onCreated).not.toHaveBeenCalled();
  first.bootId = nextBoot;
  rerender();
  expect(mode).toBeChecked();
  expect(button("Create")).toHaveAttribute("aria-disabled", "true");
  fireEvent.keyDown(field("Name"), { key: "Enter" });
  expect(calls.map(c => c.claudeCodeModeBootId)).toEqual([bootId]);
  await user.click(mode);
  expect(screen.queryByRole("alert")).toBeNull();
  await user.click(mode);
  await pointerClick(button("Already confirmed"));
  await user.click(button("Create"));
  await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(calls.map(c => c.claudeCodeModeBootId)).toEqual([bootId, nextBoot]);
});

it("dismisses a pending confirmation when the same computer restarts", async () => {
  const { user, first, rerender } = setup();
  await user.click(screen.getByRole("switch", { name: /Code Mode/ }));
  expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  first.bootId = nextBoot;
  rerender();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.getByRole("switch", { name: /Code Mode/ })).not.toBeChecked();
  first.bootId = null;
  rerender();
  expect(screen.queryByRole("switch", { name: /Code Mode/ })).toBeNull();
});

it("requires explicit Code Mode confirmation and preserves the request on retry", async () => {
  const calls: CreatePmRequest[] = [];
  api.createPm = body => {
    calls.push(body);
    return calls.length === 1 ? { status: 409, body: { error: "Name already exists" } } : { status: 201, body: created };
  };
  const { user } = setup();
  await user.type(field("Name"), "Notes");
  const mode = screen.getByRole("switch", { name: /Code Mode/ });
  expect(mode).not.toBeChecked();
  await user.click(mode);
  await pointerClick(button("Cancel"));
  expect(mode).not.toBeChecked();
  await user.click(mode);
  await pointerClick(button("Already confirmed"));
  expect(mode).toBeChecked();
  await user.click(button("Create"));
  await screen.findByRole("alert");
  await user.click(button("Create"));
  const request = { name: "Notes", vendor: "claude", persona: "", claudeCodeModeBootId: bootId };
  await waitFor(() => expect(calls).toEqual([request, request]));
});

it("keeps all inputs after a refusal and sends the same saved values on retry", async () => {
  const calls: CreatePmRequest[] = [];
  api.createPm = body => {
    calls.push(body);
    return calls.length === 1 ? { status: 409, body: { error: "Name already exists" } } : { status: 201, body: created };
  };
  const { user, onCreated } = setup();
  expect(field("Name")).toHaveFocus();
  await fill(user);
  await user.click(button("Create"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Name already exists");
  expect(onCreated).not.toHaveBeenCalled();
  expect(field("Name")).toHaveValue(" Billing ");
  expect(field("Memory")).toHaveValue("Remember this");
  expect(button("Main folder")).toHaveTextContent("billing");
  expect(button("Model")).toHaveTextContent(/sonnet/i);
  await user.click(button("Create"));
  await waitFor(() => expect(onCreated).toHaveBeenCalledExactlyOnceWith("", 51));
  expect(calls[0]).toMatchObject({ name: "Billing", persona: "Remember this", folder: "/work/billing", vendor: "claude", defaultModel: "sonnet" });
  expect(calls).toEqual([calls[0], calls[0]]);
});

it("allows closing but locks edits and sends only one request while creating", async () => {
  let finish!: () => void;
  api.createPm = () => new Promise<Reply>(resolve => { finish = () => resolve({ status: 201, body: created }); });
  const { user, onCreated } = setup();
  await user.type(field("Name"), "Billing");
  const create = button("Create");
  act(() => {
    fireEvent.click(create);
    fireEvent.click(create);
    fireEvent.keyDown(field("Name"), { key: "Enter" });
  });
  await waitFor(() => expect(api.callsTo("POST", /^\/api\/pms$/)).toHaveLength(1));
  expect(field("Name")).toBeDisabled();
  expect(field("Memory")).toBeDisabled();
  expect(button("Model")).toBeDisabled();
  expect(button("Desk")).toBeDisabled();
  expect(button("Close")).toBeEnabled();
  await act(async () => finish());
  await waitFor(() => expect(onCreated).toHaveBeenCalledExactlyOnceWith("", 51));
});

it("asks before switching, rechecks the destination and resets only the computer choices", async () => {
  const { user, post, onCreated, second, rerender } = setup();
  await fill(user);
  await user.click(screen.getByRole("switch", { name: /Code Mode/ }));
  await pointerClick(button("Already confirmed"));
  const ask = async () => {
    await user.click(button("Desk"));
    expect(await choice(/^Away ?Offline$/)).toHaveAttribute("aria-disabled", "true");
    await user.click(await choice("Studio"));
    await screen.findByRole("alertdialog");
  };
  await ask();
  await pointerClick(button("Keep editing"));
  expect(button("Main folder")).toHaveTextContent("billing");
  await ask();
  second.canWrite = () => false;
  await pointerClick(button("Switch"));
  expect(button("Desk")).toBeInTheDocument();
  expect(button("Main folder")).toHaveTextContent("billing");
  second.canWrite = () => true;
  second.server = serverInfoFor("linux");
  rerender();
  await ask();
  expect(screen.getByRole("alertdialog")).toHaveTextContent(/Code Mode/);
  await pointerClick(button("Switch"));
  expect(screen.queryByRole("switch", { name: /Code Mode/ })).toBeNull();
  expect(screen.getByText(/Update Bellwood on Studio/)).toBeInTheDocument();
  expect(button("Studio")).toBeInTheDocument();
  expect(button("Model")).not.toHaveTextContent(/sonnet/i);
  expect(button("Main folder")).toHaveTextContent("Choose folder");
  expect(field("Name")).toHaveValue(" Billing ");
  await user.click(button("Create"));
  expect(post).toHaveBeenCalledExactlyOnceWith({ name: "Billing", persona: "Remember this", vendor: "claude" });
  expect(onCreated).toHaveBeenCalledExactlyOnceWith("studio", 51);
});

it("shows the length error and never submits an overlong name", async () => {
  const { user } = setup();
  fireEvent.change(field("Name"), { target: { value: "a".repeat(41) } });
  expect(screen.getByRole("alert")).toHaveTextContent("Keep the name under 40 characters");
  await user.click(button("Create"));
  expect(api.callsTo("POST", /^\/api\/pms$/)).toHaveLength(0);
  fireEvent.change(field("Name"), { target: { value: "a".repeat(40) } });
  await user.click(button("Create"));
  expect(api.callsTo("POST", /^\/api\/pms$/)).toHaveLength(1);
});

it.each([false, true])("offers a manual path, and only shows the system picker when supported (%s)", async enabled => {
  const { user } = setup(enabled);
  await user.click(button("Main folder"));
  await user.type(field("Folder path"), "/work");
  if (!enabled) {
    expect(screen.queryByRole("button", { name: "Choose…" })).toBeNull();
    return;
  }
  api.pickFolder = () => ({ status: 200, body: { path: null } });
  await user.click(button("Choose…"));
  expect(field("Folder path")).toHaveValue("/work");
  api.pickFolder = () => ({ status: 200, body: { path: "/work/billing" } });
  await user.click(button("Choose…"));
  await waitFor(() => expect(field("Folder path")).toHaveValue("/work/billing"));
  expect(api.callsTo("POST", /^\/api\/pick-folder$/).map(call => call.body)).toEqual([{ startDir: "/work" }, { startDir: "/work" }]);
});

it("keeps the draft when the selected computer does not answer", async () => {
  api.createPm = () => { throw new TypeError("offline"); };
  const { user } = setup();
  await user.type(field("Name"), "Billing{Enter}");
  expect(await screen.findByRole("alert")).toHaveTextContent("Not created, Desk didn’t answer");
  expect(field("Name")).toHaveValue("Billing");
});

it("hides Code Mode for other providers", async () => {
  api.models = () => ({ status: 200, body: { catalogs: [{ ...bundledModelCatalog("codex"), source: "vendor", availability: "available" }] } });
  const { user } = setup();
  await user.type(field("Name"), "Billing");
  await waitFor(() => expect(screen.queryByRole("switch", { name: /Code Mode/ })).toBeNull());
  await user.click(button("Create"));
  expect(api.callsTo("POST", /^\/api\/pms$/)[0]?.body).toEqual({ name: "Billing", persona: "", vendor: "codex" });
});

it("does not apply a model until Save", async () => {
  const { user } = setup();
  await user.type(field("Name"), "Billing");
  await user.click(button("Model"));
  await pointerClick(await screen.findByRole("menuitem", { name: /^Model: / }));
  await pointerClick(await choice("Sonnet"));
  await pointerClick(button("Cancel"));
  expect(button("Model")).not.toHaveTextContent(/sonnet/i);
  await user.click(button("Create"));
  expect(api.callsTo("POST", /^\/api\/pms$/)[0]?.body).toEqual({ name: "Billing", persona: "", vendor: "claude" });
});

it("explains an unavailable provider and opens Settings for the chosen computer", async () => {
  const catalogs = AGENT_VENDORS.map(vendor => ({ ...bundledModelCatalog(vendor), source: "vendor", availability: "not_installed" }));
  api.models = () => ({ status: 200, body: { catalogs } });
  const { onProviders, user } = setup();
  await user.type(field("Name"), "Billing");
  expect(await screen.findByRole("alert")).toHaveTextContent("No provider is ready");
  expect(button("Create")).toHaveAttribute("aria-disabled", "true");
  const now = performance.now();
  vi.spyOn(performance, "now").mockReturnValue(now + SETTLE_MS);
  fireEvent.click(button("Settings"));
  expect(onProviders).toHaveBeenCalledExactlyOnceWith("");
});

it("retains the path after a folder picker error and clears the error on retry", async () => {
  const { user } = setup(true);
  await user.click(button("Main folder"));
  await user.type(field("Folder path"), "/work");
  api.pickFolder = () => ({ status: 400, body: { error: "Folder not found" } });
  await user.click(button("Choose…"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Folder not found");
  expect(field("Folder path")).toHaveValue("/work");
  api.pickFolder = () => ({ status: 200, body: { path: "/project" } });
  await user.click(button("Choose…"));
  await waitFor(() => expect(field("Folder path")).toHaveValue("/project"));
  expect(screen.queryByRole("alert")).toBeNull();
});
