import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTO_RELOAD_DRAFT_TTL_MS } from "../shared/index.ts";
import { DRAFTS_STORAGE_KEY, joinDrafts, resetAutoReloadForTests, saveDrafts, type OwnedDraft } from "./auto-reload.ts";
import type { DeviceView } from "./devices.ts";
import { draftOwners, draftTargetOf, storedOwner, type DraftOwner, type DraftOwners } from "./draft-owners.ts";
import { bindSelfDevice, revokeReadScope, type ReadScope } from "./read-scope.ts";
import { usePruneStaleDrafts } from "./shell-actions.ts";
import { initialState, type HubState } from "./state.ts";
import { OSAKA, SELF, TOKYO, device, print } from "./test-reads.ts";
import { makeConversation, makePm } from "./test-utils.ts";
import { useDraftStore } from "./upload.ts";

const state = (over: Partial<HubState> = {}): HubState => ({
  ...initialState,
  phase: "ready",
  pms: [makePm({ id: 1, createdAt: 10 }), makePm({ id: 2, createdAt: 11 })],
  conversations: { 1: { conversation: makeConversation({ id: 1, pmId: 1, createdAt: 10 }), messages: [], hasMore: false } },
  ...over,
});
const views = (tokyo: HubState = state(), fingerprint: string | null = print("b")): DeviceView[] => [
  { key: "", info: device(SELF), state: state(), status: "online", lastOnlineAt: null },
  { key: TOKYO, info: device(TOKYO, { fingerprint: fingerprint as ReturnType<typeof print> }), state: tokyo, status: "online", lastOnlineAt: null },
];
const conversation = (over: object) => ({ conversations: { 1: { conversation: makeConversation({ id: 1, pmId: 1, createdAt: 10, ...over }), messages: [], hasMore: false } } });
const KEY = `${TOKYO}/1`;
const MINE: DraftOwner = { pmId: 1, pmCreatedAt: 10, conversationCreatedAt: 10, fingerprint: print("b")!, account: "acct_a" };

beforeEach(() => {
  bindSelfDevice(null);
  sessionStorage.clear();
  resetAutoReloadForTests();
});
afterEach(() => vi.useRealTimers());

it("reads the keys of composers and of @ targets, also for this computer under its own id", () => {
  bindSelfDevice(SELF);
  expect(["12", `${TOKYO}/12`, "local:12", `${TOKYO}:12`, `${SELF}/12`, "router"].map(draftTargetOf)).toEqual([
    { device: "", conversationId: 12 }, { device: TOKYO, conversationId: 12 }, { device: "", conversationId: 12 }, { device: TOKYO, conversationId: 12 }, { device: "", conversationId: 12 }, { device: "" },
  ]);
});

it("records what tells an owner from a later one, and nothing about an account for this computer", () => {
  const owners = draftOwners(views(), true, "acct_a");
  expect(owners.of(KEY)).toEqual(MINE);
  expect(owners.of("1")).toEqual({ pmId: 1, pmCreatedAt: 10, conversationCreatedAt: 10 });
  expect([owners.of("router"), owners.of(`${OSAKA}/1`), owners.of(`${TOKYO}/99`)]).toEqual([{}, {}, { fingerprint: print("b"), account: "acct_a" }]);
  expect(storedOwner({ pmId: "1", pmCreatedAt: null, conversationCreatedAt: {}, fingerprint: 5, account: [], token: "x" })).toEqual({});
});

describe("whether a key still leads to the stored owner", () => {
  it.each<[string, boolean | undefined, DraftOwners, DraftOwner?]>([
    ["everything is the same", true, draftOwners(views(), true, "acct_a")],
    ["nothing was stored about it", true, draftOwners(views(), true, "acct_a"), {}],
    ["only the project was stored", true, draftOwners(views(), true, "acct_a"), { pmId: 1 }],
    ["the project is another one under the same number", false, draftOwners(views(state({ pms: [makePm({ id: 1, createdAt: 20 })] })), true, "acct_a")],
    ["the conversation belongs to another project", false, draftOwners(views(state(conversation({ pmId: 2 }))), true, "acct_a")],
    ["the conversation is another one of the same project", false, draftOwners(views(state(conversation({ createdAt: 20 }))), true, "acct_a")],
    ["the conversation was cleaned up", false, draftOwners(views(state(conversation({ purgedAt: 5 }))), true, "acct_a")],
    ["the conversation was cleaned up and nothing was stored", false, draftOwners(views(state(conversation({ purgedAt: 5 }))), true, "acct_a"), {}],
    ["the conversation is left out, and its project is there", undefined, draftOwners(views(state({ conversations: {} })), true, "acct_a")],
    ["the conversation is left out, and nothing was stored", undefined, draftOwners(views(state({ conversations: {} })), true, "acct_a"), {}],
    ["the conversation is left out, and this page saw it before", true, draftOwners(views(state({ conversations: {}, unlisted: { 1: 1 } })), true, "acct_a")],
    ["the conversation is left out, and its project is gone", false, draftOwners(views(state({ conversations: {}, pms: [makePm({ id: 2 })] })), true, "acct_a")],
    ["the computer has not answered", undefined, draftOwners(views({ ...initialState }), true, "acct_a")],
    ["the computer failed to answer", undefined, draftOwners(views({ ...initialState, phase: "error" }), true, "acct_a")],
    ["the computer has another fingerprint, before it answers", false, draftOwners(views({ ...initialState }, print("d")), true, "acct_a")],
    ["the computer reports no fingerprint", true, draftOwners(views(state(), null), true, "acct_a")],
    ["the account is not known", undefined, draftOwners(views(), true, undefined)],
    ["the account is not known, and none was stored", true, draftOwners(views(), true, undefined), { pmId: 1, pmCreatedAt: 10 }],
    ["another account is signed in", false, draftOwners(views(), true, "acct_b")],
    ["nobody is signed in", false, draftOwners(views(), true, null)],
    ["the computer is not listed", false, draftOwners(views().slice(0, 1), true, "acct_a")],
    ["the computers are not listed yet", undefined, draftOwners(views().slice(0, 1), false, "acct_a")],
  ])("%s: %s", (_what, answer, owners, owner = MINE) => {
    expect(owners.check(KEY, owner)).toBe(answer);
  });

  it("never depends on the account or the list for this computer and the Router", () => {
    const owners = draftOwners(views(), false, undefined);
    expect([owners.check("1", owners.of("1")), owners.check("router", {})]).toEqual([true, true]);
  });
});

it("does not let a waiting draft live longer because a page stores it again", () => {
  vi.useFakeTimers();
  const savedAt = Date.now();
  sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify({ drafts: [{ key: KEY, text: "waiting", pick: null, target: null, savedAt, owner: MINE }] }));
  const { result } = renderHook(() => useDraftStore<string>(true, draftOwners(views(), true, undefined)));
  expect(result.current.of(KEY).get()).toBe("");
  vi.advanceTimersByTime(AUTO_RELOAD_DRAFT_TTL_MS / 2);
  saveDrafts();
  expect(JSON.parse(sessionStorage.getItem(DRAFTS_STORAGE_KEY)!).drafts).toMatchObject([{ text: "waiting", savedAt, owner: MINE }]);
  vi.advanceTimersByTime(AUTO_RELOAD_DRAFT_TTL_MS / 2 + 1);
  saveDrafts();
  expect(sessionStorage.getItem(DRAFTS_STORAGE_KEY)).toBeNull();
});

it("stores a Router message with whom its target was picked for, and drops a target that ended before Router is opened", () => {
  const storedDrafts = () => JSON.parse(sessionStorage.getItem(DRAFTS_STORAGE_KEY)!).drafts;
  const first = renderHook(() => useDraftStore<string>(true, draftOwners(views(), true, "acct_a")));
  act(() => {
    first.result.current.of("router").set("deploy this");
    first.result.current.of("router").setTarget(`${TOKYO}:1`);
  });
  saveDrafts();
  first.unmount();
  expect(storedDrafts()).toMatchObject([{ key: "router", target: `${TOKYO}:1`, targetOwner: MINE }]);

  resetAutoReloadForTests();
  renderHook(() => useDraftStore<string>(true, draftOwners(views(state({ pms: [makePm({ id: 1, createdAt: 20 })] })), true, "acct_a")));
  expect(storedDrafts()).toMatchObject([{ key: "router", text: "deploy this", target: null }]);
});

it("keeps what a composer already took back in storage while it removes somebody else's draft", () => {
  const draft = { text: "typed", pick: null, target: null, savedAt: Date.now() };
  sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify({ drafts: [{ ...draft, key: "router" }, { ...draft, key: "1", owner: { pmId: 9 } }] }));
  renderHook(() => useDraftStore<string>(true, draftOwners(views(), true, "acct_a")).of("router"));
  expect(JSON.parse(sessionStorage.getItem(DRAFTS_STORAGE_KEY)!).drafts).toMatchObject([{ key: "router", text: "typed" }]);
});

it("joins a waiting draft with what was typed since, and lets a newer choice win", () => {
  const pick = { vendor: "claude", model: null, effort: null } as const;
  const earlier: OwnedDraft = { text: "before", pick, target: "local:1", targetOwner: { pmId: 1 } };
  const typed = (over: Partial<OwnedDraft> = {}): OwnedDraft => ({ text: "", pick: null, target: null, ...over });
  expect(joinDrafts(earlier, typed())).toMatchObject(earlier);
  expect(joinDrafts(earlier, typed({ text: "since", target: "local:2" }))).toMatchObject({ text: "before\nsince", pick, target: "local:2", targetOwner: undefined });
  expect(joinDrafts(earlier, typed({ text: "before" })).text).toBe("before");
  expect(joinDrafts(typed(), typed({ text: "since" })).text).toBe("since");
});

describe("the project a Router message is addressed to, on an open page", () => {
  const open = (targets: Record<string, string>) => {
    const owners = draftOwners(views(), true, "acct_a");
    const { result } = renderHook(() => {
      const drafts = useDraftStore<string>(true, owners);
      usePruneStaleDrafts([], false, null, drafts, "router", owners);
      return drafts;
    });
    const slots = Object.entries(targets).map(([key, target]) => {
      const slot = result.current.of(key);
      act(() => {
        slot.set("deploy this");
        slot.setTarget(target);
      });
      return slot;
    });
    return () => slots.map((slot) => [slot.get(), slot.getTarget()]);
  };
  const project = (device: string): ReadScope => ({ kind: "project", device, pmId: 1, projectIds: [1], conversationIds: [1] });

  it.each<[string, ReadScope, string | null]>([
    ["its project goes", project(TOKYO), null],
    ["its computer is unpaired", { kind: "device", device: TOKYO }, null],
    ["the account changes", { kind: "account" }, null],
    ["a project with the same number goes on another computer", project(OSAKA), `${TOKYO}:1`],
    ["a project with the same number goes on this computer", project(""), `${TOKYO}:1`],
  ])("when %s, the text stays and a target that ended goes", (_what, scope, left) => {
    const held = open({ router: `${TOKYO}:1` });
    act(() => revokeReadScope(scope));
    expect(held()).toEqual([["deploy this", left]]);
  });
});
