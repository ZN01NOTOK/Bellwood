import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskGraph } from "../shared/index.ts";
import { askDecisionDraftKey, gateDecisionDraftKey, getDecisionDraft, setDecisionDraft } from "./decision-drafts.ts";
import { LOCAL_DEVICE, conversationKey } from "./devices.ts";
import { bindSelfDevice, revokeReadScope } from "./read-scope.ts";
import { usePruneStaleDrafts } from "./shell-actions.ts";
import { projectScopeOf } from "./state-removal.ts";
import { initialState } from "./state.ts";
import { OSAKA, SELF, TOKYO } from "./test-reads.ts";
import { makeConversation, makeProject } from "./test-utils.ts";
import { useDraftStore, useStagingStore } from "./upload.ts";

const ROUTER = "router";

function composers() {
  return renderHook(() => {
    const drafts = useDraftStore<string>();
    const staging = useStagingStore<string>();
    usePruneStaleDrafts([], false, null, drafts, ROUTER, staging);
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
    const { DRAFTS_STORAGE_KEY, dropRestoredDrafts, takeRestoredDraft } = await import("./auto-reload.ts");
    sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify({ drafts: [entry(tokyo), entry(osaka)] }));
    dropRestoredDrafts((key) => key !== tokyo);
    expect(sessionStorage.getItem(DRAFTS_STORAGE_KEY)).not.toContain(tokyo);
    expect(takeRestoredDraft(tokyo)).toBeNull();
    expect(takeRestoredDraft(osaka)?.text).toBe(`text for ${osaka}`);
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
    const graph = (id: number, pmId: number, gateAskMessageId: number | null) => ({ id, pmId, nodes: [{ gateAskMessageId }] }) as unknown as TaskGraph;
    const state = {
      ...initialState,
      projects: [makeProject({ id: 1, pmId: 1 }), makeProject({ id: 2, pmId: 2 })],
      conversations: { 1: { conversation: makeConversation({ id: 1, pmId: 1 }), messages: [] } } as unknown as typeof initialState.conversations,
      activeTaskGraphs: [graph(7, 1, null), graph(8, 1, 40), graph(9, 2, null)],
    };
    const gone = [gateDecisionDraftKey(TOKYO, 7, "ship", null), gateDecisionDraftKey(TOKYO, 8, "ship", 40)];
    const kept = [gateDecisionDraftKey(TOKYO, 9, "ship", null), gateDecisionDraftKey(OSAKA, 7, "ship", null), askDecisionDraftKey(TOKYO, 41)];
    for (const key of [...gone, ...kept]) setDecisionDraft(key, "typed");
    revokeReadScope(projectScopeOf(state, TOKYO, 1));
    expect(gone.map(getDecisionDraft)).toEqual(["", ""]);
    expect(kept.map(getDecisionDraft)).toEqual(["typed", "typed", "typed"]);
  });
});
