import { QueryClient } from "@tanstack/react-query";
import { expect, onTestFinished, vi } from "vitest";
import type { DeviceInfo, StateSnapshot } from "../shared/index.ts";
import { parseDeviceFingerprint } from "../shared/mesh.ts";
import { DevicesStore } from "./devices-store.ts";
import { FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makeMessage, makePm, makeProject, makeSnapshot } from "./test-utils.ts";

export const TOKYO = "0f0e0d0c-0b0a-4908-8706-050403020100";
export const OSAKA = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
export const SELF = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d";
export const print = (digit: string) => parseDeviceFingerprint(digit.repeat(64));
export const device = (id: string, over: Partial<DeviceInfo> = {}): DeviceInfo => ({
  id, name: id === SELF ? "Billing" : "Tokyo", platform: "linux", self: id === SELF, online: true, link: id === SELF ? "local" : "relay", fingerprint: print(id === SELF ? "a" : "b"), ...over,
});
export const signedIn = (accountId: string) => ({ state: "signed_in", accountId, devices: [], approvals: [], centerPriority: [], feishuHolder: null });
export const secretSnapshot = (text: string, over: Partial<StateSnapshot> = {}) => makeSnapshot({
  seq: 10,
  pms: [makePm({ id: 1, name: text })],
  projects: [makeProject({ id: 1, pmId: 1 })],
  conversations: [makeConvSnapshot([makeMessage({ id: 1, text })], { conversation: { id: 1, pmId: 1 } })],
  ...over,
});

interface Held { path: string; method: string; reply: (body: unknown, status?: number) => void }

/** Every request the test does not answer up front stays open, and ignores abort like a proxy that keeps streaming. */
export function rig() {
  installFakeWebSocket();
  const replies = new Map<string, { body: unknown; status: number }>();
  const held: Held[] = [];
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const ready = replies.get(path);
    if (ready) return Promise.resolve(Response.json(ready.body, { status: ready.status }));
    return new Promise<Response>((resolve) => held.push({ path, method: init?.method ?? "GET", reply: (body, status = 200) => resolve(Response.json(body, { status })) }));
  }));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const store = new DevicesStore(undefined, undefined, undefined, qc);
  onTestFinished(() => {
    store.dispose();
    qc.clear();
  });
  const answer = (path: string, body: unknown, status = 200) => replies.set(path, { body, status });
  const hold = (path: string) => replies.delete(path);
  const take = async (path: string) => {
    await vi.waitFor(() => expect(held.some((h) => h.path === path)).toBe(true));
    return held.splice(held.findIndex((h) => h.path === path), 1)[0]!;
  };
  answer("/api/state", secretSnapshot("local plan"));
  answer(`/d/${TOKYO}/api/state`, secretSnapshot("tokyo secret"));
  answer(`/d/${OSAKA}/api/state`, secretSnapshot("osaka plan"));
  answer("/api/devices", { devices: [device(SELF), device(TOKYO), device(OSAKA)] });
  const start = async () => {
    store.start();
    await vi.waitFor(() => expect(store.getSnapshot().devices.map((d) => d.state.phase)).toEqual(["ready", "ready", "ready"]));
  };
  const socketOf = (id: string) => FakeWebSocket.instances.findLast((ws) => ws.url.includes(`/d/${id}/`))!;
  const viewOf = (id: string) => store.getSnapshot().devices.find((d) => d.key === id);
  return { qc, store, answer, hold, take, start, socketOf, viewOf };
}

