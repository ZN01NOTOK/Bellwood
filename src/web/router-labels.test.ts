import { renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useRouterLabels } from "./router-labels.ts";
import { fleetRouterView } from "./selectors.ts";
import { initialState } from "./state.ts";
import { device, SELF } from "./test-reads.ts";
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

it("separates generated labels from literal projects and their neighbors in either order", () => {
  const items = [
    ["Sam", "Orders"], ["Kit", "Orders"], ["Alex", "Sam — Orders"], ["Rowan", "Alex — Sam — Orders"],
    ["Lee", "Notes"], ["Dana", "PM #3 — Sam — Orders"], ["Ari", "Project #3 — Sam — Orders"],
  ] as const;
  const target = fleetRouterView([{ ...device(SELF), state, key: "" }]).targets[0]!;
  const targets = items.map(([pmName, label], i) => ({
    ...target,
    key: `local:${i + 1}`, pmName, pmId: i + 1, conversationId: i + 1, projectId: i + 1, label, projectName: label,
  }));
  const { result, rerender } = renderHook((list: typeof targets) => useRouterLabels([], list), { initialProps: targets });
  const before = result.current.names;
  expect(new Set([...before.values()].map(value => value.slice(0, 10))).size).toBe(items.length);
  expect(before.get("local:5")).toBe("Notes");
  rerender([...targets].reverse());
  expect(result.current.names).toEqual(before);
});

it("keeps the computer visible before a long shared PM name", () => {
  const devices = [1, 2].map(i => {
    const key = `bbbbbbbb-1111-4111-8111-12345678901${i}`;
    return { key, info: device(key), state, status: "online" as const, lastOnlineAt: null };
  });
  const targets = fleetRouterView(devices.map(d => ({ ...d.info, state, key: d.key }))).targets.flatMap(t =>
    ["International orders and returns manager", "Delivery"].map((pmName, i) => ({
      ...t, key: `${t.deviceKey}:${i + 1}`, pmName, pmId: i + 1, conversationId: i + 1, projectId: i + 1,
    })));
  const { result } = renderHook(() => useRouterLabels(devices, targets));
  const labels = [...result.current.names.values()];
  expect(new Set(labels.map(label => label.slice(0, 10))).size).toBe(4);
  for (const t of targets) expect(result.current.names.get(t.key)?.slice(0, 10)).toContain(t.deviceId.slice(-4));
});
