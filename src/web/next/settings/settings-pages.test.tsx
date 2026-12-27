import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import { DeviceReadsProvider, type DeviceRead } from "../../data-view.ts";
import { LOCAL_DEVICE, type DeviceKey } from "../../devices.ts";
import { SETTLE_MS } from "../../limits.ts";
import { pointerClick } from "../../test-pointer.ts";
import { queryClient } from "../../query-client.ts";
import { FakeApi, makePm, makeSnapshot } from "../../test-utils.ts";
import { CapabilitiesPage } from "./CapabilitiesPage.tsx";
import { ResourcesPage } from "./ResourcesPage.tsx";
import { SecurityPage } from "./SecurityPage.tsx";

const device = (writable: boolean) => new Map<DeviceKey, DeviceRead>([[LOCAL_DEVICE, { writable, status: writable ? "online" : "offline", lastOnlineAt: null }]]);
const context = { computerPms: new Map([[LOCAL_DEVICE, [makePm({ id: 1 })]]]) };
const noop = () => {};
const click = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }));
const toggle = (name: string) => screen.getByRole("switch", { name });
let api: FakeApi;
beforeEach(() => {
  api = new FakeApi(makeSnapshot({}));
  api.install();
});
afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("treats partial plugins as off and restores an unsuccessful change", async () => {
  const reads = createStore(() => device(true));
  render(<DeviceReadsProvider value={reads}><CapabilitiesPage context={context} onClose={noop} /></DeviceReadsProvider>);
  const design = await screen.findByRole("switch", { name: "design" });
  await click(/^design/);
  await userEvent.click(design);
  await waitFor(() => expect(design).toBeChecked());
  await userEvent.click(toggle("critique"));
  await screen.findByText("1/2");
  expect(design).not.toBeChecked();
  const patch = api.patchCapabilities;
  api.patchCapabilities = () => ({ status: 500, body: { error: "failed" } });
  await userEvent.click(design);
  await screen.findByRole("alert");
  await waitFor(() => expect(design).not.toBeChecked());
  api.patchCapabilities = patch;
  await userEvent.click(design);
  await waitFor(() => expect(toggle("critique")).toBeChecked());
  await userEvent.click(design);
  await waitFor(() => expect(toggle("figma")).not.toBeChecked());
});

it("resets a single project override and keeps Router independent", async () => {
  const reads = createStore(() => device(true));
  const { unmount } = render(<DeviceReadsProvider value={reads}><CapabilitiesPage context={{ ...context, capabilityScope: "pm" }} onClose={noop} /></DeviceReadsProvider>);
  await userEvent.click(await screen.findByRole("switch", { name: "design" }));
  await screen.findByText("1 changed here");
  await click("Reset design");
  await waitFor(() => expect(screen.queryByText("1 changed here")).toBeNull());
  unmount();
  render(<DeviceReadsProvider value={reads}><CapabilitiesPage context={{ ...context, capabilityScope: "router" }} onClose={noop} /></DeviceReadsProvider>);
  await screen.findByRole("switch", { name: "design" });
  expect(screen.queryByText("Computer")).toBeNull();
  expect(screen.queryByText("CLI config sync")).toBeNull();
});

it("closes review on disconnect and starts with branch deletion off on each visit", async () => {
  const reads = createStore(() => device(true));
  const item = { kind: "worktree", reason: "uncommitted_changes", targetKey: "42", label: "Workspace", branch: "feature", keptAt: null, bytes: 12, samplePaths: [] };
  api.resources = () => ({ status: 200, body: {
    held: [item], directories: [], branches: [], processes: { trackedCount: 0 }, database: { fileBytes: 10, walBytes: 0, freelistBytes: 0 }, totalDiskBytes: 10,
  } });
  render(<DeviceReadsProvider value={reads}><ResourcesPage context={{}} onClose={noop} /></DeviceReadsProvider>);
  await screen.findByText("Workspace");
  await click(/^Workspace/);
  const option = "Also delete branch feature";
  await act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));
  await pointerClick(toggle(option));
  expect(toggle(option)).toBeChecked();
  act(() => reads.setState(device(false), true));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(api.callsTo("POST", /decision/)).toHaveLength(0);
  act(() => reads.setState(device(true), true));
  await click(/^Workspace/);
  expect(toggle(option)).not.toBeChecked();
  await act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));
  await pointerClick(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(api.callsTo("POST", /decision/)[0]?.body).toEqual({ kind: "worktree", targetKey: "42", action: "discard" }));
});

it("withdraws expired QR codes and cancels sign out all on blur", async () => {
  api.loginLink = () => ({ status: 201, body: { url: "expired", expiresAt: 1 } });
  render(<SecurityPage onClose={noop} />);
  await screen.findByText("Sign in on another device");
  await click("Sign in on another device");
  await screen.findByText("Create again");
  expect(screen.queryByLabelText("Sign-in QR code")).toBeNull();
  api.loginLink = () => ({ status: 201, body: { url: "test", expiresAt: Date.now() + 60000 } });
  await click("Create again");
  await screen.findByLabelText("Sign-in QR code");
  await click("Sign out all");
  expect(screen.getByText("Sign out all?")).toBeVisible();
  await userEvent.tab();
  expect(screen.queryByText("Sign out all?")).toBeNull();
  expect(api.callsTo("POST", /logout-all/)).toHaveLength(0);
});

const syncItems = {
  mcpServers: ["alpha", "beta"].map(name => ({
    key: name, name, transport: "http", maskedTarget: "https://example.test", maskedAuth: [],
    vendors: [{ vendor: "claude", label: "Claude Code", status: "present" }, { vendor: "codex", label: "Codex", status: "will_add" }],
  })),
  skills: [{ key: "example", name: "Example", sourcePath: "/original", vendors: [{ vendor: "claude", label: "Claude Code", status: "symlink" }] }],
  nonSyncable: [],
};

async function openSync() {
  const reads = createStore(() => device(true));
  render(<DeviceReadsProvider value={reads}><CapabilitiesPage context={context} onClose={noop} /></DeviceReadsProvider>);
  await click(/^CLI config sync/);
  await screen.findByText("alpha");
}

it("restores skipped items, retries a rejected preference and syncs only enabled items", async () => {
  api.vendorSyncPreview = () => ({ status: 200, body: { ...syncItems, choices: [{ kind: "mcp", key: "alpha", choice: "skip" }] } });
  api.vendorSyncChoice = () => ({ status: 500, body: { error: "write failed" } });
  await openSync();
  expect(toggle("alpha")).not.toBeChecked();
  await userEvent.click(toggle("Example"));
  await screen.findByRole("alert");
  expect(toggle("Example")).toBeChecked();
  api.vendorSyncChoice = body => ({ status: 200, body });
  await userEvent.click(toggle("Example"));
  await waitFor(() => expect(toggle("Example")).not.toBeChecked());
  expect(api.callsTo("PUT", /vendor-sync/).at(-1)?.body).toEqual({ kind: "skill", key: "example", choice: "skip" });
  await click("Sync");
  await waitFor(() => expect(api.callsTo("POST", /vendor-sync/)[0]?.body).toEqual({
    selectedMcpKeys: ["beta"], selectedSkillKeys: [], removeMcpKeys: [], removeSkillKeys: [],
  }));
});

it.each([["alpha", "Remove from all providers", "Remove"], ["Example", "Unlink", "Unlink"]])("removes only %s after explicit confirmation", async (name, action, verb) => {
  api.vendorSyncPreview = () => ({ status: 200, body: syncItems });
  await openSync();
  await click(new RegExp("^" + name));
  await click(action);
  expect(api.callsTo("POST", /vendor-sync/)).toHaveLength(0);
  await act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));
  await pointerClick(screen.getByRole("button", { name: verb }));
  await waitFor(() => expect(api.callsTo("POST", /vendor-sync/)[0]?.body).toEqual({
    selectedMcpKeys: [], selectedSkillKeys: [], removeMcpKeys: name === "alpha" ? ["alpha"] : [], removeSkillKeys: name === "Example" ? ["example"] : [],
  }));
});

it("confirms this browser and sign out all separately and allows retry after refusal", async () => {
  api.deleteBrowserSession = api.logoutAll = () => ({ status: 500, body: { error: "sign-out failed" } });
  render(<SecurityPage onClose={noop} />);
  await screen.findByText("This browser");
  await click(/^More for/);
  await userEvent.click(await screen.findByRole("menuitem", { name: "Sign out" }));
  await screen.findByText("Sign out of this browser?");
  expect(api.callsTo("DELETE", /sessions/)).toHaveLength(0);
  await act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));
  await pointerClick(screen.getByRole("button", { name: "Sign out" }));
  await screen.findByRole("alert");
  expect(api.callsTo("DELETE", /sessions\/s1/)).toHaveLength(1);
  await click("Sign out all");
  await click("Sign out all?");
  await waitFor(() => expect(api.callsTo("POST", /logout-all/)).toHaveLength(1));
  expect(await screen.findByText("Sign out all")).toBeVisible();
});

it("keeps a failed sync preview on older servers and retries without the skipped item", async () => {
  api.vendorSyncPreview = () => ({ status: 200, body: syncItems });
  const apply = api.vendorSyncApply;
  api.vendorSyncApply = () => ({ status: 500, body: { error: "provider is running" } });
  await openSync();
  await userEvent.click(toggle("alpha"));
  expect(api.callsTo("PUT", /vendor-sync/)).toHaveLength(0);
  await click("Sync");
  await screen.findByRole("alert");
  expect(toggle("alpha")).not.toBeChecked();
  api.vendorSyncApply = apply;
  await act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));
  await pointerClick(screen.getByRole("button", { name: "Try again" }));
  const expected = { selectedMcpKeys: ["beta"], selectedSkillKeys: ["example"], removeMcpKeys: [], removeSkillKeys: [] };
  await waitFor(() => expect(api.callsTo("POST", /vendor-sync/).map(call => call.body)).toEqual([expected, expected]));
});

it("stays open and names a connector that Sync left out because it now belongs to another app", async () => {
  const now = (app: string) => ({ ...syncItems, hostBoundIdentitySupported: true, mcpServers: syncItems.mcpServers.map((own) => (own.key === "alpha" ? { ...own, hostBound: { app, sources: [{ vendor: "codex" as const, label: "Codex" }], reason: `Runs from inside ${app}` } } : own)) });
  api.vendorSyncPreview = () => ({ status: 200, body: now("ChatGPT") });
  const apply = api.vendorSyncApply;
  await openSync();
  await userEvent.click(toggle("alpha"));
  api.vendorSyncPreview = () => ({ status: 200, body: now("Notes") });
  api.vendorSyncApply = async (body, device) => ({ status: 200, body: { ...(await apply(body, device)).body as object, unconfirmedMcpKeys: ["alpha"] } });
  await click("Sync");
  expect(await screen.findByRole("alert")).toHaveTextContent("alpha changed and wasn’t synced. Check it, then turn it on again.");
  expect(toggle("alpha")).not.toBeChecked();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

it.each([["orphaned_worktree", "orphan:key"], ["untracked_files", "42"]])("refreshes after failed %s deletion and blocks unverified folders", async (reason, targetKey) => {
  const reads = createStore(() => device(true));
  let blocked = false;
  const item = { kind: "worktree", reason, targetKey, label: "Unlinked", branch: "feature",
    keptAt: null, bytes: 0, samplePaths: ["notes"], worktreePath: "/worker/42" };
  api.resources = () => ({ status: 200, body: {
    held: [blocked ? { ...item, targetKey: "unknown:42", discardBlocked: true, reason: "probe_failed", samplePaths: [] } : item],
    directories: [], branches: [], processes: { trackedCount: 0 }, database: { fileBytes: 10, walBytes: 0, freelistBytes: 0 }, totalDiskBytes: 10,
  } });
  api.resourceDecision = () => ({ status: 409, body: { error: "Workspace changed" } });
  render(<DeviceReadsProvider value={reads}><ResourcesPage context={{}} onClose={noop} /></DeviceReadsProvider>);
  const press = async (name: string) => {
    await act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));
    await pointerClick(within(screen.getByRole("alertdialog")).getByRole("button", { name }));
  };
  await screen.findByText("Unlinked");
  await click(/^Unlinked/);
  if (reason === "orphaned_worktree") expect(screen.getByText(/entire folder/)).toBeVisible();
  await press("Delete");
  await screen.findByRole("alertdialog", { name: "Refresh" });
  blocked = true;
  await press("Refresh");
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  await click(/^Unlinked/);
  expect(screen.getByText(/Could not verify workspace/)).toBeVisible();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.getByRole("button", { name: "Keep" })).toBeVisible();
  await press("Refresh");
  expect(api.callsTo("POST", /decision/).map(call => call.body)).toEqual([{ kind: "worktree", targetKey: item.targetKey, action: "discard" }]);
});
