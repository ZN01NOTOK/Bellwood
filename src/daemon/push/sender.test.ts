import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUSH_RETRY_DELAY_MS, PUSH_SEND_TIMEOUT_MS, PUSH_TTL_SECONDS } from "../../shared/index.ts";
import { createPushSender, type SendPush } from "./sender.ts";
import { createSubscriptionStore, type PushSubscriptionRecord, type SubscriptionStore } from "./subscriptions.ts";

const subA = { endpoint: "https://web.push.apple.com/a", keys: { p256dh: "pa", auth: "aa" } };
const subB = { endpoint: "https://fcm.googleapis.com/b", keys: { p256dh: "pb", auth: "ab" } };

let dir: string;
let store: SubscriptionStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hub-push-"));
  store = createSubscriptionStore(join(dir, "subs.json"));
  store.add(structuredClone(subA));
  store.add(structuredClone(subB));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const vapid = { publicKey: "PUB", privateKey: "PRIV" };
const payload = { title: "东京 · 小林：等你确定", url: "/#/c/1", tag: "dev:ask-pm-1" };

function expectDeliveries(calls: Parameters<SendPush>[], ...expected: PushSubscriptionRecord[]) {
  expect(calls).toHaveLength(expected.length);
  for (const subscription of expected) {
    const { endpoint } = subscription;
    const matches = calls.filter(([sent]) => sent.endpoint === endpoint);
    expect(matches, endpoint).toHaveLength(1);
    const [sent, body, options] = matches[0]!;
    expect(sent, endpoint).toEqual(subscription);
    expect(JSON.parse(body), endpoint).toEqual(payload);
    expect(options, endpoint).toMatchObject({
      TTL: PUSH_TTL_SECONDS,
      urgency: "high",
      timeout: PUSH_SEND_TIMEOUT_MS,
      vapidDetails: { publicKey: "PUB", privateKey: "PRIV", subject: expect.stringMatching(/^(mailto:|https:\/\/)/) },
    });
  }
}

describe("createPushSender", () => {
  it("每条订阅推一次：内容只有标题、网址、tag；带 VAPID 和 TTL", async () => {
    const send = vi.fn<SendPush>(async () => undefined);
    await createPushSender({ store, vapid, send }).send({ ...payload });
    expectDeliveries(send.mock.calls, subA, subB);
  });

  it.each([404, 410])("推送服务回 %i：只删除失效订阅，只重试另一条回 500 的订阅", async (statusCode) => {
    vi.useFakeTimers();
    const log = vi.fn();
    const send = vi.fn<SendPush>(async (subscription) => {
      if (subscription.endpoint === subA.endpoint) throw Object.assign(new Error(statusCode === 410 ? "Gone" : "Not Found"), { statusCode });
      throw Object.assign(new Error("boom"), { statusCode: 500 });
    });
    await createPushSender({ store, vapid, send, log }).send({ ...payload });
    expectDeliveries(send.mock.calls, subA, subB);
    expect(store.list()).toEqual([subB]);
    expect(log).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(PUSH_RETRY_DELAY_MS * 2);
    expectDeliveries(send.mock.calls.slice(2), subB);
    expect(store.list()).toEqual([subB]);
  });

  describe("临时失败（网络错误、5xx、429）：隔 PUSH_RETRY_DELAY_MS 重试一次，只一次", () => {
    const transient = [
      ["网络错误（没有状态码）", new Error("ECONNRESET")],
      ["500", Object.assign(new Error("boom"), { statusCode: 500 })],
      ["503", Object.assign(new Error("unavailable"), { statusCode: 503 })],
      ["429", Object.assign(new Error("slow down"), { statusCode: 429 })],
    ] as const;

    for (const [name, error] of transient) {
      it(`${name}：30 秒后再发一次；还失败就写日志，不再重试`, async () => {
        vi.useFakeTimers();
        const log = vi.fn();
        const send = vi.fn<SendPush>(async (subscription) => {
          if (subscription.endpoint === subA.endpoint) throw error;
        });
        const sender = createPushSender({ store, vapid, send, log });
        await sender.send({ ...payload });
        expectDeliveries(send.mock.calls, subA, subB);
        await vi.advanceTimersByTimeAsync(PUSH_RETRY_DELAY_MS - 1);
        expect(send).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expectDeliveries(send.mock.calls.slice(2), subA);
        await vi.advanceTimersByTimeAsync(PUSH_RETRY_DELAY_MS * 5);
        expect(send).toHaveBeenCalledTimes(3);
        expect(store.list()).toHaveLength(2);
        expect(log).toHaveBeenCalled();
        sender.close();
      });
    }

    it("502 后重试成功：保留两条订阅，不再重试", async () => {
      vi.useFakeTimers();
      let failed = false;
      const send = vi.fn<SendPush>(async ({ endpoint }) => {
        if (endpoint === subA.endpoint && !failed) {
          failed = true;
          throw Object.assign(new Error("boom"), { statusCode: 502 });
        }
      });
      const sender = createPushSender({ store, vapid, send });
      await sender.send({ ...payload });
      expectDeliveries(send.mock.calls, subA, subB);
      await vi.advanceTimersByTimeAsync(PUSH_RETRY_DELAY_MS - 1);
      expect(send).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expectDeliveries(send.mock.calls.slice(2), subA);
      await vi.advanceTimersByTimeAsync(PUSH_RETRY_DELAY_MS * 5);
      expect(send).toHaveBeenCalledTimes(3);
      expect(store.list()).toHaveLength(2);
      expect(store.list()).toEqual(expect.arrayContaining([subA, subB]));
      sender.close();
    });

    it("重试时回 410：删订阅；重试前用户已经退订：不再发", async () => {
      vi.useFakeTimers();
      const flaky = Object.assign(new Error("boom"), { statusCode: 502 });
      let calls = 0;
      const send = vi.fn<SendPush>(async (subscription) => {
        if (subscription.endpoint !== subA.endpoint) return;
        if (++calls === 1) throw flaky;
        if (calls === 2) throw Object.assign(new Error("Gone"), { statusCode: 410 });
      });
      const sender = createPushSender({ store, vapid, send });
      await sender.send({ ...payload });
      expectDeliveries(send.mock.calls, subA, subB);
      await vi.advanceTimersByTimeAsync(PUSH_RETRY_DELAY_MS);
      expectDeliveries(send.mock.calls.slice(2), subA);
      expect(store.list()).toEqual([subB]);

      store.add(structuredClone(subA));
      calls = 0;
      send.mockClear();
      await sender.send({ ...payload });
      expectDeliveries(send.mock.calls, subA, subB);
      store.remove(subA.endpoint);
      await vi.advanceTimersByTimeAsync(PUSH_RETRY_DELAY_MS);
      expect(send).toHaveBeenCalledTimes(2);
      sender.close();
    });

    it("别的 4xx（400、401、403）：不重试，保留订阅", async () => {
      vi.useFakeTimers();
      for (const statusCode of [400, 401, 403]) {
        const send = vi.fn<SendPush>(async () => {
          throw Object.assign(new Error(`HTTP ${statusCode}`), { statusCode });
        });
        await createPushSender({ store, vapid, send, log: () => {} }).send(payload);
        await vi.advanceTimersByTimeAsync(PUSH_RETRY_DELAY_MS * 2);
        expect(send, String(statusCode)).toHaveBeenCalledTimes(2);
      }
      expect(store.list()).toHaveLength(2);
    });

    it("close()：等着的重试取消", async () => {
      vi.useFakeTimers();
      const send = vi.fn<SendPush>(async () => {
        throw new Error("ECONNRESET");
      });
      const sender = createPushSender({ store, vapid, send, log: () => {} });
      await sender.send(payload);
      sender.close();
      await vi.advanceTimersByTimeAsync(PUSH_RETRY_DELAY_MS * 2);
      expect(send).toHaveBeenCalledTimes(2);
    });
  });

  it("没有订阅：什么都不发", async () => {
    store.remove(subA.endpoint);
    store.remove(subB.endpoint);
    const send = vi.fn<SendPush>(async () => undefined);
    await createPushSender({ store, vapid, send }).send(payload);
    expect(send).not.toHaveBeenCalled();
  });
});
