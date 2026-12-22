import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { LOCAL_DEVICE } from "./devices.ts";
import { PROVIDERS_QUERY_KEY } from "./provider-auth-flow.ts";
import { ACCOUNT_QUERY_KEY } from "./query-client.ts";
import { onReadScopeRemoved, revokeReadScope, type ReadScope } from "./read-scope.ts";
import { askDecisionDraftKey, getDecisionDraft, setDecisionDraft } from "./decision-drafts.ts";
import { OSAKA, SELF, TOKYO, device, print, rig, secretSnapshot, signedIn } from "./test-reads.ts";

const KYOTO = "7c6b5a49-3827-4615-8403-f2e1d0c9b8a7";
const REMOTES = [TOKYO, OSAKA, KYOTO];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Three remote computers with something cached and typed for each; those in `catchingUp` wait for a snapshot. */
async function opened(catchingUp: readonly string[] = []) {
  const r = rig();
  r.answer(`/d/${KYOTO}/api/state`, secretSnapshot("kyoto plan"));
  r.answer("/api/devices", { devices: [device(SELF), ...REMOTES.map((id) => device(id))] });
  r.store.start();
  await vi.waitFor(() => expect(r.store.getSnapshot().devices.map((d) => d.state.phase)).toEqual(["ready", "ready", "ready", "ready"]));
  for (const key of [LOCAL_DEVICE, ...REMOTES]) {
    r.qc.setQueryData(PROVIDERS_QUERY_KEY(key), { of: key });
    setDecisionDraft(askDecisionDraftKey(key, 5), "typed", { pmId: 1, conversationId: 1 });
  }
  for (const key of catchingUp) {
    r.hold(`/d/${key}/api/state`);
    r.socketOf(key).open();
    r.socketOf(key).push({ type: "resync" });
    await r.take(`/d/${key}/api/state`);
    expect(r.store.hub(key).access.getState().recovering).toBe(true);
  }
  const { store, qc } = r;
  // Everyone who listens must find the list and the write permissions of the same moment.
  const seen: string[][] = [];
  const look = () => {
    const keys = store.getSnapshot().devices.map((d) => d.key);
    expect([...store.reads.getState().keys()]).toEqual(keys);
    for (const [key, { writable }] of store.reads.getState()) if (key !== LOCAL_DEVICE) expect(writable).toBe(false);
    seen.push(keys);
  };
  onTestFinished(store.subscribe(look));
  onTestFinished(store.reads.subscribe(look));
  onTestFinished(onReadScopeRemoved(look));
  const left = () => [LOCAL_DEVICE, ...REMOTES].filter((key) => qc.getQueryData(PROVIDERS_QUERY_KEY(key)) !== undefined);
  const typed = () => [LOCAL_DEVICE, ...REMOTES].filter((key) => getDecisionDraft(askDecisionDraftKey(key, 5)) !== "");
  return { ...r, seen, left, typed, keys: () => store.getSnapshot().devices.map((d) => d.key) };
}

describe("several computers going at once", () => {
  it.each([
    ["none", []],
    ["the first", [TOKYO]],
    ["the last", [OSAKA]],
    ["both", [TOKYO, OSAKA]],
    ["the one that stays", [KYOTO]],
  ])("clears each of them and leaves the others alone while %s is catching up", async (_name, catchingUp) => {
    const { store, seen, left, typed, keys } = await opened(catchingUp);
    const kyoto = store.hub(KYOTO);
    store.setDevices([device(SELF), device(KYOTO)]);
    expect(keys()).toEqual([LOCAL_DEVICE, KYOTO]);
    expect(left()).toEqual([LOCAL_DEVICE, KYOTO]);
    expect(typed()).toEqual([LOCAL_DEVICE, KYOTO]);
    expect(store.hub(KYOTO)).toBe(kyoto);
    expect(kyoto.state.pms[0]?.name).toBe("kyoto plan");
    // Never a list with one of them gone and the other still there.
    expect(seen).not.toEqual([]);
    for (const step of seen) expect(step).toEqual([LOCAL_DEVICE, KYOTO]);
  });

  it.each([[[]], [[TOKYO, OSAKA]], [REMOTES]])("clears every remote computer with the account while %j are catching up", async (catchingUp) => {
    const { qc, store, seen, left, typed, keys, hold } = await opened(catchingUp);
    hold("/api/devices");
    qc.setQueryData(ACCOUNT_QUERY_KEY, signedIn("acct_a"));
    qc.setQueryData(ACCOUNT_QUERY_KEY, signedIn("acct_b"));
    expect(keys()).toEqual([LOCAL_DEVICE]);
    expect(left()).toEqual([LOCAL_DEVICE]);
    expect(typed()).toEqual([LOCAL_DEVICE]);
    expect(store.hub(LOCAL_DEVICE).state.pms[0]?.name).toBe("local plan");
    for (const step of seen) expect([[LOCAL_DEVICE], [LOCAL_DEVICE, ...REMOTES]]).toContainEqual(step);
  });

  it("starts a computer over that was paired again while two others go", async () => {
    const { store, hold, take, seen, left, typed } = await opened([OSAKA]);
    const before = store.hub(TOKYO);
    hold(`/d/${TOKYO}/api/state`);
    store.setDevices([device(SELF), device(TOKYO, { fingerprint: print("c") })]);
    expect(store.hub(TOKYO)).not.toBe(before);
    expect(store.hub(TOKYO).state).toMatchObject({ phase: "loading", pms: [] });
    expect(left()).toEqual([LOCAL_DEVICE]);
    expect(typed()).toEqual([LOCAL_DEVICE]);
    for (const step of seen) expect(step).toEqual([LOCAL_DEVICE, TOKYO]);
    (await take(`/d/${TOKYO}/api/state`)).reply(secretSnapshot("new tokyo"));
    await vi.waitFor(() => expect(store.hub(TOKYO).state.pms[0]?.name).toBe("new tokyo"));
  });

  it("clears both when somebody who listens fails on the first", async () => {
    const { store, left, typed } = await opened([OSAKA]);
    const failures: unknown[] = [];
    vi.stubGlobal("queueMicrotask", (run: () => void) => {
      try {
        run();
      } catch (err) {
        failures.push(err);
      }
    });
    const heard: ReadScope[] = [];
    // One before and one after the others, so neither order hides what a failure would skip.
    onTestFinished(onReadScopeRemoved((scope) => {
      heard.push(scope);
      throw new Error("broken page");
    }));
    store.setDevices([device(SELF), device(KYOTO)]);
    expect(heard).toEqual([{ kind: "device", device: TOKYO }, { kind: "device", device: OSAKA }]);
    expect(left()).toEqual([LOCAL_DEVICE, KYOTO]);
    expect(typed()).toEqual([LOCAL_DEVICE, KYOTO]);
    expect(failures).toHaveLength(2);
  });
});

it("does not call somebody who stopped listening because of the same loss", () => {
  const late = vi.fn();
  const offFirst = onReadScopeRemoved(() => offLate());
  const offLate = onReadScopeRemoved(late);
  onTestFinished(offFirst);
  revokeReadScope({ kind: "device", device: TOKYO });
  expect(late).not.toHaveBeenCalled();
});
