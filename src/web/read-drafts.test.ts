import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { askDecisionDraftKey, gateDecisionDraftKey, getDecisionDraft, setDecisionDraft } from "./decision-drafts.ts";
import { LOCAL_DEVICE, conversationKey, type DeviceView } from "./devices.ts";
import { draftOwners } from "./draft-owners.ts";
import { bindSelfDevice, revokeReadScope, type ReadScope } from "./read-scope.ts";
import { usePruneStaleDrafts } from "./shell-actions.ts";
import { projectScopeOf } from "./state-removal.ts";
import { initialState } from "./state.ts";
import { OSAKA, SELF, TOKYO, device } from "./test-reads.ts";
import { makeConversation, makePm, makeProject } from "./test-utils.ts";
import { useDraftStore, useStagingStore } from "./upload.ts";

const ROUTER = "router";

function composers() {
  const owners = draftOwners([], false, undefined);
  return renderHook(() => {
    const drafts = useDraftStore<string>(true, owners);
    const staging = useStagingStore<string>();
    usePruneStaleDrafts([], false, null, drafts, ROUTER, owners, staging);
    return { drafts, staging };
  }).result;
}

beforeEach(() => {
  bindSelfDevice(null);
  sessionStorage.clear();
});

describe("composer drafts", () => {
  const tokyo = conversationKey(TOKYO, 12);
  const osaka = conversationKey(OSAKA, 12);
  const local = conversationKey(LOCAL_DEVICE, 12);

  it("revokes the side chat receipt, text and files only on the removed device", () => {
    const result = composers();
    const first = "side-chat:" + tokyo;
    const second = "side-chat:" + osaka;
    const slot = result.current.drafts.of(first);
    act(() => {
      for (const key of [first, second]) {
        const draft = result.current.drafts.of(key);
        draft.set(key);
        draft.attempt!.setState({ id: key, files: true });
        result.current.staging.of(key).add([new File(["x"], "draft.txt")]);
      }
    });
    expect(result.current.staging.of(first).files).toHaveLength(1);
    act(() => revokeReadScope({ kind: "device", device: TOKYO }));
    expect(slot.get()).toBe("");
    expect(slot.attempt!.getState()).toBeUndefined();
    expect(result.current.staging.of(first).files).toHaveLength(0);
    expect(result.current.drafts.of(second).get()).toBe(second);
    expect(result.current.drafts.of(second).attempt!.getState()?.id).toBe(second);
    expect(result.current.staging.of(second).files).toHaveLength(1);
  });

  function typed() {
    const result = composers();
    act(() => {
      for (const key of [tokyo, osaka, local, ROUTER]) result.current.drafts.of(key).set(`text for ${key}`);
      result.current.staging.of(tokyo).add([new File(["x"], "plan.txt")]);
    });
    return result;
  }

  it("empties an open composer of a revoked computer and leaves the others alone", () => {
    const result = typed();
    const open = result.current.drafts.of(tokyo);
    act(() => revokeReadScope({ kind: "device", device: TOKYO }));
    expect(open.get()).toBe("");
    expect(result.current.drafts.of(tokyo).get()).toBe("");
    expect(result.current.staging.of(tokyo).files).toEqual([]);
    for (const key of [osaka, local, ROUTER]) expect(result.current.drafts.of(key).get()).toBe(`text for ${key}`);
  });

  it("keeps this computer's drafts when the account changes, and none when the sign-in ends", () => {
    const result = typed();
    act(() => revokeReadScope({ kind: "account" }));
    expect([tokyo, osaka, local, ROUTER].map((key) => result.current.drafts.of(key).get())).toEqual(["", "", `text for ${local}`, `text for ${ROUTER}`]);
    act(() => revokeReadScope({ kind: "session" }));
    expect([local, ROUTER].map((key) => result.current.drafts.of(key).get())).toEqual(["", ""]);
  });

  it("does not hand back a draft that a page reload had stored for a revoked computer", async () => {
    vi.resetModules();
    const entry = (key: string) => ({ key, text: `text for ${key}`, pick: null, target: null, savedAt: Date.now() });
    const { DRAFTS_STORAGE_KEY, dropRestoredDrafts, rewriteStoredDrafts, takeRestoredDraft } = await import("./auto-reload.ts");
    sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify({ drafts: [entry(tokyo), entry(osaka)] }));
    expect([dropRestoredDrafts((key) => key !== tokyo), dropRestoredDrafts((key) => key !== tokyo)]).toEqual([true, false]);
    rewriteStoredDrafts();
    expect(sessionStorage.getItem(DRAFTS_STORAGE_KEY)).not.toContain(tokyo);
    expect(takeRestoredDraft(tokyo)).toBeNull();
    expect(takeRestoredDraft(osaka)?.text).toBe(`text for ${osaka}`);
  });
});

describe("composer drafts carried over a page reload", () => {
  const gone: ReadScope = { kind: "project", device: TOKYO, pmId: 1, projectIds: [1], conversationIds: [] };
  const tokyo = (id: number) => conversationKey(TOKYO, id);
  const keys = [tokyo(1), tokyo(2), conversationKey(OSAKA, 1), ROUTER];
  const views = (...conversations: ReturnType<typeof makeConversation>[]) =>
    [{ key: TOKYO, info: device(TOKYO), state: { ...initialState, phase: "ready", pms: [makePm({ id: 1 }), makePm({ id: 2 })], conversations: Object.fromEntries(conversations.map((conversation) => [conversation.id, { conversation, messages: [], hasMore: false }])) } }] as unknown as DeviceView[];
  /** Loads the page anew, so that nothing but the browser's storage is left of the earlier one. */
  const page = async (devices: DeviceView[]) => {
    vi.resetModules();
    const [reload, { revokeReadScope: revoke }, { usePruneStaleDrafts: prune }, upload, ownership] = await Promise.all([import("./auto-reload.ts"), import("./read-scope.ts"), import("./shell-actions.ts"), import("./upload.ts"), import("./draft-owners.ts")]);
    const owners = ownership.draftOwners(devices, false, undefined);
    const { result, unmount } = renderHook(() => {
      const drafts = upload.useDraftStore<string>(true, owners);
      prune(devices, false, null, drafts, ROUTER, owners);
      return drafts;
    });
    return { ...reload, revoke, drafts: result.current, unmount };
  };

  it("go with their project even when this page never saw the conversation listed", async () => {
    const before = await page(views(makeConversation({ id: 1, pmId: 1 }), makeConversation({ id: 2, pmId: 2 })));
    act(() => keys.forEach((key) => before.drafts.of(key).set(`text for ${key}`)));
    before.saveDrafts();
    before.unmount();

    const after = await page(views());
    act(() => after.revoke(gone));
    expect(sessionStorage.getItem(after.DRAFTS_STORAGE_KEY)).not.toContain(`text for ${tokyo(1)}"`);
    expect(keys.map((key) => after.takeRestoredDraft(key)?.text)).toEqual([undefined, ...keys.slice(1).map((key) => `text for ${key}`)]);
  });

  it("stored without a project go with any project of that computer, unless this page knows better", async () => {
    const stored = keys.map((key) => ({ key, text: "typed", pick: null, target: null, savedAt: Date.now() }));
    sessionStorage.setItem("agent-hub:drafts:v1", JSON.stringify({ drafts: stored }));
    const after = await page(views(makeConversation({ id: 2, pmId: 2 })));
    act(() => after.revoke(gone));
    expect(keys.map((key) => after.takeRestoredDraft(key)?.text)).toEqual([undefined, "typed", "typed", "typed"]);
  });
});

describe("answers typed into cards", () => {
  it("go with their computer, including this computer under its own id", () => {
    bindSelfDevice(SELF);
    setDecisionDraft(askDecisionDraftKey(TOKYO, 5), "tokyo");
    setDecisionDraft(askDecisionDraftKey(OSAKA, 5), "osaka");
    setDecisionDraft(askDecisionDraftKey(SELF, 5), "here");
    revokeReadScope({ kind: "device", device: TOKYO });
    expect([TOKYO, OSAKA, SELF].map((device) => getDecisionDraft(askDecisionDraftKey(device, 5)))).toEqual(["", "osaka", "here"]);
    revokeReadScope({ kind: "account" });
    expect([OSAKA, SELF].map((device) => getDecisionDraft(askDecisionDraftKey(device, 5)))).toEqual(["", "here"]);
    revokeReadScope({ kind: "session" });
    expect(getDecisionDraft(askDecisionDraftKey(SELF, 5))).toBe("");
  });

  it("go with their project, and stay for another project on the same computer", () => {
    const state = {
      ...initialState,
      projects: [makeProject({ id: 1, pmId: 1 }), makeProject({ id: 2, pmId: 2 })],
      conversations: { 1: { conversation: makeConversation({ id: 1, pmId: 1 }), messages: [] } } as unknown as typeof initialState.conversations,
    };
    const gone = [gateDecisionDraftKey(TOKYO, 7, "ship", null), gateDecisionDraftKey(TOKYO, 8, "ship", 40)];
    const kept = [gateDecisionDraftKey(TOKYO, 9, "ship", null), gateDecisionDraftKey(OSAKA, 7, "ship", null), askDecisionDraftKey(TOKYO, 41)];
    const noProject = askDecisionDraftKey(TOKYO, 42);
    for (const key of gone) setDecisionDraft(key, "typed", { pmId: 1 });
    setDecisionDraft(kept[0]!, "typed", { pmId: 2 });
    setDecisionDraft(kept[1]!, "typed", { pmId: 1 });
    setDecisionDraft(kept[2]!, "typed", { pmId: 2, conversationId: 2 });
    setDecisionDraft(noProject, "typed", { pmId: null, conversationId: 3 });
    revokeReadScope(projectScopeOf(state, TOKYO, 1));
    expect(gone.map(getDecisionDraft)).toEqual(["", ""]);
    expect([...kept, noProject].map(getDecisionDraft)).toEqual(["typed", "typed", "typed", "typed"]);
  });
});
