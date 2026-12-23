import { onlineManager } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient, fetchFileBytes } from "./client.ts";
import { conversationSource } from "./composer-suggest.ts";
import { DevicesStore } from "./devices-store.ts";
import { DEVICE_VERIFY_SPACING_MS } from "./limits.ts";
import { queryClient } from "./query-client.ts";
import { useRouterCommands } from "./router-commands.ts";
import { sidebarOf } from "./sidebar.ts";
import { LOCAL_DEVICE, OFFLINE_AFTER_MS, isDeviceWritable, type DeviceStatus } from "./devices.ts";
import { CHANGE_BUFFER_SIZE, WS_HEARTBEAT_MS, WS_HEARTBEAT_TEXT, WS_UPSTREAM_OPEN_TEXT, type DeviceInfo, type StateSnapshot } from "../shared/index.ts";
import {
  FakeWebSocket,
  OTHER_BOOT_ID,
  healthChange,
  installFakeWebSocket,
  makeConvSnapshot,
  makeHealth,
  makeMessage,
  makeSession,
  makeSnapshot,
  messageChange,
  sessionChange,
  setForeground,
} from "./test-utils.ts";

const TOKYO = "0f0e0d0c-0b0a-4908-8706-050403020100";
const OSAKA = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
const info = (id: string, online = true): DeviceInfo => ({ id, name: id, platform: "linux", self: false, online, link: "relay", fingerprint: null });
const OFFLINE = { error: "offline", code: "device_offline" };

interface Call {
  method: string;
  path: string;
  /** Answers even after the page gave up on the request, as a late response would. */
  reply(status: number, body: unknown): Promise<void>;
  fail(error: Error): Promise<void>;
}

let calls: Call[] = [];
let store: DevicesStore;
let seen: DeviceStatus[] = [];

const flush = async () => {
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
};
const pass = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
};
const prefixOf = (device: string | null) => (device === null ? "/api/" : `/d/${device}/`);
const callsTo = (device: string | null, method = "GET", end = "") => calls.filter((c) => c.path.startsWith(prefixOf(device)) && c.method === method && c.path.endsWith(end));
const statesOf = (device: string | null) => callsTo(device, "GET", "/api/state");
const socketsOf = (device: string | null) => FakeWebSocket.instances.filter((ws) => new URL(ws.url).pathname.startsWith(prefixOf(device)));
const viewOf = (key: string) => store.getSnapshot().devices.find((d) => d.key === key)!;
const statusOf = (key: string) => viewOf(key)?.status;
const texts = () => store.hub(TOKYO).state.conversations[1]?.messages.map((m) => m.text);

const messages = (...ids: number[]) => ids.map((id) => makeMessage({ id, conversationId: 1, text: `m${id}` }));
const snapshot = (seq: number, ids: number[] = [2], over: Partial<StateSnapshot> = {}) =>
  makeSnapshot({ seq, conversations: [makeConvSnapshot(messages(...ids), { hasMore: true })], ...over });
const created = (seq: number, id: number) => messageChange(seq, "message.created", messages(id)[0]!);

function watch(key: string): DeviceStatus[] {
  const log = [statusOf(key)];
  store.subscribe(() => {
    if (statusOf(key) !== log.at(-1)) log.push(statusOf(key));
  });
  return log;
}

/** Without proxyConfirms the entry is an older version that never reports reaching a computer. */
async function boot({ proxyConfirms = true, open = true } = {}): Promise<void> {
  store = new DevicesStore(undefined, undefined, undefined, queryClient);
  store.start();
  const local = makeSnapshot({ seq: 1 });
  if (!proxyConfirms) delete local.server.confirmsUpstream;
  await statesOf(null)[0]!.reply(200, local);
  await callsTo(null, "GET", "/api/devices")[0]!.reply(200, { devices: [info(TOKYO), info(OSAKA)] });
  for (const id of [TOKYO, OSAKA]) await statesOf(id)[0]!.reply(200, snapshot(10));
  socketsOf(null)[0]!.open();
  socketsOf(OSAKA)[0]!.open();
  if (open) socketsOf(TOKYO)[0]!.open();
  await flush();
  // The check each first connection makes has its own tests, so later counts leave it out.
  const checks = [TOKYO, OSAKA].flatMap((id) => statesOf(id).slice(1));
  for (const check of checks) await check.reply(200, snapshot(10));
  calls = calls.filter((c) => !checks.includes(c));
  seen = watch(TOKYO);
}

/** Reaches the computer again after a drop, with its snapshot still unanswered. */
async function reconnected(): Promise<FakeWebSocket> {
  socketsOf(TOKYO).at(-1)!.drop();
  await pass(1_000);
  const socket = socketsOf(TOKYO).at(-1)!;
  socket.open();
  await flush();
  return socket;
}

const posts = (device: string) => callsTo(device || null, "POST").length;
/** Returns how many requests one message sent. */
const write = async (device = TOKYO) => {
  const before = posts(device);
  store.hub(device).send(1, "probe");
  await flush();
  return posts(device) - before;
};
const lastCheck = () => statesOf(TOKYO).at(-1)!;

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  installFakeWebSocket();
  // The entry keeps sending its own heartbeats, or the silence watchdog would close the sockets.
  setInterval(() => {
    for (const ws of FakeWebSocket.instances) if (ws.readyState === 1) ws.push(WS_HEARTBEAT_TEXT);
  }, WS_HEARTBEAT_MS);
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    calls.push({
      method: init?.method ?? "GET",
      path: String(input),
      reply: async (status, body) => {
        resolve(Response.json(body, { status }));
        await flush();
      },
      fail: async (error) => {
        reject(error);
        await flush();
      },
    });
  }));
});

afterEach(() => {
  store?.dispose();
  queryClient.clear();
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "visibilityState");
});

describe("a remote computer that drops off the network", () => {
  it("shows one Reconnecting, then Offline at 30 seconds, through a 38-second outage the proxy keeps answering", async () => {
    await boot();
    const others = [watch(LOCAL_DEVICE), watch(OSAKA)];
    const contact = viewOf(TOKYO).lastOnlineAt;
    await pass(5_000);
    socketsOf(TOKYO)[0]!.drop();
    const lost = Date.now();
    let answered = 1;
    while (Date.now() - lost < 38_000) {
      const sockets = socketsOf(TOKYO);
      if (sockets.length > answered) {
        answered = sockets.length;
        sockets.at(-1)!.accept();
        sockets.at(-1)!.push(WS_HEARTBEAT_TEXT);
        await pass(500);
        sockets.at(-1)!.drop();
      } else await pass(100);
      expect(statusOf(TOKYO)).toBe(Date.now() - lost < OFFLINE_AFTER_MS ? "reconnecting" : "offline");
    }
    expect(answered).toBeGreaterThan(10);
    expect(seen).toEqual(["online", "reconnecting", "offline"]);
    expect(viewOf(TOKYO).lastOnlineAt).toBe(contact);
    expect(statesOf(TOKYO)).toHaveLength(1);

    while (socketsOf(TOKYO).length === answered) await pass(100);
    socketsOf(TOKYO).at(-1)!.open();
    await pass(400);
    expect(statusOf(TOKYO)).toBe("offline");
    await statesOf(TOKYO)[1]!.reply(200, snapshot(10));
    expect(seen).toEqual(["online", "reconnecting", "offline", "online"]);
    expect(others).toEqual([["online"], ["online"]]);
    expect([socketsOf(null).length, socketsOf(OSAKA).length, statesOf(null).length, statesOf(OSAKA).length]).toEqual([1, 1, 1, 1]);
  });

  it("turns Offline exactly 30 seconds after the first loss, whatever happens to later attempts", async () => {
    await boot();
    socketsOf(TOKYO)[0]!.drop();
    await pass(10_000);
    socketsOf(TOKYO).at(-1)!.accept();
    await pass(OFFLINE_AFTER_MS - 10_001);
    expect(statusOf(TOKYO)).toBe("reconnecting");
    await pass(1);
    expect(statusOf(TOKYO)).toBe("offline");
  });

  it("keeps waiting while only the entry answers, without asking the computer itself", async () => {
    await boot({ open: false });
    socketsOf(TOKYO)[0]!.accept();
    socketsOf(TOKYO)[0]!.push(WS_HEARTBEAT_TEXT);
    await pass(5_000);
    expect(seen).toEqual(["connecting"]);
    expect(statesOf(TOKYO)).toHaveLength(1);
    socketsOf(TOKYO)[0]!.push(WS_UPSTREAM_OPEN_TEXT);
    await flush();
    expect(seen).toEqual(["connecting"]);
    await lastCheck().reply(200, snapshot(10));
    expect(seen).toEqual(["connecting", "online"]);
  });

  it("retries at once when the device list reports it back, but not when the list merely repeats itself", async () => {
    await boot();
    store.setDevices([info(TOKYO, false), info(OSAKA)]);
    socketsOf(TOKYO)[0]!.drop();
    store.setDevices([info(TOKYO, false), info(OSAKA)]);
    expect(socketsOf(TOKYO)).toHaveLength(1);
    store.setDevices([info(TOKYO), info(OSAKA)]);
    expect(socketsOf(TOKYO)).toHaveLength(2);
    store.setDevices([info(TOKYO), info(OSAKA)]);
    expect(socketsOf(TOKYO)).toHaveLength(2);
    expect(statusOf(TOKYO)).toBe("reconnecting");
  });
});

describe("a remote computer's first connection", () => {
  const restarted = (seq: number, id: number, bootId = OTHER_BOOT_ID) => snapshot(seq, [id], { bootId });
  const live = { type: "session.stream", sessionId: 1, conversationId: 1 } as const;
  const counts = () => ({ reads: statesOf(TOKYO).length, sockets: socketsOf(TOKYO).length });

  it.each([true, false])("opens for writing only after one check of the state on screen (entry reports reaching it: %s)", async (proxyConfirms) => {
    await boot({ proxyConfirms, open: false });
    const shown = store.hub(TOKYO).state.conversations;
    socketsOf(TOKYO)[0]!.accept();
    if (proxyConfirms) socketsOf(TOKYO)[0]!.push(WS_UPSTREAM_OPEN_TEXT);
    await flush();
    expect([await write(), await write(OSAKA), await write(LOCAL_DEVICE)]).toEqual([0, 1, 1]);
    expect(seen).toEqual(["connecting"]);
    await lastCheck().reply(200, snapshot(10));
    expect(seen).toEqual(["connecting", "online"]);
    expect(store.hub(TOKYO).state.conversations).toBe(shown);
    expect(posts(TOKYO)).toBe(0);
    expect(await write()).toBe(1);
    await pass(10 * 60_000);
    expect(counts()).toEqual({ reads: 2, sockets: 1 });
  });

  it.each(["before", "after"])("does not write to a computer that restarted after the first snapshot, when it says so %s the check answers", async (order) => {
    await boot({ open: false });
    const first = socketsOf(TOKYO)[0]!;
    first.open();
    await flush();
    expect(await write()).toBe(0);
    if (order === "before") first.push({ type: "resync" });
    await flush();
    expect([await write(), counts()]).toEqual([0, { reads: 2, sockets: 1 }]);
    await lastCheck().reply(200, restarted(3, 7));
    if (order === "after") first.push({ type: "resync" });
    const next = socketsOf(TOKYO)[1]!;
    expect(next.since).toBe(`${OTHER_BOOT_ID}:3`);
    next.open();
    await flush();
    expect([await write(), texts()]).toEqual([0, ["m7"]]);
    await lastCheck().reply(200, restarted(3, 7));
    expect(await write()).toBe(1);
    expect(statusOf(TOKYO)).toBe("online");
    await pass(10 * 60_000);
    expect(counts()).toEqual({ reads: 3, sockets: 2 });
  });

  it("checks a replaced connection too, when the computer restarts once more", async () => {
    await boot({ open: false });
    socketsOf(TOKYO)[0]!.open();
    await flush();
    await lastCheck().reply(200, restarted(3, 7));
    socketsOf(TOKYO)[1]!.open();
    await flush();
    expect(await write()).toBe(0);
    await lastCheck().reply(200, restarted(2, 8, "5b7d3c10-2f4e-4a6b-8c9d-1e2f3a4b5c6d"));
    expect(await write()).toBe(0);
    socketsOf(TOKYO)[2]!.open();
    await flush();
    expect(await write()).toBe(0);
    await lastCheck().reply(200, restarted(2, 8, "5b7d3c10-2f4e-4a6b-8c9d-1e2f3a4b5c6d"));
    expect([await write(), texts(), counts()]).toEqual([1, ["m8"], { reads: 4, sockets: 3 }]);
  });

  // An older entry cannot say when it got through, so what it was asked before the first frame proves nothing.
  it.each([[true, 2], [false, 3]])("keeps a first frame that carries a change (entry reports reaching it: %s, snapshot reads: %i)", async (proxyConfirms, reads) => {
    await boot({ proxyConfirms, open: false });
    const socket = socketsOf(TOKYO)[0]!;
    socket.accept();
    await flush();
    socket.push(created(11, 3));
    if (proxyConfirms) socket.push(WS_UPSTREAM_OPEN_TEXT);
    socket.push(created(12, 4));
    await flush();
    expect([await write(), counts()]).toEqual([0, { reads, sockets: 1 }]);
    if (!proxyConfirms) await statesOf(TOKYO)[1]!.reply(200, snapshot(10));
    expect(await write()).toBe(0);
    await lastCheck().reply(200, snapshot(11, [2, 3]));
    expect([await write(), texts(), counts()]).toEqual([1, ["m2", "m3", "m4"], { reads, sockets: 1 }]);
  });

  it("finishes one check however much a busy computer sends meanwhile", async () => {
    await boot({ open: false });
    const socket = socketsOf(TOKYO)[0]!;
    socket.open();
    await flush();
    socket.push({ ...live, streamSeq: 1, mode: "reset", delta: "a" });
    for (let i = 2; i <= 2 * CHANGE_BUFFER_SIZE + 1; i++) socket.push({ ...live, streamSeq: i, mode: "append", delta: "a" });
    socket.push(healthChange(11, makeHealth()));
    expect(await write()).toBe(0);
    await lastCheck().reply(200, snapshot(11));
    expect([await write(), counts()]).toEqual([1, { reads: 2, sockets: 1 }]);
    expect(store.hub(TOKYO).streams.getSnapshot(1).text).toHaveLength(2 * CHANGE_BUFFER_SIZE + 1);
  });

  it("starts over once when the check overtakes live text, then opens", async () => {
    await boot({ open: false });
    socketsOf(TOKYO)[0]!.open();
    socketsOf(TOKYO)[0]!.push({ ...live, streamSeq: 1, mode: "reset", delta: "Hel" });
    await flush();
    await lastCheck().reply(200, snapshot(12, [2, 3]));
    const next = socketsOf(TOKYO)[1]!;
    next.open();
    next.push({ ...live, streamSeq: 2, mode: "reset", delta: "Hello" });
    await flush();
    expect(await write()).toBe(0);
    await lastCheck().reply(200, snapshot(12, [2, 3]));
    expect([await write(), texts(), counts()]).toEqual([1, ["m2", "m3"], { reads: 3, sockets: 2 }]);
    expect(store.hub(TOKYO).streams.getSnapshot(1).text).toBe("Hello");
  });

  it("stays locked while the check fails, and asks again every 3 seconds", async () => {
    await boot({ open: false });
    socketsOf(TOKYO)[0]!.open();
    await flush();
    await lastCheck().reply(502, OFFLINE);
    expect(await write()).toBe(0);
    await pass(3_000);
    expect([await write(), counts()]).toEqual([0, { reads: 3, sockets: 1 }]);
    await lastCheck().reply(200, snapshot(10));
    expect([await write(), statusOf(TOKYO)]).toEqual([1, "online"]);
  });

  it("checks again when live text forces an open connection to start over", async () => {
    await boot();
    const socket = socketsOf(TOKYO)[0]!;
    socket.push({ ...live, streamSeq: 1, mode: "reset", delta: "Hel" });
    socket.push(messageChange(11, "message.created", makeMessage({ id: 9, conversationId: 9 })));
    await flush();
    await lastCheck().reply(200, snapshot(11));
    socketsOf(TOKYO)[1]!.open();
    await flush();
    expect(await write()).toBe(0);
    await lastCheck().reply(200, snapshot(11));
    expect([await write(), counts()]).toEqual([1, { reads: 3, sockets: 2 }]);
  });
});

describe("a remote computer that comes back", () => {
  it("stays locked until its snapshot arrives and keeps the first real frame", async () => {
    await boot();
    socketsOf(TOKYO)[0]!.drop();
    await pass(1_000);
    const socket = socketsOf(TOKYO).at(-1)!;
    socket.accept();
    socket.push(created(11, 3));
    socket.push(WS_UPSTREAM_OPEN_TEXT);
    await pass(2_000);
    expect(statusOf(TOKYO)).toBe("reconnecting");
    expect(statesOf(TOKYO)).toHaveLength(2);
    await statesOf(TOKYO)[1]!.reply(200, snapshot(11, [3]));
    expect(statusOf(TOKYO)).toBe("online");
    expect(texts()).toEqual(["m2", "m3"]);
    expect(socketsOf(TOKYO)).toHaveLength(2);
  });

  it("keeps earlier history and live text when nothing was lost", async () => {
    await boot();
    const older = store.hub(TOKYO).loadOlder(1);
    await callsTo(TOKYO).at(-1)!.reply(200, { messages: messages(1), hasMore: false });
    await older;
    expect(texts()).toEqual(["m1", "m2"]);
    const socket = await reconnected();
    const stream = { type: "session.stream", sessionId: 1, conversationId: 1 } as const;
    socket.push({ ...stream, streamSeq: 1, mode: "reset", delta: "Hel" });
    socket.push({ ...stream, streamSeq: 2, mode: "append", delta: "lo" });
    await statesOf(TOKYO)[1]!.reply(200, snapshot(10));
    expect(statusOf(TOKYO)).toBe("online");
    expect(texts()).toEqual(["m1", "m2"]);
    expect(store.hub(TOKYO).streams.getSnapshot(1).text).toBe("Hello");
  });

  it("applies later changes once when the snapshot is ahead of the replay", async () => {
    await boot();
    const socket = await reconnected();
    socket.push(created(11, 3));
    await statesOf(TOKYO)[1]!.reply(200, snapshot(12, [2, 3, 4]));
    expect(texts()).toEqual(["m2", "m3", "m4"]);
    for (const [seq, id] of [[12, 4], [13, 5], [13, 5]] as const) socket.push(created(seq, id));
    expect(texts()).toEqual(["m2", "m3", "m4", "m5"]);
    expect(statusOf(TOKYO)).toBe("online");
  });

  it("takes the new state when the computer restarted meanwhile", async () => {
    await boot();
    await reconnected();
    await statesOf(TOKYO)[1]!.reply(200, snapshot(3, [7], { bootId: OTHER_BOOT_ID }));
    expect(statusOf(TOKYO)).not.toBe("online");
    expect(socketsOf(TOKYO).at(-1)!.since).toBe(`${OTHER_BOOT_ID}:3`);
    socketsOf(TOKYO).at(-1)!.open();
    await flush();
    await lastCheck().reply(200, snapshot(3, [7], { bootId: OTHER_BOOT_ID }));
    expect(statusOf(TOKYO)).toBe("online");
    expect(texts()).toEqual(["m7"]);
  });

  it("ignores an earlier connection's late snapshot and late frames", async () => {
    await boot();
    const stale = await reconnected();
    const late = stale.onmessage!;
    stale.drop();
    await pass(2_000);
    socketsOf(TOKYO).at(-1)!.accept();
    late({ data: WS_UPSTREAM_OPEN_TEXT });
    late({ data: JSON.stringify(created(11, 9)) });
    await statesOf(TOKYO)[1]!.reply(200, snapshot(11, [9]));
    expect(statusOf(TOKYO)).toBe("reconnecting");
    expect(texts()).toEqual(["m2"]);
    socketsOf(TOKYO).at(-1)!.push(WS_UPSTREAM_OPEN_TEXT);
    await flush();
    expect(statusOf(TOKYO)).toBe("reconnecting");
    await statesOf(TOKYO)[2]!.reply(200, snapshot(10));
    expect(seen).toEqual(["online", "reconnecting", "online"]);
  });

  it("keeps asking for the snapshot every 3 seconds while the request fails", async () => {
    await boot();
    await reconnected();
    await statesOf(TOKYO)[1]!.reply(502, OFFLINE);
    await pass(2_999);
    expect(statesOf(TOKYO)).toHaveLength(2);
    await pass(1);
    expect(statusOf(TOKYO)).toBe("reconnecting");
    await statesOf(TOKYO)[2]!.reply(200, snapshot(10));
    expect(seen).toEqual(["online", "reconnecting", "online"]);
  });
});

describe("an entry that does not report reaching the computer", () => {
  it("asks the computer over the same connection before showing it online", async () => {
    await boot({ proxyConfirms: false, open: false });
    socketsOf(TOKYO)[0]!.accept();
    await flush();
    expect(statesOf(TOKYO)).toHaveLength(2);
    await statesOf(TOKYO)[1]!.reply(502, OFFLINE);
    await pass(3_000);
    expect(seen).toEqual(["connecting"]);
    await statesOf(TOKYO)[2]!.reply(200, snapshot(10));
    expect(seen).toEqual(["connecting", "online"]);
  });

  it("does not let one connection's or one computer's answer vouch for another", async () => {
    await boot({ proxyConfirms: false });
    for (const id of [TOKYO, OSAKA]) socketsOf(id)[0]!.drop();
    await pass(1_000);
    socketsOf(TOKYO)[1]!.accept();
    await flush();
    const first = statesOf(TOKYO).at(-1)!;
    socketsOf(TOKYO)[1]!.drop();
    await pass(2_000);
    for (const id of [TOKYO, OSAKA]) socketsOf(id).at(-1)!.accept();
    await flush();
    await first.reply(200, snapshot(10));
    expect([statusOf(TOKYO), statusOf(OSAKA)]).toEqual(["reconnecting", "reconnecting"]);
    await statesOf(TOKYO).at(-1)!.reply(200, snapshot(10));
    expect([statusOf(TOKYO), statusOf(OSAKA)]).toEqual(["online", "reconnecting"]);
  });
});

describe("writing to a remote computer", () => {
  it("sends while it is online, refuses before leaving the page while it is not, and never resends by itself", async () => {
    await boot();
    const hub = store.hub(TOKYO);
    hub.send(1, "first");
    await flush();
    expect(posts(TOKYO)).toBe(1);
    await callsTo(TOKYO, "POST")[0]!.reply(200, {});

    socketsOf(TOKYO)[0]!.drop();
    hub.send(1, "second");
    await flush();
    const failed = hub.state.pending.find((p) => p.text === "second")!;
    expect(failed.phase).toBe("failed");
    expect(posts(TOKYO)).toBe(1);

    setForeground(false);
    await pass(60_000);
    setForeground(true);
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("online"));
    socketsOf(TOKYO).at(-1)!.open();
    await flush();
    hub.retrySend(failed.clientId);
    await flush();
    expect(posts(TOKYO)).toBe(1);
    await statesOf(TOKYO).at(-1)!.reply(200, snapshot(10));
    expect(statusOf(TOKYO)).toBe("online");
    await pass(60_000);
    expect(posts(TOKYO)).toBe(1);
    hub.retrySend(failed.clientId);
    await flush();
    expect(posts(TOKYO)).toBe(2);
  });

  it("leaves this computer and other remote computers writable", async () => {
    await boot();
    socketsOf(TOKYO)[0]!.drop();
    socketsOf(null)[0]!.drop();
    store.hub(OSAKA).send(1, "osaka");
    store.hub(LOCAL_DEVICE).send(1, "local");
    await expect(createClient(TOKYO).postStop(1)).rejects.toMatchObject({ status: 0, code: "device_offline" });
    expect([posts(OSAKA), posts(LOCAL_DEVICE), posts(TOKYO)]).toEqual([1, 1, 0]);
  });

  it("does not park an offline write and send it later", async () => {
    await boot();
    onlineManager.setOnline(false);
    const write = vi.fn(() => Promise.reject(new Error("offline")));
    await expect(queryClient.getMutationCache().build(queryClient, { mutationFn: write }).execute(undefined)).rejects.toThrow("offline");
    expect(write).toHaveBeenCalledTimes(1);
    onlineManager.setOnline(true);
    await pass(5_000);
    expect(write).toHaveBeenCalledTimes(1);
  });
});

describe("writing while the computer is being checked on a connection that still looks open", () => {
  const read = async (status: number, body: unknown = OFFLINE) => {
    void createClient(TOKYO).fetchConversationsLookup({ ids: [5], workerIds: [] }).catch(() => {});
    await callsTo(TOKYO).at(-1)!.reply(status, body);
  };
  const settled = async () => {
    await boot();
    await pass(DEVICE_VERIFY_SPACING_MS);
  };

  it.each<[string, () => Promise<void>]>([
    ["the computer asks for a resync", async () => socketsOf(TOKYO)[0]!.push({ type: "resync" })],
    ["a message belongs to an unknown conversation", async () => socketsOf(TOKYO)[0]!.push(messageChange(11, "message.created", makeMessage({ id: 9, conversationId: 9 })))],
    ["a request reports it offline", () => read(502)],
    ["a request times out", async () => {
      void createClient(TOKYO).fetchConversationsLookup({ ids: [5], workerIds: [] }).catch(() => {});
      await callsTo(TOKYO).at(-1)!.fail(new DOMException("", "TimeoutError"));
    }],
  ])("pauses only its writes when %s, and allows them again without resending", async (_case, trigger) => {
    await settled();
    await trigger();
    await flush();
    expect(statesOf(TOKYO)).toHaveLength(2);
    expect([await write(), await write(OSAKA), await write(LOCAL_DEVICE)]).toEqual([0, 1, 1]);
    expect(seen).toEqual(["online"]);
    await lastCheck().reply(200, snapshot(11, [2, 3]));
    if (socketsOf(TOKYO).length > 1) socketsOf(TOKYO).at(-1)!.open();
    await pass(60_000);
    expect(posts(TOKYO)).toBe(0);
    expect(await write()).toBe(1);
    expect(statesOf(TOKYO)).toHaveLength(2);
  });

  it.each([400, 403, 404, 503])("keeps writing when a request only fails with %i", async (status) => {
    await settled();
    await read(status, { error: "other", code: "unavailable" });
    expect(await write()).toBe(1);
    expect(statesOf(TOKYO)).toHaveLength(1);
  });

  it("merges hints that arrive close together into one later check, and stays paused until it answers", async () => {
    await settled();
    await read(502);
    await lastCheck().reply(200, snapshot(10));
    expect(await write()).toBe(1);
    await read(502);
    await read(502);
    expect([await write(), statesOf(TOKYO).length]).toEqual([0, 2]);
    await pass(DEVICE_VERIFY_SPACING_MS);
    expect([await write(), statesOf(TOKYO).length]).toEqual([0, 3]);
    await lastCheck().reply(200, snapshot(10));
    expect(await write()).toBe(1);
    await pass(60_000);
    expect(statesOf(TOKYO)).toHaveLength(3);
    expect(seen).toEqual(["online"]);
  });

  it("does not let a check that started before the latest hint allow writing", async () => {
    await settled();
    await read(502);
    await read(502);
    await lastCheck().reply(200, snapshot(10));
    expect(await write()).toBe(0);
    await pass(DEVICE_VERIFY_SPACING_MS);
    expect(statesOf(TOKYO)).toHaveLength(3);
    await lastCheck().reply(200, snapshot(10));
    expect(await write()).toBe(1);
  });

  it("holds a Router command for that computer too, though this computer would take it", async () => {
    await settled();
    const { result, unmount } = renderHook(() => useRouterCommands([], undefined));
    const command = async (deviceId: string) => {
      const before = posts(LOCAL_DEVICE);
      act(() => void result.current.send({ text: "probe", target: { deviceId, pmId: 1 } }));
      await flush();
      return posts(LOCAL_DEVICE) - before;
    };
    expect([await command(TOKYO), await command(OSAKA)]).toEqual([1, 1]);
    socketsOf(TOKYO)[0]!.push({ type: "resync" });
    await flush();
    expect([await command(TOKYO), await command(OSAKA)]).toEqual([0, 1]);
    const sent = posts(LOCAL_DEVICE);
    await lastCheck().reply(200, snapshot(10));
    await pass(60_000);
    expect(posts(LOCAL_DEVICE)).toBe(sent);
    expect([await command(TOKYO), await command(OSAKA)]).toEqual([1, 1]);
    unmount();
  });

  it("carries an unanswered hint across a reconnect and still ends up writable", async () => {
    await settled();
    await read(502);
    await lastCheck().reply(200, snapshot(10));
    await read(502);
    await reconnected();
    await read(502);
    await lastCheck().reply(200, snapshot(10));
    expect(await write()).toBe(0);
    await pass(DEVICE_VERIFY_SPACING_MS);
    await lastCheck().reply(200, snapshot(10));
    expect(await write()).toBe(1);
    expect(seen).toEqual(["online", "reconnecting", "online"]);
  });

  it("shows Reconnecting when the check itself fails, and recovers by itself", async () => {
    await settled();
    await read(502);
    await lastCheck().reply(502, OFFLINE);
    expect(seen).toEqual(["online", "reconnecting"]);
    expect(await write()).toBe(0);
    await pass(3_000);
    await lastCheck().reply(200, snapshot(10));
    expect(seen).toEqual(["online", "reconnecting", "online"]);
    expect(await write()).toBe(1);
  });

  it("tells every screen when writing pauses and resumes, though the computer stays online", async () => {
    await settled();
    const log = [true];
    store.subscribe(() => {
      const { status, state } = viewOf(TOKYO);
      const writable = isDeviceWritable(status, state);
      if (writable !== log.at(-1)) log.push(writable);
    });
    await read(502);
    await lastCheck().reply(200, snapshot(10));
    expect(log).toEqual([true, false, true]);
    expect(seen).toEqual(["online"]);
  });

  it("keeps the list looking the same during a check", async () => {
    await settled();
    const working = makeSession({ sessionId: 7, conversationId: 1, status: "running", activity: "working" });
    socketsOf(TOKYO)[0]!.push(sessionChange(11, working));
    const group = () => sidebarOf(store.getSnapshot().devices).groups.find((g) => g.key === TOKYO)!;
    const look = () => ({ status: group().status, rows: group().active.map(({ writable: _, ...row }) => row) });
    const before = look();
    expect(before.rows.map((row) => row.working)).toEqual([true]);
    await read(502);
    expect(look()).toEqual(before);
    expect(group().active.map((row) => row.writable)).toEqual([false]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["a file preview", () => fetchFileBytes(createClient(TOKYO).url("/api/uploads/a/b.txt"), 10)],
    ["the message box's file search", () => conversationSource(1, createClient(TOKYO).url).files("a", new AbortController().signal)],
  ])("also hears about the loss from %s", async (_case, start) => {
    await settled();
    void start().catch(() => {});
    await callsTo(TOKYO).at(-1)!.reply(502, OFFLINE);
    expect([await write(), statesOf(TOKYO).length]).toEqual([0, 2]);
  });

  it("does not stay paused when the clock is set back", async () => {
    await settled();
    await read(502);
    await lastCheck().reply(200, snapshot(10));
    vi.setSystemTime(Date.now() - 3_600_000);
    await read(502);
    await pass(DEVICE_VERIFY_SPACING_MS);
    await lastCheck().reply(200, snapshot(10));
    expect(await write()).toBe(1);
  });

  it("refuses a computer this page no longer follows, even through a client it handed out earlier", async () => {
    await settled();
    const old = store.hub(TOKYO).client;
    store.setDevices([info(OSAKA)]);
    await expect(old.postStop(1)).rejects.toMatchObject({ status: 0, code: "device_offline" });
    await expect(createClient("never-paired").postStop(1)).rejects.toMatchObject({ status: 0, code: "device_offline" });
    expect(posts(TOKYO)).toBe(0);
    expect(await write(OSAKA)).toBe(1);
  });
});

describe("the last contact time", () => {
  it("moves with the computer's own messages only", async () => {
    await boot();
    await pass(4_000);
    socketsOf(TOKYO)[0]!.push(healthChange(11, makeHealth()));
    const contact = Date.now();
    await pass(4_000);
    socketsOf(TOKYO)[0]!.push(WS_HEARTBEAT_TEXT);
    setForeground(false);
    setForeground(true);
    socketsOf(TOKYO)[0]!.drop();
    await pass(1_000);
    socketsOf(TOKYO).at(-1)!.accept();
    await pass(OFFLINE_AFTER_MS);
    expect(viewOf(TOKYO)).toMatchObject({ status: "offline", lastOnlineAt: contact });
  });
});

describe("this computer", () => {
  it("still opens on its own handshake and needs no extra snapshot after a reconnect", async () => {
    await boot();
    const local = watch(LOCAL_DEVICE);
    socketsOf(null)[0]!.drop();
    await pass(1_000);
    socketsOf(null).at(-1)!.open();
    expect(local).toEqual(["online", "reconnecting", "online"]);
    expect(statesOf(null)).toHaveLength(1);
  });
});
