import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { createClient } from "../client.ts";
import { defaultLookOf, lookKey, slimeLookOf } from "../../shared/slimes.ts";
import { DeviceScope, FleetLooks, type FleetLookOf } from "../device-scope.tsx";
import { serverInfoFor } from "../../shared/server-info.ts";
import { FEISHU_SETUP_POLL_MS } from "../limits.ts";
import { ChannelsSettings } from "./ChannelsSettings.tsx";
import type { FeishuStatusView } from "../../shared/feishu.ts";

const empty: FeishuStatusView = {
  state: "unconfigured",
  appId: null,
  registration: null,
  brand: null,
  botName: null,
  ownerName: null,
  ownerOpenId: null,
  missing: [],
  lastError: null,
  chats: [],
};
const app = { ...empty, appId: "cli_test", botName: "Office bot", state: "awaiting_owner" };

function setup(
  get: () => Response,
  write?: (path: string, method: string, body: unknown) => Response,
  lookOf?: FleetLookOf,
) {
  const fetch = vi.fn(async (path: string, options: RequestInit) => {
    if (!options.method) return get();
    if (!write) throw new Error("Unexpected write");
    return write(path, options.method, options.body ? JSON.parse(String(options.body)) : undefined);
  });
  vi.stubGlobal("fetch", fetch);
  render(
    <QueryClientProvider client={new QueryClient()}>
      {lookOf ? <FleetLooks lookOf={lookOf}><ChannelsSettings /></FleetLooks> : <ChannelsSettings />}
    </QueryClientProvider>,
  );
  return fetch;
}

it("shows the channel mark and resolves each group avatar by its local PM ID", async () => {
  const chats = [5, 9].map((pmId) => ({
    name: `Group ${pmId}`,
    target: { kind: "pm", pmId },
    chatId: `oc_${pmId}`,
    archived: false,
    guestTier: "observer",
    triggerMode: "auto",
  }));
  const custom = slimeLookOf("kiwi", "sky");
  setup(
    () => Response.json({ ...app, state: "connected", chats }),
    undefined,
    (device, id) => device === "" && id === 5 ? custom : defaultLookOf(id),
  );
  const region = (name: string) => screen.getByRole("region", { name });
  await screen.findByText("Connected");
  expect(region("Lark / Feishu").querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  expect(region("Group 5").querySelector("[data-look]")).toHaveAttribute("data-look", lookKey(custom));
  expect(region("Group 9").querySelector("[data-look]")).toHaveAttribute("data-look", lookKey(defaultLookOf(9)));
});

it("shows the registration URL as a QR code, refreshes its expiry and cancels registration", async () => {
  let state = empty;
  const registration = { url: "https://example.org/register/example", expiresAt: Date.now() + 60_000 };
  setup(
    () => Response.json(state),
    (path, method) => {
      expect(path).toBe("/api/feishu/registration");
      state = method === "POST" ? { ...empty, state: "registering", registration } : empty;
      return Response.json(state);
    },
  );
  fireEvent.click(await screen.findByText("Show QR code"));
  expect(await screen.findByRole("img", { name: "Feishu registration QR code" })).toBeVisible();
  expect(screen.getByText(/Expires in/)).toBeVisible();
  state = { ...state, registration: { ...registration, expiresAt: Date.now() - 1 } };
  fireEvent.click(screen.getByText("Refresh"));
  expect(await screen.findByText("Code expired")).toBeVisible();
  fireEvent.click(screen.getByText("Cancel registration"));
  expect(await screen.findByText("Not connected")).toBeVisible();
});

it("validates manual credentials and keeps the form available after a rejected save", async () => {
  const fetch = setup(
    () => Response.json(empty),
    () => Response.json({}, { status: 400 }),
  );
  fireEvent.click(await screen.findByText("Enter manually"));
  expect(screen.getByText("Connect")).toBeDisabled();
  fireEvent.change(screen.getByLabelText("App ID"), { target: { value: "invalid" } });
  expect(screen.getByRole("alert")).toHaveTextContent("Enter an app ID");
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByLabelText("App ID"), { target: { value: " cli_test " } });
  fireEvent.change(screen.getByLabelText("App secret"), { target: { value: " test " } });
  fireEvent.click(screen.getByText("Connect"));
  expect(await screen.findByText(/The request failed/)).toBeVisible();
  expect(fetch).toHaveBeenCalledWith(
    "/api/feishu/credentials",
    expect.objectContaining({
      method: "PUT",
      body: JSON.stringify({ brand: "feishu", appId: "cli_test", appSecret: "test" }),
    }),
  );
});

it.each([
  ["forbidden_peer", 403, "Open Channels on the host computer."],
  ["unavailable", 501, "Feishu is unavailable on this computer."],
  ["internal", 500, "Could not load Feishu settings."],
])("offers a read-only recovery path for %s", async (code, status, message) => {
  let ok = false;
  setup(() => (ok ? Response.json(empty) : Response.json({ code }, { status: Number(status) })));
  expect(await screen.findByText(message)).toBeVisible();
  expect(screen.queryByText("Show QR code")).toBeNull();
  ok = true;
  fireEvent.click(screen.getByText("Retry"));
  expect(await screen.findByText("Show QR code")).toBeVisible();
});

it("preserves leading zeroes and removes the binding code after owner binding", async () => {
  let bound = false;
  setup(
    () => Response.json(bound ? { ...app, state: "connected", ownerOpenId: "ou_one", ownerName: "Alex" } : app),
    (path) => {
      expect(path).toBe("/api/feishu/bind-code");
      return Response.json({ code: "001234", expiresAt: Date.now() + 60_000 });
    },
  );
  fireEvent.click(await screen.findByText("Show binding code"));
  expect(await screen.findByText("001234")).toBeVisible();
  bound = true;
  await waitFor(() => expect(screen.getByText("Refresh")).toBeEnabled());
  fireEvent.click(screen.getByText("Refresh"));
  expect(await screen.findByText("Owner Alex")).toBeVisible();
  expect(screen.queryByText("001234")).toBeNull();
});

it("applies a project policy after confirmation, resyncs and disconnects with the selected option", async () => {
  const user = userEvent.setup();
  let connected = true;
  let guestTier = "observer";
  const chat = () => ({
    name: "Studio",
    target: { kind: "pm", pmId: 5 },
    chatId: "oc_one",
    triggerMode: "auto",
    guestTier,
    archived: false,
  });
  const status = () => (connected ? { ...app, state: "connected", chats: [chat()] } : empty);
  const write = vi.fn((path, method, body) => {
    if (method === "PUT") {
      guestTier = body.guestTier;
      return Response.json(chat());
    }
    if (path.endsWith("disconnect")) connected = false;
    return Response.json(status());
  });
  setup(() => Response.json(status()), write);
  await user.click(await screen.findByRole("combobox", { name: "Guest access" }));
  await user.click(screen.getByRole("option", { name: "Collaborator" }));
  expect(write).not.toHaveBeenCalled();
  await user.click(screen.getByText("Allow collaborator"));
  await waitFor(() => expect(write).toHaveBeenCalledWith("/api/feishu/chats/5/policy", "PUT", { guestTier: "collaborator" }));
  await user.click(screen.getByText("Resync groups"));
  expect(write).toHaveBeenCalledWith("/api/feishu/resync", "POST", undefined);
  await user.click(screen.getByText("Disconnect…"));
  const toggle = screen.getByRole("switch");
  expect(toggle).not.toBeChecked();
  await user.click(toggle);
  await user.click(screen.getByText("Confirm disconnect"));
  expect(write).toHaveBeenCalledWith("/api/feishu/disconnect", "POST", { dissolveChats: true });
  expect(await screen.findByText("Not connected")).toBeVisible();
});

it("does not send local setup requests while viewing a peer", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  render(
    <DeviceScope client={createClient("remote")} server={serverInfoFor("linux")}>
      <ChannelsSettings />
    </DeviceScope>,
  );
  expect(screen.getByText("Open Channels on the host computer.")).toBeVisible();
  expect(fetch).not.toHaveBeenCalled();
});

it("polls a pending registration until the scan connects", async () => {
  let scanned = false;
  setup(() =>
    Response.json(
      scanned
        ? { ...app, state: "connected" }
        : {
            ...empty,
            state: "registering",
            registration: { url: "https://example.org/register", expiresAt: Date.now() + 60_000 },
          },
    ),
  );
  expect(await screen.findByRole("img")).toBeVisible();
  scanned = true;
  expect(await screen.findByText("Connected", {}, { timeout: FEISHU_SETUP_POLL_MS + 1_000 })).toBeVisible();
  expect(screen.queryByRole("img")).toBeNull();
});

it("hides connection error banner when connected while keeping connecting and auth_failed errors visible", async () => {
  let current = {
    ...app,
    state: "connected",
    ownerOpenId: "ou_owner",
    ownerName: "Alex",
    lastError: "连飞书时出了意外的错，详情已记进日志",
  };
  setup(() => Response.json(current));

  await screen.findByText("Connected");
  expect(screen.queryByText(/Feishu reported a connection error/)).toBeNull();
  expect(screen.queryByText(/Check your app credentials/)).toBeNull();

  current = { ...current, state: "connecting", lastError: "ws dropped" };
  fireEvent.click(screen.getByText("Refresh"));
  expect(await screen.findByText("Connecting…")).toBeVisible();
  expect(screen.getByText(/Feishu reported a connection error/)).toBeVisible();

  current = { ...current, state: "auth_failed", lastError: "飞书凭证失效（错误码 99991663）" };
  fireEvent.click(screen.getByText("Refresh"));
  expect(await screen.findByText("Authentication failed")).toBeVisible();
  expect(screen.getByText(/Check your app credentials and reconnect/)).toBeVisible();
  expect(screen.queryByText(/Feishu reported a connection error/)).toBeNull();
});
