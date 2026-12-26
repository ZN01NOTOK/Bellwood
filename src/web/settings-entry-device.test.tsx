import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DeviceInfo, StateSnapshot } from "../shared/index.ts";
import "./next/index.tsx";
import { App } from "./App.tsx";
import { resetQueryClient } from "./query-client.ts";
import { FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makePm, makeSnapshot, reachRemote } from "./test-utils.ts";

const MAC = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d";
const TOKYO = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
const mac: DeviceInfo = { id: MAC, name: "Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null };
const tokyo: DeviceInfo = { id: TOKYO, name: "Tokyo", platform: "linux", self: false, online: true, link: "relay", fingerprint: null };

function onePm(name: string): StateSnapshot {
  return makeSnapshot({
    pms: [makePm({ id: 1, name })],
    conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: name } })],
  });
}

async function boot(hash: string, options: { tokyoOnline?: boolean } = {}) {
  const { tokyoOnline = true } = options;
  window.history.replaceState(null, "", `/${hash}`);
  const local = new FakeApi(onePm("Mac project"));
  const remote = new FakeApi(onePm("Tokyo project"));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://127.0.0.1:1");
    if (url.pathname === "/api/devices") return Response.json({ devices: [mac, { ...tokyo, online: tokyoOnline }] });
    const proxied = /^\/d\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (proxied) return tokyoOnline ? remote.fetch(`${proxied[2]}${url.search}`, init) : Response.json({ code: "device_offline" }, { status: 503 });
    return local.fetch(input, init);
  });
  installFakeWebSocket();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances.some((ws) => !ws.url.includes("/d/"))).toBe(true));
  act(() => FakeWebSocket.instances.find((ws) => !ws.url.includes("/d/"))!.open());
  if (tokyoOnline) {
    await waitFor(() => expect(FakeWebSocket.instances.some((ws) => ws.url.includes(`/d/${TOKYO}/`))).toBe(true));
    await act(() => reachRemote(FakeWebSocket.instances.find((ws) => ws.url.includes(`/d/${TOKYO}/`))!));
  }
  return { local, remote, user: userEvent.setup() };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  localStorage.clear();
});

afterEach(() => {
  resetQueryClient();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens Settings on the sidebar's selected online computer and shares Computer selection across tabs", async () => {
  const { local, remote, user } = await boot(`#/d/${TOKYO}/c/1`);
  await user.click(await screen.findByRole("button", { name: "Settings" }));
  const dialog = await screen.findByRole("dialog", { name: "Settings" });

  await user.click(within(dialog).getByRole("button", { name: "Providers" }));
  expect(await within(dialog).findByRole("combobox", { name: "Computer" })).toHaveTextContent("Tokyo");
  await waitFor(() => expect(remote.callsTo("GET", /^\/api\/providers$/)).not.toHaveLength(0));
  expect(local.callsTo("GET", /^\/api\/providers$/)).toHaveLength(0);

  await user.click(within(dialog).getByRole("button", { name: "Capabilities" }));
  expect(await within(dialog).findByRole("combobox", { name: "Computer" })).toHaveTextContent("Tokyo");
  await user.click(within(dialog).getByRole("combobox", { name: "Applies to" }));
  await user.click(await screen.findByRole("option", { name: "Project" }));
  expect(await within(dialog).findByRole("combobox", { name: "Project" })).toHaveTextContent("Tokyo project");

  await user.click(within(dialog).getByRole("button", { name: "Resources" }));
  expect(await within(dialog).findByRole("combobox", { name: "Computer" })).toHaveTextContent("Tokyo");

  // Switching Computer in Resources carries over to Providers and Capabilities without jumping back.
  await user.click(within(dialog).getByRole("combobox", { name: "Computer" }));
  await user.click(await screen.findByRole("option", { name: "Mac" }));
  expect(within(dialog).getByRole("combobox", { name: "Computer" })).toHaveTextContent("Mac");

  await user.click(within(dialog).getByRole("button", { name: "Providers" }));
  expect(await within(dialog).findByRole("combobox", { name: "Computer" })).toHaveTextContent("Mac");
  await waitFor(() => expect(local.callsTo("GET", /^\/api\/providers$/)).not.toHaveLength(0));

  await user.click(within(dialog).getByRole("button", { name: "Capabilities" }));
  expect(await within(dialog).findByRole("combobox", { name: "Computer" })).toHaveTextContent("Mac");

  await user.keyboard("{Escape}");
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  await user.click(await screen.findByRole("button", { name: "Settings" }));
  const reopened = await screen.findByRole("dialog", { name: "Settings" });
  await user.click(within(reopened).getByRole("button", { name: "Providers" }));
  expect(await within(reopened).findByRole("combobox", { name: "Computer" })).toHaveTextContent("Tokyo");
});

it("falls back to this computer when opening Settings from Router or an offline computer", async () => {
  const router = await boot("#/router");
  await router.user.click(await screen.findByRole("button", { name: "Settings" }));
  const routerDialog = await screen.findByRole("dialog", { name: "Settings" });
  await router.user.click(within(routerDialog).getByRole("button", { name: "Providers" }));
  expect(await within(routerDialog).findByRole("combobox", { name: "Computer" })).toHaveTextContent("Mac");
});

it("falls back to this computer when the sidebar's selected computer is offline", async () => {
  const { local, remote, user } = await boot(`#/d/${TOKYO}/c/1`, { tokyoOnline: false });
  await user.click(await screen.findByRole("button", { name: "Settings" }));
  const dialog = await screen.findByRole("dialog", { name: "Settings" });
  await user.click(within(dialog).getByRole("button", { name: "Providers" }));
  await waitFor(() => expect(local.callsTo("GET", /^\/api\/providers$/)).not.toHaveLength(0));
  expect(remote.callsTo("GET", /^\/api\/providers$/)).toHaveLength(0);
  const computer = within(dialog).getByRole("combobox", { name: "Computer" });
  expect(computer).toHaveTextContent("Mac");
  await user.click(computer);
  expect(await screen.findByRole("option", { name: "Tokyo" })).toHaveAttribute("aria-disabled", "true");
});

it("reads a remote project's capabilities from its computer and opens that computer's Project defaults", async () => {
  const { local, remote, user } = await boot(`#/d/${TOKYO}/pm/1`);
  const group = await screen.findByRole("group", { name: "Capabilities" });
  await user.click(within(group).getByRole("button"));
  const dialog = await screen.findByRole("dialog", { name: "Settings" });
  expect(within(dialog).getByRole("combobox", { name: "Project" })).toHaveTextContent("Tokyo project");
  await waitFor(() => expect(remote.callsTo("GET", /^\/api\/pms\/1\/capabilities$/)).not.toHaveLength(0));
  expect(local.callsTo("GET", /^\/api\/pms\/1\/capabilities$/)).toHaveLength(0);
  await user.click(within(dialog).getByRole("combobox", { name: "Applies to" }));
  await user.click(await screen.findByRole("option", { name: "Project defaults" }));
  expect(await within(dialog).findByRole("combobox", { name: "Computer" })).toHaveTextContent("Tokyo");
  await waitFor(() => expect(remote.callsTo("GET", /^\/api\/defaults\/capabilities$/)).not.toHaveLength(0));
});

it("clears Providers row errors when switching shared Computer from Resources", async () => {
  const { local, remote, user } = await boot("#/c/1");
  const baseStatus = local.providersStatus;
  local.providersStatus = async (opts) => {
    const reply = await baseStatus(opts);
    const body = reply.body as { providers: Array<Record<string, unknown>> };
    return {
      ...reply,
      body: {
        ...body,
        providers: body.providers.map((p) =>
          p.vendor === "codex" ? { ...p, installed: false, availability: "not_installed", canInstall: true, canUpdate: false } : p,
        ),
      },
    };
  };
  local.providerInstall = () => ({ status: 400, body: { error: "Mac Studio local disk full" } });

  await user.click(await screen.findByRole("button", { name: "Settings" }));
  const dialog = await screen.findByRole("dialog", { name: "Settings" });
  await user.click(within(dialog).getByRole("button", { name: "Providers" }));
  expect(await within(dialog).findByRole("combobox", { name: "Computer" })).toHaveTextContent("Mac");

  await user.click(await within(dialog).findByRole("button", { name: /^Install/ }));
  expect(await within(dialog).findByText("Mac Studio local disk full")).toBeVisible();

  await user.click(within(dialog).getByRole("button", { name: "Resources" }));
  await user.click(within(dialog).getByRole("combobox", { name: "Computer" }));
  await user.click(await screen.findByRole("option", { name: "Tokyo" }));

  await user.click(within(dialog).getByRole("button", { name: "Providers" }));
  expect(await within(dialog).findByRole("combobox", { name: "Computer" })).toHaveTextContent("Tokyo");
  await waitFor(() => expect(remote.callsTo("GET", /^\/api\/providers$/)).not.toHaveLength(0));
  expect(within(dialog).queryByText("Mac Studio local disk full")).toBeNull();
  expect(remote.callsTo("POST", /providers/)).toHaveLength(0);
});
