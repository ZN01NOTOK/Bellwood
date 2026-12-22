import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { StateSnapshot } from "../shared/index.ts";
import { askDecisionDraftKey, getDecisionDraft, setDecisionDraft } from "./decision-drafts.ts";
import { conversationKey } from "./devices.ts";
import { onReadScopeRemoved, type ReadScope } from "./read-scope.ts";
import { usePruneStaleDrafts } from "./shell-actions.ts";
import { OSAKA, TOKYO, rig, secretSnapshot } from "./test-reads.ts";
import { FakeWebSocket, makeConvSnapshot, makeMessage } from "./test-utils.ts";
import { useDraftStore, useStagingStore } from "./upload.ts";

afterEach(() => vi.unstubAllGlobals());

const HISTORY = ["ask-history", TOKYO, 1] as const;
const ask = makeMessage({ id: 5, meta: { needsUser: true } });
const listed = (seq: number, purgedAt?: number): StateSnapshot =>
  secretSnapshot("plan", {
    seq,
    conversations: [
      makeConvSnapshot(purgedAt === undefined ? [makeMessage({ id: 1 }), ask] : [], { conversation: { id: 1, pmId: 1, ...(purgedAt === undefined ? {} : { purgedAt }) } }),
      makeConvSnapshot([makeMessage({ id: 2, conversationId: 2 })], { conversation: { id: 2, pmId: 1 } }),
    ],
  });

describe("a conversation cleaned up while the live link was down", () => {
  async function opened() {
    const r = rig();
    r.answer(`/d/${TOKYO}/api/state`, listed(10));
    await r.start();
    const scopes: ReadScope[] = [];
    onTestFinished(onReadScopeRemoved((scope) => scopes.push(scope)));
    const keys = [conversationKey(TOKYO, 1), conversationKey(TOKYO, 2), conversationKey(OSAKA, 1)];
    const drafts = renderHook(() => {
      const store = useDraftStore<string>();
      usePruneStaleDrafts(r.store.getSnapshot().devices, true, null, store, "router", useStagingStore<string>());
      return store;
    }).result;
    act(() => keys.forEach((key) => drafts.current.of(key).set("typed")));
    for (const device of [TOKYO, OSAKA]) setDecisionDraft(askDecisionDraftKey(device, 5), "typed");
    r.qc.setQueryData(HISTORY, ["old answer"]);
    const resync = async (snapshot: StateSnapshot) => {
      r.answer(`/d/${TOKYO}/api/state`, snapshot);
      r.socketOf(TOKYO).open();
      act(() => r.socketOf(TOKYO).push({ type: "resync" }));
      await vi.waitFor(() => expect(r.store.hub(TOKYO).state.conversations[2]!.messages[0]).toBeDefined());
      await vi.waitFor(() => expect(Object.keys(r.store.hub(TOKYO).state.conversations)).toHaveLength(snapshot.conversations.length));
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    };
    return { ...r, scopes, resync, texts: () => keys.map((key) => drafts.current.of(key).get()), card: (device: string) => getDecisionDraft(askDecisionDraftKey(device, 5)) };
  }

  it("is cleared once from the next full snapshot, with its drafts and nothing else", async () => {
    const { qc, scopes, resync, texts, card } = await opened();
    await resync(listed(13, 100));
    expect(scopes).toEqual([{ kind: "conversation", device: TOKYO, pmId: 1, conversationId: 1, cards: ["ask:5"] }]);
    expect(texts()).toEqual(["", "typed", "typed"]);
    expect([card(TOKYO), card(OSAKA)]).toEqual(["", "typed"]);
    expect(qc.getQueryData(HISTORY)).toBeUndefined();
    await resync(listed(14, 100));
    expect(scopes).toHaveLength(1);
  });

  it("is not taken as cleaned up just because a bounded snapshot leaves it out", async () => {
    const { qc, scopes, resync, card } = await opened();
    const full = listed(13);
    await resync({ ...full, conversations: full.conversations.slice(1) });
    expect(scopes).toEqual([]);
    expect(card(TOKYO)).toBe("typed");
    expect(qc.getQueryData(HISTORY)).toEqual(["old answer"]);
  });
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
  onTestFinished(store.hub("").access.subscribe(({ confirmed, recovering }) => seen.push(confirmed && !recovering)));
  socket.drop();
  await vi.waitFor(() => expect(store.hub("").access.getState()).toEqual({ confirmed: false, recovering: false }));
  expect(seen).not.toContain(true);
});
