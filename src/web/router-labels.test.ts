import { renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useRouterLabels } from "./router-labels.ts";
import { fleetRouterView } from "./selectors.ts";
import { initialState } from "./state.ts";
import { device } from "./test-reads.ts";
import { makeConversation, makePm, makeProject } from "./test-utils.ts";

const name = "Orders for return and replacement requests";
const state = {
  ...initialState, phase: "ready" as const, pms: [makePm({ name: "Sam" })],
  projects: [makeProject({ name, conversationId: 1 })],
  conversations: { 1: { conversation: makeConversation({ projectId: 1 }), messages: [], hasMore: false } },
};

it("leads with a stable distinction even when both ends of the device IDs match", () => {
  const devices = ["1111-1111", "2222-1111", "2222-2222"].map((middle, index) => {
    const key = `aaaaaaaa-1111-${middle}-aaaaaaaaaaaa`;
    const info = device(key, { name: index ? "office" : "Office", online: index !== 2 });
    return { key, info, state, status: info.online ? "online" as const : "offline" as const, lastOnlineAt: null };
  });
  const { result, rerender } = renderHook((list: typeof devices) => {
    const { targets } = fleetRouterView(list.map(d => ({ ...d.info, state, key: d.key })));
    return useRouterLabels(list, targets);
  }, { initialProps: devices });
  const before = result.current.names;
  expect(new Set([...before.values()].map(label => label.slice(0, 8))).size).toBe(3);
  rerender([...devices].reverse());
  expect(result.current.names).toEqual(before);
  rerender(devices.slice(0, 1));
  expect([...result.current.names.values()]).toEqual([name]);
});
