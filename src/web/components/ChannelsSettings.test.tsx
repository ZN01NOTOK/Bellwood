import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import { DeviceReadsProvider } from "../data-view.ts";
import { ChannelsPage } from "../next/settings/ChannelsPage.tsx";
import type { AccountId, AccountStatusView, DeviceFingerprint, DeviceInfo, MeshDeviceView } from "../../shared/index.ts";
import { createClient } from "../client.ts";
import type { DeviceView } from "../devices.ts";
import { initialState } from "../state.ts";
import { defaultLookOf, slimeLookOf } from "../../shared/slimes.ts";
import { DeviceScope, FleetLooks, type FleetLookOf } from "../device-scope.tsx";
import { serverInfoFor } from "../../shared/server-info.ts";
import { FEISHU_SETUP_POLL_MS } from "../limits.ts";
import { followComputers } from "../test-utils.ts";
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

it("shows the channel mark and omits group avatars", async () => {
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
  expect(region("Lark / Feishu")).toHaveTextContent("Office bot");
  expect(region("Lark / Feishu").querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  expect(region("Group 5").querySelector("[data-look]")).toBeNull();
  expect(region("Group 9").querySelector("[data-look]")).toBeNull();
});

it("keeps only the desktop channel heading when the bot has no name", async () => {
  desktopChannels(["Mac"], { "/api/feishu": () => Response.json({ ...connected, botName: null }) });
  await screen.findByText("Connected");
  expect(screen.getAllByText("Lark / Feishu")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "More for Bot" })).toBeEnabled();
});

it("keeps the fallback name and counted disclosure on phones", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));
  try {
    const chats = Array.from({ length: 18 }, (_, i) => group(i + 1, `Project ${i + 1}`));
    setup(() => Response.json({ ...connected, botName: null, chats }));
    expect(await screen.findByRole("button", { name: "Show 18" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getAllByText("Lark / Feishu")).toHaveLength(2);
  } finally {
    vi.unstubAllGlobals();
  }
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

it("manages the account bot from this computer even inside a peer's scope", async () => {
  const fetch = vi.fn(async () => Response.json(empty));
  vi.stubGlobal("fetch", fetch);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DeviceScope client={createClient("remote")} server={serverInfoFor("linux")}>
        <ChannelsSettings />
      </DeviceScope>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Show QR code")).toBeVisible();
  expect(screen.queryByText("Open Channels on the host computer.")).toBeNull();
  expect(fetch).toHaveBeenCalledWith("/api/feishu", expect.anything());
  expect(screen.queryByRole("region", { name: "Computers" })).toBeNull();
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

const MAC = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d";
const TOKYO = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
const OLD = "33333333-3333-4333-8333-333333333333";
followComputers(TOKYO);
const FP = "a".repeat(64) as DeviceFingerprint;

function computer(id: string, name: string, platform: string, status: DeviceView["status"]): DeviceView {
  const self = id === MAC;
  const info: DeviceInfo = { id, name, platform, self, online: status === "online", link: self ? "local" : "relay", fingerprint: null };
  return { key: self ? "" : id, info, state: initialState, status, lastOnlineAt: 1_000 };
}

function group(pmId: number, name: string) {
  return { name, target: { kind: "pm", pmId }, chatId: `oc_${name}`, archived: false, guestTier: "observer", triggerMode: "auto", guestCount: 0 };
}

function account(over: Partial<Extract<AccountStatusView, { state: "signed_in" }>> = {}): AccountStatusView {
  return {
    state: "signed_in",
    login: { provider: "github", userId: "1", login: "alice" },
    accountId: "acct_abcdefghijklmnopqrstuvwxyz" as AccountId,
    relayUrl: "https://relay.test",
    relay: "connected",
    devices: [
      { id: MAC, name: "Mac", platform: "darwin", fingerprint: FP, self: true, online: true, link: "local", lastSeenAt: null },
      { id: TOKYO, name: "Tokyo", platform: "linux", fingerprint: FP, self: false, online: true, link: "relay", lastSeenAt: null },
    ],
    approvals: [],
    centerPriority: [MAC, TOKYO],
    feishuHolder: TOKYO,
    ...over,
  };
}

type Route = (method: string, body: unknown) => Response | Promise<Response>;

function renderChannels(routes: Record<string, Route>, body: React.ReactElement) {
  const fetch = vi.fn(async (path: string, options: RequestInit = {}) => {
    const method = options.method ?? "GET";
    const route = routes[`${method} ${path}`] ?? routes[path];
    if (!route) throw new Error(`Unexpected ${method} ${path}`);
    return route(method, options.body ? JSON.parse(String(options.body)) : undefined);
  });
  vi.stubGlobal("fetch", fetch);
  // Matches the app's query client, which surfaces a failed read at once instead of retrying.
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={qc}>{body}</QueryClientProvider>);
  return Object.assign(fetch, { unmount: view.unmount });
}

function setupFleet(devices: readonly DeviceView[], routes: Record<string, Route>, lookOf?: FleetLookOf) {
  const body = <ChannelsSettings devices={devices} />;
  return renderChannels(routes, lookOf ? <FleetLooks lookOf={lookOf}>{body}</FleetLooks> : body);
}

function desktopChannels(names: ["Mac"] | ["Mac", "Tokyo"], routes: Record<string, Route>) {
  const computers = names.map(name => computer(name === "Mac" ? MAC : TOKYO, name, "linux", "online"));
  const reads = createStore(() => new Map(computers.map(d => [d.key, { status: d.status, writable: true, lastOnlineAt: d.lastOnlineAt }])));
  return renderChannels(routes, <DeviceReadsProvider value={reads}><ChannelsPage computers={computers} onClose={() => {}} /></DeviceReadsProvider>);
}

const connected = { ...app, state: "connected", ownerOpenId: "ou_owner", ownerName: "Alex" };
const computerLabels = (region: HTMLElement) =>
  Array.from(region.querySelectorAll<HTMLElement>("[data-slot='settings-row']")).map((r) => r.querySelector("label")?.textContent);

describe("Channels across computers", () => {
  it("shows a single desktop computer’s resync failure until a successful retry", async () => {
    const resync = vi.fn().mockImplementationOnce(() => Response.json({ code: "internal" }, { status: 500 }))
      .mockImplementation(() => Response.json(connected));
    desktopChannels(["Mac"], { "/api/feishu": () => Response.json(connected), "POST /api/feishu/resync": resync });
    const button = await screen.findByRole("button", { name: "Resync groups" });
    await userEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t save changes. Try again.");
    await userEvent.click(button);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(resync).toHaveBeenCalledTimes(2);
  });

  it("searches desktop groups across computers and retains the failed computer until retry succeeds", async () => {
    const user = userEvent.setup();
    const local = { ...connected, hosting: true, chats: [group(1, "Billing Core"), ...Array.from({ length: 9 }, (_, i) => group(i + 2, "Other " + i))] };
    const remote = { ...connected, hosting: false, chats: [group(1, "Billing Mobile")] };
    let failed = true;
    desktopChannels(["Mac", "Tokyo"], {
      "/api/account": () => Response.json(account({ feishuHolder: MAC })),
      "/api/feishu": () => Response.json(local),
      [`/d/${TOKYO}/api/feishu`]: () => Response.json(remote),
      "POST /api/feishu/resync": () => Response.json(local),
      [`POST /d/${TOKYO}/api/feishu/resync`]: () => failed ? Response.json({ code: "internal" }, { status: 500 }) : Response.json(remote),
    });
    const search = await screen.findByLabelText("Search project groups");
    await screen.findByText("Billing Mobile (Tokyo)");
    await user.type(search, "billing");
    expect(screen.getByText("Billing Core (Mac)")).toBeVisible();
    expect(screen.getByText("Billing Mobile (Tokyo)")).toBeVisible();
    expect(screen.queryByText("Other 0 (Mac)")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Resync groups" }));
    const tokyo = screen.getByRole("group", { name: "Tokyo" });
    const error = "Couldn’t save changes. Try again.";
    await waitFor(() => expect(tokyo).toHaveAccessibleDescription(error));
    await user.type(search, " core");
    expect(screen.queryByText("Billing Mobile (Tokyo)")).toBeNull();
    expect(screen.getByRole("alert")).toBeVisible();
    await user.type(search, "x");
    expect(screen.getByText("No matching project groups")).toBeVisible();
    expect(tokyo).toHaveAccessibleDescription(error);
    failed = false;
    await user.click(within(tokyo).getByRole("button", { name: "Resync" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("shows the active host, promotes another computer directly to host, and routes each group change to the computer that owns it", async () => {
    const user = userEvent.setup();
    let priority = [MAC, TOKYO];
    let holder = MAC;
    const tokyoLook = slimeLookOf("kiwi", "sky");
    const write = vi.fn((_method: string, body: unknown) => Response.json(body));
    const fetch = setupFleet(
      [computer(MAC, "Mac", "darwin", "online"), computer(TOKYO, "Tokyo", "linux", "online")],
      {
        "/api/account": () => Response.json(account({ centerPriority: priority, feishuHolder: holder })),
        "PUT /api/account/priority": (_m, body) => {
          priority = (body as { priority: string[] }).priority;
          holder = priority[0]!;
          return Response.json(account({ centerPriority: priority, feishuHolder: holder }));
        },
        "/api/feishu": () => Response.json({ ...connected, hosting: holder === MAC, chats: [group(5, "Mac studio")] }),
        [`/d/${TOKYO}/api/feishu`]: () => Response.json({ ...connected, hosting: holder === TOKYO, chats: [group(5, "Tokyo lab")] }),
        [`PUT /d/${TOKYO}/api/feishu/chats/5/policy`]: (m, body) => write(m, body),
        [`POST /d/${TOKYO}/api/feishu/resync`]: () => Response.json({ ...connected, hosting: holder === TOKYO, chats: [group(5, "Tokyo lab")] }),
      },
      (device, id) => (device === TOKYO && id === 5 ? tokyoLook : defaultLookOf(id)),
    );
    const hubs = await screen.findByRole("region", { name: "Computers" });
    await waitFor(() => expect(computerLabels(hubs)).toEqual(["Mac", "Tokyo"]));
    expect(within(hubs).getByText("Host")).toBeVisible();
    expect(within(hubs).getByText("This computer")).toBeVisible();
    expect(within(hubs).queryByRole("button", { name: /^Move / })).toBeNull();
    expect(hubs.querySelector(".settings-rank")).toBeNull();

    const groups = screen.getByRole("region", { name: "Project groups" });
    expect(within(groups).getByRole("heading", { name: /Mac/ })).toBeVisible();
    expect(within(groups).getByRole("heading", { name: /Tokyo/ })).toBeVisible();
    const tokyoGroup = await screen.findByRole("region", { name: "Tokyo lab" });
    expect(tokyoGroup.querySelector("[data-look]")).toBeNull();

    await user.click(within(tokyoGroup).getByRole("combobox", { name: "Respond to" }));
    await user.click(screen.getByRole("option", { name: "Mentions only" }));
    await waitFor(() => expect(write).toHaveBeenCalledWith("PUT", { triggerMode: "mention_only" }));

    await user.click(within(groups).getByRole("button", { name: "Resync Tokyo" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(`/d/${TOKYO}/api/feishu/resync`, expect.objectContaining({ method: "POST" })));

    await user.click(within(hubs).getByRole("button", { name: "Set Tokyo as host" }));
    await waitFor(() => expect(computerLabels(hubs)).toEqual(["Tokyo", "Mac"]));
    expect(priority).toEqual([TOKYO, MAC]);
    expect(within(hubs).getByRole("button", { name: "Set Mac as host" })).toBeVisible();
  });

  it("keeps this computer editable when another computer is offline or runs an older version", async () => {
    const user = userEvent.setup();
    let old = true;
    const fetch = setupFleet(
      [computer(MAC, "Mac", "darwin", "online"), computer(TOKYO, "Tokyo", "linux", "online"), computer(OLD, "Old PC", "win32", "offline")],
      {
        "/api/account": () =>
          Response.json(account({ centerPriority: [MAC, TOKYO, OLD], feishuHolder: MAC, devices: [...(account() as { devices: MeshDeviceView[] }).devices, { id: OLD, name: "Old PC", platform: "win32", fingerprint: FP, self: false, online: false, link: null, lastSeenAt: 1 }] })),
        "/api/feishu": () => Response.json({ ...connected, hosting: true, chats: [group(5, "Mac studio")] }),
        [`/d/${TOKYO}/api/feishu`]: () => (old ? Response.json({ code: "forbidden_peer" }, { status: 403 }) : Response.json({ ...connected, hosting: false, chats: [] })),
      },
    );
    const hubs = await screen.findByRole("region", { name: "Computers" });
    expect(await within(hubs).findByText("Needs update")).toBeVisible();
    expect(within(hubs).getByText("Offline")).toBeVisible();
    expect(fetch.mock.calls.some(([path]) => String(path).startsWith(`/d/${OLD}/`))).toBe(false);

    const groups = screen.getByRole("region", { name: "Project groups" });
    expect(within(screen.getByRole("region", { name: "Mac studio" })).getByRole("combobox", { name: "Respond to" })).toBeEnabled();
    expect(within(groups).queryByRole("button", { name: "Resync Old PC" })).toBeNull();

    old = false;
    await user.click(within(hubs).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(within(hubs).queryByText("Needs update")).toBeNull());
    expect(within(groups).getByRole("button", { name: "Resync Tokyo" })).toBeVisible();
  });

  it("asks the hub computer for the binding code and waits while no computer holds the hub", async () => {
    const user = userEvent.setup();
    let holder: string | null = null;
    setupFleet(
      [computer(MAC, "Mac", "darwin", "online"), computer(TOKYO, "Tokyo", "linux", "online")],
      {
        "/api/account": () => Response.json(account({ feishuHolder: holder })),
        "/api/feishu": () => Response.json({ ...app, hosting: false }),
        [`/d/${TOKYO}/api/feishu`]: () => Response.json({ ...app, hosting: holder === TOKYO }),
        [`POST /d/${TOKYO}/api/feishu/bind-code`]: () => Response.json({ code: "004321", expiresAt: Date.now() + 60_000 }),
      },
    );
    expect((await screen.findByText("Waiting for hub…")).closest("button")).toBeDisabled();
    holder = TOKYO;
    await user.click(screen.getByText("Refresh"));
    await user.click(await screen.findByText("Show binding code"));
    expect(await screen.findByText("004321")).toBeVisible();
  });

  it("keeps each computer's status and Retry when the account cannot be read", async () => {
    const user = userEvent.setup();
    let old = true;
    setupFleet([computer(MAC, "Mac", "darwin", "online"), computer(TOKYO, "Tokyo", "linux", "online")], {
      "/api/account": () => Response.json({ code: "internal", text: "Account store is locked" }, { status: 500 }),
      "/api/feishu": () => Response.json({ ...connected, hosting: true, chats: [group(5, "Mac studio")] }),
      [`/d/${TOKYO}/api/feishu`]: () => (old ? Response.json({ code: "forbidden_peer" }, { status: 403 }) : Response.json({ ...connected, hosting: false, chats: [] })),
    });
    const hubs = await screen.findByRole("region", { name: "Computers" });
    expect(await within(hubs).findByRole("alert")).toBeVisible();
    expect(await within(hubs).findByText("Needs update")).toBeVisible();
    expect(within(hubs).getByText("Host")).toBeVisible();
    expect(within(hubs).queryByRole("button", { name: /as host$/ })).toBeNull();
    old = false;
    await user.click(within(hubs).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(within(hubs).queryByText("Needs update")).toBeNull());
    expect(within(screen.getByRole("region", { name: "Project groups" })).getByRole("button", { name: "Resync Tokyo" })).toBeVisible();
  });

  function hubFleet(bindCode: Record<string, () => Response | Promise<Response>>) {
    const state = { holder: MAC as string | null, next: TOKYO as string | null, priority: [MAC, TOKYO] };
    const fetch = setupFleet([computer(MAC, "Mac", "darwin", "online"), computer(TOKYO, "Tokyo", "linux", "online")], {
      "/api/account": () => Response.json(account({ feishuHolder: state.holder, centerPriority: state.priority })),
      "PUT /api/account/priority": (_m, body) => {
        state.priority = (body as { priority: string[] }).priority;
        state.holder = state.next;
        return Response.json(account({ feishuHolder: state.holder, centerPriority: state.priority }));
      },
      "/api/feishu": () => Response.json({ ...app, hosting: state.holder === MAC }),
      [`/d/${TOKYO}/api/feishu`]: () => Response.json({ ...app, hosting: state.holder === TOKYO }),
      ...Object.fromEntries(Object.entries(bindCode).map(([path, reply]) => [`POST ${path}`, () => reply()])),
    });
    return { ...state, get holder() { return state.holder; }, set holder(v: string | null) { state.holder = v; }, get next() { return state.next; }, set next(v: string | null) { state.next = v; }, unmount: fetch.unmount };
  }

  it("drops the binding code when the hub moves to another computer or to none", async () => {
    const user = userEvent.setup();
    const state = hubFleet({
      "/api/feishu/bind-code": () => Response.json({ code: "111222", expiresAt: Date.now() + 60_000 }),
      [`/d/${TOKYO}/api/feishu/bind-code`]: () => Response.json({ code: "004321", expiresAt: Date.now() + 60_000 }),
    });
    await user.click(await screen.findByText("Show binding code"));
    expect(await screen.findByText("111222")).toBeVisible();
    state.holder = null;
    await user.click(screen.getByText("Refresh"));
    expect((await screen.findByText("Waiting for hub…")).closest("button")).toBeDisabled();
    expect(screen.queryByText("111222")).toBeNull();
    state.holder = MAC;
    await user.click(screen.getByText("Refresh"));
    expect(await screen.findByText("New binding code")).toBeVisible();
    expect(screen.getByText("111222")).toBeVisible();
    await user.click(within(screen.getByRole("region", { name: "Computers" })).getByRole("button", { name: "Set Tokyo as host" }));
    expect(await screen.findByText("Show binding code")).toBeVisible();
    expect(screen.queryByText("111222")).toBeNull();
    await user.click(screen.getByText("Show binding code"));
    expect(await screen.findByText("004321")).toBeVisible();
  });

  it("ignores a binding code that answers after the hub moved", async () => {
    const user = userEvent.setup();
    let answer = (_code: string) => {};
    const late = new Promise<Response>((resolve) => {
      answer = (code) => resolve(Response.json({ code, expiresAt: Date.now() + 60_000 }));
    });
    hubFleet({ "/api/feishu/bind-code": () => late });
    await user.click(await screen.findByText("Show binding code"));
    await user.click(within(screen.getByRole("region", { name: "Computers" })).getByRole("button", { name: "Set Tokyo as host" }));
    await waitFor(() => expect(computerLabels(screen.getByRole("region", { name: "Computers" }))).toEqual(["Tokyo", "Mac"]));
    answer("999888");
    await waitFor(() => expect(screen.getByText("Show binding code").closest("button")).toBeEnabled());
    expect(screen.queryByText("999888")).toBeNull();
  });

  it("keeps the current hub's binding code when another hub's in-flight request resolves late", async () => {
    const user = userEvent.setup();
    let resolveMac = (_code: string) => {};
    const pendingMac = new Promise<Response>((resolve) => {
      resolveMac = (code) => resolve(Response.json({ code, expiresAt: Date.now() + 60_000 }));
    });
    const state = hubFleet({
      "/api/feishu/bind-code": () => pendingMac,
      [`/d/${TOKYO}/api/feishu/bind-code`]: () => Response.json({ code: "004321", expiresAt: Date.now() + 60_000 }),
    });
    const hubs = await screen.findByRole("region", { name: "Computers" });
    await user.click(within(hubs).getByRole("button", { name: "Set Tokyo as host" }));
    await waitFor(() => expect(computerLabels(hubs)).toEqual(["Tokyo", "Mac"]));
    await user.click(await screen.findByText("Show binding code"));
    expect(await screen.findByText("004321")).toBeVisible();

    state.next = MAC;
    await user.click(within(hubs).getByRole("button", { name: "Set Mac as host" }));
    await waitFor(() => expect(computerLabels(hubs)).toEqual(["Mac", "Tokyo"]));
    await user.click(await screen.findByText("Show binding code"));

    state.next = TOKYO;
    await user.click(within(hubs).getByRole("button", { name: "Set Tokyo as host" }));
    await waitFor(() => expect(computerLabels(hubs)).toEqual(["Tokyo", "Mac"]));
    expect(await screen.findByText("004321")).toBeVisible();

    resolveMac("999888");
    await waitFor(() => expect(screen.getByText("New binding code").closest("button")).toBeEnabled());
    expect(screen.getByText("004321")).toBeVisible();
    expect(screen.queryByText("999888")).toBeNull();

    state.next = MAC;
    await user.click(within(hubs).getByRole("button", { name: "Set Mac as host" }));
    await waitFor(() => expect(computerLabels(hubs)).toEqual(["Mac", "Tokyo"]));
    expect(screen.queryByText("999888")).toBeNull();
  });

  it("drops a binding code from an earlier lease if the hub moves away and back before it resolves", async () => {
    const user = userEvent.setup();
    let resolveMac = (_code: string) => {};
    const pendingMac = new Promise<Response>((resolve) => {
      resolveMac = (code) => resolve(Response.json({ code, expiresAt: Date.now() + 60_000 }));
    });
    const state = hubFleet({ "/api/feishu/bind-code": () => pendingMac });
    const hubs = await screen.findByRole("region", { name: "Computers" });
    await user.click(await screen.findByText("Show binding code"));

    await user.click(within(hubs).getByRole("button", { name: "Set Tokyo as host" }));
    await waitFor(() => expect(computerLabels(hubs)).toEqual(["Tokyo", "Mac"]));
    state.next = MAC;
    await user.click(within(hubs).getByRole("button", { name: "Set Mac as host" }));
    await waitFor(() => expect(computerLabels(hubs)).toEqual(["Mac", "Tokyo"]));

    resolveMac("999888");
    await waitFor(() => expect(screen.getByText("Show binding code").closest("button")).toBeEnabled());
    expect(screen.queryByText("999888")).toBeNull();
  });

  it("ignores a binding code response after the panel unmounts", async () => {
    const user = userEvent.setup();
    let resolveMac = (_code: string) => {};
    const pendingMac = new Promise<Response>((resolve) => {
      resolveMac = (code) => resolve(Response.json({ code, expiresAt: Date.now() + 60_000 }));
    });
    const errorSpy = vi.spyOn(console, "error");
    const fleet = hubFleet({ "/api/feishu/bind-code": () => pendingMac });
    await user.click(await screen.findByText("Show binding code"));
    fleet.unmount();
    resolveMac("999888");
    await pendingMac;
    await Promise.resolve();
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("auto-collapses long project group lists, supports toggling, keyword search, and an empty-match state", async () => {
    const user = userEvent.setup();
    const macChats = Array.from({ length: 10 }, (_, i) => group(i + 1, i === 3 ? "Billing Core" : `Mac Project ${i + 1}`));
    const tokyoChats = Array.from({ length: 8 }, (_, i) => group(i + 20, i === 2 ? "Billing Mobile" : `Tokyo Lab ${i + 1}`));
    setupFleet(
      [computer(MAC, "Mac", "darwin", "online"), computer(TOKYO, "Tokyo", "linux", "online")],
      {
        "/api/account": () => Response.json(account({ centerPriority: [MAC, TOKYO], feishuHolder: MAC })),
        "/api/feishu": () => Response.json({ ...connected, hosting: true, chats: macChats }),
        [`/d/${TOKYO}/api/feishu`]: () => Response.json({ ...connected, hosting: false, chats: tokyoChats }),
      },
    );
    const groups = await screen.findByRole("region", { name: "Project groups" });
    const toggle = await within(groups).findByRole("button", { name: "Show 18" });
    expect(within(groups).getByText("18")).toBeVisible();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(groups).queryByRole("region", { name: "Billing Core" })).toBeNull();

    // Typing in search expands automatically and filters across computers.
    const search = within(groups).getByRole("searchbox", { name: "Search project groups" });
    await user.type(search, "billing");
    expect(within(groups).getByRole("region", { name: "Billing Core" })).toBeVisible();
    expect(within(groups).getByRole("region", { name: "Billing Mobile" })).toBeVisible();
    expect(within(groups).queryByRole("region", { name: "Mac Project 1" })).toBeNull();

    // Unmatched query renders a clear empty state with Show all.
    await user.clear(search);
    await user.type(search, "nonexistent");
    expect(within(groups).getByRole("status")).toHaveTextContent("No project groups match “nonexistent”.");
    await user.click(within(groups).getByRole("button", { name: "Show all" }));
    expect(search).toHaveValue("");
    expect(within(groups).getByRole("button", { name: "Show 18" })).toHaveAttribute("aria-expanded", "false");

    // Manual expand and collapse.
    await user.click(within(groups).getByRole("button", { name: "Show 18" }));
    expect(within(groups).getByRole("button", { name: "Hide" })).toHaveAttribute("aria-expanded", "true");
    expect(within(groups).getByRole("region", { name: "Mac Project 1" })).toBeVisible();
    await user.click(within(groups).getByRole("button", { name: "Hide" }));
    expect(within(groups).queryByRole("region", { name: "Mac Project 1" })).toBeNull();
  });

  it.each([
    ["loading", () => new Promise<Response>(() => {}), "Loading…"],
    ["needs_update", () => Response.json({ code: "forbidden_peer" }, { status: 403 }), "Needs update"],
    ["error", () => Response.json({ code: "internal" }, { status: 500 }), "Couldn't load"],
    ["not_synced", () => Response.json(empty), "Not synced"],
    ["disabled", () => Response.json({ ...connected, state: "disabled", hosting: false }), "Disabled"],
    ["auth_failed", () => Response.json({ ...connected, state: "auth_failed", hosting: false }), "Authentication failed"],
  ])("blocks ineligible %s peer from being set as host and lets the active host recover from rank 2", async (_label, tokyoReply, statusLabel) => {
    const user = userEvent.setup();
    let priority = [MAC, TOKYO];
    const fleet = setupFleet(
      [computer(MAC, "Mac", "darwin", "online"), computer(TOKYO, "Tokyo", "linux", "online")],
      {
        "/api/account": () => Response.json(account({ centerPriority: priority, feishuHolder: MAC })),
        "PUT /api/account/priority": (_m, body) => {
          priority = (body as { priority: string[] }).priority;
          return Response.json(account({ centerPriority: priority, feishuHolder: MAC }));
        },
        "/api/feishu": () => Response.json({ ...connected, hosting: true, chats: [] }),
        [`/d/${TOKYO}/api/feishu`]: tokyoReply,
      },
    );
    const hubs = await screen.findByRole("region", { name: "Computers" });
    expect(await within(hubs).findByText(statusLabel)).toBeVisible();
    expect(within(hubs).queryByRole("button", { name: "Set Tokyo as host" })).toBeNull();
    fleet.unmount();

    // When the ineligible peer already sits at rank 1, it must not stick on "Switching…" and the active host can reclaim rank 1.
    priority = [TOKYO, MAC];
    setupFleet(
      [computer(MAC, "Mac", "darwin", "online"), computer(TOKYO, "Tokyo", "linux", "online")],
      {
        "/api/account": () => Response.json(account({ centerPriority: priority, feishuHolder: MAC })),
        "PUT /api/account/priority": (_m, body) => {
          priority = (body as { priority: string[] }).priority;
          return Response.json(account({ centerPriority: priority, feishuHolder: MAC }));
        },
        "/api/feishu": () => Response.json({ ...connected, hosting: true, chats: [] }),
        [`/d/${TOKYO}/api/feishu`]: tokyoReply,
      },
    );
    const stuckHubs = await screen.findByRole("region", { name: "Computers" });
    expect(await within(stuckHubs).findByText(statusLabel)).toBeVisible();
    expect(within(stuckHubs).queryByText("Switching…")).toBeNull();
    expect(within(stuckHubs).getByText("Host")).toBeVisible();
    await user.click(within(stuckHubs).getByRole("button", { name: "Keep Mac as host" }));
    await waitFor(() => expect(computerLabels(stuckHubs)).toEqual(["Mac", "Tokyo"]));
    expect(priority).toEqual([MAC, TOKYO]);
    expect(within(stuckHubs).queryByRole("button", { name: "Keep Mac as host" })).toBeNull();
  });

  it("lets the active host cancel a pending host switch when rank 1 is eligible but has not taken the lease yet", async () => {
    const user = userEvent.setup();
    let priority = [TOKYO, MAC];
    setupFleet(
      [computer(MAC, "Mac", "darwin", "online"), computer(TOKYO, "Tokyo", "linux", "online")],
      {
        "/api/account": () => Response.json(account({ centerPriority: priority, feishuHolder: MAC })),
        "PUT /api/account/priority": (_m, body) => {
          priority = (body as { priority: string[] }).priority;
          return Response.json(account({ centerPriority: priority, feishuHolder: MAC }));
        },
        "/api/feishu": () => Response.json({ ...connected, hosting: true, chats: [] }),
        [`/d/${TOKYO}/api/feishu`]: () => Response.json({ ...connected, hosting: false, chats: [] }),
      },
    );
    const hubs = await screen.findByRole("region", { name: "Computers" });
    expect(await within(hubs).findByText("Switching…")).toBeVisible();
    expect(within(hubs).getByText("Host")).toBeVisible();

    await user.click(within(hubs).getByRole("button", { name: "Keep Mac as host" }));
    await waitFor(() => expect(computerLabels(hubs)).toEqual(["Mac", "Tokyo"]));
    expect(priority).toEqual([MAC, TOKYO]);
    expect(within(hubs).queryByText("Switching…")).toBeNull();
    expect(within(hubs).getByRole("button", { name: "Set Tokyo as host" })).toBeVisible();
  });

  it("surfaces node resync errors when project groups are collapsed or filtered out by search", async () => {
    const user = userEvent.setup();
    let failTokyo = true;
    const macChats = Array.from({ length: 10 }, (_, i) => group(i + 1, `Mac Project ${i + 1}`));
    const tokyoChats = Array.from({ length: 8 }, (_, i) => group(i + 20, `Tokyo Lab ${i + 1}`));
    setupFleet(
      [computer(MAC, "Mac", "darwin", "online"), computer(TOKYO, "Tokyo", "linux", "online")],
      {
        "/api/account": () => Response.json(account({ centerPriority: [MAC, TOKYO], feishuHolder: MAC })),
        "/api/feishu": () => Response.json({ ...connected, hosting: true, chats: macChats }),
        [`/d/${TOKYO}/api/feishu`]: () => Response.json({ ...connected, hosting: false, chats: tokyoChats }),
        "POST /api/feishu/resync": () => Response.json({ ...connected, hosting: true, chats: macChats }),
        [`POST /d/${TOKYO}/api/feishu/resync`]: () =>
          failTokyo ? Response.json({ code: "internal" }, { status: 500 }) : Response.json({ ...connected, hosting: false, chats: tokyoChats }),
      },
    );
    const groups = await screen.findByRole("region", { name: "Project groups" });
    expect(await within(groups).findByRole("button", { name: "Show 18" })).toHaveAttribute("aria-expanded", "false");

    // Collapsed auto-hide state still shows the failing computer's alert.
    await user.click(within(groups).getByRole("button", { name: "Resync all" }));
    expect(await within(groups).findByRole("alert")).toHaveTextContent(/Tokyo.*The request failed/);

    // Filtering to another computer keeps the hidden failing computer's alert visible.
    const search = within(groups).getByRole("searchbox", { name: "Search project groups" });
    await user.type(search, "Mac Project 1");
    expect(within(groups).getByRole("region", { name: "Mac Project 1" })).toBeVisible();
    expect(within(groups).getByRole("alert")).toHaveTextContent(/Tokyo.*The request failed/);

    // Empty-match search state also keeps the alert visible.
    await user.clear(search);
    await user.type(search, "nonexistent");
    expect(within(groups).getByRole("status")).toHaveTextContent("No project groups match “nonexistent”.");
    expect(within(groups).getByRole("alert")).toHaveTextContent(/Tokyo.*The request failed/);

    // Expanding shows Tokyo's alert once inside its own section, without duplication.
    await user.click(within(groups).getByRole("button", { name: "Show all" }));
    await user.click(within(groups).getByRole("button", { name: "Show 18" }));
    expect(within(groups).getAllByRole("alert")).toHaveLength(1);

    // Collapsing again keeps the alert visible until a succeeding resync clears it.
    await user.click(within(groups).getByRole("button", { name: "Hide" }));
    expect(within(groups).getByRole("alert")).toHaveTextContent(/Tokyo.*The request failed/);

    failTokyo = false;
    await user.click(within(groups).getByRole("button", { name: "Resync all" }));
    await waitFor(() => expect(within(groups).queryByRole("alert")).toBeNull());
  });

  it("shows single-device resync error while project groups are auto-collapsed", async () => {
    const user = userEvent.setup();
    const chats = Array.from({ length: 7 }, (_, i) => group(i + 1, `Local Project ${i + 1}`));
    setup(
      () => Response.json({ ...connected, chats }),
      (path) => {
        expect(path).toBe("/api/feishu/resync");
        return Response.json({ code: "internal" }, { status: 500 });
      },
    );
    const groups = await screen.findByRole("region", { name: "Project groups" });
    expect(await within(groups).findByRole("button", { name: "Show 7" })).toHaveAttribute("aria-expanded", "false");
    await user.click(within(groups).getByRole("button", { name: "Resync groups" }));
    expect(await within(groups).findByRole("alert")).toHaveTextContent(/The request failed/);
  });

  it("lets multi-device users without Feishu configured see the pickCenter Host and switch via Set as host", async () => {
    const user = userEvent.setup();
    let priority = [TOKYO, MAC];
    setupFleet(
      [computer(MAC, "Mac", "darwin", "online"), computer(TOKYO, "Tokyo", "linux", "online")],
      {
        "/api/account": () => Response.json(account({ centerPriority: priority, feishuHolder: null })),
        "PUT /api/account/priority": (_m, body) => {
          priority = (body as { priority: string[] }).priority;
          return Response.json(account({ centerPriority: priority, feishuHolder: null }));
        },
        "/api/feishu": () => Response.json({ ...empty, hosting: false }),
        [`/d/${TOKYO}/api/feishu`]: () => Response.json({ ...empty, hosting: false }),
      },
    );
    const hubs = await screen.findByRole("region", { name: "Computers" });
    const tokyoRow = (await within(hubs).findByText("Tokyo")).closest(".info-row") as HTMLElement;
    const macRow = within(hubs).getByText("Mac").closest(".info-row") as HTMLElement;
    expect(within(tokyoRow).getByText("Host")).toBeVisible();
    const setMac = within(macRow).getByRole("button", { name: "Set Mac as host" });
    await user.click(setMac);
    await waitFor(() => expect(priority).toEqual([MAC, TOKYO]));
    await waitFor(() => expect(within(macRow).getByText("Host")).toBeVisible());
  });
});
