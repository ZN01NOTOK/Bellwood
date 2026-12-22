import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { StateSnapshot } from "../shared/index.ts";
import { askDecisionDraftKey, gateDecisionDraftKey, getDecisionDraft, setDecisionDraft } from "./decision-drafts.ts";
import { conversationKey, takesWrites } from "./devices.ts";
import { draftOwners } from "./draft-owners.ts";
import { UNLISTED_CONVERSATIONS_MAX } from "./limits.ts";
import { onReadScopeRemoved, type ReadScope } from "./read-scope.ts";
import { usePruneStaleDrafts } from "./shell-actions.ts";
import { initialState, reducer } from "./state.ts";
import { OSAKA, TOKYO, rig, secretSnapshot } from "./test-reads.ts";
import { FakeWebSocket, changeOf, makeConvSnapshot, makeMessage, makePm, makeProject } from "./test-utils.ts";
import { useDraftStore, useStagingStore } from "./upload.ts";

afterEach(() => vi.unstubAllGlobals());

const PURGED_1: ReadScope = { kind: "conversation", device: TOKYO, pmId: 1, conversationId: 1 };
const conversation = (id: number, { pmId = 1, purgedAt }: { pmId?: number; purgedAt?: number } = {}) =>
  makeConvSnapshot(purgedAt === undefined ? [makeMessage({ id, conversationId: id })] : [], { conversation: { id, pmId, ...(purgedAt === undefined ? {} : { purgedAt }) } });
const listed = (seq: number, conversations = [conversation(1), conversation(2), conversation(3, { pmId: 2 })], pmIds = [1, 2]): StateSnapshot =>
  secretSnapshot("plan", { seq, pms: pmIds.map((id) => makePm({ id })), projects: pmIds.map((id) => makeProject({ id, pmId: id })), conversations });
const purged = (seq: number) => listed(seq, [conversation(1, { purgedAt: 100 }), conversation(2), conversation(3, { pmId: 2 })]);
const omitted = (seq: number, pmIds = [1, 2]) => listed(seq, [conversation(2), conversation(3, { pmId: 2 })].filter(({ conversation: { pmId } }) => pmIds.includes(pmId!)), pmIds);
const history = (device: string, id: number, pmId: number) => ["ask-history", device, id, pmId] as const;

/**
 * Conversation 1 of project 1 on Tokyo has a composer text with a file, an unsent message, answers typed into two of its
 * cards and pages of its history. Neither card is in any snapshot: one is on an older page, the other in a closed graph.
 * Conversations 2 (same project) and 3 (project 2), and conversation 1 on Osaka, hold the same.
 */
async function opened() {
  const r = rig();
  r.answer(`/d/${TOKYO}/api/state`, listed(10));
  await r.start();
  const hub = r.store.hub(TOKYO);
  const scopes: ReadScope[] = [];
  onTestFinished(onReadScopeRemoved((scope) => scopes.push(scope)));
  const page = renderHook(() => {
    const { devices } = r.store.getSnapshot();
    const owners = draftOwners(devices, true, null);
    const drafts = useDraftStore<string>(true, owners);
    const staging = useStagingStore<string>();
    usePruneStaleDrafts(devices, true, null, drafts, "router", owners, staging);
    return { drafts, staging };
  });
  const owned = {
    first: { device: TOKYO, id: 1, pmId: 1 },
    second: { device: TOKYO, id: 2, pmId: 1 },
    third: { device: TOKYO, id: 3, pmId: 2 },
    osaka: { device: OSAKA, id: 1, pmId: 1 },
  };
  act(() => {
    for (const { device, id, pmId } of Object.values(owned)) {
      page.result.current.drafts.of(conversationKey(device, id)).set("typed");
      page.result.current.staging.of(conversationKey(device, id)).add([new File(["x"], "plan.txt")]);
      setDecisionDraft(askDecisionDraftKey(device, id * 100), "typed", { pmId, conversationId: id });
      setDecisionDraft(gateDecisionDraftKey(device, id * 100, "ship", null), "typed", { pmId });
      r.qc.setQueryData(history(device, id, pmId), ["old answer"]);
      r.store.hub(device).send(id, "unsent");
    }
  });
  const settle = async () => {
    page.rerender();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    page.rerender();
  };
  const resync = async (snapshot: StateSnapshot) => {
    r.answer(`/d/${TOKYO}/api/state`, snapshot);
    r.socketOf(TOKYO).open();
    act(() => r.socketOf(TOKYO).push({ type: "resync" }));
    await vi.waitFor(() => expect(hub.state.seq).toBe(snapshot.seq));
    await settle();
  };
  const held = (name: keyof typeof owned) => {
    const { device, id, pmId } = owned[name];
    return {
      composer: page.result.current.drafts.of(conversationKey(device, id)).get(),
      files: page.result.current.staging.of(conversationKey(device, id)).files.length,
      card: getDecisionDraft(askDecisionDraftKey(device, id * 100)),
      gate: getDecisionDraft(gateDecisionDraftKey(device, id * 100, "ship", null)),
      unsent: r.store.hub(device).state.pending.filter((message) => message.conversationId === id).length,
      history: r.qc.getQueryData(history(device, id, pmId)),
    };
  };
  return { ...r, hub, scopes, resync, settle, held };
}

const ALL = { composer: "typed", files: 1, card: "typed", gate: "typed", unsent: 1, history: ["old answer"] };
const NOTHING = { composer: "", files: 0, card: "", gate: "", unsent: 0, history: undefined };
/** The gate belongs to the project, which is still there. */
const CONVERSATION_GONE = { ...NOTHING, gate: "typed" };

describe("a conversation that was cleaned up while the live link was down", () => {
  it("goes once with everything written in it, and nothing else does", async () => {
    const { scopes, resync, held } = await opened();
    await resync(purged(13));
    expect(scopes).toEqual([PURGED_1]);
    expect(held("first")).toEqual(CONVERSATION_GONE);
    for (const other of ["second", "third", "osaka"] as const) expect(held(other)).toEqual(ALL);
    await resync(purged(14));
    expect(scopes).toHaveLength(1);
  });
});

describe("a conversation a bounded snapshot leaves out", () => {
  it("keeps what was written in it, until a later snapshot says it was cleaned up", async () => {
    const { scopes, resync, held } = await opened();
    await resync(omitted(13));
    await resync(omitted(14));
    expect(scopes).toEqual([]);
    expect(held("first")).toEqual(ALL);

    await resync(purged(15));
    expect(scopes).toEqual([PURGED_1]);
    expect(held("first")).toEqual(CONVERSATION_GONE);
    for (const other of ["second", "third", "osaka"] as const) expect(held(other)).toEqual(ALL);
    await resync(purged(16));
    expect(scopes).toHaveLength(1);
  });

  it("goes when the clean-up arrives as a live event", async () => {
    const { scopes, resync, settle, held, socketOf } = await opened();
    await resync(omitted(13));
    act(() => socketOf(TOKYO).push(changeOf(14, "conversation.purged", { conversationId: 1, purgedAt: 100 })));
    await settle();
    expect(scopes).toEqual([PURGED_1]);
    expect(held("first")).toEqual(CONVERSATION_GONE);
    expect(held("second")).toEqual(ALL);
  });

  it("goes when opening it is what tells that it was cleaned up", async () => {
    const { scopes, resync, settle, held, hub, answer } = await opened();
    await resync(omitted(13));
    answer(`/d/${TOKYO}/api/conversations/lookup?ids=1&workerIds=`, { conversations: [conversation(1, { purgedAt: 100 })], sessions: [] });
    act(() => hub.ensureConversation(1));
    await vi.waitFor(() => expect(hub.state.conversations[1]).toBeDefined());
    await settle();
    expect(scopes).toEqual([PURGED_1]);
    expect(held("first")).toEqual(CONVERSATION_GONE);
    expect(held("second")).toEqual(ALL);
  });

  it("does not come back through a lookup that was on its way when it was cleaned up", async () => {
    const { resync, settle, hub, take, socketOf } = await opened();
    await resync(omitted(13));
    const path = `/d/${TOKYO}/api/conversations/lookup?ids=1&workerIds=`;
    act(() => hub.ensureConversation(1));
    const late = await take(path);
    act(() => socketOf(TOKYO).push(changeOf(14, "conversation.purged", { conversationId: 1, purgedAt: 100 })));
    late.reply({ conversations: [conversation(1)], sessions: [] });
    (await take(path)).reply({ conversations: [conversation(1, { purgedAt: 100 })], sessions: [] });
    await vi.waitFor(() => expect(hub.state.conversations[1]).toBeDefined());
    await settle();
    expect(hub.state.conversations[1]).toMatchObject({ conversation: { purgedAt: 100 }, messages: [] });
  });

  it.each([
    ["the next snapshot", async ({ resync }: Awaited<ReturnType<typeof opened>>) => resync(omitted(14, [2]))],
    ["a live event", async ({ socketOf, settle }: Awaited<ReturnType<typeof opened>>) => {
      act(() => socketOf(TOKYO).push(changeOf(14, "pm.removed", { pmId: 1 })));
      await settle();
    }],
  ])("goes with its project when %s removes that", async (_how, remove) => {
    const page = await opened();
    await page.resync(omitted(13));
    await remove(page);
    expect(page.scopes).toMatchObject([{ kind: "project", device: TOKYO, pmId: 1, projectIds: [1] }]);
    expect(page.held("first")).toEqual(NOTHING);
    expect(page.held("second")).toEqual(NOTHING);
    for (const other of ["third", "osaka"] as const) expect(page.held(other)).toEqual(ALL);
  });

  it("is remembered for a limited number of conversations, the newest of them", () => {
    const load = (state: typeof initialState, ids: number[]) => reducer(state, { type: "loaded", snapshot: listed(1, ids.map((id) => conversation(id))) });
    const ids = Array.from({ length: UNLISTED_CONVERSATIONS_MAX + 5 }, (_, i) => i + 1);
    const left = load(load(initialState, ids), []).unlisted ?? {};
    expect(Object.keys(left).map(Number)).toEqual(ids.slice(5));
    expect(load({ ...initialState, unlisted: left }, ids).unlisted ?? {}).toEqual({});
  });
});

it("clears a card answer whose owner is unknown with any loss that may cover it, on that computer only", async () => {
  const { resync } = await opened();
  for (const device of [TOKYO, OSAKA]) setDecisionDraft(askDecisionDraftKey(device, 5), "typed");
  await resync(omitted(13));
  expect(getDecisionDraft(askDecisionDraftKey(TOKYO, 5))).toBe("typed");
  await resync(purged(14));
  expect(getDecisionDraft(askDecisionDraftKey(TOKYO, 5))).toBe("");
  expect(getDecisionDraft(askDecisionDraftKey(OSAKA, 5))).toBe("typed");
});

it("never reports a computer as writable while its link drops in the middle of catching up", async () => {
  const { store, start, hold, take } = rig();
  await start();
  const socket = FakeWebSocket.instances.findLast((ws) => !ws.url.includes("/d/"))!;
  socket.open();
  const writable = () => store.reads.getState().get("")!.writable;
  await vi.waitFor(() => expect(writable()).toBe(true));
  hold("/api/state");
  socket.push({ type: "resync" });
  await vi.waitFor(() => expect(writable()).toBe(false));
  await take("/api/state");
  const seen: boolean[] = [];
  onTestFinished(store.reads.subscribe(() => seen.push(writable())));
  onTestFinished(store.hub("").subscribe((state) => seen.push(takesWrites(state))));
  socket.drop();
  await vi.waitFor(() => expect(store.hub("").state.connection).toBe("reconnecting"));
  expect(seen).not.toContain(true);
});
