import { act, renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountStatusView } from "../shared/index.ts";
import { feishuStatusKey, useFeishuChannels } from "./channels-model.ts";
import { ACCOUNT_QUERY_KEY } from "./query-client.ts";
import type { SettingsComputer } from "./settings-device-target.ts";
import { OSAKA, SELF, TOKYO, device, print, rig, signedIn } from "./test-reads.ts";

const PATH = `/d/${TOKYO}/api/feishu`;
const accountOf = (id: string) => signedIn(id) as unknown as AccountStatusView;
const status = (group: string) => ({ state: "connected", hosting: false, appId: "cli", missing: [], chats: [{ chatId: group, archived: false, target: { kind: "pm", pmId: 1 } }] });
const computer = (info: ReturnType<typeof device>): SettingsComputer => ({ key: info.self ? "" : info.id, info, status: "online" });

/** The real Channels hook, cache manager and computer list; only the network is held. */
async function channels() {
  const r = rig();
  r.answer("/api/feishu", status("local"));
  r.answer(PATH, status("tokyo"));
  r.answer(`/d/${OSAKA}/api/feishu`, status("osaka"));
  r.answer("/api/account", accountOf("acct_a"));
  r.qc.setQueryData(ACCOUNT_QUERY_KEY, accountOf("acct_a"));
  await r.start();
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: r.qc }, children);
  const open = (keep: boolean, account = accountOf("acct_a"), tokyo = device(TOKYO)) => {
    const fleet = [device(SELF), tokyo, device(OSAKA)].map(computer);
    const { result, unmount } = renderHook(() => useFeishuChannels(fleet, account, { keep }), { wrapper });
    const node = (id: string) => result.current.view.nodes.find((n) => n.key === id)!;
    return { result, unmount, node, groups: (id: string) => node(id).groups.map((g) => g.chatId) };
  };
  const cached = (id: string) => r.qc.getQueryCache().findAll({ queryKey: feishuStatusKey(id) }).map((query) => query.state.data);
  return { ...r, open, cached };
}
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

afterEach(() => vi.unstubAllGlobals());

describe("Channels when access changes", () => {
  it("starts empty after a computer was removed and paired again while the page was closed", async () => {
    const { store, open, cached, hold, take } = await channels();
    const page = open(true);
    await vi.waitFor(() => expect(page.groups(TOKYO)).toEqual(["tokyo"]));
    page.unmount();
    const [osaka] = cached(OSAKA);
    hold(PATH);
    const leaving = open(true);
    const late = await take(PATH);
    leaving.unmount();
    expect(cached(TOKYO)).toEqual([status("tokyo")]);

    act(() => store.setDevices([device(SELF), device(OSAKA)]));
    expect(cached(TOKYO)).toEqual([]);
    act(() => store.setDevices([device(SELF), device(TOKYO), device(OSAKA)]));
    late.reply(status("tokyo"));
    await settle();
    const again = open(true);
    expect(again.groups(TOKYO)).toEqual([]);
    expect(again.groups(OSAKA)).toEqual(["osaka"]);
    expect(cached(OSAKA)[0]).toBe(osaka);
    (await take(PATH)).reply(status("allowed again"));
    await vi.waitFor(() => expect(again.groups(TOKYO)).toEqual(["allowed again"]));
  });

  it.each([true, false])("clears both lifetimes when the page with keep=%s is refused, through a 503 and a reopen", async (keep) => {
    const { open, answer } = await channels();
    const pages = [open(keep), open(!keep)];
    await vi.waitFor(() => expect(pages.map((page) => page.groups(TOKYO))).toEqual([["tokyo"], ["tokyo"]]));
    answer(PATH, { code: "forbidden", error: "no" }, 403);
    act(() => pages[0]!.result.current.actions.retryNode(TOKYO));
    await vi.waitFor(() => expect(pages.map((page) => page.groups(TOKYO))).toEqual([[], []]));
    answer(PATH, { error: "busy" }, 503);
    act(() => pages[0]!.result.current.actions.retryNode(TOKYO));
    await settle();
    for (const page of pages) page.unmount();
    const again = [open(true), open(false)];
    await settle();
    expect(again.map((page) => page.groups(TOKYO))).toEqual([[], []]);
    expect(again.map((page) => page.groups(OSAKA))).toEqual([["osaka"], ["osaka"]]);
    answer(PATH, status("allowed again"));
    act(() => again[0]!.result.current.actions.retryNode(TOKYO));
    await vi.waitFor(() => expect(again.map((page) => page.groups(TOKYO))).toEqual([["allowed again"], ["allowed again"]]));
  });

  it.each([
    ["fingerprint", 401, "peer_unauthorized"],
    ["fingerprint", 403, "forbidden"],
    ["account", 401, "peer_unauthorized"],
    ["account", 403, "forbidden"],
  ])("keeps the new %s's groups when a refusal of the previous one arrives late with %i", async (change, code, reason) => {
    const { qc, store, open, answer, hold, take } = await channels();
    hold(PATH);
    const prior = open(false);
    const late = await take(PATH);
    answer(PATH, status("new"));
    const tokyo = change === "fingerprint" ? device(TOKYO, { fingerprint: print("c") }) : device(TOKYO);
    const account = accountOf(change === "account" ? "acct_b" : "acct_a");
    act(() => {
      if (change === "fingerprint") store.setDevices([device(SELF), tokyo, device(OSAKA)]);
      else qc.setQueryData(ACCOUNT_QUERY_KEY, account);
    });
    await vi.waitFor(() => expect(store.getSnapshot().devices.map((d) => d.state.phase)).toEqual(["ready", "ready", "ready"]));
    const pages = [open(true, account, tokyo), open(false, account, tokyo)];
    await vi.waitFor(() => expect(pages.map((page) => page.groups(TOKYO))).toEqual([["new"], ["new"]]));
    const shown = () => pages.flatMap((page) => [TOKYO, OSAKA].map((id) => page.node(id).groups));
    const before = shown();
    late.reply({ code: reason, error: "no" }, code);
    await settle();
    shown().forEach((groups, i) => expect(groups).toBe(before[i]));
    expect(pages.map((page) => page.node(TOKYO).phase)).toEqual(["ready", "ready"]);
    expect(prior.groups(TOKYO)).not.toContain("tokyo");
  });
});
