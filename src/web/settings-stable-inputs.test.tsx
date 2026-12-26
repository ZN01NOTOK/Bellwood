import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { FeishuStatusView } from "../shared/feishu.ts";
import "./next/index.tsx";
import { App } from "./App.tsx";
import { useFeishuChannels } from "./channels-model.ts";
import { resetQueryClient } from "./query-client.ts";
import { FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makeMessage, makePm, makeSnapshot, messageChange } from "./test-utils.ts";

vi.mock("./channels-model.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./channels-model.ts")>();
  return { ...actual, useFeishuChannels: vi.fn(actual.useFeishuChannels) };
});

const UNCONFIGURED: FeishuStatusView = {
  state: "unconfigured",
  brand: null,
  appId: null,
  botName: null,
  ownerOpenId: null,
  ownerName: null,
  registration: null,
  missing: [],
  lastError: null,
  chats: [],
};

afterEach(() => {
  resetQueryClient();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

it("keeps open Settings still while unrelated messages arrive", async () => {
  history.replaceState(null, "", "/#/settings/channels");
  const api = new FakeApi(makeSnapshot({ pms: [makePm({ id: 1, name: "Kai" })], conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "Kai" } })] }));
  api.install();
  const delegate = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).endsWith("/api/feishu") ? Promise.resolve(Response.json(UNCONFIGURED)) : delegate(input, init));
  installFakeWebSocket();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  expect(await screen.findByText("Connect Lark or Feishu")).toBeVisible();
  const renders = vi.mocked(useFeishuChannels).mock.calls.length;
  for (const id of [101, 102, 103]) {
    act(() => FakeWebSocket.last.push(messageChange(id, "message.created", makeMessage({ id, conversationId: 1, text: `Pulse ${id}` }))));
  }
  expect(vi.mocked(useFeishuChannels).mock.calls.length).toBe(renders);
});
