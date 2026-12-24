import { act, render, screen, waitFor } from "@testing-library/react";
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
  await act(() => new Promise(resolve => setTimeout(resolve, SETTLE_MS)));
  await pointerClick(toggle(option));
  expect(toggle(option)).toBeChecked();
  act(() => reads.setState(device(false), true));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(api.callsTo("POST", /decision/)).toHaveLength(0);
  act(() => reads.setState(device(true), true));
  await click(/^Workspace/);
  expect(toggle(option)).not.toBeChecked();
  await act(() => new Promise(resolve => setTimeout(resolve, SETTLE_MS)));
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
