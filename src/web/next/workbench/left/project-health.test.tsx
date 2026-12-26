import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { HEALTH_FAILURE_THRESHOLD, HEALTH_MODULES, type HealthEntry } from "../../../../shared/index.ts";
import { createStore } from "zustand";
import { DeviceReadsProvider } from "../../../data-view.ts";
import type { DeviceRead, DeviceView } from "../../../devices.ts";
import { initialState, reducer } from "../../../state.ts";
import { ProjectHealth } from "./ProjectHealth.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { healthNotices } from "./project-health.ts";
import { App } from "../../../App.tsx";
import { startShell } from "../../../desktop-start.ts";
import { TOAST_MS } from "../../../limits.ts";
import { pointerClick, withPointerClicks } from "../../../test-pointer.ts";
import { FIRST, OTHER, serve } from "../../../test-fleet.ts";
import { device, SELF, TOKYO } from "../../../test-reads.ts";
import { FakeApi, FakeWebSocket, healthChange, installFakeWebSocket, makeHealth, makePm, makeSession, makeSnapshot } from "../../../test-utils.ts";

beforeAll(async () => { await import("../../index.tsx"); });
beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: 1440 });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.startShell;
  Reflect.deleteProperty(document.documentElement, "clientWidth");
});

const store = makeHealth({ module: "store", lastError: "disk full" });
const codex = makeHealth({ vendor: "codex", lastError: "codex_not_found: spawn codex ENOENT" });
const pi = makeHealth({ vendor: "pi", lastError: "spawn_failed: pi" });
const cleared = (entry: HealthEntry) => ({ ...entry, lastError: null, consecutiveFailures: 0 });
const alert = () => screen.getByRole("alert");
const dismiss = () => within(alert()).getByRole("button", { name: "Dismiss" });
const calls = (api: FakeApi) => api.callsTo("POST", /health\/dismiss$/).map(call => call.body);

async function open(health: HealthEntry[], hash = "#/c/1") {
  history.replaceState(null, "", "/" + hash);
  const snapshot = makeSnapshot({ health, pms: [makePm({ name: "Billing" })], sessions: [makeSession({ pmId: 1, vendor: "pi" })] });
  const api = new FakeApi(snapshot);
  api.install();
  installFakeWebSocket();
  startShell();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  const socket = FakeWebSocket.last;
  act(() => socket.open());
  await screen.findByRole("log");
  let seq = snapshot.seq;
  return { api, socket, push: (entry: HealthEntry) => act(() => socket.push(healthChange(++seq, entry))) };
}

it("keeps a warning until recovery, changing the level at the failure threshold", async () => {
  const { push, api } = await open([store]);
  expect(alert()).toHaveTextContent("Warning: disk full");
  vi.useFakeTimers();
  act(() => { vi.advanceTimersByTime(TOAST_MS * 2); });
  expect(alert()).toHaveTextContent("Warning: disk full");
  push({ ...store, consecutiveFailures: HEALTH_FAILURE_THRESHOLD });
  expect(alert()).toHaveTextContent("Error: disk full");
  push(cleared(store));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(calls(api)).toEqual([]);
});

it.each(["actions", "ui-server", "agent-api", "driver"] as const)("keeps unattributed %s failures separate from providers", async module => {
  const { api } = await open([{ ...store, module }]);
  expect(alert()).toHaveTextContent("Warning: disk full");
  expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();
  await pointerClick(dismiss());
  expect(calls(api)).toEqual([{ module }]);
  expect(alert()).toHaveTextContent("disk full");
});

it("retries a refused dismissal and only clears on the live acknowledgement", async () => {
  const { push, api } = await open([store]);
  api.dismissHealth = () => ({ status: 403, body: { error: "forbidden" } });
  await pointerClick(dismiss());
  expect(alert()).toHaveTextContent("disk full");
  api.dismissHealth = () => ({ status: 204 });
  await pointerClick(await screen.findByRole("button", { name: "Try again" }));
  expect(calls(api)).toEqual([{ module: "store" }, { module: "store" }]);
  expect(alert()).toHaveTextContent("disk full");
  push(cleared(store));
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each([[1440, "Settings"], [600, "Open projects"]] as const)("opens the project’s providers and returns focus after recovery at %i", async (width, label) => {
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: width });
  const { push } = await open([codex, pi]);
  expect(alert()).toHaveTextContent(/Pi keeps failing on /);
  expect(alert()).not.toHaveTextContent("Codex");
  within(alert()).getByRole("button", { name: "Open Settings" }).focus();
  await userEvent.keyboard("{Enter}");
  await screen.findByRole("dialog", { name: "Settings" });
  expect(location.hash).toBe("#/settings/providers");
  push(cleared(pi));
  expect(screen.queryByText(/Pi keeps failing/)).toBeNull();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.getByRole("button", { name: label })).toHaveFocus());
});

it("retries only refused providers and leaves new failures available", async () => {
  const { api, push } = await open([codex, pi], "#/router");
  api.dismissHealth = body => ({ status: body.vendor === "pi" ? 500 : 204 });
  await pointerClick(dismiss());
  await screen.findByRole("button", { name: "Try again" });
  push({ ...pi, vendor: "claude", lastError: "spawn_failed: claude" });
  await pointerClick(next());
  expect(alert()).toHaveTextContent("Claude");
  expect(within(alert()).getByRole("button", { name: "Open Settings" })).toBeEnabled();
  expect(dismiss()).toBeEnabled();
  await pointerClick(previous());
  api.dismissHealth = () => ({ status: 204 });
  await pointerClick(within(alert()).getByRole("button", { name: "Try again" }));
  expect(calls(api)).toEqual([codex, pi, pi].map(({ module, vendor }) => ({ module, vendor })));
  push(cleared(codex));
  push(cleared(pi));
  expect(alert()).toHaveTextContent("Claude");
  expect(within(alert()).getByRole("button", { name: "Open Settings" })).toBeEnabled();
  await pointerClick(dismiss());
  expect(calls(api).at(-1)).toEqual({ module: "driver", vendor: "claude" });
});

it.each([204, 500])("remembers a hidden provider dismissal after HTTP %i", async status => {
  const { api, push } = await open([codex, pi], "#/router");
  let finish!: (reply: { status: number }) => void;
  const request = new Promise<{ status: number }>(resolve => { finish = resolve; });
  api.dismissHealth = body => body.vendor === "codex" && status === 500 ? request : { status: 204 };
  await pointerClick(dismiss());
  expect(calls(api)).toHaveLength(2);
  await userEvent.click(screen.getByRole("button", { name: "Billing" }));
  expect(alert()).toHaveTextContent("Pi keeps failing");
  expect(dismiss()).toBeDisabled();
  await act(async () => finish({ status }));
  await userEvent.click(screen.getByRole("button", { name: "Router" }));
  expect(alert()).toHaveTextContent("2 providers");
  if (status === 204) {
    expect(dismiss()).toBeDisabled();
    push(cleared(codex));
    push({ ...codex });
    await pointerClick(dismiss());
  } else {
    await pointerClick(within(alert()).getByRole("button", { name: "Try again" }));
  }
  expect(calls(api)).toEqual([codex, pi, codex].map(({ module, vendor }) => ({ module, vendor })));
});

it("merges providers on Router and a press cannot move to a replacement group", async () => {
  const { push, api } = await open([codex, pi], "#/router");
  expect(alert()).toHaveTextContent(/Can’t use 2 providers on /);
  const user = userEvent.setup();
  await user.pointer({ target: dismiss(), keys: "[MouseLeft>]" });
  push(cleared(pi));
  expect(alert()).toHaveTextContent(/Codex isn’t installed on /);
  const release = () => withPointerClicks(() => user.pointer({ target: dismiss(), keys: "[/MouseLeft]" }));
  await release();
  expect(calls(api)).toEqual([]);
  push(pi);
  await user.pointer({ target: dismiss(), keys: "[MouseLeft>]" });
  await release();
  expect(calls(api)).toEqual([{ module: "driver", vendor: "codex" }, { module: "driver", vendor: "pi" }]);
  push(cleared(pi));
  expect(alert()).toHaveTextContent("Codex");
  push(cleared(codex));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("holds the notice behind reconnection and restores it on the same computer", async () => {
  const { socket, api } = await open([store]);
  expect(alert()).toHaveTextContent("disk full");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  act(() => socket.drop());
  expect(screen.getByRole("img", { name: "Working" }).closest('[role="status"]')).toHaveTextContent("Reconnecting");
  expect(screen.queryByRole("alert")).toBeNull();
  act(() => { vi.advanceTimersByTime(30_000); });
  vi.useRealTimers();
  act(() => FakeWebSocket.last.open());
  expect(alert()).toHaveTextContent("disk full");
  expect(calls(api)).toEqual([]);
});

it("gives a pin failure its own dismiss button and restores the untouched warning", async () => {
  const { api } = await open([store]);
  api.putPmPin = () => ({ status: 500, body: { error: "failed" } });
  await userEvent.click(screen.getByRole("button", { name: "Pin Billing" }));
  await waitFor(() => expect(alert()).toHaveTextContent("Couldn't confirm the pin change for Billing"));
  await pointerClick(dismiss());
  expect(calls(api)).toEqual([]);
  expect(alert()).toHaveTextContent("Warning: disk full");
});

it("retries just the refused provider while another awaits server confirmation", async () => {
  const { api, push } = await open([codex, pi], "#/router");
  api.dismissHealth = body => body.vendor === "pi" ? { status: 500 } : { status: 204 };
  await pointerClick(dismiss());
  api.dismissHealth = () => ({ status: 204 });
  await pointerClick(await screen.findByRole("button", { name: "Try again" }));
  expect(calls(api)).toEqual([codex, pi, pi].map(({ module, vendor }) => ({ module, vendor })));
  push(cleared(pi));
  expect(alert()).toHaveTextContent("Codex");
  push(cleared(codex));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps dismissal and provider settings on the computer that reported the issue", async () => {
  history.replaceState(null, "", "/#/d/" + TOKYO + "/c/1");
  serve({ local: [OTHER], tokyo: [FIRST], devices: [device(SELF), device(TOKYO)] });
  installFakeWebSocket();
  startShell();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
  const remote = FakeWebSocket.instances.find(ws => ws.url.includes(TOKYO))!;
  act(() => FakeWebSocket.instances.forEach(ws => ws.open()));
  await screen.findByRole("log");
  act(() => remote.push(healthChange(11, store)));
  await pointerClick(dismiss());
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/health/dismiss")).map(([url]) => String(url)))
    .toEqual([`/d/${TOKYO}/api/state/health/dismiss`]);
  const local = FakeWebSocket.instances.find(ws => !ws.url.includes(TOKYO))!;
  const user = userEvent.setup();
  act(() => local.push(healthChange(11, store)));
  await user.click(screen.getByRole("button", { name: "Other" }));
  expect(dismiss()).toBeEnabled();
  act(() => local.push(healthChange(12, cleared(store))));
  await user.click(screen.getByRole("button", { name: "First" }));
  expect(dismiss()).toBeDisabled();
  act(() => remote.push(healthChange(12, cleared(store))));
  act(() => remote.push(healthChange(13, { ...codex, vendor: null })));
  await user.click(screen.getByRole("button", { name: "Other" }));
  expect(screen.queryByRole("alert")).toBeNull();
  await user.click(screen.getByRole("button", { name: "First" }));
  await pointerClick(await screen.findByRole("button", { name: "Open Settings" }));
  expect(await screen.findByRole("combobox", { name: "Computer" })).toHaveTextContent("Tokyo");
});

it("preserves all module failures alongside one provider group", () => {
  const entries = HEALTH_MODULES.map(module => ({ ...store, module }));
  const notices = healthNotices([codex, ...entries, pi], "Tokyo");
  expect(notices.flatMap(item => item.entries)).toEqual([...entries, codex, pi]);
  expect(notices.filter(item => item.providers).map(item => item.text)).toEqual(["Can’t use 2 providers on Tokyo"]);
});

it("keeps an offline warning readable without sending and forgets it on loss of access", async () => {
  const initial = reducer(initialState, { type: "loaded", snapshot: makeSnapshot({ health: [store, codex] }) });
  const live = createStore(() => ({ devices: [{ key: TOKYO, state: initial } as DeviceView] }));
  const read = (writable: boolean): DeviceRead => ({ writable, lastOnlineAt: 0, status: writable ? "online" : "offline" });
  const reads = createStore<ReadonlyMap<string, DeviceRead>>(() => new Map([[TOKYO, read(false)]]));
  const hub = { key: TOKYO, dismissHealth: vi.fn(async () => {}) };
  const openProviders = vi.fn();
  const view = (covered = false, error = false, ref = false) => (
    <DeviceReadsProvider value={{ ...reads, live: { ...live, ensureConversation: vi.fn() } }}>
      <ProjectHealth hub={hub} computer="Tokyo" conversationId={null} openProviders={openProviders} covered={covered}
        reference={ref ? { id: "ref", kind: "error", children: "Worker unavailable", onDismiss: vi.fn() } : null}>
        <TargetPanel place="chat" title="Project">{null}</TargetPanel>
        <TargetPanel title="Work" strip={error && <div role="alert">Local error</div>}>{null}</TargetPanel>
      </ProjectHealth>
    </DeviceReadsProvider>
  );
  const { rerender } = render(view());
  expect(alert()).toHaveTextContent("1 / 2");
  await pointerClick(screen.getByRole("button", { name: "Next notice" }));
  expect(hub.dismissHealth).not.toHaveBeenCalled();
  rerender(view(true, false, true));
  expect(alert()).toHaveTextContent("1 / 3");
  expect(within(alert()).getByText("Worker unavailable")).toBeVisible();
  await pointerClick(screen.getByRole("button", { name: "Next notice" }));
  await pointerClick(screen.getByRole("button", { name: "Next notice" }));
  expect(alert()).toHaveTextContent("3 / 3");
  rerender(view(true, true));
  expect(alert()).toHaveTextContent("Local error");
  rerender(view(true));
  expect(within(screen.getByRole("region", { name: "Work" })).getByRole("alert")).toBe(alert());
  expect(alert()).toHaveTextContent("Codex isn’t installed on Tokyo");
  expect(within(alert()).queryByRole("button", { name: "Dismiss" })).toBeNull();
  expect(within(alert()).queryByRole("button", { name: "Open Settings" })).toBeNull();
  const grouped = makeSnapshot({ health: [store, ...[codex, pi].map(entry => ({ ...entry, lastError: "unavailable" }))] });
  const state = reducer(initialState, { type: "loaded", snapshot: grouped });
  act(() => live.setState({ devices: [{ key: TOKYO, state } as DeviceView] }));
  expect(within(alert()).getByRole("group", { name: "Codex: unavailable\nPi: unavailable" })).toHaveTextContent("2 providers");
  expect(within(alert()).queryByRole("button", { name: "Dismiss" })).toBeNull();
  act(() => live.setState({ devices: [{ key: TOKYO, state: initial } as DeviceView] }));
  rerender(view());
  act(() => reads.setState(new Map([[TOKYO, read(true)]]), true));
  await pointerClick(dismiss());
  expect(hub.dismissHealth).toHaveBeenCalledExactlyOnceWith(codex);
  act(() => live.setState({ devices: [] }));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("does not let a late rejection replace a newer warning for the same module", async () => {
  const { api, push } = await open([store]);
  let finish!: (reply: { status: number }) => void;
  const request = new Promise<{ status: number }>(resolve => { finish = resolve; });
  api.dismissHealth = () => request;
  await pointerClick(dismiss());
  expect(calls(api)).toHaveLength(1);
  push(cleared(store));
  push({ ...store, lastError: "read failure" });
  await act(async () => finish({ status: 500 }));
  expect(alert()).toHaveTextContent("Warning: read failure");
  expect(within(alert()).queryByRole("button", { name: "Try again" })).toBeNull();
  expect(dismiss()).toBeEnabled();
});

const next = () => screen.getByRole("button", { name: "Next notice" });
const previous = () => screen.getByRole("button", { name: "Previous notice" });

it("holds the selected group through updates and retains independent retries and pending requests", async () => {
  const { api, push } = await open([store, codex, pi], "#/router");
  await pointerClick(next());
  expect(alert()).toHaveTextContent("2 / 2");
  expect(calls(api)).toEqual([]);
  api.dismissHealth = body => body.vendor === "pi" ? { status: 500 } : { status: 204 };
  await pointerClick(dismiss());
  await screen.findByRole("button", { name: "Try again" });
  await pointerClick(previous());
  await pointerClick(dismiss());
  expect(dismiss()).toBeDisabled();
  await pointerClick(next());
  push({ ...store, module: "actions" });
  expect(alert()).toHaveTextContent("3 / 3");
  expect(alert()).toHaveTextContent("Couldn’t dismiss.");
  api.dismissHealth = () => ({ status: 204 });
  await pointerClick(screen.getByRole("button", { name: "Try again" }));
  expect(calls(api)).toEqual([{ module: "driver", vendor: "codex" }, { module: "driver", vendor: "pi" },
    { module: "store" }, { module: "driver", vendor: "pi" }]);
  push(cleared(pi));
  expect(dismiss()).toBeDisabled();
  await pointerClick(previous());
  await pointerClick(previous());
  expect(dismiss()).toBeDisabled();
});

it("ignores a held arrow if its destination changes without changing the count", async () => {
  const { push, api } = await open([store, codex], "#/router");
  const user = userEvent.setup();
  await user.pointer({ target: next(), keys: "[MouseLeft>]" });
  act(() => {
    push(cleared(codex));
    push(pi);
  });
  await withPointerClicks(() => user.pointer({ target: next(), keys: "[/MouseLeft]" }));
  expect(alert()).toHaveTextContent("1 / 2");
  await pointerClick(next());
  expect(alert()).toHaveTextContent("2 / 2");
  expect(calls(api)).toEqual([]);
});
