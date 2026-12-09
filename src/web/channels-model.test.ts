import { expect, it } from "vitest";
import type { FeishuStatusView } from "../shared/feishu.ts";
import type { AccountId, AccountStatusView, DeviceFingerprint, DeviceInfo } from "../shared/index.ts";
import { channelsViewOf, type NodeResult } from "./channels-model.ts";
import { ApiError } from "./client.ts";
import type { DeviceView } from "./devices.ts";
import { initialState } from "./state.ts";

const MAC = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d";
const TOKYO = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
const OLD = "33333333-3333-4333-8333-333333333333";
const FP = "a".repeat(64) as DeviceFingerprint;

function computer(id: string, name: string, status: DeviceView["status"]): DeviceView {
  const self = id === MAC;
  const info: DeviceInfo = { id, name, platform: "darwin", self, online: status === "online", link: self ? "local" : "relay", fingerprint: null };
  return { key: self ? "" : id, info, state: initialState, status, lastOnlineAt: 1_000 };
}

function status(over: Partial<FeishuStatusView> = {}): FeishuStatusView {
  return {
    state: "connected",
    brand: "feishu",
    appId: "cli_one",
    botName: "Bot",
    ownerOpenId: "ou_owner",
    ownerName: "Alex",
    registration: null,
    missing: [],
    lastError: null,
    chats: [
      { chatId: "oc_a", target: { kind: "pm", pmId: 1 }, name: "A", mode: "group", triggerMode: "auto", guestTier: "observer", guestCount: 0, archived: false },
      { chatId: "oc_b", target: { kind: "pm", pmId: 2 }, name: "B", mode: "group", triggerMode: "auto", guestTier: "observer", guestCount: 0, archived: true },
    ],
    ...over,
  } as FeishuStatusView;
}

const signedIn = (centerPriority: string[], feishuHolder: string | null): AccountStatusView => ({
  state: "signed_in",
  login: { provider: "github", userId: "1", login: "alice" },
  accountId: "acct_abcdefghijklmnopqrstuvwxyz" as AccountId,
  relayUrl: "https://relay.test",
  relay: "connected",
  devices: [{ id: OLD, name: "Old PC", platform: "win32", fingerprint: FP, self: false, online: false, link: null, lastSeenAt: 1 }],
  approvals: [],
  centerPriority,
  feishuHolder,
});

const ok = (data: FeishuStatusView): NodeResult => ({ data, error: null });
const failed = (code: string, httpStatus: number): NodeResult => ({ data: undefined, error: new ApiError(httpStatus, { code: code as ApiError["code"], text: code, raw: code }) });

it("keeps a single computer free of hub ranks and reads its own hub status", () => {
  const view = channelsViewOf([computer(MAC, "Mac", "online")], [ok(status())], null);
  expect(view.multiDevice).toBe(false);
  expect(view.hubOrder).toBeNull();
  expect(view.bot?.hostKey).toBe("");
  expect(view.local.groups.map((g) => g.name)).toEqual(["A"]);
});

it("degrades each computer on its own and follows the account's hub", () => {
  const computers = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online"), computer(OLD, "Old PC", "offline")];
  const results = [ok(status({ hosting: false })), failed("forbidden_peer", 403), { data: undefined, error: null }];
  const view = channelsViewOf(computers, results, signedIn([TOKYO, MAC, OLD], MAC));
  expect(view.nodes.map((n) => n.phase)).toEqual(["ready", "needs_update", "offline"]);
  expect(view.bot?.hostKey).toBe("");
  expect(view.bot?.canManageGroups).toBe(true);
  expect(view.hasOfflineComputers).toBe(true);
  expect(view.hubOrder?.map((r) => [r.rank, r.name, r.isHub])).toEqual([[1, "Tokyo", false], [2, "Mac", true], [3, "Old PC", false]]);
});

it("marks computers that lag behind the account's bot", () => {
  const computers = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online"), computer(OLD, "Old PC", "online")];
  const results = [ok(status({ hosting: true })), ok(status({ hosting: false, appId: null })), ok(status({ hosting: false, ownerOpenId: "ou_other" as FeishuStatusView["ownerOpenId"] }))];
  const view = channelsViewOf(computers, results, signedIn([MAC, TOKYO, OLD], null));
  expect(view.bot?.hostKey).toBe("");
  expect(view.nodes.map((n) => n.sync)).toEqual(["in_sync", "unconfigured", "out_of_sync"]);
});

it("waits for a hub before offering an owner binding code", () => {
  const computers = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online")];
  const pending = status({ state: "awaiting_owner", ownerOpenId: null, ownerName: null, hosting: false });
  expect(channelsViewOf(computers, [ok(pending), ok(pending)], signedIn([MAC, TOKYO], null)).bot?.hostKey).toBeNull();
  expect(channelsViewOf(computers, [ok(pending), ok(pending)], signedIn([MAC, TOKYO], TOKYO)).bot?.hostKey).toBe(TOKYO);
});
