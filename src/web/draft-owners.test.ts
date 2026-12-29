import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTO_RELOAD_DRAFT_TTL_MS, AUTO_RELOAD_MAX_DRAFT_BYTES } from "../shared/index.ts";
import { DRAFTS_STORAGE_KEY, joinDrafts, resetAutoReloadForTests, saveDrafts, type OwnedDraft } from "./auto-reload.ts";
import type { DeviceView } from "./devices.ts";
import { ENDED_TARGET, draftOwners, draftTargetOf, storedOwner, type DraftOwner, type DraftOwners } from "./draft-owners.ts";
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

  it("never lets an ended target lead anywhere again, and holds nothing about whom it was for", () => {
    const owners = draftOwners(views(), true, "acct_a");
    expect([owners.of(ENDED_TARGET), owners.check(ENDED_TARGET, {})]).toEqual([{}, true]);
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

it("stores a Router message with whom its target was picked for, and forgets whom once that ended before Router is opened", () => {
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
  expect(storedDrafts()).toEqual([{ key: "router", text: "deploy this", pick: null, target: ENDED_TARGET, savedAt: expect.any(Number), owner: {}, targetOwner: {} }]);
});

describe("what is typed while an earlier draft waits", () => {
  const PICK = { vendor: "claude", model: null, effort: null } as const;
  const UNSURE = { pmId: 1, pmCreatedAt: 10, conversationCreatedAt: 10, fingerprint: print("b")! };
  const storedDrafts = () => JSON.parse(sessionStorage.getItem(DRAFTS_STORAGE_KEY) ?? '{"drafts":[]}').drafts;
  const load = (account?: string) => {
    cleanup();
    resetAutoReloadForTests();
    const page = renderHook(({ known }) => useDraftStore<string>(true, draftOwners(views(), true, known)), { initialProps: { known: account } });
    const slot = page.result.current.of(KEY);
    return { slot, type: (text: string) => act(() => slot.set(text)), know: (known: string) => page.rerender({ known }), leave: () => saveDrafts() };
  };
  const waiting = (over: object = {}) =>
    sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify({ drafts: [{ key: KEY, text: "earlier", pick: PICK, target: null, savedAt: Date.now() - 1_000, owner: MINE, ...over }] }));

  it("is stored apart from it, each with its own owner and age", () => {
    waiting();
    const { savedAt } = storedDrafts()[0];
    const page = load();
    page.type("since");
    page.leave();
    page.leave();
    expect(storedDrafts()).toMatchObject([{ text: "since", pick: null, owner: UNSURE }, { text: "earlier", pick: PICK, owner: MINE, savedAt }]);
    expect(storedDrafts()[0].owner).toEqual(UNSURE);
  });

  it.each<[string, string, string, typeof PICK | null]>([
    ["comes back below it", "acct_a", "earlier\nsince", PICK],
    ["comes back alone when that one was for another account", "acct_b", "since", null],
  ])("%s on a page that can tell at once", (_what, account, text, pick) => {
    waiting();
    const page = load();
    page.type("since");
    page.leave();
    const { slot } = load(account);
    expect([slot.get(), slot.getPick()]).toEqual([text, pick]);
  });

  it.each<[string, string, string, typeof PICK | null]>([
    ["the same account", "acct_a", "earlier\nsince\nlater", PICK],
    ["another account", "acct_b", "since\nlater", null],
  ])("is still there after more reloads, and %s gets back only what belongs to it", (_who, account, text, pick) => {
    waiting();
    const second = load();
    second.type("since");
    second.leave();
    const third = load();
    expect([third.slot.get(), third.slot.getPick()]).toEqual(["since", null]);
    third.type("since\nlater");
    third.leave();
    const last = load();
    last.know(account);
    expect([last.slot.get(), last.slot.getPick()]).toEqual([text, pick]);
    last.leave();
    expect(storedDrafts()).toMatchObject([{ text, pick, owner: { ...UNSURE, account } }]);
  });

  it("does not let the earlier one live longer", () => {
    vi.useFakeTimers();
    waiting({ savedAt: Date.now() });
    const page = load();
    page.type("since");
    vi.advanceTimersByTime(AUTO_RELOAD_DRAFT_TTL_MS / 2);
    page.leave();
    vi.advanceTimersByTime(AUTO_RELOAD_DRAFT_TTL_MS / 2 + 1);
    const next = load("acct_a");
    expect(next.slot.get()).toBe("since");
  });

  it("is what stays when both do not fit", () => {
    const half = "x".repeat(AUTO_RELOAD_MAX_DRAFT_BYTES * 0.6);
    waiting({ text: half });
    const page = load();
    page.type(half.replaceAll("x", "y"));
    page.leave();
    expect(storedDrafts().map((draft: OwnedDraft) => draft.text[0])).toEqual(["y"]);
  });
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
    ["its project goes", project(TOKYO), ENDED_TARGET],
    ["its computer is unpaired", { kind: "device", device: TOKYO }, ENDED_TARGET],
    ["the account changes", { kind: "account" }, ENDED_TARGET],
    ["a project with the same number goes on another computer", project(OSAKA), `${TOKYO}:1`],
    ["a project with the same number goes on this computer", project(""), `${TOKYO}:1`],
  ])("when %s, the text stays and a target that ended leads nowhere", (_what, scope, left) => {
    const held = open({ router: `${TOKYO}:1` });
    act(() => revokeReadScope(scope));
    expect(held()).toEqual([["deploy this", left]]);
    act(() => revokeReadScope(project("")));
    expect(held()).toEqual([["deploy this", left]]);
  });

  it("goes with the whole message when this computer's session ends", () => {
    const held = open({ router: `${TOKYO}:1` });
    act(() => revokeReadScope({ kind: "account" }));
    act(() => revokeReadScope({ kind: "session" }));
    expect(held()).toEqual([["", null]]);
  });
});

it("keeps an offline side draft and removes its receipt on revocation, across equal conversation IDs", () => {
  const key = "side-chat:" + KEY;
  const local = "side-chat:1";
  const { result, rerender } = renderHook(({ devices }) => {
    const owners = draftOwners(devices, true, "acct_a");
    const drafts = useDraftStore<string>(true, owners);
    usePruneStaleDrafts(devices, true, null, drafts, "router", owners);
    return drafts;
  }, { initialProps: { devices: views() } });
  act(() => {
    result.current.of(key).set("Tokyo draft");
    result.current.of(key).attempt!.setState({ id: "receipt", files: true });
    result.current.of(local).set("Here");
    saveDrafts();
  });
  rerender({ devices: views(initialState) });
  expect(result.current.of(key).get()).toBe("Tokyo draft");
  act(() => revokeReadScope({ kind: "device", device: TOKYO }));
  expect(result.current.of(key).get()).toBe("");
  expect(result.current.of(local).get()).toBe("Here");
  expect(sessionStorage.getItem(DRAFTS_STORAGE_KEY)).not.toContain("receipt");
});
