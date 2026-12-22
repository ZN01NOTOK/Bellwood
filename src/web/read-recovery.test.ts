import { afterEach, describe, expect, it, vi } from "vitest";
import type { StateSnapshot } from "../shared/index.ts";
import { createClient, localClient } from "./client.ts";
import { onReadScopeRemoved, type ReadScope } from "./read-scope.ts";
import { OSAKA, SELF, TOKYO, device, print, rig, secretSnapshot } from "./test-reads.ts";
import { makeConvSnapshot, makePm, makeProject, reachRemote } from "./test-utils.ts";

afterEach(() => vi.unstubAllGlobals());

const STATE = `/d/${TOKYO}/api/state`;
const REFUSED = { code: "peer_unauthorized", error: "no" };
const project = (createdAt: number, seq = 11): StateSnapshot => secretSnapshot(`made at ${createdAt}`, {
  seq,
  pms: [makePm({ id: 1, name: `made at ${createdAt}`, createdAt })],
  projects: [makeProject({ id: 1, pmId: 1 })],
  conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, createdAt } })],
});

/** Loaded, with the check that Tokyo's first connection makes still unanswered. */
async function checking() {
  const r = rig();
  r.answer(STATE, project(10));
  r.answer("/api/router/commands", { command: { id: 1 } });
  await r.start();
  const scopes: ReadScope[] = [];
  const off = onReadScopeRemoved((scope) => scopes.push(scope));
  r.hold(STATE);
  await reachRemote(r.socketOf(OSAKA));
  await reachRemote(r.socketOf(TOKYO));
  const check = await r.take(STATE);
  const posts = (path: string) => vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url) === path && init?.method === "POST").length;
  /** How each way of writing to Tokyo went: straight to it, to Osaka, and through this computer's Router with Tokyo named. */
  const writes = async () => {
    const outcome = async (path: string, write: () => Promise<unknown>) => {
      const before = posts(path);
      const error = await Promise.race([write().then(() => null, (err: { code: string }) => err.code), new Promise((resolve) => setTimeout(() => resolve("waiting"), 5))]);
      return posts(path) > before ? "sent" : error;
    };
    const stop = (id: string) => outcome(`/d/${id}/api/conversations/1/stop`, () => createClient(id).postStop(1));
    const command = { clientId: "c", text: "go", attachmentIds: [] };
    return {
      tokyo: await stop(TOKYO),
      osaka: await stop(OSAKA),
      viaRouter: await outcome("/api/router/commands", () => localClient.postRouterCommand(command as never, [TOKYO])),
      routerAlone: await outcome("/api/router/commands", () => localClient.postRouterCommand(command as never, [])),
    };
  };
  return { ...r, scopes, off, check, writes, posts };
}

const LOCKED = { tokyo: "device_offline", osaka: "sent", viaRouter: "device_offline", routerAlone: "sent" };
const OPEN = { tokyo: "sent", osaka: "sent", viaRouter: "sent", routerAlone: "sent" };
const listed = (tokyo = "b") => [device(SELF), device(TOKYO, { fingerprint: print(tokyo) }), device(OSAKA)];

describe("the first check of a computer whose content is on screen", () => {
  it("opens it for writing, also through Router, when nothing changed", async () => {
    const { check, writes, scopes, viewOf } = await checking();
    expect(await writes()).toEqual(LOCKED);
    check.reply(project(10));
    await vi.waitFor(() => expect(viewOf(TOKYO)?.status).toBe("online"));
    expect(await writes()).toEqual(OPEN);
    expect(scopes).toEqual([]);
  });

  it("ends the old project before anything can be written to the new one under its number", async () => {
    const { check, store, scopes, viewOf, posts } = await checking();
    const hub = store.hub(TOKYO);
    hub.send(1, "for the old one");
    await vi.waitFor(() => expect(hub.state.pending).toMatchObject([{ text: "for the old one", phase: "failed" }]));
    const open: boolean[] = [];
    const off = store.subscribe(({ reads, devices }) => {
      if (reads.get(TOKYO)?.writable) open.push(devices.find(({ key }) => key === TOKYO)!.state.pms[0]?.createdAt === 20);
    });
    check.reply(project(20, 12));
    await vi.waitFor(() => expect(store.getSnapshot().reads.get(TOKYO)?.writable).toBe(true));
    off();
    expect(new Set(open)).toEqual(new Set([true]));
    expect(scopes).toMatchObject([{ kind: "project", device: TOKYO, pmId: 1 }]);
    expect([hub.state.pending, posts(`/d/${TOKYO}/api/conversations/1/messages`)]).toEqual([[], 0]);
    expect(viewOf(OSAKA)?.state.pms[0]?.name).toBe("osaka plan");
  });

  it("empties it when it refuses us, and needs a check of its own once it is listed again", async () => {
    const { check, answer, hold, take, store, scopes, viewOf, socketOf, writes } = await checking();
    check.reply(REFUSED, 401);
    await vi.waitFor(() => expect(viewOf(TOKYO)?.state.phase).toBe("unauthorized"));
    expect(scopes).toMatchObject([{ kind: "device", device: TOKYO }]);
    expect(viewOf(TOKYO)?.state.pms).toEqual([]);
    expect(await writes()).toEqual(LOCKED);

    answer(STATE, project(10));
    store.setDevices(listed());
    await vi.waitFor(() => expect(viewOf(TOKYO)?.state.phase).toBe("ready"));
    hold(STATE);
    expect(await writes()).toEqual(LOCKED);
    await reachRemote(socketOf(TOKYO));
    const next = await take(STATE);
    expect(await writes()).toEqual(LOCKED);
    next.reply(project(10));
    await vi.waitFor(() => expect(store.getSnapshot().reads.get(TOKYO)?.writable).toBe(true));
    expect(await writes()).toEqual(OPEN);
  });

  it.each<[string, (over: Awaited<ReturnType<typeof checking>>) => void]>([
    ["it was removed", ({ store }) => store.setDevices([device(SELF), device(OSAKA)])],
    ["it was removed and paired again", ({ store }) => {
      store.setDevices([device(SELF), device(OSAKA)]);
      store.setDevices(listed());
    }],
    ["it came back with another fingerprint", ({ store }) => store.setDevices(listed("d"))],
  ])("does not open it when the check answers after %s", async (_when, change) => {
    const page = await checking();
    change(page);
    page.check.reply(project(10));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await page.writes()).toEqual(LOCKED);
    expect(page.store.getSnapshot().reads.get(TOKYO)?.writable ?? false).toBe(false);
    expect(page.viewOf(OSAKA)?.state.pms[0]?.name).toBe("osaka plan");
  });
});

it("ends a project that a later check finds replaced, and keeps this computer's Router usable meanwhile", async () => {
  const { check, store, scopes, take, writes, socketOf } = await checking();
  check.reply(project(10));
  await vi.waitFor(() => expect(store.getSnapshot().reads.get(TOKYO)?.writable).toBe(true));
  socketOf(TOKYO).push({ type: "resync" });
  const later = await take(STATE);
  expect(await writes()).toEqual(LOCKED);
  expect(scopes).toEqual([]);
  later.reply(project(20, 12));
  await vi.waitFor(() => expect(scopes).toMatchObject([{ kind: "project", pmId: 1 }]));
  expect(await writes()).toEqual(OPEN);
});
