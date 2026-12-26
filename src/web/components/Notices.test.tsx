import { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_VENDORS, API_PATHS, HEALTH_MODULES, type AgentVendor, type HealthEntry } from "../../shared/index.ts";
import { App } from "../App.tsx";
import { createClient } from "../client.ts";
import { DeviceHub } from "../device-hub.ts";
import { LOCAL_DEVICE } from "../devices.ts";
import {
  FakeApi,
  FakeWebSocket,
  followComputers,
  healthChange,
  installFakeWebSocket,
  makeConvSnapshot,
  makeHealth,
  makeMessage,
  makePm,
  makeSession,
  makeSnapshot,
  openFirstConversation,
} from "../test-utils.ts";
import { Notices } from "./Notices.tsx";

const remoteId = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
followComputers(remoteId);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Notices health dismiss control", () => {
  it("renders a dismiss button for every health module and vendor alert, and never for live connection notices", () => {
    const onDismissHealth = vi.fn();
    const health: HealthEntry[] = [
      ...AGENT_VENDORS.map((vendor) => makeHealth({ module: "driver", vendor, consecutiveFailures: 1, lastError: `spawn_failed: ${vendor}` })),
      ...HEALTH_MODULES.filter((m) => m !== "driver").map((module) => makeHealth({ module, consecutiveFailures: 1, lastError: `${module} error` })),
    ];

    render(
      <Notices
        health={health}
        reconnecting={false}
        offline={null}
        listFailed={true}
        onManageProviders={() => {}}
        onDismissHealth={onDismissHealth}
      />,
    );

    const dismissButtons = screen.getAllByRole("button", { name: /^Dismiss / });
    expect(dismissButtons).toHaveLength(health.length);
    for (const btn of dismissButtons) {
      expect(btn).toHaveClass("touch-target", "size-6", "rounded-xs", "focus-visible:outline-2", "focus-visible:outline-border-focus");
    }

    const statusNotices = screen.getAllByRole("status");
    expect(statusNotices).toHaveLength(1);
    expect(statusNotices[0]!.querySelector("button")).toBeNull();
  });

  it("never renders a dismiss button on Offline, Reconnecting, or list-failed banners", () => {
    render(
      <Notices
        health={[]}
        reconnecting={true}
        offline={{ name: "Tokyo", lastOnlineAt: Date.now() - 60_000 }}
        listFailed={true}
        onDismissHealth={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText(/Tokyo is offline/)).toBeInTheDocument();
    expect(screen.getByText("Can't see other devices right now")).toBeInTheDocument();
    expect(screen.getByText("Reconnecting…")).toBeInTheDocument();
  });

  it("calls onDismissHealth on click and keyboard activation, deduplicates while in-flight, and recovers on failure", async () => {
    const user = userEvent.setup();
    let resolveFirst!: () => void;
    let rejectSecond!: (err: Error) => void;
    const calls: HealthEntry[] = [];
    const onDismissHealth = vi
      .fn<(entry: HealthEntry) => Promise<void>>()
      .mockImplementationOnce(
        (entry) =>
          new Promise<void>((resolve) => {
            calls.push(entry);
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        (entry) =>
          new Promise<void>((_resolve, reject) => {
            calls.push(entry);
            rejectSecond = reject;
          }),
      );

    const entry = makeHealth({ module: "driver", vendor: "pi", consecutiveFailures: 1, lastError: "spawn_failed: pi" });
    render(<Notices health={[entry]} reconnecting={false} onManageProviders={() => {}} onDismissHealth={onDismissHealth} />);

    const btn = screen.getByRole("button", { name: "Dismiss Pi 没能启动" });
    await user.click(btn);
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(onDismissHealth).toHaveBeenCalledTimes(1);
    expect(calls[0]).toBe(entry);

    resolveFirst();
    await waitFor(() => expect(btn).toBeEnabled());

    btn.focus();
    await user.keyboard("{Enter}");
    expect(onDismissHealth).toHaveBeenCalledTimes(2);
    expect(btn).toBeDisabled();

    rejectSecond(new Error("device offline"));
    await waitFor(() => expect(btn).toBeEnabled());
    expect(screen.getByRole("alert")).toHaveTextContent("Pi 没能启动");
  });

  it.each([
    ["readOnly", { readOnly: true, offline: null, reconnecting: false }],
    ["offline", { readOnly: false, offline: { name: "Tokyo", lastOnlineAt: Date.now() - 60_000 }, reconnecting: false }],
    ["reconnecting", { readOnly: false, offline: null, reconnecting: true }],
  ])("disables health dismiss when %s", (_label, flags) => {
    const onDismissHealth = vi.fn();
    render(
      <Notices
        health={[makeHealth({ module: "driver", vendor: "pi", consecutiveFailures: 1, lastError: "spawn_failed: pi" })]}
        {...flags}
        onDismissHealth={onDismissHealth}
      />,
    );

    const btn = screen.getByRole("button", { name: "Dismiss Pi 没能启动" });
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(onDismissHealth).not.toHaveBeenCalled();
  });
});

describe("DeviceHub.dismissHealth and authoritative health.updated flow", () => {
  it("posts to local and remote device-proxied dismiss endpoints, deduplicates in-flight calls, and reflects authoritative health.updated", async () => {
    const pi = makeHealth({ module: "driver", vendor: "pi", consecutiveFailures: 1, lastError: "spawn_failed: pi", updatedAt: 10 });
    const storeErr = makeHealth({ module: "store", consecutiveFailures: 1, lastError: "disk full", updatedAt: 20 });
    const legacyCorrupt = makeHealth({
      module: "driver",
      vendor: "bogus" as unknown as AgentVendor,
      consecutiveFailures: 1,
      lastError: "start_timeout: 60s",
      updatedAt: 30,
    });
    const snapshot = makeSnapshot({ health: [pi, storeErr, legacyCorrupt] });
    let nextSeq = snapshot.seq;
    const server = new FakeApi(snapshot);
    server.dismissHealth = (body, device) => {
      if (device === null) {
        FakeWebSocket.last.push(
          healthChange(
            ++nextSeq,
            makeHealth({ module: body.module, vendor: body.vendor ?? null, consecutiveFailures: 0, lastError: null, updatedAt: 40 }),
          ),
        );
      }
      return { status: 204 };
    };
    server.install();
    installFakeWebSocket();

    const localHub = new DeviceHub(LOCAL_DEVICE, createClient(null), () => {}, new QueryClient());
    localHub.start();
    try {
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      FakeWebSocket.last.open();
      await waitFor(() => expect(localHub.state.phase).toBe("ready"));

      const [p1, p2] = [localHub.dismissHealth(pi), localHub.dismissHealth(pi)];
      expect(p1).toBe(p2);
      await p1;

      expect(server.callsTo("POST", new RegExp(`^${API_PATHS.dismissHealth}$`))).toHaveLength(1);
      expect(server.callsTo("POST", new RegExp(`^${API_PATHS.dismissHealth}$`))[0]!.body).toEqual({ module: "driver", vendor: "pi" });
      expect(localHub.state.health.find((h) => h.vendor === "pi")).toMatchObject({ consecutiveFailures: 0, lastError: null });
      expect(localHub.state.health.find((h) => h.module === "store")?.lastError).toBe("disk full");

      // Corrupt legacy driver vendor normalizes to unattributed { module: "driver" } so server validation accepts it.
      await localHub.dismissHealth(legacyCorrupt);
      const localCalls = server.callsTo("POST", new RegExp(`^${API_PATHS.dismissHealth}$`));
      expect(localCalls).toHaveLength(2);
      expect(localCalls[1]!.body).toEqual({ module: "driver" });

      server.dismissHealth = () => ({ status: 502, body: { error: "offline", code: "device_offline" } });
      await expect(localHub.dismissHealth(storeErr)).rejects.toThrow();
      expect(localHub.state.health.find((h) => h.module === "store")?.lastError).toBe("disk full");
    } finally {
      localHub.dispose();
    }

    server.dismissHealth = () => ({ status: 204 });
    const remoteHub = new DeviceHub(remoteId, createClient(remoteId), () => {}, new QueryClient());
    await remoteHub.dismissHealth(storeErr);
    const remoteCalls = server.callsTo("POST", new RegExp(`^/d/${remoteId}${API_PATHS.dismissHealth}$`));
    expect(remoteCalls).toHaveLength(1);
    expect(remoteCalls[0]!.body).toEqual({ module: "store" });
  });

  it("preserves a same-millisecond new failure when HTTP 204 arrives after health.updated events", async () => {
    const initial = makeHealth({ module: "driver", vendor: "pi", consecutiveFailures: 1, lastError: "spawn_failed: old", updatedAt: 1000 });
    const snapshot = makeSnapshot({ health: [initial] });
    const server = new FakeApi(snapshot);
    let resolveDismiss!: (reply: { status: number }) => void;
    server.dismissHealth = () =>
      new Promise((resolve) => {
        resolveDismiss = resolve;
      });
    server.install();
    installFakeWebSocket();

    const hub = new DeviceHub(LOCAL_DEVICE, createClient(null), () => {}, new QueryClient());
    hub.start();
    try {
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      FakeWebSocket.last.open();
      await waitFor(() => expect(hub.state.phase).toBe("ready"));

      const pendingDismiss = hub.dismissHealth(initial);
      await waitFor(() => expect(resolveDismiss).toBeDefined());

      const cleared = makeHealth({ module: "driver", vendor: "pi", consecutiveFailures: 0, lastError: null, updatedAt: 1000 });
      const brandNew = makeHealth({ module: "driver", vendor: "pi", consecutiveFailures: 1, lastError: "spawn_failed: brand-new-error", updatedAt: 1000 });
      FakeWebSocket.last.push(healthChange(snapshot.seq + 1, cleared));
      FakeWebSocket.last.push(healthChange(snapshot.seq + 2, brandNew));

      expect(hub.state.health.find((h) => h.vendor === "pi")).toEqual(brandNew);

      resolveDismiss({ status: 204 });
      await pendingDismiss;

      expect(hub.state.health.find((h) => h.vendor === "pi")).toEqual(brandNew);
    } finally {
      hub.dispose();
    }
  });

  it("reconciles dismissed health state through snapshot resync when a WebSocket event is missed", async () => {
    const initial = makeHealth({ module: "driver", vendor: "pi", consecutiveFailures: 1, lastError: "spawn_failed: pi", updatedAt: 1000 });
    const cleared = makeHealth({ module: "driver", vendor: "pi", consecutiveFailures: 0, lastError: null, updatedAt: 1001 });
    let currentSnapshot = makeSnapshot({ seq: 1, health: [initial] });
    const server = new FakeApi(currentSnapshot);
    server.state = () => ({ status: 200, body: currentSnapshot });
    server.dismissHealth = () => {
      currentSnapshot = makeSnapshot({ seq: 2, health: [cleared] });
      return { status: 204 };
    };
    server.install();
    installFakeWebSocket();

    const hub = new DeviceHub(LOCAL_DEVICE, createClient(null), () => {}, new QueryClient());
    hub.start();
    try {
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      FakeWebSocket.last.open();
      await waitFor(() => expect(hub.state.phase).toBe("ready"));

      await hub.dismissHealth(initial);
      expect(hub.state.health.find((h) => h.vendor === "pi")).toEqual(initial);

      FakeWebSocket.last.push({ type: "resync" });
      await waitFor(() => expect(hub.state.health.find((h) => h.vendor === "pi")).toEqual(cleared));
    } finally {
      hub.dispose();
    }
  });

  it("dismisses a health alert end-to-end inside the mobile conversation and shows a later failure again", async () => {
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("pointer: coarse"), addEventListener() {}, removeEventListener() {} }));
    const user = userEvent.setup();
    const snapshot = makeSnapshot({
      pms: [makePm({ id: 1, name: "Pi PM", vendor: "pi" })],
      conversations: [
        makeConvSnapshot([makeMessage({ id: 1, conversationId: 1, text: "Hello", createdAt: 30_000 })], {
          conversation: { id: 1, pmId: 1, title: "Pi PM" },
        }),
      ],
      sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1, vendor: "pi" })],
      health: [makeHealth({ module: "driver", vendor: "pi", consecutiveFailures: 1, lastError: "spawn_failed: pi exited", updatedAt: 500 })],
    });
    let nextSeq = snapshot.seq;
    window.history.replaceState(null, "", "/");
    openFirstConversation(snapshot);
    const server = new FakeApi(snapshot);
    server.dismissHealth = (body) => {
      act(() => {
        FakeWebSocket.last.push(
          healthChange(
            ++nextSeq,
            makeHealth({ module: body.module, vendor: body.vendor ?? null, consecutiveFailures: 0, lastError: null, updatedAt: 550 }),
          ),
        );
      });
      return { status: 204 };
    };
    server.install();
    installFakeWebSocket();

    const { unmount } = render(<App />);
    try {
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      act(() => FakeWebSocket.last.open());

      const alert = await screen.findByRole("alert");
      expect(alert.closest("[data-shell]")).toHaveAttribute("data-shell", "mobile");
      expect(alert).toHaveTextContent("Pi 没能启动");
      const dismissBtn = screen.getByRole("button", { name: "Dismiss Pi 没能启动" });
      await user.click(dismissBtn);

      await waitFor(() => expect(screen.queryByText("Pi 没能启动")).toBeNull());
      const calls = server.callsTo("POST", new RegExp(`^${API_PATHS.dismissHealth}$`));
      expect(calls).toHaveLength(1);
      expect(calls[0]!.body).toEqual({ module: "driver", vendor: "pi" });

      act(() => {
        FakeWebSocket.last.push(
          healthChange(
            ++nextSeq,
            makeHealth({ module: "driver", vendor: "pi", consecutiveFailures: 1, lastError: "spawn_failed: pi crashed again", updatedAt: 600 }),
          ),
        );
      });
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Pi 没能启动"));
    } finally {
      unmount();
    }
  });
});
