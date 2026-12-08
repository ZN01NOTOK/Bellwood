import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_PATHS, type FeishuChatView, type FeishuStatusView } from "../../../src/shared/index.ts";
import { FeishuApiError, FeishuReplyTimeout } from "../feishu-driver.ts";
import { fakeBench } from "../fake-bench.ts";
import { BENCH_ASK_QUESTION, BENCH_ECHO_REPLY } from "../fake-script.ts";
import type { FeishuDriver, FeishuMessage } from "../feishu-driver.ts";
import { feishuRunners } from "./feishu.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function message(messageId: string, text: string, status?: string): FeishuMessage {
  return {
    messageId, chatId: "oc_router", senderType: "app", senderId: "cli_test", msgType: "interactive",
    createTime: 1, updateTime: 1, deleted: false, updated: false,
    content: JSON.stringify({ status, config: { streaming_mode: false }, body: { elements: [{ tag: "markdown", content: text }] } }),
  };
}

async function run(id: string, cards: FeishuMessage[], options: {
  pollError?: Error;
  sendError?: Error;
  stop?: () => Promise<void>;
  start?: (mode: "real" | "fake") => Promise<void>;
} = {}) {
  vi.useFakeTimers();
  const root = mkdtempSync(join(tmpdir(), "tester-feishu-flow-"));
  dirs.push(root);
  const sent: FeishuMessage = { ...message("om_sent", "Bench check"), senderType: "user", senderId: "owner" };
  const driver: FeishuDriver = {
    testChats: async () => [{ chatId: sent.chatId, kind: "router" }, { chatId: "oc_group", kind: "project", deviceId: "dev_mac", pmId: 1 }],
    sendAsUser: async () => {
      if (options.sendError) throw options.sendError;
      return sent.messageId;
    },
    listMessages: async () => [sent, ...cards],
    waitForBotMessage: async (_chat, _since, done) => {
      if (options.pollError) throw options.pollError;
      const found = cards.find(done);
      if (found === undefined) throw new FeishuReplyTimeout("no reply", []);
      return found;
    },
    ensureUserToken: async () => 0,
  };
  const { bench } = fakeBench({
    version: 1, root, sandboxProject: root, testAccount: { githubLogin: "bench-bot" },
    guards: { dataDirs: [], uiPorts: [], meshPorts: [], feishuAppIds: [], githubLogins: [] },
    feishu: { botAppId: "cli_test", driverAppId: "cli_driver" },
    instances: [{ name: "mac", role: "local", dataDir: root, userHome: root, uiPort: 4417, meshPort: 4421, env: {} }, { name: "tokyo", role: "remote", deviceId: "dev_tokyo" }],
  });
  const execution = feishuRunners[id]!({
    bench: {
      ...bench,
      local: () => {
        const local = bench.local();
        return { ...local, state: vi.fn().mockResolvedValue({ pms: [], conversations: [] }), api: { ...local.api, json: vi.fn().mockResolvedValue({ pmId: 1, conversationId: 1, state: "signed_in", feishuHolder: "dev_mac" }) } };
      },
      remote: () => ({ ...bench.remote(), stop: options.stop ?? (async () => {}), start: options.start ?? (async () => {}) }),
    },
    feishu: driver, evidenceDir: root, instance: "local", signal: new AbortController().signal, log: () => {},
  });
  const [result] = await Promise.all([execution, vi.runAllTimersAsync()]);
  return result;
}

it.each(["missing", "poll error"])("clears both runs' Router cards when the Feishu card is %s", async (failure) => {
  vi.useFakeTimers();
  const root = mkdtempSync(join(tmpdir(), "tester-feishu-ask-"));
  dirs.push(root);
  const { bench } = fakeBench({
    version: 1, root, sandboxProject: root, testAccount: { githubLogin: "bench-bot" },
    guards: { dataDirs: [], uiPorts: [], meshPorts: [], feishuAppIds: [], githubLogins: [] },
    feishu: { botAppId: "cli_test", driverAppId: "cli_driver" },
    instances: [{ name: "mac", role: "local", dataDir: root, userHome: root, uiPort: 4417, meshPort: 4421, env: {} }],
  });
  const computer = bench.local();
  let sent = 10;
  let polling = false;
  const pending = new Set([1]);
  const asks = [{ id: 1, sender: "agent", text: BENCH_ASK_QUESTION, meta: { needsUser: true } }];
  const json = vi.fn(async (_method: string, path: string) => {
    if (path === API_PATHS.pms) return { pmId: 1, conversationId: 1 };
    if (path.startsWith(API_PATHS.messages(1))) return { messages: asks };
    if (path === API_PATHS.askAnswer(sent + 1)) {
      pending.delete(sent + 1);
      return {};
    }
    throw new Error(`unexpected request: ${path}`);
  });
  const local = {
    ...computer,
    state: vi.fn().mockResolvedValue({ pms: [], conversations: [] }),
    send: async () => {
      sent += 2;
      pending.add(sent + 1);
      asks.push({ id: sent + 1, sender: "agent", text: BENCH_ASK_QUESTION, meta: { needsUser: true } });
      polling = true;
      return sent;
    },
    api: { ...computer.api, json: json as typeof computer.api.json },
  };
  const feishu: FeishuDriver = {
    testChats: async () => [{ chatId: "oc_group", kind: "project", deviceId: "dev_mac", pmId: 1 }],
    listMessages: async () => {
      if (polling && failure === "poll error") throw new FeishuApiError("upstream 503", 503, 0);
      return [];
    },
    sendAsUser: async () => { throw new Error("unexpected Feishu send"); },
    waitForBotMessage: async () => { throw new Error("unexpected Feishu wait"); },
    ensureUserToken: async () => 0,
  };

  const pendingCounts = [pending.size];
  for (const _run of [1, 2]) {
    polling = false;
    const execution = feishuRunners["feishu.desktop-answer-syncs-card"]!({
      bench: { ...bench, local: () => local }, feishu, evidenceDir: root, instance: "local", signal: new AbortController().signal, log: () => {},
    });
    const [result] = await Promise.all([execution, vi.runAllTimersAsync()]);
    if (failure === "missing") expect(result.checks).toContainEqual(expect.objectContaining({ check: "card-settled", ok: false }));
    else expect(result.externalErrors).toEqual([{ service: "feishu", detail: "upstream 503" }]);
    pendingCounts.push(pending.size);
  }
  expect(pendingCounts).toEqual([1, 1, 1]);
  expect([...pending]).toEqual([1]);
});

describe("Feishu Router flows", () => {
  it.each(["feishu.dm-router", "feishu.reconnect-catch-up"])("fails %s on a nonempty terminal error card", async (id) => {
    const result = await run(id, [message("om_error", "没办成：出错了")]);
    expect(result.checks.filter(({ ok }) => !ok)).toEqual(expect.arrayContaining([
      expect.objectContaining({ detail: expect.stringContaining("没办成：出错了") }),
    ]));
  });

  it("fails a DM when the card carries a failed status", async () => {
    const result = await run("feishu.dm-router", [message("om_error", "Could not complete your request", "failed")]);
    expect(result.checks.some(({ ok }) => !ok)).toBe(true);
  });

  it("fails a DM when Feishu reports a delivery error as a plain message", async () => {
    const result = await run("feishu.dm-router", [{ ...message("om_error", ""), msgType: "text", content: JSON.stringify({ text: "没送到：没有可用厂商" }) }]);
    expect(result.checks).toContainEqual(expect.objectContaining({ check: "reply-final", ok: false }));
  });

  it("fails reconnect catch-up when two different answers follow one DM", async () => {
    const result = await run("feishu.reconnect-catch-up", [message("om_first", "First answer"), message("om_second", "Second answer")]);
    expect(result.checks).toContainEqual(expect.objectContaining({ check: "answered-once", ok: false }));
  });

  it.each(["feishu.dm-router", "feishu.reconnect-catch-up"])("passes %s with one successful answer", async (id) => {
    const result = await run(id, [message("om_reply", "One short answer")]);
    expect(result.checks.length).toBeGreaterThan(0);
    expect(result.checks.filter(({ ok }) => !ok)).toEqual([]);
  });
});

describe("Feishu project group flows", () => {
  it("rejects a group failure card even when it includes the expected reply text", async () => {
    const result = await run("feishu.group-round-trip", [message("om_error", `${BENCH_ECHO_REPLY}\n没回成：模型出错`)]);
    expect(result.checks).toContainEqual(expect.objectContaining({ check: "reply-text", ok: false }));
  });

  it("still passes the scenario that deliberately produces a model failure card", async () => {
    const result = await run("feishu.failed-turn-card", [message("om_failure", "没回成：模型出错")]);
    expect(result.checks).toContainEqual(expect.objectContaining({ check: "reason-shown", ok: true }));
    expect(result.checks.filter(({ ok }) => !ok)).toEqual([]);
  });
});

it("retains a Feishu outage reported while polling for a response", async () => {
  const result = await run("feishu.dm-router", [], { pollError: new FeishuApiError("upstream 503", 503, 0) });
  expect(result.externalErrors).toEqual([{ service: "feishu", detail: "upstream 503" }]);
});

it.each(["没办成：Claude 额度用完了", "没办成：Claude 未登录或鉴权失败", "没办成：You've hit your limit · resets midnight (Asia/Shanghai)"])(
  "reports a vendor refusal in a Feishu error card: %s",
  async (text) => {
    const result = await run("feishu.dm-router", [message("om_error", text)]);
    expect(result.vendorTrouble).toMatchObject({ kind: text.includes("鉴权") ? "auth" : "quota" });
  },
);

it("reports an upstream model outage shown on a Feishu card", async () => {
  const result = await run("feishu.dm-router", [message("om_error", "没办成：Claude 服务繁忙，稍后重试")]);
  expect(result.externalErrors).toEqual([expect.objectContaining({ service: "vendor" })]);
});

it("restores the remote test daemon even if the failover message cannot be sent", async () => {
  const stop = vi.fn(async () => {});
  const start = vi.fn(async () => {});
  const result = await run("feishu.hub-failover", [], { stop, start, sendError: new FeishuApiError("upstream 503", 503, 0) });
  expect(stop).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledExactlyOnceWith("real");
  expect(result.externalErrors).toEqual([{ service: "feishu", detail: "upstream 503" }]);
});

describe("feishu.peer-channels-management", () => {
  function peerChannelsFixture(options: { leakForbidden?: boolean; failPolicyToggle?: boolean } = {}) {
    const root = mkdtempSync(join(tmpdir(), "tester-feishu-peer-channels-"));
    dirs.push(root);
    let remoteOnline = true;
    let triggerMode: "auto" | "mention_only" = "auto";
    const stop = vi.fn(async () => {
      remoteOnline = false;
    });
    const start = vi.fn(async () => {
      remoteOnline = true;
    });
    const makeChat = (): FeishuChatView => ({
      chatId: "oc_remote1" as never,
      target: { kind: "pm", pmId: 7 },
      name: "bench-echo",
      mode: "solo",
      triggerMode,
      guestTier: "observer",
      guestCount: 0,
      archived: false,
    });
    const localStatus = (): FeishuStatusView => ({
      state: "connected",
      brand: "feishu",
      appId: "cli_bench1" as never,
      botName: "BenchBot",
      ownerOpenId: "ou_owner1" as never,
      ownerName: "Owner",
      registration: null,
      missing: [],
      lastError: null,
      hosting: false,
      chats: [],
    });
    const remoteStatus = (): FeishuStatusView => ({
      ...localStatus(),
      hosting: true,
      chats: [makeChat()],
    });
    const { bench } = fakeBench({
      version: 1, root, sandboxProject: root, testAccount: { githubLogin: "bench-bot" },
      guards: { dataDirs: [], uiPorts: [], meshPorts: [], feishuAppIds: [], githubLogins: [] },
      feishu: { botAppId: "cli_bench1", driverAppId: "cli_driver" },
      instances: [{ name: "mac", role: "local", dataDir: root, userHome: root, uiPort: 4417, meshPort: 4421, env: {} }, { name: "tokyo", role: "remote", deviceId: "dev_tokyo" }],
    });

    const localRequest = vi.fn(async (_method: string, path: string) => {
      if (path === API_PATHS.feishu) return new Response(JSON.stringify(localStatus()), { status: 200 });
      if (path === API_PATHS.account) return new Response(JSON.stringify({ state: "signed_in", feishuHolder: "dev_tokyo" }), { status: 200 });
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    });
    const localJson = vi.fn(async (method: string, path: string) => {
      const res = await localRequest(method, path);
      return await res.json();
    });

    const remoteRequest = vi.fn(async (method: string, path: string, body?: unknown) => {
      if (!remoteOnline) return new Response(JSON.stringify({ code: "device_offline", error: "offline" }), { status: 502 });
      if (method === "GET" && path === API_PATHS.feishu) return new Response(JSON.stringify(remoteStatus()), { status: 200 });
      if (method === "POST" && path === API_PATHS.feishuResync) return new Response(JSON.stringify(remoteStatus()), { status: 200 });
      if (method === "PUT" && path === API_PATHS.feishuChatPolicy(7)) {
        const next = (body as { triggerMode?: "auto" | "mention_only" }).triggerMode!;
        if (options.failPolicyToggle && next === "mention_only") return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
        triggerMode = next;
        return new Response(JSON.stringify(makeChat()), { status: 200 });
      }
      if (
        path === API_PATHS.feishuRegistration ||
        path === API_PATHS.feishuCredentials ||
        path === API_PATHS.feishuDisconnect
      ) {
        if (options.leakForbidden && path === API_PATHS.feishuCredentials) {
          return new Response(JSON.stringify(remoteStatus()), { status: 200 });
        }
        return new Response(JSON.stringify({ code: "forbidden_peer", error: "forbidden" }), { status: 403 });
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    });
    const remoteJson = vi.fn(async (method: string, path: string, body?: unknown) => {
      const res = await remoteRequest(method, path, body);
      if (res.status < 200 || res.status > 299) throw new Error(`${method} ${path}: HTTP ${res.status}`);
      return await res.json();
    });

    const localComp = bench.local();
    const remoteComp = bench.remote();
    const execution = feishuRunners["feishu.peer-channels-management"]!({
      bench: {
        ...bench,
        local: () => ({ ...localComp, api: { ...localComp.api, request: localRequest as never, json: localJson as never } }),
        remote: () => ({
          ...remoteComp,
          stop,
          start,
          state: vi.fn().mockResolvedValue({
            pms: [{ id: 7, name: "bench-echo", archivedAt: null }],
            conversations: [{ conversation: { id: 70, kind: "pm", pmId: 7 } }],
          }),
          api: { ...remoteComp.api, request: remoteRequest as never, json: remoteJson as never },
        }),
      },
      feishu: null,
      evidenceDir: root,
      instance: "local",
      signal: new AbortController().signal,
      log: () => {},
    });
    return { execution, stop, start, getTriggerMode: () => triggerMode };
  }

  it("passes all 5 checks, restores policy, and restarts remote", async () => {
    vi.useFakeTimers();
    const { execution, stop, start, getTriggerMode } = peerChannelsFixture();
    const [result] = await Promise.all([execution, vi.runAllTimersAsync()]);
    expect(result.externalErrors).toEqual([]);
    expect(result.checks.map((c) => [c.check, c.ok])).toEqual([
      ["peer-status", true],
      ["peer-boundary", true],
      ["peer-policy", true],
      ["peer-resync", true],
      ["offline-isolation", true],
    ]);
    expect(getTriggerMode()).toBe("auto");
    expect(stop).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledExactlyOnceWith("real");
  });

  it("fails peer-boundary when a host-only route does not return 403 forbidden_peer", async () => {
    vi.useFakeTimers();
    const { execution } = peerChannelsFixture({ leakForbidden: true });
    const [result] = await Promise.all([execution, vi.runAllTimersAsync()]);
    expect(result.checks).toContainEqual(expect.objectContaining({ check: "peer-boundary", ok: false }));
  });
});
